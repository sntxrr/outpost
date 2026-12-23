package contacts_test

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestContactsTrashLifecycleGroupsSearchAndCascade(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	var book sqlcgen.AddressBook
	var ada, grace sqlcgen.Contact
	var familyGroup, oldGroup sqlcgen.ContactGroup
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		book, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Personal")
		if err != nil {
			return err
		}
		ada, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{
			FirstName:    strPtr("Ada"),
			LastName:     strPtr("Lovelace"),
			Organization: strPtr("Analytical Engines"),
			Details: []contacts.Detail{
				{Line: -1, Kind: "EMAIL", Label: "work", Value: "ada@example.test"},
				{Line: -1, Kind: "TEL", Label: "mobile", Value: "+1-555-0100"},
				{Line: -1, Kind: "NOTE", Value: "First programmer"},
			},
		})
		if err != nil {
			return err
		}
		grace, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{
			FirstName: strPtr("Grace"),
			LastName:  strPtr("Hopper"),
		})
		if err != nil {
			return err
		}
		familyGroup, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "Family"})
		if err != nil {
			return err
		}
		oldGroup, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "Temporary"})
		return err
	})
	if err != nil {
		t.Fatalf("seed contacts: %v", err)
	}

	// Add Ada to both Family and Temporary groups.
	if _, err := h.svc.EditContactGroup(ctx, h.principal, userOrigin, familyGroup.ID, contacts.GroupETag(familyGroup.ID, familyGroup.Version), contacts.GroupEdit{
		AddContactIDs: []string{ada.ID},
	}); err != nil {
		t.Fatalf("add Ada to Family: %v", err)
	}
	if _, err := h.svc.EditContactGroup(ctx, h.principal, userOrigin, oldGroup.ID, contacts.GroupETag(oldGroup.ID, oldGroup.Version), contacts.GroupEdit{
		AddContactIDs: []string{ada.ID},
	}); err != nil {
		t.Fatalf("add Ada to Temporary: %v", err)
	}

	// Delete Ada -> moves to Trash, removed from live list & live search, searchable via in:trash.
	h.outbox.reset()
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, ada.ID, contacts.ContactETag(ada.ID, ada.Version)); err != nil {
		t.Fatalf("DeleteContact: %v", err)
	}

	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash: %v", err)
	}
	if len(trash.Items) != 1 || trash.Items[0].ID != ada.ID || trash.RetentionDays != contacts.TrashRetentionDays {
		t.Fatalf("unexpected trash list: %+v (retention=%d)", trash.Items, trash.RetentionDays)
	}

	detail, err := h.svc.GetTrashContact(ctx, wsID, ada.ID)
	if err != nil {
		t.Fatalf("GetTrashContact: %v", err)
	}
	if detail.DisplayName != "Ada Lovelace" || len(detail.Emails) != 1 || detail.Emails[0].Value != "ada@example.test" || len(detail.Groups) != 2 {
		t.Fatalf("unexpected trash detail: %+v", detail)
	}

	liveSearch, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "Ada", Limit: 20})
	if err != nil || len(liveSearch.Items) != 0 {
		t.Fatalf("expected trashed contact excluded from live search, got %+v err=%v", liveSearch.Items, err)
	}
	trashSearch, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Ada", Limit: 20})
	if err != nil || len(trashSearch.Items) != 1 || trashSearch.Items[0].ID != ada.ID || !trashSearch.Items[0].Trashed {
		t.Fatalf("expected trashed Ada hit from in:trash search, got %+v err=%v", trashSearch.Items, err)
	}

	// in:trash search respects GroupID filtering against snapshotted former groups.
	trashGroupHit, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Ada", GroupID: familyGroup.ID, Limit: 20})
	if err != nil || len(trashGroupHit.Items) != 1 || trashGroupHit.Items[0].ID != ada.ID {
		t.Fatalf("expected trashed Ada hit when filtering by Family group, got %+v err=%v", trashGroupHit.Items, err)
	}
	var otherGroup sqlcgen.ContactGroup
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		otherGroup, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "Unrelated"})
		return err
	}); err != nil {
		t.Fatalf("CreateContactGroupTx Unrelated: %v", err)
	}
	trashOtherGroup, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Ada", GroupID: otherGroup.ID, Limit: 20})
	if err != nil || len(trashOtherGroup.Items) != 0 {
		t.Fatalf("expected no trashed Ada hit when filtering by Unrelated group, got %+v err=%v", trashOtherGroup.Items, err)
	}

	// Delete the Temporary group while Ada is in Trash; Restore should re-add Ada to Family and skip Temporary cleanly.
	freshOldGroup, err := h.svc.GetContactGroup(ctx, wsID, oldGroup.ID)
	if err != nil {
		t.Fatalf("GetContactGroup: %v", err)
	}
	if err := h.svc.DeleteContactGroup(ctx, h.principal, userOrigin, freshOldGroup.ID, contacts.GroupETag(freshOldGroup.ID, freshOldGroup.Version)); err != nil {
		t.Fatalf("DeleteContactGroup: %v", err)
	}

	h.outbox.reset()
	seqBeforeRestore, err := h.store.Queries().GetWorkspaceLatestSeq(ctx, wsID)
	if err != nil {
		t.Fatalf("GetWorkspaceLatestSeq: %v", err)
	}
	restored, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, ada.ID)
	if err != nil {
		t.Fatalf("RestoreTrashContact: %v", err)
	}
	if restored.ID != ada.ID {
		t.Fatalf("expected restored ID %s, got %s", ada.ID, restored.ID)
	}
	restoreChanges, err := h.store.Queries().ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: wsID, Seq: seqBeforeRestore, Limit: 20,
	})
	if err != nil {
		t.Fatalf("ListWorkspaceChangesSince: %v", err)
	}
	sawTrashDelete := false
	for _, ch := range restoreChanges {
		if ch.ResourceType == "contact_trash" && ch.ResourceID == ada.ID && ch.Op == string(wsync.OpDelete) {
			sawTrashDelete = true
		}
	}
	if !sawTrashDelete {
		t.Fatalf("expected contact_trash delete change on restore, got %+v", restoreChanges)
	}
	// Verify outbox received both contact_upsert and group_upsert for Family.
	calls := h.outbox.snapshot()
	hasContactUpsert, hasGroupUpsert := false, false
	for _, c := range calls {
		if c.op == "contact_upsert" && c.resourceID == ada.ID {
			hasContactUpsert = true
		}
		if c.op == "group_upsert" && c.resourceID == familyGroup.ID {
			hasGroupUpsert = true
		}
	}
	if !hasContactUpsert || !hasGroupUpsert {
		t.Fatalf("expected contact_upsert and group_upsert on restore, got %+v", calls)
	}

	groupsAfter, err := h.svc.ListContactMemberships(ctx, wsID, restored.ID, "", 20)
	if err != nil {
		t.Fatalf("ListContactMemberships: %v", err)
	}
	if len(groupsAfter.Page.Items) != 1 || groupsAfter.Page.Items[0].ID != familyGroup.ID {
		t.Fatalf("expected Ada restored into Family group only, got %+v", groupsAfter.Page.Items)
	}

	// Bulk delete moves selected contacts to Trash; MergeContacts skips Trash for retired duplicates.
	var dup sqlcgen.Contact
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		dup, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{
			FirstName: strPtr("Grace"),
			LastName:  strPtr("Hopper"),
			Details:   []contacts.Detail{{Line: -1, Kind: "EMAIL", Value: "grace@navy.test"}},
		})
		return err
	})
	if err != nil {
		t.Fatalf("create dup: %v", err)
	}
	if _, err := h.svc.MergeContacts(ctx, h.principal, userOrigin, book.ID, contacts.MergeRequest{
		SurvivorID: grace.ID,
		Confirmed:  true,
		Contacts: []contacts.MergeSelection{
			{ID: grace.ID, IfMatch: contacts.ContactETag(grace.ID, grace.Version)},
			{ID: dup.ID, IfMatch: contacts.ContactETag(dup.ID, dup.Version)},
		},
	}); err != nil {
		t.Fatalf("MergeContacts: %v", err)
	}
	trashAfterMerge, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trashAfterMerge.Items) != 0 {
		t.Fatalf("merged duplicates must skip Trash, got %+v err=%v", trashAfterMerge.Items, err)
	}

	// Bulk delete moves Ada to Trash; then deleting the parent Address Book cascades and purges Trash.
	freshAda, err := h.svc.GetContact(ctx, wsID, restored.ID)
	if err != nil {
		t.Fatalf("GetContact Ada: %v", err)
	}
	if _, err := h.svc.BulkAction(ctx, h.principal, userOrigin, book.ID, contacts.BulkActionRequest{
		Action:   "delete",
		Contacts: []contacts.BulkSelection{{ID: freshAda.ID, IfMatch: contacts.ContactETag(freshAda.ID, freshAda.Version)}},
	}); err != nil {
		t.Fatalf("BulkAction delete: %v", err)
	}
	trashAfterBulk, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trashAfterBulk.Items) != 1 || trashAfterBulk.Items[0].ID != freshAda.ID {
		t.Fatalf("expected Ada in Trash after bulk delete, got %+v err=%v", trashAfterBulk.Items, err)
	}

	// Deleting the local parent Address Book moves the book (with live Grace
	// and Family group) into address_book_trash as one bundle while leaving
	// previously individually-trashed Ada unlinked and independent in Trash.
	if err := h.svc.DeleteAddressBook(ctx, h.principal, userOrigin, book.ID); err != nil {
		t.Fatalf("DeleteAddressBook: %v", err)
	}
	trashAfterBookDelete, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trashAfterBookDelete.Items) != 1 || trashAfterBookDelete.Items[0].ID != freshAda.ID {
		t.Fatalf("expected previously trashed Ada to stay independent in Trash, got %+v err=%v", trashAfterBookDelete.Items, err)
	}
	if trashAfterBookDelete.Items[0].AddressBookID != "" || trashAfterBookDelete.Items[0].AddressBookName != "Personal" {
		t.Fatalf("expected Ada to retain snapshotted AddressBookName with empty AddressBookID, got %+v", trashAfterBookDelete.Items[0])
	}
	bookTrashAfterDelete, err := h.svc.ListTrashAddressBooks(ctx, wsID, "", 50)
	if err != nil || len(bookTrashAfterDelete.Items) != 1 || bookTrashAfterDelete.Items[0].ID != book.ID || bookTrashAfterDelete.Items[0].ContactCount != 1 || bookTrashAfterDelete.Items[0].GroupCount != 2 {
		t.Fatalf("expected trashed Address Book bundle in address_book_trash, got %+v err=%v", bookTrashAfterDelete.Items, err)
	}
}

