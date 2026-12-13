package drive_test

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

const (
	driveItemsPath     = "/api/v1/drive/items"
	driveUploadPath    = driveItemsPath + "/upload"
	driveDownloadsPath = "/api/v1/drive/downloads"
	driveTrashPath     = "/api/v1/drive/trash"
	driveWatchPath     = "/api/v1/drive/watch"
	driveRescanPath    = "/api/v1/drive/rescan"
	driveSearchPath    = "/api/v1/drive/search"
	tusUploadsPath     = "/api/v1/uploads"
	notesBasePath      = "/api/v1/notes"
	notesSearchPath    = notesBasePath + "/search"
	sharesAPIPath      = "/api/v1/shares"
	adminUserPath      = apiclient.AdminUserPath
	testPassword       = apiclient.DefaultPassword

	// driveWaitLimit bounds waits for background Drive work such as scans.
	// Each wait returns as soon as its state appears; the limit only stops a
	// hung test, so it leaves room for a heavily loaded race-enabled runner.
	driveWaitLimit = time.Minute

	// driveMissingHeld is a missing-item grace window no test step outlasts.
	// A step that moves an item away and back sets it, so the item keeps its
	// identity however slow the runner is.
	driveMissingHeld = 24 * time.Hour
)

type driveFixture = apiclient.WorkspaceFixture

func newDriveFixture(t testing.TB, opts ...testutil.Option) driveFixture {
	t.Helper()
	return apiclient.NewWorkspaceFixture(t, opts...)
}

func newSingleUserDriveFixture(t testing.TB, opts ...testutil.Option) driveFixture {
	t.Helper()
	return apiclient.NewSingleUserFixture(t, opts...)
}

func eventuallyDrive(t testing.TB, desc string, check func() bool) {
	t.Helper()
	apiclient.Eventually(t, driveWaitLimit, desc, check)
}

func eventuallyDriveDesc(t testing.TB, desc func() string, check func() bool) {
	t.Helper()
	apiclient.EventuallyDesc(t, driveWaitLimit, desc, check)
}

func driveGetAfterIndex(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, endpoint string) (*http.Response, []byte) {
	t.Helper()
	var res *http.Response
	var raw []byte
	eventuallyDrive(t, "Drive finished indexing", func() bool {
		res, raw = apiclient.DoJSON(t, ti, http.MethodGet, endpoint, nil, cookie, nil)
		return res.StatusCode != http.StatusServiceUnavailable || !bytes.Contains(raw, []byte(`"code":"drive_indexing"`))
	})
	return res, raw
}

func listDrive(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, query string) drive.Listing {
	t.Helper()
	res, raw := driveGetAfterIndex(t, ti, cookie, driveItemsPath+query)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	decoded := apiclient.Decode[drive.Listing](t, raw)
	if res.Header.Get("Cache-Control") != "private, no-store" || decoded.Items == nil || decoded.Breadcrumbs == nil {
		t.Fatalf("unexpected Drive listing headers/body: %v %s", res.Header, raw)
	}
	return decoded
}

func driveItemNamed(t testing.TB, items []drive.Item, name string) drive.Item {
	t.Helper()
	for _, item := range items {
		if item.Name == name {
			return item
		}
	}
	t.Fatalf("expected %q in %+v", name, items)
	return drive.Item{}
}

func createOrdinaryDriveFolders(t testing.TB, f driveFixture) {
	t.Helper()
	for _, name := range []string{"Files", "Photos", "Music", "Videos"} {
		driveCreateFolder(t, f, "", name, nil)
	}
}

func driveCreateFolder(t testing.TB, f driveFixture, parent, name string, headers map[string]string) drive.Item {
	t.Helper()
	if headers == nil {
		headers = apiclient.SameOriginHeaders(f.TI)
	}
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/folders", map[string]string{"parent_id": parent, "name": name}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	return apiclient.Decode[drive.Item](t, raw)
}

func transferBody(dest, action string, ids []string) map[string]any {
	return map[string]any{"destination_id": dest, "operation": action, "item_ids": ids}
}

func driveTransfer(t testing.TB, f driveFixture, dest, action string, ids []string) []drive.Item {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveItemsPath+"/transfer", transferBody(dest, action, ids), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	return apiclient.Decode[struct {
		Items []drive.Item `json:"items"`
	}](t, raw).Items
}

func driveChangesSince(t testing.TB, f driveFixture, before int64) []httpapi.SyncChangeItem {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=drive&since="+strconv.FormatInt(before, 10), nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	return apiclient.Decode[httpapi.SyncChangesResponseBody](t, raw).Items
}

