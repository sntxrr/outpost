package app_test

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io/fs"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

const (
	driveItemsPath  = "/api/v1/drive/items"
	driveUploadPath = driveItemsPath + "/upload"
	driveTrashPath  = "/api/v1/drive/trash"
	driveWatchPath  = "/api/v1/drive/watch"
	driveRescanPath = "/api/v1/drive/rescan"
	driveSearchPath = "/api/v1/drive/search"
	tusUploadsPath  = "/api/v1/uploads"
	adminUsagePath  = "/api/v1/admin/storage/usage"
	notesBasePath   = "/api/v1/notes"
	notesSearchPath = notesBasePath + "/search"

	s3TestAccessKey = fakes3.TestAccessKey
	s3TestSecretKey = fakes3.TestSecretKey
	s3TestRegion    = fakes3.TestRegion

	// driveWaitLimit bounds waits for background Drive work such as scans.
	// Each wait returns as soon as its state appears; the limit only stops a
	// hung test, so it leaves room for a heavily loaded race-enabled runner.
	driveWaitLimit = time.Minute

	// driveMissingHeld is a missing-item grace window no test step outlasts.
	// A step that moves an item away and back sets it, so the item keeps its
	// identity however slow the runner is.
	driveMissingHeld = 24 * time.Hour
)

type usageResponse struct {
	TotalBytes     int64  `json:"total_bytes"`
	ThresholdBytes int64  `json:"threshold_bytes"`
	Status         string `json:"status"`
	Categories     []struct {
		Category   string `json:"category"`
		FolderName string `json:"folder_name"`
		Bytes      int64  `json:"bytes"`
	} `json:"categories"`
}

func driveGetAfterIndex(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, endpoint string) (*http.Response, []byte) {
	t.Helper()
	var res *http.Response
	var raw []byte
	eventuallyDrive(t, "Drive finished indexing", func() bool {
		res, raw = doJSONReq(t, ti, http.MethodGet, endpoint, nil, cookie, nil)
		return res.StatusCode != http.StatusServiceUnavailable || !bytes.Contains(raw, []byte(`"code":"drive_indexing"`))
	})
	return res, raw
}

func listDrive(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, query string) drive.Listing {
	t.Helper()
	res, raw := driveGetAfterIndex(t, ti, cookie, driveItemsPath+query)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	decoded := decodeIsolation[drive.Listing](t, raw)
	if res.Header.Get("Cache-Control") != "private, no-store" || decoded.Items == nil || decoded.Breadcrumbs == nil {
		t.Fatalf("unexpected Drive listing headers/body: %v %s", res.Header, raw)
	}
	return decoded
}

func driveItemNamed(t *testing.T, items []drive.Item, name string) drive.Item {
	t.Helper()
	for _, item := range items {
		if item.Name == name {
			return item
		}
	}
	t.Fatalf("expected %q in %+v", name, items)
	return drive.Item{}
}

func driveFixtureFile(t *testing.T, name string, data []byte) {
	t.Helper()
	apiclient.WriteFixtureFile(t, name, data)
}

func latestWorkspaceChange(t *testing.T, ti *testutil.TestInstance, workspaceID string) int64 {
	t.Helper()
	return apiclient.LatestWorkspaceChange(t, ti, workspaceID)
}

func createOrdinaryDriveFolders(t *testing.T, f isolationFixture) {
	t.Helper()
	for _, name := range []string{"Files", "Photos", "Music", "Videos"} {
		driveCreateFolder(t, f, "", name, nil)
	}
}

func driveCreateFolder(t *testing.T, f isolationFixture, parent, name string, headers map[string]string) drive.Item {
	t.Helper()
	if headers == nil {
		headers = sameOriginHeaders(f.ti)
	}
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]string{"parent_id": parent, "name": name}, f.aliceCookie, headers)
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	return decodeIsolation[drive.Item](t, raw)
}

func transferBody(dest, action string, ids []string) map[string]any {
	return map[string]any{"destination_id": dest, "operation": action, "item_ids": ids}
}

func driveTransfer(t *testing.T, f isolationFixture, dest, action string, ids []string) []drive.Item {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/transfer", transferBody(dest, action, ids), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []drive.Item `json:"items"`
	}](t, raw).Items
}

func uploadURL(parent, name, policy string) string {
	return driveUploadPath + "?" + (url.Values{"name": {name}, "parent_id": {parent}, "collision": {policy}}).Encode()
}

func uploadBytes(t *testing.T, ti *testutil.TestInstance, path string, content []byte, cookie *http.Cookie, headers map[string]string) (*http.Response, []byte) {
	t.Helper()
	return doJSONReq(t, ti, http.MethodPost, path, rawRequestBody{"application/octet-stream", content}, cookie, headers)
}

