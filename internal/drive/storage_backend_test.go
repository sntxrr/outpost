package drive

import (
	"bytes"
	"crypto/md5"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

type conformanceS3Object struct {
	data     []byte
	etag     string
	modTime  time.Time
	mutation string
}

// conformanceStubS3 is an in-process S3-compatible HTTP server supporting the
// primitives exercised by storageBackend conformance tests (ListObjectsV2,
// HeadObject, GetObject with Range/If-Match, PutObject with conditional
// headers, DeleteObject with If-Match, and optional ADR-0021 501 fallback mode).
type conformanceStubS3 struct {
	mu          sync.Mutex
	server      *httptest.Server
	bucket      string
	objects     map[string]conformanceS3Object
	version     int
	rejectConds bool // Return 501 NotImplemented on conditional writes/deletes.
	beforePut   func(key string)
	now         func() time.Time
}

func newConformanceStubS3(t *testing.T, bucket string, rejectConds bool, now func() time.Time) *conformanceStubS3 {
	t.Helper()
	s := &conformanceStubS3{
		bucket:      bucket,
		objects:     make(map[string]conformanceS3Object),
		rejectConds: rejectConds,
		now:         now,
	}
	s.server = httptest.NewServer(http.HandlerFunc(s.serveHTTP))
	t.Cleanup(s.server.Close)
	return s
}

func (s *conformanceStubS3) serveHTTP(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/")
	reqBucket, key, _ := strings.Cut(trimmed, "/")
	if reqBucket != s.bucket {
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `<Error><Code>NoSuchBucket</Code></Error>`)
		return
	}
	raw, _ := io.ReadAll(r.Body)

	if r.Method == http.MethodPut {
		s.mu.Lock()
		hook := s.beforePut
		s.mu.Unlock()
		if hook != nil {
			hook(key)
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if (r.Method == http.MethodPut || r.Method == http.MethodDelete) && s.rejectConds {
		if r.Header.Get("If-Match") != "" || r.Header.Get("If-None-Match") != "" {
			w.WriteHeader(http.StatusNotImplemented)
			_, _ = io.WriteString(w, `<Error><Code>NotImplemented</Code></Error>`)
			return
		}
	}

	switch {
	case r.Method == http.MethodGet && key == "" && r.URL.Query().Get("list-type") == "2":
		prefix := r.URL.Query().Get("prefix")
		delimiter := r.URL.Query().Get("delimiter")
		encodingType := r.URL.Query().Get("encoding-type")
		maxKeys := 1000
		if rawMax := r.URL.Query().Get("max-keys"); rawMax != "" {
			if n, err := strconv.Atoi(rawMax); err == nil && n > 0 {
				maxKeys = n
			}
		}
		common := make(map[string]bool)
		var keys []string
		for k := range s.objects {
			rel, ok := strings.CutPrefix(k, prefix)
			if !ok {
				continue
			}
			if head, _, split := strings.Cut(rel, delimiter); delimiter != "" && split {
				dir := prefix + head + delimiter
				if !common[dir] {
					common[dir] = true
					keys = append(keys, dir)
				}
				continue
			}
			keys = append(keys, k)
		}
		sort.Strings(keys)
		var resp struct {
			XMLName        xml.Name                  `xml:"ListBucketResult"`
			IsTruncated    bool                      `xml:"IsTruncated"`
			EncodingType   string                    `xml:"EncodingType,omitempty"`
			CommonPrefixes []struct{ Prefix string } `xml:"CommonPrefixes"`
			Contents       []struct {
				Key          string `xml:"Key"`
				LastModified string `xml:"LastModified"`
				ETag         string `xml:"ETag"`
				Size         int64  `xml:"Size"`
			} `xml:"Contents"`
		}
		resp.EncodingType = encodingType
		count := 0
		for _, k := range keys {
			if count >= maxKeys {
				resp.IsTruncated = true
				break
			}
			count++
			wireKey := k
			if encodingType == "url" {
				wireKey = url.QueryEscape(k)
			}
			if common[k] {
				resp.CommonPrefixes = append(resp.CommonPrefixes, struct{ Prefix string }{wireKey})
				continue
			}
			obj := s.objects[k]
			resp.Contents = append(resp.Contents, struct {
				Key          string `xml:"Key"`
				LastModified string `xml:"LastModified"`
				ETag         string `xml:"ETag"`
				Size         int64  `xml:"Size"`
			}{
				Key:          wireKey,
				LastModified: obj.modTime.UTC().Format(time.RFC3339Nano),
				ETag:         quoteS3ETag(obj.etag),
				Size:         int64(len(obj.data)),
			})
		}
		w.Header().Set("Content-Type", "application/xml")
		_ = xml.NewEncoder(w).Encode(resp)

	case r.Method == http.MethodHead || r.Method == http.MethodGet:
		obj, ok := s.objects[key]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if match := r.Header.Get("If-Match"); match != "" && quoteS3ETag(obj.etag) != match {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		w.Header().Set("ETag", quoteS3ETag(obj.etag))
		w.Header().Set("Last-Modified", obj.modTime.UTC().Format(http.TimeFormat))
		if obj.mutation != "" {
			w.Header().Set("X-Amz-Meta-Outpost-Mutation", obj.mutation)
		}
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
			w.WriteHeader(http.StatusOK)
			return
		}
		data := obj.data
		status := http.StatusOK
		if rangeHdr := r.Header.Get("Range"); rangeHdr != "" {
			start, end, ok := ParseSingleByteRange(rangeHdr, int64(len(obj.data)))
			if !ok {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			data = obj.data[start : end+1]
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(obj.data)))
			status = http.StatusPartialContent
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(status)
		_, _ = w.Write(data)

	case r.Method == http.MethodPut:
		obj, exists := s.objects[key]
		if match := r.Header.Get("If-Match"); match != "" && (!exists || quoteS3ETag(obj.etag) != match) {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		if r.Header.Get("If-None-Match") == "*" && exists {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		s.version++
		sum := md5.Sum(append(append([]byte(nil), raw...), byte(s.version)))
		etag := hex.EncodeToString(sum[:])
		s.objects[key] = conformanceS3Object{
			data:     append([]byte(nil), raw...),
			etag:     etag,
			modTime:  s.now().UTC().Truncate(time.Second),
			mutation: r.Header.Get("X-Amz-Meta-Outpost-Mutation"),
		}
		w.Header().Set("ETag", quoteS3ETag(etag))
		w.WriteHeader(http.StatusOK)

	case r.Method == http.MethodDelete:
		obj, exists := s.objects[key]
		if match := r.Header.Get("If-Match"); match != "" && (!exists || quoteS3ETag(obj.etag) != match) {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		delete(s.objects, key)
		w.WriteHeader(http.StatusNoContent)

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

type backendFixture struct {
	backend storageBackend
	staging *os.Root
	advance func()
}

func (f *backendFixture) stageFile(t *testing.T, body []byte) string {
	t.Helper()
	name := ".outpost.upload.test." + uuid.NewString() + ".tmp"
	if err := stageBytes(f.staging, name, bytes.NewReader(body)); err != nil {
		t.Fatalf("stageBytes: %v", err)
	}
	t.Cleanup(func() { _ = f.staging.Remove(name) })
	return name
}

func newConformanceBackendFixtures(t *testing.T) []struct {
	name    string
	kind    string
	factory func(t *testing.T) *backendFixture
} {
	t.Helper()
	return []struct {
		name    string
		kind    string
		factory func(t *testing.T) *backendFixture
	}{
		{
			name: "local",
			kind: StorageBackendLocal,
			factory: func(t *testing.T) *backendFixture {
				t.Helper()
				rootDir := t.TempDir()
				stageDir := t.TempDir()
				root, err := os.OpenRoot(rootDir)
				if err != nil {
					t.Fatalf("os.OpenRoot(root): %v", err)
				}
				staging, err := os.OpenRoot(stageDir)
				if err != nil {
					_ = root.Close()
					t.Fatalf("os.OpenRoot(stage): %v", err)
				}
				b := newLocalStorageBackend(root, "ws_conformance_local", true)
				t.Cleanup(func() {
					_ = b.Close()
					_ = staging.Close()
				})
				return &backendFixture{backend: b, staging: staging, advance: func() {}}
			},
		},
		{
			name: "s3",
			kind: StorageBackendS3,
			factory: func(t *testing.T) *backendFixture {
				t.Helper()
				return newS3ConformanceFixture(t, false)
			},
		},
		{
			name: "s3-fallback",
			kind: StorageBackendS3,
			factory: func(t *testing.T) *backendFixture {
				t.Helper()
				return newS3ConformanceFixture(t, true)
			},
		},
	}
}

func newS3ConformanceFixture(t *testing.T, fallback bool) *backendFixture {
	t.Helper()
	fc := clock.NewFake(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
	stub := newConformanceStubS3(t, "conformance-bucket", fallback, fc.Now)
	cfg := config.S3Settings{
		Endpoint:        stub.server.URL,
		Region:          "us-east-1",
		Bucket:          "conformance-bucket",
		Prefix:          "ws",
		PathStyle:       true,
		AccessKeyID:     "AKIAUNITTEST1234",
		SecretAccessKey: "unit-test-secret-key-5678",
	}
	client := newS3Client(cfg, stub.server.Client(), fc)
	client.locks = &s3KeyLocks{}
	if fallback {
		mode := new(atomic.Uint32)
		mode.Store(s3NoConditionalWrites)
		client.mode = mode
	}
	target := s3WorkspaceTarget{
		permissions: s3Delete,
		cfg:         cfg,
		prefix:      "ws/alice",
	}
	stageDir := t.TempDir()
	staging, err := os.OpenRoot(stageDir)
	if err != nil {
		t.Fatalf("os.OpenRoot(stage): %v", err)
	}
	b := newS3StorageBackend(target, client)
	t.Cleanup(func() {
		_ = b.Close()
		_ = staging.Close()
	})
	return &backendFixture{
		backend: b,
		staging: staging,
		advance: func() { fc.Advance(time.Second) },
	}
}

// TestStorageBackendConformance runs the shared Storage Backend primitive
// contract against Local (temp dir), S3 (conditional writes), and S3 (ADR-0021
// compare-and-write fallback with per-key locking).
func TestStorageBackendConformance(t *testing.T) {
	t.Parallel()
	for _, adapter := range newConformanceBackendFixtures(t) {
		t.Run(adapter.name, func(t *testing.T) {
			t.Parallel()

			t.Run("FolderCreationAndRequire", func(t *testing.T) {
				t.Parallel()
				ctx := t.Context()
				fx := adapter.factory(t)
				b := fx.backend

				if b.Kind() != adapter.kind {
					t.Fatalf("Kind() = %q, want %q", b.Kind(), adapter.kind)
				}
				if err := b.RequireFolder(ctx, "."); err != nil {
					t.Fatalf("RequireFolder(.): %v", err)
				}
				if err := b.RequireFolder(ctx, "Missing"); !errors.Is(err, ErrNotFound) {
					t.Fatalf("RequireFolder(Missing) = %v, want ErrNotFound", err)
				}

				created, err := b.CreateFolder(ctx, ".", "Docs", false)
				if err != nil {
					t.Fatalf("CreateFolder(Docs): %v", err)
				}
				if created.Created == nil || created.Existing != nil || created.Created.relPath != "Docs" {
					t.Fatalf("unexpected create result: %+v", created)
				}
				if err := b.RequireFolder(ctx, "Docs"); err != nil {
					t.Fatalf("RequireFolder(Docs): %v", err)
				}
				stat, err := b.Stat(ctx, "Docs", storageStatOptions{Kind: "folder", VerifyFolderPresence: true})
				if err != nil || stat.Kind != storageEntryFolder {
					t.Fatalf("Stat(Docs) = (%+v, %v), want folder", stat, err)
				}

				if _, err := b.CreateFolder(ctx, "Docs", "Sub", false); err != nil {
					t.Fatalf("CreateFolder(Docs/Sub): %v", err)
				}
				if err := b.RequireFolder(ctx, "Docs/Sub"); err != nil {
					t.Fatalf("RequireFolder(Docs/Sub): %v", err)
				}

				if _, err := b.CreateFolder(ctx, "NoSuchParent", "Child", false); !errors.Is(err, ErrNotFound) {
					t.Fatalf("CreateFolder under missing parent = %v, want ErrNotFound", err)
				}

				// Exact and case-folded duplicates fail when reuseExisting is false.
				for _, dup := range []string{"Docs", "docs", "DOCS"} {
					if _, err := b.CreateFolder(ctx, ".", dup, false); !errors.Is(err, ErrNameTaken) {
						t.Fatalf("CreateFolder(%q, reuse=false) = %v, want ErrNameTaken", dup, err)
					}
				}

				// Unicode NFC/NFD collision.
				if _, err := b.CreateFolder(ctx, ".", "Caf\u00e9", false); err != nil {
					t.Fatalf("CreateFolder(Café): %v", err)
				}
				if _, err := b.CreateFolder(ctx, ".", "Cafe\u0301", false); !errors.Is(err, ErrNameTaken) {
					t.Fatalf("CreateFolder(NFD Café, reuse=false) = %v, want ErrNameTaken", err)
				}

				// reuseExisting returns the existing folder spelling without recreating it.
				reused, err := b.CreateFolder(ctx, ".", "docs", true)
				if err != nil {
					t.Fatalf("CreateFolder(docs, reuse=true): %v", err)
				}
				if reused.Created != nil || reused.Existing == nil || reused.Existing.relPath != "Docs" {
					t.Fatalf("reuseExisting result = %+v, want Existing=Docs", reused)
				}

				// reuseExisting still rejects a collision with an existing file.
				stage := fx.stageFile(t, []byte("file-bytes"))
				if _, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: stage, ParentPath: ".", Name: "Notes.md",
				}); err != nil {
					t.Fatalf("WriteStaged(Notes.md): %v", err)
				}
				if _, err := b.CreateFolder(ctx, ".", "notes.md", true); !errors.Is(err, ErrNameTaken) {
					t.Fatalf("CreateFolder over existing file = %v, want ErrNameTaken", err)
				}
			})

			t.Run("StagedWriteAndConflicts", func(t *testing.T) {
				t.Parallel()
				ctx := t.Context()
				fx := adapter.factory(t)
				b := fx.backend

				if _, err := b.CreateFolder(ctx, ".", "Docs", false); err != nil {
					t.Fatalf("CreateFolder(Docs): %v", err)
				}

				// Missing parent fails with ErrNotFound.
				missingStage := fx.stageFile(t, []byte("orphan"))
				if _, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: missingStage, ParentPath: "Missing", Name: "a.txt",
				}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("WriteStaged missing parent = %v, want ErrNotFound", err)
				}

				// Initial create.
				stage1 := fx.stageFile(t, []byte("version one"))
				res1, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: stage1, ParentPath: "Docs", Name: "Report.txt",
				})
				if err != nil {
					t.Fatalf("WriteStaged create: %v", err)
				}
				if res1.WriteETag == "" || res1.Found.relPath != "Docs/Report.txt" {
					t.Fatalf("unexpected create result: %+v", res1)
				}

				// Duplicate without KeepBoth returns UploadConflict matching ErrNameTaken.
				dupStage := fx.stageFile(t, []byte("duplicate"))
				_, err = b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: dupStage, ParentPath: "Docs", Name: "report.txt",
				})
				var conflict *UploadConflict
				if !errors.Is(err, ErrNameTaken) || !errors.As(err, &conflict) || conflict.Stale || conflict.Name != "Report.txt" || conflict.ETag != res1.WriteETag {
					t.Fatalf("duplicate create err = %v (conflict=%+v), want non-stale UploadConflict(Report.txt, %s)", err, conflict, res1.WriteETag)
				}

				// KeepBoth writes a numbered sibling without disturbing the original.
				kbStage := fx.stageFile(t, []byte("kept sibling"))
				kbRes, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: kbStage, ParentPath: "Docs", Name: "Report.txt", KeepBoth: true,
				})
				if err != nil {
					t.Fatalf("WriteStaged KeepBoth: %v", err)
				}
				if kbRes.Found.relPath == "Docs/Report.txt" || !strings.HasPrefix(kbRes.Found.relPath, "Docs/Report (") {
					t.Fatalf("KeepBoth relPath = %q, want numbered sibling", kbRes.Found.relPath)
				}
				origRead, err := b.OpenRead(ctx, "Docs/Report.txt", storageReadOptions{})
				if err != nil {
					t.Fatalf("OpenRead original: %v", err)
				}
				origBytes, _ := io.ReadAll(origRead.Content.Reader)
				_ = origRead.Content.Reader.Close()
				if string(origBytes) != "version one" {
					t.Fatalf("original bytes = %q, want %q", origBytes, "version one")
				}

				// Conditional replace with matching IfMatch succeeds.
				fx.advance()
				stage2 := fx.stageFile(t, []byte("version two updated"))
				res2, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: stage2, ParentPath: "Docs", Name: "report.txt", IfMatch: res1.WriteETag,
				})
				if err != nil {
					t.Fatalf("WriteStaged replace: %v", err)
				}
				if res2.WriteETag == "" || res2.WriteETag == res1.WriteETag || res2.Found.relPath != "Docs/Report.txt" {
					t.Fatalf("unexpected replace result: %+v (old ETag=%s)", res2, res1.WriteETag)
				}

				// Stale replace with old IfMatch returns stale UploadConflict.
				staleStage := fx.stageFile(t, []byte("stale overwrite"))
				_, err = b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: staleStage, ParentPath: "Docs", Name: "Report.txt", IfMatch: res1.WriteETag,
				})
				conflict = nil
				if !errors.As(err, &conflict) || !conflict.Stale || conflict.ETag != res2.WriteETag {
					t.Fatalf("stale replace err = %v (conflict=%+v), want stale UploadConflict(%s)", err, conflict, res2.WriteETag)
				}

				// ExactName replace succeeds with current ETag and fails on missing file.
				fx.advance()
				stage3 := fx.stageFile(t, []byte("version three exact"))
				res3, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: stage3, ParentPath: "Docs", Name: "Report.txt", IfMatch: res2.WriteETag, ExactName: true, PreserveMode: true,
				})
				if err != nil {
					t.Fatalf("WriteStaged ExactName replace: %v", err)
				}
				if res3.WriteETag == "" || res3.WriteETag == res2.WriteETag {
					t.Fatalf("ExactName replace ETag = %q, want new ETag", res3.WriteETag)
				}
				missingExactStage := fx.stageFile(t, []byte("nope"))
				if _, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: missingExactStage, ParentPath: "Docs", Name: "Missing.md", IfMatch: res3.WriteETag, ExactName: true,
				}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("ExactName replace missing file = %v, want ErrNotFound", err)
				}
			})

			t.Run("StatAndOpenRead", func(t *testing.T) {
				t.Parallel()
				ctx := t.Context()
				fx := adapter.factory(t)
				b := fx.backend

				if _, err := b.Stat(ctx, "missing.txt", storageStatOptions{}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("Stat(missing) = %v, want ErrNotFound", err)
				}
				if _, err := b.OpenRead(ctx, "missing.txt", storageReadOptions{}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("OpenRead(missing) = %v, want ErrNotFound", err)
				}

				payload := []byte("0123456789abcdefghijklmnopqrstuvwxyz")
				stage := fx.stageFile(t, payload)
				written, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: stage, ParentPath: ".", Name: "sample.bin",
				})
				if err != nil {
					t.Fatalf("WriteStaged: %v", err)
				}

				stat, err := b.Stat(ctx, "sample.bin", storageStatOptions{})
				if err != nil {
					t.Fatalf("Stat(sample.bin): %v", err)
				}
				if stat.Kind != storageEntryFile || stat.Size != int64(len(payload)) || stat.ContentETag == "" || stat.WriteETag != written.WriteETag || stat.Version == "" {
					t.Fatalf("unexpected Stat: %+v", stat)
				}

				readRes, err := b.OpenRead(ctx, "sample.bin", storageReadOptions{ItemID: "itm_test", Name: "sample.bin"})
				if err != nil {
					t.Fatalf("OpenRead: %v", err)
				}
				defer readRes.Content.Reader.Close()
				if readRes.Content.Size != int64(len(payload)) || readRes.Content.ETag != stat.ContentETag || readRes.WriteETag != stat.WriteETag {
					t.Fatalf("OpenRead metadata mismatch: content=%+v writeETag=%q stat=%+v", readRes.Content, readRes.WriteETag, stat)
				}

				// Verify io.ReaderAt at arbitrary offsets.
				ra, ok := readRes.Content.Reader.(io.ReaderAt)
				if !ok {
					t.Fatalf("Content.Reader (%T) does not implement io.ReaderAt", readRes.Content.Reader)
				}
				buf := make([]byte, 6)
				n, err := ra.ReadAt(buf, 10)
				if err != nil || n != 6 || string(buf) != "abcdef" {
					t.Fatalf("ReadAt(10, 6) = (%d, %q, %v), want (6, %q, nil)", n, buf, err, "abcdef")
				}

				// Verify Seek + sequential Read.
				if off, err := readRes.Content.Reader.Seek(4, io.SeekStart); err != nil || off != 4 {
					t.Fatalf("Seek(4) = (%d, %v)", off, err)
				}
				tail, err := io.ReadAll(readRes.Content.Reader)
				if err != nil || string(tail) != string(payload[4:]) {
					t.Fatalf("Read after Seek(4) = (%q, %v), want %q", tail, err, payload[4:])
				}

				// Verify 0-byte file read.
				emptyStage := fx.stageFile(t, nil)
				if _, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: emptyStage, ParentPath: ".", Name: "empty.txt",
				}); err != nil {
					t.Fatalf("WriteStaged(empty): %v", err)
				}
				emptyRead, err := b.OpenRead(ctx, "empty.txt", storageReadOptions{})
				if err != nil {
					t.Fatalf("OpenRead(empty): %v", err)
				}
				emptyData, err := io.ReadAll(emptyRead.Content.Reader)
				_ = emptyRead.Content.Reader.Close()
				if err != nil || len(emptyData) != 0 {
					t.Fatalf("empty file read = (%q, %v), want empty", emptyData, err)
				}

				// Immediate version-pinned read succeeds before overwrite and returns ErrContentChanged after.
				immRes, err := b.OpenRead(ctx, "sample.bin", storageReadOptions{
					ExpectedVersion:   stat.Version,
					ExpectedRawETag:   stat.RawETag,
					ExpectedSize:      stat.Size,
					CheckExpectedSize: true,
					Immediate:         true,
				})
				if err != nil {
					t.Fatalf("OpenRead(Immediate, matching version): %v", err)
				}
				immBytes, err := io.ReadAll(immRes.Content.Reader)
				_ = immRes.Content.Reader.Close()
				if err != nil || !bytes.Equal(immBytes, payload) {
					t.Fatalf("immediate read = (%q, %v), want %q", immBytes, err, payload)
				}

				fx.advance()
				replaceStage := fx.stageFile(t, []byte("brand new content"))
				if _, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: replaceStage, ParentPath: ".", Name: "sample.bin", IfMatch: stat.WriteETag,
				}); err != nil {
					t.Fatalf("WriteStaged replace: %v", err)
				}
				if _, err := b.OpenRead(ctx, "sample.bin", storageReadOptions{
					ExpectedVersion:   stat.Version,
					ExpectedRawETag:   stat.RawETag,
					ExpectedSize:      stat.Size,
					CheckExpectedSize: true,
					Immediate:         true,
				}); !errors.Is(err, ErrContentChanged) {
					t.Fatalf("OpenRead(Immediate, stale version) = %v, want ErrContentChanged", err)
				}
			})

			t.Run("EquivalentChildLookup", func(t *testing.T) {
				t.Parallel()
				ctx := t.Context()
				fx := adapter.factory(t)
				b := fx.backend

				if _, err := b.CreateFolder(ctx, ".", "Projects", false); err != nil {
					t.Fatalf("CreateFolder(Projects): %v", err)
				}
				stage := fx.stageFile(t, []byte("hello"))
				if _, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: stage, ParentPath: "Projects", Name: "Caf\u00e9.md",
				}); err != nil {
					t.Fatalf("WriteStaged(Café.md): %v", err)
				}

				// Exact and case-folded folder lookup.
				gotFolder, err := b.LookupEquivalentChild(ctx, ".", "projects", "")
				if err != nil || gotFolder.Name != "Projects" || gotFolder.Kind != storageEntryFolder {
					t.Fatalf("LookupEquivalentChild(projects) = (%+v, %v), want Projects folder", gotFolder, err)
				}

				// Case-folded + NFD file lookup.
				gotFile, err := b.LookupEquivalentChild(ctx, "Projects", "CAFE\u0301.MD", "")
				if err != nil || gotFile.Name != "Caf\u00e9.md" || gotFile.Kind != storageEntryFile {
					t.Fatalf("LookupEquivalentChild(NFD CAFE.MD) = (%+v, %v), want Café.md file", gotFile, err)
				}

				// Excluding the exact existing name allows a case-only rename check to pass.
				excluded, err := b.LookupEquivalentChild(ctx, "Projects", "caf\u00e9.md", "Caf\u00e9.md")
				if err != nil || excluded.Name != "" {
					t.Fatalf("LookupEquivalentChild with except = (%+v, %v), want empty", excluded, err)
				}

				// Missing child returns empty without error.
				missing, err := b.LookupEquivalentChild(ctx, "Projects", "none.md", "")
				if err != nil || missing.Name != "" {
					t.Fatalf("LookupEquivalentChild(missing) = (%+v, %v), want empty", missing, err)
				}
			})

			t.Run("DeleteEntry", func(t *testing.T) {
				t.Parallel()
				ctx := t.Context()
				fx := adapter.factory(t)
				b := fx.backend

				folderRes, err := b.CreateFolder(ctx, ".", "TempDir", false)
				if err != nil {
					t.Fatalf("CreateFolder(TempDir): %v", err)
				}
				stage := fx.stageFile(t, []byte("delete me"))
				fileRes, err := b.WriteStaged(ctx, storageStagedWrite{
					Staging: fx.staging, Stage: stage, ParentPath: "TempDir", Name: "item.txt",
				})
				if err != nil {
					t.Fatalf("WriteStaged: %v", err)
				}

				// Deleting a non-empty folder must fail without removing its child.
				if err := b.DeleteEntry(ctx, "TempDir", storageDeleteOptions{
					IsDir:         true,
					ExpectedInfo:  folderRes.Created.info,
					MutationToken: folderRes.DeleteToken,
				}); !errors.Is(err, ErrDestinationChanged) {
					t.Fatalf("DeleteEntry(non-empty folder) = %v, want ErrDestinationChanged", err)
				}

				// Deleting a file with a stale IfMatch fails and leaves the file intact.
				if err := b.DeleteEntry(ctx, "TempDir/item.txt", storageDeleteOptions{IfMatch: `"stale-etag"`}); !errors.Is(err, ErrDestinationChanged) {
					t.Fatalf("DeleteEntry(stale IfMatch) = %v, want ErrDestinationChanged", err)
				}

				// Deleting a file with matching IfMatch succeeds.
				if err := b.DeleteEntry(ctx, "TempDir/item.txt", storageDeleteOptions{IfMatch: fileRes.WriteETag}); err != nil {
					t.Fatalf("DeleteEntry(matching IfMatch): %v", err)
				}
				if _, err := b.Stat(ctx, "TempDir/item.txt", storageStatOptions{Kind: "file"}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("Stat after delete = %v, want ErrNotFound", err)
				}

				// Deleting the now-empty folder with its rollback token succeeds.
				if err := b.DeleteEntry(ctx, "TempDir", storageDeleteOptions{
					IsDir:         true,
					ExpectedInfo:  folderRes.Created.info,
					MutationToken: folderRes.DeleteToken,
				}); err != nil {
					t.Fatalf("DeleteEntry(empty folder): %v", err)
				}
				if err := b.RequireFolder(ctx, "TempDir"); !errors.Is(err, ErrNotFound) {
					t.Fatalf("RequireFolder after delete = %v, want ErrNotFound", err)
				}

				// Deleting a missing file or folder returns ErrNotFound.
				if err := b.DeleteEntry(ctx, "TempDir/item.txt", storageDeleteOptions{}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("DeleteEntry(missing file) = %v, want ErrNotFound", err)
				}
				if err := b.DeleteEntry(ctx, "TempDir", storageDeleteOptions{IsDir: true}); !errors.Is(err, ErrNotFound) {
					t.Fatalf("DeleteEntry(missing folder) = %v, want ErrNotFound", err)
				}
			})
		})
	}
}

