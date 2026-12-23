package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const resolveItemLinkPath = notesBasePath + "/resolve-item-link"

func resolveItemLinkHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]string) tasks.ItemLinkResolution {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, resolveItemLinkPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[tasks.ItemLinkResolution](t, body)
}

func TestNotesResolveItemLinkAllKinds(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))
	createOrdinaryDriveFolders(t, f)

	// 1. Seed Mail (live message, draft message, local draft)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Work",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "secret-password",
	})
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	liveMsgID := seedMailMessageInWorkspace(
		t, f, wsID, acct.ID, "INBOX", "inbox", 10,
		"roadmap-1@example.test", "Q4 Roadmap", "Dana", "dana@example.test", start.Add(-2*time.Hour),
	)
	remoteDraftMsgID := seedMailMessageInWorkspace(
		t, f, wsID, acct.ID, "Drafts", "drafts", 11,
		"remote-draft-1@example.test", "Draft Proposal", "Alice", "alice@example.test", start.Add(-1*time.Hour),
	)
	localDraftID := id.MustNew(id.PrefixMailDraft)
	ts := db.FormatTime(start.UTC())
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.CreateMailDraft(ctx, sqlcgen.CreateMailDraftParams{
			ID:             localDraftID,
			WorkspaceID:    wsID,
			MailAccountID:  acct.ID,
			ToJson:         "[]",
			CcJson:         "[]",
			BccJson:        "[]",
			Subject:        "Local Follow-Up Draft",
			BodyHtml:       "<p>Hello</p>",
			BodyText:       "Hello",
			Snippet:        "Hello",
			InReplyTo:      "",
			ReferencesJson: "[]",
			CreatedAt:      ts,
			UpdatedAt:      ts,
		})
		return err
	}); err != nil {
		t.Fatalf("CreateMailDraft: %v", err)
	}

	// 2. Seed Calendar (single event + recurring event)
	cal := createCalendarHTTP(t, f)
	singleEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:kickoff-item@example.test", "DTSTART;VALUE=DATE:20261210", "SUMMARY:Kickoff Sync"),
	}, "")
	recurringEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar": "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Test//EN\r\n" +
			"BEGIN:VEVENT\r\nUID:weekly-standup@example.test\r\nDTSTAMP:20261201T090000Z\r\n" +
			"DTSTART:20261207T090000Z\r\nDTEND:20261207T093000Z\r\nRRULE:FREQ=WEEKLY;COUNT=5\r\n" +
			"SUMMARY:Weekly Standup\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
	}, "")

	// 3. Seed Drive (subfolder, regular file, hidden dotfile, Note inside Notes/, standalone Markdown outside Notes/)
	subFolder := driveCreateFolder(t, f, "", "Projects", nil)
	regularFile := successfulUpload(t, f, subFolder.ID, "deck.pdf", []byte("%PDF-1.7"), nil)
	standaloneMD := successfulUpload(t, f, subFolder.ID, "README.md", []byte("# Project Readme\n"), nil)
	hiddenFile := successfulUpload(t, f, subFolder.ID, ".env.local", []byte("FOO=bar\n"), nil)
	note := createNoteHTTP(t, f, map[string]any{"name": "Launch Plan.md", "content": "# Launch Plan\nDetails"}, nil)

	// 4. Seed Contact
	book := createAddressBookFor(t, f, f.aliceCookie, "Team")
	contactID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Dana", "Vance", "dana@example.test", http.StatusCreated, "")

	// 5. Seed Tasks (parent task, subtask, archived task, trashed task)
	parentTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Finalize budget"})
	subTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Verify Q4 numbers", "parent_id": parentTask.ID})
	archivedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Archived milestone"})
	archiveHeaders := sameOriginHeaders(f.ti)
	archiveHeaders["If-Match"] = archivedTask.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+archivedTask.ID+"/archive", nil, f.aliceCookie, archiveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	trashedTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Trashed errand"})
	delTaskHeaders := sameOriginHeaders(f.ti)
	delTaskHeaders["If-Match"] = trashedTask.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+trashedTask.ID, nil, f.aliceCookie, delTaskHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// --- Verify live resolutions across all 6 kinds ---

	gotContact := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "contact", "target_id": contactID})
	if gotContact.Status != tasks.ItemLinkStatusLive || gotContact.TargetID != contactID || gotContact.Title != "Dana Vance" ||
		gotContact.CanonicalURI != "outpost-item://contact/"+contactID {
		t.Fatalf("live contact = %+v", gotContact)
	}

	gotMail := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "email", "target_id": liveMsgID})
	wantMailURI := "outpost-item://email/" + liveMsgID + "?mid=" + url.QueryEscape("roadmap-1@example.test")
	if gotMail.Status != tasks.ItemLinkStatusLive || gotMail.TargetID != liveMsgID || gotMail.Title != "Q4 Roadmap" ||
		gotMail.ThreadID == "" || gotMail.IsDraft || gotMail.MessageID != "roadmap-1@example.test" ||
		gotMail.CanonicalURI != wantMailURI {
		t.Fatalf("live email = %+v, want URI %q", gotMail, wantMailURI)
	}

	gotRemoteDraft := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "email", "target_id": remoteDraftMsgID})
	if gotRemoteDraft.Status != tasks.ItemLinkStatusLive || !gotRemoteDraft.IsDraft || gotRemoteDraft.Title != "Draft Proposal" {
		t.Fatalf("remote draft email = %+v", gotRemoteDraft)
	}

	gotLocalDraft := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "email", "target_id": localDraftID})
	if gotLocalDraft.Status != tasks.ItemLinkStatusLive || !gotLocalDraft.IsDraft || gotLocalDraft.Title != "Local Follow-Up Draft" ||
		gotLocalDraft.CanonicalURI != "outpost-item://email/"+localDraftID {
		t.Fatalf("local draft = %+v", gotLocalDraft)
	}

	// Task resolved by both tsk_ ID and T- ref
	gotTaskByID := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "task", "target_id": parentTask.ID})
	if gotTaskByID.Status != tasks.ItemLinkStatusLive || gotTaskByID.TargetID != parentTask.ID || gotTaskByID.Ref != parentTask.Ref ||
		gotTaskByID.Title != "Finalize budget" || gotTaskByID.CanonicalURI != "outpost-item://task/"+parentTask.Ref {
		t.Fatalf("live task by id = %+v", gotTaskByID)
	}
	gotTaskByRef := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "task", "target_id": parentTask.Ref})
	if gotTaskByRef.Status != tasks.ItemLinkStatusLive || gotTaskByRef.TargetID != parentTask.ID || gotTaskByRef.Ref != parentTask.Ref {
		t.Fatalf("live task by ref = %+v", gotTaskByRef)
	}
	gotSubtask := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "task", "target_id": subTask.Ref})
	if gotSubtask.Status != tasks.ItemLinkStatusLive || gotSubtask.ParentRef != parentTask.Ref {
		t.Fatalf("live subtask = %+v", gotSubtask)
	}
	gotArchived := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "task", "target_id": archivedTask.ID})
	if gotArchived.Status != tasks.ItemLinkStatusLive || !gotArchived.Archived {
		t.Fatalf("archived task = %+v", gotArchived)
	}
	gotTrashedTask := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "task", "target_id": trashedTask.ID})
	if gotTrashedTask.Status != tasks.ItemLinkStatusTrashed || gotTrashedTask.Ref != trashedTask.Ref {
		t.Fatalf("trashed task = %+v", gotTrashedTask)
	}

	// Single & recurring Calendar events
	gotSingleEvt := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":      "event",
		"target_id": singleEvt.ID,
		"date":      "2026-01-01", // stale date in a stored link must not override the event's live start day
	})
	wantSingleURI := "outpost-item://event/" + singleEvt.ID + "?uid=" + url.QueryEscape("kickoff-item@example.test")
	if gotSingleEvt.Status != tasks.ItemLinkStatusLive || gotSingleEvt.UID != "kickoff-item@example.test" ||
		gotSingleEvt.Date != "2026-12-10" || gotSingleEvt.RecurrenceID != "" || gotSingleEvt.CanonicalURI != wantSingleURI {
		t.Fatalf("live single event = %+v, want URI %q", gotSingleEvt, wantSingleURI)
	}
	gotRecurringEvt := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":          "event",
		"target_id":     recurringEvt.ID,
		"recurrence_id": "2026-12-14T09:00:00Z",
		"date":          "2026-12-14",
	})
	wantRecURI := "outpost-item://event/" + recurringEvt.ID +
		"?uid=" + url.QueryEscape("weekly-standup@example.test") +
		"&occ=" + url.QueryEscape("2026-12-14T09:00:00Z") +
		"&date=2026-12-14"
	if gotRecurringEvt.Status != tasks.ItemLinkStatusLive || gotRecurringEvt.UID != "weekly-standup@example.test" ||
		gotRecurringEvt.RecurrenceID != "2026-12-14T09:00:00Z" || gotRecurringEvt.Date != "2026-12-14" ||
		gotRecurringEvt.CanonicalURI != wantRecURI {
		t.Fatalf("recurring event = %+v, want URI %q", gotRecurringEvt, wantRecURI)
	}

	// Drive: file vs folder vs hidden vs standalone markdown vs Note inside Notes/
	gotFile := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "file", "target_id": regularFile.ID})
	if gotFile.Status != tasks.ItemLinkStatusLive || gotFile.ParentID != subFolder.ID || gotFile.Hidden || gotFile.IsFolder || gotFile.InNoteFolder ||
		gotFile.Title != "deck.pdf" {
		t.Fatalf("drive file = %+v", gotFile)
	}
	gotFolder := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "file", "target_id": subFolder.ID})
	if gotFolder.Status != tasks.ItemLinkStatusLive || !gotFolder.IsFolder || gotFolder.InNoteFolder || gotFolder.Title != "Projects" {
		t.Fatalf("drive folder = %+v", gotFolder)
	}
	gotHidden := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "file", "target_id": hiddenFile.ID})
	if gotHidden.Status != tasks.ItemLinkStatusLive || !gotHidden.Hidden || gotHidden.IsFolder || gotHidden.ParentID != subFolder.ID {
		t.Fatalf("hidden drive file = %+v", gotHidden)
	}
	gotStandalone := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "note", "target_id": standaloneMD.ID})
	if gotStandalone.Status != tasks.ItemLinkStatusLive || gotStandalone.InNoteFolder || gotStandalone.ParentID != subFolder.ID || gotStandalone.IsFolder {
		t.Fatalf("standalone markdown outside Notes/ = %+v", gotStandalone)
	}
	gotNote := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "note", "target_id": note.ID})
	if gotNote.Status != tasks.ItemLinkStatusLive || !gotNote.InNoteFolder || gotNote.IsFolder || gotNote.Title != "Launch Plan" {
		t.Fatalf("live note = %+v", gotNote)
	}
	// Linking a Note's Drive item ID with kind="file" still reports in_note_folder=true for smart routing.
	gotNoteAsFile := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "file", "target_id": note.ID})
	if gotNoteAsFile.Status != tasks.ItemLinkStatusLive || !gotNoteAsFile.InNoteFolder {
		t.Fatalf("note resolved as file = %+v", gotNoteAsFile)
	}

	// --- Email Message-ID healing and Mail Trash ---
	// Move email to Archive (delete old msg_ row, insert new msg_ row with same Message-ID).
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, wsID, liveMsgID); err != nil {
		t.Fatalf("delete original mail: %v", err)
	}
	healedMsgID := seedMailMessageInWorkspace(
		t, f, wsID, acct.ID, "Archive", "archive", 25,
		"roadmap-1@example.test", "Q4 Roadmap", "Dana", "dana@example.test", start.Add(-2*time.Hour),
	)
	gotHealedMail := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":         "email",
		"target_id":    liveMsgID,
		"fallback_key": "roadmap-1@example.test",
	})
	if gotHealedMail.Status != tasks.ItemLinkStatusLive || gotHealedMail.TargetID != healedMsgID ||
		gotHealedMail.MessageID != "roadmap-1@example.test" || gotHealedMail.ThreadID == "" {
		t.Fatalf("healed email = %+v, want TargetID=%s", gotHealedMail, healedMsgID)
	}
	// Replace live copy with Trash copy -> status=trashed.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, wsID, healedMsgID); err != nil {
		t.Fatalf("delete archive mail: %v", err)
	}
	trashedMsgID := seedMailMessageInWorkspace(
		t, f, wsID, acct.ID, "Trash", "trash", 26,
		"roadmap-1@example.test", "Q4 Roadmap", "Dana", "dana@example.test", start.Add(-2*time.Hour),
	)
	gotTrashedMail := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":         "email",
		"target_id":    liveMsgID,
		"fallback_key": "roadmap-1@example.test",
	})
	if gotTrashedMail.Status != tasks.ItemLinkStatusTrashed || gotTrashedMail.TargetID != trashedMsgID {
		t.Fatalf("trashed email = %+v, want TargetID=%s", gotTrashedMail, trashedMsgID)
	}

	// --- Calendar UID healing ---
	cal2 := createCalendarHTTP(t, f)
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.DeleteCalendarEvent(ctx, sqlcgen.DeleteCalendarEventParams{WorkspaceID: wsID, ID: singleEvt.ID})
	}); err != nil {
		t.Fatalf("delete original event: %v", err)
	}
	movedEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal2.ID,
		"icalendar":   scopedCalendarFixture("UID:kickoff-item@example.test", "DTSTART;VALUE=DATE:20261211", "SUMMARY:Kickoff Sync Moved"),
	}, "")
	gotHealedEvt := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":         "event",
		"target_id":    singleEvt.ID,
		"fallback_key": "kickoff-item@example.test",
	})
	if gotHealedEvt.Status != tasks.ItemLinkStatusLive || gotHealedEvt.TargetID != movedEvt.ID ||
		gotHealedEvt.Title != "Kickoff Sync Moved" || gotHealedEvt.Date != "2026-12-11" {
		t.Fatalf("healed event = %+v, want TargetID=%s", gotHealedEvt, movedEvt.ID)
	}

	// --- Drive file & Note Trash ---
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{"item_ids": []string{regularFile.ID, note.ID}}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	gotTrashedFile := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "file", "target_id": regularFile.ID})
	if gotTrashedFile.Status != tasks.ItemLinkStatusTrashed || gotTrashedFile.IsFolder {
		t.Fatalf("trashed file = %+v", gotTrashedFile)
	}
	gotTrashedNote := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": "note", "target_id": note.ID})
	if gotTrashedNote.Status != tasks.ItemLinkStatusTrashed || !gotTrashedNote.InNoteFolder {
		t.Fatalf("trashed note = %+v", gotTrashedNote)
	}

	// --- Deleted items across all 6 kinds ---
	for _, tc := range []struct {
		kind string
		id   string
	}{
		{"contact", "cnt_00000000-0000-0000-0000-000000000000"},
		{"email", "msg_00000000-0000-0000-0000-000000000000"},
		{"task", "T-9999"},
		{"event", "evt_00000000-0000-0000-0000-000000000000"},
		{"file", "itm_00000000-0000-0000-0000-000000000000"},
		{"note", "itm_00000000-0000-0000-0000-000000000001"},
	} {
		got := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{"kind": tc.kind, "target_id": tc.id})
		if got.Status != tasks.ItemLinkStatusDeleted || got.Kind != tc.kind || got.TargetID != tc.id || got.Title != "" {
			t.Fatalf("deleted %s = %+v", tc.kind, got)
		}
	}

	// --- Validation error for unknown kind ---
	resp, body = doJSONReq(t, f.ti, http.MethodPost, resolveItemLinkPath, map[string]string{
		"kind":      "bogus",
		"target_id": "abc",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("invalid kind status = %d, want 422: %s", resp.StatusCode, body)
	}
}

