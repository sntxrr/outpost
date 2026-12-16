package mail

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestRuleViewScopeShows(t *testing.T) {
	t.Parallel()
	const target = "fld_target"
	const other = "fld_other"
	cases := []struct {
		name     string
		actions  []MailRuleAction
		folderID string
		role     string
		want     bool
	}{
		{"inbox always shows", nil, "fld_inbox", RoleInbox, true},
		{"view-only rule hides archive", nil, "fld_archive", RoleArchive, false},
		{"view-only rule hides custom folder", nil, other, "", false},
		{"move target shows", []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: target}}, target, "", true},
		{"other custom folder hidden", []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: target}}, other, "", false},
		{"move rule hides archive", []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: target}}, "fld_archive", RoleArchive, false},
		{"archive rule shows archive", []MailRuleAction{{Type: RuleActionArchive}}, "fld_archive", RoleArchive, true},
		{"archive rule hides sent", []MailRuleAction{{Type: RuleActionArchive}}, "fld_sent", RoleSent, false},
		{"move target in trash still hidden", []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: target}}, target, RoleTrash, false},
		{"move target in spam still hidden", []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: target}}, target, RoleSpam, false},
		{"move target in drafts still hidden", []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: target}}, target, RoleDrafts, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := ruleViewScopeFromActions(tc.actions).shows(tc.folderID, tc.role); got != tc.want {
				t.Fatalf("shows(%q, %q) = %v, want %v", tc.folderID, tc.role, got, tc.want)
			}
		})
	}
}

// inboxScopeFixture is one synced IMAP account plus lookup helpers shared by the
// Inbox-scope service tests.
type inboxScopeFixture struct {
	h      *viewsTestHarness
	box    *fakemail.Account
	acctID string
	now    time.Time
}

func newInboxScopeFixture(t *testing.T, now time.Time, extraFolders ...string) *inboxScopeFixture {
	t.Helper()
	h := newViewsTestHarness(t, now, nil)
	box, err := h.fake.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	createStandardMailboxes(t, box)
	for _, name := range extraFolders {
		if err := box.CreateMailbox(name); err != nil {
			t.Fatalf("CreateMailbox(%s): %v", name, err)
		}
	}
	return &inboxScopeFixture{h: h, box: box, now: now}
}

func (f *inboxScopeFixture) deliver(t *testing.T, mailbox, subject string, headers map[string]string, flags ...imap.Flag) {
	t.Helper()
	date := f.now.Add(-time.Hour)
	if headers == nil {
		headers = map[string]string{}
	}
	if _, ok := headers["Message-ID"]; !ok {
		headers["Message-ID"] = "<" + strings.ReplaceAll(subject, " ", "-") + "@example.test>"
	}
	seed := fakemail.SeedMessage{
		From:    "Sender <sender@example.test>",
		To:      []string{"alice@example.test"},
		Subject: subject,
		Body:    "Body for " + subject,
		Date:    date,
		Headers: headers,
		Flags:   flags,
	}
	if _, err := f.box.DeliverMessage(mailbox, seed); err != nil {
		t.Fatalf("DeliverMessage(%s, %s): %v", mailbox, subject, err)
	}
}

func (f *inboxScopeFixture) connect(t *testing.T) {
	t.Helper()
	acct, err := f.h.svc.CreateAccount(t.Context(), f.h.wsID, f.h.userID, CreateAccountParams{
		Provider: ProviderGeneric, Name: "Work", Email: "alice@example.test",
		IMAPHost: "imap.example.test", IMAPPort: 993, IMAPSecurity: SecurityTLS,
		IMAPUsername: "alice@example.test", IMAPPassword: "pw",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	f.acctID = acct.ID
	f.h.syncAccount(t, acct.ID)
	if err := f.h.mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() { _ = f.h.mgr.Shutdown(context.Background()) })
}

func (f *inboxScopeFixture) msgID(t *testing.T, subject string) string {
	t.Helper()
	var mid string
	if err := f.h.store.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = ?`, f.h.wsID, subject,
	).Scan(&mid); err != nil {
		t.Fatalf("msgID(%q): %v", subject, err)
	}
	return mid
}

func (f *inboxScopeFixture) folderID(t *testing.T, imapName string) string {
	t.Helper()
	var fid string
	if err := f.h.store.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND imap_name = ?`,
		f.h.wsID, f.acctID, imapName,
	).Scan(&fid); err != nil {
		t.Fatalf("folderID(%q): %v", imapName, err)
	}
	return fid
}

