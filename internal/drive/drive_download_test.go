package drive_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestDriveDownloadsStreamLiveFileRanges(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	const name = "résumé\r\n.html"
	const original = "<script>x</script>"
	item := seedDownloadFile(t, f, name, original)
	endpoint := itemDownloadPath(item.ID)
	get := func(method string, headers map[string]string) (*http.Response, []byte) {
		t.Helper()
		return apiclient.DoJSON(t, f.TI, method, endpoint, nil, f.AliceCookie, headers)
	}
	res, raw := get(http.MethodGet, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "résumé__.html", "application/octet-stream")
	tag := res.Header.Get("ETag")
	if string(raw) != original || !strings.HasPrefix(tag, `"`) || !strings.HasSuffix(tag, `"`) ||
		res.ContentLength != int64(len(original)) || res.Header.Get("Accept-Ranges") != "bytes" {
		t.Fatalf("unexpected file download %q with headers %v", raw, res.Header)
	}
	res, raw = get(http.MethodHead, map[string]string{"Range": "bytes=3-5"})
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if len(raw) != 0 || res.ContentLength != int64(len(original)) || res.Header.Get("ETag") != tag {
		t.Fatalf("unexpected HEAD %q with headers %v", raw, res.Header)
	}

	for _, test := range []struct {
		request, ifRange, contentRange, body string
		status                               int
	}{
		{"bytes=1-6", tag, "bytes 1-6/18", "script", http.StatusPartialContent},
		{"bytes=-9", "", "bytes 9-17/18", "</script>", http.StatusPartialContent},
		{"bytes=1-6", "W/" + tag, "", original, http.StatusOK},
		{"bytes=1-6", `"old"`, "", original, http.StatusOK},
	} {
		res, raw = get(http.MethodGet, map[string]string{"Range": test.request, "If-Range": test.ifRange})
		apiclient.AssertStatus(t, res, raw, test.status, "")
		if string(raw) != test.body || res.Header.Get("Content-Range") != test.contentRange || res.Header.Get("ETag") != tag {
			t.Fatalf("range %s got %q with headers %v", test.request, raw, res.Header)
		}
	}
	res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=0-1,9-10"})
	apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
	media, params, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if err != nil || media != "multipart/byteranges" {
		t.Fatalf("invalid multipart content type %q: %v", media, err)
	}
	parts := multipart.NewReader(bytes.NewReader(raw), params["boundary"])
	for _, want := range []string{original[:2], original[9:11]} {
		part, err := parts.NextPart()
		if err != nil {
			t.Fatal(err)
		}
		if data, err := io.ReadAll(part); err != nil || string(data) != want {
			t.Fatalf("range part %q, want %q: %v", data, want, err)
		}
	}
	if _, err := parts.NextPart(); !errors.Is(err, io.EOF) {
		t.Fatalf("expected end of multipart range, got %v", err)
	}
	for _, invalid := range []string{"bytes=1000-", "bytes=bad"} {
		res, raw = get(http.MethodGet, map[string]string{"Range": invalid})
		apiclient.AssertStatus(t, res, raw, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")
		if res.Header.Get("Content-Range") != "bytes */18" || res.Header.Get("ETag") != tag ||
			res.Header.Get("Cache-Control") != "private, no-store" || res.Header.Get("Content-Disposition") != "" ||
			res.Header.Get("Content-Type") != httpapi.ProblemContentType {
			t.Fatalf("unexpected 416 headers %v", res.Header)
		}
	}
	res, raw = get(http.MethodGet, map[string]string{"If-None-Match": tag})
	apiclient.AssertStatus(t, res, raw, http.StatusNotModified, "")

	local := filepath.Join(f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID), name)
	info, err := os.Stat(local)
	if err != nil {
		t.Fatal(err)
	}
	const edited = "<script>y</script>"
	opened, err := f.TI.Instance.Drive().OpenContent(t.Context(), f.Alice.WorkspaceID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Reader.Close()
	apiclient.WriteFixtureFile(t, local, []byte(edited))
	if err := os.Chtimes(local, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if data, err := io.ReadAll(opened.Reader); !errors.Is(err, drive.ErrContentChanged) || len(data) != 0 {
		t.Fatalf("opened version returned bytes from an in-place edit: %q, %v", data, err)
	}
	res, raw = get(http.MethodGet, map[string]string{"Range": "bytes=1-6", "If-Range": tag})
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if string(raw) != edited || res.Header.Get("ETag") == tag || res.Header.Get("ETag") == "" {
		t.Fatalf("stale If-Range did not return the new representation: %q, %v", raw, res.Header)
	}
	res, raw = get(http.MethodGet, map[string]string{"If-Match": tag})
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	if err := os.Remove(local); err != nil {
		t.Fatal(err)
	}
	res, raw = get(http.MethodGet, map[string]string{"If-None-Match": res.Header.Get("ETag")})
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	outside := filepath.Join(t.TempDir(), "outside")
	apiclient.WriteFixtureFile(t, outside, []byte("outside Workspace"))
	if err := os.Symlink(outside, local); err != nil {
		t.Fatal(err)
	}
	res, raw = get(http.MethodGet, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	if res.Header.Get("Content-Disposition") != "" || bytes.Contains(raw, []byte(outside)) {
		t.Fatalf("unsafe response headers or body: %v %q", res.Header, raw)
	}
}

func TestDriveDownloadsStreamFoldersAndSelections(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	for name, content := range map[string]string{
		"Files/Reports/Budget.txt":       "budget",
		"Files/Reports/.private":         "hidden",
		"Files/Reports/.obsidian/config": "tool data",
		"Files/Reports/.trash/internal":  "trashed",
		"Files/summary.txt":              "summary",
	} {
		apiclient.WriteFixtureFile(t, filepath.Join(root, name), []byte(content))
	}
	if err := os.Mkdir(filepath.Join(root, "Files/Reports/Empty"), 0o750); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	children := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+files.ID).Items
	folder := driveItemNamed(t, children, "Reports")
	summary := driveItemNamed(t, children, "summary.txt")
	budget := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, "Budget.txt")
	get := func(endpoint string) (*http.Response, []byte) {
		t.Helper()
		return apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, f.AliceCookie, map[string]string{"Range": "bytes=2-3"})
	}
	want := map[string]string{"Reports/": "", "Reports/Empty/": "", "Reports/Budget.txt": "budget"}
	res, raw := get(itemDownloadPath(folder.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Reports.zip", "application/zip")
	if res.Header.Get("Accept-Ranges") != "none" {
		t.Fatal("ZIP advertised byte ranges")
	}
	assertArchiveEntries(t, raw, map[string]string{"Empty/": "", "Budget.txt": "budget"})
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodHead, itemDownloadPath(folder.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Reports.zip", "application/zip")
	if len(raw) != 0 || res.Header.Get("ETag") != "" ||
		res.Header.Get("Content-Length") != "" || res.Header.Get("Accept-Ranges") != "none" {
		t.Fatalf("unexpected folder HEAD: %v %q", res.Header, raw)
	}

	res, raw = get(selectionDownloadPath(folder.ID, summary.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Drive selection.zip", "application/zip")
	want["summary.txt"] = "summary"
	assertArchiveEntries(t, raw, want)
	res, raw = get(selectionDownloadPath(folder.ID, summary.ID) + "&check=true")
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")
	if len(raw) != 0 || res.Header.Get("Content-Disposition") != "" {
		t.Fatalf("download check returned an attachment: %v %q", res.Header, raw)
	}

	for _, ids := range [][]string{nil, {summary.ID, summary.ID}, {folder.ID, budget.ID}} {
		res, raw = get(selectionDownloadPath(ids...))
		apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_selection")
	}
	foreign := driveItemNamed(t, listDrive(t, f.TI, f.BobCookie, "").Items, "Notes")
	res, raw = get(selectionDownloadPath(summary.ID, foreign.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")
	if res.Header.Get("Content-Disposition") != "" {
		t.Fatal("foreign selection returned a partial attachment")
	}

	// A planned ZIP rechecks its sources before sending their bytes.
	plan, err := f.TI.Instance.Drive().PrepareArchive(t.Context(), f.Alice.WorkspaceID, []string{folder.ID}, f.TI.Instance.Config(), true)
	if err != nil {
		t.Fatal(err)
	}
	defer plan.Close()
	local := filepath.Join(root, "Files/Reports/Budget.txt")
	apiclient.WriteFixtureFile(t, local, []byte("changed after planning"))
	var partial bytes.Buffer
	if err := plan.Write(t.Context(), &partial); !errors.Is(err, drive.ErrContentChanged) {
		t.Fatalf("archive accepted a changed version: %v", err)
	}
	if _, err := zip.NewReader(bytes.NewReader(partial.Bytes()), int64(partial.Len())); err == nil {
		t.Fatal("archive finalized an incomplete ZIP")
	}
	if err := os.Remove(local); err != nil {
		t.Fatal(err)
	}
	res, raw = get(itemDownloadPath(budget.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusNotFound, "not_found")

	// Once the index reflects the deletion, the remaining folder is downloadable.
	scanDriveDownloads(t, f.TI)
	res, raw = get(itemDownloadPath(folder.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Reports.zip", "application/zip")
	assertArchiveEntries(t, raw, map[string]string{"Empty/": ""})

	const unsafe = "Files/Reports/bad\\name.txt"
	apiclient.WriteFixtureFile(t, filepath.Join(root, unsafe), []byte("unsafe archive name"))
	scanDriveDownloads(t, f.TI)
	res, raw = get(itemDownloadPath(folder.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusUnprocessableEntity, "invalid_archive_name")
	if problem := downloadProblem(t, res, raw); !strings.Contains(problem.Detail, strconv.Quote(unsafe)) {
		t.Fatalf("invalid archive name response did not identify the item: %+v", problem)
	}
}

func TestDriveDownloadsNamedFolderCanBeOnlyRootItem(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Welcome.md"), []byte("# Welcome"))
	scanDriveDownloads(t, f.TI)
	items := listDrive(t, f.TI, f.AliceCookie, "").Items
	if len(items) != 1 || items[0].Name != "Notes" {
		t.Fatalf("expected Notes to be the only root item, got %+v", items)
	}
	folder := items[0]
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemDownloadPath(folder.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Notes.zip", "application/zip")
	assertArchiveEntries(t, raw, map[string]string{"Welcome.md": "# Welcome"})

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, selectionDownloadPath(folder.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	assertAttachment(t, res, "Drive selection.zip", "application/zip")
	assertArchiveEntries(t, raw, map[string]string{"Notes/": "", "Notes/Welcome.md": "# Welcome"})
}

func TestDriveDownloadsEnforceConfiguredArchiveBounds(t *testing.T) {
	t.Parallel()
	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_DRIVE_ARCHIVE_MAX_ENTRIES": "3",
	}), testutil.WithTOMLBytes([]byte("[drive]\narchive_max_bytes = 8\n")))
	user, cookie := apiclient.SetupAdmin(t, ti, "owner@example.test", "owner", testPassword)
	root := ti.WorkspaceStoragePath(t, user.WorkspaceID)
	first := filepath.Join(root, "Files", "first.txt")
	apiclient.WriteFixtureFile(t, first, []byte("1234"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "second.txt"), []byte("5678"))
	scanDriveDownloads(t, ti)
	folder := driveItemNamed(t, listDrive(t, ti, cookie, "").Items, "Files")
	endpoint := itemDownloadPath(folder.ID)
	res, raw := apiclient.DoJSON(t, ti, http.MethodGet, endpoint, nil, cookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	assertArchiveEntries(t, raw, map[string]string{"first.txt": "1234", "second.txt": "5678"})
	assertLimit := func() {
		t.Helper()
		for _, path := range []string{endpoint, endpoint + "?check=true"} {
			res, raw := apiclient.DoJSON(t, ti, http.MethodGet, path, nil, cookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusRequestEntityTooLarge, "archive_limit_exceeded")
			downloadProblem(t, res, raw)
		}
	}
	apiclient.WriteFixtureFile(t, first, []byte("12345"))
	assertLimit() // Uses live size despite the indexed four bytes.
	apiclient.WriteFixtureFile(t, first, []byte("1"))
	if err := os.Mkdir(filepath.Join(root, "Files", "Another folder"), 0o750); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, ti)
	assertLimit() // Empty folders count towards the entry cap.
}

func TestDriveDownloadsAbortHTTPWhenAnArchiveEntryChanges(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	// The first file's compressed bytes exceed the loopback socket buffers.
	// With the client paused after the header, the second file cannot have
	// been streamed yet.
	data := make([]byte, 16<<20)
	if _, err := rand.Read(data); err != nil {
		t.Fatal(err)
	}
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files/first.bin"), data)
	last := filepath.Join(root, "Files/last.txt")
	apiclient.WriteFixtureFile(t, last, []byte("planned"))
	scanDriveDownloads(t, f.TI)
	folder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.TI.URL+itemDownloadPath(folder.ID), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.AliceCookie)
	res, err := f.TI.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	apiclient.AssertStatus(t, res, nil, http.StatusOK, "")
	assertAttachment(t, res, "Files.zip", "application/zip")
	var signature [4]byte
	if _, err := io.ReadFull(res.Body, signature[:]); err != nil || string(signature[:]) != "PK\x03\x04" {
		t.Fatalf("ZIP did not start streaming: %q, %v", signature, err)
	}
	apiclient.WriteFixtureFile(t, last, []byte("changed during the HTTP stream"))
	if _, err := io.Copy(io.Discard, res.Body); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("expected HTTP connection to abort, got %v", err)
	}
}

func TestDriveDownloadsHonorBearerReadScope(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	file := seedDownloadFile(t, f, "private.txt", "alice only")
	for _, test := range []struct {
		cookie *http.Cookie
		scope  string
		status int
		code   string
	}{
		{f.AliceCookie, auth.ScopeRead, http.StatusOK, ""},
		{f.AliceCookie, auth.ScopeWrite, http.StatusForbidden, "insufficient_scope"},
		{f.BobCookie, auth.ScopeRead, http.StatusNotFound, "not_found"},
	} {
		status, token := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, test.cookie, test.scope))
		if status != http.StatusOK || token.Access == "" {
			t.Fatalf("OAuth exchange returned %d", status)
		}
		for _, endpoint := range []string{itemDownloadPath(file.ID), selectionDownloadPath(file.ID)} {
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, nil, apiclient.BearerHeader(token.Access))
			apiclient.AssertStatus(t, res, raw, test.status, test.code)
		}
	}
}

func TestDriveWriteETagMIMETypeAndDownloadHeaderLocal(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)

	folder := driveCreateFolder(t, f, "", "Docs", nil)
	if folder.WriteETag != "" || folder.MIMEType != "" {
		t.Fatalf("folder should omit write_etag and mime_type, got write_etag=%q mime_type=%q", folder.WriteETag, folder.MIMEType)
	}

	uploaded := successfulUpload(t, f, folder.ID, "plan.md", []byte("# Plan v1\n"), nil)
	if uploaded.WriteETag == "" || uploaded.WriteETag != uploaded.ETag {
		t.Fatalf("upload write_etag = %q, want non-empty matching ETag %q", uploaded.WriteETag, uploaded.ETag)
	}
	if uploaded.MIMEType != "text/markdown" {
		t.Fatalf("upload mime_type = %q, want text/markdown", uploaded.MIMEType)
	}

	pdf := successfulUpload(t, f, folder.ID, "report.pdf", []byte("%PDF-1.7\n"), nil)
	if pdf.MIMEType != "application/pdf" {
		t.Fatalf("pdf mime_type = %q, want application/pdf", pdf.MIMEType)
	}
	unknown := successfulUpload(t, f, folder.ID, "blob.outposttestunknownext", []byte{0x01, 0x02}, nil)
	if unknown.MIMEType != "application/octet-stream" {
		t.Fatalf("unknown ext mime_type = %q, want application/octet-stream", unknown.MIMEType)
	}

	// Single-item GET returns write_etag and mime_type.
	fetched := getDriveItem(t, f.TI, f.AliceCookie, uploaded.ID)
	if fetched.WriteETag != uploaded.WriteETag || fetched.MIMEType != "text/markdown" {
		t.Fatalf("GET item got write_etag=%q mime_type=%q, want %q / text/markdown", fetched.WriteETag, fetched.MIMEType, uploaded.WriteETag)
	}

	// Both default name-index List and non-name-sorted List derive write_etag and mime_type from SQLite.
	for _, query := range []string{"?parent_id=" + folder.ID, "?parent_id=" + folder.ID + "&sort=modified"} {
		items := listDrive(t, f.TI, f.AliceCookie, query).Items
		listed := driveItemNamed(t, items, "plan.md")
		if listed.WriteETag != uploaded.WriteETag || listed.MIMEType != "text/markdown" {
			t.Fatalf("List(%s) got write_etag=%q mime_type=%q, want %q / text/markdown", query, listed.WriteETag, listed.MIMEType, uploaded.WriteETag)
		}
	}

	// GET and HEAD /download emit X-Outpost-Write-ETag while keeping ETag (ContentETag) unchanged.
	dlEndpoint := itemDownloadPath(uploaded.ID)
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, dlEndpoint, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	contentTag := res.Header.Get("ETag")
	writeTag := res.Header.Get("X-Outpost-Write-ETag")
	if contentTag == "" || writeTag != uploaded.WriteETag || contentTag == writeTag {
		t.Fatalf("GET /download headers: ETag=%q X-Outpost-Write-ETag=%q (want distinct write_etag=%q)", contentTag, writeTag, uploaded.WriteETag)
	}

	// HEAD /download (200) emits both ETag and X-Outpost-Write-ETag.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodHead, dlEndpoint, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if res.Header.Get("ETag") != contentTag || res.Header.Get("X-Outpost-Write-ETag") != writeTag {
		t.Fatalf("HEAD /download headers: ETag=%q X-Outpost-Write-ETag=%q", res.Header.Get("ETag"), res.Header.Get("X-Outpost-Write-ETag"))
	}

	// 206 Partial Content emits X-Outpost-Write-ETag.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, dlEndpoint, nil, f.AliceCookie, map[string]string{"Range": "bytes=0-3"})
	apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
	if res.Header.Get("ETag") != contentTag || res.Header.Get("X-Outpost-Write-ETag") != writeTag {
		t.Fatalf("206 /download headers: ETag=%q X-Outpost-Write-ETag=%q", res.Header.Get("ETag"), res.Header.Get("X-Outpost-Write-ETag"))
	}

	// 304 Not Modified on GET and HEAD emits X-Outpost-Write-ETag.
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		res, raw = apiclient.DoJSON(t, f.TI, method, dlEndpoint, nil, f.AliceCookie, map[string]string{"If-None-Match": contentTag})
		apiclient.AssertStatus(t, res, raw, http.StatusNotModified, "")
		if res.Header.Get("ETag") != contentTag || res.Header.Get("X-Outpost-Write-ETag") != writeTag {
			t.Fatalf("304 %s /download headers: ETag=%q X-Outpost-Write-ETag=%q", method, res.Header.Get("ETag"), res.Header.Get("X-Outpost-Write-ETag"))
		}
	}

	// Folder ZIP, selection ZIP, and /content omit X-Outpost-Write-ETag.
	for _, endpoint := range []string{itemDownloadPath(folder.ID), selectionDownloadPath(uploaded.ID), driveItemsPath + "/" + uploaded.ID + "/content"} {
		res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		if got := res.Header.Get("X-Outpost-Write-ETag"); got != "" {
			t.Fatalf("%s unexpectedly emitted X-Outpost-Write-ETag=%q", endpoint, got)
		}
	}

	// Edit-in-place round-trip: X-Outpost-Write-ETag succeeds with collision=replace If-Match; stale fails with 412.
	replaceHeaders := apiclient.SameOriginHeaders(f.TI)
	replaceHeaders["If-Match"] = writeTag
	res, raw = uploadBytes(t, f.TI, uploadURL(folder.ID, "plan.md", "replace"), []byte("# Plan v2\n"), f.AliceCookie, replaceHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	replaced := apiclient.Decode[drive.UploadResult](t, raw)
	if replaced.ID != uploaded.ID || replaced.WriteETag == "" || replaced.WriteETag != replaced.ETag || replaced.WriteETag == writeTag {
		t.Fatalf("unexpected replace result: %+v (old write_etag=%q)", replaced, writeTag)
	}

	// Reusing the stale X-Outpost-Write-ETag fails with 412 version_conflict.
	res, raw = uploadBytes(t, f.TI, uploadURL(folder.ID, "plan.md", "replace"), []byte("# Plan stale\n"), f.AliceCookie, replaceHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

	// Prove List never stats disk: externally edit the file on disk without rescanning.
	// List continues returning the indexed write_etag, while single-item GET observes the live write_etag.
	localPath := filepath.Join(f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID), "Docs", "plan.md")
	apiclient.WriteFixtureFile(t, localPath, []byte("# Plan v3 external\n"))
	listedBeforeScan := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, "plan.md")
	if listedBeforeScan.WriteETag != replaced.WriteETag {
		t.Fatalf("List unexpectedly statted disk: got write_etag=%q, want indexed %q", listedBeforeScan.WriteETag, replaced.WriteETag)
	}
	liveGet := getDriveItem(t, f.TI, f.AliceCookie, uploaded.ID)
	if liveGet.WriteETag == "" || liveGet.WriteETag == replaced.WriteETag {
		t.Fatalf("GET item did not observe live write_etag after external edit: got %q (old %q)", liveGet.WriteETag, replaced.WriteETag)
	}

	// Unknown SQLite version metadata omits write_etag in List rather than statting disk.
	if _, err := f.TI.DB.Writer().ExecContext(t.Context(),
		`UPDATE drive_items SET local_version = '', self_write = '' WHERE workspace_id = ? AND id = ?`,
		f.Alice.WorkspaceID, uploaded.ID,
	); err != nil {
		t.Fatalf("clear local_version: %v", err)
	}
	listedUnknown := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+folder.ID).Items, "plan.md")
	if listedUnknown.WriteETag != "" {
		t.Fatalf("List with unknown local_version returned write_etag=%q, want empty", listedUnknown.WriteETag)
	}
}