func TestContactsTrashProviderMirrorPermanentDeleteAndEmpty(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	var book sqlcgen.AddressBook
	var c1, c2, mirrored sqlcgen.Contact
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		book, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Work")
		if err != nil {
			return err
		}
		c1, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{FirstName: strPtr("One")})
		if err != nil {
			return err
		}
		c2, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{FirstName: strPtr("Two")})
		if err != nil {
			return err
		}
		mirrored, err = h.svc.CreateContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, book.ID, contacts.Edit{FirstName: strPtr("Mirror")})
		return err
	})
	if err != nil {
		t.Fatalf("seed: %v", err)
	}

	// ProviderMirror delete bypasses Trash.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteContactTx(ctx, q, contacts.OriginProviderMirror(), mirrored)
	}); err != nil {
		t.Fatalf("mirror delete: %v", err)
	}
	// DAV delete moves to Trash; User delete moves to Trash.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteContactTx(ctx, q, contacts.OriginDAV(), c1)
	}); err != nil {
		t.Fatalf("DAV delete: %v", err)
	}
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, c2.ID, contacts.ContactETag(c2.ID, c2.Version)); err != nil {
		t.Fatalf("user delete: %v", err)
	}

	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 2 {
		t.Fatalf("expected 2 trashed contacts (DAV + User), got %d err=%v", len(trash.Items), err)
	}

	if err := h.svc.PermanentDeleteTrashContact(ctx, h.principal, c1.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashContact: %v", err)
	}
	emptied, err := h.svc.EmptyTrash(ctx, h.principal)
	if err != nil || emptied != 1 {
		t.Fatalf("expected EmptyTrash=1, got %d err=%v", emptied, err)
	}
	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 0 {
		t.Fatalf("expected empty Trash, got %d err=%v", len(trash.Items), err)
	}
}

