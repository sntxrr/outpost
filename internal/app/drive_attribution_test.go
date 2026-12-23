package app_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mcp"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func driveTestSHA256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func issueMobileOAuthTokensWithMeta(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, deviceName string) oauthTestTokens {
	t.Helper()
	q := mobileOAuthAuthorization(mobileStoreRedirect, "workspace:read workspace:write offline_access")
	if deviceName != "" {
		q.Set("device_name", deviceName)
		q.Set("device_platform", "ios")
		q.Set("app_version", "1.0.0")
	}
	code, _ := approveMobileOAuthCode(t, ti, session, q)
	status, tokens := oauthPostWithHeaders(t, ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {auth.ClientIDMobile},
		"redirect_uri":  {mobileStoreRedirect},
		"code":          {code},
		"code_verifier": {oauthVerifier},
	}, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "1",
	})
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("outpost-mobile token exchange = (%d, %+v)", status, tokens)
	}
	return tokens
}

func issueDesktopOAuthTokensWithMeta(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, deviceName string) oauthTestTokens {
	t.Helper()
	form := oauthCode(t, ti, session, "workspace:read workspace:write offline_access")
	if deviceName != "" {
		form.Set("device_name", deviceName)
	}
	status, tokens := oauthPost(t, ti, "token", form)
	if status != http.StatusOK || tokens.Access == "" {
		t.Fatalf("outpost-desktop token exchange = (%d, %+v)", status, tokens)
	}
	if deviceName != "" {
		// Desktop OAuth families carry device_name when stored on oauth_families.
		if _, err := ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE oauth_families SET device_name = ? WHERE client_id = ?`,
			deviceName, auth.ClientIDDesktop,
		); err != nil {
			t.Fatalf("set desktop oauth_families.device_name: %v", err)
		}
	}
	return tokens
}

func doRawDriveReq(t *testing.T, ti *testutil.TestInstance, method, endpoint string, body []byte, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	var r io.Reader
	if body != nil {
		r = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, ti.URL+endpoint, r)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, endpoint, err)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("do request %s %s: %v", method, endpoint, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response %s %s: %v", method, endpoint, err)
	}
	return resp, raw
}

func uploadSimpleDriveFile(t *testing.T, ti *testutil.TestInstance, parentID, name string, data []byte, cookie *http.Cookie, extraHeaders map[string]string) drive.UploadResult {
	t.Helper()
	q := url.Values{"name": {name}}
	if parentID != "" {
		q.Set("parent_id", parentID)
	}
	hdrs := map[string]string{"Content-Type": "application/octet-stream"}
	for k, v := range extraHeaders {
		hdrs[k] = v
	}
	res, raw := doRawDriveReq(t, ti, http.MethodPost, driveUploadPath+"?"+q.Encode(), data, cookie, hdrs)
	wantStatus := http.StatusCreated
	if extraHeaders["If-Match"] != "" {
		wantStatus = http.StatusOK
	}
	assertAccountStatus(t, res, raw, wantStatus, "")
	return decodeIsolation[drive.UploadResult](t, raw)
}

func uploadTUSDriveFile(t *testing.T, ti *testutil.TestInstance, parentID, name string, chunks [][]byte, cookie *http.Cookie, extraHeaders map[string]string) string {
	t.Helper()
	var total int64
	for _, c := range chunks {
		total += int64(len(c))
	}
	metaParts := []string{"filename " + base64.StdEncoding.EncodeToString([]byte(name))}
	if parentID != "" {
		metaParts = append(metaParts, "parent_id "+base64.StdEncoding.EncodeToString([]byte(parentID)))
	}
	createHdrs := map[string]string{
		"Tus-Resumable":   "1.0.0",
		"Upload-Length":   strconv.FormatInt(total, 10),
		"Upload-Metadata": strings.Join(metaParts, ","),
	}
	for k, v := range extraHeaders {
		createHdrs[k] = v
	}
	res, raw := doRawDriveReq(t, ti, http.MethodPost, tusUploadsPath, nil, cookie, createHdrs)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	loc := res.Header.Get("Location")
	if loc == "" {
		t.Fatalf("tus POST missing Location header")
	}

	var offset int64
	var itemID string
	for _, chunk := range chunks {
		patchHdrs := map[string]string{
			"Tus-Resumable": "1.0.0",
			"Content-Type":  "application/offset+octet-stream",
			"Upload-Offset": strconv.FormatInt(offset, 10),
		}
		for k, v := range extraHeaders {
			patchHdrs[k] = v
		}
		pres, praw := doRawDriveReq(t, ti, http.MethodPatch, loc, chunk, cookie, patchHdrs)
		assertAccountStatus(t, pres, praw, http.StatusNoContent, "")
		offset += int64(len(chunk))
		if id := pres.Header.Get("X-Outpost-Item-Id"); id != "" {
			itemID = id
		}
	}
	if itemID == "" {
		t.Fatalf("tus final PATCH missing X-Outpost-Item-Id header")
	}
	return itemID
}

func getDriveItemHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, itemID string) drive.Item {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, driveItemsPath+"/"+itemID, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[drive.Item](t, raw)
}

func assertDriveItemHashAndAttribution(t *testing.T, label string, item drive.Item, wantSHA, wantSource, wantDevice string) {
	t.Helper()
	if item.ContentSHA256 != wantSHA {
		t.Fatalf("%s: content_sha256 = %q, want %q", label, item.ContentSHA256, wantSHA)
	}
	if item.LastModifiedSource != wantSource {
		t.Fatalf("%s: last_modified_source = %q, want %q", label, item.LastModifiedSource, wantSource)
	}
	if item.LastModifiedDeviceName != wantDevice {
		t.Fatalf("%s: last_modified_device_name = %q, want %q", label, item.LastModifiedDeviceName, wantDevice)
	}
}

func TestDriveContentSHA256AndAttributionAcrossAllWriters(t *testing.T) {
	t.Parallel()

	m := setupMCPTestFixture(t, fullMCPPermissions(), fullMCPPermissions())
	ti := m.ti
	cookie := m.aliceCookie

	driveTokens, _ := issueDriveOAuthTokensWithMeta(t, ti, cookie, driveIPv4Redirect, "drive:read drive:write offline_access", "Linux ThinkPad", "linux", "0.1.0")
	mobileTokens := issueMobileOAuthTokensWithMeta(t, ti, cookie, "Maya's iPhone")
	desktopTokens := issueDesktopOAuthTokensWithMeta(t, ti, cookie, "Studio Mac")

	driveHdrs := driveBearerHeaders(driveTokens.Access)
	mobileHdrs := map[string]string{
		"Authorization":                      "Bearer " + mobileTokens.Access,
		httpapi.HeaderMobileProtocolRevision: "1",
	}
	desktopHdrs := bearer(desktopTokens.Access)
	chromeHdrs := sameOriginHeaders(ti)
	chromeHdrs["User-Agent"] = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	safariHdrs := sameOriginHeaders(ti)
	safariHdrs["User-Agent"] = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15"
	firefoxHdrs := sameOriginHeaders(ti)
	firefoxHdrs["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0"

	// 1. Folder creation (web -> Chrome on Linux; folders omit content_sha256).
	res, raw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "Projects"}, cookie, chromeHdrs)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	projects := decodeIsolation[drive.Item](t, raw)
	assertDriveItemHashAndAttribution(t, "folder create (web)", projects, "", drive.ModifiedSourceWeb, "Chrome on Linux")
	var rawFolderMap map[string]any
	if err := json.Unmarshal(raw, &rawFolderMap); err != nil {
		t.Fatal(err)
	}
	if _, exists := rawFolderMap["content_sha256"]; exists {
		t.Fatalf("folder response unexpectedly included content_sha256: %s", raw)
	}

	destFolderRes, destFolderRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "Archive"}, nil, driveHdrs)
	assertAccountStatus(t, destFolderRes, destFolderRaw, http.StatusCreated, "")
	archiveFolder := decodeIsolation[drive.Item](t, destFolderRaw)
	assertDriveItemHashAndAttribution(t, "folder create (drive)", archiveFolder, "", drive.ModifiedSourceDrive, "Linux ThinkPad")

	// 2. Simple upload (drive) and If-Match replace (mobile).
	v1 := []byte("hello drive upload v1")
	uploaded := uploadSimpleDriveFile(t, ti, projects.ID, "spec.txt", v1, nil, driveHdrs)
	assertDriveItemHashAndAttribution(t, "simple upload (drive)", uploaded.Item, driveTestSHA256Hex(v1), drive.ModifiedSourceDrive, "Linux ThinkPad")
	listed := listDrive(t, ti, cookie, "?parent_id="+projects.ID)
	assertDriveItemHashAndAttribution(t, "list after upload", driveItemNamed(t, listed.Items, "spec.txt"), driveTestSHA256Hex(v1), drive.ModifiedSourceDrive, "Linux ThinkPad")

	v2 := []byte("updated from mobile app v2")
	replaceHdrs := map[string]string{
		"Authorization":                      mobileHdrs["Authorization"],
		httpapi.HeaderMobileProtocolRevision: "1",
		"If-Match":                           uploaded.ETag,
	}
	replaced := uploadSimpleDriveFile(t, ti, projects.ID, "spec.txt", v2, nil, replaceHdrs)
	assertDriveItemHashAndAttribution(t, "simple replace (mobile)", replaced.Item, driveTestSHA256Hex(v2), drive.ModifiedSourceMobile, "Maya's iPhone")

	// 3. Multi-chunk tus resumable upload (drive).
	tusPart1 := []byte("first chunk of tus file - ")
	tusPart2 := []byte("second chunk completes upload")
	tusFull := append(slices.Clone(tusPart1), tusPart2...)
	tusItemID := uploadTUSDriveFile(t, ti, projects.ID, "resumable.bin", [][]byte{tusPart1, tusPart2}, nil, driveHdrs)
	tusItem := getDriveItemHTTP(t, ti, cookie, tusItemID)
	assertDriveItemHashAndAttribution(t, "tus upload (drive)", tusItem, driveTestSHA256Hex(tusFull), drive.ModifiedSourceDrive, "Linux ThinkPad")

	// 4. Copy (desktop).
	copyRes, copyRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": archiveFolder.ID,
		"item_ids":       []string{tusItemID},
		"operation":      "copy",
	}, nil, desktopHdrs)
	assertAccountStatus(t, copyRes, copyRaw, http.StatusOK, "")
	copied := decodeIsolation[drive.TransferResult](t, copyRaw)
	if len(copied.Items) != 1 {
		t.Fatalf("copy returned %d items, want 1", len(copied.Items))
	}
	assertDriveItemHashAndAttribution(t, "copy (desktop)", copied.Items[0], driveTestSHA256Hex(tusFull), drive.ModifiedSourceDesktop, "Studio Mac")

	// 5. Rename (web -> Safari on Mac).
	renRes, renRaw := doJSONReq(t, ti, http.MethodPatch, driveItemsPath+"/"+copied.Items[0].ID, map[string]any{
		"name": "resumable-renamed.bin",
	}, cookie, safariHdrs)
	assertAccountStatus(t, renRes, renRaw, http.StatusOK, "")
	renamed := decodeIsolation[drive.RenameResult](t, renRaw)
	assertDriveItemHashAndAttribution(t, "rename (web)", renamed.Item, driveTestSHA256Hex(tusFull), drive.ModifiedSourceWeb, "Safari on Mac")

	// 6. Move (drive -> Linux ThinkPad).
	moveRes, moveRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": projects.ID,
		"item_ids":       []string{renamed.Item.ID},
		"operation":      "move",
	}, nil, driveHdrs)
	assertAccountStatus(t, moveRes, moveRaw, http.StatusOK, "")
	moved := decodeIsolation[drive.TransferResult](t, moveRaw)
	assertDriveItemHashAndAttribution(t, "move (drive)", moved.Items[0], driveTestSHA256Hex(tusFull), drive.ModifiedSourceDrive, "Linux ThinkPad")

	// 7. Trash and Restore (web -> Firefox on Windows).
	trashRes, trashRaw := doJSONReq(t, ti, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{moved.Items[0].ID},
	}, cookie, firefoxHdrs)
	assertAccountStatus(t, trashRes, trashRaw, http.StatusNoContent, "")
	restoreRes, restoreRaw := doJSONReq(t, ti, http.MethodPost, driveTrashPath+"/"+moved.Items[0].ID+"/restore", nil, cookie, firefoxHdrs)
	assertAccountStatus(t, restoreRes, restoreRaw, http.StatusOK, "")
	restored := decodeIsolation[drive.RestoreResult](t, restoreRaw)
	assertDriveItemHashAndAttribution(t, "restore (web)", restored.Item, driveTestSHA256Hex(tusFull), drive.ModifiedSourceWeb, "Firefox on Windows")

	// 7b. Folder copy & folder move with children: root gets caller attribution,
	// moved child preserves its content attribution & verified SHA-256, copied child
	// gets copier attribution & verified SHA-256.
	bundleRes, bundleRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"parent_id": projects.ID,
		"name":      "Bundle",
	}, nil, driveHdrs)
	assertAccountStatus(t, bundleRes, bundleRaw, http.StatusCreated, "")
	bundleFolder := decodeIsolation[drive.Item](t, bundleRaw)
	childBytes := []byte("child file bytes inside bundle")
	bundleChild := uploadSimpleDriveFile(t, ti, bundleFolder.ID, "child.txt", childBytes, nil, mobileHdrs)
	assertDriveItemHashAndAttribution(t, "bundle child upload (mobile)", bundleChild.Item, driveTestSHA256Hex(childBytes), drive.ModifiedSourceMobile, "Maya's iPhone")

	copyFolderRes, copyFolderRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": archiveFolder.ID,
		"item_ids":       []string{bundleFolder.ID},
		"operation":      "copy",
	}, nil, desktopHdrs)
	assertAccountStatus(t, copyFolderRes, copyFolderRaw, http.StatusOK, "")
	copiedFolder := decodeIsolation[drive.TransferResult](t, copyFolderRaw).Items[0]
	assertDriveItemHashAndAttribution(t, "folder copy root (desktop)", copiedFolder, "", drive.ModifiedSourceDesktop, "Studio Mac")
	copiedChild := driveItemNamed(t, listDrive(t, ti, cookie, "?parent_id="+copiedFolder.ID).Items, "child.txt")
	assertDriveItemHashAndAttribution(t, "folder copy child (desktop)", copiedChild, driveTestSHA256Hex(childBytes), drive.ModifiedSourceDesktop, "Studio Mac")

	moveFolderRes, moveFolderRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": archiveFolder.ID,
		"item_ids":       []string{bundleFolder.ID},
		"operation":      "move",
	}, cookie, safariHdrs)
	// Archive already has Bundle from the copy above, so move into root instead.
	if moveFolderRes.StatusCode == http.StatusConflict {
		moveFolderRes, moveFolderRaw = doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
			"destination_id": "",
			"item_ids":       []string{bundleFolder.ID},
			"operation":      "move",
		}, cookie, safariHdrs)
	}
	assertAccountStatus(t, moveFolderRes, moveFolderRaw, http.StatusOK, "")
	movedFolder := decodeIsolation[drive.TransferResult](t, moveFolderRaw).Items[0]
	assertDriveItemHashAndAttribution(t, "folder move root (web)", movedFolder, "", drive.ModifiedSourceWeb, "Safari on Mac")
	movedChild := getDriveItemHTTP(t, ti, cookie, bundleChild.Item.ID)
	assertDriveItemHashAndAttribution(t, "folder move child preserves content attribution", movedChild, driveTestSHA256Hex(childBytes), drive.ModifiedSourceMobile, "Maya's iPhone")

	// 8. Notes: template create (web), save content (mobile), rename + automatic internal server link rewrite, batch read, scratchpad.
	notesFolder := driveItemNamed(t, listDrive(t, ti, cookie, "").Items, "Notes")
	tplFolderRes, tplFolderRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"parent_id": notesFolder.ID,
		"name":      "Templates",
	}, cookie, chromeHdrs)
	assertAccountStatus(t, tplFolderRes, tplFolderRaw, http.StatusCreated, "")
	tplFolder := decodeIsolation[drive.Item](t, tplFolderRaw)
	prefRes, prefRaw := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
	assertAccountStatus(t, prefRes, prefRaw, http.StatusOK, "")
	patchPrefHdrs := sameOriginHeaders(ti)
	patchPrefHdrs["If-Match"] = prefRes.Header.Get("ETag")
	patchPrefRes, patchPrefRaw := doJSONReq(t, ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"notes_templates_folder_id": tplFolder.ID,
	}, cookie, patchPrefHdrs)
	assertAccountStatus(t, patchPrefRes, patchPrefRaw, http.StatusOK, "")

	tplNoteRes, tplNoteRaw := doJSONReq(t, ti, http.MethodPost, notesBasePath, map[string]any{
		"parent_id": tplFolder.ID,
		"name":      "Daily.md",
		"content":   "# {{title}}\nTemplate body\n",
	}, cookie, chromeHdrs)
	assertAccountStatus(t, tplNoteRes, tplNoteRaw, http.StatusCreated, "")
	tplNote := decodeIsolation[drive.NoteDocument](t, tplNoteRaw)

	fromTplRes, fromTplRaw := doJSONReq(t, ti, http.MethodPost, notesBasePath, map[string]any{
		"name":        "Target Note.md",
		"template_id": tplNote.ID,
	}, cookie, chromeHdrs)
	assertAccountStatus(t, fromTplRes, fromTplRaw, http.StatusCreated, "")
	targetNote := decodeIsolation[drive.NoteDocument](t, fromTplRaw)
	assertDriveItemHashAndAttribution(t, "note create from template (web)", getDriveItemHTTP(t, ti, cookie, targetNote.ID),
		driveTestSHA256Hex([]byte(targetNote.Content)), drive.ModifiedSourceWeb, "Chrome on Linux")

	// Save note content from mobile.
	updatedNoteBody := "# Target Note\nEdited from mobile\n"
	saveNoteHdrs := map[string]string{
		"Authorization":                      mobileHdrs["Authorization"],
		httpapi.HeaderMobileProtocolRevision: "1",
		"If-Match":                           targetNote.ETag,
	}
	saveNoteRes, saveNoteRaw := doJSONReq(t, ti, http.MethodPut, notesBasePath+"/"+targetNote.ID, map[string]any{
		"content": updatedNoteBody,
	}, nil, saveNoteHdrs)
	assertAccountStatus(t, saveNoteRes, saveNoteRaw, http.StatusOK, "")
	savedNote := decodeIsolation[drive.NoteSaveResult](t, saveNoteRaw)
	assertDriveItemHashAndAttribution(t, "note save (mobile)", getDriveItemHTTP(t, ti, cookie, targetNote.ID),
		driveTestSHA256Hex([]byte(updatedNoteBody)), drive.ModifiedSourceMobile, "Maya's iPhone")

	// Create linking note referencing [[Target Note]], then rename Target Note so
	// Outpost's internal server link rewrite updates the linking note.
	linkerBody := "[[Target Note]]\n"
	linkerRes, linkerRaw := doJSONReq(t, ti, http.MethodPost, notesBasePath, map[string]any{
		"name":    "Linker.md",
		"content": linkerBody,
	}, cookie, chromeHdrs)
	assertAccountStatus(t, linkerRes, linkerRaw, http.StatusCreated, "")
	linkerNote := decodeIsolation[drive.NoteDocument](t, linkerRaw)
	assertDriveItemHashAndAttribution(t, "linker note create (web)", getDriveItemHTTP(t, ti, cookie, linkerNote.ID),
		driveTestSHA256Hex([]byte(linkerBody)), drive.ModifiedSourceWeb, "Chrome on Linux")

	renameNoteHdrs := sameOriginHeaders(ti)
	renameNoteHdrs["User-Agent"] = safariHdrs["User-Agent"]
	renameNoteHdrs["If-Match"] = savedNote.ETag
	renNoteRes, renNoteRaw := doJSONReq(t, ti, http.MethodPatch, notesBasePath+"/"+targetNote.ID, map[string]any{
		"name": "Renamed Target.md",
	}, cookie, renameNoteHdrs)
	assertAccountStatus(t, renNoteRes, renNoteRaw, http.StatusOK, "")
	renNote := decodeIsolation[drive.NoteRenameResult](t, renNoteRaw)
	if renNote.LinkUpdates == nil || renNote.LinkUpdates.Updated != 1 {
		t.Fatalf("expected 1 automatic link rewrite on note rename, got %+v (raw=%s)", renNote.LinkUpdates, renNoteRaw)
	}
	assertDriveItemHashAndAttribution(t, "renamed target note (web)", getDriveItemHTTP(t, ti, cookie, targetNote.ID),
		driveTestSHA256Hex([]byte(updatedNoteBody)), drive.ModifiedSourceWeb, "Safari on Mac")

	rewrittenLinkerDocRes, rewrittenLinkerDocRaw := doJSONReq(t, ti, http.MethodGet, notesBasePath+"/"+linkerNote.ID, nil, cookie, nil)
	assertAccountStatus(t, rewrittenLinkerDocRes, rewrittenLinkerDocRaw, http.StatusOK, "")
	rewrittenLinkerDoc := decodeIsolation[drive.NoteDocument](t, rewrittenLinkerDocRaw)
	assertDriveItemHashAndAttribution(t, "auto-rewritten linking note (server)", getDriveItemHTTP(t, ti, cookie, linkerNote.ID),
		driveTestSHA256Hex([]byte(rewrittenLinkerDoc.Content)), drive.ModifiedSourceServer, "")

	// Notes batch read and Scratchpad writes succeed cleanly without corrupting Drive attribution.
	batchRes, batchRaw := doJSONReq(t, ti, http.MethodPost, notesBasePath+"/batch", map[string]any{
		"item_ids": []string{targetNote.ID, linkerNote.ID},
	}, cookie, chromeHdrs)
	assertAccountStatus(t, batchRes, batchRaw, http.StatusOK, "")
	padGetRes, padGetRaw := doJSONReq(t, ti, http.MethodGet, notesBasePath+"/scratchpad", nil, cookie, nil)
	assertAccountStatus(t, padGetRes, padGetRaw, http.StatusOK, "")
	padAppendHdrs := sameOriginHeaders(ti)
	padAppendHdrs["User-Agent"] = chromeHdrs["User-Agent"]
	padAppendHdrs["Idempotency-Key"] = uuid.NewString()
	padAppendRes, padAppendRaw := doJSONReq(t, ti, http.MethodPost, notesBasePath+"/scratchpad/append", map[string]any{
		"text": "Quick scratchpad line",
	}, cookie, padAppendHdrs)
	assertAccountStatus(t, padAppendRes, padAppendRaw, http.StatusOK, "")
	assertDriveItemHashAndAttribution(t, "linker note unchanged after batch+scratchpad", getDriveItemHTTP(t, ti, cookie, linkerNote.ID),
		driveTestSHA256Hex([]byte(rewrittenLinkerDoc.Content)), drive.ModifiedSourceServer, "")

	// 9. MCP writes (token label "Test Assistant" -> source="mcp", device_name="Test Assistant").
	var mcpFolder mcp.DriveItemWriteOutput
	m.client.CallToolInto(t, "create_drive_folder", map[string]any{
		"parent_id": projects.ID,
		"name":      "MCP Folder",
	}, &mcpFolder)
	assertDriveItemHashAndAttribution(t, "mcp folder create", getDriveItemHTTP(t, ti, cookie, mcpFolder.ID),
		"", drive.ModifiedSourceMCP, "Test Assistant")

	mcpFileBody := "written by MCP tool"
	var mcpFile mcp.DriveFileWriteOutput
	m.client.CallToolInto(t, "create_drive_text_file", map[string]any{
		"parent_id": mcpFolder.ID,
		"name":      "agent.txt",
		"content":   mcpFileBody,
	}, &mcpFile)
	assertDriveItemHashAndAttribution(t, "mcp text file create", getDriveItemHTTP(t, ti, cookie, mcpFile.ID),
		driveTestSHA256Hex([]byte(mcpFileBody)), drive.ModifiedSourceMCP, "Test Assistant")

	mcpNoteBody := "# Agent Note\nCreated via MCP\n"
	var mcpNote mcp.NoteWriteOutput
	m.client.CallToolInto(t, "create_note", map[string]any{
		"name":    "Agent Note.md",
		"content": mcpNoteBody,
	}, &mcpNote)
	assertDriveItemHashAndAttribution(t, "mcp note create", getDriveItemHTTP(t, ti, cookie, mcpNote.ID),
		driveTestSHA256Hex([]byte(mcpNoteBody)), drive.ModifiedSourceMCP, "Test Assistant")

	mcpUpdatedBody := "# Agent Note\nUpdated via MCP\n"
	var mcpUpdated mcp.NoteWriteOutput
	m.client.CallToolInto(t, "update_note", map[string]any{
		"id":      mcpNote.ID,
		"etag":    mcpNote.ETag,
		"content": mcpUpdatedBody,
	}, &mcpUpdated)
	assertDriveItemHashAndAttribution(t, "mcp note update", getDriveItemHTTP(t, ti, cookie, mcpNote.ID),
		driveTestSHA256Hex([]byte(mcpUpdatedBody)), drive.ModifiedSourceMCP, "Test Assistant")

	var mcpAppended mcp.NoteWriteOutput
	m.client.CallToolInto(t, "append_to_note", map[string]any{
		"id":   mcpNote.ID,
		"text": "- Appended by MCP",
	}, &mcpAppended)
	appendedDocRes, appendedDocRaw := doJSONReq(t, ti, http.MethodGet, notesBasePath+"/"+mcpNote.ID, nil, cookie, nil)
	assertAccountStatus(t, appendedDocRes, appendedDocRaw, http.StatusOK, "")
	appendedDoc := decodeIsolation[drive.NoteDocument](t, appendedDocRaw)
	assertDriveItemHashAndAttribution(t, "mcp note append", getDriveItemHTTP(t, ti, cookie, mcpNote.ID),
		driveTestSHA256Hex([]byte(appendedDoc.Content)), drive.ModifiedSourceMCP, "Test Assistant")

	var mcpMoved map[string]any
	m.client.CallToolInto(t, "move_or_rename_drive_item", map[string]any{
		"id":       mcpFile.ID,
		"new_name": "agent-moved.txt",
	}, &mcpMoved)
	assertDriveItemHashAndAttribution(t, "mcp rename drive file", getDriveItemHTTP(t, ti, cookie, mcpFile.ID),
		driveTestSHA256Hex([]byte(mcpFileBody)), drive.ModifiedSourceMCP, "Test Assistant")

	var mcpTrashed map[string]any
	m.client.CallToolInto(t, "trash_drive_item", map[string]any{"id": mcpFile.ID}, &mcpTrashed)
	var trashedSrc, trashedDev, trashedSHA sql.NullString
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT content_sha256, last_modified_source, last_modified_device_name FROM drive_items WHERE id = ?`, mcpFile.ID,
	).Scan(&trashedSHA, &trashedSrc, &trashedDev); err != nil {
		t.Fatalf("query mcp trashed item: %v", err)
	}
	if !trashedSHA.Valid || trashedSHA.String != driveTestSHA256Hex([]byte(mcpFileBody)) ||
		!trashedSrc.Valid || trashedSrc.String != drive.ModifiedSourceMCP ||
		!trashedDev.Valid || trashedDev.String != "Test Assistant" {
		t.Fatalf("mcp trash_drive_item DB row = (sha=%+v, src=%+v, dev=%+v)", trashedSHA, trashedSrc, trashedDev)
	}

	// 10. Internal server write (no principal in ctx -> source="server", device_name omitted).
	serverBytes := []byte("internal server artifact")
	serverItem, err := ti.Instance.Drive().CreateFile(context.Background(), m.alice.WorkspaceID, projects.ID, "server.txt", bytes.NewReader(serverBytes))
	if err != nil {
		t.Fatalf("internal CreateFile: %v", err)
	}
	assertDriveItemHashAndAttribution(t, "internal server CreateFile", serverItem, driveTestSHA256Hex(serverBytes), drive.ModifiedSourceServer, "")
}

