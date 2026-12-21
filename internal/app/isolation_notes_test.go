package app_test

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

// Cross-Workspace isolation cases for Notes, including the Notes preferences
// that name a Drive folder.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, notesBasePath + "/resolve-item-link"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Item Link.md", "content": "# Secret"}, nil)
				return isolationTarget{
					id: note.ID,
					payload: map[string]string{
						"kind":      "note",
						"target_id": note.ID,
					},
				}
			},
			allowed: http.StatusOK,
			assertDenied: func(t *testing.T, resp *http.Response, body []byte) {
				t.Helper()
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				got := decodeIsolation[tasks.ItemLinkResolution](t, body)
				assertDeletedItemLinkNoMetadataLeak(t, "cross-Workspace resolve-item-link", got, "note", got.TargetID, "outpost-item://note/"+got.TargetID)
			},
		},
		{http.MethodPost, notesBasePath + "/batch"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Batch.md", "content": "# Secret batch"}, nil)
				return isolationTarget{id: note.ID, payload: map[string][]string{"item_ids": {note.ID}}}
			},
			allowed: http.StatusOK,
			// Another Workspace's note reads as missing, never as content.
			assertDenied: func(t *testing.T, resp *http.Response, body []byte) {
				t.Helper()
				assertAccountStatus(t, resp, body, http.StatusOK, "")
				got := decodeIsolation[drive.NoteBatch](t, body)
				if len(got.Items) != 0 || len(got.MissingIDs) != 1 || len(got.TruncatedIDs) != 0 || strings.Contains(string(body), "Secret batch") {
					t.Fatalf("cross-Workspace notes batch leaked or misreported the note: %s", body)
				}
			},
		},
		{http.MethodGet, notesSearchPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
				return isolationTarget{id: folder.ID, query: url.Values{"q": {"example"}}}
			},
			queryID: "folder_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				notes := defaultNoteFolder(t, f.ti, f.aliceCookie)
				return isolationTarget{id: notes.ID}
			},
			queryID: "parent_id",
			allowed: http.StatusOK,
		},
		{http.MethodPut, notesBasePath + "/{id}/pin"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Pin.md"}, nil)
				return isolationTarget{id: note.ID, payload: map[string]bool{"pinned": true}}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodGet, notesBasePath + "/{id}/metadata"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Metadata.md", "content": "# Private heading"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/related"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Links.md", "content": "[[Private target]]"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/wikilink"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Resolve.md"}, nil)
				return isolationTarget{id: note.ID, query: url.Values{"target": {"#Private"}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}/wikilink-suggestions"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Suggest.md"}, nil)
				return isolationTarget{id: note.ID, query: url.Values{"q": {"Isolation"}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, notesBasePath + "/{id}/wikilink"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Create From Link.md"}, nil)
				return isolationTarget{id: note.ID, payload: map[string]string{"target": "Isolation Created"}}
			},
			allowed: http.StatusCreated,
		},
		{http.MethodGet, notesBasePath + "/{id}/attachment"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Attachment.md"}, nil)
				file := successfulUpload(t, f, "", "attachment.txt", []byte("private"), nil)
				return isolationTarget{id: note.ID, query: url.Values{"item_id": {file.ID}}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, "/api/v1/me/preferences"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := driveCreateFolder(t, f, "", "Attachment destination", nil)
				return isolationTarget{id: folder.ID, payload: map[string]any{
					"notes_attachment_destination": map[string]string{"location": "custom", "folder_id": folder.ID},
				}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Read.md", "content": "# Secret\n"}, nil)
				return isolationTarget{id: note.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, notesBasePath + "/{id}/template"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				folder := defaultNoteFolder(t, f.ti, f.aliceCookie)
				templates := driveCreateFolder(t, f, folder.ID, "Isolation Templates", nil)
				template := createNoteHTTP(t, f, map[string]any{"parent_id": templates.ID, "name": "Template.md", "content": "# {{title}}"}, nil)
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Target.md"}, nil)
				patchNoteTemplatePreferences(t, f, map[string]string{"notes_templates_folder_id": templates.ID})
				return isolationTarget{id: note.ID, payload: map[string]string{"template_id": template.ID}}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPut, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Write.md", "content": "original\n"}, nil)
				return isolationTarget{
					id:      note.ID,
					payload: map[string]string{"content": "updated\n"},
					headers: map[string]string{"If-Match": note.ETag},
					assertUnchanged: func(t *testing.T) {
						got := getNoteHTTP(t, f.ti, f.aliceCookie, note.ID)
						if got.Content != "original\n" {
							t.Fatalf("denied note save mutated bytes: %q", got.Content)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, notesBasePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				note := createNoteHTTP(t, f, map[string]any{"name": "Isolation Rename.md", "content": "untouched\n"}, nil)
				return isolationTarget{
					id:      note.ID,
					payload: map[string]string{"name": "Isolation Renamed.md"},
					headers: map[string]string{"If-Match": note.ETag},
					assertUnchanged: func(t *testing.T) {
						got := getNoteHTTP(t, f.ti, f.aliceCookie, note.ID)
						if got.Name != "Isolation Rename.md" || got.Content != "untouched\n" {
							t.Fatalf("denied note rename mutated note: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

func TestNotesScratchpadWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	const scratchpadPath = notesBasePath + "/scratchpad"

	// Unauthenticated GET and PUT are rejected.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{"content": "anon"}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Alice reads her Scratchpad and saves private content.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceInit := decodeIsolation[drive.ScratchpadDocument](t, body)
	if aliceInit.ETag == "" || aliceInit.Content != "" {
		t.Fatalf("unexpected initial Alice Scratchpad: %+v", aliceInit)
	}

	saveHeaders := sameOriginHeaders(f.ti)
	saveHeaders["If-Match"] = aliceInit.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{
		"content": "Alice private scratchpad\n",
	}, f.aliceCookie, saveHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceSaved := decodeIsolation[drive.ScratchpadDocument](t, body)

	// Bob and Admin only see their own empty Scratchpad and cannot overwrite Alice's.
	for name, cookie := range map[string]*http.Cookie{
		"other user": f.bobCookie,
		"admin":      f.adminCookie,
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		pad := decodeIsolation[drive.ScratchpadDocument](t, body)
		if pad.Content != "" || pad.ETag == aliceSaved.ETag {
			t.Fatalf("%s leaked Alice's Scratchpad: %+v", name, pad)
		}

		// Attempting to write using Alice's ETag fails with 412 against their own Scratchpad.
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = aliceSaved.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{
			"content": name + " attempt",
		}, cookie, h)
		assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

		// Writing against their own ETag isolates cleanly to their own Workspace.
		h["If-Match"] = pad.ETag
		resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{
			"content": name + " own scratchpad\n",
		}, cookie, h)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}

	// Alice's Scratchpad remains untouched.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceCheck := decodeIsolation[drive.ScratchpadDocument](t, body)
	if aliceCheck.Content != "Alice private scratchpad\n" || aliceCheck.ETag != aliceSaved.ETag {
		t.Fatalf("Alice Scratchpad was mutated: %+v", aliceCheck)
	}

	// Read-only OAuth scope (workspace:read) can GET Scratchpad but cannot PUT Scratchpad.
	status, tokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.aliceCookie, "workspace:read"))
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("OAuth exchange returned %d", status)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, scratchpadPath, nil, nil, bearer(tokens.Access))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if oauthGet := decodeIsolation[drive.ScratchpadDocument](t, body); oauthGet.Content != "Alice private scratchpad\n" {
		t.Fatalf("workspace:read GET Scratchpad = %+v", oauthGet)
	}
	putHeaders := bearer(tokens.Access)
	putHeaders["If-Match"] = aliceSaved.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, scratchpadPath, map[string]string{
		"content": "oauth read-only write",
	}, nil, putHeaders)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	// Deleting a User removes their private on-disk Scratchpad file while
	// leaving other Users' Scratchpad files untouched.
	aliceFile := filepath.Join(f.ti.DataDir, "scratchpads", f.alice.WorkspaceID+".md")
	bobFile := filepath.Join(f.ti.DataDir, "scratchpads", f.bob.WorkspaceID+".md")
	if _, err := os.Stat(aliceFile); err != nil {
		t.Fatalf("expected Alice Scratchpad file at %s before delete: %v", aliceFile, err)
	}
	if _, err := os.Stat(bobFile); err != nil {
		t.Fatalf("expected Bob Scratchpad file at %s before delete: %v", bobFile, err)
	}

	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.alice.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	if _, err := os.Stat(aliceFile); !os.IsNotExist(err) {
		t.Fatalf("Alice Scratchpad file still exists after user deletion: err=%v", err)
	}
	if _, err := os.Stat(bobFile); err != nil {
		t.Fatalf("deleting Alice removed Bob's Scratchpad file: %v", err)
	}
}

func assertDeletedItemLinkNoMetadataLeak(
	t *testing.T,
	label string,
	got tasks.ItemLinkResolution,
	wantKind, wantTargetID, wantCanonicalURI string,
) {
	t.Helper()
	want := tasks.ItemLinkResolution{
		Status:       tasks.ItemLinkStatusDeleted,
		Kind:         wantKind,
		TargetID:     wantTargetID,
		CanonicalURI: wantCanonicalURI,
	}
	if got != want {
		t.Fatalf("%s leaked metadata:\n got: %+v\nwant: %+v", label, got, want)
	}
}

func TestNotesResolveItemLinkCrossWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)

	// Seed one Alice resource in every Pillar, plus a local Mail draft (drf_...).
	aliceAcctID, _, aliceMsgID := seedAliceMailMessageForIsolation(t, f)
	aliceWS, _ := lookupWorkspaceForMailAccount(t, f, aliceAcctID)
	aliceDraftID := id.MustNew(id.PrefixMailDraft)
	draftTS := db.FormatTime(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))
	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.CreateMailDraft(ctx, sqlcgen.CreateMailDraftParams{
			ID:             aliceDraftID,
			WorkspaceID:    aliceWS,
			MailAccountID:  aliceAcctID,
			ToJson:         "[]",
			CcJson:         "[]",
			BccJson:        "[]",
			Subject:        "Alice Private Draft",
			BodyHtml:       "<p>Secret</p>",
			BodyText:       "Secret",
			Snippet:        "Secret",
			InReplyTo:      "",
			ReferencesJson: "[]",
			CreatedAt:      draftTS,
			UpdatedAt:      draftTS,
		})
		return err
	}); err != nil {
		t.Fatalf("CreateMailDraft: %v", err)
	}
	aliceCal := createCalendarHTTP(t, f)
	aliceEvt := createCalendarEventHTTP(t, f, map[string]string{
		"calendar_id": aliceCal.ID,
		"icalendar":   scopedCalendarFixture("UID:notes-item-iso-uid@example.test", "DTSTART;VALUE=DATE:20270501", "SUMMARY:Alice Private Standup"),
	}, "")
	aliceNote := createNoteHTTP(t, f, map[string]any{"name": "Alice Secret Plan.md", "content": "# Top Secret"}, nil)
	aliceFile := successfulUpload(t, f, "", "alice-budget.txt", []byte("secret"), nil)
	aliceBook := createAddressBookFor(t, f, f.aliceCookie, "Alice People")
	aliceContactID := createContactWithEmail(t, f, f.aliceCookie, aliceBook.ID, "Alice", "Mentor", "mentor@example.test", http.StatusCreated, "")
	aliceTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{"title": "Alice Secret Task"})

	// 1. Bob & Admin probing Alice's IDs across all 6 kinds (including local drf_ draft) always receive status=deleted with zero leaked metadata.
	for _, ft := range []struct {
		kind string
		id   string
	}{
		{"contact", aliceContactID},
		{"email", aliceMsgID},
		{"email", aliceDraftID},
		{"task", aliceTask.ID},
		{"event", aliceEvt.ID},
		{"file", aliceFile.ID},
		{"note", aliceNote.ID},
	} {
		for name, cookie := range map[string]*http.Cookie{
			"bob":   f.bobCookie,
			"admin": f.adminCookie,
		} {
			got := resolveItemLinkHTTP(t, f, cookie, map[string]string{
				"kind":      ft.kind,
				"target_id": ft.id,
			})
			assertDeletedItemLinkNoMetadataLeak(
				t,
				name+" probing Alice "+ft.kind,
				got,
				ft.kind,
				ft.id,
				"outpost-item://"+ft.kind+"/"+ft.id,
			)
		}
	}

	// 2. Cross-Workspace Message-ID and Calendar-UID collision:
	//    When Bob has an email with the exact same Message-ID ("iso-alice@example.test")
	//    and an event with the exact same UID ("notes-item-iso-uid@example.test"),
	//    deleting Alice's copies MUST resolve to status=deleted for Alice — never Bob's rows!
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Mail",
		"email":         "bob@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": "bob-isolation-password",
	})
	bobWS, _ := lookupWorkspaceForMailAccount(t, f, bobAcct.ID)
	_ = seedMailMessageInWorkspace(t, f, bobWS, bobAcct.ID, "INBOX", "inbox", 1, "iso-alice@example.test", "Bob Same MsgID", "Bob", "bob@example.test", time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC))

	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendars", map[string]string{"name": "Bob Cal"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobCal := decodeIsolation[struct {
		ID string `json:"id"`
	}](t, body)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/calendar/events", map[string]string{
		"calendar_id": bobCal.ID,
		"icalendar":   scopedCalendarFixture("UID:notes-item-iso-uid@example.test", "DTSTART;VALUE=DATE:20270501", "SUMMARY:Bob Collision Event"),
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE workspace_id = ? AND id = ?`, aliceWS, aliceMsgID); err != nil {
		t.Fatalf("delete alice mail: %v", err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM calendar_events WHERE workspace_id = ? AND id = ?`, aliceWS, aliceEvt.ID); err != nil {
		t.Fatalf("delete alice event: %v", err)
	}

	healedMail := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":         "email",
		"target_id":    aliceMsgID,
		"fallback_key": "iso-alice@example.test",
	})
	if healedMail.Status != tasks.ItemLinkStatusDeleted || healedMail.Title != "" {
		t.Fatalf("Alice email fallback leaked Bob's copy: %+v", healedMail)
	}

	healedEvt := resolveItemLinkHTTP(t, f, f.aliceCookie, map[string]string{
		"kind":         "event",
		"target_id":    aliceEvt.ID,
		"fallback_key": "notes-item-iso-uid@example.test",
	})
	if healedEvt.Status != tasks.ItemLinkStatusDeleted || healedEvt.Title != "" {
		t.Fatalf("Alice event fallback leaked Bob's copy: %+v", healedEvt)
	}
}

func TestNotesRecentViewWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Unauthenticated requests to view=recent are rejected.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?view=recent", nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Alice seeds a pinned note (older) and an unpinned note (newer); Bob seeds his own note.
	aliceFolder := defaultNoteFolder(t, f.ti, f.aliceCookie)
	alicePinned := createNoteHTTP(t, f, map[string]any{"name": "Alice Pinned Secret.md", "content": "# Alice Pinned\n"}, nil)
	aliceUnpinned := createNoteHTTP(t, f, map[string]any{"name": "Alice Recent Secret.md", "content": "# Alice Recent\n"}, nil)
	resp, body = doJSONReq(t, f.ti, http.MethodPut, notesBasePath+"/"+alicePinned.ID+"/pin",
		map[string]bool{"pinned": true}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	aliceStorage := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	base := time.Date(2026, 8, 1, 10, 0, 0, 0, time.UTC)
	for relPath, mtime := range map[string]time.Time{
		alicePinned.Path:   base.Add(1 * time.Hour),
		aliceUnpinned.Path: base.Add(2 * time.Hour),
	} {
		if err := os.Chtimes(filepath.Join(aliceStorage, filepath.FromSlash(relPath)), mtime, mtime); err != nil {
			t.Fatalf("chtimes %s: %v", relPath, err)
		}
	}
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting: %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, notesBasePath,
		map[string]any{"name": "Bob Own Note.md", "content": "# Bob\n"}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	bobNote := decodeIsolation[drive.NoteDocument](t, body)

	// Alice paginates view=recent and gets a scoped cursor for her Workspace only.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?view=recent&limit=1", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	alicePage := decodeIsolation[drive.NoteList](t, body)
	if len(alicePage.Items) != 1 || alicePage.Items[0].ID != aliceUnpinned.ID || !alicePage.HasMore || alicePage.NextCursor == nil {
		t.Fatalf("unexpected Alice recent page 1: %+v", alicePage)
	}
	if strings.Contains(string(body), bobNote.ID) || strings.Contains(string(body), "Bob Own Note") {
		t.Fatalf("Alice recent view leaked Bob's note: %s", body)
	}

	// Bob and Admin never see Alice's notes in view=recent (cookie or OAuth Bearer),
	// cannot replay Alice's view=recent pagination cursor, and cannot probe Alice's
	// folder ID via view=recent&parent_id=.
	status, bobTokens := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, f.bobCookie, "workspace:read"))
	if status != http.StatusOK || bobTokens.Access == "" {
		t.Fatalf("OAuth exchange for Bob returned %d", status)
	}

	checkIsolated := func(label string, cookie *http.Cookie, headers map[string]string, wantCount int, wantID string) {
		t.Helper()
		resp, body := doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?view=recent&preview=true", nil, cookie, headers)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		got := decodeIsolation[drive.NoteList](t, body)
		if len(got.Items) != wantCount || (wantID != "" && got.Items[0].ID != wantID) {
			t.Fatalf("%s view=recent returned unexpected items: %+v", label, got.Items)
		}
		if strings.Contains(string(body), alicePinned.ID) || strings.Contains(string(body), aliceUnpinned.ID) || strings.Contains(string(body), "Alice") {
			t.Fatalf("%s view=recent leaked Alice's notes: %s", label, body)
		}

		// Replaying Alice's view=recent cursor must fail with 422 invalid_cursor.
		resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?view=recent&limit=1&cursor="+url.QueryEscape(*alicePage.NextCursor), nil, cookie, headers)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_cursor")

		// Passing Alice's folder ID on view=recent returns the same 422 invalid_note_view
		// as a nonexistent ID, revealing nothing about another Workspace's folder IDs.
		resp, body = doJSONReq(t, f.ti, http.MethodGet, notesBasePath+"?view=recent&parent_id="+url.QueryEscape(aliceFolder.ID), nil, cookie, headers)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_note_view")
	}

	checkIsolated("Bob cookie", f.bobCookie, nil, 1, bobNote.ID)
	checkIsolated("Bob OAuth workspace:read", nil, bearer(bobTokens.Access), 1, bobNote.ID)
	checkIsolated("Admin cookie", f.adminCookie, nil, 0, "")
}
