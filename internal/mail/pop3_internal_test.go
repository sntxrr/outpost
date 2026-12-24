package mail

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const pop3TestHost = "pop.example.test"

type pop3Harness struct {
	t      *testing.T
	svc    *Service
	store  *db.Store
	clk    *clock.FakeClock
	fake   *fakemail.Server
	box    *fakemail.Account
	ws     string
	userID string
	acctID string
}

type pop3HarnessOptions struct {
	fake      fakemail.Options
	trustCert bool
	port      int
	security  string
}

func newPOP3Harness(t *testing.T, o pop3HarnessOptions) *pop3Harness {
	t.Helper()
	if o.port == 0 {
		o.port, o.security, o.trustCert = 995, SecurityTLS, true
	}
	o.fake.Hostnames = []string{pop3TestHost}
	fake, err := fakemail.Start(o.fake)
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice", "app-password")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	dir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir})
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC))
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)
	userID := id.MustNew(id.PrefixUser)
	ws := "wks_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{ID: ws, UserID: userID, CreatedAt: now}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	cfg := &config.Config{DataDir: dir}
	svc, err := NewService(Options{
		Config:          func() *config.Config { return cfg },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            wsync.NewService(store, clk),
		ProviderNetwork: fake.ProviderNetwork(o.trustCert, pop3TestHost),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	acct, err := svc.CreateAccount(t.Context(), ws, userID, CreateAccountParams{
		Name: "Home", Email: "alice@example.test", Provider: "pop3",
		IMAPHost: pop3TestHost, IMAPPort: o.port, IMAPSecurity: o.security,
		IMAPUsername: "alice", IMAPPassword: "app-password",
		SMTPHost: pop3TestHost, SMTPPort: 465, SMTPSecurity: SecurityTLS,
		SMTPUsername: "alice", SMTPPassword: "app-password",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	return &pop3Harness{t: t, svc: svc, store: store, clk: clk, fake: fake, box: box, ws: ws, userID: userID, acctID: acct.ID}
}

// sync runs one POP3 sync the way the sync job does.
func (h *pop3Harness) sync() (mailboxSyncResult, error) {
	h.t.Helper()
	ctx := h.t.Context()
	acct, err := h.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		h.t.Fatalf("GetMailAccountForSync: %v", err)
	}
	creds, err := h.svc.AccountCredentials(ctx, h.ws, h.userID, h.acctID)
	if err != nil {
		return mailboxSyncResult{}, err
	}
	return h.svc.runSyncAccountPOP3(ctx, acct, creds)
}

func (h *pop3Harness) mustSync() mailboxSyncResult {
	h.t.Helper()
	res, err := h.sync()
	if err != nil {
		h.t.Fatalf("sync: %v", err)
	}
	return res
}

func (h *pop3Harness) setRetention(retention string, days int64, onEmptyTrash bool) {
	h.t.Helper()
	if _, err := h.svc.UpdatePOP3Retention(h.t.Context(), h.ws, h.userID, h.acctID, UpdatePOP3RetentionParams{
		Retention: retention, RetentionDays: days, DeleteOnEmptyTrash: onEmptyTrash,
	}); err != nil {
		h.t.Fatalf("UpdatePOP3Retention: %v", err)
	}
}

func (h *pop3Harness) folder(role string) sqlcgen.MailFolder {
	h.t.Helper()
	f, err := localFolderByRole(h.t.Context(), h.store.Queries(), h.ws, h.acctID, role)
	if err != nil {
		h.t.Fatalf("folder %s: %v", role, err)
	}
	return f
}

func (h *pop3Harness) messages() []sqlcgen.MailMessage {
	h.t.Helper()
	var out []sqlcgen.MailMessage
	err := h.store.ReadTx(h.t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := h.store.Reader().QueryContext(ctx, `SELECT id FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ? ORDER BY id`, h.ws, h.acctID)
		if err != nil {
			return err
		}
		defer rows.Close()
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			ids = append(ids, id)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for _, id := range ids {
			m, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: h.ws, ID: id})
			if err != nil {
				return err
			}
			out = append(out, m)
		}
		return nil
	})
	if err != nil {
		h.t.Fatalf("messages: %v", err)
	}
	return out
}

func (h *pop3Harness) subjects() []string {
	var out []string
	for _, m := range h.messages() {
		out = append(out, m.Subject)
	}
	slices.Sort(out)
	return out
}

func (h *pop3Harness) serverSubjects() []string {
	var out []string
	for _, m := range h.box.POP3Messages() {
		parsed, _ := ParseMIME(m.Data)
		out = append(out, parsed.Subject)
	}
	slices.Sort(out)
	return out
}

func (h *pop3Harness) deliver(subject string) string {
	return h.box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "bob@example.test", To: []string{"alice@example.test"}, Subject: subject,
		Body: "Body of " + subject + " with a findable word zanzibar",
	})
}

func (h *pop3Harness) act(action, folderID string, ids ...string) {
	h.t.Helper()
	if _, err := h.svc.ActOnMessages(h.t.Context(), h.ws, h.userID, MessageActionParams{
		Action: action, MessageIDs: ids, FolderID: folderID,
	}); err != nil {
		h.t.Fatalf("%s: %v", action, err)
	}
}

func logCount(log []string, prefix string) int {
	n := 0
	for _, l := range log {
		if strings.HasPrefix(l, prefix) {
			n++
		}
	}
	return n
}

