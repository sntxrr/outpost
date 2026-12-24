package drive

import (
	"bytes"
	"context"
	"crypto/md5"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func openDispatchTestDB(t *testing.T, dataDir string, clk clock.Clock, logger *slog.Logger) *db.Store {
	t.Helper()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir, Clock: clk, Logger: logger})
	return store
}

type dispatchStubS3Object struct {
	data     []byte
	etag     string
	modTime  time.Time
	mutation string
}

type dispatchStubS3 struct {
	mu         sync.Mutex
	server     *httptest.Server
	bucket     string
	objects    map[string]dispatchStubS3Object
	denyDelete bool
	now        func() time.Time
}

func newDispatchStubS3(t *testing.T, bucket string, now func() time.Time) *dispatchStubS3 {
	t.Helper()
	s := &dispatchStubS3{
		bucket:  bucket,
		objects: make(map[string]dispatchStubS3Object),
		now:     now,
	}
	s.server = httptest.NewServer(http.HandlerFunc(s.serveHTTP))
	t.Cleanup(s.server.Close)
	return s
}

func (s *dispatchStubS3) setDenyDelete(deny bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.denyDelete = deny
}

func (s *dispatchStubS3) serveHTTP(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/")
	reqBucket, key, _ := strings.Cut(trimmed, "/")
	if reqBucket != s.bucket {
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `<Error><Code>NoSuchBucket</Code></Error>`)
		return
	}
	raw, _ := io.ReadAll(r.Body)

	s.mu.Lock()
	defer s.mu.Unlock()

	switch {
	case r.Method == http.MethodGet && key == "" && r.URL.Query().Get("list-type") == "2":
		prefix := r.URL.Query().Get("prefix")
		delimiter := r.URL.Query().Get("delimiter")
		encodingType := r.URL.Query().Get("encoding-type")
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
		for _, k := range keys {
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
		w.Header().Set("ETag", quoteS3ETag(obj.etag))
		w.Header().Set("Last-Modified", obj.modTime.UTC().Format(http.TimeFormat))
		w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
		if obj.mutation != "" {
			w.Header().Set("X-Amz-Meta-Outpost-Mutation", obj.mutation)
		}
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(obj.data)
		}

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
		sum := md5.Sum(raw)
		etag := hex.EncodeToString(sum[:])
		s.objects[key] = dispatchStubS3Object{
			data:     append([]byte(nil), raw...),
			etag:     etag,
			modTime:  s.now().UTC().Truncate(time.Second),
			mutation: r.Header.Get("X-Amz-Meta-Outpost-Mutation"),
		}
		w.Header().Set("ETag", quoteS3ETag(etag))
		w.WriteHeader(http.StatusOK)

	case r.Method == http.MethodDelete:
		if s.denyDelete {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `<Error><Code>AccessDenied</Code></Error>`)
			return
		}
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

type dispatchHarness struct {
	store       *db.Store
	clock       *clock.FakeClock
	svc         *Service
	jobs        *jobs.Manager
	jobWakeup   chan struct{}
	workspaceID string
	s3          *dispatchStubS3
}

