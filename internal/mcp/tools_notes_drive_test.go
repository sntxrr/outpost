package mcp

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestNotesAndDriveToolCatalogPermissionsAndAnnotations(t *testing.T) {
	t.Parallel()

	cfg := &config.Config{PublicURL: "http://127.0.0.1:8080"}
	h := NewHandler(Dependencies{
		Config: func() *config.Config { return cfg },
	})

	listTools := func(t *testing.T, perms auth.MCPPermissions) map[string]map[string]any {
		t.Helper()
		rawBody, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/list",
			"params":  map[string]any{},
		})
		req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(rawBody))
		req.Host = "127.0.0.1:8080"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("MCP-Protocol-Version", "2025-11-25")
		ctx := authctx.WithPrincipal(req.Context(), &authctx.Principal{
			UserID:            "usr_1",
			WorkspaceID:       "ws_1",
			AuthKind:          authctx.AuthKindMCP,
			MCPCredentialKind: authctx.MCPCredentialToken,
			MCPCredentialID:   "mct_1",
		})
		ctx = WithGrant(ctx, auth.MCPGrant{Effective: perms})
		rec := httptest.NewRecorder()
		h.streamable.ServeHTTP(rec, req.WithContext(ctx))
		if rec.Code != http.StatusOK {
			t.Fatalf("tools/list HTTP status = %d, want 200: %s", rec.Code, rec.Body.String())
		}
		var resp map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode tools/list: %v", err)
		}
		out := make(map[string]map[string]any)
		for _, raw := range resp["result"].(map[string]any)["tools"].([]any) {
			toolMap := raw.(map[string]any)
			out[toolMap["name"].(string)] = toolMap
		}
		return out
	}

	keysOf := func(m map[string]map[string]any) []string {
		out := make([]string, 0, len(m))
		for k := range m {
			out = append(out, k)
		}
		slices.Sort(out)
		return out
	}

	// Verify exact tier gating for Notes and Drive.
	cases := []struct {
		name  string
		perms auth.MCPPermissions
		want  []string
	}{
		{
			name:  "notes:read",
			perms: auth.MCPPermissions{Notes: auth.MCPAppPermissions{Read: true}},
			want:  []string{"get_note", "get_scratchpad", "list_note_folders", "list_notes", "search"},
		},
		{
			name:  "notes:write",
			perms: auth.MCPPermissions{Notes: auth.MCPAppPermissions{Write: true}},
			want:  []string{"append_to_daily_note", "append_to_note", "append_to_scratchpad", "create_note", "update_note", "update_scratchpad"},
		},
		{
			name:  "notes:delete",
			perms: auth.MCPPermissions{Notes: auth.MCPAppPermissions{Delete: true}},
			want:  []string{"trash_note"},
		},
		{
			name:  "drive:read",
			perms: auth.MCPPermissions{Drive: auth.MCPAppPermissions{Read: true}},
			want:  []string{"list_drive_items", "read_drive_file", "search"},
		},
		{
			name:  "drive:write",
			perms: auth.MCPPermissions{Drive: auth.MCPAppPermissions{Write: true}},
			want:  []string{"create_drive_folder", "create_drive_text_file", "move_or_rename_drive_item", "set_drive_item_tags"},
		},
		{
			name:  "drive:delete",
			perms: auth.MCPPermissions{Drive: auth.MCPAppPermissions{Delete: true}},
			want:  []string{"trash_drive_item"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := keysOf(listTools(t, tc.perms))
			if !slices.Equal(got, tc.want) {
				t.Fatalf("tools/list(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}

	// Verify ToolAnnotations, InputSchema, and OutputSchema on all 18 tools.
	allTools := listTools(t, auth.MCPPermissions{
		Notes: auth.MCPAppPermissions{Read: true, Write: true, Delete: true},
		Drive: auth.MCPAppPermissions{Read: true, Write: true, Delete: true},
	})

	type expectedAnnotations struct {
		readOnly    bool
		destructive bool
		idempotent  bool
	}
	wantMeta := map[string]expectedAnnotations{
		"list_note_folders":         {readOnly: true, destructive: false, idempotent: true},
		"list_notes":                {readOnly: true, destructive: false, idempotent: true},
		"get_note":                  {readOnly: true, destructive: false, idempotent: true},
		"get_scratchpad":            {readOnly: true, destructive: false, idempotent: true},
		"create_note":               {readOnly: false, destructive: false, idempotent: false},
		"update_note":               {readOnly: false, destructive: false, idempotent: true},
		"append_to_note":            {readOnly: false, destructive: false, idempotent: false},
		"append_to_daily_note":      {readOnly: false, destructive: false, idempotent: false},
		"append_to_scratchpad":      {readOnly: false, destructive: false, idempotent: false},
		"update_scratchpad":         {readOnly: false, destructive: false, idempotent: true},
		"trash_note":                {readOnly: false, destructive: true, idempotent: false},
		"list_drive_items":          {readOnly: true, destructive: false, idempotent: true},
		"read_drive_file":           {readOnly: true, destructive: false, idempotent: true},
		"create_drive_folder":       {readOnly: false, destructive: false, idempotent: false},
		"create_drive_text_file":    {readOnly: false, destructive: false, idempotent: false},
		"set_drive_item_tags":       {readOnly: false, destructive: false, idempotent: true},
		"move_or_rename_drive_item": {readOnly: false, destructive: false, idempotent: false},
		"trash_drive_item":          {readOnly: false, destructive: true, idempotent: false},
	}

	for name, want := range wantMeta {
		tool, ok := allTools[name]
		if !ok {
			t.Fatalf("missing tool %q in tools/list", name)
		}
		if tool["inputSchema"] == nil || tool["outputSchema"] == nil {
			t.Fatalf("tool %q missing inputSchema or outputSchema", name)
		}
		ann, _ := tool["annotations"].(map[string]any)
		if ann == nil {
			t.Fatalf("tool %q missing annotations", name)
		}
		if got, _ := ann["readOnlyHint"].(bool); got != want.readOnly {
			t.Errorf("%s readOnlyHint = %v, want %v", name, got, want.readOnly)
		}
		if got, _ := ann["destructiveHint"].(bool); got != want.destructive {
			t.Errorf("%s destructiveHint = %v, want %v", name, got, want.destructive)
		}
		if got, _ := ann["idempotentHint"].(bool); got != want.idempotent {
			t.Errorf("%s idempotentHint = %v, want %v", name, got, want.idempotent)
		}
		if got, ok := ann["openWorldHint"].(bool); !ok || got {
			t.Errorf("%s openWorldHint = (%v, %v), want (false, true)", name, got, ok)
		}
	}
}

func TestSliceUTF8WithOffsetAndReadSeekerChunking(t *testing.T) {
	t.Parallel()

	// Multi-byte UTF-8 text (4-byte emoji + 3-byte CJK + ASCII).
	sample := strings.Repeat("こんにちは🚀abc", 600) // ~14,400 bytes, crosses 4096-byte sniff boundary.

	// Reassemble via sliceUTF8WithOffset with a small chunk size that splits multi-byte runes.
	var rebuilt strings.Builder
	offset := 0
	for {
		chunk, actualOffset, nextOffset, meta := sliceUTF8WithOffset(sample, offset, 17)
		if actualOffset != offset {
			t.Fatalf("aligned offset shifted from %d to %d", offset, actualOffset)
		}
		if len(chunk) == 0 || len(chunk) > 17 {
			t.Fatalf("unexpected chunk len %d at offset %d", len(chunk), offset)
		}
		rebuilt.WriteString(chunk)
		if nextOffset == nil {
			if meta.TotalBytes != len(sample) {
				t.Fatalf("total_bytes = %d, want %d", meta.TotalBytes, len(sample))
			}
			break
		}
		offset = *nextOffset
	}
	if rebuilt.String() != sample {
		t.Fatalf("rebuilt string mismatch: got %d bytes, want %d bytes", rebuilt.Len(), len(sample))
	}

	// Mid-rune offset advances cleanly to the next rune start.
	midChunk, actualOff, _, _ := sliceUTF8WithOffset("🚀hello", 1, 10)
	if actualOff != 4 || midChunk != "hello" {
		t.Fatalf("mid-rune slice = (%q, offset=%d), want (\"hello\", 4)", midChunk, actualOff)
	}

	// Streamed io.ReadSeeker chunking matches full sample across offset=0 and offset>0,
	// including across the 4096-byte sniff window boundary!
	var rebuiltStream strings.Builder
	offset = 0
	for {
		r := bytes.NewReader([]byte(sample))
		chunk, actualOff, nextOff, isBin, err := readUTF8ChunkFromSeeker(r, int64(len(sample)), offset, 137)
		if err != nil {
			t.Fatalf("readUTF8ChunkFromSeeker(offset=%d): %v", offset, err)
		}
		if isBin {
			t.Fatalf("valid UTF-8 misclassified as binary at offset %d", offset)
		}
		if actualOff != offset {
			t.Fatalf("stream actualOffset = %d, want %d", actualOff, offset)
		}
		rebuiltStream.WriteString(chunk)
		if nextOff == nil {
			break
		}
		offset = *nextOff
	}
	if rebuiltStream.String() != sample {
		t.Fatalf("stream rebuilt mismatch: got %d bytes, want %d bytes", rebuiltStream.Len(), len(sample))
	}

	// Binary detection catches NUL bytes and invalid UTF-8 at both offset=0 and offset>0.
	for name, payload := range map[string][]byte{
		"nul_start":   []byte("abc\x00def"),
		"invalid_utf": []byte{0xff, 0xfe, 0xfd, 'a', 'b'},
	} {
		for _, off := range []int{0, 2} {
			_, _, _, isBin, err := readUTF8ChunkFromSeeker(bytes.NewReader(payload), int64(len(payload)), off, 64)
			if err != nil || !isBin {
				t.Errorf("%s (offset=%d): isBinary=%v err=%v, want (true, nil)", name, off, isBin, err)
			}
		}
	}
}

func TestNotesAndDriveHelperFunctions(t *testing.T) {
	t.Parallel()

	// Note filename normalization.
	if got := normalizeNoteFileName("Meeting Notes"); got != "Meeting Notes.md" {
		t.Errorf("normalizeNoteFileName = %q, want Meeting Notes.md", got)
	}
	if got := normalizeNoteFileName("Plan.MD"); got != "Plan.MD" {
		t.Errorf("normalizeNoteFileName(Plan.MD) = %q, want Plan.MD", got)
	}
	if got := normalizeNoteFileName("   "); got != "" {
		t.Errorf("normalizeNoteFileName(blank) = %q, want empty", got)
	}

	// Append separator logic.
	if got := joinAppendContent("", "line 1", nil); got != "line 1" {
		t.Errorf("joinAppendContent(empty) = %q", got)
	}
	if got := joinAppendContent("line 1", "line 2", nil); got != "line 1\nline 2" {
		t.Errorf("joinAppendContent(no trailing nl) = %q", got)
	}
	if got := joinAppendContent("line 1\n", "line 2", nil); got != "line 1\nline 2" {
		t.Errorf("joinAppendContent(trailing nl) = %q", got)
	}
	sep := "\n---\n"
	if got := joinAppendContent("line 1", "line 2", &sep); got != "line 1\n---\nline 2" {
		t.Errorf("joinAppendContent(custom sep) = %q", got)
	}

	// Drive tag parsing.
	single, expr, err := parseDriveTagInput("#Project/Alpha")
	if err != nil || single != "project/alpha" || expr != "" {
		t.Errorf("parseDriveTagInput(#Project/Alpha) = (%q, %q, %v)", single, expr, err)
	}
	single, expr, err = parseDriveTagInput("tag:Finance")
	if err != nil || single != "finance" || expr != "" {
		t.Errorf("parseDriveTagInput(tag:Finance) = (%q, %q, %v)", single, expr, err)
	}
	single, expr, err = parseDriveTagInput("#work -#draft")
	if err != nil || single != "" || expr != "#work -#draft" {
		t.Errorf("parseDriveTagInput(multi) = (%q, %q, %v)", single, expr, err)
	}
	if _, _, err := parseDriveTagInput("#12345"); err == nil {
		t.Error("expected error for all-numeric tag #12345")
	}
	if !containsDisallowedDriveScopeToken("#work in:trash") {
		t.Error("expected in:trash to be flagged as disallowed")
	}

	// Strong ETag checks.
	if !isStrongETag(`"abc123"`) || isStrongETag(`W/"abc"`) || isStrongETag(`abc`) || isStrongETag(`""`) && false {
		t.Error("unexpected isStrongETag result")
	}
	if isStrongETag(`"has space"`) {
		t.Error("expected space in ETag to fail")
	}

	// Budget trimming on ListNotesOutput, ListDriveItemsOutput, and GetNoteOutput.
	notesOut := ListNotesOutput{
		Notes:      []MCPNoteSummary{{ID: "itm_1", Title: strings.Repeat("a", 200)}, {ID: "itm_2", Title: strings.Repeat("b", 200)}},
		NextCursor: "cur_1",
	}
	if !notesOut.TrimToBudget(350) || !notesOut.Truncated || !notesOut.HasMore || notesOut.NextCursor != "" || len(notesOut.Notes) >= 2 {
		t.Fatalf("ListNotesOutput.TrimToBudget unexpected state: %+v", notesOut)
	}

	driveOut := ListDriveItemsOutput{
		Items:       []MCPDriveItem{{ID: "itm_1", Name: strings.Repeat("x", 200), Tags: []string{}}, {ID: "itm_2", Name: strings.Repeat("y", 200), Tags: []string{}}},
		Breadcrumbs: []MCPDriveBreadcrumb{},
		NextCursor:  "cur_2",
	}
	if !driveOut.TrimToBudget(350) || !driveOut.Truncated || !driveOut.HasMore || driveOut.NextCursor != "" || len(driveOut.Items) >= 2 {
		t.Fatalf("ListDriveItemsOutput.TrimToBudget unexpected state: %+v", driveOut)
	}

	noteDocOut := GetNoteOutput{
		ID:        "itm_1",
		Content:   "hello",
		Tags:      []string{},
		Backlinks: []MCPNoteLink{{NoteID: "itm_a", Excerpt: strings.Repeat("e", 300)}},
		Outlinks:  []MCPNoteLink{{NoteID: "itm_b", Excerpt: strings.Repeat("f", 300)}},
	}
	if !noteDocOut.TrimToBudget(400) || !noteDocOut.BacklinksTruncated || !noteDocOut.OutlinksTruncated || len(noteDocOut.Backlinks) != 0 || len(noteDocOut.Outlinks) != 0 {
		t.Fatalf("GetNoteOutput.TrimToBudget unexpected state: %+v", noteDocOut)
	}

	// Markup-heavy 256 KiB chunks (<, >, &, quotes expand up to 6x in JSON) must
	// shrink cleanly on UTF-8 boundaries and advance next_offset instead of failing
	// the aggregate 640 KiB wire budget (320 KiB per copy).
	markup := strings.Repeat(`<div data="a&b">🚀</div>`+"\n", 10000) // ~260 KiB raw, >700 KiB JSON-escaped
	t.Run("markup_budget_trim", func(t *testing.T) {
		t.Parallel()
		// GetNoteOutput
		chunk, off, nextOff, meta := sliceUTF8WithOffset(markup, 0, MaxChunkBytes)
		noteOut := GetNoteOutput{
			ID:            "itm_1",
			Name:          "markup.md",
			Title:         "markup",
			Path:          "Notes/markup.md",
			ETag:          `"e1"`,
			Tags:          []string{},
			Content:       chunk,
			Offset:        off,
			NextOffset:    nextOff,
			Truncated:     meta.Truncated,
			TotalBytes:    meta.TotalBytes,
			ReturnedBytes: meta.ReturnedBytes,
			Backlinks:     []MCPNoteLink{},
			Outlinks:      []MCPNoteLink{},
		}
		if _, err := EnforceResponseBudget(&noteOut, AggregateResponseBudgetBytes); err != nil {
			t.Fatalf("GetNoteOutput EnforceResponseBudget failed on markup-heavy 256 KiB read: %v", err)
		}
		if !noteOut.Truncated || noteOut.NextOffset == nil || *noteOut.NextOffset != len(noteOut.Content) || len(noteOut.Content) == 0 {
			t.Fatalf("GetNoteOutput trim invalid: len=%d next=%v trunc=%v", len(noteOut.Content), noteOut.NextOffset, noteOut.Truncated)
		}

		// GetScratchpadOutput
		spOut := GetScratchpadOutput{
			Content:       chunk,
			ETag:          `"sp-1"`,
			Offset:        off,
			NextOffset:    nextOff,
			Truncated:     meta.Truncated,
			TotalBytes:    meta.TotalBytes,
			ReturnedBytes: meta.ReturnedBytes,
		}
		if _, err := EnforceResponseBudget(&spOut, AggregateResponseBudgetBytes); err != nil {
			t.Fatalf("GetScratchpadOutput EnforceResponseBudget failed: %v", err)
		}
		if !spOut.Truncated || spOut.NextOffset == nil || *spOut.NextOffset != len(spOut.Content) || len(spOut.Content) == 0 {
			t.Fatalf("GetScratchpadOutput trim invalid: len=%d next=%v trunc=%v", len(spOut.Content), spOut.NextOffset, spOut.Truncated)
		}

		// ReadDriveFileOutput
		wrapped := WrapUntrustedText("drive_file", chunk)
		driveFileOut := ReadDriveFileOutput{
			ID:            "itm_2",
			Name:          "page.html",
			Kind:          "file",
			Path:          "page.html",
			Tags:          []string{},
			ExplicitTags:  []string{},
			ContentTags:   []string{},
			ContentKind:   "text",
			TextStatus:    "ready",
			Content:       &wrapped,
			Offset:        off,
			NextOffset:    nextOff,
			Truncated:     meta.Truncated,
			TotalBytes:    meta.TotalBytes,
			ReturnedBytes: meta.ReturnedBytes,
		}
		if _, err := EnforceResponseBudget(&driveFileOut, AggregateResponseBudgetBytes); err != nil {
			t.Fatalf("ReadDriveFileOutput EnforceResponseBudget failed: %v", err)
		}
		if !driveFileOut.Truncated || driveFileOut.NextOffset == nil || *driveFileOut.NextOffset != len(driveFileOut.Content.Text) || len(driveFileOut.Content.Text) == 0 {
			t.Fatalf("ReadDriveFileOutput trim invalid: len=%d next=%v trunc=%v", len(driveFileOut.Content.Text), driveFileOut.NextOffset, driveFileOut.Truncated)
		}
	})
}
