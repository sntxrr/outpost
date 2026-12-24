package mail

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestMailVIPsSQLConstraintsXORAndPartialUnique(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 16, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)
	ctx := t.Context()
	nowStr := db.FormatTime(now)

	// Seed a second Workspace so cross-Workspace uniqueness can be verified.
	user2ID := id.MustNew(id.PrefixUser)
	ws2ID := "wks_vip_other"
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: user2ID, Email: "other@example.test", Username: "other", DisplayName: "Other",
			StorageSlug: "other", Status: "active", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: ws2ID, UserID: user2ID, CreatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed user2 + ws2: %v", err)
	}

	cntID := id.MustNew(id.PrefixContact)

	// 1. CHECK enforces contact_id XOR email_address (and non-empty).
	badRows := []struct {
		name      string
		contactID any
		email     any
	}{
		{"both_null", nil, nil},
		{"both_set", cntID, "vip@example.test"},
		{"empty_contact", "", nil},
		{"empty_email", nil, ""},
	}
	for _, tc := range badRows {
		_, err := h.store.Writer().ExecContext(ctx,
			`INSERT INTO mail_vips (id, workspace_id, contact_id, email_address, created_at) VALUES (?, ?, ?, ?, ?)`,
			id.MustNew(id.PrefixMailVIP), h.wsID, tc.contactID, tc.email, nowStr,
		)
		if err == nil {
			t.Fatalf("case %s: expected CHECK constraint violation, got nil", tc.name)
		}
	}

	// 2. Partial unique indexes enforce uniqueness per Workspace while allowing same contact/email in another Workspace.
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO mail_vips (id, workspace_id, contact_id, email_address, created_at) VALUES (?, ?, ?, NULL, ?)`,
		id.MustNew(id.PrefixMailVIP), h.wsID, cntID, nowStr,
	); err != nil {
		t.Fatalf("insert contact VIP: %v", err)
	}
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO mail_vips (id, workspace_id, contact_id, email_address, created_at) VALUES (?, ?, ?, NULL, ?)`,
		id.MustNew(id.PrefixMailVIP), h.wsID, cntID, nowStr,
	); err == nil {
		t.Fatal("expected duplicate (workspace_id, contact_id) to fail")
	}
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO mail_vips (id, workspace_id, contact_id, email_address, created_at) VALUES (?, ?, ?, NULL, ?)`,
		id.MustNew(id.PrefixMailVIP), ws2ID, cntID, nowStr,
	); err != nil {
		t.Fatalf("same contact_id in another Workspace should succeed: %v", err)
	}

	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO mail_vips (id, workspace_id, contact_id, email_address, created_at) VALUES (?, ?, NULL, 'ceo@acme.test', ?)`,
		id.MustNew(id.PrefixMailVIP), h.wsID, nowStr,
	); err != nil {
		t.Fatalf("insert email VIP: %v", err)
	}
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO mail_vips (id, workspace_id, contact_id, email_address, created_at) VALUES (?, ?, NULL, 'ceo@acme.test', ?)`,
		id.MustNew(id.PrefixMailVIP), h.wsID, nowStr,
	); err == nil {
		t.Fatal("expected duplicate (workspace_id, email_address) to fail")
	}
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO mail_vips (id, workspace_id, contact_id, email_address, created_at) VALUES (?, ?, NULL, 'ceo@acme.test', ?)`,
		id.MustNew(id.PrefixMailVIP), ws2ID, nowStr,
	); err != nil {
		t.Fatalf("same email_address in another Workspace should succeed: %v", err)
	}
}

type nopContactsJobQueue struct{}

func (nopContactsJobQueue) EnqueueImportTx(context.Context, *sqlcgen.Queries, string, string, []byte) (string, error) {
	return "", nil
}

func (nopContactsJobQueue) RegisterImportJob(string, func(context.Context, contacts.ImportJobRun) error) error {
	return nil
}