func successfulUpload(t *testing.T, f isolationFixture, parent, name string, content []byte, headers map[string]string) drive.UploadResult {
	t.Helper()
	if headers == nil {
		headers = sameOriginHeaders(f.ti)
	}
	res, raw := uploadBytes(t, f.ti, uploadURL(parent, name, ""), content, f.aliceCookie, headers)
	want := http.StatusCreated
	if headers["If-Match"] != "" {
		want = http.StatusOK
	}
	assertAccountStatus(t, res, raw, want, "")
	result := decodeIsolation[drive.UploadResult](t, raw)
	if result.ID == "" || result.ETag == "" || result.ETag != res.Header.Get("ETag") || result.Kind != "file" || result.SizeBytes != int64(len(content)) {
		t.Fatalf("invalid upload result: %+v, header ETag %q", result, res.Header.Get("ETag"))
	}
	return result
}

func driveUploadEventually(t *testing.T, desc string, test func() bool) {
	t.Helper()
	apiclient.Eventually(t, driveWaitLimit, desc, test)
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
	h := sameOriginHeaders(ti)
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

func createTUSUploadID(t *testing.T, f isolationFixture, cookie *http.Cookie, parentID, filename string, length int64, collision, ifMatch string) string {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, tusUploadsPath, nil, cookie,
		tusCreateHeaders(f.ti, parentID, filename, length, collision, ifMatch, ""))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	loc := resp.Header.Get("Location")
	uploadID, ok := strings.CutPrefix(loc, tusUploadsPath+"/")
	if !ok || !id.IsValid(id.PrefixUpload, uploadID) {
		t.Fatalf("unexpected Location header %q", loc)
	}
	return uploadID
}

func tusPatch(t *testing.T, ti *testutil.TestInstance, loc string, offset int64, chunk []byte, cookie *http.Cookie, extra map[string]string) (*http.Response, []byte) {
	t.Helper()
	h := sameOriginHeaders(ti)
	h["Tus-Resumable"] = "1.0.0"
	h["Upload-Offset"] = strconv.FormatInt(offset, 10)
	for k, v := range extra {
		h[k] = v
	}
	return doJSONReq(t, ti, http.MethodPatch, loc, rawRequestBody{contentType: "application/offset+octet-stream", bytes: chunk}, cookie, h)
}

func driveDownloadIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	return isolationTarget{id: seedDownloadFile(t, f, "private.txt", "private bytes").ID}
}

func seedDownloadFile(t *testing.T, f isolationFixture, name, content string) drive.Item {
	t.Helper()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(root, name), []byte(content))
	scanDriveDownloads(t, f.ti)
	return driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, name)
}