func newDispatchHarness(t *testing.T, s3Mode bool, autoUpdate NoteAutoUpdateLinksFunc) *dispatchHarness {
	t.Helper()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	store := openDispatchTestDB(t, dataDir, fc, logger)
	syncSvc := wsync.NewService(store, fc)

	env := map[string]string{"OUTPOST_DATA_DIR": dataDir}
	var stubS3 *dispatchStubS3
	var s3HTTP *http.Client
	if s3Mode {
		stubS3 = newDispatchStubS3(t, "test-bucket", fc.Now)
		s3HTTP = stubS3.server.Client()
		env["OUTPOST_STORAGE_BACKEND"] = StorageBackendS3
		env["OUTPOST_STORAGE_S3_ENDPOINT"] = stubS3.server.URL
		env["OUTPOST_STORAGE_S3_REGION"] = "us-east-1"
		env["OUTPOST_STORAGE_S3_BUCKET"] = "test-bucket"
		env["OUTPOST_STORAGE_S3_PREFIX"] = "outpost"
		env["OUTPOST_STORAGE_S3_PATH_STYLE"] = "true"
		env["OUTPOST_STORAGE_S3_ACCESS_KEY_ID"] = "AKIAUNITTEST1234"
		env["OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY"] = "unit-test-secret-key-5678"
	}
	cfg, err := config.Resolve(config.Input{Env: env})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}

	svc, err := OpenWithOptions(ctx, Options{
		Config:              cfg,
		Store:               store,
		Clock:               fc,
		Sync:                syncSvc,
		Logger:              logger,
		S3HTTPClient:        s3HTTP,
		NoteAutoUpdateLinks: autoUpdate,
	})
	if err != nil {
		t.Fatalf("OpenWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	var mgr *jobs.Manager
	var wakeup chan struct{}
	if s3Mode {
		wakeup = make(chan struct{}, 1)
		mgr, err = jobs.NewManager(jobs.Options{
			Store:         store,
			Clock:         fc,
			Logger:        logger,
			LeaseDuration: 30 * time.Second,
			BaseBackoff:   5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("jobs.NewManager: %v", err)
		}
		if err := svc.RegisterS3Jobs(mgr); err != nil {
			t.Fatalf("RegisterS3Jobs: %v", err)
		}
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			svc.OnS3JobUpdated(job)
			select {
			case wakeup <- struct{}{}:
			default:
			}
		})
		if err := mgr.Start(context.Background()); err != nil {
			t.Fatalf("jobs.Start: %v", err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
		})
	}

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "ws_" + strings.TrimPrefix(userID, "usr_")
	now := fc.Now().UTC().Format(time.RFC3339Nano)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		slug, err := svc.AllocateSlug(ctx, q, "alice")
		if err != nil {
			return err
		}
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			PasswordHash: sql.NullString{String: "x", Valid: true}, IsAdmin: 0, Status: "active", StorageSlug: slug, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return svc.ProvisionNewTx(ctx, q, workspaceID, slug)
	}); err != nil {
		t.Fatalf("provision workspace: %v", err)
	}

	h := &dispatchHarness{
		store:       store,
		clock:       fc,
		svc:         svc,
		jobs:        mgr,
		jobWakeup:   wakeup,
		workspaceID: workspaceID,
		s3:          stubS3,
	}
	if s3Mode {
		h.waitForJobKind(t, s3SeedJobKind)
	}
	return h
}

func (h *dispatchHarness) waitForJobKind(t *testing.T, kind string) {
	t.Helper()
	ctx := t.Context()
	for {
		var status string
		var lastError sql.NullString
		err := h.store.Reader().QueryRowContext(ctx, `
			SELECT status, last_error FROM jobs
			WHERE workspace_id = ? AND kind = ?
			ORDER BY created_at DESC LIMIT 1
		`, h.workspaceID, kind).Scan(&status, &lastError)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("query job kind %q: %v", kind, err)
		}
		if err == nil {
			switch jobs.Status(status) {
			case jobs.StatusSucceeded:
				return
			case jobs.StatusFailed, jobs.StatusCancelled:
				t.Fatalf("job kind %q ended with status %s (err=%q)", kind, status, lastError.String)
			}
		}
		select {
		case <-h.jobWakeup:
		case <-ctx.Done():
			t.Fatalf("context cancelled waiting for job kind %q: %v", kind, ctx.Err())
		}
	}
}