func TestContactsTrashRestoreBareUIDAndRawGroupMemberUID(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	const upperRaw = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	const upperNorm = "a1b2c3d4-e5f6-4789-abcd-0123456789ab"
	const upperCard = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + upperRaw + "\r\nFN:Alice Upper\r\nN:Upper;Alice;;;\r\nEND:VCARD\r\n"

	var book sqlcgen.AddressBook
	var alice, clashing sqlcgen.Contact
	var team sqlcgen.ContactGroup
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		book, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Apple Book")
		if err != nil {
			return err
		}
		alice, err = h.svc.InsertContactTx(ctx, q, userOrigin, wsID, book.ID, id.MustNew(id.PrefixContact), upperNorm, "", upperCard)
		if err != nil {
			return err
		}
		clashing, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{FirstName: strPtr("Bob")})
		if err != nil {
			return err
		}
		team, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "Team"})
		return err
	})
	if err != nil {
		t.Fatalf("seed: %v", err)
	}

	if _, err := h.svc.EditContactGroup(ctx, h.principal, userOrigin, team.ID, contacts.GroupETag(team.ID, team.Version), contacts.GroupEdit{
		AddContactIDs: []string{alice.ID},
	}); err != nil {
		t.Fatalf("add Alice to Team: %v", err)
	}

	// 1. Delete and restore Alice (uppercase raw UID) -> Team group keeps exact uppercase X-ADDRESSBOOKSERVER-MEMBER.
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, alice.ID, contacts.ContactETag(alice.ID, alice.Version)); err != nil {
		t.Fatalf("delete Alice: %v", err)
	}
	if _, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, alice.ID); err != nil {
		t.Fatalf("restore Alice: %v", err)
	}
	restoredTeam, err := h.svc.GetContactGroup(ctx, wsID, team.ID)
	if err != nil {
		t.Fatalf("GetContactGroup: %v", err)
	}
	if !strings.Contains(restoredTeam.Card, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+upperRaw+"\r\n") {
		t.Fatalf("restoring uppercase-UID contact lost exact raw casing in group:\n%s", restoredTeam.Card)
	}

	// 2. Delete Bob, take his UID with another contact, then restore Bob -> fresh UID must be bare UID:<uuid>.
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, clashing.ID, contacts.ContactETag(clashing.ID, clashing.Version)); err != nil {
		t.Fatalf("delete Bob: %v", err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.InsertContactTx(ctx, q, userOrigin, wsID, book.ID, id.MustNew(id.PrefixContact), clashing.Uid, "", clashing.Card)
		return err
	}); err != nil {
		t.Fatalf("reclaim Bob UID: %v", err)
	}
	restoredBob, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, clashing.ID)
	if err != nil {
		t.Fatalf("restore Bob with UID clash: %v", err)
	}
	if restoredBob.Uid == clashing.Uid {
		t.Fatalf("expected fresh UID on clash, kept %q", restoredBob.Uid)
	}
	if !strings.Contains(restoredBob.Card, "\r\nUID:"+restoredBob.Uid+"\r\n") || strings.Contains(restoredBob.Card, "UID:urn:uuid:") {
		t.Fatalf("trash restore fresh UID should be bare UID:%s without urn:uuid:, got:\n%s", restoredBob.Uid, restoredBob.Card)
	}
}