// TestS3StorageBackendFallbackSerializesConcurrentWrites verifies that the S3
// adapter encapsulates ADR-0021 per-key locking across concurrent WriteStaged
// calls when the provider does not support conditional writes.
func TestS3StorageBackendFallbackSerializesConcurrentWrites(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
	stub := newConformanceStubS3(t, "fallback-bucket", true, fc.Now)

	inPut := make(chan struct{})
	releasePut := make(chan struct{})
	var firstHook sync.Once
	stub.beforePut = func(key string) {
		if strings.HasSuffix(key, "/race.txt") {
			firstHook.Do(func() {
				close(inPut)
				<-releasePut
			})
		}
	}

	locks := &s3KeyLocks{}
	secondWaiting := make(chan struct{})
	var waitOnce sync.Once
	locks.onWait = func(string) {
		waitOnce.Do(func() { close(secondWaiting) })
	}

	cfg := config.S3Settings{
		Endpoint:        stub.server.URL,
		Region:          "us-east-1",
		Bucket:          "fallback-bucket",
		Prefix:          "ws",
		PathStyle:       true,
		AccessKeyID:     "AKIAUNITTEST1234",
		SecretAccessKey: "unit-test-secret-key-5678",
	}
	client := newS3Client(cfg, stub.server.Client(), fc)
	client.locks = locks
	mode := new(atomic.Uint32)
	mode.Store(s3NoConditionalWrites)
	client.mode = mode
	b := newS3StorageBackend(s3WorkspaceTarget{permissions: s3Delete, cfg: cfg, prefix: "ws/alice"}, client)

	staging, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatalf("os.OpenRoot: %v", err)
	}
	defer staging.Close()
	stage1 := ".outpost.upload.test." + uuid.NewString() + ".tmp"
	stage2 := ".outpost.upload.test." + uuid.NewString() + ".tmp"
	if err := stageBytes(staging, stage1, strings.NewReader("first")); err != nil {
		t.Fatalf("stageBytes 1: %v", err)
	}
	if err := stageBytes(staging, stage2, strings.NewReader("second")); err != nil {
		t.Fatalf("stageBytes 2: %v", err)
	}

	errCh := make(chan error, 2)
	go func() {
		_, err := b.WriteStaged(ctx, storageStagedWrite{Staging: staging, Stage: stage1, ParentPath: ".", Name: "race.txt"})
		errCh <- err
	}()
	<-inPut
	go func() {
		_, err := b.WriteStaged(ctx, storageStagedWrite{Staging: staging, Stage: stage2, ParentPath: ".", Name: "race.txt"})
		errCh <- err
	}()
	<-secondWaiting
	close(releasePut)

	errA := <-errCh
	errB := <-errCh
	if (errA == nil) == (errB == nil) {
		t.Fatalf("expected exactly one winner and one conflict, got errA=%v errB=%v", errA, errB)
	}
	loser := errA
	if loser == nil {
		loser = errB
	}
	if !errors.Is(loser, ErrNameTaken) {
		t.Fatalf("losing concurrent create = %v, want ErrNameTaken", loser)
	}
}

