package app_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// collectUntilJob reads the stream until a job of kind finishes and returns
// every frame up to it, so a test can check the events a run sent without
// waiting on one that may never come.
func (s *mailSSEStream) collectUntilJob(t *testing.T, kind, wantStatus string) []sseFrame {
	t.Helper()
	return s.collectUntilJobID(t, "", kind, wantStatus)
}

// collectUntilJobID reads the stream until the named job (or any job of kind
// when jobID is empty) finishes and returns every frame up to it.
func (s *mailSSEStream) collectUntilJobID(t *testing.T, jobID, kind, wantStatus string) []sseFrame {
	t.Helper()
	var frames []sseFrame
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for %s (%s): %v", kind, jobID, t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error waiting for %s (%s): %v", kind, jobID, err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed before %s (%s) finished", kind, jobID)
			}
			frames = append(frames, frame)
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if json.Unmarshal([]byte(frame.Data), &ev) != nil || ev.Kind != kind {
				continue
			}
			if jobID != "" && ev.JobID != jobID {
				continue
			}
			switch ev.Status {
			case "succeeded", "failed", "cancelled":
				if ev.Status != wantStatus {
					t.Fatalf("job %s (%s) finished %q, want %q (err=%s)", ev.JobID, ev.Kind, ev.Status, wantStatus, jobError(ev.LastError))
				}
				return frames
			}
		}
	}
}

// findFrame returns the data of the first frame named name that passes match.
// hasFrame reports whether frames holds a name event that match accepts.
func hasFrame(frames []sseFrame, name string, match func([]byte) bool) bool {
	for _, f := range frames {
		if f.Event == name && match([]byte(f.Data)) {
			return true
		}
	}
	return false
}

// collectUntilSyncReady returns the frames up to the account sync that ends
// "ready". A sync that was overtaken while it ran (new mail reported by the
// account's open connection, a Reconnect) ends without that status and
// queues the next sync, so one finished sync is not always the last.
func (s *mailSSEStream) collectUntilSyncReady(t *testing.T, accountID string) []sseFrame {
	t.Helper()
	frames := s.collectUntilJob(t, mail.KindSyncAccount, "succeeded")
	for !hasFrame(frames, sse.EventSyncStatus, syncStatus(accountID, "ready")) {
		frames = append(frames, s.collectUntilJob(t, mail.KindSyncAccount, "succeeded")...)
	}
	return frames
}

func findFrame(t *testing.T, frames []sseFrame, name string, match func([]byte) bool) []byte {
	t.Helper()
	for _, f := range frames {
		if f.Event == name && match([]byte(f.Data)) {
			return []byte(f.Data)
		}
	}
	t.Fatalf("no matching %s event among %d frames: %+v", name, len(frames), frames)
	return nil
}

func listMailFoldersHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, accountID string) map[string]mail.MailFolderResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath+"?account_id="+accountID, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var out struct {
		Items []mail.MailFolderResource `json:"items"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatal(err)
	}
	byName := make(map[string]mail.MailFolderResource, len(out.Items))
	for _, item := range out.Items {
		byName[item.IMAPName] = item
	}
	return byName
}

func subjectsInFolder(t *testing.T, f isolationFixture, cookie *http.Cookie, folderID string) map[string]mail.MailMessageSummary {
	t.Helper()
	page := listMailMessagesHTTP(t, f, cookie, "folder_id="+folderID+"&limit=200")
	out := make(map[string]mail.MailMessageSummary, len(page.Items))
	for _, m := range page.Items {
		out[m.Subject] = m
	}
	return out
}

func seedFolderAccount(t *testing.T, opts fakemail.Options) (*fakemail.Server, *fakemail.Account) {
	t.Helper()
	opts.Hostnames = []string{"imap.example.test"}
	fake, err := fakemail.Start(opts)
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	acct, err := fake.AddAccount("alice@example.test", "folders-pw")
	if err != nil {
		t.Fatal(err)
	}
	for _, mb := range []struct {
		name string
		attr imap.MailboxAttr
	}{
		{"Sent", imap.MailboxAttrSent},
		{"Drafts", imap.MailboxAttrDrafts},
		{"Archive", imap.MailboxAttrArchive},
		{"Trash", imap.MailboxAttrTrash},
		{"Junk", imap.MailboxAttrJunk},
		{"Projects", ""},
		{"Projects/Outpost", ""},
		{"Old", ""},
	} {
		var attrs []imap.MailboxAttr
		if mb.attr != "" {
			attrs = append(attrs, mb.attr)
		}
		if err := acct.CreateMailbox(mb.name, attrs...); err != nil {
			t.Fatalf("CreateMailbox %s: %v", mb.name, err)
		}
	}
	return fake, acct
}

func deliverSubject(t *testing.T, acct *fakemail.Account, mailbox, subject string, flags ...imap.Flag) imap.UID {
	t.Helper()
	uid, err := acct.DeliverMessage(mailbox, fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		To:      []string{"alice@example.test"},
		Subject: subject,
		Body:    "Body of " + subject,
		Date:    time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC),
		Flags:   flags,
		Headers: map[string]string{"Message-ID": "<" + strings.ReplaceAll(strings.ToLower(subject), " ", "-") + "@studio.example>"},
	})
	if err != nil {
		t.Fatalf("deliver %q to %s: %v", subject, mailbox, err)
	}
	return uid
}

// countsFor finds a mail.counts_updated event for accountID that reports
// folderID with the given counts.
func countsFor(accountID, folderID string, unread, total int64) func([]byte) bool {
	return func(data []byte) bool {
		var ev sse.MailCountsUpdatedEvent
		if json.Unmarshal(data, &ev) != nil || ev.AccountID != accountID {
			return false
		}
		for _, c := range ev.Folders {
			if c.FolderID == folderID && c.UnreadCount == unread && c.TotalCount == total {
				return true
			}
		}
		return false
	}
}

func syncStatus(accountID, state string) func([]byte) bool {
	return func(data []byte) bool {
		var ev sse.SyncStatusEvent
		return json.Unmarshal(data, &ev) == nil && ev.ConnectionID == accountID && ev.State == state
	}
}

// TestMailFolderSyncAnotherDeviceHTTP syncs a whole account over each
// incremental path (QRESYNC, CONDSTORE, plain UID fetch), then makes changes
// the way another mail app would: reads a message, deletes one, moves one to
// Archive, files new mail into a subfolder and removes a folder. The active
// poll on the test clock brings each change into Outpost.
func TestMailFolderSyncAnotherDeviceHTTP(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		opts fakemail.Options
	}{
		{name: "qresync"},
		{name: "condstore", opts: fakemail.Options{DisableQResync: true}},
		// No CONDSTORE, LIST-STATUS or SPECIAL-USE: plain UID fetch, one
		// STATUS per folder, and roles from folder names.
		{name: "plain", opts: fakemail.Options{DisableCondStore: true, DisableListStatus: true, DisableSpecialUse: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake, fakeAcct := seedFolderAccount(t, tc.opts)
			uidRead := deliverSubject(t, fakeAcct, "INBOX", "Read elsewhere")
			uidDeleted := deliverSubject(t, fakeAcct, "INBOX", "Deleted elsewhere")
			uidMoved := deliverSubject(t, fakeAcct, "INBOX", "Moved elsewhere")
			deliverSubject(t, fakeAcct, "Archive", "Already archived", imap.FlagSeen)
			deliverSubject(t, fakeAcct, "Projects/Outpost", "Project kickoff")
			deliverSubject(t, fakeAcct, "Old", "Old folder mail")

			f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
			stream := openMailSSE(t, f, f.aliceCookie)
			acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
				"name":          "Folders",
				"email":         "alice@example.test",
				"imap_host":     "imap.example.test",
				"imap_port":     993,
				"imap_security": "tls",
				"imap_username": "alice@example.test",
				"imap_password": "folders-pw",
			})
			triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

			folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
			wantRoles := map[string]string{
				"INBOX": "inbox", "Sent": "sent", "Drafts": "drafts", "Archive": "archive",
				"Trash": "trash", "Junk": "spam", "Projects": "", "Projects/Outpost": "", "Old": "",
			}
			if len(folders) != len(wantRoles) {
				t.Fatalf("folders = %v, want %d", folders, len(wantRoles))
			}
			for name, role := range wantRoles {
				if got := folders[name]; got.Role != role || got.DetectedRole != role {
					t.Errorf("folder %s role = %q detected %q, want %q", name, got.Role, got.DetectedRole, role)
				}
			}
			if got := folders["Projects/Outpost"]; got.ParentID != folders["Projects"].ID || got.DisplayName != "Outpost" {
				t.Errorf("Projects/Outpost = %+v, want child of %s named Outpost", got, folders["Projects"].ID)
			}
			inbox, archive, project := folders["INBOX"], folders["Archive"], folders["Projects/Outpost"]
			if inbox.UnreadCount != 3 || inbox.TotalCount != 3 || archive.UnreadCount != 0 || archive.TotalCount != 1 ||
				project.UnreadCount != 1 || project.TotalCount != 1 {
				t.Fatalf("counts inbox=%d/%d archive=%d/%d project=%d/%d, want 3/3 0/1 1/1",
					inbox.UnreadCount, inbox.TotalCount, archive.UnreadCount, archive.TotalCount, project.UnreadCount, project.TotalCount)
			}
			before := subjectsInFolder(t, f, f.aliceCookie, inbox.ID)
			if len(before) != 3 {
				t.Fatalf("inbox messages = %v, want 3", before)
			}

			// Another device reads one message, deletes one, moves one to
			// Archive, files new mail into a subfolder and removes a folder.
			if err := fakeAcct.SetFlags("INBOX", []imap.UID{uidRead}, imap.StoreFlagsAdd, imap.FlagSeen, imap.FlagFlagged); err != nil {
				t.Fatal(err)
			}
			if err := fakeAcct.SetFlags("INBOX", []imap.UID{uidDeleted}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
				t.Fatal(err)
			}
			if err := fakeAcct.Expunge("INBOX", uidDeleted); err != nil {
				t.Fatal(err)
			}
			if _, err := fakeAcct.Move("INBOX", "Archive", uidMoved); err != nil {
				t.Fatal(err)
			}
			deliverSubject(t, fakeAcct, "Projects/Outpost", "Project follow-up")
			if err := fakeAcct.DeleteMailbox("Old"); err != nil {
				t.Fatal(err)
			}

			// Alice has Outpost open, so the account is checked within 3
			// minutes. The counts and status go out as small SSE events.
			f.advanceWhenSyncsSettled(t, 3*time.Minute)
			// The open connection may have synced part of this already, so
			// the counts can arrive over several events. Read on until the
			// newest count for each folder is the final one and the deleted
			// folder is gone.
			want := map[string][2]int64{inbox.ID: {0, 1}, archive.ID: {1, 2}, project.ID: {2, 2}}
			caughtUp := func(frames []sseFrame) bool {
				got := map[string][2]int64{}
				for _, frame := range frames {
					if frame.Event != sse.EventMailCountsUpdated {
						continue
					}
					for _, leak := range []string{"Read elsewhere", "Body of", "samira@"} {
						if strings.Contains(frame.Data, leak) {
							t.Fatalf("mail.counts_updated carried message content %q: %s", leak, frame.Data)
						}
					}
					var counts sse.MailCountsUpdatedEvent
					if err := json.Unmarshal([]byte(frame.Data), &counts); err != nil {
						t.Fatal(err)
					}
					if counts.AccountID != acct.ID {
						continue
					}
					for _, c := range counts.Folders {
						got[c.FolderID] = [2]int64{c.UnreadCount, c.TotalCount}
					}
				}
				for id, w := range want {
					if got[id] != w {
						return false
					}
				}
				_, listed := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)["Old"]
				return !listed
			}
			frames := stream.collectUntilSyncReady(t, acct.ID)
			for !caughtUp(frames) {
				frames = append(frames, stream.collectUntilJob(t, mail.KindSyncAccount, "succeeded")...)
			}

			after := subjectsInFolder(t, f, f.aliceCookie, inbox.ID)
			if len(after) != 1 {
				t.Fatalf("inbox after = %v, want only %q", after, "Read elsewhere")
			}
			read := after["Read elsewhere"]
			if read.ID != before["Read elsewhere"].ID || !read.IsRead || !read.IsFlagged {
				t.Fatalf("read message = %+v, want same ID %s, read and flagged", read, before["Read elsewhere"].ID)
			}
			archived := subjectsInFolder(t, f, f.aliceCookie, archive.ID)
			if _, ok := archived["Moved elsewhere"]; !ok || len(archived) != 2 {
				t.Fatalf("archive after = %v, want the moved message beside the old one", archived)
			}
			if got := subjectsInFolder(t, f, f.aliceCookie, project.ID); len(got) != 2 {
				t.Fatalf("project folder after = %v, want 2 messages", got)
			}
			foldersAfter := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
			if _, ok := foldersAfter["Old"]; ok {
				t.Fatal("folder deleted on the server is still listed")
			}
			if got := foldersAfter["INBOX"]; got.UnreadCount != 0 || got.TotalCount != 1 {
				t.Fatalf("inbox counts after = %d/%d, want 0/1", got.UnreadCount, got.TotalCount)
			}
		})
	}
}

// TestMailFolderSyncExpungeOnlyHTTP covers an expunge that is the only change
// since the last sync, of the newest message in the folder. A CONDSTORE-only
// server need not raise HIGHESTMODSEQ for it (RFC 7162), and a QRESYNC fetch
// over 1:* never names the expunged newest UID, so both paths have to look
// past the mod-sequence to see it.
func TestMailFolderSyncExpungeOnlyHTTP(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		opts fakemail.Options
	}{
		{name: "qresync"},
		{name: "condstore", opts: fakemail.Options{DisableQResync: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake, fakeAcct := seedFolderAccount(t, tc.opts)
			deliverSubject(t, fakeAcct, "INBOX", "Stays")
			newest := deliverSubject(t, fakeAcct, "INBOX", "Expunged newest")

			f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
			stream := openMailSSE(t, f, f.aliceCookie)
			acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
				"name":          "Expunge",
				"email":         "alice@example.test",
				"imap_host":     "imap.example.test",
				"imap_port":     993,
				"imap_security": "tls",
				"imap_username": "alice@example.test",
				"imap_password": "folders-pw",
			})
			triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
			inbox := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)["INBOX"]

			// Another device marks the newest message deleted, Outpost syncs
			// that flag, then the device expunges it and changes nothing else.
			if err := fakeAcct.SetFlags("INBOX", []imap.UID{newest}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
				t.Fatal(err)
			}
			triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
			if got := subjectsInFolder(t, f, f.aliceCookie, inbox.ID); len(got) != 2 {
				t.Fatalf("inbox before expunge = %v, want 2", got)
			}
			if err := fakeAcct.Expunge("INBOX", newest); err != nil {
				t.Fatal(err)
			}
			triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

			after := subjectsInFolder(t, f, f.aliceCookie, inbox.ID)
			if _, ok := after["Stays"]; !ok || len(after) != 1 {
				t.Fatalf("inbox after expunge = %v, want only %q", after, "Stays")
			}
			if got := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)["INBOX"]; got.TotalCount != 1 {
				t.Fatalf("inbox total after expunge = %d, want 1", got.TotalCount)
			}
		})
	}
}

// TestMailFolderSyncUIDValidityResetHTTP recreates INBOX on the server, which
// gives it a new UIDVALIDITY and new UIDs. Outpost resyncs it and keeps each
// message's msg_ ID.
func TestMailFolderSyncUIDValidityResetHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	deliverSubject(t, fakeAcct, "INBOX", "First survivor")
	deliverSubject(t, fakeAcct, "INBOX", "Second survivor", imap.FlagSeen)
	// Two byte-identical copies of one message: each keeps its own row.
	deliverSubject(t, fakeAcct, "INBOX", "Twin", imap.FlagSeen)
	deliverSubject(t, fakeAcct, "INBOX", "Twin", imap.FlagSeen)

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Reset",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "folders-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	inbox := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)["INBOX"]
	before := subjectsInFolder(t, f, f.aliceCookie, inbox.ID)
	if len(before) != 3 || inbox.TotalCount != 4 {
		t.Fatalf("before = %v (total %d), want 3 subjects and 4 messages", before, inbox.TotalCount)
	}

	if err := fakeAcct.ResetUIDValidity("INBOX"); err != nil {
		t.Fatal(err)
	}
	deliverSubject(t, fakeAcct, "INBOX", "After reset")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	after := subjectsInFolder(t, f, f.aliceCookie, inbox.ID)
	if len(after) != 4 {
		t.Fatalf("after = %v, want 4 subjects", after)
	}
	page := listMailMessagesHTTP(t, f, f.aliceCookie, "folder_id="+inbox.ID+"&limit=200")
	twinIDs := map[string]bool{}
	for _, m := range page.Items {
		if m.Subject == "Twin" {
			twinIDs[m.ID] = true
		}
	}
	if len(twinIDs) != 2 {
		t.Fatalf("twin copies after reset = %v, want 2 distinct messages", twinIDs)
	}
	for _, subject := range []string{"First survivor", "Second survivor"} {
		if after[subject].ID != before[subject].ID {
			t.Errorf("%s: msg_ ID changed across UIDVALIDITY reset: %s -> %s", subject, before[subject].ID, after[subject].ID)
		}
	}
	if !after["Second survivor"].IsRead || after["First survivor"].IsRead {
		t.Errorf("flags lost across reset: %+v", after)
	}
	if got := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)["INBOX"]; got.UnreadCount != 2 || got.TotalCount != 5 {
		t.Errorf("inbox counts = %d/%d, want 2/5", got.UnreadCount, got.TotalCount)
	}
}

// TestMailFolderRoleOverridesHTTP covers Settings → Mail's folder-role
// choices: a User override wins over detection, survives the next sync, and
// a folder from another account is refused.
func TestMailFolderRoleOverridesHTTP(t *testing.T) {
	t.Parallel()
	fake, _ := seedFolderAccount(t, fakemail.Options{})
	if _, err := fake.AddAccount("bob@example.test", "bob-pw"); err != nil {
		t.Fatal(err)
	}

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	newAcct := func(user, pass string) mail.MailAccountResource {
		return createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
			"name":          user,
			"email":         user,
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": user,
			"imap_password": pass,
		})
	}
	acct := newAcct("alice@example.test", "folders-pw")
	other := newAcct("bob@example.test", "bob-pw")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, other.ID, "succeeded")
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	otherInbox := listMailFoldersHTTP(t, f, f.aliceCookie, other.ID)["INBOX"]

	rolesPath := mailAccountsPath + "/" + acct.ID + "/folder-roles"
	resp, body := doJSONReq(t, f.ti, http.MethodGet, rolesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var roles struct {
		Items []mail.MailFolderRoleResource `json:"items"`
	}
	if err := json.Unmarshal(body, &roles); err != nil {
		t.Fatal(err)
	}
	if i := slices.IndexFunc(roles.Items, func(r mail.MailFolderRoleResource) bool { return r.Role == "archive" }); i < 0 ||
		roles.Items[i].FolderID != folders["Archive"].ID || roles.Items[i].Overridden {
		t.Fatalf("roles = %+v, want archive detected on Archive", roles.Items)
	}

	// Archive goes to Projects; Spam is turned off.
	resp, body = doJSONReq(t, f.ti, http.MethodPut, rolesPath, map[string]any{
		"overrides": []map[string]string{
			{"role": "archive", "folder_id": folders["Projects"].ID},
			{"role": "spam", "folder_id": ""},
		},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// The choice holds through the next sync.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if got := folders["Projects"]; got.Role != "archive" || got.DetectedRole != "" {
		t.Errorf("Projects = role %q detected %q, want archive by override", got.Role, got.DetectedRole)
	}
	if got := folders["Archive"]; got.Role != "" || got.DetectedRole != "archive" {
		t.Errorf("Archive = role %q detected %q, want no role, detected archive", got.Role, got.DetectedRole)
	}
	if got := folders["Junk"]; got.Role != "" || got.DetectedRole != "spam" {
		t.Errorf("Junk = role %q detected %q, want spam turned off", got.Role, got.DetectedRole)
	}

	// Another account's folder is not found, and nothing changes.
	resp, body = doJSONReq(t, f.ti, http.MethodPut, rolesPath, map[string]any{
		"overrides": []map[string]string{{"role": "trash", "folder_id": otherInbox.ID}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-account folder: status %d, want 404: %s", resp.StatusCode, body)
	}
	if got := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)["Projects"]; got.Role != "archive" {
		t.Fatalf("refused request changed roles: Projects role %q", got.Role)
	}

	// An empty list goes back to detection.
	resp, body = doJSONReq(t, f.ti, http.MethodPut, rolesPath, map[string]any{"overrides": []any{}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	folders = listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if folders["Archive"].Role != "archive" || folders["Junk"].Role != "spam" || folders["Projects"].Role != "" {
		t.Fatalf("roles after reset = Archive %q Junk %q Projects %q", folders["Archive"].Role, folders["Junk"].Role, folders["Projects"].Role)
	}
}