func TestContactTrashMigrationUpgradeAndTriggers(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := filepath.Join(t.TempDir(), "data")
	t0 := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	discard := slog.New(slog.NewTextHandler(io.Discard, nil))

	// 1. Open and migrate strictly BEFORE address_book_trash (by migration name).
	preStore, err := db.Open(ctx, db.OpenOptions{
		DataDir:      dataDir,
		MigrationsFS: testutil.MigrationsBefore(t, "address_book_trash"),
		Logger:       discard,
		Clock:        fc,
	})
	if err != nil {
		t.Fatalf("db.Open pre-migration: %v", err)
	}
	if err := preStore.Migrate(ctx); err != nil {
		_ = preStore.Close()
		t.Fatalf("preStore.Migrate: %v", err)
	}

	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + userID
	bookID := id.MustNew(id.PrefixAddressBook)
	preTrashedID := id.MustNew(id.PrefixContact)
	preVIPID := id.MustNew(id.PrefixMailVIP)
	now := db.FormatTime(t0)
	preCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + contacts.NormalizeUID(preTrashedID) + "\r\nFN:Pre Upgrade Contact\r\nN:Contact;Pre Upgrade;;;\r\nEMAIL:pre@example.test\r\nEND:VCARD\r\n"

	execPre := func(q string, args ...any) {
		t.Helper()
		if _, err := preStore.Writer().ExecContext(ctx, q, args...); err != nil {
			t.Fatalf("pre exec %q: %v", q, err)
		}
	}
	execPre(`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
		VALUES (?, 'mig@example.test', 'mig', 'Mig', 'hash', 0, 'active', 'mig', ?, ?)`, userID, now, now)
	execPre(`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`, wsID, userID, now)
	execPre(`INSERT INTO address_books (id, workspace_id, name, slug) VALUES (?, ?, 'Legacy Book', 'legacy-book')`, bookID, wsID)
	execPre(`INSERT INTO contact_trash (id, workspace_id, address_book_id, uid, first_name, last_name, organization, card, groups_json, groups_text, deleted_at)
		VALUES (?, ?, ?, ?, 'Pre Upgrade', 'Contact', '', ?, '[]', 'LegacyGroup', ?)`,
		preTrashedID, wsID, bookID, contacts.NormalizeUID(preTrashedID), preCard, now)
	execPre(`INSERT INTO mail_vips (id, workspace_id, contact_id, created_at) VALUES (?, ?, ?, ?)`, preVIPID, wsID, preTrashedID, now)
	if err := preStore.Close(); err != nil {
		t.Fatalf("close preStore: %v", err)
	}

	// 2. Upgrade through address_book_trash to HEAD.
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: dataDir,
		Logger:  discard,
		Clock:   fc,
	})
	if err != nil {
		t.Fatalf("db.Open post-migration: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("post migrate: %v", err)
	}

	// Verify all three triggers exist on the rebuilt contact_trash table.
	for _, trig := range []string{"index_contact_trash", "unindex_contact_trash", "cleanup_mail_vips_on_contact_trash_delete"} {
		var found string
		err := store.Reader().QueryRowContext(ctx, `SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'contact_trash' AND name = ?`, trig).Scan(&found)
		if err != nil || found != trig {
			t.Fatalf("missing trigger %q on contact_trash after rebuild: err=%v", trig, err)
		}
	}

	// Verify pre-upgrade row backfilled address_book_name and preserved mail_vips + FTS.
	var backfilledName string
	var trashBookID sql.NullString
	if err := store.Reader().QueryRowContext(ctx, `SELECT address_book_name, address_book_trash_id FROM contact_trash WHERE id = ?`, preTrashedID).Scan(&backfilledName, &trashBookID); err != nil {
		t.Fatalf("query upgraded contact_trash row: %v", err)
	}
	if backfilledName != "Legacy Book" || trashBookID.Valid {
		t.Fatalf("upgraded contact_trash row = (name=%q, trashBookID=%+v), want ('Legacy Book', NULL)", backfilledName, trashBookID)
	}

	svc, err := contacts.NewService(contacts.Options{
		Store:             store,
		Jobs:              newFakeJobQueue(),
		Clock:             fc,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
		ProviderOutbox:    &recordingOutbox{},
		OnWorkspaceChange: func(wsync.Change) {},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	p := &authctx.Principal{UserID: userID, WorkspaceID: wsID}
	userOrigin := contacts.OriginUser(userID)

	// 3. Verify index_contact_trash trigger on fresh insert + in:trash search.
	var freshContact sqlcgen.Contact
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		freshContact, cerr = svc.CreateContactTx(ctx, q, userOrigin, wsID, bookID, contacts.Edit{
			FirstName: strPtr("Triggered"),
			LastName:  strPtr("Searchable"),
			Details:   []contacts.Detail{{Line: -1, Kind: "EMAIL", Value: "trig@example.test"}},
		})
		return cerr
	}); err != nil {
		t.Fatalf("CreateContactTx: %v", err)
	}
	freshVIPID := id.MustNew(id.PrefixMailVIP)
	if _, err := store.Writer().ExecContext(ctx, `INSERT INTO mail_vips (id, workspace_id, contact_id, created_at) VALUES (?, ?, ?, ?)`,
		freshVIPID, wsID, freshContact.ID, now); err != nil {
		t.Fatalf("seed fresh VIP: %v", err)
	}
	if err := svc.DeleteContact(ctx, p, userOrigin, freshContact.ID, contacts.ContactETag(freshContact.ID, freshContact.Version)); err != nil {
		t.Fatalf("DeleteContact: %v", err)
	}

	hits, err := svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Triggered", Limit: 20})
	if err != nil || len(hits.Items) != 1 || hits.Items[0].ID != freshContact.ID || hits.Items[0].AddressBook != "Legacy Book" {
		t.Fatalf("in:trash search after trigger insert = %+v err=%v", hits.Items, err)
	}

	// 4. Verify unindex_contact_trash + cleanup_mail_vips_on_contact_trash_delete on purge.
	if err := svc.PermanentDeleteTrashContact(ctx, p, freshContact.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashContact: %v", err)
	}
	hitsAfterPurge, err := svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Triggered", Limit: 20})
	if err != nil || len(hitsAfterPurge.Items) != 0 {
		t.Fatalf("expected unindex_contact_trash to clear FTS on purge, got %+v err=%v", hitsAfterPurge.Items, err)
	}
	var freshVIPCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_vips WHERE id = ?`, freshVIPID).Scan(&freshVIPCount); err != nil || freshVIPCount != 0 {
		t.Fatalf("expected cleanup_mail_vips_on_contact_trash_delete to remove VIP, got count=%d err=%v", freshVIPCount, err)
	}

	// Pre-upgrade VIP row is also cleaned when pre-upgrade trashed row is purged.
	if err := svc.PermanentDeleteTrashContact(ctx, p, preTrashedID); err != nil {
		t.Fatalf("PermanentDeleteTrashContact(pre): %v", err)
	}
	var preVIPCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_vips WHERE id = ?`, preVIPID).Scan(&preVIPCount); err != nil || preVIPCount != 0 {
		t.Fatalf("expected pre-upgrade VIP removed on purge, got count=%d err=%v", preVIPCount, err)
	}
}