func TestS3EquivalentChildIgnoresGhostCommonPrefix(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 4, 15, 10, 0, 0, 0, time.UTC))

	// Simulate a versioned S3 store (such as iDrive e2) where deleting a folder
	// leaves a delete marker so ListObjectsV2(delimiter="/") still reports
	// CommonPrefixes=["ws/alice/Test1/"], while ListObjectsV2(prefix="ws/alice/Test1/")
	// returns zero live objects.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		q := r.URL.Query()
		if q.Get("delimiter") == "/" && q.Get("prefix") == "ws/alice/" {
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?>` +
				`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
				`<Name>bucket</Name><Prefix>ws/alice/</Prefix><Delimiter>/</Delimiter>` +
				`<IsTruncated>false</IsTruncated>` +
				`<CommonPrefixes><Prefix>ws/alice/Test1/</Prefix></CommonPrefixes>` +
				`</ListBucketResult>`))
			return
		}
		if q.Get("prefix") == "ws/alice/Test1/" {
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?>` +
				`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
				`<Name>bucket</Name><Prefix>ws/alice/Test1/</Prefix>` +
				`<IsTruncated>false</IsTruncated>` +
				`</ListBucketResult>`))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)

	cfg := config.S3Settings{
		Endpoint:        srv.URL,
		Region:          "us-east-1",
		Bucket:          "bucket",
		AccessKeyID:     "test-access",
		SecretAccessKey: "test-secret",
		PathStyle:       true,
	}
	client := newS3Client(cfg, srv.Client(), fc)
	b := newS3StorageBackend(s3WorkspaceTarget{permissions: s3Delete, cfg: cfg, prefix: "ws/alice"}, client)

	child, err := b.LookupEquivalentChild(ctx, ".", "Test1", "new folder")
	if err != nil {
		t.Fatalf("LookupEquivalentChild(Test1) error = %v", err)
	}
	if child.Name != "" {
		t.Fatalf("LookupEquivalentChild(Test1) = %+v, want empty (ghost CommonPrefix must be ignored)", child)
	}
}