func (f *inboxScopeFixture) subjects(t *testing.T, viewID string) []string {
	t.Helper()
	page, err := f.h.svc.ListViewMessages(t.Context(), f.h.wsID, ListViewMessagesParams{ViewID: viewID, Limit: 50})
	if err != nil {
		t.Fatalf("ListViewMessages(%s): %v", viewID, err)
	}
	out := make([]string, 0, len(page.Items))
	for _, it := range page.Items {
		out = append(out, it.Subject)
	}
	slices.Sort(out)
	return out
}

// canMoveToInbox lists each conversation in viewID by subject with its
// CanMoveToInbox flag.
func (f *inboxScopeFixture) canMoveToInbox(t *testing.T, viewID string) map[string]bool {
	t.Helper()
	page, err := f.h.svc.ListViewConversations(t.Context(), f.h.wsID, ListViewConversationsParams{ViewID: viewID, Limit: 50})
	if err != nil {
		t.Fatalf("ListViewConversations(%s): %v", viewID, err)
	}
	out := make(map[string]bool, len(page.Items))
	for _, it := range page.Items {
		out[it.Subject] = it.CanMoveToInbox
	}
	return out
}

func (f *inboxScopeFixture) unread(t *testing.T, viewID string) int64 {
	t.Helper()
	views, err := f.h.svc.ListViews(t.Context(), f.h.wsID, true)
	if err != nil {
		t.Fatalf("ListViews: %v", err)
	}
	for _, v := range views.Items {
		if v.ID == viewID {
			return v.UnreadMessages
		}
	}
	t.Fatalf("ListViews: view %s missing", viewID)
	return 0
}

func (f *inboxScopeFixture) act(t *testing.T, params MessageActionParams) {
	t.Helper()
	if _, err := f.h.svc.ActOnMessages(t.Context(), f.h.wsID, f.h.userID, params); err != nil {
		t.Fatalf("ActOnMessages(%s): %v", params.Action, err)
	}
	f.h.mgr.Wake()
	if j := f.h.waitJobTerminal(t, KindMoveMessages); j.Status != jobs.StatusSucceeded {
		t.Fatalf("%s move job status = %s, want succeeded", params.Action, j.Status)
	}
}