func TestLocalAddressBookBundleTrashRestoreSlugCollisionAndIndependentContacts(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	var defaultBook, friendsBook sqlcgen.AddressBook
	var ada, grace, loneTrashed sqlcgen.Contact
	var pioneers, engineers sqlcgen.ContactGroup
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		defaultBook, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Contacts")
		if err != nil {
			return err
		}
		friendsBook, err = h.svc.CreateAddressBookWithColorTx(ctx, q, userOrigin, wsID, "", "Friends", "#10b981")
		if err != nil {
			return err
		}
		if _, err := h.svc.SetAddressBookDAVExposedTx(ctx, q, userOrigin, wsID, friendsBook.ID, false); err != nil {
			return err
		}
		ada, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, friendsBook.ID, contacts.Edit{
			FirstName: strPtr("Ada"),
			LastName:  strPtr("Lovelace"),
			Details:   []contacts.Detail{{Line: -1, Kind: "EMAIL", Value: "ada@bundle.test"}},
		})
		if err != nil {
			return err
		}
		grace, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, friendsBook.ID, contacts.Edit{
			FirstName: strPtr("Grace"),
			LastName:  strPtr("Hopper"),
		})
		if err != nil {
			return err
		}
		loneTrashed, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, friendsBook.ID, contacts.Edit{
			FirstName: strPtr("Alan"),
			LastName:  strPtr("Turing"),
		})
		if err != nil {
			return err
		}
		pioneers, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, friendsBook.ID, contacts.GroupCreate{Name: "Pioneers"})
		if err != nil {
			return err
		}
		engineers, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, friendsBook.ID, contacts.GroupCreate{Name: "Engineers"})
		return err
	})
	if err != nil {
		t.Fatalf("seed: %v", err)
	}

	if _, err := h.svc.EditContactGroup(ctx, h.principal, userOrigin, pioneers.ID, contacts.GroupETag(pioneers.ID, pioneers.Version), contacts.GroupEdit{
		AddContactIDs: []string{ada.ID, grace.ID},
	}); err != nil {
		t.Fatalf("add to Pioneers: %v", err)
	}
	if _, err := h.svc.EditContactGroup(ctx, h.principal, userOrigin, engineers.ID, contacts.GroupETag(engineers.ID, engineers.Version), contacts.GroupEdit{
		AddContactIDs: []string{ada.ID},
	}); err != nil {
		t.Fatalf("add to Engineers: %v", err)
	}

	// Individually trash Alan BEFORE deleting the Friends Address Book.
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, loneTrashed.ID, contacts.ContactETag(loneTrashed.ID, loneTrashed.Version)); err != nil {
		t.Fatalf("DeleteContact(Alan): %v", err)
	}

	// Rename Friends -> Close Friends before deleting it so we verify
	// pre-trashed Alan's snapshotted address_book_name stays fresh.
	if _, err := h.svc.RenameAddressBook(ctx, h.principal, userOrigin, friendsBook.ID, "Close Friends"); err != nil {
		t.Fatalf("RenameAddressBook: %v", err)
	}

	// Delete local Address Book -> moves bundle to address_book_trash + linked contacts to contact_trash.
	if err := h.svc.DeleteAddressBook(ctx, h.principal, userOrigin, friendsBook.ID); err != nil {
		t.Fatalf("DeleteAddressBook: %v", err)
	}

	// 1. Live contacts, groups, and live search are clean.
	liveSearch, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "Ada", Limit: 20})
	if err != nil || len(liveSearch.Items) != 0 {
		t.Fatalf("expected Ada excluded from live search, got %+v err=%v", liveSearch.Items, err)
	}

	// 2. ListTrash contains ONLY independent Alan (not duplicated bundle contacts), with snapshotted book name.
	indTrash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(indTrash.Items) != 1 || indTrash.Items[0].ID != loneTrashed.ID {
		t.Fatalf("independent trash = %+v err=%v, want [Alan]", indTrash.Items, err)
	}
	if indTrash.Items[0].AddressBookID != "" || indTrash.Items[0].AddressBookName != "Close Friends" || indTrash.Items[0].AddressBookTrashID != "" {
		t.Fatalf("unexpected Alan trash metadata: %+v", indTrash.Items[0])
	}

	// 3. ListTrashAddressBooks + GetTrashAddressBook show the bundle with 2 contacts and 2 groups.
	bookTrash, err := h.svc.ListTrashAddressBooks(ctx, wsID, "", 50)
	if err != nil || len(bookTrash.Items) != 1 {
		t.Fatalf("bookTrash = %+v err=%v", bookTrash.Items, err)
	}
	bSummary := bookTrash.Items[0]
	if bSummary.ID != friendsBook.ID || bSummary.Name != "Close Friends" || bSummary.Color != "#10b981" || bSummary.DAVExposed != false || bSummary.ContactCount != 2 || bSummary.GroupCount != 2 {
		t.Fatalf("unexpected trashed book summary: %+v", bSummary)
	}
	bDetail, err := h.svc.GetTrashAddressBook(ctx, wsID, friendsBook.ID)
	if err != nil || len(bDetail.Contacts) != 2 || len(bDetail.Groups) != 2 {
		t.Fatalf("GetTrashAddressBook = %+v err=%v", bDetail, err)
	}

	// 4. in:trash search finds BOTH bundled Ada (with AddressBookTrashID) and independent Alan via LEFT JOIN + snapshotted name.
	adaTrashHits, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Ada", Limit: 20})
	if err != nil || len(adaTrashHits.Items) != 1 || adaTrashHits.Items[0].ID != ada.ID || adaTrashHits.Items[0].AddressBook != "Close Friends" || adaTrashHits.Items[0].AddressBookTrashID != friendsBook.ID {
		t.Fatalf("in:trash search for bundled Ada = %+v err=%v", adaTrashHits.Items, err)
	}
	alanTrashHits, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Alan", Limit: 20})
	if err != nil || len(alanTrashHits.Items) != 1 || alanTrashHits.Items[0].ID != loneTrashed.ID || alanTrashHits.Items[0].AddressBook != "Close Friends" || alanTrashHits.Items[0].AddressBookTrashID != "" {
		t.Fatalf("in:trash search for independent Alan = %+v err=%v", alanTrashHits.Items, err)
	}

	// 5. Slug uniqueness is freed while Friends is in Trash: create a colliding book taking slug "friends".
	var collidingBook sqlcgen.AddressBook
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var cerr error
		collidingBook, cerr = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Friends")
		return cerr
	}); err != nil {
		t.Fatalf("create colliding book: %v", err)
	}
	if collidingBook.Slug != friendsBook.Slug {
		t.Fatalf("expected colliding book to take slug %q, got %q", friendsBook.Slug, collidingBook.Slug)
	}

	// 6. Atomically restore the trashed Address Book bundle -> allocates a fresh book ID (invalidating pre-delete CardDAV sync tokens),
	// resolves slug collision ("friends-2"), restores groups, memberships, and grouped contacts, and reconnects independent trashed Alan to the restored book.
	restoredBundle, err := h.svc.RestoreTrashAddressBook(ctx, h.principal, userOrigin, friendsBook.ID)
	if err != nil {
		t.Fatalf("RestoreTrashAddressBook: %v", err)
	}
	if restoredBundle.AddressBook.ID == friendsBook.ID {
		t.Fatalf("expected restored book to receive a fresh ID, got reused %q", restoredBundle.AddressBook.ID)
	}
	if restoredBundle.AddressBook.Slug != friendsBook.Slug+"-2" || restoredBundle.AddressBook.Name != "Close Friends" || restoredBundle.AddressBook.Color != "#10b981" || restoredBundle.AddressBook.DAVExposed != false {
		t.Fatalf("unexpected restored book view: %+v", restoredBundle.AddressBook)
	}
	if restoredBundle.RestoredContacts != 2 || restoredBundle.RestoredGroups != 2 {
		t.Fatalf("unexpected restored counts: %+v", restoredBundle)
	}

	// Verify live search finds Ada again (including by group name "Pioneers"), and in:trash no longer finds Ada.
	liveAda, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "Pioneers", Limit: 20})
	if err != nil || len(liveAda.Items) != 2 {
		t.Fatalf("expected both Pioneers members searchable live after bundle restore, got %+v err=%v", liveAda.Items, err)
	}
	adaMemberships, err := h.svc.ListContactMemberships(ctx, wsID, ada.ID, "", 20)
	if err != nil || len(adaMemberships.Page.Items) != 2 {
		t.Fatalf("expected Ada restored into 2 groups, got %+v err=%v", adaMemberships.Page.Items, err)
	}
	adaTrashAfterRestore, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Ada", Limit: 20})
	if err != nil || len(adaTrashAfterRestore.Items) != 0 {
		t.Fatalf("expected Ada removed from contact_trash_fts after bundle restore, got %+v err=%v", adaTrashAfterRestore.Items, err)
	}

	// Alan is STILL independent in Trash AND reconnected to the restored book!
	indTrashAfterBookRestore, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(indTrashAfterBookRestore.Items) != 1 || indTrashAfterBookRestore.Items[0].ID != loneTrashed.ID {
		t.Fatalf("expected Alan to remain independent after bundle restore, got %+v err=%v", indTrashAfterBookRestore.Items, err)
	}
	if indTrashAfterBookRestore.Items[0].AddressBookID != restoredBundle.AddressBook.ID {
		t.Fatalf("expected Alan reconnected to restored book %s, got %+v", restoredBundle.AddressBook.ID, indTrashAfterBookRestore.Items[0])
	}
	restoredAlan, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, loneTrashed.ID)
	if err != nil {
		t.Fatalf("RestoreTrashContact(Alan reconnected): %v", err)
	}
	if restoredAlan.AddressBookID != restoredBundle.AddressBook.ID {
		t.Fatalf("expected Alan restored back into restored book %s, got %s", restoredBundle.AddressBook.ID, restoredAlan.AddressBookID)
	}

	// 6b. Restoring an independent trashed contact WHILE its original book is still in Trash uses the fallback local book.
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, restoredAlan.ID, contacts.ContactETag(restoredAlan.ID, restoredAlan.Version)); err != nil {
		t.Fatalf("re-trash Alan before second book delete: %v", err)
	}
	if err := h.svc.DeleteAddressBook(ctx, h.principal, userOrigin, restoredBundle.AddressBook.ID); err != nil {
		t.Fatalf("DeleteAddressBook(restoredBundle): %v", err)
	}
	restoredAlanFallback, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, restoredAlan.ID)
	if err != nil {
		t.Fatalf("RestoreTrashContact(Alan fallback while book trashed): %v", err)
	}
	if restoredAlanFallback.AddressBookID != defaultBook.ID {
		t.Fatalf("expected Alan restored into fallback default local book %s, got %s", defaultBook.ID, restoredAlanFallback.AddressBookID)
	}

	// 7. Edge case: restore an individually-trashed contact when ONLY a synced writable book exists (no local books) -> must create a fresh local book instead of pushing to the synced provider.
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, restoredAlanFallback.ID, contacts.ContactETag(restoredAlanFallback.ID, restoredAlanFallback.Version)); err != nil {
		t.Fatalf("re-trash Alan: %v", err)
	}
	for _, bID := range []string{defaultBook.ID, collidingBook.ID} {
		if err := h.svc.DeleteAddressBook(ctx, h.principal, userOrigin, bID); err != nil {
			t.Fatalf("DeleteAddressBook(%s): %v", bID, err)
		}
	}
	syncedConnID := id.MustNew(id.PrefixSyncConnection)
	syncedOnlyBookID := id.MustNew(id.PrefixAddressBook)
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: syncedConnID, WorkspaceID: wsID, Kind: "caldav",
		}); err != nil {
			return err
		}
		if _, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID: syncedOnlyBookID, WorkspaceID: wsID, Name: "Synced Only", Slug: "synced-only", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `UPDATE address_books SET sync_connection_id = ? WHERE id = ?`, syncedConnID, syncedOnlyBookID)
		return err
	}); err != nil {
		t.Fatalf("seed synced-only book: %v", err)
	}
	restoredAlanSolo, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, restoredAlanFallback.ID)
	if err != nil {
		t.Fatalf("RestoreTrashContact when only synced book exists: %v", err)
	}
	if restoredAlanSolo.AddressBookID == "" || restoredAlanSolo.AddressBookID == syncedOnlyBookID {
		t.Fatalf("expected freshly created local book instead of synced book %s, got %q", syncedOnlyBookID, restoredAlanSolo.AddressBookID)
	}

	// 7b. Corrupt groups_json on a trashed Address Book fails restore and rolls back without deleting the Trash bundle.
	if _, err := h.store.Writer().ExecContext(ctx, `UPDATE address_book_trash SET groups_json = '{corrupt' WHERE id = ?`, collidingBook.ID); err != nil {
		t.Fatalf("corrupt groups_json: %v", err)
	}
	if _, err := h.svc.RestoreTrashAddressBook(ctx, h.principal, userOrigin, collidingBook.ID); err == nil {
		t.Fatal("RestoreTrashAddressBook with corrupt groups_json succeeded, want error")
	}
	if _, err := h.svc.GetTrashAddressBook(ctx, wsID, collidingBook.ID); err != nil {
		t.Fatalf("trashed book was lost after failed corrupt-JSON restore: %v", err)
	}

	// 8. PermanentDeleteTrashAddressBook removes one bundle + its contacts without touching other bundles, and EmptyTrash clears everything.
	if err := h.svc.PermanentDeleteTrashAddressBook(ctx, h.principal, restoredBundle.AddressBook.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashAddressBook: %v", err)
	}
	remainingBooks, err := h.svc.ListTrashAddressBooks(ctx, wsID, "", 50)
	if err != nil || len(remainingBooks.Items) != 2 {
		t.Fatalf("expected 2 remaining trashed books, got %+v err=%v", remainingBooks.Items, err)
	}
	emptied, err := h.svc.EmptyTrash(ctx, h.principal)
	if err != nil || emptied != 2 {
		t.Fatalf("EmptyTrash = (%d, %v), want (2, nil)", emptied, err)
	}
	remainingBooks, err = h.svc.ListTrashAddressBooks(ctx, wsID, "", 50)
	if err != nil || len(remainingBooks.Items) != 0 {
		t.Fatalf("expected 0 trashed books after EmptyTrash, got %+v err=%v", remainingBooks.Items, err)
	}
}