func TestNotesResolveItemLinkCalendarTrash(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	f := newSingleUserFixture(t, testutil.WithStartTime(start))

	cal := createCalendarHTTP(t, f)
	soloEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:solo-trashed@example.test", "DTSTART;VALUE=DATE:20261215", "SUMMARY:Solo Trashed Event"),
	}, "")
	bundleEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": cal.ID,
		"icalendar":   scopedCalendarFixture("UID:bundle-trashed@example.test", "DTSTART;VALUE=DATE:20261216", "SUMMARY:Bundle Trashed Event"),
	}, "")

	// Individually trash soloEvt -> resolve-item-link reports status=trashed.
	delEvtHeaders := sameOriginHeaders(f.ti)
	delEvtHeaders["If-Match"] = soloEvt.ETag
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, calendarEventsPath+"/"+soloEvt.ID, nil, f.aliceCookie, delEvtHeaders)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	gotSolo := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":      "event",
		"target_id": soloEvt.ID,
	})
	if gotSolo.Status != tasks.ItemLinkStatusTrashed || gotSolo.TargetID != soloEvt.ID || gotSolo.Title != "Solo Trashed Event" {
		t.Fatalf("standalone trashed event = %+v, want status=trashed", gotSolo)
	}

	// Move the local Calendar to Trash -> bundled event also resolves as status=trashed (by ID and by UID).
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, calendarsPath+"/"+cal.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	gotBundleByID := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":      "event",
		"target_id": bundleEvt.ID,
	})
	if gotBundleByID.Status != tasks.ItemLinkStatusTrashed || gotBundleByID.TargetID != bundleEvt.ID || gotBundleByID.Title != "Bundle Trashed Event" {
		t.Fatalf("bundled trashed event by ID = %+v, want status=trashed", gotBundleByID)
	}
	gotBundleByUID := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":         "event",
		"target_id":    "evt_old_stale_id",
		"fallback_key": "bundle-trashed@example.test",
	})
	if gotBundleByUID.Status != tasks.ItemLinkStatusTrashed || gotBundleByUID.TargetID != bundleEvt.ID || gotBundleByUID.Title != "Bundle Trashed Event" {
		t.Fatalf("bundled trashed event by UID = %+v, want status=trashed", gotBundleByUID)
	}

	// Past the 30-day retention window -> expired trashed events resolve as status=deleted immediately.
	f.ti.Clock.Advance(31 * 24 * time.Hour)
	freshCookie, _ := f.loginAlice(t)
	gotExpired := resolveItemLinkHTTP(t, f, freshCookie, map[string]string{
		"kind":      "event",
		"target_id": bundleEvt.ID,
	})
	if gotExpired.Status != tasks.ItemLinkStatusDeleted || gotExpired.Title != "" {
		t.Fatalf("expired bundled trashed event = %+v, want status=deleted", gotExpired)
	}
}