func TestBuiltInViewsShowInboxMailOnly(t *testing.T) {
	t.Parallel()
	f := newInboxScopeFixture(t, time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC), "Projects")
	newsletter := func() map[string]string {
		return map[string]string{"List-Unsubscribe": "<https://news.example.test/unsub>"}
	}
	f.deliver(t, "INBOX", "Inbox Digest", newsletter())
	f.deliver(t, "Archive", "Archived Digest", newsletter())
	f.deliver(t, "Projects", "Filed Digest", newsletter())
	f.connect(t)
	// Keep archived mail unread so the count change below comes from the folder
	// scope, not from Archive marking the message read.
	if err := f.h.store.WriteQueries().SavePreferences(t.Context(), sqlcgen.SavePreferencesParams{
		WorkspaceID: f.h.wsID,
		Document:    `{"mail_mark_read_on_archive":false}`,
		Revision:    1,
		UpdatedAt:   "2026-12-15T10:00:00Z",
	}); err != nil {
		t.Fatalf("SavePreferences: %v", err)
	}

	// Unread newsletters outside Inbox are neither listed nor counted.
	if got := f.subjects(t, MailViewNewsletters); !slices.Equal(got, []string{"Inbox Digest"}) {
		t.Fatalf("newsletters = %v, want [Inbox Digest]", got)
	}
	if got := f.unread(t, MailViewNewsletters); got != 1 {
		t.Fatalf("newsletters unread = %d, want 1", got)
	}
	if got := f.canMoveToInbox(t, MailViewNewsletters); got["Inbox Digest"] {
		t.Fatalf("built-in view CanMoveToInbox = %v, want false for every row", got)
	}

	// Archiving takes the message out of the view and its count.
	inboxID := f.folderID(t, "INBOX")
	digestID := f.msgID(t, "Inbox Digest")
	f.act(t, MessageActionParams{Action: ActionArchive, MessageIDs: []string{digestID}, FolderID: inboxID})
	if got := f.subjects(t, MailViewNewsletters); len(got) != 0 {
		t.Fatalf("newsletters after archive = %v, want empty", got)
	}
	if got := f.unread(t, MailViewNewsletters); got != 0 {
		t.Fatalf("newsletters unread after archive = %d, want 0", got)
	}

	// Archived mail can't be added to or removed from a built-in view by hand.
	archivedID := f.msgID(t, "Inbox Digest")
	for _, action := range []string{MailViewOverrideAdd, MailViewOverrideRemove} {
		if _, err := f.h.svc.ApplyViewOverride(t.Context(), f.h.wsID, f.h.userID, ApplyViewOverrideParams{
			ViewID: MailViewNewsletters, Action: action, MessageIDs: []string{archivedID},
		}); !errors.Is(err, ErrInvalidMailView) {
			t.Fatalf("ApplyViewOverride(%s, archived) = %v, want ErrInvalidMailView", action, err)
		}
	}

	// Moving it back to Inbox brings it back, with its count.
	f.act(t, MessageActionParams{Action: ActionMove, MessageIDs: []string{archivedID}, DestinationFolderID: inboxID})
	if got := f.subjects(t, MailViewNewsletters); !slices.Equal(got, []string{"Inbox Digest"}) {
		t.Fatalf("newsletters after move back = %v, want [Inbox Digest]", got)
	}
	if got := f.unread(t, MailViewNewsletters); got != 1 {
		t.Fatalf("newsletters unread after move back = %d, want 1", got)
	}

	// A manual remove made in Inbox still holds after a trip through Archive.
	restoredID := f.msgID(t, "Inbox Digest")
	if _, err := f.h.svc.ApplyViewOverride(t.Context(), f.h.wsID, f.h.userID, ApplyViewOverrideParams{
		ViewID: MailViewNewsletters, Action: MailViewOverrideRemove, MessageIDs: []string{restoredID},
	}); err != nil {
		t.Fatalf("ApplyViewOverride(remove, inbox): %v", err)
	}
	f.act(t, MessageActionParams{Action: ActionArchive, MessageIDs: []string{restoredID}, FolderID: inboxID})
	f.act(t, MessageActionParams{Action: ActionMove, MessageIDs: []string{f.msgID(t, "Inbox Digest")}, DestinationFolderID: inboxID})
	if got := f.subjects(t, MailViewNewsletters); len(got) != 0 {
		t.Fatalf("newsletters after remove + archive round trip = %v, want empty", got)
	}
}