func TestContactsTrashImmediateExpiredRowFiltering(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	var keepBook, trashBook sqlcgen.AddressBook
	var indContact, bookContact sqlcgen.Contact
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		keepBook, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Keep")
		if err != nil {
			return err
		}
		trashBook, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Retire")
		if err != nil {
			return err
		}
		indContact, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, keepBook.ID, contacts.Edit{FirstName: strPtr("ExpiringSolo")})
		if err != nil {
			return err
		}
		bookContact, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, trashBook.ID, contacts.Edit{FirstName: strPtr("ExpiringBundled")})
		return err
	})
	if err != nil {
		t.Fatalf("seed: %v", err)
	}

	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, indContact.ID, contacts.ContactETag(indContact.ID, indContact.Version)); err != nil {
		t.Fatalf("DeleteContact: %v", err)
	}
	if err := h.svc.DeleteAddressBook(ctx, h.principal, userOrigin, trashBook.ID); err != nil {
		t.Fatalf("DeleteAddressBook: %v", err)
	}

	// Just before 30 days: both visible and searchable.
	h.clk.Advance(contacts.TrashRetentionWindow - time.Minute)
	if list, err := h.svc.ListTrash(ctx, wsID, "", 50); err != nil || len(list.Items) != 1 {
		t.Fatalf("before expiry ListTrash = %+v err=%v", list.Items, err)
	}
	if books, err := h.svc.ListTrashAddressBooks(ctx, wsID, "", 50); err != nil || len(books.Items) != 1 {
		t.Fatalf("before expiry ListTrashAddressBooks = %+v err=%v", books.Items, err)
	}
	if search, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Expiring", Limit: 20}); err != nil || search.TotalCount != 2 || len(search.Items) != 2 {
		t.Fatalf("before expiry in:trash search = %+v err=%v", search, err)
	}

	// Advance to exact 30d boundary (deleted_at == cutoff) WITHOUT running maintenance purge:
	// all list/get/restore/search calls must immediately hide expired rows.
	h.clk.Advance(time.Minute)
	assertNotFound := func(name string, err error) {
		t.Helper()
		var prob *httpx.Problem
		if !errors.As(err, &prob) || prob.Status != 404 {
			t.Fatalf("%s err = %v, want 404 not_found", name, err)
		}
	}

	if list, err := h.svc.ListTrash(ctx, wsID, "", 50); err != nil || len(list.Items) != 0 {
		t.Fatalf("expired ListTrash = %+v err=%v, want empty", list.Items, err)
	}
	if _, err := h.svc.GetTrashContact(ctx, wsID, indContact.ID); err == nil {
		t.Fatal("expired GetTrashContact(solo) succeeded, want 404")
	} else {
		assertNotFound("GetTrashContact(solo)", err)
	}
	if _, err := h.svc.GetTrashContact(ctx, wsID, bookContact.ID); err == nil {
		t.Fatal("expired GetTrashContact(bundled) succeeded, want 404")
	} else {
		assertNotFound("GetTrashContact(bundled)", err)
	}
	if _, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, indContact.ID); err == nil {
		t.Fatal("expired RestoreTrashContact succeeded, want 404")
	} else {
		assertNotFound("RestoreTrashContact", err)
	}
	if books, err := h.svc.ListTrashAddressBooks(ctx, wsID, "", 50); err != nil || len(books.Items) != 0 {
		t.Fatalf("expired ListTrashAddressBooks = %+v err=%v, want empty", books.Items, err)
	}
	if _, err := h.svc.GetTrashAddressBook(ctx, wsID, trashBook.ID); err == nil {
		t.Fatal("expired GetTrashAddressBook succeeded, want 404")
	} else {
		assertNotFound("GetTrashAddressBook", err)
	}
	if _, err := h.svc.RestoreTrashAddressBook(ctx, h.principal, userOrigin, trashBook.ID); err == nil {
		t.Fatal("expired RestoreTrashAddressBook succeeded, want 404")
	} else {
		assertNotFound("RestoreTrashAddressBook", err)
	}
	if search, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Expiring", Limit: 20}); err != nil || search.TotalCount != 0 || len(search.Items) != 0 {
		t.Fatalf("expired in:trash search = %+v err=%v, want 0", search, err)
	}
}