func TestNotesResolveItemLinkExpiredTaskTrash(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Expiring linked task"})
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, tasksAPIPath+"/"+task.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Freshly trashed task resolves as status=trashed.
	gotFresh := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":      "task",
		"target_id": task.ID,
	})
	if gotFresh.Status != tasks.ItemLinkStatusTrashed || gotFresh.Ref != task.Ref {
		t.Fatalf("fresh trashed task = %+v, want status=trashed", gotFresh)
	}

	// At exact 30-day retention boundary (<= cutoff) -> resolves as status=deleted immediately.
	f.ti.Clock.Advance(tasks.TrashRetentionWindow)
	freshCookie, _ := f.loginAlice(t)
	for _, target := range []string{task.ID, task.Ref} {
		gotExpired := resolveItemLinkHTTP(t, f, freshCookie, map[string]string{
			"kind":      "task",
			"target_id": target,
		})
		if gotExpired.Status != tasks.ItemLinkStatusDeleted || gotExpired.Title != "" {
			t.Fatalf("expired trashed task (%s) = %+v, want status=deleted", target, gotExpired)
		}
	}
}

func TestNotesResolveItemLinkDisabledPillar(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)
	createOrdinaryDriveFolders(t, f)

	book := createAddressBookFor(t, f, f.aliceCookie, "People")
	contactID := createContactWithEmail(t, f, f.aliceCookie, book.ID, "Alex", "River", "alex@example.test", http.StatusCreated, "")
	task := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Check disabled pillar"})
	file := successfulUpload(t, f, "", "doc.txt", []byte("hi"), nil)
	cal := createCalendarHTTP(t, f)
	evt := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "start": "2027-03-14", "summary": "Sync"}, "")

	auth := testHeaderAuthenticator(map[string]*authctx.Principal{
		"alice": {UserID: f.alice.ID, WorkspaceID: f.alice.WorkspaceID, AuthKind: authctx.AuthKindSession},
	})

	cases := []struct {
		name     string
		deps     httpapi.Dependencies
		disabled map[string]string
		enabled  map[string]string
	}{
		{
			name: "mail disabled",
			deps: httpapi.Dependencies{
				Store:    func() *db.Store { return f.ti.DB },
				Contacts: f.ti.Instance.Contacts,
				Calendar: f.ti.Instance.Calendar,
				Drive:    f.ti.Instance.Drive,
				Tasks:    f.ti.Instance.Tasks,
			},
			disabled: map[string]string{"kind": "email", "target_id": "msg_1"},
			enabled:  map[string]string{"kind": "contact", "target_id": contactID},
		},
		{
			name: "calendar disabled",
			deps: httpapi.Dependencies{
				Store:    func() *db.Store { return f.ti.DB },
				Contacts: f.ti.Instance.Contacts,
				Drive:    f.ti.Instance.Drive,
				Tasks:    f.ti.Instance.Tasks,
			},
			disabled: map[string]string{"kind": "event", "target_id": evt.ID},
			enabled:  map[string]string{"kind": "task", "target_id": task.Ref},
		},
		{
			name: "contacts disabled",
			deps: httpapi.Dependencies{
				Store:    func() *db.Store { return f.ti.DB },
				Calendar: f.ti.Instance.Calendar,
				Drive:    f.ti.Instance.Drive,
				Tasks:    f.ti.Instance.Tasks,
			},
			disabled: map[string]string{"kind": "contact", "target_id": contactID},
			enabled:  map[string]string{"kind": "file", "target_id": file.ID},
		},
		{
			name: "drive disabled",
			deps: httpapi.Dependencies{
				Store:    func() *db.Store { return f.ti.DB },
				Contacts: f.ti.Instance.Contacts,
				Calendar: f.ti.Instance.Calendar,
				Tasks:    f.ti.Instance.Tasks,
			},
			disabled: map[string]string{"kind": "file", "target_id": file.ID},
			enabled:  map[string]string{"kind": "task", "target_id": task.Ref},
		},
		{
			name: "tasks disabled",
			deps: httpapi.Dependencies{
				Store:    func() *db.Store { return f.ti.DB },
				Contacts: f.ti.Instance.Contacts,
				Calendar: f.ti.Instance.Calendar,
				Drive:    f.ti.Instance.Drive,
			},
			disabled: map[string]string{"kind": "task", "target_id": task.Ref},
			enabled:  map[string]string{"kind": "contact", "target_id": contactID},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tc.deps.Authenticator = func() authctx.Authenticator { return auth }
			router, err := httpapi.NewRouter(tc.deps)
			if err != nil {
				t.Fatalf("NewRouter: %v", err)
			}

			postLink := func(payload map[string]string) *httptest.ResponseRecorder {
				raw, _ := json.Marshal(payload)
				req := httptest.NewRequest(http.MethodPost, resolveItemLinkPath, bytes.NewReader(raw))
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Sec-Fetch-Site", "same-origin")
				req.Header.Set("X-Test-Token", "alice")
				rec := httptest.NewRecorder()
				router.Handler.ServeHTTP(rec, req)
				return rec
			}

			disabledRec := postLink(tc.disabled)
			if disabledRec.Code != http.StatusServiceUnavailable {
				t.Fatalf("disabled pillar status = %d, want 503: %s", disabledRec.Code, disabledRec.Body.String())
			}
			var prob struct {
				Code string `json:"code"`
			}
			if err := json.Unmarshal(disabledRec.Body.Bytes(), &prob); err != nil || prob.Code != "pillar_disabled" {
				t.Fatalf("disabled pillar problem = %s, want code=pillar_disabled", disabledRec.Body.String())
			}

			enabledRec := postLink(tc.enabled)
			if enabledRec.Code != http.StatusOK {
				t.Fatalf("enabled pillar status = %d, want 200: %s", enabledRec.Code, enabledRec.Body.String())
			}
			got := decodeIsolation[tasks.ItemLinkResolution](t, enabledRec.Body.Bytes())
			if got.Status != tasks.ItemLinkStatusLive {
				t.Fatalf("enabled pillar resolution = %+v, want live", got)
			}
		})
	}
}