func scanDriveDownloads(t *testing.T, ti *testutil.TestInstance) {
	t.Helper()
	if err := ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func itemDownloadPath(itemID string) string { return driveItemsPath + "/" + itemID + "/download" }

func assertArchiveEntries(t *testing.T, data []byte, want map[string]string) {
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

func trashDriveSelection(t *testing.T, f isolationFixture, ids ...string) {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath, trashSelection(ids...), f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusNoContent, "")
}

func restoreDriveItem(t *testing.T, f isolationFixture, itemID string) drive.RestoreResult {
	t.Helper()
	res, raw := doJSONReq(t, f.ti, http.MethodPost, driveTrashPath+"/"+itemID+"/restore", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[drive.RestoreResult](t, raw)
}

func getDriveWatch(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) drive.WatchStatus {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, driveWatchPath, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("unexpected watch status Cache-Control: %s", res.Header.Get("Cache-Control"))
	}
	return decodeIsolation[drive.WatchStatus](t, raw)
}

func waitDriveWatch(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, mode, state string, after time.Time) drive.WatchStatus {
	t.Helper()
	var status drive.WatchStatus
	eventuallyDrive(t, fmt.Sprintf("Drive %s/%s check after %v", mode, state, after), func() bool {
		status = getDriveWatch(t, ti, cookie)
		return status.Mode == mode && status.State == state && status.LastChecked != nil && status.LastChecked.After(after)
	})
	return status
}

// awaitDriveScanStartedAfter returns once a local Drive scan that began after
// at has finished. The watcher must already have a check due after at, such
// as its retry for an item that went missing. It relies on the watcher
// reporting "checking", not "ready", when a scan ends with a request still
// queued (see the watch loop in internal/drive/watch.go).
func awaitDriveScanStartedAfter(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, at time.Time) {
	t.Helper()
	// A check finishing after at shows the time has passed, though that
	// check may have begun before it. A rescan requested now begins later.
	waitDriveWatch(t, ti, cookie, "watch", "ready", at)
	requested := time.Now()
	res, raw := doJSONReq(t, ti, http.MethodPost, driveRescanPath, nil, cookie, sameOriginHeaders(ti))
	assertAccountStatus(t, res, raw, http.StatusAccepted, "")
	// The first ready check after the request began after it: a check already
	// running when the request arrives reports "checking" instead.
	waitDriveWatch(t, ti, cookie, "watch", "ready", requested)
}

func eventuallyDrive(t *testing.T, desc string, check func() bool) {
	t.Helper()
	apiclient.Eventually(t, driveWaitLimit, desc, check)
}

func getDriveItem(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, itemID string) drive.Item {
	t.Helper()
	res, raw := doJSONReq(t, ti, http.MethodGet, driveItemsPath+"/"+itemID, nil, cookie, nil)
	assertAccountStatus(t, res, raw, http.StatusOK, "")
	return decodeIsolation[drive.Item](t, raw)
}

func searchDrive(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string, query url.Values) drive.SearchResults {
	t.Helper()
	endpoint := driveSearchPath
	if len(query) > 0 {
		endpoint += "?" + query.Encode()
	}
	resp, body := doJSONReq(t, ti, http.MethodGet, endpoint, nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[drive.SearchResults](t, body)
}

func waitForDriveBodyHit(t *testing.T, f isolationFixture, term, itemID string) {
	t.Helper()
	driveUploadEventually(t, "Drive body term "+term+" was not searchable", func() bool {
		matches := searchDrive(t, f.ti, f.aliceCookie, nil, url.Values{"q": {term}})
		return matches.TotalCount == 1 && matches.Items[0].ID == itemID
	})
}

func attachWorkspaceS3(t *testing.T, ti *testutil.TestInstance, adminCookie *http.Cookie, userID string, s3 *fakeS3Server, bucket, prefix string, readOnly ...bool) drive.WorkspaceStorage {
	t.Helper()
	return apiclient.AttachWorkspaceS3(t, ti, adminCookie, userID, s3, bucket, prefix, readOnly...)
}

func itemThumbnailPath(id string) string { return driveItemsPath + "/" + id + "/thumbnail" }

func makeTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, color.RGBA{R: 20, G: 120, B: 220, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func seedPreviewBytes(t *testing.T, f isolationFixture, relPath string, data []byte) drive.Item {
	t.Helper()
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	driveFixtureFile(t, filepath.Join(root, relPath), data)
	scanDriveDownloads(t, f.ti)
	name := filepath.Base(relPath)
	return driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?show_hidden=true").Items, name)
}

type thumbnailS3Transport struct {
	gate <-chan struct{}
	next http.RoundTripper
}

func (t thumbnailS3Transport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodGet && r.Header.Get("Range") == "" && strings.HasSuffix(r.URL.Path, "/Remote.png") {
		select {
		case <-t.gate:
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
	}
	if t.next == nil {
		return http.DefaultTransport.RoundTrip(r)
	}
	return t.next.RoundTrip(r)
}

func getThumbnail(t *testing.T, f isolationFixture, itemID string) (*http.Response, []byte) {
	t.Helper()
	res, data := doJSONReq(t, f.ti, http.MethodGet, itemThumbnailPath(itemID), nil, f.aliceCookie, nil)
	assertAccountStatus(t, res, data, http.StatusOK, "")
	return res, data
}

func nextThumbnailReady(t *testing.T, stream *bufio.Scanner) sse.PreviewReadyEvent {
	t.Helper()
	var event string
	for stream.Scan() {
		if name, ok := strings.CutPrefix(stream.Text(), "event: "); ok {
			event = name
		}
		if data, ok := strings.CutPrefix(stream.Text(), "data: "); ok && event == sse.EventPreviewReady {
			return decodeIsolation[sse.PreviewReadyEvent](t, []byte(data))
		}
	}
	t.Fatalf("expected a preview.ready frame: %v", stream.Err())
	return sse.PreviewReadyEvent{}
}

func defaultNoteFolder(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) drive.NoteFolder {
	t.Helper()
	resp, body := driveGetAfterIndex(t, ti, cookie, notesBasePath+"/folders")
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	list := decodeIsolation[drive.NoteFolderList](t, body)
	if len(list.Items) == 0 {
		t.Fatal("expected default Notes folder to be registered for provisioned Workspace")
	}
	return list.Items[0]
}

func createNoteHTTP(t *testing.T, f isolationFixture, payload map[string]any, extraHeaders map[string]string) drive.NoteDocument {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	for k, v := range extraHeaders {
		headers[k] = v
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, notesBasePath, payload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	doc := decodeIsolation[drive.NoteDocument](t, body)
	if doc.ID == "" || doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("invalid created note response: %+v, ETag header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func getNoteHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, id string) drive.NoteDocument {
	t.Helper()
	resp, body := driveGetAfterIndex(t, ti, cookie, notesBasePath+"/"+id)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	doc := decodeIsolation[drive.NoteDocument](t, body)
	if doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("missing or mismatched ETag on getNote: %+v, header=%q", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func patchNoteTemplatePreferences(t *testing.T, f isolationFixture, patch map[string]string) {
	t.Helper()
	const preferencesPath = "/api/v1/me/preferences"
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, preferencesPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, preferencesPath, patch, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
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

func searchNotesHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string, query url.Values) noteSearchResponse {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, notesSearchPath+"?"+query.Encode(), nil, cookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("search cache policy = %q", got)
	}
	return decodeIsolation[noteSearchResponse](t, body)
}
