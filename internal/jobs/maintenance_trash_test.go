package jobs_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	_ "github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	_ "github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestMaintenancePurgesExpiredCalendarAndContactsTrash(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	t0 := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(t0)
	store := openJobsStore(t, filepath.Join(t.TempDir(), "data"), fc)
	t.Cleanup(func() { _ = store.Close() })

	cfg, err := config.Resolve(config.Input{})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	syncSvc := wsync.NewService(store, fc)

	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: fc})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	updates := make(chan jobs.Job, 256)
	mgr.SetOnAdminJobUpdated(func(j jobs.Job) {
		updates <- j
	})
	if err := jobs.RegisterMaintenanceJobs(mgr, store, syncSvc, fc, func() *config.Config { return cfg }, nil); err != nil {
		t.Fatalf("RegisterMaintenanceJobs: %v", err)
	}
	if err := mgr.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	wsID, _, _ := seedTasksWorkspace(t, store, t0, "alice", "")
	calID := id.MustNew(id.PrefixCalendar)
	bookID := id.MustNew(id.PrefixAddressBook)
	oldEvtID := id.MustNew(id.PrefixEvent)
	newEvtID := id.MustNew(id.PrefixEvent)
	oldOccTrashID := id.MustNew(id.PrefixEvent)
	newOccTrashID := id.MustNew(id.PrefixEvent)
	oldFollowTrashID := id.MustNew(id.PrefixEvent)
	newFollowTrashID := id.MustNew(id.PrefixEvent)
	parentSeriesID := id.MustNew(id.PrefixEvent)
	oldCalTrashID := id.MustNew(id.PrefixCalendar)
	newCalTrashID := id.MustNew(id.PrefixCalendar)
	oldBundledEvtID := id.MustNew(id.PrefixEvent)
	newBundledEvtID := id.MustNew(id.PrefixEvent)
	oldCntID := id.MustNew(id.PrefixContact)
	newCntID := id.MustNew(id.PrefixContact)
	oldBookTrashID := id.MustNew(id.PrefixAddressBook)
	newBookTrashID := id.MustNew(id.PrefixAddressBook)
	oldBundledCntID := id.MustNew(id.PrefixContact)
	newBundledCntID := id.MustNew(id.PrefixContact)

	run1 := t0.Add(jobs.DailyPruningInterval)
	expiredAt := db.FormatTime(run1.Add(-31 * 24 * time.Hour))
	recentAt := db.FormatTime(run1.Add(-5 * 24 * time.Hour))

	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID:          calID,
			WorkspaceID: wsID,
			Slug:        "personal",
			Name:        "Personal",
			Color:       "#2563eb",
		}); err != nil {
			return err
		}
		if _, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID:          bookID,
			WorkspaceID: wsID,
			Name:        "Personal",
			Slug:        "personal",
		}); err != nil {
			return err
		}

		sampleIcal := func(uid, summary string) string {
			return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\nBEGIN:VEVENT\r\nUID:" + uid + "\r\nDTSTART:20261210T100000Z\r\nDTEND:20261210T110000Z\r\nSUMMARY:" + summary + "\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
		}
		sampleCard := func(uid, fn string) string {
			return "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:" + fn + "\r\nN:" + fn + ";;;;\r\nEND:VCARD\r\n"
		}

		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID: oldEvtID, WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true},
			OriginalCalendarID: calID, CalendarName: "Personal", CalendarColor: "#2563eb",
			TrashKind: "event",
			Uid:       oldEvtID, Ical: sampleIcal(oldEvtID, "Expired Event"), Summary: "Expired Event",
			StartsAt: "2026-12-10T10:00:00Z", EndsAt: "2026-12-10T11:00:00Z", DeletedAt: expiredAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID: newEvtID, WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true},
			OriginalCalendarID: calID, CalendarName: "Personal", CalendarColor: "#2563eb",
			TrashKind: "event",
			Uid:       newEvtID, Ical: sampleIcal(newEvtID, "Recent Event"), Summary: "Recent Event",
			StartsAt: "2026-12-10T10:00:00Z", EndsAt: "2026-12-10T11:00:00Z", DeletedAt: recentAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID: oldOccTrashID, WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true},
			OriginalCalendarID: calID, CalendarName: "Personal", CalendarColor: "#2563eb",
			TrashKind: "occurrence", ParentEventID: parentSeriesID, RecurrenceID: "2026-12-11T10:00:00Z",
			Uid: parentSeriesID, Ical: sampleIcal(parentSeriesID, "Expired Partial Occurrence"), Summary: "Expired Partial Occurrence",
			StartsAt: "2026-12-11T10:00:00Z", EndsAt: "2026-12-11T11:00:00Z", DeletedAt: expiredAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID: newOccTrashID, WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true},
			OriginalCalendarID: calID, CalendarName: "Personal", CalendarColor: "#2563eb",
			TrashKind: "occurrence", ParentEventID: parentSeriesID, RecurrenceID: "2026-12-12T10:00:00Z",
			Uid: parentSeriesID, Ical: sampleIcal(parentSeriesID, "Recent Partial Occurrence"), Summary: "Recent Partial Occurrence",
			StartsAt: "2026-12-12T10:00:00Z", EndsAt: "2026-12-12T11:00:00Z", DeletedAt: recentAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID: oldFollowTrashID, WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true},
			OriginalCalendarID: calID, CalendarName: "Personal", CalendarColor: "#2563eb",
			TrashKind: "following", ParentEventID: parentSeriesID, RecurrenceID: "2026-12-15T10:00:00Z",
			Uid: parentSeriesID, Ical: sampleIcal(parentSeriesID, "Expired Following Tail"), Summary: "Expired Following Tail",
			StartsAt: "2026-12-15T10:00:00Z", EndsAt: "2026-12-15T11:00:00Z", Recurring: 1, DeletedAt: expiredAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID: newFollowTrashID, WorkspaceID: wsID, CalendarID: sql.NullString{String: calID, Valid: true},
			OriginalCalendarID: calID, CalendarName: "Personal", CalendarColor: "#2563eb",
			TrashKind: "following", ParentEventID: parentSeriesID, RecurrenceID: "2026-12-20T10:00:00Z",
			Uid: parentSeriesID, Ical: sampleIcal(parentSeriesID, "Recent Following Tail"), Summary: "Recent Following Tail",
			StartsAt: "2026-12-20T10:00:00Z", EndsAt: "2026-12-20T11:00:00Z", Recurring: 1, DeletedAt: recentAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarTrash(ctx, sqlcgen.InsertCalendarTrashParams{
			ID: oldCalTrashID, WorkspaceID: wsID, Name: "Expired Calendar", Slug: "expired-cal",
			Color: "#3b82f6", Hidden: false, DavExposed: true, DavColorAlpha: "FF", DeletedAt: expiredAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID: oldBundledEvtID, WorkspaceID: wsID, CalendarName: "Expired Calendar", CalendarColor: "#3b82f6",
			CalendarTrashID: sql.NullString{String: oldCalTrashID, Valid: true},
			TrashKind:       "event",
			Uid:             oldBundledEvtID, Ical: sampleIcal(oldBundledEvtID, "Expired Bundled Event"), Summary: "Expired Bundled Event",
			StartsAt: "2026-12-10T10:00:00Z", EndsAt: "2026-12-10T11:00:00Z", DeletedAt: expiredAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarTrash(ctx, sqlcgen.InsertCalendarTrashParams{
			ID: newCalTrashID, WorkspaceID: wsID, Name: "Recent Calendar", Slug: "recent-cal",
			Color: "#10b981", Hidden: false, DavExposed: true, DavColorAlpha: "FF", DeletedAt: recentAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
			ID: newBundledEvtID, WorkspaceID: wsID, CalendarName: "Recent Calendar", CalendarColor: "#10b981",
			CalendarTrashID: sql.NullString{String: newCalTrashID, Valid: true},
			TrashKind:       "event",
			Uid:             newBundledEvtID, Ical: sampleIcal(newBundledEvtID, "Recent Bundled Event"), Summary: "Recent Bundled Event",
			StartsAt: "2026-12-10T10:00:00Z", EndsAt: "2026-12-10T11:00:00Z", DeletedAt: recentAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertContactTrash(ctx, sqlcgen.InsertContactTrashParams{
			ID: oldCntID, WorkspaceID: wsID, AddressBookID: sql.NullString{String: bookID, Valid: true},
			AddressBookName: "Personal", Uid: oldCntID,
			FirstName: "Expired", Card: sampleCard(oldCntID, "Expired Contact"),
			GroupsJson: "[]", DeletedAt: expiredAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertContactTrash(ctx, sqlcgen.InsertContactTrashParams{
			ID: newCntID, WorkspaceID: wsID, AddressBookID: sql.NullString{String: bookID, Valid: true},
			AddressBookName: "Personal", Uid: newCntID,
			FirstName: "Recent", Card: sampleCard(newCntID, "Recent Contact"),
			GroupsJson: "[]", DeletedAt: recentAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertAddressBookTrash(ctx, sqlcgen.InsertAddressBookTrashParams{
			ID: oldBookTrashID, WorkspaceID: wsID, Name: "Expired Book", Slug: "expired-book",
			Color: "#3b82f6", DavExposed: true, GroupsJson: "[]", DeletedAt: expiredAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertContactTrash(ctx, sqlcgen.InsertContactTrashParams{
			ID: oldBundledCntID, WorkspaceID: wsID, AddressBookName: "Expired Book",
			AddressBookTrashID: sql.NullString{String: oldBookTrashID, Valid: true},
			Uid:                oldBundledCntID, FirstName: "ExpiredBundle", Card: sampleCard(oldBundledCntID, "Expired Bundled Contact"),
			GroupsJson: "[]", DeletedAt: expiredAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertAddressBookTrash(ctx, sqlcgen.InsertAddressBookTrashParams{
			ID: newBookTrashID, WorkspaceID: wsID, Name: "Recent Book", Slug: "recent-book",
			Color: "#10b981", DavExposed: true, GroupsJson: "[]", DeletedAt: recentAt,
		}); err != nil {
			return err
		}
		if _, err := q.InsertContactTrash(ctx, sqlcgen.InsertContactTrashParams{
			ID: newBundledCntID, WorkspaceID: wsID, AddressBookName: "Recent Book",
			AddressBookTrashID: sql.NullString{String: newBookTrashID, Valid: true},
			Uid:                newBundledCntID, FirstName: "RecentBundle", Card: sampleCard(newBundledCntID, "Recent Bundled Contact"),
			GroupsJson: "[]", DeletedAt: recentAt,
		}); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		t.Fatalf("seed trash: %v", err)
	}

	fc.Advance(jobs.DailyPruningInterval)
	gotCal, gotCnt := false, false
	for !gotCal || !gotCnt {
		select {
		case j := <-updates:
			if j.Status != jobs.StatusSucceeded {
				continue
			}
			if j.Kind == jobs.KindPurgeTrashedCalendarEvents {
				gotCal = true
			}
			if j.Kind == jobs.KindPurgeTrashedContacts {
				gotCnt = true
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for daily trash purge jobs: cal=%v cnt=%v", gotCal, gotCnt)
		}
	}

	var evtCount, calTrashCount, cntCount, bookTrashCount, evtFTSCount, cntFTSCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT count(*) FROM calendar_event_trash WHERE workspace_id = ?`, wsID).Scan(&evtCount); err != nil {
		t.Fatalf("count evt trash: %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT count(*) FROM calendar_trash WHERE workspace_id = ?`, wsID).Scan(&calTrashCount); err != nil {
		t.Fatalf("count calendar_trash: %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT count(*) FROM contact_trash WHERE workspace_id = ?`, wsID).Scan(&cntCount); err != nil {
		t.Fatalf("count cnt trash: %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT count(*) FROM address_book_trash WHERE workspace_id = ?`, wsID).Scan(&bookTrashCount); err != nil {
		t.Fatalf("count address_book_trash: %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT count(*) FROM calendar_trash_fts WHERE calendar_trash_fts MATCH 'Expired'`).Scan(&evtFTSCount); err != nil {
		t.Fatalf("count evt fts: %v", err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT count(*) FROM contact_trash_fts WHERE contact_trash_fts MATCH 'Expired'`).Scan(&cntFTSCount); err != nil {
		t.Fatalf("count cnt fts: %v", err)
	}
	if evtCount != 4 || calTrashCount != 1 || cntCount != 2 || bookTrashCount != 1 || evtFTSCount != 0 || cntFTSCount != 0 {
		t.Fatalf("unexpected post-purge counts: evt=%d calTrash=%d cnt=%d bookTrash=%d evtFTS=%d cntFTS=%d", evtCount, calTrashCount, cntCount, bookTrashCount, evtFTSCount, cntFTSCount)
	}

	calChanges, err := syncSvc.ListChanges(ctx, wsync.ListParams{WorkspaceID: wsID, Pillars: []string{"calendar"}, Limit: 20})
	if err != nil || len(calChanges.Items) != 5 {
		t.Fatalf("unexpected calendar workspace_changes: %+v err=%v", calChanges.Items, err)
	}
	sawOldEvt, sawOldOcc, sawOldFollow, sawOldBundledEvt, sawOldCal := false, false, false, false, false
	for _, ch := range calChanges.Items {
		if ch.Op != wsync.OpDelete {
			t.Fatalf("unexpected op in calendar workspace_changes: %+v", ch)
		}
		switch {
		case ch.ResourceType == "calendar_trash" && ch.ResourceID == oldEvtID:
			sawOldEvt = true
		case ch.ResourceType == "calendar_trash" && ch.ResourceID == oldOccTrashID:
			sawOldOcc = true
		case ch.ResourceType == "calendar_trash" && ch.ResourceID == oldFollowTrashID:
			sawOldFollow = true
		case ch.ResourceType == "calendar_trash" && ch.ResourceID == oldBundledEvtID:
			sawOldBundledEvt = true
		case ch.ResourceType == "calendar_collection_trash" && ch.ResourceID == oldCalTrashID:
			sawOldCal = true
		}
	}
	if !sawOldEvt || !sawOldOcc || !sawOldFollow || !sawOldBundledEvt || !sawOldCal {
		t.Fatalf("missing expected calendar delete changes: oldEvt=%v oldOcc=%v oldFollow=%v oldBundledEvt=%v oldCal=%v (%+v)", sawOldEvt, sawOldOcc, sawOldFollow, sawOldBundledEvt, sawOldCal, calChanges.Items)
	}
	cntChanges, err := syncSvc.ListChanges(ctx, wsync.ListParams{WorkspaceID: wsID, Pillars: []string{"contacts"}, Limit: 20})
	if err != nil || len(cntChanges.Items) != 3 {
		t.Fatalf("unexpected contacts workspace_changes: %+v err=%v", cntChanges.Items, err)
	}
	sawOldCnt, sawOldBundled, sawOldBook := false, false, false
	for _, ch := range cntChanges.Items {
		if ch.Op != wsync.OpDelete {
			t.Fatalf("unexpected op in contacts workspace_changes: %+v", ch)
		}
		switch {
		case ch.ResourceType == "contact_trash" && ch.ResourceID == oldCntID:
			sawOldCnt = true
		case ch.ResourceType == "contact_trash" && ch.ResourceID == oldBundledCntID:
			sawOldBundled = true
		case ch.ResourceType == "address_book_trash" && ch.ResourceID == oldBookTrashID:
			sawOldBook = true
		}
	}
	if !sawOldCnt || !sawOldBundled || !sawOldBook {
		t.Fatalf("missing expected contacts delete changes: oldCnt=%v oldBundled=%v oldBook=%v (%+v)", sawOldCnt, sawOldBundled, sawOldBook, cntChanges.Items)
	}
}
