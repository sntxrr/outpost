package syncconn_test

import (
	"context"
	"database/sql"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

func TestSyncedCalendarAndContactsTrashOutboxAndDisconnect(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t, nil)
	ctx := t.Context()
	wsID := env.workspaceID

	connID := id.MustNew(id.PrefixSyncConnection)
	calID := id.MustNew(id.PrefixCalendar)
	calCollID := id.MustNew(id.PrefixSyncCollection)
	bookID := id.MustNew(id.PrefixAddressBook)
	bookCollID := id.MustNew(id.PrefixSyncCollection)

	err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: wsID, Kind: "caldav",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: wsID, Slug: "synced-cal", Name: "Synced Cal", Color: "#2563eb",
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE calendars SET sync_connection_id = ? WHERE id = ?`, connID, calID); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
			ID: calCollID, ConnectionID: connID, WorkspaceID: wsID, Pillar: "calendar",
			Href: "/calendars/alice/work/", RemoteName: "Synced Cal", RemoteColor: "#2563eb", RemoteWritable: true,
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE dav_collections SET calendar_id = ? WHERE id = ?`, calID, calCollID); err != nil {
			return err
		}
		if _, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID: bookID, WorkspaceID: wsID, Name: "Synced Book", Slug: "synced-book",
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE address_books SET sync_connection_id = ? WHERE id = ?`, connID, bookID); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
			ID: bookCollID, ConnectionID: connID, WorkspaceID: wsID, Pillar: "contacts",
			Href: "/contacts/alice/default/", RemoteName: "Synced Book", RemoteWritable: true,
		}); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `UPDATE dav_collections SET address_book_id = ? WHERE id = ?`, bookID, bookCollID)
		return err
	})
	if err != nil {
		t.Fatalf("seed synced collections: %v", err)
	}

	calSummary := "Synced Standup"
	calStart := "2027-03-16T09:00:00"
	calEnd := "2027-03-16T10:00:00"
	var evt sqlcgen.CalendarEvent
	err = env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		evt, err = env.cal.CreateEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, calID, "", calendar.Fields{
			Summary: &calSummary, Start: &calStart, End: &calEnd,
		})
		if err != nil {
			return err
		}
		return q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: calCollID, Href: "/calendars/alice/work/" + evt.ID + ".ics",
			Etag: `"etag-1"`, Kind: "event", EventID: sql.NullString{String: evt.ID, Valid: true},
		})
	})
	if err != nil {
		t.Fatalf("seed synced event: %v", err)
	}

	// 1. Trash synced event -> queues dav_pushes op='delete'.
	userCalOrigin := calendar.OriginUser(env.userID, calendar.InvitationOptions{})
	if err := env.cal.DeleteEvent(ctx, env.principal, userCalOrigin, evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash synced event: %v", err)
	}
	push, err := env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: evt.ID,
	})
	if err != nil || push.Op != syncconn.PushDelete {
		t.Fatalf("expected queued PushDelete, got %+v err=%v", push, err)
	}

	// 2. Restore BEFORE push runs -> keeps original UID and turns pending delete back into put!
	restoredQuick, err := env.cal.RestoreTrashEvent(ctx, env.principal, evt.ID)
	if err != nil {
		t.Fatalf("restore before push: %v", err)
	}
	if restoredQuick.Row.Uid != evt.Uid {
		t.Fatalf("expected same UID when restored before delete push, got %q vs %q", restoredQuick.Row.Uid, evt.Uid)
	}
	push, err = env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: restoredQuick.Row.ID,
	})
	if err != nil || push.Op != syncconn.PushPut {
		t.Fatalf("expected pending delete replaced by PushPut, got %+v err=%v", push, err)
	}

	// 3. Simulate push completing, trash again, simulate delete push completing, then restore -> fresh UID + PushPut!
	if err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: calCollID, Href: push.Href}); err != nil {
			return err
		}
		return q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: calCollID, Href: push.Href, Etag: `"etag-2"`, Kind: "event",
			EventID: sql.NullString{String: restoredQuick.Row.ID, Valid: true},
		})
	}); err != nil {
		t.Fatalf("simulate upload: %v", err)
	}
	if err := env.cal.DeleteEvent(ctx, env.principal, userCalOrigin, restoredQuick.Row.ID, calendar.CollectionETag(restoredQuick.Row.ID, restoredQuick.Row.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash synced event again: %v", err)
	}
	// Simulate the delete push succeeding on the provider (removes dav_pushes & dav_objects).
	if err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: calCollID, Href: push.Href}); err != nil {
			return err
		}
		return q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: calCollID, Href: push.Href})
	}); err != nil {
		t.Fatalf("simulate delete push completion: %v", err)
	}
	restoredAfterPush, err := env.cal.RestoreTrashEvent(ctx, env.principal, restoredQuick.Row.ID)
	if err != nil {
		t.Fatalf("restore after push: %v", err)
	}
	if restoredAfterPush.Row.Uid == evt.Uid {
		t.Fatalf("expected fresh UID after delete push completed, still got %q", restoredAfterPush.Row.Uid)
	}
	pushAfter, err := env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: restoredAfterPush.Row.ID,
	})
	if err != nil || pushAfter.Op != syncconn.PushPut || pushAfter.BaseEtag != "" {
		t.Fatalf("expected fresh PushPut with empty BaseEtag after restore, got %+v err=%v", pushAfter, err)
	}

	// 4. Synced Contact + Group: trash queues contact delete + group update; restore queues contact put + group put!
	firstName := "Ada"
	userContactOrigin := contacts.OriginUser(env.userID)
	var cnt sqlcgen.Contact
	var grp sqlcgen.ContactGroup
	err = env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		cnt, err = env.contacts.CreateContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, bookID, contacts.Edit{FirstName: &firstName})
		if err != nil {
			return err
		}
		grp, err = env.contacts.CreateContactGroupTx(ctx, q, contacts.OriginProviderMirror(), wsID, bookID, contacts.GroupCreate{Name: "VIP"})
		if err != nil {
			return err
		}
		if err := q.UpsertDAVCard(ctx, sqlcgen.UpsertDAVCardParams{
			CollectionID: bookCollID, Href: "/contacts/alice/default/" + cnt.ID + ".vcf",
			Etag: `"c-1"`, Kind: syncconn.ItemContact, ContactID: sql.NullString{String: cnt.ID, Valid: true},
		}); err != nil {
			return err
		}
		return q.UpsertDAVCard(ctx, sqlcgen.UpsertDAVCardParams{
			CollectionID: bookCollID, Href: "/contacts/alice/default/" + grp.ID + ".vcf",
			Etag: `"g-1"`, Kind: syncconn.ItemGroup, GroupID: sql.NullString{String: grp.ID, Valid: true},
		})
	})
	if err != nil {
		t.Fatalf("seed synced contact/group: %v", err)
	}
	if _, err := env.contacts.EditContactGroup(ctx, env.principal, userContactOrigin, grp.ID, contacts.GroupETag(grp.ID, grp.Version), contacts.GroupEdit{
		AddContactIDs: []string{cnt.ID},
	}); err != nil {
		t.Fatalf("add contact to group: %v", err)
	}
	if err := env.contacts.DeleteContact(ctx, env.principal, userContactOrigin, cnt.ID, contacts.ContactETag(cnt.ID, cnt.Version)); err != nil {
		t.Fatalf("trash synced contact: %v", err)
	}
	cPush, err := env.store.Queries().GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: bookCollID, ItemKind: syncconn.ItemContact, ItemID: cnt.ID,
	})
	if err != nil || cPush.Op != syncconn.PushDelete {
		t.Fatalf("expected contact PushDelete, got %+v err=%v", cPush, err)
	}
	// Restore BEFORE the delete push runs -> keeps original ID/UID/href and turns delete into put.
	restoredQuickCnt, err := env.contacts.RestoreTrashContact(ctx, env.principal, userContactOrigin, cnt.ID)
	if err != nil {
		t.Fatalf("restore synced contact before push: %v", err)
	}
	if restoredQuickCnt.ID != cnt.ID || restoredQuickCnt.Uid != cnt.Uid {
		t.Fatalf("expected same ID/UID when restored before delete push, got (%q,%q) vs (%q,%q)",
			restoredQuickCnt.ID, restoredQuickCnt.Uid, cnt.ID, cnt.Uid)
	}
	cPushQuick, err := env.store.Queries().GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: bookCollID, ItemKind: syncconn.ItemContact, ItemID: restoredQuickCnt.ID,
	})
	if err != nil || cPushQuick.Op != syncconn.PushPut || cPushQuick.Href != cPush.Href {
		t.Fatalf("expected pending delete flipped to PushPut at same href, got %+v err=%v", cPushQuick, err)
	}

	// Simulate upload completing, trash again, simulate delete finishing remotely, then restore -> fresh ID/UID/href + PushPut.
	if err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: bookCollID, Href: cPushQuick.Href}); err != nil {
			return err
		}
		return q.UpsertDAVCard(ctx, sqlcgen.UpsertDAVCardParams{
			CollectionID: bookCollID, Href: cPushQuick.Href, Etag: `"c-2"`, Kind: syncconn.ItemContact,
			ContactID: sql.NullString{String: restoredQuickCnt.ID, Valid: true},
		})
	}); err != nil {
		t.Fatalf("simulate contact upload: %v", err)
	}
	if err := env.contacts.DeleteContact(ctx, env.principal, userContactOrigin, restoredQuickCnt.ID, contacts.ContactETag(restoredQuickCnt.ID, restoredQuickCnt.Version)); err != nil {
		t.Fatalf("re-trash synced contact: %v", err)
	}
	if err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{CollectionID: bookCollID, Href: cPushQuick.Href}); err != nil {
			return err
		}
		return q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: bookCollID, Href: cPushQuick.Href})
	}); err != nil {
		t.Fatalf("simulate contact delete push: %v", err)
	}
	restoredCnt, err := env.contacts.RestoreTrashContact(ctx, env.principal, userContactOrigin, restoredQuickCnt.ID)
	if err != nil {
		t.Fatalf("restore synced contact after push: %v", err)
	}
	if restoredCnt.ID == cnt.ID || restoredCnt.Uid == cnt.Uid {
		t.Fatalf("expected fresh ID and UID after delete push completed, got (%q,%q) vs (%q,%q)",
			restoredCnt.ID, restoredCnt.Uid, cnt.ID, cnt.Uid)
	}
	cPushAfter, err := env.store.Queries().GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: bookCollID, ItemKind: syncconn.ItemContact, ItemID: restoredCnt.ID,
	})
	if err != nil || cPushAfter.Op != syncconn.PushPut || cPushAfter.Href == cPush.Href || cPushAfter.BaseEtag != "" {
		t.Fatalf("expected fresh contact PushPut at new href on restore after delete push, got %+v err=%v", cPushAfter, err)
	}
	gPushAfter, err := env.store.Queries().GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: bookCollID, ItemKind: syncconn.ItemGroup, ItemID: grp.ID,
	})
	if err != nil || gPushAfter.Op != syncconn.PushPut {
		t.Fatalf("expected group PushPut on contact restore, got %+v err=%v", gPushAfter, err)
	}

	// 5. Disconnect with keepCopies=true (detach as local) preserves trashed items!
	if err := env.cal.DeleteEvent(ctx, env.principal, userCalOrigin, restoredAfterPush.Row.ID, calendar.CollectionETag(restoredAfterPush.Row.ID, restoredAfterPush.Row.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("re-trash event before detach: %v", err)
	}
	preview, err := env.svc.PreviewDisconnect(ctx, wsID, connID)
	if err != nil {
		t.Fatalf("PreviewDisconnect: %v", err)
	}
	if err := env.svc.DisconnectConnection(ctx, env.principal, connID, preview.Events, preview.Contacts, true); err != nil {
		t.Fatalf("DisconnectConnection(keepCopies=true): %v", err)
	}
	calTrashAfterDetach, err := env.cal.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(calTrashAfterDetach.Items) != 1 {
		t.Fatalf("expected trashed event preserved on detach, got %+v err=%v", calTrashAfterDetach.Items, err)
	}
}

func TestSyncedAddressBookDisconnectRemoveDataPurgesContactTrash(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t, nil)
	ctx := t.Context()
	wsID := env.workspaceID

	connID := id.MustNew(id.PrefixSyncConnection)
	bookID := id.MustNew(id.PrefixAddressBook)
	bookCollID := id.MustNew(id.PrefixSyncCollection)

	var liveCnt, trashedCnt sqlcgen.Contact
	err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: wsID, Kind: "caldav",
		}); err != nil {
			return err
		}
		if _, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID: bookID, WorkspaceID: wsID, Name: "Synced Account Book", Slug: "synced-account-book", Color: "#3b82f6",
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE address_books SET sync_connection_id = ? WHERE id = ?`, connID, bookID); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
			ID: bookCollID, ConnectionID: connID, WorkspaceID: wsID, Pillar: "contacts",
			Href: "/contacts/alice/remove/", RemoteName: "Synced Account Book", RemoteWritable: true,
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE dav_collections SET address_book_id = ? WHERE id = ?`, bookID, bookCollID); err != nil {
			return err
		}
		liveName, trashedName := "LiveSynced", "TrashedSynced"
		var cerr error
		liveCnt, cerr = env.contacts.CreateContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, bookID, contacts.Edit{FirstName: &liveName})
		if cerr != nil {
			return cerr
		}
		trashedCnt, cerr = env.contacts.CreateContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, bookID, contacts.Edit{FirstName: &trashedName})
		return cerr
	})
	if err != nil {
		t.Fatalf("seed synced book: %v", err)
	}

	userOrigin := contacts.OriginUser(env.userID)
	if err := env.contacts.DeleteContact(ctx, env.principal, userOrigin, trashedCnt.ID, contacts.ContactETag(trashedCnt.ID, trashedCnt.Version)); err != nil {
		t.Fatalf("trash synced contact: %v", err)
	}

	preview, err := env.svc.PreviewDisconnect(ctx, wsID, connID)
	if err != nil {
		t.Fatalf("PreviewDisconnect: %v", err)
	}
	if err := env.svc.DisconnectConnection(ctx, env.principal, connID, preview.Events, preview.Contacts, false); err != nil {
		t.Fatalf("DisconnectConnection(keepCopies=false): %v", err)
	}

	// Verify zero orphaned rows across live contacts, contact_trash, address_book_trash, and contact_trash_fts.
	for _, check := range []struct {
		name  string
		query string
		args  []any
	}{
		{"live contacts", `SELECT COUNT(*) FROM contacts WHERE id IN (?, ?)`, []any{liveCnt.ID, trashedCnt.ID}},
		{"contact_trash", `SELECT COUNT(*) FROM contact_trash WHERE workspace_id = ?`, []any{wsID}},
		{"address_book_trash", `SELECT COUNT(*) FROM address_book_trash WHERE workspace_id = ?`, []any{wsID}},
		{"contact_trash_fts", `SELECT COUNT(*) FROM contact_trash_fts WHERE contact_id = ?`, []any{trashedCnt.ID}},
	} {
		var count int
		if err := env.store.Reader().QueryRowContext(ctx, check.query, check.args...).Scan(&count); err != nil {
			t.Fatalf("count %s: %v", check.name, err)
		}
		if count != 0 {
			t.Fatalf("%s count after disconnect(keepCopies=false) = %d, want 0", check.name, count)
		}
	}
}

func TestSyncedCalendarDisconnectRemoveDataPurgesCalendarEventTrash(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t, nil)
	ctx := t.Context()
	wsID := env.workspaceID

	connID := id.MustNew(id.PrefixSyncConnection)
	calID := id.MustNew(id.PrefixCalendar)
	calCollID := id.MustNew(id.PrefixSyncCollection)

	var liveEvt, trashedEvt sqlcgen.CalendarEvent
	err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: wsID, Kind: "caldav",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: wsID, Slug: "synced-remove-cal", Name: "Synced Remove Cal", Color: "#2563eb",
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE calendars SET sync_connection_id = ? WHERE id = ?`, connID, calID); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
			ID: calCollID, ConnectionID: connID, WorkspaceID: wsID, Pillar: "calendar",
			Href: "/calendars/alice/remove/", RemoteName: "Synced Remove Cal", RemoteColor: "#2563eb", RemoteWritable: true,
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE dav_collections SET calendar_id = ? WHERE id = ?`, calID, calCollID); err != nil {
			return err
		}
		liveSummary, trashedSummary := "LiveSyncedEvent", "TrashedSyncedEvent"
		start1, end1 := "2027-03-16T09:00:00", "2027-03-16T10:00:00"
		start2, end2 := "2027-03-17T09:00:00", "2027-03-17T10:00:00"
		var cerr error
		liveEvt, cerr = env.cal.CreateEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, calID, "", calendar.Fields{
			Summary: &liveSummary, Start: &start1, End: &end1,
		})
		if cerr != nil {
			return cerr
		}
		trashedEvt, cerr = env.cal.CreateEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, calID, "", calendar.Fields{
			Summary: &trashedSummary, Start: &start2, End: &end2,
		})
		return cerr
	})
	if err != nil {
		t.Fatalf("seed synced calendar: %v", err)
	}

	userOrigin := calendar.OriginUser(env.userID, calendar.InvitationOptions{})
	if err := env.cal.DeleteEvent(ctx, env.principal, userOrigin, trashedEvt.ID, calendar.CollectionETag(trashedEvt.ID, trashedEvt.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash synced event: %v", err)
	}

	preview, err := env.svc.PreviewDisconnect(ctx, wsID, connID)
	if err != nil {
		t.Fatalf("PreviewDisconnect: %v", err)
	}
	if err := env.svc.DisconnectConnection(ctx, env.principal, connID, preview.Events, preview.Contacts, false); err != nil {
		t.Fatalf("DisconnectConnection(keepCopies=false): %v", err)
	}

	for _, check := range []struct {
		name  string
		query string
		args  []any
	}{
		{"live events", `SELECT COUNT(*) FROM calendar_events WHERE id IN (?, ?)`, []any{liveEvt.ID, trashedEvt.ID}},
		{"calendar_event_trash", `SELECT COUNT(*) FROM calendar_event_trash WHERE workspace_id = ?`, []any{wsID}},
		{"calendar_trash", `SELECT COUNT(*) FROM calendar_trash WHERE workspace_id = ?`, []any{wsID}},
		{"calendar_trash_fts", `SELECT COUNT(*) FROM calendar_trash_fts WHERE event_id = ?`, []any{trashedEvt.ID}},
	} {
		var count int
		if err := env.store.Reader().QueryRowContext(ctx, check.query, check.args...).Scan(&count); err != nil {
			t.Fatalf("count %s: %v", check.name, err)
		}
		if count != 0 {
			t.Fatalf("%s count after disconnect(keepCopies=false) = %d, want 0", check.name, count)
		}
	}
}

func TestSyncedTrashRestorePendingDeleteUIDClashAllocatesFreshID(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t, nil)
	ctx := t.Context()
	wsID := env.workspaceID

	connID := id.MustNew(id.PrefixSyncConnection)
	calID := id.MustNew(id.PrefixCalendar)
	calCollID := id.MustNew(id.PrefixSyncCollection)
	bookID := id.MustNew(id.PrefixAddressBook)
	bookCollID := id.MustNew(id.PrefixSyncCollection)

	err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: wsID, Kind: "caldav",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: wsID, Slug: "synced-cal-clash", Name: "Synced Cal Clash", Color: "#2563eb",
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE calendars SET sync_connection_id = ? WHERE id = ?`, connID, calID); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
			ID: calCollID, ConnectionID: connID, WorkspaceID: wsID, Pillar: "calendar",
			Href: "/calendars/alice/clash/", RemoteName: "Synced Cal Clash", RemoteColor: "#2563eb", RemoteWritable: true,
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE dav_collections SET calendar_id = ? WHERE id = ?`, calID, calCollID); err != nil {
			return err
		}
		if _, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID: bookID, WorkspaceID: wsID, Name: "Synced Book Clash", Slug: "synced-book-clash",
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE address_books SET sync_connection_id = ? WHERE id = ?`, connID, bookID); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
			ID: bookCollID, ConnectionID: connID, WorkspaceID: wsID, Pillar: "contacts",
			Href: "/contacts/alice/clash/", RemoteName: "Synced Book Clash", RemoteWritable: true,
		}); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `UPDATE dav_collections SET address_book_id = ? WHERE id = ?`, bookID, bookCollID)
		return err
	})
	if err != nil {
		t.Fatalf("seed synced collections: %v", err)
	}

	// 1. Calendar: trash synced event (leaving PushDelete pending), then insert another live event with the same UID.
	calSummary := "Clash Standup"
	calStart := "2027-03-20T09:00:00"
	calEnd := "2027-03-20T10:00:00"
	var evt sqlcgen.CalendarEvent
	err = env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		evt, err = env.cal.CreateEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, calID, "", calendar.Fields{
			Summary: &calSummary, Start: &calStart, End: &calEnd,
		})
		if err != nil {
			return err
		}
		return q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: calCollID, Href: "/calendars/alice/clash/" + evt.ID + ".ics",
			Etag: `"e-1"`, Kind: "event", EventID: sql.NullString{String: evt.ID, Valid: true},
		})
	})
	if err != nil {
		t.Fatalf("seed synced event: %v", err)
	}
	userCalOrigin := calendar.OriginUser(env.userID, calendar.InvitationOptions{})
	if err := env.cal.DeleteEvent(ctx, env.principal, userCalOrigin, evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("trash synced event: %v", err)
	}
	if err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, inspectErr := calendar.Inspect(evt.Ical)
		if inspectErr != nil {
			return inspectErr
		}
		_, insertErr := env.cal.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, calID, id.MustNew(id.PrefixEvent), "", payload)
		return insertErr
	}); err != nil {
		t.Fatalf("seed live event taking same UID: %v", err)
	}
	restoredEvt, err := env.cal.RestoreTrashEvent(ctx, env.principal, evt.ID)
	if err != nil {
		t.Fatalf("restore event with pending delete + UID clash: %v", err)
	}
	if restoredEvt.Row.ID == evt.ID || restoredEvt.Row.Uid == evt.Uid {
		t.Fatalf("expected fresh ID and UID, got (%q,%q) vs (%q,%q)", restoredEvt.Row.ID, restoredEvt.Row.Uid, evt.ID, evt.Uid)
	}
	oldCalPush, err := env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: evt.ID,
	})
	if err != nil || oldCalPush.Op != syncconn.PushDelete {
		t.Fatalf("expected original pending PushDelete preserved for old event ID, got %+v err=%v", oldCalPush, err)
	}
	newCalPush, err := env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: restoredEvt.Row.ID,
	})
	if err != nil || newCalPush.Op != syncconn.PushPut || newCalPush.Href == oldCalPush.Href {
		t.Fatalf("expected separate PushPut at new href for restored event, got %+v err=%v", newCalPush, err)
	}

	// 2. Contacts: trash synced contact (leaving PushDelete pending), then insert another live contact with the same UID.
	firstName := "Grace"
	var cnt sqlcgen.Contact
	err = env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		cnt, err = env.contacts.CreateContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, bookID, contacts.Edit{FirstName: &firstName})
		if err != nil {
			return err
		}
		return q.UpsertDAVCard(ctx, sqlcgen.UpsertDAVCardParams{
			CollectionID: bookCollID, Href: "/contacts/alice/clash/" + cnt.ID + ".vcf",
			Etag: `"c-1"`, Kind: syncconn.ItemContact, ContactID: sql.NullString{String: cnt.ID, Valid: true},
		})
	})
	if err != nil {
		t.Fatalf("seed synced contact: %v", err)
	}
	userContactOrigin := contacts.OriginUser(env.userID)
	if err := env.contacts.DeleteContact(ctx, env.principal, userContactOrigin, cnt.ID, contacts.ContactETag(cnt.ID, cnt.Version)); err != nil {
		t.Fatalf("trash synced contact: %v", err)
	}
	if err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, insertErr := env.contacts.InsertContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, bookID, id.MustNew(id.PrefixContact), cnt.Uid, "", cnt.Card)
		return insertErr
	}); err != nil {
		t.Fatalf("seed live contact taking same UID: %v", err)
	}
	restoredCnt, err := env.contacts.RestoreTrashContact(ctx, env.principal, userContactOrigin, cnt.ID)
	if err != nil {
		t.Fatalf("restore contact with pending delete + UID clash: %v", err)
	}
	if restoredCnt.ID == cnt.ID || restoredCnt.Uid == cnt.Uid {
		t.Fatalf("expected fresh contact ID and UID, got (%q,%q) vs (%q,%q)", restoredCnt.ID, restoredCnt.Uid, cnt.ID, cnt.Uid)
	}
	oldCntPush, err := env.store.Queries().GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: bookCollID, ItemKind: syncconn.ItemContact, ItemID: cnt.ID,
	})
	if err != nil || oldCntPush.Op != syncconn.PushDelete {
		t.Fatalf("expected original pending contact PushDelete preserved, got %+v err=%v", oldCntPush, err)
	}
	newCntPush, err := env.store.Queries().GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: bookCollID, ItemKind: syncconn.ItemContact, ItemID: restoredCnt.ID,
	})
	if err != nil || newCntPush.Op != syncconn.PushPut || newCntPush.Href == oldCntPush.Href {
		t.Fatalf("expected separate contact PushPut at new href, got %+v err=%v", newCntPush, err)
	}
}