func (h *dispatchHarness) waitForJobID(t *testing.T, jobID string) jobs.Job {
	t.Helper()
	ctx := t.Context()
	for {
		job, err := h.jobs.GetJobForWorkspace(ctx, jobID, h.workspaceID)
		if err != nil {
			t.Fatalf("GetJobForWorkspace(%s): %v", jobID, err)
		}
		switch job.Status {
		case jobs.StatusSucceeded:
			return job
		case jobs.StatusFailed, jobs.StatusCancelled:
			t.Fatalf("job %s ended with status %s (err=%v)", job.ID, job.Status, job.LastError)
		}
		select {
		case <-h.jobWakeup:
		case <-ctx.Done():
			t.Fatalf("context cancelled waiting for job %s: %v", jobID, ctx.Err())
		}
	}
}

func (h *dispatchHarness) createFolder(t *testing.T, parentID, name string) Item {
	t.Helper()
	var item Item
	if err := h.svc.WriteFolderCreation(t.Context(), h.workspaceID, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		item, _, err = h.svc.CreateFolderTx(ctx, q, h.workspaceID, parentID, name, false)
		return err
	}); err != nil {
		t.Fatalf("CreateFolderTx(%q): %v", name, err)
	}
	return item
}

func (h *dispatchHarness) notesFolderID(t *testing.T) string {
	t.Helper()
	folders, err := h.svc.ListNoteFolders(t.Context(), h.workspaceID)
	if err != nil {
		t.Fatalf("ListNoteFolders: %v", err)
	}
	if len(folders.Items) == 0 {
		t.Fatalf("expected Notes folder to exist, got %+v", folders)
	}
	return folders.Items[0].ID
}

func (h *dispatchHarness) jobPayload(t *testing.T, jobID string) s3MutationPayload {
	t.Helper()
	job, err := h.jobs.GetJobForWorkspace(t.Context(), jobID, h.workspaceID)
	if err != nil {
		t.Fatalf("GetJobForWorkspace(%s): %v", jobID, err)
	}
	var payload s3MutationPayload
	if err := json.Unmarshal(job.Payload, &payload); err != nil {
		t.Fatalf("unmarshal s3MutationPayload: %v", err)
	}
	return payload
}