func uploadURL(parent, name, policy string) string {
	return driveUploadPath + "?" + (url.Values{"name": {name}, "parent_id": {parent}, "collision": {policy}}).Encode()
}

func uploadBytes(t testing.TB, ti *testutil.TestInstance, path string, content []byte, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	return apiclient.DoJSON(t, ti, http.MethodPost, path, apiclient.RawBody{ContentType: "application/octet-stream", Bytes: content}, cookie, headers)
}

func successfulUpload(t testing.TB, f driveFixture, parent, name string, content []byte, headers map[string]string) drive.UploadResult {
	t.Helper()
	if headers == nil {
		headers = apiclient.SameOriginHeaders(f.TI)
	}
	res, raw := uploadBytes(t, f.TI, uploadURL(parent, name, ""), content, f.AliceCookie, headers)
	want := http.StatusCreated
	if headers["If-Match"] != "" {
		want = http.StatusOK
	}
	apiclient.AssertStatus(t, res, raw, want, "")
	result := apiclient.Decode[drive.UploadResult](t, raw)
	if result.ID == "" || result.ETag == "" || result.ETag != res.Header.Get("ETag") || result.Kind != "file" || result.SizeBytes != int64(len(content)) {
		t.Fatalf("invalid upload result: %+v, header ETag %q", result, res.Header.Get("ETag"))
	}
	return result
}

func successfulUploadInOtherWorkspace(t testing.TB, f driveFixture, key string) drive.UploadResult {
	t.Helper()
	folder := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["Idempotency-Key"] = key
	resp, body := uploadBytes(t, f.TI, uploadURL(folder.ID, "Report.txt", "keep_both"), []byte("second"), f.BobCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	return apiclient.Decode[drive.UploadResult](t, body)
}

func tusMetadata(pairs map[string]string) string {
	parts := make([]string, 0, len(pairs))
	for k, v := range pairs {
		if v == "" {
			continue
		}
		parts = append(parts, k+" "+base64.StdEncoding.EncodeToString([]byte(v)))
	}
	return strings.Join(parts, ",")
}

func tusCreateHeaders(ti *testutil.TestInstance, parentID, filename string, length int64, collision, ifMatch, idemKey string) map[string]string {
	h := apiclient.SameOriginHeaders(ti)
	h["Tus-Resumable"] = "1.0.0"
	h["Upload-Length"] = strconv.FormatInt(length, 10)
	h["Upload-Metadata"] = tusMetadata(map[string]string{
		"filename":  filename,
		"parent_id": parentID,
		"collision": collision,
	})
	if ifMatch != "" {
		h["If-Match"] = ifMatch
	}
	if idemKey != "" {
		h["Idempotency-Key"] = idemKey
	}
	return h
}

func createTUSUploadID(t testing.TB, f driveFixture, cookie *http.Cookie, parentID, filename string, length int64, collision, ifMatch string) string {
	t.Helper()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, tusUploadsPath, nil, cookie,
		tusCreateHeaders(f.TI, parentID, filename, length, collision, ifMatch, ""))
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	loc := resp.Header.Get("Location")
	uploadID, ok := strings.CutPrefix(loc, tusUploadsPath+"/")
	if !ok || !id.IsValid(id.PrefixUpload, uploadID) {
		t.Fatalf("unexpected Location header %q", loc)
	}
	return uploadID
}

func tusPatch(t testing.TB, ti *testutil.TestInstance, loc string, offset int64, chunk []byte, cookie *http.Cookie, extra map[string]string) (*http.Response, []byte) {
	t.Helper()
	h := apiclient.SameOriginHeaders(ti)
	h["Tus-Resumable"] = "1.0.0"
	h["Upload-Offset"] = strconv.FormatInt(offset, 10)
	for k, v := range extra {
		h[k] = v
	}
	return apiclient.DoJSON(t, ti, http.MethodPatch, loc, apiclient.RawBody{ContentType: "application/offset+octet-stream", Bytes: chunk}, cookie, h)
}

func seedDownloadFile(t testing.TB, f driveFixture, name, content string) drive.Item {
	t.Helper()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(root, name), []byte(content))
	scanDriveDownloads(t, f.TI)
	return driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, name)
}

func scanDriveDownloads(t testing.TB, ti *testutil.TestInstance) {
	t.Helper()
	if err := ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func itemDownloadPath(itemID string) string { return driveItemsPath + "/" + itemID + "/download" }

func selectionDownloadPath(ids ...string) string {
	return driveDownloadsPath + "?" + url.Values{"item_id": ids}.Encode()
}

func assertAttachment(t testing.TB, res *http.Response, name, contentType string) {
	t.Helper()
	kind, params, err := mime.ParseMediaType(res.Header.Get("Content-Disposition"))
	if err != nil || kind != "attachment" || params["filename"] != name ||
		res.Header.Get("Content-Type") != contentType || res.Header.Get("X-Content-Type-Options") != "nosniff" ||
		res.Header.Get("Cache-Control") != "private, no-store" || res.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
		t.Fatalf("invalid attachment headers %v: %v", res.Header, err)
	}
}