func TestPOP3SyncDownloadsOnceIntoLocalFoldersAndLeavesMailOnServer(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.deliver("First")
	h.deliver("Second")

	res := h.mustSync()
	if !res.progressMade {
		t.Fatal("first sync made no progress")
	}
	if got := h.subjects(); !slices.Equal(got, []string{"First", "Second"}) {
		t.Fatalf("local messages = %v", got)
	}
	folders, err := h.store.Queries().ListMailFoldersForAccount(t.Context(), sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: h.ws, MailAccountID: h.acctID})
	if err != nil {
		t.Fatal(err)
	}
	var roles []string
	for _, f := range folders {
		roles = append(roles, f.Role)
	}
	slices.Sort(roles)
	if want := []string{RoleArchive, RoleDrafts, RoleInbox, RoleSent, RoleTrash}; !slices.Equal(roles, want) {
		t.Fatalf("folder roles = %v, want %v", roles, want)
	}
	inbox := h.folder(RoleInbox)
	for _, m := range h.messages() {
		if m.FolderID != inbox.ID || m.Uidvalidity != localUIDValidity || m.BodyFetched != 1 {
			t.Fatalf("message %s: folder %s uidvalidity %d body_fetched %d", m.ID, m.FolderID, m.Uidvalidity, m.BodyFetched)
		}
		blob, err := h.store.Queries().GetMailBlob(t.Context(), sqlcgen.GetMailBlobParams{WorkspaceID: h.ws, Sha256: m.RawBlobSha256})
		if err != nil {
			t.Fatalf("blob of %s: %v", m.Subject, err)
		}
		if blob.Pinned != 1 {
			t.Fatalf("blob of %s is not pinned", m.Subject)
		}
	}

	// Indexed for search.
	found, err := h.svc.Search(t.Context(), h.ws, SearchParams{Query: "zanzibar"})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(found.Items) != 2 {
		t.Fatalf("search found %d messages, want 2", len(found.Items))
	}

	// The default keeps mail on the server, and the session ends with QUIT.
	log := h.fake.POP3Log()
	if n := logCount(log, "DELE"); n != 0 {
		t.Fatalf("sent %d DELE with retention keep: %v", n, log)
	}
	if log[len(log)-1] != "QUIT" {
		t.Fatalf("session did not end with QUIT: %v", log)
	}
	if got := h.serverSubjects(); len(got) != 2 {
		t.Fatalf("server holds %v, want both messages", got)
	}

	// A second run downloads nothing again.
	h.deliver("Third")
	h.mustSync()
	if got := h.subjects(); !slices.Equal(got, []string{"First", "Second", "Third"}) {
		t.Fatalf("after second sync local messages = %v", got)
	}
	if n := logCount(h.fake.POP3Log(), "RETR"); n != 3 {
		t.Fatalf("RETR sent %d times, want 3", n)
	}
}

func TestPOP3RetentionImmediateDeletesAfterCommitThenQuits(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.setRetention("immediate", 14, false)
	h.deliver("Gone soon")

	h.mustSync()
	log := h.fake.POP3Log()
	retr, dele := slices.Index(log, "RETR 1"), slices.Index(log, "DELE 1")
	if retr < 0 || dele < retr || log[len(log)-1] != "QUIT" {
		t.Fatalf("want RETR 1, then DELE 1, then QUIT: %v", log)
	}
	if got := h.serverSubjects(); len(got) != 0 {
		t.Fatalf("server still holds %v", got)
	}
	if got := h.subjects(); !slices.Equal(got, []string{"Gone soon"}) {
		t.Fatalf("local messages = %v", got)
	}
	seen, err := h.store.Queries().ListMailPOP3Seen(t.Context(), sqlcgen.ListMailPOP3SeenParams{WorkspaceID: h.ws, MailAccountID: h.acctID})
	if err != nil || len(seen) != 1 || seen[0].ServerDeletedAt == "" {
		t.Fatalf("seen = %+v, err %v; want one row marked deleted on the server", seen, err)
	}
}

func TestPOP3CrashBetweenDownloadAndDeleteNeitherLosesNorDuplicatesMail(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.setRetention("immediate", 14, false)
	h.deliver("Precious")
	h.fake.FailPOP3(fakemail.POP3Failure{Command: "DELE", Drop: true})

	if _, err := h.sync(); err == nil {
		t.Fatal("sync with a dropped DELE reported success")
	}
	if got := h.serverSubjects(); len(got) != 1 {
		t.Fatalf("server lost the message without a QUIT: %v", got)
	}
	if got := h.subjects(); !slices.Equal(got, []string{"Precious"}) {
		t.Fatalf("local messages = %v", got)
	}

	// The next session deletes it without downloading it again.
	h.mustSync()
	if got := h.subjects(); !slices.Equal(got, []string{"Precious"}) {
		t.Fatalf("after retry local messages = %v", got)
	}
	if n := logCount(h.fake.POP3Log(), "RETR"); n != 1 {
		t.Fatalf("RETR sent %d times, want 1", n)
	}
	if got := h.serverSubjects(); len(got) != 0 {
		t.Fatalf("server still holds %v", got)
	}
}

func TestPOP3CrashMidDownloadKeepsWhatWasCommitted(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.setRetention("immediate", 14, false)
	h.deliver("One")
	h.deliver("Two")
	h.fake.FailPOP3(fakemail.POP3Failure{Command: "RETR", Drop: true}) // the first RETR

	if _, err := h.sync(); err == nil {
		t.Fatal("sync with a dropped RETR reported success")
	}
	if n := logCount(h.fake.POP3Log(), "DELE"); n != 0 {
		t.Fatal("DELE sent in a session that broke while downloading")
	}
	if got := h.subjects(); len(got) != 0 {
		t.Fatalf("local messages = %v, want none", got)
	}
	h.mustSync()
	if got := h.subjects(); !slices.Equal(got, []string{"One", "Two"}) {
		t.Fatalf("local messages = %v", got)
	}
	if got := h.serverSubjects(); len(got) != 0 {
		t.Fatalf("server still holds %v", got)
	}
}

func TestPOP3RetentionDaysWaitsForTheDeadline(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.setRetention("days", 3, false)
	h.deliver("Old")
	h.mustSync()

	h.clk.Advance(3*24*time.Hour - time.Minute)
	h.mustSync()
	if n := logCount(h.fake.POP3Log(), "DELE"); n != 0 {
		t.Fatalf("DELE sent before the retention deadline: %v", h.fake.POP3Log())
	}
	h.clk.Advance(time.Minute)
	h.mustSync()
	if got := h.serverSubjects(); len(got) != 0 {
		t.Fatalf("server still holds %v after the deadline", got)
	}
	if got := h.subjects(); !slices.Equal(got, []string{"Old"}) {
		t.Fatalf("local messages = %v", got)
	}
}

func TestPOP3DeletedMailNeverDownloadsAgain(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		fake  fakemail.Options
		trash bool
	}{
		{name: "by UIDL"},
		{name: "by fingerprint without UIDL", fake: fakemail.Options{POP3DisableUIDL: true}},
		{name: "deleting on the server on empty Trash", trash: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h := newPOP3Harness(t, pop3HarnessOptions{fake: tc.fake})
			if tc.trash {
				h.setRetention("keep", 14, true)
			}
			h.deliver("Unwanted")
			h.mustSync()
			msgs := h.messages()
			if len(msgs) != 1 {
				t.Fatalf("got %d local messages", len(msgs))
			}
			sha := msgs[0].RawBlobSha256
			h.act(ActionTrash, "", msgs[0].ID)
			h.act(ActionDelete, h.folder(RoleTrash).ID, msgs[0].ID)
			if blob, err := h.store.Queries().GetMailBlob(t.Context(), sqlcgen.GetMailBlobParams{WorkspaceID: h.ws, Sha256: sha}); err == nil && blob.Pinned != 0 {
				t.Fatal("blob of a message deleted for good is still pinned")
			}

			h.mustSync()
			if got := h.subjects(); len(got) != 0 {
				t.Fatalf("deleted message downloaded again: %v", got)
			}
			if n := logCount(h.fake.POP3Log(), "RETR"); n != 1 {
				t.Fatalf("RETR sent %d times, want 1", n)
			}
			wantOnServer := 1
			if tc.trash {
				wantOnServer = 0
			}
			if got := h.serverSubjects(); len(got) != wantOnServer {
				t.Fatalf("server holds %v, want %d messages", got, wantOnServer)
			}
		})
	}
}