func TestUnifiedMutationsLocalImmediateAndNoteLinkPreference(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	var autoUpdate atomic.Bool
	autoUpdate.Store(true)
	var prefErr atomic.Pointer[error]
	var prefCalls atomic.Int32
	reader := func(_ context.Context, _ string) (bool, error) {
		prefCalls.Add(1)
		if p := prefErr.Load(); p != nil && *p != nil {
			return false, *p
		}
		return autoUpdate.Load(), nil
	}

	h := newDispatchHarness(t, false, reader)
	notesID := h.notesFolderID(t)
	archive := h.createFolder(t, notesID, "Archive")
	scratch := h.createFolder(t, "", "Scratch")

	target, err := h.svc.CreateNote(ctx, h.workspaceID, notesID, "Target.md", []byte("# Target\n"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("CreateNote(Target): %v", err)
	}
	ref, err := h.svc.CreateNote(ctx, h.workspaceID, notesID, "Ref.md", []byte("See [[Target]].\n"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("CreateNote(Ref): %v", err)
	}

	// 1. Rename with NoteAutoUpdateLinks=true completes immediately and rewrites incoming link.
	ren1, err := h.svc.Rename(ctx, h.workspaceID, target.ID, "Renamed.md")
	if err != nil {
		t.Fatalf("Rename(auto=true): %v", err)
	}
	if ren1.Queued() || ren1.JobID != "" {
		t.Fatalf("expected immediate Local Rename outcome, got queued job %q", ren1.JobID)
	}
	if ren1.Immediate.Name != "Renamed.md" {
		t.Fatalf("Rename name = %q, want Renamed.md", ren1.Immediate.Name)
	}
	if ren1.Immediate.LinkUpdates == nil || ren1.Immediate.LinkUpdates.Updated != 1 {
		t.Fatalf("Rename(auto=true) LinkUpdates = %+v, want Updated=1", ren1.Immediate.LinkUpdates)
	}
	refDoc, err := h.svc.GetNote(ctx, h.workspaceID, ref.ID)
	if err != nil || !strings.Contains(refDoc.Content, "[[Renamed]]") {
		t.Fatalf("Ref.md after rename(auto=true) = (%q, %v), want [[Renamed]]", refDoc.Content, err)
	}

	// 2. Rename with NoteAutoUpdateLinks=false completes immediately without rewriting links.
	autoUpdate.Store(false)
	ren2, err := h.svc.Rename(ctx, h.workspaceID, target.ID, "RenamedOff.md")
	if err != nil {
		t.Fatalf("Rename(auto=false): %v", err)
	}
	if ren2.Queued() {
		t.Fatalf("expected immediate Local Rename outcome, got queued job %q", ren2.JobID)
	}
	if ren2.Immediate.LinkUpdates != nil {
		t.Fatalf("Rename(auto=false) LinkUpdates = %+v, want nil", ren2.Immediate.LinkUpdates)
	}
	refDoc, err = h.svc.GetNote(ctx, h.workspaceID, ref.ID)
	if err != nil || !strings.Contains(refDoc.Content, "[[Renamed]]") {
		t.Fatalf("Ref.md after rename(auto=false) = (%q, %v), want unchanged [[Renamed]]", refDoc.Content, err)
	}

	// 3. Preference reader error propagates and leaves the item untouched.
	boom := errors.New("preferences store offline")
	prefErr.Store(&boom)
	if _, err := h.svc.Rename(ctx, h.workspaceID, target.ID, "ShouldFail.md"); !errors.Is(err, boom) {
		t.Fatalf("Rename(pref err) = %v, want %v", err, boom)
	}
	prefErr.Store(nil)
	untouched, err := h.svc.GetBrowsable(ctx, h.workspaceID, target.ID, false)
	if err != nil || untouched.Name != "RenamedOff.md" {
		t.Fatalf("target after pref error = (%+v, %v), want Name=RenamedOff.md", untouched, err)
	}
	refDoc, err = h.svc.GetNote(ctx, h.workspaceID, ref.ID)
	if err != nil || !strings.Contains(refDoc.Content, "[[Renamed]]") {
		t.Fatalf("Ref.md after pref error = (%q, %v), want unchanged [[Renamed]]", refDoc.Content, err)
	}

	// 4. RenameNote uses the injected preference reader directly (enabled then disabled).
	autoUpdate.Store(true)
	// First bring Ref back in sync by renaming back to Renamed.md, then rename via RenameNote.
	if _, err := h.svc.Rename(ctx, h.workspaceID, target.ID, "Renamed.md"); err != nil {
		t.Fatalf("Rename back to Renamed.md: %v", err)
	}
	noteRen, err := h.svc.RenameNote(ctx, h.workspaceID, target.ID, "ViaNote.md", "", nil)
	if err != nil {
		t.Fatalf("RenameNote(auto=true): %v", err)
	}
	if noteRen.LinkUpdates == nil || noteRen.LinkUpdates.Updated != 1 {
		t.Fatalf("RenameNote(auto=true) LinkUpdates = %+v, want Updated=1", noteRen.LinkUpdates)
	}
	refDoc, err = h.svc.GetNote(ctx, h.workspaceID, ref.ID)
	if err != nil || !strings.Contains(refDoc.Content, "[[ViaNote]]") {
		t.Fatalf("Ref.md after RenameNote(auto=true) = (%q, %v), want [[ViaNote]]", refDoc.Content, err)
	}

	autoUpdate.Store(false)
	noteRenOff, err := h.svc.RenameNote(ctx, h.workspaceID, target.ID, "ViaNoteOff.md", "", nil)
	if err != nil {
		t.Fatalf("RenameNote(auto=false): %v", err)
	}
	if noteRenOff.LinkUpdates != nil {
		t.Fatalf("RenameNote(auto=false) LinkUpdates = %+v, want nil", noteRenOff.LinkUpdates)
	}

	// 5. Transfer (move) completes immediately and consults NoteAutoUpdateLinks.
	autoUpdate.Store(true)
	if _, err := h.svc.Rename(ctx, h.workspaceID, target.ID, "ViaNote.md"); err != nil {
		t.Fatalf("Rename back to ViaNote.md: %v", err)
	}
	moved, err := h.svc.Transfer(ctx, h.workspaceID, archive.ID, []string{target.ID}, false)
	if err != nil {
		t.Fatalf("Transfer(move): %v", err)
	}
	if moved.Queued() || len(moved.Immediate.Items) != 1 || moved.Immediate.Items[0].Path != "Notes/Archive/ViaNote.md" {
		t.Fatalf("Transfer(move) = %+v", moved)
	}

	// 6. Transfer (copy) completes immediately and does NOT consult NoteAutoUpdateLinks.
	callsBeforeCopy := prefCalls.Load()
	copied, err := h.svc.Transfer(ctx, h.workspaceID, scratch.ID, []string{target.ID}, true)
	if err != nil {
		t.Fatalf("Transfer(copy): %v", err)
	}
	if copied.Queued() || len(copied.Immediate.Items) != 1 || copied.Immediate.Items[0].Path != "Scratch/ViaNote.md" {
		t.Fatalf("Transfer(copy) = %+v", copied)
	}
	if prefCalls.Load() != callsBeforeCopy {
		t.Fatalf("Transfer(copy) read NoteAutoUpdateLinks %d times, want 0", prefCalls.Load()-callsBeforeCopy)
	}

	// 7. Trash, Restore, DeleteTrash, and EmptyTrash all return immediate outcomes on Local.
	extra, err := h.svc.CommitFile(ctx, h.workspaceID, scratch.ID, "extra.txt", bytes.NewReader([]byte("extra")), FileCommitOptions{})
	if err != nil {
		t.Fatalf("CommitFile(extra): %v", err)
	}
	trashed, err := h.svc.Trash(ctx, h.workspaceID, []string{copied.Immediate.Items[0].ID})
	if err != nil || trashed.Queued() {
		t.Fatalf("Trash = (%+v, %v), want immediate success", trashed, err)
	}
	restored, err := h.svc.Restore(ctx, h.workspaceID, copied.Immediate.Items[0].ID)
	if err != nil || restored.Queued() || restored.Immediate.Path != "Scratch/ViaNote.md" {
		t.Fatalf("Restore = (%+v, %v), want immediate restore to Scratch/ViaNote.md", restored, err)
	}

	if trashed2, err := h.svc.Trash(ctx, h.workspaceID, []string{copied.Immediate.Items[0].ID, extra.ID}); err != nil || trashed2.Queued() {
		t.Fatalf("Trash(two) = (%+v, %v), want immediate success", trashed2, err)
	}
	purged, err := h.svc.DeleteTrash(ctx, h.workspaceID, copied.Immediate.Items[0].ID)
	if err != nil || purged.Queued() {
		t.Fatalf("DeleteTrash = (%+v, %v), want immediate success", purged, err)
	}
	listing, err := h.svc.ListTrash(ctx, h.workspaceID, "", "", 50)
	if err != nil || len(listing.Items) != 1 || listing.Items[0].ID != extra.ID {
		t.Fatalf("ListTrash after DeleteTrash = (%+v, %v), want only extra.txt", listing.Items, err)
	}
	emptied, err := h.svc.EmptyTrash(ctx, h.workspaceID)
	if err != nil || emptied.Queued() {
		t.Fatalf("EmptyTrash = (%+v, %v), want immediate success", emptied, err)
	}
	listing, err = h.svc.ListTrash(ctx, h.workspaceID, "", "", 50)
	if err != nil || len(listing.Items) != 0 {
		t.Fatalf("ListTrash after EmptyTrash = (%+v, %v), want empty", listing.Items, err)
	}
}

func TestUnifiedMutationsS3QueuedOutcomesAndExecution(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	var autoUpdate atomic.Bool
	autoUpdate.Store(true)
	var prefCalls atomic.Int32
	reader := func(_ context.Context, _ string) (bool, error) {
		prefCalls.Add(1)
		return autoUpdate.Load(), nil
	}

	h := newDispatchHarness(t, true, reader)
	notesID := h.notesFolderID(t)
	archive := h.createFolder(t, "", "Archive")

	target, err := h.svc.CreateNote(ctx, h.workspaceID, notesID, "Target.md", []byte("# Target\n"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("CreateNote(Target): %v", err)
	}
	ref, err := h.svc.CreateNote(ctx, h.workspaceID, notesID, "Ref.md", []byte("See [[Target]].\n"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("CreateNote(Ref): %v", err)
	}
	extra, err := h.svc.CommitFile(ctx, h.workspaceID, "", "extra.txt", bytes.NewReader([]byte("hello")), FileCommitOptions{})
	if err != nil {
		t.Fatalf("CommitFile(extra): %v", err)
	}

	// 1. S3 Rename queues a durable job with UpdateLinks=true and rewrites incoming links on completion.
	ren1, err := h.svc.Rename(ctx, h.workspaceID, target.ID, "Renamed.md")
	if err != nil {
		t.Fatalf("S3 Rename(auto=true): %v", err)
	}
	if !ren1.Queued() || ren1.JobID == "" {
		t.Fatalf("expected queued S3 Rename outcome, got %+v", ren1)
	}
	if payload := h.jobPayload(t, ren1.JobID); payload.Action != S3Rename || !payload.UpdateLinks {
		t.Fatalf("S3 Rename(auto=true) payload = (action=%q, updateLinks=%v), want (rename, true)", payload.Action, payload.UpdateLinks)
	}
	h.waitForJobID(t, ren1.JobID)
	refDoc, err := h.svc.GetNote(ctx, h.workspaceID, ref.ID)
	if err != nil || !strings.Contains(refDoc.Content, "[[Renamed]]") {
		t.Fatalf("Ref.md after S3 Rename(auto=true) = (%q, %v), want [[Renamed]]", refDoc.Content, err)
	}

	// 2. S3 Rename with NoteAutoUpdateLinks=false queues UpdateLinks=false and leaves incoming links intact.
	autoUpdate.Store(false)
	ren2, err := h.svc.Rename(ctx, h.workspaceID, target.ID, "RenamedOff.md")
	if err != nil || !ren2.Queued() {
		t.Fatalf("S3 Rename(auto=false) = (%+v, %v), want queued job", ren2, err)
	}
	if payload := h.jobPayload(t, ren2.JobID); payload.Action != S3Rename || payload.UpdateLinks {
		t.Fatalf("S3 Rename(auto=false) payload = (action=%q, updateLinks=%v), want (rename, false)", payload.Action, payload.UpdateLinks)
	}
	h.waitForJobID(t, ren2.JobID)
	refDoc, err = h.svc.GetNote(ctx, h.workspaceID, ref.ID)
	if err != nil || !strings.Contains(refDoc.Content, "[[Renamed]]") {
		t.Fatalf("Ref.md after S3 Rename(auto=false) = (%q, %v), want unchanged [[Renamed]]", refDoc.Content, err)
	}

	// 3. S3 Transfer (move) queues S3Move with injected UpdateLinks.
	autoUpdate.Store(true)
	moved, err := h.svc.Transfer(ctx, h.workspaceID, archive.ID, []string{extra.ID}, false)
	if err != nil || !moved.Queued() {
		t.Fatalf("S3 Transfer(move) = (%+v, %v), want queued job", moved, err)
	}
	if payload := h.jobPayload(t, moved.JobID); payload.Action != S3Move || !payload.UpdateLinks {
		t.Fatalf("S3 Transfer(move) payload = (action=%q, updateLinks=%v), want (move, true)", payload.Action, payload.UpdateLinks)
	}
	h.waitForJobID(t, moved.JobID)
	movedItem, err := h.svc.GetBrowsable(ctx, h.workspaceID, extra.ID, false)
	if err != nil || movedItem.Path != "Archive/extra.txt" {
		t.Fatalf("moved item = (%+v, %v), want Archive/extra.txt", movedItem, err)
	}

	// 4. S3 Transfer (copy) queues S3Copy without consulting NoteAutoUpdateLinks.
	callsBeforeCopy := prefCalls.Load()
	copied, err := h.svc.Transfer(ctx, h.workspaceID, "", []string{extra.ID}, true)
	if err != nil || !copied.Queued() {
		t.Fatalf("S3 Transfer(copy) = (%+v, %v), want queued job", copied, err)
	}
	if prefCalls.Load() != callsBeforeCopy {
		t.Fatalf("S3 Transfer(copy) read NoteAutoUpdateLinks %d times, want 0", prefCalls.Load()-callsBeforeCopy)
	}
	if payload := h.jobPayload(t, copied.JobID); payload.Action != S3Copy || payload.UpdateLinks {
		t.Fatalf("S3 Transfer(copy) payload = (action=%q, updateLinks=%v), want (copy, false)", payload.Action, payload.UpdateLinks)
	}
	h.waitForJobID(t, copied.JobID)

	rootList, err := h.svc.ListView(ctx, h.workspaceID, ListOptions{Limit: 50})
	if err != nil {
		t.Fatalf("ListView(root): %v", err)
	}
	var copiedID string
	for _, it := range rootList.Items {
		if it.Name == "extra.txt" {
			copiedID = it.ID
		}
	}
	if copiedID == "" {
		t.Fatalf("expected copied extra.txt at workspace root, got %+v", rootList.Items)
	}

	// 5. S3 Trash -> Restore -> Trash -> DeleteTrash -> EmptyTrash all queue S3 jobs and complete cleanly.
	trashed, err := h.svc.Trash(ctx, h.workspaceID, []string{copiedID})
	if err != nil || !trashed.Queued() {
		t.Fatalf("S3 Trash = (%+v, %v), want queued job", trashed, err)
	}
	if payload := h.jobPayload(t, trashed.JobID); payload.Action != S3Trash {
		t.Fatalf("S3 Trash payload action = %q, want trash", payload.Action)
	}
	h.waitForJobID(t, trashed.JobID)

	restored, err := h.svc.Restore(ctx, h.workspaceID, copiedID)
	if err != nil || !restored.Queued() {
		t.Fatalf("S3 Restore = (%+v, %v), want queued job", restored, err)
	}
	if payload := h.jobPayload(t, restored.JobID); payload.Action != S3Restore {
		t.Fatalf("S3 Restore payload action = %q, want restore", payload.Action)
	}
	h.waitForJobID(t, restored.JobID)

	trashedTwo, err := h.svc.Trash(ctx, h.workspaceID, []string{copiedID, extra.ID})
	if err != nil || !trashedTwo.Queued() {
		t.Fatalf("S3 Trash(two) = (%+v, %v), want queued job", trashedTwo, err)
	}
	h.waitForJobID(t, trashedTwo.JobID)

	purged, err := h.svc.DeleteTrash(ctx, h.workspaceID, copiedID)
	if err != nil || !purged.Queued() {
		t.Fatalf("S3 DeleteTrash = (%+v, %v), want queued job", purged, err)
	}
	if payload := h.jobPayload(t, purged.JobID); payload.Action != S3Purge {
		t.Fatalf("S3 DeleteTrash payload action = %q, want purge", payload.Action)
	}
	h.waitForJobID(t, purged.JobID)

	emptied, err := h.svc.EmptyTrash(ctx, h.workspaceID)
	if err != nil || !emptied.Queued() {
		t.Fatalf("S3 EmptyTrash = (%+v, %v), want queued job", emptied, err)
	}
	if payload := h.jobPayload(t, emptied.JobID); payload.Action != S3Empty {
		t.Fatalf("S3 EmptyTrash payload action = %q, want empty", payload.Action)
	}
	h.waitForJobID(t, emptied.JobID)

	listing, err := h.svc.ListTrash(ctx, h.workspaceID, "", "", 50)
	if err != nil || len(listing.Items) != 0 {
		t.Fatalf("ListTrash after S3 EmptyTrash = (%+v, %v), want empty", listing.Items, err)
	}

	// 6. Read-only / delete-denied S3 workspace rejects mutating operations cleanly.
	h.s3.setDenyDelete(true)
	h.svc.s3WriteChecks.Clear()
	if _, err := h.svc.Rename(ctx, h.workspaceID, target.ID, "Blocked.md"); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("S3 Rename(denyDelete) = %v, want ErrReadOnly", err)
	}
	h.s3.setDenyDelete(false)
	h.svc.s3WriteChecks.Clear()
}

func TestUnifiedMutationsS3StorageBusyRejectsConcurrentJob(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	h := newDispatchHarness(t, true, nil)
	fileA, err := h.svc.CommitFile(ctx, h.workspaceID, "", "a.txt", bytes.NewReader([]byte("a")), FileCommitOptions{})
	if err != nil {
		t.Fatalf("CommitFile(a): %v", err)
	}
	fileB, err := h.svc.CommitFile(ctx, h.workspaceID, "", "b.txt", bytes.NewReader([]byte("b")), FileCommitOptions{})
	if err != nil {
		t.Fatalf("CommitFile(b): %v", err)
	}

	// Stop the job workers so the first queued S3 mutation stays active
	// deterministically without any timing dependency.
	shutdownCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := h.jobs.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("jobs.Shutdown: %v", err)
	}

	first, err := h.svc.Rename(ctx, h.workspaceID, fileA.ID, "a2.txt")
	if err != nil || !first.Queued() {
		t.Fatalf("first S3 Rename = (%+v, %v), want queued job", first, err)
	}
	if _, err := h.svc.Rename(ctx, h.workspaceID, fileB.ID, "b2.txt"); !errors.Is(err, ErrStorageBusy) {
		t.Fatalf("second S3 Rename while job active = %v, want ErrStorageBusy", err)
	}
}

func TestUnifiedMutationsS3RenameHiddenDotfileWithUpdateLinks(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	reader := func(context.Context, string) (bool, error) { return true, nil }
	h := newDispatchHarness(t, true, reader)
	folder := h.createFolder(t, "", "Important")

	hiddenFile, err := h.svc.CommitFile(ctx, h.workspaceID, folder.ID, ".strata-copy-test-uuid", bytes.NewReader([]byte("secret-payload")), FileCommitOptions{})
	if err != nil {
		t.Fatalf("CommitFile(hidden dotfile): %v", err)
	}

	ren, err := h.svc.Rename(ctx, h.workspaceID, hiddenFile.ID, "renamed-target.pdf")
	if err != nil {
		t.Fatalf("S3 Rename(hidden dotfile): %v", err)
	}
	if !ren.Queued() || ren.JobID == "" {
		t.Fatalf("expected queued S3 Rename outcome, got %+v", ren)
	}
	if payload := h.jobPayload(t, ren.JobID); payload.Action != S3Rename || !payload.UpdateLinks {
		t.Fatalf("S3 Rename payload = (action=%q, updateLinks=%v), want (rename, true)", payload.Action, payload.UpdateLinks)
	}
	h.waitForJobID(t, ren.JobID)

	got, err := h.svc.GetBrowsable(ctx, h.workspaceID, hiddenFile.ID, false)
	if err != nil {
		t.Fatalf("GetBrowsable after hidden dotfile S3 Rename: %v", err)
	}
	if got.Path != "Important/renamed-target.pdf" || got.Name != "renamed-target.pdf" {
		t.Fatalf("renamed item = (path=%q, name=%q), want (Important/renamed-target.pdf, renamed-target.pdf)", got.Path, got.Name)
	}
}