func TestSyncedCalDAVPartialTrashReattachAndPendingOutboxSafety(t *testing.T) {
	t.Parallel()
	env := newTestEnv(t, nil)
	ctx := t.Context()
	wsID := env.workspaceID

	connID := id.MustNew(id.PrefixSyncConnection)
	calID := id.MustNew(id.PrefixCalendar)
	calCollID := id.MustNew(id.PrefixSyncCollection)

	err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: wsID, Kind: "caldav",
		}); err != nil {
			return err
		}
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID: calID, WorkspaceID: wsID, Slug: "caldav-partial", Name: "CalDAV Work", Color: "#2563eb",
		}); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `UPDATE calendars SET sync_connection_id = ? WHERE id = ?`, connID, calID); err != nil {
			return err
		}
		if _, err := q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
			ID: calCollID, ConnectionID: connID, WorkspaceID: wsID, Pillar: "calendar",
			Href: "/calendars/alice/partial/", RemoteName: "CalDAV Work", RemoteColor: "#2563eb", RemoteWritable: true,
		}); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `UPDATE dav_collections SET calendar_id = ? WHERE id = ?`, calID, calCollID)
		return err
	})
	if err != nil {
		t.Fatalf("seed caldav collection: %v", err)
	}

	summary := "CalDAV Daily"
	start := "2027-06-01T09:00:00"
	end := "2027-06-01T10:00:00"
	tz := "UTC"
	var series sqlcgen.CalendarEvent
	err = env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		series, err = env.cal.CreateEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, calID, "", calendar.Fields{
			Summary:  &summary,
			Start:    &start,
			End:      &end,
			Timezone: &tz,
			Recurrence: &calendar.RecurrenceRule{
				Frequency: "DAILY",
				Count:     5,
			},
		})
		if err != nil {
			return err
		}
		return q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
			CollectionID: calCollID, Href: "/calendars/alice/partial/" + series.ID + ".ics",
			Etag: `"dav-1"`, Kind: "event", EventID: sql.NullString{String: series.ID, Valid: true},
		})
	})
	if err != nil {
		t.Fatalf("seed caldav series: %v", err)
	}

	userOrigin := calendar.OriginUser(env.userID, calendar.InvitationOptions{})

	// 1. Delete "following" on CalDAV -> truncates series (queues PushPut) and creates Trash row.
	delFollow, err := env.cal.DeleteEventWithResult(ctx, env.principal, userOrigin, series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-06-03T09:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("caldav following delete: %v", err)
	}
	push, err := env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: series.ID,
	})
	if err != nil || push.Op != syncconn.PushPut {
		t.Fatalf("expected PushPut after CalDAV following delete, got %+v err=%v", push, err)
	}

	// 2. Restore "following" on CalDAV -> re-attaches directly into intact parent series
	//    restoring COUNT=5 and safely updating the pending PushPut in place!
	restored, err := env.cal.RestoreTrashEvent(ctx, env.principal, delFollow.TrashID)
	if err != nil {
		t.Fatalf("caldav following restore: %v", err)
	}
	if restored.Row.ID != series.ID || restored.Row.Uid != series.Uid {
		t.Fatalf("expected CalDAV following restore to re-attach into parent %s, got %+v", series.ID, restored.Row)
	}
	pushAfter, err := env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: series.ID,
	})
	if err != nil || pushAfter.Op != syncconn.PushPut || pushAfter.Ical != restored.Row.Ical {
		t.Fatalf("expected pending PushPut updated with restored iCal, got %+v err=%v", pushAfter, err)
	}

	// 3. Simulate completed CalDAV push (dav_pushes cleared, dav_objects ETag advanced),
	//    then detach an override, delete that override occurrence, complete the push, and restore!
	clearPushAndAdvanceETag := func(newETag string) {
		t.Helper()
		if err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := q.DeleteDAVPush(ctx, sqlcgen.DeleteDAVPushParams{
				CollectionID: calCollID,
				Href:         "/calendars/alice/partial/" + series.ID + ".ics",
			}); err != nil {
				return err
			}
			return q.UpsertDAVObject(ctx, sqlcgen.UpsertDAVObjectParams{
				CollectionID: calCollID,
				Href:         "/calendars/alice/partial/" + series.ID + ".ics",
				Etag:         newETag,
				Kind:         "event",
				EventID:      sql.NullString{String: series.ID, Valid: true},
			})
		}); err != nil {
			t.Fatalf("advance caldav push %s: %v", newETag, err)
		}
	}
	clearPushAndAdvanceETag(`"dav-2"`)

	ovSummary := "CalDAV Special Override"
	ovStart := "2027-06-02T14:00:00"
	ovEnd := "2027-06-02T15:00:00"
	edited, err := env.cal.EditEvent(ctx, env.principal, userOrigin, series.ID, calendar.CollectionETag(restored.Row.ID, restored.Row.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-06-02T09:00:00Z",
	}, calendar.Fields{
		Summary: &ovSummary,
		Start:   &ovStart,
		End:     &ovEnd,
	}, nil)
	if err != nil {
		t.Fatalf("edit caldav override: %v", err)
	}
	clearPushAndAdvanceETag(`"dav-3"`)

	delOv, err := env.cal.DeleteEventWithResult(ctx, env.principal, userOrigin, series.ID, calendar.CollectionETag(edited.ID, edited.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-06-02T09:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("delete caldav override occurrence: %v", err)
	}
	clearPushAndAdvanceETag(`"dav-4"`)

	restoredOv, err := env.cal.RestoreTrashEvent(ctx, env.principal, delOv.TrashID)
	if err != nil {
		t.Fatalf("restore caldav override after completed push: %v", err)
	}
	if restoredOv.Row.ID != series.ID || restoredOv.Row.Uid != series.Uid {
		t.Fatalf("expected CalDAV override restore to re-attach into %s, got %+v", series.ID, restoredOv.Row)
	}
	pushOv, err := env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: series.ID,
	})
	if err != nil || pushOv.Op != syncconn.PushPut || pushOv.BaseEtag != `"dav-4"` {
		t.Fatalf("expected fresh PushPut based on dav-4 after completed-push override restore, got %+v err=%v", pushOv, err)
	}

	// 4. Also verify completed-push following delete -> restore queues fresh PushPut on latest ETag.
	clearPushAndAdvanceETag(`"dav-5"`)
	delFollow2, err := env.cal.DeleteEventWithResult(ctx, env.principal, userOrigin, series.ID, calendar.CollectionETag(restoredOv.Row.ID, restoredOv.Row.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-06-04T09:00:00Z",
	}, calendar.EventFollowActionKeep)
	if err != nil {
		t.Fatalf("caldav second following delete: %v", err)
	}
	clearPushAndAdvanceETag(`"dav-6"`)
	restoredFollow2, err := env.cal.RestoreTrashEvent(ctx, env.principal, delFollow2.TrashID)
	if err != nil {
		t.Fatalf("caldav following restore after completed push: %v", err)
	}
	if restoredFollow2.Row.ID != series.ID {
		t.Fatalf("expected CalDAV following restore after push to re-attach into %s, got %s", series.ID, restoredFollow2.Row.ID)
	}
	pushFollow2, err := env.store.Queries().GetCollectionPushForEvent(ctx, sqlcgen.GetCollectionPushForEventParams{
		CollectionID: calCollID, EventID: series.ID,
	})
	if err != nil || pushFollow2.Op != syncconn.PushPut || pushFollow2.BaseEtag != `"dav-6"` {
		t.Fatalf("expected fresh PushPut based on dav-6 after completed-push following restore, got %+v err=%v", pushFollow2, err)
	}
}