func TestSyncedAddressBookDisconnectPurgesContactTrash(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	connID := id.MustNew(id.PrefixSyncConnection)
	syncedBookID := id.MustNew(id.PrefixAddressBook)
	var liveContact, trashedContact sqlcgen.Contact
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: wsID, Kind: "caldav",
		}); err != nil {
			return err
		}
		if _, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID: syncedBookID, WorkspaceID: wsID, Name: "Provider Book", Slug: "provider-book", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE address_books SET sync_connection_id = ? WHERE id = ?`, connID, syncedBookID); err != nil {
			return err
		}
		var err error
		liveContact, err = h.svc.CreateContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, syncedBookID, contacts.Edit{FirstName: strPtr("LiveSynced")})
		if err != nil {
			return err
		}
		trashedContact, err = h.svc.CreateContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, syncedBookID, contacts.Edit{FirstName: strPtr("TrashedSynced")})
		return err
	})
	if err != nil {
		t.Fatalf("seed synced book: %v", err)
	}

	// Trash one synced contact individually and link a mail_vips row to it.
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, trashedContact.ID, contacts.ContactETag(trashedContact.ID, trashedContact.Version)); err != nil {
		t.Fatalf("DeleteContact(synced): %v", err)
	}
	vipID := id.MustNew(id.PrefixMailVIP)
	if _, err := h.store.Writer().ExecContext(ctx, `INSERT INTO mail_vips (id, workspace_id, contact_id, created_at) VALUES (?, ?, ?, ?)`,
		vipID, wsID, trashedContact.ID, db.FormatTime(h.clk.Now())); err != nil {
		t.Fatalf("seed VIP: %v", err)
	}

	// Disconnect via OriginProviderMirror ("Remove synced data") -> zero orphaned data.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteAddressBookTx(ctx, q, contacts.OriginProviderMirror(), wsID, syncedBookID)
	}); err != nil {
		t.Fatalf("DeleteAddressBookTx(OriginProviderMirror): %v", err)
	}

	for _, check := range []struct {
		name  string
		query string
		args  []any
	}{
		{"contacts", `SELECT COUNT(*) FROM contacts WHERE id IN (?, ?)`, []any{liveContact.ID, trashedContact.ID}},
		{"contact_trash", `SELECT COUNT(*) FROM contact_trash WHERE workspace_id = ?`, []any{wsID}},
		{"address_book_trash", `SELECT COUNT(*) FROM address_book_trash WHERE workspace_id = ?`, []any{wsID}},
		{"contact_trash_fts", `SELECT COUNT(*) FROM contact_trash_fts WHERE contact_id = ?`, []any{trashedContact.ID}},
		{"mail_vips", `SELECT COUNT(*) FROM mail_vips WHERE id = ?`, []any{vipID}},
	} {
		var count int
		if err := h.store.Reader().QueryRowContext(ctx, check.query, check.args...).Scan(&count); err != nil {
			t.Fatalf("query %s: %v", check.name, err)
		}
		if count != 0 {
			t.Fatalf("%s count after synced disconnect = %d, want 0", check.name, count)
		}
	}
}