func TestRuleViewsShowInboxPlusFolderTheRuleFilesInto(t *testing.T) {
	t.Parallel()
	f := newInboxScopeFixture(t, time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC), "Receipts", "Projects")
	f.deliver(t, "INBOX", "Acme Invoice Inbox", nil)
	f.deliver(t, "Receipts", "Acme Invoice Filed", nil)
	f.deliver(t, "Projects", "Acme Invoice Elsewhere", nil)
	f.deliver(t, "Archive", "Acme Invoice Archived", nil)
	f.deliver(t, "Sent", "Acme Invoice Sent", nil, imap.FlagSeen)
	f.deliver(t, "Trash", "Acme Invoice Trashed", nil)
	f.connect(t)

	match := []MailRuleCondition{{Field: RuleFieldSubject, Operator: RuleOpContains, Value: "Acme Invoice"}}
	receiptsID := f.folderID(t, "Receipts")
	moveRule, err := f.h.svc.CreateRule(t.Context(), f.h.wsID, f.h.userID, CreateMailRuleParams{
		Name: "Acme to Receipts", MailAccountID: f.acctID, MatchMode: RuleMatchAll, Conditions: match,
		Actions:    []MailRuleAction{{Type: RuleActionMoveToFolder, FolderID: receiptsID}},
		ShowAsView: true,
	})
	if err != nil {
		t.Fatalf("CreateRule(move): %v", err)
	}
	if j := f.h.waitJobTerminal(t, KindRuleViewBackfill); j.Status != jobs.StatusSucceeded {
		t.Fatalf("move rule backfill = %s, want succeeded", j.Status)
	}

	// A rule that files mail into Receipts shows Inbox plus Receipts, nothing else.
	if got, want := f.subjects(t, moveRule.ID), []string{"Acme Invoice Filed", "Acme Invoice Inbox"}; !slices.Equal(got, want) {
		t.Fatalf("move rule view = %v, want %v", got, want)
	}
	if got := f.unread(t, moveRule.ID); got != 2 {
		t.Fatalf("move rule view unread = %d, want 2 (Inbox + Receipts)", got)
	}
	if got := f.canMoveToInbox(t, moveRule.ID); !got["Acme Invoice Filed"] || got["Acme Invoice Inbox"] {
		t.Fatalf("move rule CanMoveToInbox = %v, want true for the Receipts row only", got)
	}

	// Overrides work on mail in Receipts and are refused for mail in other folders.
	if _, err := f.h.svc.ApplyViewOverride(t.Context(), f.h.wsID, f.h.userID, ApplyViewOverrideParams{
		ViewID: moveRule.ID, Action: MailViewOverrideRemove, MessageIDs: []string{f.msgID(t, "Acme Invoice Filed")},
	}); err != nil {
		t.Fatalf("ApplyViewOverride(remove, Receipts): %v", err)
	}
	if got := f.subjects(t, moveRule.ID); !slices.Equal(got, []string{"Acme Invoice Inbox"}) {
		t.Fatalf("move rule view after manual remove = %v, want [Acme Invoice Inbox]", got)
	}
	for _, subject := range []string{"Acme Invoice Elsewhere", "Acme Invoice Archived"} {
		if _, err := f.h.svc.ApplyViewOverride(t.Context(), f.h.wsID, f.h.userID, ApplyViewOverrideParams{
			ViewID: moveRule.ID, Action: MailViewOverrideRemove, MessageIDs: []string{f.msgID(t, subject)},
		}); !errors.Is(err, ErrInvalidMailView) {
			t.Fatalf("ApplyViewOverride(remove, %s) = %v, want ErrInvalidMailView", subject, err)
		}
	}

	// A rule that archives shows Inbox plus Archive.
	archiveRule, err := f.h.svc.CreateRule(t.Context(), f.h.wsID, f.h.userID, CreateMailRuleParams{
		Name: "Acme to Archive", MatchMode: RuleMatchAll, Conditions: match,
		Actions:    []MailRuleAction{{Type: RuleActionArchive}},
		ShowAsView: true,
	})
	if err != nil {
		t.Fatalf("CreateRule(archive): %v", err)
	}
	if j := f.h.waitJobTerminal(t, KindRuleViewBackfill); j.Status != jobs.StatusSucceeded {
		t.Fatalf("archive rule backfill = %s, want succeeded", j.Status)
	}
	if got, want := f.subjects(t, archiveRule.ID), []string{"Acme Invoice Archived", "Acme Invoice Inbox"}; !slices.Equal(got, want) {
		t.Fatalf("archive rule view = %v, want %v", got, want)
	}
	if got := f.unread(t, archiveRule.ID); got != 2 {
		t.Fatalf("archive rule view unread = %d, want 2 (Inbox + Archive)", got)
	}
}