func TestMailVIPsLiveContactResolutionTrashRestoreEditAndDelete(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 16, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)
	ctx := t.Context()

	contactsSvc, err := contacts.NewService(contacts.Options{
		Store:             h.store,
		Jobs:              nopContactsJobQueue{},
		Clock:             h.clk,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		ProviderOutbox:    contacts.NopProviderOutbox{},
		OnWorkspaceChange: h.svc.syncSvc.NotifyChange,
	})
	if err != nil {
		t.Fatalf("contacts.NewService: %v", err)
	}
	principal := &authctx.Principal{
		UserID:      h.userID,
		WorkspaceID: h.wsID,
	}
	origin := contacts.OriginUser(h.userID)

	var (
		book sqlcgen.AddressBook
		ada  sqlcgen.Contact
	)
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		book, cerr = contactsSvc.CreateAddressBookTx(ctx, q, origin, h.wsID, id.MustNew(id.PrefixAddressBook), "Personal")
		if cerr != nil {
			return cerr
		}
		ada, cerr = contactsSvc.CreateContactTx(ctx, q, origin, h.wsID, book.ID, contacts.Edit{
			FirstName: ptrString("Ada"),
			LastName:  ptrString("Lovelace"),
			Details: []contacts.Detail{
				{Kind: "EMAIL", Line: -1, Label: "work", Value: "Ada.Work@VIP.Test"},
				{Kind: "EMAIL", Line: -1, Label: "home", Value: "ada.home@vip.test"},
			},
		})
		return cerr
	}); err != nil {
		t.Fatalf("seed address book + Ada contact: %v", err)
	}

	createAccount := func(name, email string) MailAccountResource {
		t.Helper()
		acct, cerr := h.svc.CreateAccount(ctx, h.wsID, h.userID, CreateAccountParams{
			Provider:     ProviderPOP3,
			Name:         name,
			Email:        email,
			IMAPHost:     "pop.example.test",
			IMAPPort:     995,
			IMAPSecurity: SecurityTLS,
			IMAPUsername: email,
			IMAPPassword: "secret",
		})
		if cerr != nil {
			t.Fatalf("CreateAccount(%s): %v", name, cerr)
		}
		return acct
	}
	nowStr := db.FormatTime(now)
	folderByRole := func(accountID, role string) string {
		t.Helper()
		var fid string
		qerr := h.store.Reader().QueryRowContext(ctx,
			`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND role = ? LIMIT 1`,
			h.wsID, accountID, role,
		).Scan(&fid)
		if errors.Is(qerr, sql.ErrNoRows) {
			fid = id.MustNew(id.PrefixMailFolder)
			if _, ierr := h.store.Writer().ExecContext(ctx,
				`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, '/', ?, 1, ?, ?)`,
				fid, h.wsID, accountID, role, role, role, nowStr, nowStr,
			); ierr != nil {
				t.Fatalf("seed folder %s: %v", role, ierr)
			}
			return fid
		}
		if qerr != nil {
			t.Fatalf("folderByRole(%s, %s): %v", accountID, role, qerr)
		}
		return fid
	}

	acct1 := createAccount("Primary", "alice@example.test")
	acct2 := createAccount("Secondary", "alice2@example.test")
	inbox1 := folderByRole(acct1.ID, RoleInbox)
	archive1 := folderByRole(acct1.ID, RoleArchive)
	trash1 := folderByRole(acct1.ID, RoleTrash)
	spam1 := folderByRole(acct1.ID, RoleSpam)
	sent1 := folderByRole(acct1.ID, RoleSent)
	drafts1 := folderByRole(acct1.ID, RoleDrafts)
	inbox2 := folderByRole(acct2.ID, RoleInbox)
	var uidSeq int64
	seedMsg := func(acctID, folderID, threadID, fromAddr, subject string, isRead, isDraft bool, offset time.Duration) (string, string) {
		t.Helper()
		uidSeq++
		mid := id.MustNew(id.PrefixMessage)
		if threadID == "" {
			threadID = id.MustNew(id.PrefixThread)
		}
		ts := db.FormatTime(now.Add(offset))
		rInt, dInt := int64(0), int64(0)
		if isRead {
			rInt = 1
		}
		if isDraft {
			dInt = 1
		}
		if _, err := h.store.Writer().ExecContext(ctx, `
			INSERT INTO mail_messages (
				id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
				message_id_header, view_override_key, subject, from_name, from_address,
				from_json, to_json, sent_at, received_at, sort_at, is_read, is_draft, body_fetched,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'Sender', ?, '[]', '[]', ?, ?, ?, ?, ?, 1, ?, ?)
		`, mid, h.wsID, acctID, folderID, uidSeq, threadID,
			"vip-"+mid+"@test", "vip-"+mid+"@test", subject, fromAddr,
			ts, ts, ts, rInt, dInt, nowStr, nowStr); err != nil {
			t.Fatalf("seedMsg(%q): %v", subject, err)
		}
		return mid, threadID
	}

	// Past mail across both accounts + excluded folders.
	workMsgID, workThr := seedMsg(acct1.ID, inbox1, "", "ADA.WORK@VIP.TEST", "Board deck", false, false, -1*time.Minute)
	homeMsgID, _ := seedMsg(acct2.ID, inbox2, "", "ada.home@vip.test", "Dinner plans", false, false, -2*time.Minute)
	// Unread, so the Inbox-only scope shows in the counts as well as the lists.
	archivedMsgID, _ := seedMsg(acct1.ID, archive1, "", "ada.work@vip.test", "Archived note", false, false, -3*time.Minute)
	_, _ = seedMsg(acct1.ID, trash1, "", "ada.work@vip.test", "Trashed VIP", false, false, -4*time.Minute)
	_, _ = seedMsg(acct1.ID, spam1, "", "ada.work@vip.test", "Spam VIP", false, false, -5*time.Minute)
	_, _ = seedMsg(acct1.ID, sent1, "", "ada.work@vip.test", "Sent VIP", false, false, -6*time.Minute)
	_, _ = seedMsg(acct1.ID, drafts1, "", "ada.work@vip.test", "Draft VIP", false, true, -7*time.Minute)
	newAddrMsgID, _ := seedMsg(acct1.ID, inbox1, "", "ada.new@vip.test", "From new email", false, false, -8*time.Minute)
	rawMsgID, _ := seedMsg(acct1.ID, inbox1, "", "founder@partner.test", "Partnership", false, false, -9*time.Minute)

	seqBefore, err := h.store.Queries().GetWorkspaceLatestSeq(ctx, h.wsID)
	if err != nil {
		t.Fatalf("GetWorkspaceLatestSeq: %v", err)
	}

	var acct1VerBefore int64
	if err := h.store.Reader().QueryRowContext(ctx, `SELECT version FROM mail_accounts WHERE id = ?`, acct1.ID).Scan(&acct1VerBefore); err != nil {
		t.Fatal(err)
	}

	// 1. Adding Ada by contact_id immediately resolves both her email addresses across both accounts.
	vipContact, err := h.svc.CreateVIP(ctx, h.wsID, h.userID, CreateMailVIPParams{ContactID: ada.ID})
	if err != nil {
		t.Fatalf("CreateVIP(contact): %v", err)
	}
	if !id.IsValid(id.PrefixMailVIP, vipContact.ID) {
		t.Fatalf("VIP ID = %q, want valid mvp_ prefix", vipContact.ID)
	}
	if vipContact.Kind != MailVIPKindContact || vipContact.DisplayName != "Ada Lovelace" {
		t.Fatalf("vipContact = %+v, want Ada Lovelace contact", vipContact)
	}
	if !slices.Equal(vipContact.Emails, []string{"ada.work@vip.test", "ada.home@vip.test"}) {
		t.Fatalf("vipContact.Emails = %v, want work+home", vipContact.Emails)
	}

	assertVIPCounts := func(wantUnreadMsgs int64) {
		t.Helper()
		views, err := h.svc.ListViews(ctx, h.wsID, false)
		if err != nil {
			t.Fatalf("ListViews: %v", err)
		}
		if len(views.Items) == 0 || views.Items[0].ID != MailViewVIP || views.Items[0].SupportsOverrides {
			t.Fatalf("first view = %+v, want vip with SupportsOverrides=false", views.Items)
		}
		if views.Items[0].UnreadMessages != wantUnreadMsgs {
			t.Fatalf("VIP UnreadMessages = %d, want %d", views.Items[0].UnreadMessages, wantUnreadMsgs)
		}
	}
	assertVIPCounts(2) // workMsgID + homeMsgID (VIP shows Inbox mail only: archive/trash/spam/sent/draft excluded)

	// Verify workspace change log recorded mail / mail_vip upsert.
	changes, err := h.store.Queries().ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: h.wsID,
		Seq:         seqBefore,
		Limit:       20,
	})
	if err != nil {
		t.Fatalf("ListWorkspaceChangesSince: %v", err)
	}
	sawVIPChange := false
	for _, ch := range changes {
		if ch.Pillar == "mail" && ch.ResourceType == "mail_vip" && ch.ResourceID == vipContact.ID && ch.Op == string(wsync.OpUpsert) {
			sawVIPChange = true
		}
	}
	if !sawVIPChange {
		t.Fatalf("expected mail/mail_vip upsert change for %s, got %+v", vipContact.ID, changes)
	}

	// ListViewMessages("vip") returns work, home (NOT archived/trash/spam/sent/draft/newAddr/raw).
	vipMsgs, err := h.svc.ListViewMessages(ctx, h.wsID, ListViewMessagesParams{ViewID: MailViewVIP})
	if err != nil {
		t.Fatalf("ListViewMessages(vip): %v", err)
	}
	gotIDs := make([]string, 0, len(vipMsgs.Items))
	for _, m := range vipMsgs.Items {
		gotIDs = append(gotIDs, m.ID)
	}
	if !slices.Equal(gotIDs, []string{workMsgID, homeMsgID}) {
		t.Fatalf("VIP messages = %v, want [%s %s]", gotIDs, workMsgID, homeMsgID)
	}
	// The archived VIP message carries no "vip" view chip either.
	archivedDetail, err := h.svc.GetMessage(ctx, h.wsID, archivedMsgID)
	if err != nil {
		t.Fatalf("GetMessage(archived): %v", err)
	}
	if slices.Contains(archivedDetail.Views, MailViewVIP) {
		t.Fatalf("archived detail.Views = %v, want no vip", archivedDetail.Views)
	}

	// GetMessage and GetConversation include "vip" in Views dynamically.
	detail, err := h.svc.GetMessage(ctx, h.wsID, workMsgID)
	if err != nil {
		t.Fatalf("GetMessage: %v", err)
	}
	if !slices.Contains(detail.Views, MailViewVIP) {
		t.Fatalf("detail.Views = %v, want vip included", detail.Views)
	}
	conv, err := h.svc.GetConversation(ctx, h.wsID, workThr, false)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}
	if !slices.Contains(conv.Views, MailViewVIP) {
		t.Fatalf("conv.Views = %v, want vip included", conv.Views)
	}

	// Manual overrides and Undo on vip are rejected cleanly with ErrInvalidMailView.
	if _, err := h.svc.ApplyViewOverride(ctx, h.wsID, h.userID, ApplyViewOverrideParams{
		ViewID:     MailViewVIP,
		Action:     MailViewOverrideRemove,
		MessageIDs: []string{workMsgID},
	}); !errors.Is(err, ErrInvalidMailView) {
		t.Fatalf("ApplyViewOverride(vip) err = %v, want ErrInvalidMailView", err)
	}
	if _, err := h.svc.UndoViewOverride(ctx, h.wsID, h.userID, UndoViewOverrideParams{
		ViewID: MailViewVIP,
		Items:  []UndoViewOverrideItem{{MessageID: workMsgID}},
	}); !errors.Is(err, ErrInvalidMailView) {
		t.Fatalf("UndoViewOverride(vip) err = %v, want ErrInvalidMailView", err)
	}

	// 2. Editing the Contact's email addresses reflects IMMEDIATELY (replace ada.home@vip.test with ada.new@vip.test).
	_, existingDetails := contacts.Project(ada.Card)
	var updatedDetails []contacts.Detail
	for _, d := range existingDetails {
		if d.Kind == "EMAIL" && d.Value == "ada.home@vip.test" {
			d.Value = "ada.new@vip.test"
		}
		updatedDetails = append(updatedDetails, d)
	}
	ada, err = contactsSvc.EditContact(ctx, principal, origin, ada.ID, contacts.ContactETag(ada.ID, ada.Version), contacts.Edit{
		FirstName: ptrString("Ada"),
		LastName:  ptrString("Lovelace"),
		Details:   updatedDetails,
	})
	if err != nil {
		t.Fatalf("EditContact: %v", err)
	}
	vipMsgs, err = h.svc.ListViewMessages(ctx, h.wsID, ListViewMessagesParams{ViewID: MailViewVIP})
	if err != nil {
		t.Fatalf("ListViewMessages(vip) after edit: %v", err)
	}
	gotIDs = gotIDs[:0]
	for _, m := range vipMsgs.Items {
		gotIDs = append(gotIDs, m.ID)
	}
	if !slices.Equal(gotIDs, []string{workMsgID, newAddrMsgID}) {
		t.Fatalf("VIP messages after Contact edit = %v, want [%s %s]", gotIDs, workMsgID, newAddrMsgID)
	}

	// 3. Trashing the Contact stops VIP matching IMMEDIATELY.
	if err := contactsSvc.DeleteContact(ctx, principal, origin, ada.ID, contacts.ContactETag(ada.ID, ada.Version)); err != nil {
		t.Fatalf("DeleteContact (trash): %v", err)
	}
	assertVIPCounts(0)
	vipMsgs, err = h.svc.ListViewMessages(ctx, h.wsID, ListViewMessagesParams{ViewID: MailViewVIP})
	if err != nil {
		t.Fatalf("ListViewMessages(vip) while trashed: %v", err)
	}
	if len(vipMsgs.Items) != 0 {
		t.Fatalf("VIP messages while Contact trashed = %v, want empty", vipMsgs.Items)
	}
	vipList, err := h.svc.ListVIPs(ctx, h.wsID)
	if err != nil {
		t.Fatalf("ListVIPs while trashed: %v", err)
	}
	if len(vipList.Items) != 0 || len(vipList.ResolvedEmails) != 0 {
		t.Fatalf("ListVIPs while Contact trashed = %+v, want empty", vipList)
	}

	// 4. Restoring the Contact from Trash resumes VIP matching IMMEDIATELY!
	restored, err := contactsSvc.RestoreTrashContact(ctx, principal, origin, ada.ID)
	if err != nil {
		t.Fatalf("RestoreTrashContact: %v", err)
	}
	assertVIPCounts(2) // workMsgID + newAddrMsgID
	vipMsgs, err = h.svc.ListViewMessages(ctx, h.wsID, ListViewMessagesParams{ViewID: MailViewVIP})
	if err != nil {
		t.Fatalf("ListViewMessages(vip) after restore: %v", err)
	}
	if len(vipMsgs.Items) != 2 {
		t.Fatalf("VIP messages after Contact restore = %d, want 2", len(vipMsgs.Items))
	}

	// 5. Permanently deleting the Contact from Trash removes the mail_vips row via trigger.
	if err := contactsSvc.DeleteContact(ctx, principal, origin, restored.ID, contacts.ContactETag(restored.ID, restored.Version)); err != nil {
		t.Fatalf("DeleteContact before permanent delete: %v", err)
	}
	if err := contactsSvc.PermanentDeleteTrashContact(ctx, principal, restored.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashContact: %v", err)
	}
	var remainingVIPRows int
	if err := h.store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_vips WHERE id = ?`, vipContact.ID).Scan(&remainingVIPRows); err != nil {
		t.Fatal(err)
	}
	if remainingVIPRows != 0 {
		t.Fatalf("expected mail_vips row %s to cascade-delete after permanent contact delete, got count=%d", vipContact.ID, remainingVIPRows)
	}

	// 6. Raw email VIP: normalizes case, matches past mail, rejects duplicate, and deletes cleanly.
	vipEmail, err := h.svc.CreateVIP(ctx, h.wsID, h.userID, CreateMailVIPParams{EmailAddress: "  FOUNDER@Partner.Test  "})
	if err != nil {
		t.Fatalf("CreateVIP(email): %v", err)
	}
	if vipEmail.Kind != MailVIPKindEmail || vipEmail.EmailAddress != "founder@partner.test" {
		t.Fatalf("vipEmail = %+v, want normalized founder@partner.test", vipEmail)
	}
	if _, err := h.svc.CreateVIP(ctx, h.wsID, h.userID, CreateMailVIPParams{EmailAddress: "founder@partner.test"}); !errors.Is(err, ErrMailVIPExists) {
		t.Fatalf("duplicate CreateVIP err = %v, want ErrMailVIPExists", err)
	}
	assertVIPCounts(1)
	vipMsgs, err = h.svc.ListViewMessages(ctx, h.wsID, ListViewMessagesParams{ViewID: MailViewVIP})
	if err != nil || len(vipMsgs.Items) != 1 || vipMsgs.Items[0].ID != rawMsgID {
		t.Fatalf("VIP messages for raw email = %+v err=%v, want [%s]", vipMsgs.Items, err, rawMsgID)
	}
	if err := h.svc.DeleteVIP(ctx, h.wsID, h.userID, vipEmail.ID); err != nil {
		t.Fatalf("DeleteVIP: %v", err)
	}
	assertVIPCounts(0)

	// 7. Direct SQL DELETE FROM contacts (no contact_trash row, e.g. Address Book / sync delete) cascades mail_vips.
	var grace sqlcgen.Contact
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		grace, cerr = contactsSvc.CreateContactTx(ctx, q, origin, h.wsID, book.ID, contacts.Edit{
			FirstName: ptrString("Grace"),
			LastName:  ptrString("Hopper"),
			Details:   []contacts.Detail{{Kind: "EMAIL", Line: -1, Value: "grace@navy.test"}},
		})
		return cerr
	}); err != nil {
		t.Fatalf("CreateContactTx(grace): %v", err)
	}
	graceVIP, err := h.svc.CreateVIP(ctx, h.wsID, h.userID, CreateMailVIPParams{ContactID: grace.ID})
	if err != nil {
		t.Fatalf("CreateVIP(grace): %v", err)
	}
	if _, err := h.store.Writer().ExecContext(ctx, `DELETE FROM contacts WHERE id = ?`, grace.ID); err != nil {
		t.Fatalf("direct delete contact: %v", err)
	}
	var graceRowID string
	err = h.store.Reader().QueryRowContext(ctx, `SELECT id FROM mail_vips WHERE id = ?`, graceVIP.ID).Scan(&graceRowID)
	if !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected direct contact delete to remove mail_vips row, got id=%q err=%v", graceRowID, err)
	}

	// Zero mail_accounts.version bumps across all VIP mutations.
	var acct1VerAfter int64
	if err := h.store.Reader().QueryRowContext(ctx, `SELECT version FROM mail_accounts WHERE id = ?`, acct1.ID).Scan(&acct1VerAfter); err != nil {
		t.Fatal(err)
	}
	if acct1VerAfter != acct1VerBefore {
		t.Fatalf("mail_accounts.version bumped from %d to %d during VIP operations", acct1VerBefore, acct1VerAfter)
	}
}

func ptrString(s string) *string { return &s }

func TestMailVIPsQueryUsesFromIndex(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 16, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)
	ctx := t.Context()

	queries := map[string]string{
		"CountUnreadVIPMail": `
			EXPLAIN QUERY PLAN
			SELECT
				CAST(COUNT(DISTINCT m.id) AS INTEGER),
				CAST(COUNT(DISTINCT CASE WHEN m.thread_id <> '' THEN m.thread_id ELSE m.id END) AS INTEGER)
			FROM mail_messages m
			JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
			WHERE m.workspace_id = ?
			  AND m.is_read = 0
			  AND m.is_draft = 0
			  AND m.from_address <> ''
			  AND f.role NOT IN ('trash', 'spam', 'drafts', 'sent')
			  AND lower(trim(m.from_address)) IN (SELECT value FROM json_each(CAST(? AS TEXT)))`,
		"ListVIPMailMessagesBefore": `
			EXPLAIN QUERY PLAN
			SELECT m.*
			FROM mail_messages m INDEXED BY idx_mail_messages_workspace_from_sort
			JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
			WHERE m.workspace_id = ?
			  AND m.is_draft = 0
			  AND m.from_address <> ''
			  AND f.role NOT IN ('trash', 'spam', 'drafts', 'sent')
			  AND lower(trim(m.from_address)) IN (SELECT value FROM json_each(CAST(? AS TEXT)))
			ORDER BY m.sort_at DESC, m.id DESC
			LIMIT 25`,
		"ListVIPMailConversationHeadsBefore": `
			EXPLAIN QUERY PLAN
			SELECT m.*
			FROM mail_messages m INDEXED BY idx_mail_messages_workspace_from_sort
			JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
			WHERE m.workspace_id = ?
			  AND m.is_draft = 0
			  AND m.from_address <> ''
			  AND f.role NOT IN ('trash', 'spam', 'drafts', 'sent')
			  AND lower(trim(m.from_address)) IN (SELECT value FROM json_each(CAST(? AS TEXT)))
			  AND NOT EXISTS (
			      SELECT 1
			      FROM mail_messages n INDEXED BY idx_mail_messages_workspace_from_sort
			      JOIN mail_folders nf ON nf.id = n.folder_id AND nf.workspace_id = n.workspace_id
			      WHERE n.workspace_id = m.workspace_id
			        AND m.thread_id <> ''
			        AND n.thread_id = m.thread_id
			        AND n.is_draft = 0
			        AND n.from_address <> ''
			        AND nf.role NOT IN ('trash', 'spam', 'drafts', 'sent')
			        AND lower(trim(n.from_address)) IN (SELECT value FROM json_each(CAST('["ada@vip.test"]' AS TEXT)))
			        AND (n.sort_at, n.id) > (m.sort_at, m.id)
			  )
			ORDER BY m.sort_at DESC, m.id DESC
			LIMIT 25`,
	}

	for name, sqlText := range queries {
		rows, err := h.store.Reader().QueryContext(ctx, sqlText, h.wsID, `["ada@vip.test"]`)
		if err != nil {
			t.Fatalf("%s explain: %v", name, err)
		}
		var plans []string
		for rows.Next() {
			var idCol, parent, notused int
			var detail string
			if err := rows.Scan(&idCol, &parent, &notused, &detail); err != nil {
				t.Fatal(err)
			}
			plans = append(plans, detail)
		}
		_ = rows.Close()
		joined := strings.Join(plans, "\n")
		usedFromSort := strings.Contains(joined, "idx_mail_messages_workspace_from_sort")
		usedFromNorm := strings.Contains(joined, "idx_mail_messages_workspace_from_norm")
		if name == "CountUnreadVIPMail" {
			if !usedFromSort && !usedFromNorm {
				t.Fatalf("%s did not use a normalized from_address index; plan:\n%s", name, joined)
			}
		} else if !usedFromSort {
			t.Fatalf("%s did not use idx_mail_messages_workspace_from_sort; plan:\n%s", name, joined)
		}
	}
}

func TestMailVIPsSurviveContactMerge(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 16, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)
	ctx := t.Context()

	contactsSvc, err := contacts.NewService(contacts.Options{
		Store:             h.store,
		Jobs:              nopContactsJobQueue{},
		Clock:             h.clk,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		ProviderOutbox:    contacts.NopProviderOutbox{},
		OnWorkspaceChange: h.svc.syncSvc.NotifyChange,
	})
	if err != nil {
		t.Fatalf("contacts.NewService: %v", err)
	}
	principal := &authctx.Principal{
		UserID:      h.userID,
		WorkspaceID: h.wsID,
	}
	origin := contacts.OriginUser(h.userID)

	var book sqlcgen.AddressBook
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		book, cerr = contactsSvc.CreateAddressBookTx(ctx, q, origin, h.wsID, id.MustNew(id.PrefixAddressBook), "Team")
		return cerr
	}); err != nil {
		t.Fatalf("CreateAddressBookTx: %v", err)
	}
	createContact := func(first, last, email string) sqlcgen.Contact {
		t.Helper()
		var out sqlcgen.Contact
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var cerr error
			out, cerr = contactsSvc.CreateContactTx(ctx, q, origin, h.wsID, book.ID, contacts.Edit{
				FirstName: ptrString(first),
				LastName:  ptrString(last),
				Details:   []contacts.Detail{{Kind: "EMAIL", Line: -1, Value: email}},
			})
			return cerr
		}); err != nil {
			t.Fatalf("CreateContactTx(%s): %v", email, err)
		}
		return out
	}

	// Case 1: duplicate is VIP, survivor is not -> survivor inherits the VIP row after merge.
	survivor := createContact("Ada", "Lovelace", "ada.survivor@vip.test")
	dupVIP := createContact("Ada", "Dup", "ada.dup@vip.test")
	if _, err := h.svc.CreateVIP(ctx, h.wsID, h.userID, CreateMailVIPParams{ContactID: dupVIP.ID}); err != nil {
		t.Fatalf("CreateVIP(dupVIP): %v", err)
	}
	merged, err := contactsSvc.MergeContacts(ctx, principal, origin, book.ID, contacts.MergeRequest{
		SurvivorID: survivor.ID,
		Confirmed:  true,
		Contacts: []contacts.MergeSelection{
			{ID: survivor.ID, IfMatch: contacts.ContactETag(survivor.ID, survivor.Version)},
			{ID: dupVIP.ID, IfMatch: contacts.ContactETag(dupVIP.ID, dupVIP.Version)},
		},
	})
	if err != nil {
		t.Fatalf("MergeContacts (dup VIP -> non-VIP survivor): %v", err)
	}
	list1, err := h.svc.ListVIPs(ctx, h.wsID)
	if err != nil {
		t.Fatalf("ListVIPs after first merge: %v", err)
	}
	if len(list1.Items) != 1 || list1.Items[0].ContactID != merged.ID {
		t.Fatalf("expected 1 VIP on survivor %s, got %+v", merged.ID, list1.Items)
	}
	if !slices.Contains(list1.ResolvedEmails, "ada.survivor@vip.test") || !slices.Contains(list1.ResolvedEmails, "ada.dup@vip.test") {
		t.Fatalf("expected both merged emails in ResolvedEmails, got %v", list1.ResolvedEmails)
	}

	// Case 2: both survivor and another duplicate are VIPs -> merge succeeds with 1 VIP row on survivor.
	dupVIP2 := createContact("Ada", "Third", "ada.third@vip.test")
	if _, err := h.svc.CreateVIP(ctx, h.wsID, h.userID, CreateMailVIPParams{ContactID: dupVIP2.ID}); err != nil {
		t.Fatalf("CreateVIP(dupVIP2): %v", err)
	}
	merged2, err := contactsSvc.MergeContacts(ctx, principal, origin, book.ID, contacts.MergeRequest{
		SurvivorID: merged.ID,
		Confirmed:  true,
		Contacts: []contacts.MergeSelection{
			{ID: merged.ID, IfMatch: contacts.ContactETag(merged.ID, merged.Version)},
			{ID: dupVIP2.ID, IfMatch: contacts.ContactETag(dupVIP2.ID, dupVIP2.Version)},
		},
	})
	if err != nil {
		t.Fatalf("MergeContacts (both VIP): %v", err)
	}
	list2, err := h.svc.ListVIPs(ctx, h.wsID)
	if err != nil {
		t.Fatalf("ListVIPs after second merge: %v", err)
	}
	if len(list2.Items) != 1 || list2.Items[0].ContactID != merged2.ID {
		t.Fatalf("expected 1 deduplicated VIP on survivor %s, got %+v", merged2.ID, list2.Items)
	}
	if !slices.Contains(list2.ResolvedEmails, "ada.third@vip.test") {
		t.Fatalf("expected third merged email in ResolvedEmails, got %v", list2.ResolvedEmails)
	}
}

func TestMailVIPsPreservedAcrossAddressBookBundleTrashRestoreAndCleanedOnPurge(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	h := newViewsTestHarness(t, now, nil)
	ctx := t.Context()

	contactsSvc, err := contacts.NewService(contacts.Options{
		Store:             h.store,
		Jobs:              nopContactsJobQueue{},
		Clock:             h.clk,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		ProviderOutbox:    contacts.NopProviderOutbox{},
		OnWorkspaceChange: h.svc.syncSvc.NotifyChange,
	})
	if err != nil {
		t.Fatalf("contacts.NewService: %v", err)
	}
	principal := &authctx.Principal{UserID: h.userID, WorkspaceID: h.wsID}
	origin := contacts.OriginUser(h.userID)

	acct, err := h.svc.CreateAccount(ctx, h.wsID, h.userID, CreateAccountParams{
		Provider:     ProviderPOP3,
		Name:         "VIP Book Account",
		Email:        "vipbook@example.test",
		IMAPHost:     "pop.example.test",
		IMAPPort:     995,
		IMAPSecurity: SecurityTLS,
		IMAPUsername: "vipbook@example.test",
		IMAPPassword: "secret",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	nowStr := db.FormatTime(now)
	var inboxID string
	if err := h.store.Reader().QueryRowContext(ctx,
		`SELECT id FROM mail_folders WHERE workspace_id = ? AND mail_account_id = ? AND role = ? LIMIT 1`,
		h.wsID, acct.ID, RoleInbox,
	).Scan(&inboxID); errors.Is(err, sql.ErrNoRows) {
		inboxID = id.MustNew(id.PrefixMailFolder)
		if _, err := h.store.Writer().ExecContext(ctx,
			`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, selectable, created_at, updated_at)
			 VALUES (?, ?, ?, 'INBOX', 'Inbox', '/', ?, 1, ?, ?)`,
			inboxID, h.wsID, acct.ID, RoleInbox, nowStr, nowStr,
		); err != nil {
			t.Fatalf("seed inbox folder: %v", err)
		}
	} else if err != nil {
		t.Fatalf("query inbox folder: %v", err)
	}
	msgTS := db.FormatTime(now.Add(-time.Hour))
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			message_id_header, subject, from_name, from_address, from_json,
			to_json, cc_json, bcc_json, reply_to_json, references_json,
			sent_at, received_at, sort_at, size_bytes, flags_json,
			is_read, is_flagged, is_answered, is_draft, has_attachments,
			snippet, text_body, has_html, body_fetched, created_at, updated_at
		) VALUES (
			?, ?, ?, ?, 1, 1, ?,
			'<vipbook-1@example.test>', 'From Ada in Book', 'Ada', 'vip.ada@book.test', '[]',
			'[]', '[]', '[]', '[]', '[]',
			?, ?, ?, 128, '[]',
			0, 0, 0, 0, 0,
			'hello', 'hello', 0, 1, ?, ?
		)`,
		id.MustNew(id.PrefixMessage), h.wsID, acct.ID, inboxID, id.MustNew(id.PrefixThread),
		msgTS, msgTS, msgTS, nowStr, nowStr,
	); err != nil {
		t.Fatalf("seed message: %v", err)
	}

	var localBook sqlcgen.AddressBook
	var ada sqlcgen.Contact
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		localBook, cerr = contactsSvc.CreateAddressBookTx(ctx, q, origin, h.wsID, "", "VIP Book")
		if cerr != nil {
			return cerr
		}
		ada, cerr = contactsSvc.CreateContactTx(ctx, q, origin, h.wsID, localBook.ID, contacts.Edit{
			FirstName: ptrString("Ada"),
			LastName:  ptrString("Lovelace"),
			Details:   []contacts.Detail{{Kind: "EMAIL", Line: -1, Value: "vip.ada@book.test"}},
		})
		return cerr
	}); err != nil {
		t.Fatalf("seed local book/contact: %v", err)
	}

	vip, err := h.svc.CreateVIP(ctx, h.wsID, h.userID, CreateMailVIPParams{ContactID: ada.ID})
	if err != nil {
		t.Fatalf("CreateVIP(ada): %v", err)
	}

	// 1. Moving local Address Book to Trash pauses live VIP matching while preserving the mail_vips row.
	if err := contactsSvc.DeleteAddressBook(ctx, principal, origin, localBook.ID); err != nil {
		t.Fatalf("DeleteAddressBook(local): %v", err)
	}
	var vipRows int
	if err := h.store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_vips WHERE id = ?`, vip.ID).Scan(&vipRows); err != nil || vipRows != 1 {
		t.Fatalf("expected mail_vips row preserved while book is in Trash, got count=%d err=%v", vipRows, err)
	}
	pausedMsgs, err := h.svc.ListViewMessages(ctx, h.wsID, ListViewMessagesParams{ViewID: MailViewVIP})
	if err != nil || len(pausedMsgs.Items) != 0 {
		t.Fatalf("expected VIP view paused while book is in Trash, got %d err=%v", len(pausedMsgs.Items), err)
	}

	// 2. Restoring the Address Book bundle resumes VIP matching immediately.
	restored, err := contactsSvc.RestoreTrashAddressBook(ctx, principal, origin, localBook.ID)
	if err != nil {
		t.Fatalf("RestoreTrashAddressBook: %v", err)
	}
	resumedMsgs, err := h.svc.ListViewMessages(ctx, h.wsID, ListViewMessagesParams{ViewID: MailViewVIP})
	if err != nil || len(resumedMsgs.Items) != 1 {
		t.Fatalf("expected VIP view resumed after Address Book restore, got %d err=%v", len(resumedMsgs.Items), err)
	}

	// 3. Re-trash and permanently delete the Address Book bundle -> cascades contact_trash delete -> removes mail_vips row.
	if err := contactsSvc.DeleteAddressBook(ctx, principal, origin, restored.AddressBook.ID); err != nil {
		t.Fatalf("re-trash local book: %v", err)
	}
	if err := contactsSvc.PermanentDeleteTrashAddressBook(ctx, principal, restored.AddressBook.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashAddressBook: %v", err)
	}
	if err := h.store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_vips WHERE id = ?`, vip.ID).Scan(&vipRows); err != nil || vipRows != 0 {
		t.Fatalf("expected mail_vips row deleted after permanent Address Book bundle purge, got count=%d err=%v", vipRows, err)
	}
}