func TestPOP3RenumberedUIDLMatchesByFingerprint(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	raw := []byte("From: bob@example.test\r\nTo: alice@example.test\r\nSubject: Same\r\nMessage-ID: <same@example.test>\r\n\r\nhello\r\n")
	h.box.DeliverPOP3(raw)
	h.mustSync()
	// The server "loses" its UIDL: the same message comes back under a new one.
	h.setRetention("immediate", 14, false)
	h.mustSync() // deletes the original
	h.box.DeliverPOP3(raw)
	h.mustSync()
	if got := h.subjects(); !slices.Equal(got, []string{"Same"}) {
		t.Fatalf("local messages = %v, want one copy", got)
	}
	if n := logCount(h.fake.POP3Log(), "RETR"); n != 1 {
		t.Fatalf("RETR sent %d times, want 1", n)
	}
}

func TestPOP3RefusedPasswordPausesWithoutRetrying(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.box.FailPOP3Logins("-ERR [AUTH] Invalid credentials")

	_, err := h.sync()
	if !errors.Is(err, ErrMailAuthFailed) {
		t.Fatalf("err = %v, want ErrMailAuthFailed", err)
	}
	acct, err := h.store.Queries().GetMailAccount(t.Context(), sqlcgen.GetMailAccountParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		t.Fatal(err)
	}
	if acct.State != accountStatePaused {
		t.Fatalf("account state = %q, want paused", acct.State)
	}
	if _, err := h.sync(); !errors.Is(err, ErrMailAuthFailed) {
		t.Fatalf("second sync err = %v", err)
	}
	if n := h.box.POP3LoginAttempts(); n != 1 {
		t.Fatalf("password tried %d times, want 1", n)
	}
}

func TestPOP3TemporaryRefusalDoesNotPause(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.box.FailPOP3Logins("-ERR [SYS/TEMP] Try again later")
	_, err := h.sync()
	if err == nil || errors.Is(err, ErrMailAuthFailed) {
		t.Fatalf("err = %v, want a temporary failure", err)
	}
	acct, err := h.store.Queries().GetMailAccount(t.Context(), sqlcgen.GetMailAccountParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		t.Fatal(err)
	}
	if acct.State == accountStatePaused {
		t.Fatal("a temporary refusal paused the account")
	}
}

func TestPOP3NeverSendsThePasswordWithoutVerifiedTLS(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		o    pop3HarnessOptions
	}{
		{name: "untrusted certificate", o: pop3HarnessOptions{port: 995, security: SecurityTLS, trustCert: false}},
		{name: "STLS refused", o: pop3HarnessOptions{port: 110, security: SecurityStartTLS, trustCert: true, fake: fakemail.Options{POP3DisableSTLS: true}}},
		{name: "STLS untrusted certificate", o: pop3HarnessOptions{port: 110, security: SecurityStartTLS, trustCert: false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h := newPOP3Harness(t, tc.o)
			h.deliver("Secret")
			if _, err := h.sync(); err == nil {
				t.Fatal("sync succeeded")
			}
			for _, l := range h.fake.POP3Log() {
				if strings.HasPrefix(l, "USER") || strings.HasPrefix(l, "PASS") {
					t.Fatalf("sent %q without verified TLS: %v", l, h.fake.POP3Log())
				}
			}
		})
	}
}

func TestPOP3STLSSyncs(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{port: 110, security: SecurityStartTLS, trustCert: true})
	h.deliver("Over STLS")
	h.mustSync()
	if got := h.subjects(); !slices.Equal(got, []string{"Over STLS"}) {
		t.Fatalf("local messages = %v", got)
	}
}

func TestPOP3Fingerprint(t *testing.T) {
	t.Parallel()
	a := pop3Fingerprint([]byte("Subject: x\r\nMessage-ID: <a@b>\r\n\r\nbody"), 40)
	b := pop3Fingerprint([]byte("Subject: x\nMessage-ID: <a@b>\n\nother body"), 40)
	if a != b {
		t.Fatal("fingerprint depends on line endings or the body")
	}
	if a == pop3Fingerprint([]byte("Subject: x\r\nMessage-ID: <a@b>\r\n\r\nbody"), 41) {
		t.Fatal("fingerprint ignores the size")
	}
	if a == pop3Fingerprint([]byte("Subject: y\r\nMessage-ID: <a@b>\r\n\r\nbody"), 40) {
		t.Fatal("fingerprint ignores the header")
	}
}