func downloadProblem(t testing.TB, res *http.Response, raw []byte) httpapi.Problem {
	t.Helper()
	problem := apiclient.Decode[httpapi.Problem](t, raw)
	if res.Header.Get("Content-Disposition") != "" || res.Header.Get("Content-Type") != httpapi.ProblemContentType ||
		problem.RequestID == "" || problem.RequestID != res.Header.Get("X-Request-Id") {
		t.Fatalf("unexpected download problem: %v %q", res.Header, raw)
	}
	return problem
}

func assertArchiveEntries(t testing.TB, data []byte, want map[string]string) {
	t.Helper()
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	if len(archive.File) != len(want) {
		t.Fatalf("got %d ZIP entries, want %d", len(archive.File), len(want))
	}
	seen := make(map[string]bool)
	for _, file := range archive.File {
		content, ok := want[file.Name]
		if !ok || seen[file.Name] {
			t.Fatalf("unexpected ZIP entry %s", file.Name)
		}
		seen[file.Name] = true
		if strings.HasSuffix(file.Name, "/") {
			if !file.FileInfo().IsDir() {
				t.Fatalf("ZIP entry %s is not a directory", file.Name)
			}
			continue
		}
		raw, err := fs.ReadFile(archive, file.Name)
		if err != nil || string(raw) != content {
			t.Fatalf("ZIP entry %s got %q, want %q: %v", file.Name, raw, content, err)
		}
	}
}

func trashSelection(ids ...string) map[string][]string {
	return map[string][]string{"item_ids": ids}
}

func trashDriveSelection(t testing.TB, f driveFixture, ids ...string) {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashSelection(ids...), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
}

func listDriveTrash(t testing.TB, f driveFixture, query string) drive.TrashListing {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, driveTrashPath+query, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	return apiclient.Decode[drive.TrashListing](t, raw)
}

func restoreDriveItem(t testing.TB, f driveFixture, itemID string) drive.RestoreResult {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath+"/"+itemID+"/restore", nil, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	return apiclient.Decode[drive.RestoreResult](t, raw)
}

func assertPathAbsent(t testing.TB, rel string) {
	t.Helper()
	if _, err := os.Lstat(rel); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("expected %s to be absent, stat returned %v", rel, err)
	}
}

func getDriveWatch(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) drive.WatchStatus {
	t.Helper()
	res, raw := apiclient.DoJSON(t, ti, http.MethodGet, driveWatchPath, nil, cookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("unexpected watch status Cache-Control: %s", res.Header.Get("Cache-Control"))
	}
	return apiclient.Decode[drive.WatchStatus](t, raw)
}

func waitDriveWatch(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, mode, state string, after time.Time) drive.WatchStatus {
	t.Helper()
	var status drive.WatchStatus
	eventuallyDrive(t, fmt.Sprintf("Drive %s/%s check after %v", mode, state, after), func() bool {
		status = getDriveWatch(t, ti, cookie)
		return status.Mode == mode && status.State == state && status.LastChecked != nil && status.LastChecked.After(after)
	})
	return status
}

