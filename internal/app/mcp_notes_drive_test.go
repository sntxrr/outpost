package app_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/mcp"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func assertCompactJSONTextFallbackMatches(t *testing.T, res mcpCallToolResult) {
	t.Helper()
	if res.IsError {
		t.Fatalf("unexpected tool error: %s", res.Text())
	}
	if len(res.StructuredContent) == 0 {
		t.Fatalf("expected non-empty structuredContent")
	}
	text := res.Text()
	if text == "" {
		t.Fatalf("expected non-empty JSON text fallback")
	}
	var a, b any
	if err := json.Unmarshal(res.StructuredContent, &a); err != nil {
		t.Fatalf("unmarshal structuredContent: %v", err)
	}
	if err := json.Unmarshal([]byte(text), &b); err != nil {
		t.Fatalf("unmarshal text fallback: %v (text=%q)", err, text)
	}
	normA, _ := json.Marshal(a)
	normB, _ := json.Marshal(b)
	if !bytes.Equal(normA, normB) {
		t.Fatalf("text fallback != structuredContent:\nfallback=%s\nstructured=%s", normB, normA)
	}
}

func listDriveTrashForMCPTest(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, query string) drive.TrashListing {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, driveTrashPath+query, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[drive.TrashListing](t, raw)
}

func waitForS3JobTerminal(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, jobID string) drive.S3JobActivity {
	t.Helper()
	var found drive.S3JobActivity
	eventuallyDrive(t, "S3 job "+jobID+" reached terminal state", func() bool {
		res, raw := doJSONReq(t, ti, http.MethodGet, "/api/v1/drive/jobs", nil, cookie, nil)
		if res.StatusCode != http.StatusOK {
			return false
		}
		var payload struct {
			Jobs []drive.S3JobActivity `json:"jobs"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return false
		}
		for _, item := range payload.Jobs {
			if item.ID == jobID && (item.Status == "succeeded" || item.Status == "failed" || item.Status == "cancelled") {
				found = item
				return true
			}
		}
		return false
	})
	return found
}

func setDriveFTSBodyForMCPTest(t *testing.T, ti *testutil.TestInstance, workspaceID, itemID string, body sql.NullString) {
	t.Helper()
	err := ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var rowID int64
		if err := q.DB().QueryRowContext(ctx, `
			SELECT fts_rowid FROM drive_fts_entries WHERE workspace_id = ? AND item_id = ?`,
			workspaceID, itemID,
		).Scan(&rowID); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `UPDATE drive_fts SET body_text = ? WHERE rowid = ?`, body, rowID)
		return err
	})
	if err != nil {
		t.Fatalf("setDriveFTSBodyForMCPTest(%s): %v", itemID, err)
	}
}

func TestMCPNotesCRUDChunkingLinksScratchpadAndPermissions(t *testing.T) {
	t.Parallel()

	notesAll := settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}
	m := setupMCPTestFixture(t, fullMCPPermissions(), notesAll)

	// 1. Create a subfolder inside Notes/ via Drive REST API so list_note_folders shows root + subfolder.
	var foldersOut mcp.ListNoteFoldersOutput
	res := m.client.CallToolInto(t, "list_note_folders", map[string]any{}, &foldersOut)
	assertCompactJSONTextFallbackMatches(t, res)
	if len(foldersOut.Folders) != 1 || !foldersOut.Folders[0].IsRoot || foldersOut.Folders[0].Path != "Notes" {
		t.Fatalf("initial list_note_folders = %+v, want [Notes root]", foldersOut.Folders)
	}
	notesRootID := foldersOut.Folders[0].ID

	subFolder := driveCreateFolder(t, m.isolationFixture, notesRootID, "Projects", nil)

	// 2. create_note in root Notes/ and in Notes/Projects/ (with wikilink + tags + auto_number).
	var targetNote mcp.NoteWriteOutput
	res = m.client.CallToolInto(t, "create_note", map[string]any{
		"parent_id": subFolder.ID,
		"name":      "Target Plan",
		"content":   "# Target Plan\n\n#roadmap #team/core\n\nDetails here.\n",
	}, &targetNote)
	assertCompactJSONTextFallbackMatches(t, res)
	if targetNote.Name != "Target Plan.md" || targetNote.Path != "Notes/Projects/Target Plan.md" || targetNote.ETag == "" {
		t.Fatalf("unexpected targetNote: %+v", targetNote)
	}

	var sourceNote mcp.NoteWriteOutput
	m.client.CallToolInto(t, "create_note", map[string]any{
		"name":    "Overview.md",
		"content": "# Overview\n\n[[Target Plan]]\n",
	}, &sourceNote)

	// Auto-numbering collision handling.
	var autoNote mcp.NoteWriteOutput
	m.client.CallToolInto(t, "create_note", map[string]any{
		"name":        "Overview",
		"content":     "Second copy",
		"auto_number": true,
	}, &autoNote)
	if autoNote.Name == sourceNote.Name || autoNote.ID == sourceNote.ID {
		t.Fatalf("expected auto_number to pick distinct name, got %+v", autoNote)
	}

	// Verify list_note_folders now shows both Notes/ and Notes/Projects with accurate note counts.
	m.client.CallToolInto(t, "list_note_folders", map[string]any{}, &foldersOut)
	if len(foldersOut.Folders) != 2 {
		t.Fatalf("list_note_folders count = %d, want 2: %+v", len(foldersOut.Folders), foldersOut.Folders)
	}
	byID := map[string]mcp.MCPNoteFolder{}
	for _, f := range foldersOut.Folders {
		byID[f.ID] = f
	}
	if byID[notesRootID].NoteCount != 2 || byID[subFolder.ID].NoteCount != 1 {
		t.Fatalf("unexpected folder counts: %+v", foldersOut.Folders)
	}

	// 3. list_notes with pagination, tag filter, direct, and preview.
	var listPage1 mcp.ListNotesOutput
	m.client.CallToolInto(t, "list_notes", map[string]any{
		"limit":   2,
		"sort":    "name",
		"preview": true,
	}, &listPage1)
	if len(listPage1.Notes) != 2 || !listPage1.HasMore || listPage1.NextCursor == "" {
		t.Fatalf("list_notes page1 = %+v", listPage1)
	}
	var listPage2 mcp.ListNotesOutput
	m.client.CallToolInto(t, "list_notes", map[string]any{
		"limit":  2,
		"sort":   "name",
		"cursor": listPage1.NextCursor,
	}, &listPage2)
	if len(listPage2.Notes) != 1 || listPage2.HasMore {
		t.Fatalf("list_notes page2 = %+v", listPage2)
	}

	var taggedNotes mcp.ListNotesOutput
	m.client.CallToolInto(t, "list_notes", map[string]any{
		"tags": []string{"#team"},
	}, &taggedNotes)
	if len(taggedNotes.Notes) != 1 || taggedNotes.Notes[0].ID != targetNote.ID {
		t.Fatalf("list_notes(tags=#team) = %+v, want only %s", taggedNotes.Notes, targetNote.ID)
	}

	// 4. get_note: verify backlinks, outlinks, tags, and Drive-target stripping when Drive:Read is off.
	var targetDoc mcp.GetNoteOutput
	res = m.client.CallToolInto(t, "get_note", map[string]any{"id": targetNote.ID}, &targetDoc)
	assertCompactJSONTextFallbackMatches(t, res)
	if !slices.Contains(targetDoc.Tags, "roadmap") || !slices.Contains(targetDoc.Tags, "team/core") {
		t.Fatalf("targetDoc.Tags = %v, want roadmap and team/core", targetDoc.Tags)
	}
	if len(targetDoc.Backlinks) != 1 || targetDoc.Backlinks[0].NoteID != sourceNote.ID {
		t.Fatalf("targetDoc.Backlinks = %+v, want backlink from %s", targetDoc.Backlinks, sourceNote.ID)
	}

	var sourceDoc mcp.GetNoteOutput
	m.client.CallToolInto(t, "get_note", map[string]any{"id": sourceNote.ID}, &sourceDoc)
	if len(sourceDoc.Outlinks) != 1 || sourceDoc.Outlinks[0].TargetID != targetNote.ID {
		t.Fatalf("sourceDoc.Outlinks = %+v, want outlink to %s", sourceDoc.Outlinks, targetNote.ID)
	}

	// 5. update_note: required etag enforcement + stale etag rejection + valid update.
	missingETag := m.client.CallTool(t, "update_note", map[string]any{
		"id":      targetNote.ID,
		"content": "No etag",
	})
	if !missingETag.IsError {
		t.Fatalf("update_note without etag must fail")
	}
	staleETag := m.client.CallTool(t, "update_note", map[string]any{
		"id":      targetNote.ID,
		"etag":    `"stale-etag"`,
		"content": "Stale write",
	})
	if !staleETag.IsError || !strings.Contains(staleETag.Text(), "version conflict") {
		t.Fatalf("update_note with stale etag = %+v, want version conflict", staleETag)
	}

	// Write a >256 KiB multi-byte UTF-8 note to verify chunked offset/max_bytes up to 256 KiB.
	bigContent := strings.Repeat("日本語ノート🚀-chunk-line\n", 10000) // ~280 KiB
	var updatedNote mcp.NoteWriteOutput
	m.client.CallToolInto(t, "update_note", map[string]any{
		"id":      targetNote.ID,
		"etag":    targetDoc.ETag,
		"content": bigContent,
	}, &updatedNote)
	if updatedNote.ETag == "" || updatedNote.ETag == targetDoc.ETag {
		t.Fatalf("expected new ETag after update_note, got %q", updatedNote.ETag)
	}

	// Request max_bytes > 256 KiB -> capped at 256 KiB, and loop via next_offset to reassemble exact bytes.
	var rebuilt strings.Builder
	offset := 0
	chunks := 0
	for {
		var page mcp.GetNoteOutput
		m.client.CallToolInto(t, "get_note", map[string]any{
			"id":            targetNote.ID,
			"offset":        offset,
			"max_bytes":     500000, // exceeds 256 KiB cap
			"include_links": false,
		}, &page)
		if page.ReturnedBytes > mcp.MaxChunkBytes {
			t.Fatalf("chunk %d returned %d bytes, exceeds 256 KiB cap", chunks, page.ReturnedBytes)
		}
		if page.TotalBytes != len(bigContent) {
			t.Fatalf("total_bytes = %d, want %d", page.TotalBytes, len(bigContent))
		}
		rebuilt.WriteString(page.Content)
		chunks++
		if page.NextOffset == nil {
			break
		}
		offset = *page.NextOffset
	}
	if chunks < 2 || rebuilt.String() != bigContent {
		t.Fatalf("chunked get_note failed: chunks=%d len=%d want=%d", chunks, rebuilt.Len(), len(bigContent))
	}

	// 6. append_to_note.
	var appended mcp.NoteWriteOutput
	m.client.CallToolInto(t, "append_to_note", map[string]any{
		"id":   sourceNote.ID,
		"text": "- Action item 1",
	}, &appended)
	m.client.CallToolInto(t, "get_note", map[string]any{"id": sourceNote.ID}, &sourceDoc)
	if !strings.Contains(sourceDoc.Content, "- Action item 1") {
		t.Fatalf("append_to_note content missing appended line: %q", sourceDoc.Content)
	}

	// 7. append_to_daily_note (creates on first call, appends on second call).
	var daily1 mcp.AppendToDailyNoteOutput
	m.client.CallToolInto(t, "append_to_daily_note", map[string]any{
		"date": "2026-12-13",
		"text": "- Morning standup",
	}, &daily1)
	if !daily1.Created || daily1.Date != "2026-12-13" || daily1.Path != "Notes/2026-12-13.md" {
		t.Fatalf("daily1 = %+v", daily1)
	}
	var daily2 mcp.AppendToDailyNoteOutput
	m.client.CallToolInto(t, "append_to_daily_note", map[string]any{
		"date": "2026-12-13",
		"text": "- Afternoon retro",
	}, &daily2)
	if daily2.Created || daily2.ID != daily1.ID {
		t.Fatalf("daily2 = %+v, want Created=false and same ID %s", daily2, daily1.ID)
	}
	var dailyDoc mcp.GetNoteOutput
	m.client.CallToolInto(t, "get_note", map[string]any{"id": daily1.ID}, &dailyDoc)
	if !strings.Contains(dailyDoc.Content, "- Morning standup") || !strings.Contains(dailyDoc.Content, "- Afternoon retro") {
		t.Fatalf("daily note missing entries: %q", dailyDoc.Content)
	}

	// 8. Scratchpad: get_scratchpad, update_scratchpad (required etag), append_to_scratchpad.
	var sp mcp.GetScratchpadOutput
	m.client.CallToolInto(t, "get_scratchpad", map[string]any{}, &sp)
	if sp.ETag == "" {
		t.Fatalf("expected non-empty initial Scratchpad ETag")
	}

	// Missing / stale etag rejected on update_scratchpad.
	if res := m.client.CallTool(t, "update_scratchpad", map[string]any{"content": "oops"}); !res.IsError {
		t.Fatalf("update_scratchpad without etag must fail")
	}
	if res := m.client.CallTool(t, "update_scratchpad", map[string]any{"etag": `"bad"`, "content": "oops"}); !res.IsError {
		t.Fatalf("update_scratchpad with stale etag must fail")
	}

	var spSaved mcp.ScratchpadWriteOutput
	m.client.CallToolInto(t, "update_scratchpad", map[string]any{
		"etag":    sp.ETag,
		"content": "Initial pad",
	}, &spSaved)
	if spSaved.ETag == "" || spSaved.ETag == sp.ETag {
		t.Fatalf("expected updated Scratchpad ETag, got %q", spSaved.ETag)
	}
	var spAppended mcp.ScratchpadWriteOutput
	m.client.CallToolInto(t, "append_to_scratchpad", map[string]any{
		"text": "Quick capture",
	}, &spAppended)
	m.client.CallToolInto(t, "get_scratchpad", map[string]any{}, &sp)
	if sp.Content != "Initial pad\nQuick capture" {
		t.Fatalf("scratchpad content = %q, want %q", sp.Content, "Initial pad\nQuick capture")
	}

	// 9. trash_note: rejects Scratchpad and Notes root; soft-deletes note to Trash only.
	if res := m.client.CallTool(t, "trash_note", map[string]any{"id": "scratchpad"}); !res.IsError {
		t.Fatalf("trash_note(scratchpad) must fail")
	}
	if res := m.client.CallTool(t, "trash_note", map[string]any{"id": notesRootID}); !res.IsError {
		t.Fatalf("trash_note(Notes root) must fail")
	}

	var trashed mcp.TrashItemOutput
	m.client.CallToolInto(t, "trash_note", map[string]any{"id": autoNote.ID}, &trashed)
	if trashed.Status != "trashed" || trashed.ID != autoNote.ID {
		t.Fatalf("trash_note output = %+v", trashed)
	}
	// Confirm recoverable in Trash (not purged).
	trashListing := listDriveTrashForMCPTest(t, m.ti, m.aliceCookie, "?under=Notes")
	foundInTrash := false
	for _, ti := range trashListing.Items {
		if ti.ID == autoNote.ID {
			foundInTrash = true
			break
		}
	}
	if !foundInTrash {
		t.Fatalf("trashed note %s not found in recoverable Trash: %+v", autoNote.ID, trashListing.Items)
	}

	// 10. Live permission revocation immediately hides & blocks Write and Delete tools.
	m.SetTokenPermissions(t, settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true},
	})
	listed := m.client.ListTools(t)
	if _, ok := listed.FindTool("create_note"); ok {
		t.Fatalf("create_note must disappear after revoking Notes:Write")
	}
	if _, ok := listed.FindTool("trash_note"); ok {
		t.Fatalf("trash_note must disappear after revoking Notes:Delete")
	}
	m.client.AssertToolDenied(t, "create_note", map[string]any{"name": "Denied"})
	m.client.AssertToolDenied(t, "trash_note", map[string]any{"id": sourceNote.ID})
}

func TestMCPNotesAndDriveIsolation(t *testing.T) {
	t.Parallel()

	both := settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Drive: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}
	m := setupMCPTestFixture(t, fullMCPPermissions(), both)

	// Seed a Note inside Notes/ and a standalone Markdown file + folder in Drive root.
	var folders mcp.ListNoteFoldersOutput
	m.client.CallToolInto(t, "list_note_folders", map[string]any{}, &folders)
	notesRootID := folders.Folders[0].ID

	var noteInNotes mcp.NoteWriteOutput
	m.client.CallToolInto(t, "create_note", map[string]any{
		"name":    "SecretJournal.md",
		"content": "# Secret\n\n#sharedtag\n",
	}, &noteInNotes)

	var driveFolder mcp.DriveItemWriteOutput
	m.client.CallToolInto(t, "create_drive_folder", map[string]any{
		"name": "Documents",
		"tags": []string{"sharedtag"},
	}, &driveFolder)

	var standaloneMD mcp.DriveFileWriteOutput
	m.client.CallToolInto(t, "create_drive_text_file", map[string]any{
		"parent_id": driveFolder.ID,
		"name":      "README.md",
		"content":   "# Drive README\n\n#sharedtag\n",
	}, &standaloneMD)

	// Create an active Share Link on driveFolder to confirm list_drive_items omits all Share Link fields.
	_ = createShareLinkForTest(t, m.isolationFixture, driveFolder.ID, "Public Docs")

	// 1. list_drive_items across folder, recent, starred, and #tag / tag: filters MUST hide Notes/ and its files.
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"root", map[string]any{}},
		{"recent", map[string]any{"view": "recent"}},
		{"hash_tag", map[string]any{"tag": "#sharedtag"}},
		{"colon_tag", map[string]any{"tag": "tag:sharedtag"}},
		{"query_tag", map[string]any{"query": "#sharedtag"}},
	} {
		var out mcp.ListDriveItemsOutput
		res := m.client.CallToolInto(t, "list_drive_items", tc.args, &out)
		raw := string(res.StructuredContent)
		if strings.Contains(raw, "share_link") || strings.Contains(raw, "share_url") || strings.Contains(raw, "share_token") {
			t.Fatalf("list_drive_items(%s) leaked Share Link fields: %s", tc.name, raw)
		}
		for _, item := range out.Items {
			if item.ID == notesRootID || item.ID == noteInNotes.ID || drive.IsNoteFolderPath(item.Path) {
				t.Fatalf("list_drive_items(%s) leaked Notes item: %+v", tc.name, item)
			}
		}
	}

	// 2. Drive tools MUST reject Notes/ folder and items inside Notes/.
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{
		{"list_drive_items", map[string]any{"parent_id": notesRootID}},
		{"read_drive_file", map[string]any{"id": noteInNotes.ID}},
		{"create_drive_folder", map[string]any{"parent_id": notesRootID, "name": "Sneaky"}},
		{"create_drive_folder", map[string]any{"name": "Notes"}},
		{"create_drive_text_file", map[string]any{"parent_id": notesRootID, "name": "sneaky.txt", "content": "hi"}},
		{"set_drive_item_tags", map[string]any{"id": noteInNotes.ID, "tags": []string{"work"}}},
		{"set_drive_item_tags", map[string]any{"id": notesRootID, "tags": []string{"work"}}},
		{"move_or_rename_drive_item", map[string]any{"id": noteInNotes.ID, "new_name": "Moved.md"}},
		{"move_or_rename_drive_item", map[string]any{"id": notesRootID, "new_name": "NotNotes"}},
		{"move_or_rename_drive_item", map[string]any{"id": standaloneMD.ID, "destination_parent_id": notesRootID}},
		{"trash_drive_item", map[string]any{"id": noteInNotes.ID}},
		{"trash_drive_item", map[string]any{"id": notesRootID}},
	} {
		res := m.client.CallTool(t, tc.tool, tc.args)
		if !res.IsError {
			t.Fatalf("%s(%v) must reject Notes/ target, got: %s", tc.tool, tc.args, res.StructuredContent)
		}
	}

	// 3. Notes tools MUST reject standalone Drive Markdown files and folders outside Notes/.
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{
		{"list_notes", map[string]any{"parent_id": driveFolder.ID}},
		{"get_note", map[string]any{"id": standaloneMD.ID}},
		{"create_note", map[string]any{"parent_id": driveFolder.ID, "name": "Outside.md", "content": "nope"}},
		{"update_note", map[string]any{"id": standaloneMD.ID, "etag": standaloneMD.ETag, "content": "nope"}},
		{"append_to_note", map[string]any{"id": standaloneMD.ID, "text": "nope"}},
		{"append_to_daily_note", map[string]any{"parent_id": driveFolder.ID, "date": "2026-12-13", "text": "nope"}},
		{"trash_note", map[string]any{"id": standaloneMD.ID}},
	} {
		res := m.client.CallTool(t, tc.tool, tc.args)
		if !res.IsError {
			t.Fatalf("%s(%v) must reject Drive item outside Notes/, got: %s", tc.tool, tc.args, res.StructuredContent)
		}
	}
}

func TestMCPDriveCRUDTagsPDFBinaryAndUntrustedEnvelope(t *testing.T) {
	t.Parallel()

	both := settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true, Write: true},
		Drive: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}
	m := setupMCPTestFixture(t, fullMCPPermissions(), both)

	// 1. create_drive_folder with optional tags.
	var folder mcp.DriveItemWriteOutput
	res := m.client.CallToolInto(t, "create_drive_folder", map[string]any{
		"name": "Reports",
		"tags": []string{"#Finance", "Q4/2026"},
	}, &folder)
	assertCompactJSONTextFallbackMatches(t, res)
	if !slices.Equal(folder.Tags, []string{"finance", "q4/2026"}) {
		t.Fatalf("folder.Tags = %v, want [finance q4/2026]", folder.Tags)
	}

	// 2. create_drive_text_file: rejects > 256 KiB; accepts valid UTF-8 with tags.
	oversized := m.client.CallTool(t, "create_drive_text_file", map[string]any{
		"parent_id": folder.ID,
		"name":      "too-big.txt",
		"content":   strings.Repeat("a", mcp.MaxChunkBytes+1),
	})
	if !oversized.IsError || !strings.Contains(oversized.Text(), "256 KiB") {
		t.Fatalf("oversized create_drive_text_file = %+v, want 256 KiB error", oversized)
	}

	textBody := strings.Repeat("UTF8-行🚀-report-data\n", 100)
	var textFile mcp.DriveFileWriteOutput
	m.client.CallToolInto(t, "create_drive_text_file", map[string]any{
		"parent_id": folder.ID,
		"name":      "summary.txt",
		"content":   textBody,
		"tags":      []string{"finance/summary"},
	}, &textFile)
	if !slices.Equal(textFile.Tags, []string{"finance/summary"}) {
		t.Fatalf("textFile.Tags = %v, want [finance/summary]", textFile.Tags)
	}

	// Standalone Markdown file with content-parsed tag + explicit DB tag.
	var mdFile mcp.DriveFileWriteOutput
	m.client.CallToolInto(t, "create_drive_text_file", map[string]any{
		"parent_id": folder.ID,
		"name":      "guide.md",
		"content":   "# Guide\n\nTagged inline with #inline-tag.\n",
		"tags":      []string{"explicit-tag"},
	}, &mdFile)
	if !slices.Contains(mdFile.ExplicitTags, "explicit-tag") || !slices.Contains(mdFile.ContentTags, "inline-tag") {
		t.Fatalf("mdFile tags = explicit:%v content:%v", mdFile.ExplicitTags, mdFile.ContentTags)
	}

	// 3. list_drive_items: returns tags and supports #tag / tag: ancestor filtering.
	var listByHash mcp.ListDriveItemsOutput
	m.client.CallToolInto(t, "list_drive_items", map[string]any{
		"tag": "#finance",
	}, &listByHash)
	gotIDs := make([]string, 0, len(listByHash.Items))
	for _, it := range listByHash.Items {
		gotIDs = append(gotIDs, it.ID)
	}
	if !slices.Contains(gotIDs, folder.ID) || !slices.Contains(gotIDs, textFile.ID) {
		t.Fatalf("list_drive_items(#finance) = %+v, want folder %s and file %s", listByHash.Items, folder.ID, textFile.ID)
	}

	var listByColon mcp.ListDriveItemsOutput
	m.client.CallToolInto(t, "list_drive_items", map[string]any{
		"tag": "tag:q4",
	}, &listByColon)
	if len(listByColon.Items) != 1 || listByColon.Items[0].ID != folder.ID {
		t.Fatalf("list_drive_items(tag:q4) = %+v, want only folder %s", listByColon.Items, folder.ID)
	}

	// 4. read_drive_file: chunked UTF-8 wrapped as untrusted content + tags.
	var rebuilt strings.Builder
	offset := 0
	for {
		var readOut mcp.ReadDriveFileOutput
		m.client.CallToolInto(t, "read_drive_file", map[string]any{
			"id":        textFile.ID,
			"offset":    offset,
			"max_bytes": 400,
		}, &readOut)
		if readOut.ContentKind != "text" || readOut.TextStatus != "ready" || readOut.Content == nil {
			t.Fatalf("unexpected text read_drive_file: %+v", readOut)
		}
		if !readOut.Content.UntrustedContent || readOut.Content.Source != "drive_file" || readOut.Content.Warning != mcp.UntrustedContentWarning {
			t.Fatalf("missing untrusted envelope: %+v", readOut.Content)
		}
		if !slices.Equal(readOut.Tags, []string{"finance/summary"}) {
			t.Fatalf("read_drive_file tags = %v, want [finance/summary]", readOut.Tags)
		}
		rebuilt.WriteString(readOut.Content.Text)
		if readOut.NextOffset == nil {
			break
		}
		offset = *readOut.NextOffset
	}
	if rebuilt.String() != textBody {
		t.Fatalf("chunked read_drive_file mismatch: got %d want %d", rebuilt.Len(), len(textBody))
	}

	// 4b. Markup-heavy 256 KiB file (<, >, &, quotes expand up to 6x in JSON) trims gracefully
	// to fit the wire budget and reassembles byte-for-byte via next_offset.
	markupBody := strings.Repeat(`<div data="a&b">🚀</div>`+"\n", 9500) // ~247 KiB (<= 256 KiB), >650 KiB JSON-escaped
	var markupFile mcp.DriveFileWriteOutput
	m.client.CallToolInto(t, "create_drive_text_file", map[string]any{
		"parent_id": folder.ID,
		"name":      "markup.html",
		"content":   markupBody,
	}, &markupFile)
	var rebuiltMarkup strings.Builder
	markupOffset := 0
	markupChunks := 0
	for {
		var page mcp.ReadDriveFileOutput
		m.client.CallToolInto(t, "read_drive_file", map[string]any{
			"id":        markupFile.ID,
			"offset":    markupOffset,
			"max_bytes": mcp.MaxChunkBytes,
		}, &page)
		if page.Content == nil || len(page.Content.Text) == 0 {
			t.Fatalf("markup read chunk %d returned empty text at offset %d", markupChunks, markupOffset)
		}
		rebuiltMarkup.WriteString(page.Content.Text)
		markupChunks++
		if page.NextOffset == nil {
			break
		}
		markupOffset = *page.NextOffset
	}
	if markupChunks < 2 || rebuiltMarkup.String() != markupBody {
		t.Fatalf("markup-heavy read_drive_file failed: chunks=%d len=%d want=%d", markupChunks, rebuiltMarkup.Len(), len(markupBody))
	}

	// 5. set_drive_item_tags replaces explicit DB tags WITHOUT touching file bytes or ETag.
	var mdBefore mcp.ReadDriveFileOutput
	m.client.CallToolInto(t, "read_drive_file", map[string]any{"id": mdFile.ID}, &mdBefore)

	var tagUpdated mcp.SetDriveItemTagsOutput
	m.client.CallToolInto(t, "set_drive_item_tags", map[string]any{
		"id":   mdFile.ID,
		"tags": []string{},
	}, &tagUpdated)
	if len(tagUpdated.ExplicitTags) != 0 || !slices.Equal(tagUpdated.ContentTags, []string{"inline-tag"}) {
		t.Fatalf("set_drive_item_tags clear = %+v, want empty explicit and preserved inline-tag", tagUpdated)
	}
	var mdAfter mcp.ReadDriveFileOutput
	m.client.CallToolInto(t, "read_drive_file", map[string]any{"id": mdFile.ID}, &mdAfter)
	if mdAfter.ETag != mdBefore.ETag || mdAfter.Content == nil || mdBefore.Content == nil || mdAfter.Content.Text != mdBefore.Content.Text {
		t.Fatalf("set_drive_item_tags modified file bytes/ETag: before=%q after=%q", mdBefore.ETag, mdAfter.ETag)
	}

	// 6. Binary file returns metadata-only (no binary content bytes).
	pngItem := seedPreviewBytes(t, m.isolationFixture, "photo.png", makeTestPNG(t, 4, 4))
	m.client.CallToolInto(t, "set_drive_item_tags", map[string]any{
		"id":   pngItem.ID,
		"tags": []string{"media"},
	}, &tagUpdated)
	var binRead mcp.ReadDriveFileOutput
	m.client.CallToolInto(t, "read_drive_file", map[string]any{"id": pngItem.ID}, &binRead)
	if binRead.ContentKind != "binary" || binRead.TextStatus != "binary" || binRead.Content != nil {
		t.Fatalf("binary read_drive_file = %+v, want metadata-only", binRead)
	}
	if !slices.Equal(binRead.Tags, []string{"media"}) {
		t.Fatalf("binary read_drive_file tags = %v, want [media]", binRead.Tags)
	}

	// 7. PDF file: pending/unavailable fallback AND indexed drive_fts text wrapped as untrusted.
	// Seed dummy non-PDF bytes so any inline pdftotext call would fail.
	pendingPDF := seedPreviewBytes(t, m.isolationFixture, "pending.pdf", []byte("not-a-real-pdf"))
	setDriveFTSBodyForMCPTest(t, m.ti, m.alice.WorkspaceID, pendingPDF.ID, sql.NullString{String: "", Valid: true})
	var pdfPending mcp.ReadDriveFileOutput
	m.client.CallToolInto(t, "read_drive_file", map[string]any{"id": pendingPDF.ID}, &pdfPending)
	if pdfPending.ContentKind != "pdf_text" || pdfPending.TextStatus != "pending" || !strings.Contains(pdfPending.TextMessage, "text unavailable/pending") || pdfPending.Content != nil {
		t.Fatalf("pending PDF read = %+v", pdfPending)
	}

	readyPDF := seedPreviewBytes(t, m.isolationFixture, "ready.pdf", []byte("not-a-real-pdf"))
	setDriveFTSBodyForMCPTest(t, m.ti, m.alice.WorkspaceID, readyPDF.ID, sql.NullString{String: "Annual audited financial report 2026", Valid: true})
	var pdfReady mcp.ReadDriveFileOutput
	m.client.CallToolInto(t, "read_drive_file", map[string]any{"id": readyPDF.ID}, &pdfReady)
	if pdfReady.ContentKind != "pdf_text" || pdfReady.TextStatus != "ready" || pdfReady.Content == nil {
		t.Fatalf("ready PDF read = %+v", pdfReady)
	}
	if !pdfReady.Content.UntrustedContent || pdfReady.Content.Text != "Annual audited financial report 2026" {
		t.Fatalf("ready PDF content = %+v", pdfReady.Content)
	}

	// 8. move_or_rename_drive_item omits LinkUpdates even when a Note links to the Drive file.
	var linkingNote mcp.NoteWriteOutput
	m.client.CallToolInto(t, "create_note", map[string]any{
		"name":    "LinksToDrive.md",
		"content": "Reference [[Reports/summary.txt]]",
	}, &linkingNote)

	var movedOut mcp.MoveOrRenameDriveItemOutput
	moveRes := m.client.CallToolInto(t, "move_or_rename_drive_item", map[string]any{
		"id":                    textFile.ID,
		"destination_parent_id": "",
		"new_name":              "summary-renamed.txt",
	}, &movedOut)
	if strings.Contains(string(moveRes.StructuredContent), "link_updates") {
		t.Fatalf("move_or_rename_drive_item must omit link_updates: %s", moveRes.StructuredContent)
	}
	if movedOut.Status != "completed" || movedOut.Item == nil || movedOut.Item.Path != "summary-renamed.txt" {
		t.Fatalf("movedOut = %+v", movedOut)
	}

	// 9. trash_drive_item moves item to recoverable Trash (never purges).
	var trashed mcp.TrashItemOutput
	m.client.CallToolInto(t, "trash_drive_item", map[string]any{"id": textFile.ID}, &trashed)
	if trashed.Status != "trashed" || trashed.ID != textFile.ID {
		t.Fatalf("trash_drive_item = %+v", trashed)
	}
	trashList := listDriveTrashForMCPTest(t, m.ti, m.aliceCookie, "")
	found := false
	for _, ti := range trashList.Items {
		if ti.ID == textFile.ID {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("trashed Drive file %s not found in recoverable Trash", textFile.ID)
	}
}

func TestMCPNotesAndDriveShareLinkWriteWall(t *testing.T) {
	t.Parallel()

	both := settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Drive: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}
	m := setupMCPTestFixture(t, fullMCPPermissions(), both)

	// Set up shared Drive folder + child file, shared standalone Drive file,
	// shared Notes subfolder + child note, and a non-shared Drive file to test move-into-shared.
	var folders mcp.ListNoteFoldersOutput
	m.client.CallToolInto(t, "list_note_folders", map[string]any{}, &folders)
	notesRootID := folders.Folders[0].ID
	sharedNotesSub := driveCreateFolder(t, m.isolationFixture, notesRootID, "PublicNotes", nil)

	var sharedNote mcp.NoteWriteOutput
	m.client.CallToolInto(t, "create_note", map[string]any{
		"parent_id": sharedNotesSub.ID,
		"name":      "PublicMemo.md",
		"content":   "Original public memo",
	}, &sharedNote)

	var sharedDriveDir mcp.DriveItemWriteOutput
	m.client.CallToolInto(t, "create_drive_folder", map[string]any{"name": "PublicDrive"}, &sharedDriveDir)

	var childDriveFile mcp.DriveFileWriteOutput
	m.client.CallToolInto(t, "create_drive_text_file", map[string]any{
		"parent_id": sharedDriveDir.ID,
		"name":      "child.txt",
		"content":   "child content",
	}, &childDriveFile)

	var unsharedFile mcp.DriveFileWriteOutput
	m.client.CallToolInto(t, "create_drive_text_file", map[string]any{
		"name":    "private.txt",
		"content": "private content",
	}, &unsharedFile)

	// Activate Share Links on sharedNotesSub and sharedDriveDir (ancestor folders).
	notesLink := createShareLinkForTest(t, m.isolationFixture, sharedNotesSub.ID, "Shared Notes Subfolder")
	driveLink := createShareLinkForTest(t, m.isolationFixture, sharedDriveDir.ID, "Shared Drive Folder")

	// Reads still succeed on shared items.
	var readNote mcp.GetNoteOutput
	m.client.CallToolInto(t, "get_note", map[string]any{"id": sharedNote.ID}, &readNote)
	var readChild mcp.ReadDriveFileOutput
	m.client.CallToolInto(t, "read_drive_file", map[string]any{"id": childDriveFile.ID}, &readChild)

	// Every write/append/tag/create/move/rename path under an active Share Link MUST be blocked!
	blockedCalls := []struct {
		name string
		tool string
		args map[string]any
	}{
		{"create_note_in_shared_folder", "create_note", map[string]any{"parent_id": sharedNotesSub.ID, "name": "New.md", "content": "x"}},
		{"update_note_under_shared_folder", "update_note", map[string]any{"id": sharedNote.ID, "etag": readNote.ETag, "content": "mutated"}},
		{"append_to_note_under_shared_folder", "append_to_note", map[string]any{"id": sharedNote.ID, "text": "appended"}},
		{"append_to_daily_note_in_shared_folder", "append_to_daily_note", map[string]any{"parent_id": sharedNotesSub.ID, "date": "2026-12-13", "text": "daily"}},
		{"create_drive_folder_in_shared_folder", "create_drive_folder", map[string]any{"parent_id": sharedDriveDir.ID, "name": "Sub"}},
		{"create_drive_text_file_in_shared_folder", "create_drive_text_file", map[string]any{"parent_id": sharedDriveDir.ID, "name": "leak.txt", "content": "secret"}},
		{"set_drive_item_tags_on_shared_folder", "set_drive_item_tags", map[string]any{"id": sharedDriveDir.ID, "tags": []string{"x"}}},
		{"set_drive_item_tags_on_child_of_shared_folder", "set_drive_item_tags", map[string]any{"id": childDriveFile.ID, "tags": []string{"x"}}},
		{"rename_child_of_shared_folder", "move_or_rename_drive_item", map[string]any{"id": childDriveFile.ID, "new_name": "renamed.txt"}},
		{"move_child_out_of_shared_folder", "move_or_rename_drive_item", map[string]any{"id": childDriveFile.ID, "destination_parent_id": ""}},
		{"move_private_file_into_shared_folder", "move_or_rename_drive_item", map[string]any{"id": unsharedFile.ID, "destination_parent_id": sharedDriveDir.ID}},
	}
	for _, tc := range blockedCalls {
		res := m.client.CallTool(t, tc.tool, tc.args)
		if !res.IsError || !strings.Contains(res.Text(), "Share Link") {
			t.Fatalf("%s (%s): got IsError=%v text=%q, want Share Link write block", tc.name, tc.tool, res.IsError, res.Text())
		}
	}

	// Revoke both Share Links -> writes succeed immediately.
	for _, linkID := range []string{notesLink.ID, driveLink.ID} {
		resp, body := doJSONReq(t, m.ti, http.MethodDelete, sharesAPIPath+"/"+linkID, nil, m.aliceCookie, m.headers())
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	}

	var updated mcp.NoteWriteOutput
	m.client.CallToolInto(t, "append_to_note", map[string]any{"id": sharedNote.ID, "text": "now allowed"}, &updated)
	var tagOut mcp.SetDriveItemTagsOutput
	m.client.CallToolInto(t, "set_drive_item_tags", map[string]any{"id": childDriveFile.ID, "tags": []string{"allowed"}}, &tagOut)
}

type mcpS3GateTransport struct {
	base http.RoundTripper

	mu      sync.Mutex
	armed   bool
	match   func(*http.Request) bool
	hit     chan struct{}
	release chan struct{}
}

func (g *mcpS3GateTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	g.mu.Lock()
	shouldBlock := g.armed && g.match != nil && g.match(r)
	hit := g.hit
	release := g.release
	if shouldBlock {
		g.armed = false
	}
	g.mu.Unlock()
	if shouldBlock {
		close(hit)
		<-release
	}
	return g.base.RoundTrip(r)
}

func (g *mcpS3GateTransport) Arm(match func(*http.Request) bool) (hit <-chan struct{}, release func()) {
	g.mu.Lock()
	g.armed = true
	g.match = match
	g.hit = make(chan struct{})
	g.release = make(chan struct{})
	h := g.hit
	rel := g.release
	g.mu.Unlock()
	var once sync.Once
	return h, func() { once.Do(func() { close(rel) }) }
}

func TestMCPDriveAndNotesS3QueuedJobsAndShareLinkWall(t *testing.T) {
	t.Parallel()

	const bucket = "mcp-s3-bucket"
	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, bucket)
	gate := &mcpS3GateTransport{base: http.DefaultTransport}

	both := settings.MCPPermissions{
		Notes: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Drive: settings.MCPAppPermissions{Read: true, Write: true, Delete: true},
	}
	m := setupMCPTestFixture(t, fullMCPPermissions(), both, testutil.WithS3HTTPClient(&http.Client{Transport: gate}))

	attachWorkspaceS3(t, m.ti, m.aliceCookie, m.alice.ID, s3, bucket, "ws-mcp/")
	eventuallyDrive(t, "S3 Notes folder seeded", func() bool {
		var folders mcp.ListNoteFoldersOutput
		res := m.client.CallTool(t, "list_note_folders", map[string]any{})
		if res.IsError {
			return false
		}
		_ = json.Unmarshal(res.StructuredContent, &folders)
		return len(folders.Folders) > 0
	})

	// 1. Create folder + text file + note on S3 and verify chunked read_drive_file & get_note.
	var s3Folder mcp.DriveItemWriteOutput
	m.client.CallToolInto(t, "create_drive_folder", map[string]any{
		"name": "S3Docs",
		"tags": []string{"cloud"},
	}, &s3Folder)

	var s3File mcp.DriveFileWriteOutput
	m.client.CallToolInto(t, "create_drive_text_file", map[string]any{
		"parent_id": s3Folder.ID,
		"name":      "hello.txt",
		"content":   "Hello from S3 storage! 🚀",
		"tags":      []string{"cloud/text"},
	}, &s3File)

	var readOut mcp.ReadDriveFileOutput
	m.client.CallToolInto(t, "read_drive_file", map[string]any{
		"id":        s3File.ID,
		"offset":    6,
		"max_bytes": 100,
	}, &readOut)
	if readOut.Content == nil || readOut.Content.Text != "from S3 storage! 🚀" {
		t.Fatalf("S3 read_drive_file = %+v", readOut)
	}

	var s3Note mcp.NoteWriteOutput
	m.client.CallToolInto(t, "create_note", map[string]any{
		"name":    "S3Note.md",
		"content": "Initial S3 note",
	}, &s3Note)

	// 2. move_or_rename_drive_item on S3 returns {status: "queued", job_id} and completes via worker.
	var renameQueued mcp.MoveOrRenameDriveItemOutput
	m.client.CallToolInto(t, "move_or_rename_drive_item", map[string]any{
		"id":       s3File.ID,
		"new_name": "renamed-s3.txt",
	}, &renameQueued)
	if renameQueued.Status != "queued" || renameQueued.JobID == "" {
		t.Fatalf("S3 rename expected queued job, got %+v", renameQueued)
	}
	renameJob := waitForS3JobTerminal(t, m.ti, m.aliceCookie, renameQueued.JobID)
	if renameJob.Status != "succeeded" {
		t.Fatalf("S3 rename job status = %+v, want succeeded", renameJob)
	}

	// Verify S3 rename took effect.
	renamedItem := getDriveItem(t, m.ti, m.aliceCookie, s3File.ID)
	if renamedItem.Name != "renamed-s3.txt" {
		t.Fatalf("S3 item name after rename = %q, want renamed-s3.txt", renamedItem.Name)
	}

	// 3. S3 Share Link write wall:
	// (a) Pre-flight block when Share Link already exists.
	var targetDir mcp.DriveItemWriteOutput
	m.client.CallToolInto(t, "create_drive_folder", map[string]any{"name": "SharedDest"}, &targetDir)
	preLink := createShareLinkForTest(t, m.isolationFixture, targetDir.ID, "Pre-flight S3 Share")

	blockedPre := m.client.CallTool(t, "move_or_rename_drive_item", map[string]any{
		"id":                    s3File.ID,
		"destination_parent_id": targetDir.ID,
	})
	if !blockedPre.IsError || !strings.Contains(blockedPre.Text(), "Share Link") {
		t.Fatalf("S3 pre-flight Share Link block = %+v", blockedPre)
	}
	resp, body := doJSONReq(t, m.ti, http.MethodDelete, sharesAPIPath+"/"+preLink.ID, nil, m.aliceCookie, m.headers())
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// (b) S3 background worker block: pause the S3 worker's PutObject into SharedDest, create an active
	// Share Link on the destination folder while the job is running, then release -> worker MUST
	// fail with active Share Link error rather than publishing into the shared folder!
	hit, release := gate.Arm(func(r *http.Request) bool {
		return r.Method == http.MethodPut && strings.Contains(r.URL.Path, "SharedDest/renamed-s3.txt")
	})
	defer release()

	var moveQueued mcp.MoveOrRenameDriveItemOutput
	m.client.CallToolInto(t, "move_or_rename_drive_item", map[string]any{
		"id":                    s3File.ID,
		"destination_parent_id": targetDir.ID,
	}, &moveQueued)
	if moveQueued.Status != "queued" || moveQueued.JobID == "" {
		t.Fatalf("S3 move expected queued job, got %+v", moveQueued)
	}

	// Wait for the background worker to reach S3 CopyObject, then share targetDir and release.
	<-hit
	_ = createShareLinkForTest(t, m.isolationFixture, targetDir.ID, "Mid-flight S3 Share")
	release()

	blockedJob := waitForS3JobTerminal(t, m.ti, m.aliceCookie, moveQueued.JobID)
	if blockedJob.Status != "failed" || blockedJob.Error == nil || !strings.Contains(*blockedJob.Error, "Share Link") {
		t.Fatalf("S3 background worker job = %+v, want failed with Share Link write wall error", blockedJob)
	}

	// 4. trash_drive_item and trash_note return {status: "queued", job_id} on S3 and complete cleanly.
	var trashDriveQueued mcp.TrashItemOutput
	m.client.CallToolInto(t, "trash_drive_item", map[string]any{"id": s3File.ID}, &trashDriveQueued)
	if trashDriveQueued.Status != "queued" || trashDriveQueued.JobID == "" {
		t.Fatalf("S3 trash_drive_item = %+v, want queued", trashDriveQueued)
	}
	if job := waitForS3JobTerminal(t, m.ti, m.aliceCookie, trashDriveQueued.JobID); job.Status != "succeeded" {
		t.Fatalf("S3 trash_drive_item job = %+v, want succeeded", job)
	}

	var trashNoteQueued mcp.TrashItemOutput
	m.client.CallToolInto(t, "trash_note", map[string]any{"id": s3Note.ID}, &trashNoteQueued)
	if trashNoteQueued.Status != "queued" || trashNoteQueued.JobID == "" {
		t.Fatalf("S3 trash_note = %+v, want queued", trashNoteQueued)
	}
	if job := waitForS3JobTerminal(t, m.ti, m.aliceCookie, trashNoteQueued.JobID); job.Status != "succeeded" {
		t.Fatalf("S3 trash_note job = %+v, want succeeded", job)
	}
}

func TestMCPNotesAndDriveWorkspaceIsolationAndTransactionalRecheck(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	headers := apiclient.SameOriginHeaders(f.ti)

	// Enable Instance MCP with full ceiling.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": fullMCPPermissions(),
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Enable User MCP + create full-permission tokens for both Alice and Bob.
	enableAndToken := func(cookie *http.Cookie, label string) (auth.CreatedMCPAccessToken, *mcpClient) {
		stepUpAccount(t, f.ti, cookie, isolationPassword)
		r, b := doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, cookie, headers)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		r, b = doJSONReq(t, f.ti, http.MethodPost, userMCPPath+"/tokens", map[string]any{
			"label":       label,
			"expiry":      "90d",
			"permissions": fullMCPPermissions(),
		}, cookie, headers)
		assertAccountStatus(t, r, b, http.StatusCreated, "")
		tok := decodeIsolation[auth.CreatedMCPAccessToken](t, b)
		return tok, newMCPClient(f.ti, tok.Token)
	}

	aliceTok, aliceMCP := enableAndToken(f.aliceCookie, "Alice Assistant")
	_, bobMCP := enableAndToken(f.bobCookie, "Bob Assistant")

	// Alice creates private Note, Scratchpad content, and Drive folder + text file.
	var aliceNote mcp.NoteWriteOutput
	aliceMCP.CallToolInto(t, "create_note", map[string]any{
		"name":    "AlicePrivate.md",
		"content": "ALICE_NOTE_SECRET",
	}, &aliceNote)

	var aliceSP mcp.GetScratchpadOutput
	aliceMCP.CallToolInto(t, "get_scratchpad", map[string]any{}, &aliceSP)
	var aliceSPWrite mcp.ScratchpadWriteOutput
	aliceMCP.CallToolInto(t, "update_scratchpad", map[string]any{
		"etag":    aliceSP.ETag,
		"content": "ALICE_SCRATCHPAD_SECRET",
	}, &aliceSPWrite)

	var aliceFolder mcp.DriveItemWriteOutput
	aliceMCP.CallToolInto(t, "create_drive_folder", map[string]any{"name": "AliceVault"}, &aliceFolder)
	var aliceFile mcp.DriveFileWriteOutput
	aliceMCP.CallToolInto(t, "create_drive_text_file", map[string]any{
		"parent_id": aliceFolder.ID,
		"name":      "secret.txt",
		"content":   "ALICE_DRIVE_SECRET",
		"tags":      []string{"alicesecret"},
	}, &aliceFile)

	// 1. Bob's listings and Scratchpad never see Alice's data.
	var bobNotes mcp.ListNotesOutput
	bobMCP.CallToolInto(t, "list_notes", map[string]any{}, &bobNotes)
	if strings.Contains(string(bobMCP.CallTool(t, "list_notes", map[string]any{}).StructuredContent), "AlicePrivate") {
		t.Fatalf("Bob's list_notes leaked Alice's note")
	}
	var bobSP mcp.GetScratchpadOutput
	bobMCP.CallToolInto(t, "get_scratchpad", map[string]any{}, &bobSP)
	if strings.Contains(bobSP.Content, "ALICE_SCRATCHPAD_SECRET") {
		t.Fatalf("Bob's Scratchpad leaked Alice's content")
	}
	var bobDrive mcp.ListDriveItemsOutput
	bobMCP.CallToolInto(t, "list_drive_items", map[string]any{"tag": "#alicesecret"}, &bobDrive)
	if len(bobDrive.Items) != 0 {
		t.Fatalf("Bob's list_drive_items leaked Alice's items: %+v", bobDrive.Items)
	}

	// 2. Bob cannot target any of Alice's IDs on any Notes or Drive tool.
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{
		{"get_note", map[string]any{"id": aliceNote.ID}},
		{"update_note", map[string]any{"id": aliceNote.ID, "etag": aliceNote.ETag, "content": "pwned"}},
		{"append_to_note", map[string]any{"id": aliceNote.ID, "text": "pwned"}},
		{"trash_note", map[string]any{"id": aliceNote.ID}},
		{"list_drive_items", map[string]any{"parent_id": aliceFolder.ID}},
		{"read_drive_file", map[string]any{"id": aliceFile.ID}},
		{"create_drive_folder", map[string]any{"parent_id": aliceFolder.ID, "name": "Hijack"}},
		{"create_drive_text_file", map[string]any{"parent_id": aliceFolder.ID, "name": "hijack.txt", "content": "x"}},
		{"set_drive_item_tags", map[string]any{"id": aliceFile.ID, "tags": []string{"pwned"}}},
		{"move_or_rename_drive_item", map[string]any{"id": aliceFile.ID, "new_name": "pwned.txt"}},
		{"trash_drive_item", map[string]any{"id": aliceFile.ID}},
	} {
		res := bobMCP.CallTool(t, tc.tool, tc.args)
		if !res.IsError {
			t.Fatalf("Workspace isolation breach: Bob's %s(%v) succeeded: %s", tc.tool, tc.args, res.StructuredContent)
		}
	}

	// 3. Transactional permission re-check: prove AuthorizeMutation rejects inside SQLite WriteTx
	// when the backing token's tier was revoked even if a stale pre-flight Principal reaches the service!
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath+"/tokens/"+aliceTok.ID, map[string]any{
		"permissions": settings.MCPPermissions{
			Notes: settings.MCPAppPermissions{Read: true},
			Drive: settings.MCPAppPermissions{Read: true},
		},
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	stalePrincipal := &authctx.Principal{
		UserID:            f.alice.ID,
		WorkspaceID:       f.alice.WorkspaceID,
		AuthKind:          authctx.AuthKindMCP,
		MCPCredentialKind: authctx.MCPCredentialToken,
		MCPCredentialID:   aliceTok.ID,
		MCPRequired:       authctx.MCPPermissionRequirement{App: "drive", Tier: "write"},
	}
	err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return f.ti.Instance.Auth().AuthorizeMutation(ctx, q, stalePrincipal, false, false)
	})
	if err != auth.ErrMCPPermissionDenied {
		t.Fatalf("transactional AuthorizeMutation after live revoke = %v, want ErrMCPPermissionDenied", err)
	}

	// Also prove over HTTP that live revoke immediately blocks both Notes and Drive mutations.
	aliceMCP.AssertToolDenied(t, "create_note", map[string]any{"name": "Denied.md"})
	aliceMCP.AssertToolDenied(t, "update_scratchpad", map[string]any{"etag": aliceSPWrite.ETag, "content": "denied"})
	aliceMCP.AssertToolDenied(t, "create_drive_folder", map[string]any{"name": "Denied"})
	aliceMCP.AssertToolDenied(t, "set_drive_item_tags", map[string]any{"id": aliceFile.ID, "tags": []string{"denied"}})
	aliceMCP.AssertToolDenied(t, "trash_drive_item", map[string]any{"id": aliceFile.ID})

	// Sanity-check the note and file bytes were untouched.
	var verifyNote mcp.GetNoteOutput
	aliceMCP.CallToolInto(t, "get_note", map[string]any{"id": aliceNote.ID}, &verifyNote)
	if verifyNote.Content != "ALICE_NOTE_SECRET" {
		t.Fatalf("Alice's note was unexpectedly modified: %q", verifyNote.Content)
	}
	var verifyFile mcp.ReadDriveFileOutput
	aliceMCP.CallToolInto(t, "read_drive_file", map[string]any{"id": aliceFile.ID}, &verifyFile)
	if filepath.Base(verifyFile.Path) != "secret.txt" || verifyFile.Content == nil || verifyFile.Content.Text != "ALICE_DRIVE_SECRET" {
		t.Fatalf("Alice's file was unexpectedly modified: %+v", verifyFile)
	}
}