func TestPOP3TriageStaysLocal(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.deliver("Keep me")
	h.mustSync()
	msg := h.messages()[0]
	archive := h.folder(RoleArchive)

	res, err := h.svc.ActOnMessages(t.Context(), h.ws, h.userID, MessageActionParams{Action: ActionArchive, MessageIDs: []string{msg.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if want := []MovedMessage{{MessageID: msg.ID, FromFolderID: msg.FolderID, WasUnread: true}}; !slices.Equal(res.Moved, want) {
		t.Fatalf("moved = %+v, want %+v", res.Moved, want)
	}
	h.act(ActionMarkRead, "", msg.ID)
	h.act(ActionFlag, "", msg.ID)
	got, err := h.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: h.ws, ID: msg.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got.FolderID != archive.ID || got.Uidvalidity != localUIDValidity || got.Uid < 1 {
		t.Fatalf("archived message at folder %s uidvalidity %d uid %d, want Archive with a local UID", got.FolderID, got.Uidvalidity, got.Uid)
	}
	if got.IsRead != 1 || got.IsFlagged != 1 {
		t.Fatalf("read %d flagged %d, want both set", got.IsRead, got.IsFlagged)
	}
	if archive = h.folder(RoleArchive); archive.TotalCount != 1 {
		t.Fatalf("Archive count = %d", archive.TotalCount)
	}
}

func TestPOP3SpamMarksReadAndUndo(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.deliver("Junk offer")
	h.deliver("Trash note")
	h.deliver("Explicit trash move")
	h.mustSync()
	bySubject := map[string]sqlcgen.MailMessage{}
	for _, m := range h.messages() {
		bySubject[m.Subject] = m
	}
	msg := bySubject["Junk offer"]
	trashMsg := bySubject["Trash note"]
	explicitMsg := bySubject["Explicit trash move"]
	inbox := h.folder(RoleInbox)
	trash := h.folder(RoleTrash)
	// POP3 accounts do not create a Spam folder by default; add one with the
	// spam role so local spam triage can target it.
	spamFolder, err := h.svc.CreateFolder(t.Context(), h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "Spam"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.Writer().ExecContext(t.Context(),
		`UPDATE mail_folders SET role = ? WHERE workspace_id = ? AND id = ?`, RoleSpam, h.ws, spamFolder.ID); err != nil {
		t.Fatal(err)
	}
	spam := h.folder(RoleSpam)

	// Flag all three messages (and pin trashMsg) before moving to hidden folders.
	h.act(ActionFlag, "", msg.ID)
	h.act(ActionFlag, "", trashMsg.ID)
	h.act(ActionPin, "", trashMsg.ID)
	h.act(ActionFlag, "", explicitMsg.ID)

	res, err := h.svc.ActOnMessages(t.Context(), h.ws, h.userID, MessageActionParams{
		Action:     ActionSpam,
		MessageIDs: []string{msg.ID},
		FolderID:   inbox.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(res.MessageIDs, []string{msg.ID}) {
		t.Fatalf("changed = %v, want [%s]", res.MessageIDs, msg.ID)
	}
	if want := []MovedMessage{{MessageID: msg.ID, FromFolderID: inbox.ID, WasUnread: true, WasFlagged: true}}; !slices.Equal(res.Moved, want) {
		t.Fatalf("moved = %+v, want %+v", res.Moved, want)
	}
	got, err := h.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: h.ws, ID: msg.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got.FolderID != spam.ID || got.IsRead != 1 || got.IsFlagged != 0 || !slices.Equal(decodeStringSlice(got.FlagsJson), []string{string(imap.FlagSeen)}) {
		t.Fatalf("spammed POP3 message = (folder=%s read=%d flagged=%d flags=%s), want spam folder read and unflagged", got.FolderID, got.IsRead, got.IsFlagged, got.FlagsJson)
	}
	if spam = h.folder(RoleSpam); spam.TotalCount != 1 || spam.UnreadCount != 0 {
		t.Fatalf("Spam counts after spam = %d/%d, want 1/0", spam.TotalCount, spam.UnreadCount)
	}

	// Trash clears flag, marks read, and clears pin on POP3.
	trashRes, err := h.svc.ActOnMessages(t.Context(), h.ws, h.userID, MessageActionParams{
		Action:     ActionTrash,
		MessageIDs: []string{trashMsg.ID},
		FolderID:   inbox.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := []MovedMessage{{MessageID: trashMsg.ID, FromFolderID: inbox.ID, WasUnread: true, WasFlagged: true}}; !slices.Equal(trashRes.Moved, want) {
		t.Fatalf("trash moved = %+v, want %+v", trashRes.Moved, want)
	}
	gotTrash, err := h.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: h.ws, ID: trashMsg.ID})
	if err != nil {
		t.Fatal(err)
	}
	if gotTrash.FolderID != trash.ID || gotTrash.IsRead != 1 || gotTrash.IsFlagged != 0 || gotTrash.PinnedAt != "" || !slices.Equal(decodeStringSlice(gotTrash.FlagsJson), []string{string(imap.FlagSeen)}) {
		t.Fatalf("trashed POP3 message = (folder=%s read=%d flagged=%d pinned=%q flags=%s), want Trash read+unflagged+unpinned",
			gotTrash.FolderID, gotTrash.IsRead, gotTrash.IsFlagged, gotTrash.PinnedAt, gotTrash.FlagsJson)
	}

	// Explicit ActionMove targeting Trash also marks read and clears flag on POP3.
	moveRes, err := h.svc.ActOnMessages(t.Context(), h.ws, h.userID, MessageActionParams{
		Action:              ActionMove,
		MessageIDs:          []string{explicitMsg.ID},
		DestinationFolderID: trash.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := []MovedMessage{{MessageID: explicitMsg.ID, FromFolderID: inbox.ID, WasUnread: true, WasFlagged: true}}; !slices.Equal(moveRes.Moved, want) {
		t.Fatalf("explicit move to Trash = %+v, want %+v", moveRes.Moved, want)
	}
	gotExplicit, err := h.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: h.ws, ID: explicitMsg.ID})
	if err != nil {
		t.Fatal(err)
	}
	if gotExplicit.FolderID != trash.ID || gotExplicit.IsRead != 1 || gotExplicit.IsFlagged != 0 {
		t.Fatalf("explicitly moved POP3 Trash message = (folder=%s read=%d flagged=%d), want Trash read+unflagged",
			gotExplicit.FolderID, gotExplicit.IsRead, gotExplicit.IsFlagged)
	}
	if inbox = h.folder(RoleInbox); inbox.TotalCount != 0 || inbox.UnreadCount != 0 {
		t.Fatalf("INBOX counts after moves = %d/%d, want 0/0", inbox.TotalCount, inbox.UnreadCount)
	}
	if trash = h.folder(RoleTrash); trash.TotalCount != 2 || trash.UnreadCount != 0 {
		t.Fatalf("Trash counts after moves = %d/%d, want 2/0", trash.TotalCount, trash.UnreadCount)
	}

	// Undo: move back to Inbox and restore unread + flagged (without re-pinning).
	if _, err := h.svc.ActOnMessages(t.Context(), h.ws, h.userID, MessageActionParams{
		Action:              ActionMove,
		MessageIDs:          []string{msg.ID, trashMsg.ID},
		DestinationFolderID: inbox.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ActOnMessages(t.Context(), h.ws, h.userID, MessageActionParams{
		Action:     ActionMarkUnread,
		MessageIDs: []string{msg.ID, trashMsg.ID},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ActOnMessages(t.Context(), h.ws, h.userID, MessageActionParams{
		Action:     ActionFlag,
		MessageIDs: []string{msg.ID, trashMsg.ID},
	}); err != nil {
		t.Fatal(err)
	}
	for _, mid := range []string{msg.ID, trashMsg.ID} {
		got, err = h.store.Queries().GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: h.ws, ID: mid})
		if err != nil {
			t.Fatal(err)
		}
		if got.FolderID != inbox.ID || got.IsRead != 0 || got.IsFlagged != 1 || got.PinnedAt != "" || !slices.Equal(decodeStringSlice(got.FlagsJson), []string{string(imap.FlagFlagged)}) {
			t.Fatalf("restored POP3 message %s = (folder=%s read=%d flagged=%d pinned=%q flags=%s), want INBOX unread+flagged+unpinned",
				mid, got.FolderID, got.IsRead, got.IsFlagged, got.PinnedAt, got.FlagsJson)
		}
	}
	if inbox = h.folder(RoleInbox); inbox.TotalCount != 2 || inbox.UnreadCount != 2 {
		t.Fatalf("INBOX counts after undo = %d/%d, want 2/2", inbox.TotalCount, inbox.UnreadCount)
	}
}

// A flag or move job left for a POP3 account finishes without dialling:
// an IMAP session against the POP3 server would fail and mark the account
// as unreachable.
func TestPOP3QueuedTriageJobNeverDials(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.deliver("Read me")
	h.mustSync()
	sessions := logCount(h.fake.POP3Log(), "USER")
	sess, _, closeFn, err := h.svc.openTriageSession(t.Context(), h.ws, h.acctID)
	if err != nil || sess != nil || closeFn != nil {
		t.Fatalf("openTriageSession = %v, %v, want nothing to do for a POP3 account", sess, err)
	}
	if got := logCount(h.fake.POP3Log(), "USER"); got != sessions {
		t.Fatalf("a triage session reached the POP3 server (%d logins, want %d)", got, sessions)
	}
	acct, err := h.store.Queries().GetMailAccount(t.Context(), sqlcgen.GetMailAccountParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		t.Fatal(err)
	}
	if acct.LastError != "" || acct.State == accountStatePaused {
		t.Fatalf("account state %q error %q after a triage session, want untouched", acct.State, acct.LastError)
	}
}

func TestPOP3SentMailStaysInLocalSent(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	acct, err := h.store.Queries().GetMailAccountForSync(t.Context(), sqlcgen.GetMailAccountForSyncParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		t.Fatal(err)
	}
	row := sqlcgen.MailOutbox{
		WorkspaceID:     h.ws,
		MailAccountID:   h.acctID,
		MessageIDHeader: "sent-1@example.test",
		RawMessage: []byte("From: alice@example.test\r\nTo: bob@example.test\r\nSubject: Sent locally\r\n" +
			"Message-ID: <sent-1@example.test>\r\nDate: Mon, 30 Nov 2026 12:00:00 +0000\r\n\r\nzanzibar\r\n"),
	}
	for range 2 { // a retried attempt must not file it twice
		state, err := h.svc.saveSentCopy(t.Context(), acct, row)
		if err != nil || state != SentCopyAppended {
			t.Fatalf("saveSentCopy = %q, %v", state, err)
		}
	}
	sent := h.folder(RoleSent)
	msgs := h.messages()
	if len(msgs) != 1 || msgs[0].FolderID != sent.ID || msgs[0].Subject != "Sent locally" || msgs[0].IsRead != 1 {
		t.Fatalf("messages = %+v, want one read copy in local Sent", msgs)
	}
	if len(h.serverSubjects()) != 0 {
		t.Fatal("the sent copy reached the POP3 server")
	}
	var pinned int64
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT pinned FROM mail_blobs WHERE workspace_id = ? AND sha256 = ?`, h.ws, msgs[0].RawBlobSha256).Scan(&pinned); err != nil {
		t.Fatal(err)
	}
	if pinned != 1 {
		t.Fatal("the sent copy's blob is evictable")
	}
}

func TestPOP3FoldersAreLocal(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	ctx := t.Context()
	h.deliver("File me")
	h.mustSync()
	msg := h.messages()[0]

	projects, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "Projects"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "Projects"}); !errors.Is(err, ErrFolderExists) {
		t.Fatalf("second create: %v, want ErrFolderExists", err)
	}
	child, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "2026", ParentFolderID: projects.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RenameFolder(ctx, h.ws, h.userID, h.folder(RoleTrash).ID, "Bin"); !errors.Is(err, ErrFolderProtected) {
		t.Fatalf("rename Trash: %v, want ErrFolderProtected", err)
	}
	if _, err := h.svc.RenameFolder(ctx, h.ws, h.userID, projects.ID, "Work"); err != nil {
		t.Fatal(err)
	}
	got, err := h.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: h.ws, ID: child.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got.ImapName != "Work/2026" {
		t.Fatalf("child after rename = %q, want Work/2026", got.ImapName)
	}

	if _, err := h.svc.ActOnMessages(ctx, h.ws, h.userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{msg.ID}, DestinationFolderID: child.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.DeleteFolder(ctx, h.ws, h.userID, projects.ID); !errors.Is(err, ErrFolderHasChildren) {
		t.Fatalf("delete parent: %v, want ErrFolderHasChildren", err)
	}
	var notEmpty *FolderNotEmptyError
	if err := h.svc.DeleteFolder(ctx, h.ws, h.userID, child.ID); !errors.As(err, &notEmpty) || notEmpty.Count != 1 {
		t.Fatalf("delete non-empty folder: %v", err)
	}
	h.act(ActionTrash, "", msg.ID)
	if err := h.svc.DeleteFolder(ctx, h.ws, h.userID, child.ID); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.DeleteFolder(ctx, h.ws, h.userID, projects.ID); err != nil {
		t.Fatal(err)
	}
	if n := logCount(h.fake.POP3Log(), "USER"); n != 1 {
		t.Fatalf("folder changes dialled the server: %d sign-ins, want the one sync", n)
	}
}

// A connection whose watch has stopped stays open when its context is
// cancelled straight after: a dial stops the watch and the caller then
// cancels the connect timeout while the session goes on. IMAP, SMTP and POP3
// connections share the watch.
func TestConnWatchStopKeepsConnectionOpen(t *testing.T) {
	t.Parallel()
	for range 500 {
		client, server := net.Pipe()
		ctx, cancel := context.WithCancel(t.Context())
		stop := cancelConnOnDone(ctx, client)
		stop()
		cancel()
		go func() { _, _ = server.Write([]byte("+OK\r\n")) }()
		buf := make([]byte, 5)
		if _, err := io.ReadFull(client, buf); err != nil {
			t.Fatalf("read after stop and cancel: %v", err)
		}
		_ = client.Close()
		_ = server.Close()
	}
}

// Two messages with the same headers and size are still two messages: both
// download, so deleting them from the server loses neither.
func TestPOP3LookAlikeMessagesBothDownload(t *testing.T) {
	t.Parallel()
	for _, noUIDL := range []bool{false, true} {
		h := newPOP3Harness(t, pop3HarnessOptions{fake: fakemail.Options{POP3DisableUIDL: noUIDL}})
		raw := []byte("From: bob@example.test\r\nTo: alice@example.test\r\nSubject: Twin\r\nMessage-ID: <twin@example.test>\r\n\r\nhello\r\n")
		h.box.DeliverPOP3(raw)
		h.box.DeliverPOP3(raw)
		h.mustSync()
		h.mustSync()
		if got := h.subjects(); !slices.Equal(got, []string{"Twin", "Twin"}) {
			t.Fatalf("noUIDL=%v: local messages = %v, want both copies", noUIDL, got)
		}
		if n := logCount(h.fake.POP3Log(), "RETR"); n != 2 {
			t.Fatalf("noUIDL=%v: RETR sent %d times, want 2", noUIDL, n)
		}
	}
}

// A server that repeats a UIDL still syncs: those messages are told apart
// by fingerprint.
func TestPOP3RepeatedUIDLStillSyncs(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	for _, subject := range []string{"First", "Second"} {
		raw := []byte("From: bob@example.test\r\nTo: alice@example.test\r\nSubject: " + subject + "\r\n\r\nhello\r\n")
		h.box.DeliverPOP3WithUIDL(raw, "same-uidl")
	}
	h.mustSync()
	h.mustSync()
	got := h.subjects()
	slices.Sort(got)
	if !slices.Equal(got, []string{"First", "Second"}) {
		t.Fatalf("local messages = %v, want First and Second once each", got)
	}
	if n := logCount(h.fake.POP3Log(), "RETR"); n != 2 {
		t.Fatalf("RETR sent %d times, want 2", n)
	}
}

// With neither UIDL nor TOP, the downloaded message is fingerprinted, so a
// second sync still adds nothing.
func TestPOP3WithoutUIDLOrTOPStillDedupes(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{fake: fakemail.Options{POP3DisableUIDL: true, POP3DisableTOP: true}})
	h.deliver("One")
	h.deliver("Two")
	h.mustSync()
	h.mustSync()
	got := h.subjects()
	slices.Sort(got)
	if !slices.Equal(got, []string{"One", "Two"}) {
		t.Fatalf("local messages = %v, want One and Two once each", got)
	}
}

// A maildrop another session holds is busy, not a refused password.
func TestPOP3LockedMaildropDoesNotPause(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.box.FailPOP3Logins("-ERR maildrop already locked")
	if _, err := h.sync(); err == nil || errors.Is(err, ErrMailAuthFailed) {
		t.Fatalf("err = %v, want a temporary failure", err)
	}
	acct, err := h.store.Queries().GetMailAccount(t.Context(), sqlcgen.GetMailAccountParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		t.Fatal(err)
	}
	if acct.State == accountStatePaused {
		t.Fatal("account paused for a locked maildrop")
	}
}

// Retention is read when the deletes are about to go out, not when the
// session started: switching back to keep mid-sync deletes nothing.
func TestPOP3RetentionChangedDuringSyncIsHonored(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.deliver("Keep me")
	h.setRetention("immediate", 14, false)
	ctx := t.Context()
	started, err := h.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		t.Fatal(err)
	}
	h.setRetention("keep", 14, false)
	creds, err := h.svc.AccountCredentials(ctx, h.ws, h.userID, h.acctID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.runSyncAccountPOP3(ctx, started, creds); err != nil {
		t.Fatalf("sync: %v", err)
	}
	if n := logCount(h.fake.POP3Log(), "DELE"); n != 0 {
		t.Fatalf("DELE sent %d times, want 0", n)
	}
	if got := h.serverSubjects(); !slices.Equal(got, []string{"Keep me"}) {
		t.Fatalf("server has %v, want the message kept", got)
	}
}

// A line longer than the read buffer arrives in pieces; a piece that starts
// with a dot is mid-line, so its dot is content, not stuffing.
func TestPOP3LongLineKeepsDotsMidLine(t *testing.T) {
	t.Parallel()
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	go func() {
		_, _ = server.Write([]byte(strings.Repeat("a", 16) + ".b\r\n..c\r\n.\r\n"))
	}()
	c := &pop3Conn{conn: client, br: bufio.NewReaderSize(client, 16)}
	got, err := c.readBody(1 << 20)
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.Repeat("a", 16) + ".b\r\n.c\r\n"; string(got) != want {
		t.Fatalf("body = %q, want %q", got, want)
	}
}

// A message taken out of a local folder into the composer keeps its UID on
// the draft, so that UID is never handed to another message.
func TestPOP3LocalUIDSkipsUIDsDraftsHold(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.mustSync() // creates the local folders
	drafts := h.folder(RoleDrafts)
	ctx := t.Context()
	now := db.FormatTime(h.clk.Now())
	if _, err := h.store.WriteQueries().CreateMailDraftFromRemote(ctx, sqlcgen.CreateMailDraftFromRemoteParams{
		ID: id.MustNew(id.PrefixMailDraft), WorkspaceID: h.ws, MailAccountID: h.acctID,
		ToJson: "[]", CcJson: "[]", BccJson: "[]", ReferencesJson: "[]",
		RemoteAccountID: h.acctID, RemoteFolderName: drafts.ImapName, RemoteUidvalidity: 1, RemoteUid: 41,
		CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	next, err := h.store.Queries().NextLocalMailUID(ctx, sqlcgen.NextLocalMailUIDParams{WorkspaceID: h.ws, FolderID: drafts.ID})
	if err != nil {
		t.Fatal(err)
	}
	if next != 42 {
		t.Fatalf("next UID = %d, want 42", next)
	}
}

// Snoozing POP3 mail makes a local Snoozed folder and moves the mail there
// and back without dialling anything.
func TestPOP3SnoozeStaysLocal(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	h.deliver("Later")
	h.mustSync()
	msg := h.messages()[0]
	ctx := t.Context()
	logins := logCount(h.fake.POP3Log(), "USER")

	if _, err := h.svc.Snooze(ctx, h.ws, h.userID, SnoozeParams{
		MessageIDs: []string{msg.ID}, WakeAt: h.clk.Now().Add(time.Hour),
	}); err != nil {
		t.Fatalf("Snooze: %v", err)
	}
	snoozed := h.folder(RoleSnoozed)
	got, err := h.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: h.ws, ID: msg.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got.FolderID != snoozed.ID || got.Uidvalidity != localUIDValidity {
		t.Fatalf("snoozed message in folder %s uidvalidity %d, want local Snoozed", got.FolderID, got.Uidvalidity)
	}

	if _, err := h.svc.Unsnooze(ctx, h.ws, h.userID, UnsnoozeParams{MessageIDs: []string{msg.ID}}); err != nil {
		t.Fatalf("Unsnooze: %v", err)
	}
	if got, err = h.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: h.ws, ID: msg.ID}); err != nil {
		t.Fatal(err)
	}
	if inbox := h.folder(RoleInbox); got.FolderID != inbox.ID {
		t.Fatalf("unsnoozed message in folder %s, want Inbox", got.FolderID)
	}
	if n := logCount(h.fake.POP3Log(), "USER"); n != logins {
		t.Fatalf("snooze signed in to the POP3 server %d times", n-logins)
	}
	acct, err := h.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: h.ws, ID: h.acctID})
	if err != nil {
		t.Fatal(err)
	}
	if acct.LastError != "" {
		t.Fatalf("account error = %q", acct.LastError)
	}
}

func TestPOP3TrashUsageThresholdBoundaries(t *testing.T) {
	t.Parallel()
	const (
		cap500 = DefaultPOP3TrashCapBytes
		warn75 = 375 << 20
	)
	cases := []struct {
		name string
		used int64
		want string
	}{
		{"negative clamped", -10, POP3TrashUsageLevelNormal},
		{"zero", 0, POP3TrashUsageLevelNormal},
		{"just below 75%", warn75 - 1, POP3TrashUsageLevelNormal},
		{"exact 75%", warn75, POP3TrashUsageLevelWarning},
		{"just below 100%", cap500 - 1, POP3TrashUsageLevelWarning},
		{"exact 100%", cap500, POP3TrashUsageLevelExceeded},
		{"above 100%", cap500 + (64 << 20), POP3TrashUsageLevelExceeded},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := pop3TrashUsageLevel(tc.used, cap500); got != tc.want {
				t.Fatalf("pop3TrashUsageLevel(%d, %d) = %q, want %q", tc.used, cap500, got, tc.want)
			}
		})
	}
}

func TestPOP3TrashSpamUsageAccountingAndNeverBlocksOrAutoDeletes(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	ctx := t.Context()

	for _, subj := range []string{"Alpha", "Beta", "Gamma", "Delta"} {
		h.deliver(subj)
	}
	h.mustSync()

	// Create a local Spam folder and assign RoleSpam.
	spamCreated, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "Spam"})
	if err != nil {
		t.Fatalf("CreateFolder(Spam): %v", err)
	}
	if _, err := h.svc.SetFolderRoles(ctx, h.ws, h.userID, h.acctID, []FolderRoleChoice{
		{Role: RoleSpam, FolderID: spamCreated.ID},
	}); err != nil {
		t.Fatalf("SetFolderRoles(spam): %v", err)
	}

	// Also add an IMAP account and a second POP3 account in the same Workspace
	// to prove IMAP never reports POP3 usage and POP3 accounts are accounted
	// independently per account (never summed across accounts).
	imapAcct, err := h.svc.CreateAccount(ctx, h.ws, h.userID, CreateAccountParams{
		Name: "Work IMAP", Email: "work@example.test", Provider: ProviderGeneric,
		IMAPHost: pop3TestHost, IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "work", IMAPPassword: "pw",
	})
	if err != nil {
		t.Fatalf("CreateAccount(IMAP): %v", err)
	}
	if imapAcct.POP3 != nil {
		t.Fatalf("IMAP account unexpectedly has POP3 block: %+v", imapAcct.POP3)
	}
	secondBox, err := h.fake.AddAccount("second-pop3", "second-pw")
	if err != nil {
		t.Fatalf("AddAccount(second-pop3): %v", err)
	}
	secondBox.DeliverPOP3Message(fakemail.SeedMessage{
		From: "bob@example.test", To: []string{"second@example.test"},
		Subject: "Second POP3 trash", Body: "Isolated POP3 account message",
	})
	secondPOP3, err := h.svc.CreateAccount(ctx, h.ws, h.userID, CreateAccountParams{
		Name: "Backup POP3", Email: "second@example.test", Provider: "pop3",
		IMAPHost: pop3TestHost, IMAPPort: 995, IMAPSecurity: SecurityTLS,
		IMAPUsername: "second-pop3", IMAPPassword: "second-pw",
	})
	if err != nil {
		t.Fatalf("CreateAccount(second POP3): %v", err)
	}
	secondRow, err := h.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: h.ws, ID: secondPOP3.ID})
	if err != nil {
		t.Fatalf("GetMailAccountForSync(second POP3): %v", err)
	}
	secondCreds, err := h.svc.AccountCredentials(ctx, h.ws, h.userID, secondPOP3.ID)
	if err != nil {
		t.Fatalf("AccountCredentials(second POP3): %v", err)
	}
	if _, err := h.svc.runSyncAccountPOP3(ctx, secondRow, secondCreds); err != nil {
		t.Fatalf("sync second POP3: %v", err)
	}
	var secondMsgID string
	if err := h.store.Reader().QueryRowContext(ctx,
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND mail_account_id = ?`, h.ws, secondPOP3.ID).Scan(&secondMsgID); err != nil {
		t.Fatalf("find second POP3 message: %v", err)
	}
	if _, err := h.store.Writer().ExecContext(ctx,
		`UPDATE mail_messages SET size_bytes = ? WHERE workspace_id = ? AND id = ?`, int64(380<<20), h.ws, secondMsgID); err != nil {
		t.Fatalf("set second POP3 message size: %v", err)
	}
	h.act(ActionTrash, "", secondMsgID)
	secondAfterTrash, err := h.svc.GetAccount(ctx, h.ws, secondPOP3.ID)
	if err != nil {
		t.Fatalf("GetAccount(second POP3): %v", err)
	}
	if secondAfterTrash.POP3 == nil || secondAfterTrash.POP3.TrashUsage == nil || secondAfterTrash.POP3.TrashUsage.UsedBytes != 380<<20 || secondAfterTrash.POP3.TrashUsage.Level != POP3TrashUsageLevelWarning {
		t.Fatalf("second POP3 TrashUsage = %+v, want 380 MiB warning", secondAfterTrash.POP3)
	}

	bySubject := map[string]sqlcgen.MailMessage{}
	for _, m := range h.messages() {
		bySubject[m.Subject] = m
	}
	trashFolder := h.folder(RoleTrash)
	spamFolder := h.folder(RoleSpam)

	assertUsage := func(wantTrash, wantSpam, wantUsed int64, wantLevel string) {
		t.Helper()
		acct, err := h.svc.GetAccount(ctx, h.ws, h.acctID)
		if err != nil {
			t.Fatalf("GetAccount: %v", err)
		}
		if acct.POP3 == nil || acct.POP3.TrashUsage == nil {
			t.Fatalf("GetAccount POP3.TrashUsage is nil: %+v", acct.POP3)
		}
		u := acct.POP3.TrashUsage
		if u.TrashBytes != wantTrash || u.SpamBytes != wantSpam || u.UsedBytes != wantUsed || u.CapBytes != DefaultPOP3TrashCapBytes || u.Level != wantLevel {
			t.Fatalf("GetAccount TrashUsage = %+v, want trash=%d spam=%d used=%d cap=%d level=%q",
				u, wantTrash, wantSpam, wantUsed, DefaultPOP3TrashCapBytes, wantLevel)
		}

		page, err := h.svc.ListAccounts(ctx, h.ws, "", 50)
		if err != nil {
			t.Fatalf("ListAccounts: %v", err)
		}
		var listed *MailAccountResource
		for i := range page.Items {
			if page.Items[i].ID == h.acctID {
				listed = &page.Items[i]
			}
			if page.Items[i].ID == imapAcct.ID && page.Items[i].POP3 != nil {
				t.Fatalf("ListAccounts IMAP account has POP3 block: %+v", page.Items[i].POP3)
			}
		}
		if listed == nil || listed.POP3 == nil || listed.POP3.TrashUsage == nil || *listed.POP3.TrashUsage != *u {
			t.Fatalf("ListAccounts TrashUsage mismatch: got %+v, want %+v", listed, u)
		}

		folders, err := h.svc.ListFolders(ctx, h.ws, h.acctID)
		if err != nil {
			t.Fatalf("ListFolders: %v", err)
		}
		seenTrash, seenSpam := false, false
		for _, f := range folders {
			switch f.Role {
			case RoleTrash:
				seenTrash = true
				if f.POP3TrashUsage == nil || *f.POP3TrashUsage != *u {
					t.Fatalf("Trash folder POP3TrashUsage = %+v, want %+v", f.POP3TrashUsage, u)
				}
			case RoleSpam:
				seenSpam = true
				if f.POP3TrashUsage == nil || *f.POP3TrashUsage != *u {
					t.Fatalf("Spam folder POP3TrashUsage = %+v, want %+v", f.POP3TrashUsage, u)
				}
			default:
				if f.POP3TrashUsage != nil {
					t.Fatalf("non-Trash/Spam folder %q (%s) unexpectedly has POP3TrashUsage: %+v", f.DisplayName, f.Role, f.POP3TrashUsage)
				}
			}
		}
		if !seenTrash || !seenSpam {
			t.Fatalf("expected both Trash and Spam folders in ListFolders, got %+v", folders)
		}
	}

	setSize := func(msgID string, size int64) {
		t.Helper()
		if _, err := h.store.Writer().ExecContext(ctx,
			`UPDATE mail_messages SET size_bytes = ? WHERE workspace_id = ? AND id = ?`,
			size, h.ws, msgID); err != nil {
			t.Fatalf("update size_bytes: %v", err)
		}
	}

	// Initially empty Trash and Spam -> 0 bytes, normal.
	assertUsage(0, 0, 0, POP3TrashUsageLevelNormal)

	// Inbox messages are excluded even when large.
	setSize(bySubject["Alpha"].ID, 200<<20)
	setSize(bySubject["Beta"].ID, 175<<20)
	setSize(bySubject["Gamma"].ID, 125<<20)
	setSize(bySubject["Delta"].ID, 25<<20)
	assertUsage(0, 0, 0, POP3TrashUsageLevelNormal)

	// Move Alpha (200 MiB) to Trash -> 200 MiB (40%, normal).
	h.act(ActionTrash, "", bySubject["Alpha"].ID)
	assertUsage(200<<20, 0, 200<<20, POP3TrashUsageLevelNormal)

	// Move Beta (175 MiB) to Spam -> combined 375 MiB (75%, warning).
	h.act(ActionSpam, "", bySubject["Beta"].ID)
	assertUsage(200<<20, 175<<20, 375<<20, POP3TrashUsageLevelWarning)

	// Move Gamma (125 MiB) to Trash -> combined 500 MiB (100%, exceeded).
	h.act(ActionTrash, "", bySubject["Gamma"].ID)
	assertUsage(325<<20, 175<<20, 500<<20, POP3TrashUsageLevelExceeded)

	// Moving Delta (25 MiB) to Trash and then to Spam is NEVER blocked above 100%.
	h.act(ActionTrash, "", bySubject["Delta"].ID)
	assertUsage(350<<20, 175<<20, 525<<20, POP3TrashUsageLevelExceeded)
	if _, err := h.svc.ActOnMessages(ctx, h.ws, h.userID, MessageActionParams{
		Action: ActionMove, MessageIDs: []string{bySubject["Delta"].ID}, DestinationFolderID: spamFolder.ID,
	}); err != nil {
		t.Fatalf("move to Spam above 100%% cap failed: %v", err)
	}
	assertUsage(325<<20, 200<<20, 525<<20, POP3TrashUsageLevelExceeded)

	// Advancing time (60 days), syncing, and running cache eviction NEVER auto-delete POP3 Trash/Spam mail.
	h.clk.Advance(60 * 24 * time.Hour)
	h.mustSync()
	if err := h.svc.enforceCacheLimit(ctx, h.ws); err != nil {
		t.Fatalf("enforceCacheLimit: %v", err)
	}
	if len(h.messages()) != 4 {
		t.Fatalf("POP3 messages auto-deleted above cap: got %d, want 4", len(h.messages()))
	}
	assertUsage(325<<20, 200<<20, 525<<20, POP3TrashUsageLevelExceeded)

	// Emptying Trash updates returned folder usage immediately while preserving Spam bytes.
	emptyTrashRes, err := h.svc.EmptyFolder(ctx, h.ws, h.userID, trashFolder.ID)
	if err != nil {
		t.Fatalf("EmptyFolder(Trash): %v", err)
	}
	if emptyTrashRes.Folder.POP3TrashUsage == nil || emptyTrashRes.Folder.POP3TrashUsage.TrashBytes != 0 || emptyTrashRes.Folder.POP3TrashUsage.SpamBytes != 200<<20 || emptyTrashRes.Folder.POP3TrashUsage.UsedBytes != 200<<20 || emptyTrashRes.Folder.POP3TrashUsage.Level != POP3TrashUsageLevelNormal {
		t.Fatalf("EmptyFolder(Trash) POP3TrashUsage = %+v, want 200 MiB Spam / normal", emptyTrashRes.Folder.POP3TrashUsage)
	}
	assertUsage(0, 200<<20, 200<<20, POP3TrashUsageLevelNormal)

	// Emptying Spam drops usage to 0.
	emptySpamRes, err := h.svc.EmptyFolder(ctx, h.ws, h.userID, spamFolder.ID)
	if err != nil {
		t.Fatalf("EmptyFolder(Spam): %v", err)
	}
	if emptySpamRes.Folder.POP3TrashUsage == nil || emptySpamRes.Folder.POP3TrashUsage.UsedBytes != 0 || emptySpamRes.Folder.POP3TrashUsage.Level != POP3TrashUsageLevelNormal {
		t.Fatalf("EmptyFolder(Spam) POP3TrashUsage = %+v, want 0 / normal", emptySpamRes.Folder.POP3TrashUsage)
	}
	assertUsage(0, 0, 0, POP3TrashUsageLevelNormal)

	// Confirm the second POP3 account's usage remained isolated and untouched.
	secondFinal, err := h.svc.GetAccount(ctx, h.ws, secondPOP3.ID)
	if err != nil {
		t.Fatalf("GetAccount(second POP3 final): %v", err)
	}
	if secondFinal.POP3 == nil || secondFinal.POP3.TrashUsage == nil || secondFinal.POP3.TrashUsage.UsedBytes != 380<<20 || secondFinal.POP3.TrashUsage.Level != POP3TrashUsageLevelWarning {
		t.Fatalf("second POP3 final TrashUsage = %+v, want 380 MiB warning untouched", secondFinal.POP3)
	}
}