func TestDriveExternalOverwriteUpdatesHashAndAttributionLocalDisk(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)
	ti := f.ti
	root := ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	checked := waitDriveWatch(t, ti, f.aliceCookie, "watch", "ready", time.Time{})

	driveTokens, _ := issueDriveOAuthTokensWithMeta(t, ti, f.aliceCookie, driveIPv4Redirect, "drive:read drive:write offline_access", "Linux ThinkPad", "linux", "0.1.0")
	driveHdrs := driveBearerHeaders(driveTokens.Access)

	v1 := []byte("initial uploaded content from outpost-drive")
	uploaded := uploadSimpleDriveFile(t, ti, "", "watched.txt", v1, nil, driveHdrs)
	assertDriveItemHashAndAttribution(t, "initial upload", uploaded.Item, driveTestSHA256Hex(v1), drive.ModifiedSourceDrive, "Linux ThinkPad")

	// Wait for the watcher sweep covering our own upload echo and confirm it
	// preserves the Outpost Drive attribution and SHA-256.
	waitDriveWatch(t, ti, f.aliceCookie, "watch", "ready", *checked.LastChecked)
	afterEcho := getDriveItemHTTP(t, ti, f.aliceCookie, uploaded.Item.ID)
	assertDriveItemHashAndAttribution(t, "after watcher echo", afterEcho, driveTestSHA256Hex(v1), drive.ModifiedSourceDrive, "Linux ThinkPad")

	// Open SSE stream before externally overwriting the file on Local Disk (zero time.Sleep).
	since := apiclient.LatestWorkspaceChange(t, ti, f.alice.WorkspaceID)
	streamCtx, cancel := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancel()
	stream := apiclient.OpenWorkspaceStream(t, streamCtx, ti, f.aliceCookie, nil, since)

	v2 := []byte("externally modified bytes on local disk - longer payload")
	apiclient.WriteFixtureFile(t, filepath.Join(root, "watched.txt"), v2)

	for {
		ev := apiclient.ReadWorkspaceEvent(t, stream)
		if ev.ResourceID == uploaded.Item.ID && ev.Op == "upsert" {
			break
		}
	}

	afterExternal := getDriveItemHTTP(t, ti, f.aliceCookie, uploaded.Item.ID)
	assertDriveItemHashAndAttribution(t, "after local disk external overwrite", afterExternal, driveTestSHA256Hex(v2), drive.ModifiedSourceExternal, "")

	// Verify DB row has NULL last_modified_device_name and exact updated content_sha256.
	var sha, dev, src sql.NullString
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT content_sha256, last_modified_device_name, last_modified_source FROM drive_items WHERE id = ?`,
		uploaded.Item.ID,
	).Scan(&sha, &dev, &src); err != nil {
		t.Fatalf("query drive_items: %v", err)
	}
	if !sha.Valid || sha.String != driveTestSHA256Hex(v2) || dev.Valid || !src.Valid || src.String != drive.ModifiedSourceExternal {
		t.Fatalf("DB after local external edit = (sha=%+v, dev=%+v, src=%+v)", sha, dev, src)
	}

	// Brand-new externally created file on Local Disk gets verified SHA-256 and source="external".
	extNewBytes := []byte("brand new external file")
	apiclient.WriteFixtureFile(t, filepath.Join(root, "external-new.txt"), extNewBytes)
	var newItemID string
	for {
		ev := apiclient.ReadWorkspaceEvent(t, stream)
		if ev.Op == "upsert" && ev.ResourceID != uploaded.Item.ID {
			newItemID = ev.ResourceID
			break
		}
	}
	extNewItem := getDriveItemHTTP(t, ti, f.aliceCookie, newItemID)
	assertDriveItemHashAndAttribution(t, "new external local file", extNewItem, driveTestSHA256Hex(extNewBytes), drive.ModifiedSourceExternal, "")
}

func TestDriveS3ContentSHA256AttributionAndExternalOverwrite(t *testing.T) {
	t.Parallel()

	s3 := fakes3.New(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, "drive-sha256-bucket")
	f := newSingleUserFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_STORAGE_BACKEND":              "s3",
			"OUTPOST_STORAGE_S3_ENDPOINT":          s3.URL(),
			"OUTPOST_STORAGE_S3_BUCKET":            "drive-sha256-bucket",
			"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     s3TestAccessKey,
			"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": s3TestSecretKey,
		}),
		testutil.WithS3HTTPClient(s3.Client()),
		testutil.WithJobBaseBackoff(time.Second),
	)
	ti := f.ti
	cookie := f.aliceCookie

	// Wait for S3 starter seed job so Notes/ is indexed and storage is idle.
	eventuallyDrive(t, "S3 Notes folder indexed", func() bool {
		res, raw := doJSONReq(t, ti, http.MethodGet, driveItemsPath, nil, cookie, nil)
		if res.StatusCode != http.StatusOK {
			return false
		}
		items := decodeIsolation[drive.Listing](t, raw).Items
		return len(items) == 1 && items[0].Name == "Notes" && items[0].Kind == "folder"
	})
	eventuallyDrive(t, "S3 seed job succeeded", func() bool {
		var status string
		err := ti.DB.Reader().QueryRowContext(t.Context(), `
			SELECT status FROM jobs WHERE workspace_id = ? AND kind = 'drive.s3_seed'
			ORDER BY created_at DESC, id DESC LIMIT 1
		`, f.alice.WorkspaceID).Scan(&status)
		return err == nil && status == "succeeded"
	})

	driveTokens, _ := issueDriveOAuthTokensWithMeta(t, ti, cookie, driveIPv4Redirect, "drive:read drive:write offline_access", "Linux ThinkPad", "linux", "0.1.0")
	mobileTokens := issueMobileOAuthTokensWithMeta(t, ti, cookie, "Maya's iPhone")
	driveHdrs := driveBearerHeaders(driveTokens.Access)
	mobileHdrs := map[string]string{
		"Authorization":                      "Bearer " + mobileTokens.Access,
		httpapi.HeaderMobileProtocolRevision: "1",
	}
	chromeHdrs := sameOriginHeaders(ti)
	chromeHdrs["User-Agent"] = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

	// 1. Simple upload on S3 computes verified SHA-256 (distinct from S3 etag: content_hash).
	v1 := []byte("s3 simple upload v1 payload")
	uploaded := uploadSimpleDriveFile(t, ti, "", "s3-doc.txt", v1, nil, driveHdrs)
	assertDriveItemHashAndAttribution(t, "S3 simple upload", uploaded.Item, driveTestSHA256Hex(v1), drive.ModifiedSourceDrive, "Linux ThinkPad")

	var contentHash string
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT content_hash FROM drive_items WHERE id = ?`, uploaded.Item.ID,
	).Scan(&contentHash); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(contentHash, "etag:") {
		t.Fatalf("expected S3 content_hash to retain etag: prefix, got %q", contentHash)
	}

	// 2. tus multi-chunk upload on S3 computes verified SHA-256 before committing to S3.
	tusA := []byte("s3 tus chunk A - ")
	tusB := []byte("s3 tus chunk B")
	tusFull := append(slices.Clone(tusA), tusB...)
	tusID := uploadTUSDriveFile(t, ti, "", "s3-tus.bin", [][]byte{tusA, tusB}, nil, mobileHdrs)
	tusItem := getDriveItemHTTP(t, ti, cookie, tusID)
	assertDriveItemHashAndAttribution(t, "S3 tus upload", tusItem, driveTestSHA256Hex(tusFull), drive.ModifiedSourceMobile, "Maya's iPhone")

	// 3. S3 Copy job snapshots caller attribution and populates verified content_sha256.
	destRes, destRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "S3Dest"}, cookie, chromeHdrs)
	assertAccountStatus(t, destRes, destRaw, http.StatusCreated, "")
	destFolder := decodeIsolation[drive.Item](t, destRaw)
	assertDriveItemHashAndAttribution(t, "S3 folder create", destFolder, "", drive.ModifiedSourceWeb, "Chrome on Linux")

	copyRes, copyRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": destFolder.ID,
		"item_ids":       []string{tusID},
		"operation":      "copy",
	}, nil, driveHdrs)
	assertAccountStatus(t, copyRes, copyRaw, http.StatusAccepted, "")
	var jobAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(copyRaw, &jobAccepted); err != nil || jobAccepted.JobID == "" {
		t.Fatalf("S3 copy response = %s, want job_id", copyRaw)
	}
	if job := waitForS3JobTerminal(t, ti, cookie, jobAccepted.JobID); job.Status != "succeeded" {
		t.Fatalf("S3 copy job = %+v, want succeeded", job)
	}
	copiedItem := driveItemNamed(t, listDrive(t, ti, cookie, "?parent_id="+destFolder.ID).Items, "s3-tus.bin")
	assertDriveItemHashAndAttribution(t, "S3 copy job", copiedItem, driveTestSHA256Hex(tusFull), drive.ModifiedSourceDrive, "Linux ThinkPad")

	// 4. S3 Rename, Move, Trash, Restore jobs snapshot caller attribution and preserve verified content_sha256.
	renRes, renRaw := doJSONReq(t, ti, http.MethodPatch, driveItemsPath+"/"+copiedItem.ID, map[string]any{
		"name": "s3-tus-renamed.bin",
	}, cookie, chromeHdrs)
	assertAccountStatus(t, renRes, renRaw, http.StatusAccepted, "")
	if err := json.Unmarshal(renRaw, &jobAccepted); err != nil || jobAccepted.JobID == "" {
		t.Fatalf("S3 rename response = %s, want job_id", renRaw)
	}
	if job := waitForS3JobTerminal(t, ti, cookie, jobAccepted.JobID); job.Status != "succeeded" {
		t.Fatalf("S3 rename job = %+v, want succeeded", job)
	}
	renamedItem := getDriveItemHTTP(t, ti, cookie, copiedItem.ID)
	assertDriveItemHashAndAttribution(t, "S3 rename job", renamedItem, driveTestSHA256Hex(tusFull), drive.ModifiedSourceWeb, "Chrome on Linux")

	s3MoveDestRes, s3MoveDestRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "S3Moved"}, nil, driveHdrs)
	assertAccountStatus(t, s3MoveDestRes, s3MoveDestRaw, http.StatusCreated, "")
	s3MoveDest := decodeIsolation[drive.Item](t, s3MoveDestRaw)

	moveJobRes, moveJobRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": s3MoveDest.ID,
		"item_ids":       []string{copiedItem.ID},
		"operation":      "move",
	}, nil, mobileHdrs)
	assertAccountStatus(t, moveJobRes, moveJobRaw, http.StatusAccepted, "")
	if err := json.Unmarshal(moveJobRaw, &jobAccepted); err != nil || jobAccepted.JobID == "" {
		t.Fatalf("S3 move response = %s, want job_id", moveJobRaw)
	}
	if job := waitForS3JobTerminal(t, ti, cookie, jobAccepted.JobID); job.Status != "succeeded" {
		t.Fatalf("S3 move job = %+v, want succeeded", job)
	}
	assertDriveItemHashAndAttribution(t, "S3 move job", getDriveItemHTTP(t, ti, cookie, copiedItem.ID), driveTestSHA256Hex(tusFull), drive.ModifiedSourceMobile, "Maya's iPhone")

	trashJobRes, trashJobRaw := doJSONReq(t, ti, http.MethodPost, driveTrashPath, map[string]any{
		"item_ids": []string{copiedItem.ID},
	}, nil, driveHdrs)
	assertAccountStatus(t, trashJobRes, trashJobRaw, http.StatusAccepted, "")
	if err := json.Unmarshal(trashJobRaw, &jobAccepted); err != nil || jobAccepted.JobID == "" {
		t.Fatalf("S3 trash response = %s, want job_id", trashJobRaw)
	}
	if job := waitForS3JobTerminal(t, ti, cookie, jobAccepted.JobID); job.Status != "succeeded" {
		t.Fatalf("S3 trash job = %+v, want succeeded", job)
	}
	restoreJobRes, restoreJobRaw := doJSONReq(t, ti, http.MethodPost, driveTrashPath+"/"+copiedItem.ID+"/restore", nil, cookie, chromeHdrs)
	assertAccountStatus(t, restoreJobRes, restoreJobRaw, http.StatusAccepted, "")
	if err := json.Unmarshal(restoreJobRaw, &jobAccepted); err != nil || jobAccepted.JobID == "" {
		t.Fatalf("S3 restore response = %s, want job_id", restoreJobRaw)
	}
	if job := waitForS3JobTerminal(t, ti, cookie, jobAccepted.JobID); job.Status != "succeeded" {
		t.Fatalf("S3 restore job = %+v, want succeeded", job)
	}
	assertDriveItemHashAndAttribution(t, "S3 restore job", getDriveItemHTTP(t, ti, cookie, copiedItem.ID), driveTestSHA256Hex(tusFull), drive.ModifiedSourceWeb, "Chrome on Linux")

	// 4b. S3 Notes save, rename, and automatic S3 Note link rewrite (server attribution).
	s3Note1Res, s3Note1Raw := doJSONReq(t, ti, http.MethodPost, notesBasePath, map[string]any{
		"name":    "S3Target.md",
		"content": "# S3 Target\n",
	}, nil, mobileHdrs)
	assertAccountStatus(t, s3Note1Res, s3Note1Raw, http.StatusCreated, "")
	s3Note1 := decodeIsolation[drive.NoteDocument](t, s3Note1Raw)
	s3Note1Updated := "# S3 Target\nUpdated body on S3\n"
	s3SaveHdrs := map[string]string{
		"Authorization":                      mobileHdrs["Authorization"],
		httpapi.HeaderMobileProtocolRevision: "1",
		"If-Match":                           s3Note1.ETag,
	}
	s3SaveRes, s3SaveRaw := doJSONReq(t, ti, http.MethodPut, notesBasePath+"/"+s3Note1.ID, map[string]any{
		"content": s3Note1Updated,
	}, nil, s3SaveHdrs)
	assertAccountStatus(t, s3SaveRes, s3SaveRaw, http.StatusOK, "")
	s3Saved := decodeIsolation[drive.NoteSaveResult](t, s3SaveRaw)
	assertDriveItemHashAndAttribution(t, "S3 note save", getDriveItemHTTP(t, ti, cookie, s3Note1.ID),
		driveTestSHA256Hex([]byte(s3Note1Updated)), drive.ModifiedSourceMobile, "Maya's iPhone")

	s3LinkerRes, s3LinkerRaw := doJSONReq(t, ti, http.MethodPost, notesBasePath, map[string]any{
		"name":    "S3Linker.md",
		"content": "[[S3Target]]\n",
	}, cookie, chromeHdrs)
	assertAccountStatus(t, s3LinkerRes, s3LinkerRaw, http.StatusCreated, "")
	s3Linker := decodeIsolation[drive.NoteDocument](t, s3LinkerRaw)

	s3NoteRenHdrs := sameOriginHeaders(ti)
	s3NoteRenHdrs["User-Agent"] = chromeHdrs["User-Agent"]
	s3NoteRenHdrs["If-Match"] = s3Saved.ETag
	s3NoteRenRes, s3NoteRenRaw := doJSONReq(t, ti, http.MethodPatch, notesBasePath+"/"+s3Note1.ID, map[string]any{
		"name": "S3TargetRenamed.md",
	}, cookie, s3NoteRenHdrs)
	assertAccountStatus(t, s3NoteRenRes, s3NoteRenRaw, http.StatusOK, "")
	s3NoteRen := decodeIsolation[drive.NoteRenameResult](t, s3NoteRenRaw)
	if s3NoteRen.LinkUpdates == nil || s3NoteRen.LinkUpdates.Updated != 1 {
		t.Fatalf("expected 1 automatic S3 link rewrite, got %+v", s3NoteRen.LinkUpdates)
	}
	assertDriveItemHashAndAttribution(t, "S3 note rename", getDriveItemHTTP(t, ti, cookie, s3Note1.ID),
		driveTestSHA256Hex([]byte(s3Note1Updated)), drive.ModifiedSourceWeb, "Chrome on Linux")
	s3LinkerAfterRes, s3LinkerAfterRaw := doJSONReq(t, ti, http.MethodGet, notesBasePath+"/"+s3Linker.ID, nil, cookie, nil)
	assertAccountStatus(t, s3LinkerAfterRes, s3LinkerAfterRaw, http.StatusOK, "")
	s3LinkerAfter := decodeIsolation[drive.NoteDocument](t, s3LinkerAfterRaw)
	assertDriveItemHashAndAttribution(t, "S3 auto-rewritten linking note (server)", getDriveItemHTTP(t, ti, cookie, s3Linker.ID),
		driveTestSHA256Hex([]byte(s3LinkerAfter.Content)), drive.ModifiedSourceServer, "")

	// 4c. S3 copy job retry: fail on the second object after the first is already
	// published on S3 without a checkpoint, then clear the fault and retry. The
	// adopted first object MUST still receive its verified content_sha256.
	var storageSlug string
	if err := ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT u.storage_slug FROM workspaces w JOIN users u ON u.id = w.user_id WHERE w.id = ?`,
		f.alice.WorkspaceID,
	).Scan(&storageSlug); err != nil {
		t.Fatal(err)
	}
	s3Prefix := config.S3WorkspacePrefix("", storageSlug)

	retryFolderRes, retryFolderRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "RetrySrc"}, nil, driveHdrs)
	assertAccountStatus(t, retryFolderRes, retryFolderRaw, http.StatusCreated, "")
	retrySrc := decodeIsolation[drive.Item](t, retryFolderRaw)
	retryA := []byte("first object copied before crash")
	retryB := []byte("second object fails first attempt")
	uploadSimpleDriveFile(t, ti, retrySrc.ID, "a.txt", retryA, nil, driveHdrs)
	uploadSimpleDriveFile(t, ti, retrySrc.ID, "b.txt", retryB, nil, driveHdrs)

	failKey := s3Prefix + "/S3Dest/RetrySrc/b.txt"
	s3.FailWrite(http.MethodPut, failKey, http.StatusServiceUnavailable)
	retryCopyRes, retryCopyRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/transfer", map[string]any{
		"destination_id": destFolder.ID,
		"item_ids":       []string{retrySrc.ID},
		"operation":      "copy",
	}, nil, driveHdrs)
	assertAccountStatus(t, retryCopyRes, retryCopyRaw, http.StatusAccepted, "")
	var retryJobAccepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(retryCopyRaw, &retryJobAccepted); err != nil || retryJobAccepted.JobID == "" {
		t.Fatalf("S3 retry-copy response = %s", retryCopyRaw)
	}
	eventuallyDrive(t, "S3 copy job records retryable failure after copying a.txt", func() bool {
		res, raw := doJSONReq(t, ti, http.MethodGet, "/api/v1/jobs/"+retryJobAccepted.JobID, nil, cookie, nil)
		if res.StatusCode != http.StatusOK {
			return false
		}
		job := decodeIsolation[httpapi.JobResponseBody](t, raw)
		return job.Status == "queued" && job.LastError != nil
	})
	// Confirm a.txt was already copied to S3 before b.txt failed and was not deleted.
	if _, exists := s3.Object("drive-sha256-bucket", s3Prefix+"/S3Dest/RetrySrc/a.txt"); !exists {
		t.Fatal("expected a.txt to already exist on S3 before retry")
	}
	s3.FailWrite(http.MethodPut, failKey, 0)
	ti.Clock.Advance(time.Minute)
	if job := waitForS3JobTerminal(t, ti, cookie, retryJobAccepted.JobID); job.Status != "succeeded" {
		t.Fatalf("retried S3 copy job = %+v, want succeeded", job)
	}
	copiedRetryFolder := driveItemNamed(t, listDrive(t, ti, cookie, "?parent_id="+destFolder.ID).Items, "RetrySrc")
	copiedRetryChildren := listDrive(t, ti, cookie, "?parent_id="+copiedRetryFolder.ID).Items
	assertDriveItemHashAndAttribution(t, "S3 retried adopted a.txt", driveItemNamed(t, copiedRetryChildren, "a.txt"), driveTestSHA256Hex(retryA), drive.ModifiedSourceDrive, "Linux ThinkPad")
	assertDriveItemHashAndAttribution(t, "S3 retried b.txt", driveItemNamed(t, copiedRetryChildren, "b.txt"), driveTestSHA256Hex(retryB), drive.ModifiedSourceDrive, "Linux ThinkPad")

	// 5. External S3 object overwrite detected by S3 scanner:
	// MUST atomically clear content_sha256 to NULL (never stale v1, never ETag)
	// and reset last_modified_source='external' with NULL device name.
	ti.Clock.Advance(5 * time.Second)
	s3.Put("drive-sha256-bucket", s3Prefix+"/s3-doc.txt", []byte("external s3 overwrite via scanner"), ti.Clock.Now().UTC())
	s3.Put("drive-sha256-bucket", s3Prefix+"/external-only.txt", []byte("created directly in s3"), ti.Clock.Now().UTC())

	if err := ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatalf("ScanExisting after external S3 edits: %v", err)
	}

	afterScan := getDriveItemHTTP(t, ti, cookie, uploaded.Item.ID)
	assertDriveItemHashAndAttribution(t, "S3 external overwrite via scanner", afterScan, "", drive.ModifiedSourceExternal, "")
	var rawScanMap map[string]any
	res, raw := doJSONReq(t, ti, http.MethodGet, driveItemsPath+"/"+uploaded.Item.ID, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if err := json.Unmarshal(raw, &rawScanMap); err != nil {
		t.Fatal(err)
	}
	if _, hasSHA := rawScanMap["content_sha256"]; hasSHA {
		t.Fatalf("S3 externally overwritten item exposed content_sha256: %s", raw)
	}
	if _, hasDev := rawScanMap["last_modified_device_name"]; hasDev {
		t.Fatalf("S3 externally overwritten item exposed last_modified_device_name: %s", raw)
	}

	// Externally created S3 object MUST NOT expose its S3 MD5 ETag as content_sha256.
	extS3Item := driveItemNamed(t, listDrive(t, ti, cookie, "").Items, "external-only.txt")
	assertDriveItemHashAndAttribution(t, "S3 externally created object", extS3Item, "", drive.ModifiedSourceExternal, "")

	// 6. External S3 object overwrite detected via live read-through (GET /drive/items/{id} before scan):
	// MUST ALSO atomically clear content_sha256 and reset attribution to external.
	ti.Clock.Advance(5 * time.Second)
	s3.Put("drive-sha256-bucket", s3Prefix+"/s3-tus.bin", []byte("external s3 overwrite via read-through"), ti.Clock.Now().UTC())
	afterReadThrough := getDriveItemHTTP(t, ti, cookie, tusID)
	assertDriveItemHashAndAttribution(t, "S3 external overwrite via read-through", afterReadThrough, "", drive.ModifiedSourceExternal, "")
}

func TestPublicSharesOmitSHA256AndAttributionAndAuditLogsOmitDeviceNames(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	ti := f.ti
	const secretDeviceName = "Secret-ThinkPad-9918"

	driveTokens, _ := issueDriveOAuthTokensWithMeta(t, ti, f.aliceCookie, driveIPv4Redirect, "drive:read drive:write offline_access", secretDeviceName, "linux", "0.1.0")
	driveHdrs := driveBearerHeaders(driveTokens.Access)

	// Create a shared folder containing a Markdown note referencing a sibling file,
	// all written via outpost-drive so content_sha256, last_modified_device_name,
	// and last_modified_source are populated on every item.
	folderRes, folderRaw := doJSONReq(t, ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{"name": "PublicKit"}, nil, driveHdrs)
	assertAccountStatus(t, folderRes, folderRaw, http.StatusCreated, "")
	folder := decodeIsolation[drive.Item](t, folderRaw)

	noteBody := []byte("# Public Guide\nSee [[Diagram]]\n")
	noteUploaded := uploadSimpleDriveFile(t, ti, folder.ID, "Guide.md", noteBody, nil, driveHdrs)
	assetBody := []byte("diagram payload bytes")
	assetUploaded := uploadSimpleDriveFile(t, ti, folder.ID, "Diagram.md", assetBody, nil, driveHdrs)

	// Sanity check: authenticated GET DOES expose all three fields.
	authItem := getDriveItemHTTP(t, ti, f.aliceCookie, noteUploaded.Item.ID)
	assertDriveItemHashAndAttribution(t, "authenticated GET exposes fields", authItem, driveTestSHA256Hex(noteBody), drive.ModifiedSourceDrive, secretDeviceName)

	fileShare := createShareLinkForTest(t, f, assetUploaded.Item.ID, "Asset link")
	folderShare := createShareLinkForTest(t, f, folder.ID, "Kit link")
	fileToken := extractShareToken(t, fileShare.URL)
	folderToken := extractShareToken(t, folderShare.URL)

	forbiddenFields := []string{"content_sha256", "last_modified_device_name", "last_modified_source"}
	assertNoForbiddenKeysOrDeviceName := func(endpoint string, raw []byte, exactTopLevelKeys []string) {
		t.Helper()
		if strings.Contains(string(raw), secretDeviceName) {
			t.Fatalf("%s leaked raw device name %q in body: %s", endpoint, secretDeviceName, raw)
		}
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err != nil {
			t.Fatalf("%s invalid JSON: %v (%s)", endpoint, err, raw)
		}
		for _, bad := range forbiddenFields {
			if _, ok := obj[bad]; ok {
				t.Fatalf("%s unexpectedly exposed %q: %s", endpoint, bad, raw)
			}
		}
		if exactTopLevelKeys != nil {
			gotKeys := make([]string, 0, len(obj))
			for k := range obj {
				gotKeys = append(gotKeys, k)
			}
			slices.Sort(gotKeys)
			wantKeys := slices.Clone(exactTopLevelKeys)
			slices.Sort(wantKeys)
			if !slices.Equal(gotKeys, wantKeys) {
				t.Fatalf("%s JSON keys = %v, want exact %v (body=%s)", endpoint, gotKeys, wantKeys, raw)
			}
		}
	}

	// 1. Public file share metadata (exact-field assertion).
	res, raw := doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+fileToken, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertNoForbiddenKeysOrDeviceName("GET /public/shares/{fileToken}", raw,
		[]string{"instance_name", "kind", "name", "size_bytes", "content_type", "modified_at", "download_url"})

	// 2. Public file preview metadata.
	res, raw = doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+fileToken+"/metadata", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertNoForbiddenKeysOrDeviceName("GET /public/shares/{fileToken}/metadata", raw, nil)

	// 3. Public folder share metadata (exact-field assertion).
	res, raw = doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+folderToken, nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertNoForbiddenKeysOrDeviceName("GET /public/shares/{folderToken}", raw,
		[]string{"instance_name", "kind", "name", "size_bytes", "content_type", "modified_at", "download_url"})

	// 4. Public folder entries (exact-field assertion on every entry).
	res, raw = doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+folderToken+"/entries", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertNoForbiddenKeysOrDeviceName("GET /public/shares/{folderToken}/entries", raw, []string{"items", "next_cursor", "has_more"})
	var entriesResp struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(raw, &entriesResp); err != nil || len(entriesResp.Items) != 2 {
		t.Fatalf("entries decode = (%d items, err=%v): %s", len(entriesResp.Items), err, raw)
	}
	for i, entry := range entriesResp.Items {
		gotKeys := make([]string, 0, len(entry))
		for k := range entry {
			gotKeys = append(gotKeys, k)
		}
		slices.Sort(gotKeys)
		wantEntryKeys := []string{"kind", "name", "path", "size_bytes"}
		if !slices.Equal(gotKeys, wantEntryKeys) {
			t.Fatalf("entries[%d] keys = %v, want exact %v (entry=%v)", i, gotKeys, wantEntryKeys, entry)
		}
	}

	// 5. Public folder preview metadata and shared reference resolution.
	res, raw = doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+folderToken+"/metadata?path=Guide.md", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertNoForbiddenKeysOrDeviceName("GET /public/shares/{folderToken}/metadata?path=Guide.md", raw, nil)

	res, raw = doJSONReq(t, ti, http.MethodGet, "/api/v1/public/shares/"+folderToken+"/reference?note=Guide.md&name=Diagram", nil, nil, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	assertNoForbiddenKeysOrDeviceName("GET /public/shares/{folderToken}/reference", raw, []string{"path"})

	// 6. Public HTML unfurl shell never leaks device name or content_sha256.
	for _, path := range []string{"/s/" + fileToken, "/s/" + folderToken} {
		hres, hraw := doJSONReq(t, ti, http.MethodGet, path, nil, nil, nil)
		if hres.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d", path, hres.StatusCode)
		}
		if strings.Contains(string(hraw), secretDeviceName) || strings.Contains(string(hraw), "content_sha256") {
			t.Fatalf("GET %s HTML leaked private attribution/hash metadata: %s", path, hraw)
		}
	}

	// 7. Audit logs MUST NEVER record raw user device names in metadata_json (or any column).
	rows, err := ti.DB.Reader().QueryContext(t.Context(), `SELECT action, target_type, target_id, metadata_json FROM audit_logs`)
	if err != nil {
		t.Fatalf("query audit_logs: %v", err)
	}
	defer rows.Close()
	auditRowsChecked := 0
	for rows.Next() {
		var action, targetType, targetID string
		var meta sql.NullString
		if err := rows.Scan(&action, &targetType, &targetID, &meta); err != nil {
			t.Fatal(err)
		}
		auditRowsChecked++
		if strings.Contains(meta.String, secretDeviceName) || strings.Contains(targetID, secretDeviceName) || strings.Contains(meta.String, "device_name") {
			t.Fatalf("audit_logs row (%s, %s, %s) leaked device name metadata: %s", action, targetType, targetID, meta.String)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if auditRowsChecked == 0 {
		t.Fatal("expected non-zero audit_logs rows to inspect")
	}
}