func getDriveItem(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, itemID string) drive.Item {
	t.Helper()
	res, raw := apiclient.DoJSON(t, ti, http.MethodGet, driveItemsPath+"/"+itemID, nil, cookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	return apiclient.Decode[drive.Item](t, raw)
}

func assertDriveWatchChanges(t testing.TB, f driveFixture, since int64, itemID string) {
	t.Helper()
	if changes := driveChangesSince(t, f, since); len(changes) != 1 || changes[0].ResourceID != itemID || changes[0].Op != "upsert" {
		t.Fatalf("expected one indexed upsert for %s: %+v", itemID, changes)
	}
}

func searchDrive(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string, query url.Values) drive.SearchResults {
	t.Helper()
	endpoint := driveSearchPath
	if len(query) > 0 {
		endpoint += "?" + query.Encode()
	}
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, endpoint, nil, cookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[drive.SearchResults](t, body)
}

func searchHitNames(hits []drive.SearchHit) []string {
	names := make([]string, len(hits))
	for i, h := range hits {
		names[i] = h.Name
	}
	return names
}

func waitForDriveBodyHit(t testing.TB, f driveFixture, term, itemID string) {
	t.Helper()
	eventuallyDrive(t, "Drive body term "+term+" was not searchable", func() bool {
		matches := searchDrive(t, f.TI, f.AliceCookie, nil, url.Values{"q": {term}})
		return matches.TotalCount == 1 && matches.Items[0].ID == itemID
	})
}

func defaultNoteFolder(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) drive.NoteFolder {
	t.Helper()
	resp, body := driveGetAfterIndex(t, ti, cookie, notesBasePath+"/folders")
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	list := apiclient.Decode[drive.NoteFolderList](t, body)
	if len(list.Items) == 0 {
		t.Fatal("expected default Notes folder to be registered for provisioned Workspace")
	}
	return list.Items[0]
}

func highlighted(h fts.HighlightedText) []string {
	runes := []rune(h.Text)
	out := []string{}
	for _, s := range h.Spans {
		out = append(out, string(runes[s.Start:s.End]))
	}
	return out
}

func attachWorkspaceS3(t testing.TB, ti *testutil.TestInstance, adminCookie *http.Cookie, userID string, s3 *fakes3.Server, bucket, prefix string, readOnly ...bool) drive.WorkspaceStorage {
	t.Helper()
	return apiclient.AttachWorkspaceS3(t, ti, adminCookie, userID, s3, bucket, prefix, readOnly...)
}

func putWorkspaceStorageBody(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, path string, body any) (*http.Response, []byte) {
	t.Helper()
	return apiclient.DoJSON(t, ti, http.MethodPut, path, body, cookie, apiclient.SameOriginHeaders(ti))
}

func createShareLinkForTest(t testing.TB, f driveFixture, itemID, label string) shares.ShareLink {
	t.Helper()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id": itemID,
		"label":   label,
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	return apiclient.Decode[shares.ShareLink](t, raw)
}

func extractShareToken(t testing.TB, shareURL string) string {
	t.Helper()
	u, err := url.Parse(shareURL)
	if err != nil {
		t.Fatalf("parse share url %q: %v", shareURL, err)
	}
	token, ok := strings.CutPrefix(u.Path, "/s/")
	if !ok || token == "" || strings.Contains(token, "/") {
		t.Fatalf("unexpected share URL path %q", u.Path)
	}
	return token
}

func awaitS3Job(t testing.TB, f driveFixture, location, status string) httpapi.JobResponseBody {
	t.Helper()
	var job httpapi.JobResponseBody
	eventuallyDrive(t, "S3 job reaches "+status, func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, location, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		job = apiclient.Decode[httpapi.JobResponseBody](t, raw)
		if job.Status == "failed" && status != "failed" {
			t.Fatalf("S3 job failed: %+v", string(raw))
		}
		return job.Status == status
	})
	return job
}

func createNoteHTTP(t testing.TB, f driveFixture, payload map[string]any, extraHeaders map[string]string) drive.NoteDocument {
	t.Helper()
	headers := apiclient.SameOriginHeaders(f.TI)
	for k, v := range extraHeaders {
		headers[k] = v
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath, payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusCreated, "")
	doc := apiclient.Decode[drive.NoteDocument](t, body)
	if doc.ID == "" || doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("invalid created note response: %+v, ETag header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func getNoteHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, noteID string) drive.NoteDocument {
	t.Helper()
	resp, body := driveGetAfterIndex(t, ti, cookie, notesBasePath+"/"+noteID)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	doc := apiclient.Decode[drive.NoteDocument](t, body)
	if doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("missing or mismatched ETag on getNote: %+v, header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func patchNoteTemplatePreferences(t testing.TB, f driveFixture, patch map[string]string) {
	t.Helper()
	const preferencesPath = "/api/v1/me/preferences"
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, preferencesPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, preferencesPath, patch, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, http.StatusOK, "")
}

type noteSearchResponse struct {
	TotalCount int     `json:"total_count"`
	NextCursor *string `json:"next_cursor"`
	Items      []struct {
		ID             string                 `json:"id"`
		Title          string                 `json:"title"`
		Path           string                 `json:"path"`
		Tags           []string               `json:"tags"`
		TitleHighlight drive.HighlightedText  `json:"title_highlight"`
		Snippet        *drive.HighlightedText `json:"snippet"`
	} `json:"items"`
}

func searchNotesHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string, query url.Values) noteSearchResponse {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, notesSearchPath+"?"+query.Encode(), nil, cookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy = %q", got)
	}
	return apiclient.Decode[noteSearchResponse](t, body)
}

func notePropertySuggestionsHTTP(t testing.TB, f driveFixture, cookie *http.Cookie, prefix string) []string {
	t.Helper()
	query := url.Values{"q": {prefix}}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, notesBasePath+"/property-suggestions?"+query.Encode(), nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[struct{ Names []string }](t, body).Names
}
