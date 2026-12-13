package embeddings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestValidateModelFilename(t *testing.T) {
	t.Parallel()

	for _, valid := range []string{
		"embeddinggemma-300M-Q8_0.gguf",
		"nomic-embed-text-v1.5.Q8_0.gguf",
		"custom_model.GGUF",
		"a.gguf",
	} {
		if err := ValidateModelFilename(valid); err != nil {
			t.Errorf("ValidateModelFilename(%q) = %v, want nil", valid, err)
		}
	}

	for _, invalid := range []string{
		"",
		"   ",
		" model.gguf",
		"model.gguf ",
		".gguf",
		".hidden.gguf",
		".tmp-job_1-1234.gguf",
		"..",
		"../secret.gguf",
		"foo/bar.gguf",
		`foo\bar.gguf`,
		"a..b.gguf",
		"model.bin",
		"model.gguf.bak",
		"model\x00.gguf",
		"model\n.gguf",
		strings.Repeat("a", 252) + ".gguf",
	} {
		if err := ValidateModelFilename(invalid); !errors.Is(err, ErrInvalidModelFilename) {
			t.Errorf("ValidateModelFilename(%q) = %v, want ErrInvalidModelFilename", invalid, err)
		}
	}
}

func TestListAndRemoveInstalledModelsSafety(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{})
	clk := clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC))
	rootDir := t.TempDir()
	modelsDir := filepath.Join(rootDir, "models")

	svc, err := NewService(ServiceOptions{
		DB:        store,
		Clock:     clk,
		ModelsDir: modelsDir,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// Missing models directory returns empty non-nil slice.
	initial, err := svc.ListInstalledModels("")
	if err != nil {
		t.Fatalf("ListInstalledModels missing dir: %v", err)
	}
	if initial == nil || len(initial) != 0 {
		t.Fatalf("ListInstalledModels missing dir = %#v, want empty non-nil slice", initial)
	}

	if err := os.MkdirAll(modelsDir, 0o750); err != nil {
		t.Fatal(err)
	}
	outsidePath := filepath.Join(rootDir, "outside.gguf")
	if err := os.WriteFile(outsidePath, []byte("GGUF-outside"), 0o640); err != nil {
		t.Fatal(err)
	}

	nomicFile := "nomic-embed-text-v1.5.Q8_0.gguf"
	customFile := "custom-local.gguf"
	if err := os.WriteFile(filepath.Join(modelsDir, nomicFile), []byte("GGUF-nomic-data"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, customFile), []byte("GGUF-custom"), 0o640); err != nil {
		t.Fatal(err)
	}
	// Entries that must be ignored by listing:
	if err := os.WriteFile(filepath.Join(modelsDir, ".tmp-job_1-abc.gguf"), []byte("tmp"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, ".hidden.gguf"), []byte("hidden"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, "notes.txt"), []byte("text"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(modelsDir, "dir.gguf"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsidePath, filepath.Join(modelsDir, "escape.gguf")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(modelsDir, "missing-target.gguf"), filepath.Join(modelsDir, "dangling.gguf")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(modelsDir, nomicFile), filepath.Join(modelsDir, "alias.gguf")); err != nil {
		t.Fatal(err)
	}

	activePath := filepath.Join(modelsDir, nomicFile)
	got, err := svc.ListInstalledModels(activePath)
	if err != nil {
		t.Fatalf("ListInstalledModels: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("ListInstalledModels len = %d (%+v), want 3 (alias, custom, nomic)", len(got), got)
	}
	// Sorted alphabetically: alias.gguf, custom-local.gguf, nomic-embed-text-v1.5.Q8_0.gguf.
	if got[0].Filename != "alias.gguf" || !got[0].Active || got[0].CatalogModelID != "" {
		t.Errorf("got[0] = %+v, want alias.gguf active=true (same file as nomic)", got[0])
	}
	if got[1].Filename != customFile || got[1].Active || got[1].CatalogModelID != "" || got[1].SizeBytes != int64(len("GGUF-custom")) {
		t.Errorf("got[1] = %+v, want custom-local.gguf active=false", got[1])
	}
	if got[2].Filename != nomicFile || !got[2].Active || got[2].CatalogModelID != CatalogIDNomicEmbedTextV15Q8 || got[2].SizeBytes != int64(len("GGUF-nomic-data")) {
		t.Errorf("got[2] = %+v, want nomic active=true catalog=%s", got[2], CatalogIDNomicEmbedTextV15Q8)
	}

	// RemoveInstalledModel refuses escaping symlink, dangling symlink, directory, traversal, dotfiles, non-.gguf.
	for _, bad := range []string{"escape.gguf", "dangling.gguf", "dir.gguf", "../outside.gguf", ".hidden.gguf", ".tmp-job_1-abc.gguf", "notes.txt"} {
		if _, _, err := svc.RemoveInstalledModel(bad, activePath, "", "", ""); !errors.Is(err, ErrInvalidModelFilename) {
			t.Errorf("RemoveInstalledModel(%q) = %v, want ErrInvalidModelFilename", bad, err)
		}
	}
	if _, err := os.Stat(outsidePath); err != nil {
		t.Fatalf("outside target should remain untouched: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(modelsDir, "escape.gguf")); err != nil {
		t.Fatalf("escaping symlink should remain untouched: %v", err)
	}

	// Active model and internal symlink pointing to active model both return ErrModelInUse.
	if _, _, err := svc.RemoveInstalledModel(nomicFile, activePath, "", "", ""); !errors.Is(err, ErrModelInUse) {
		t.Errorf("RemoveInstalledModel(active) = %v, want ErrModelInUse", err)
	}
	if _, _, err := svc.RemoveInstalledModel("alias.gguf", activePath, "", "", ""); !errors.Is(err, ErrModelInUse) {
		t.Errorf("RemoveInstalledModel(symlink-to-active) = %v, want ErrModelInUse", err)
	}

	// Active download returns *ModelDownloadInProgressError even before file exists on disk.
	var busyErr *ModelDownloadInProgressError
	if _, _, err := svc.RemoveInstalledModel("all-MiniLM-L6-v2-Q8_0.gguf", "", "job_dl", CatalogIDAllMiniLML6V2Q8, "all-MiniLM-L6-v2-Q8_0.gguf"); !errors.As(err, &busyErr) {
		t.Errorf("RemoveInstalledModel(downloading) = %v, want *ModelDownloadInProgressError", err)
	}

	// Missing model returns ErrModelNotFound.
	if _, _, err := svc.RemoveInstalledModel("does-not-exist.gguf", activePath, "", "", ""); !errors.Is(err, ErrModelNotFound) {
		t.Errorf("RemoveInstalledModel(missing) = %v, want ErrModelNotFound", err)
	}

	// Unused model deletes cleanly.
	size, catID, err := svc.RemoveInstalledModel(customFile, activePath, "", "", "")
	if err != nil {
		t.Fatalf("RemoveInstalledModel(custom): %v", err)
	}
	if size != int64(len("GGUF-custom")) || catID != "" {
		t.Fatalf("removed size=%d catID=%q, want %d and empty", size, catID, len("GGUF-custom"))
	}
	if _, err := os.Stat(filepath.Join(modelsDir, customFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected %s to be deleted, stat err = %v", customFile, err)
	}
}

func startAdminSSECapture(t *testing.T, hub *adminstream.Hub) <-chan adminstream.AIStatusEvent {
	t.Helper()
	evCh := make(chan adminstream.AIStatusEvent, 32)
	ready := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := authctx.WithPrincipal(r.Context(), &authctx.Principal{
			UserID:      "usr_admin",
			WorkspaceID: "ws_admin",
			TokenID:     "ses_admin",
			IsAdmin:     true,
		})
		hub.ServeHTTP(w, r.WithContext(ctx))
	}))
	t.Cleanup(srv.Close)

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })

	go func() {
		defer close(evCh)
		buf := make([]byte, 4096)
		var acc string
		close(ready)
		for {
			n, err := resp.Body.Read(buf)
			if n > 0 {
				acc += string(buf[:n])
				for {
					idx := strings.Index(acc, "\n\n")
					if idx < 0 {
						break
					}
					frame := acc[:idx]
					acc = acc[idx+2:]
					var eventName, dataLine string
					for _, line := range strings.Split(frame, "\n") {
						if after, ok := strings.CutPrefix(line, "event: "); ok {
							eventName = strings.TrimSpace(after)
						} else if after, ok := strings.CutPrefix(line, "data: "); ok {
							dataLine = strings.TrimSpace(after)
						}
					}
					if eventName == adminstream.EventAIStatus && dataLine != "" {
						var ev adminstream.AIStatusEvent
						if json.Unmarshal([]byte(dataLine), &ev) == nil {
							evCh <- ev
						}
					}
				}
			}
			if err != nil {
				return
			}
		}
	}()
	<-ready
	return evCh
}

func TestDownloadJobThrottledSSEVerifyPermissionsAndCleanup(t *testing.T) {
	t.Parallel()

	chunk1 := bytes.Repeat([]byte("A"), 2048)
	chunk2 := bytes.Repeat([]byte("B"), 2048)
	chunk3 := bytes.Repeat([]byte("C"), 2048)
	fullBody := append(append(append([]byte(nil), chunk1...), chunk2...), chunk3...)

	chunk1Sent := make(chan struct{})
	releaseChunk2 := make(chan struct{})
	chunk2Sent := make(chan struct{})
	releaseChunk3 := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		switch r.URL.Path {
		case "/ok.gguf":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(chunk1)
			if flusher != nil {
				flusher.Flush()
			}
			close(chunk1Sent)
			<-releaseChunk2
			_, _ = w.Write(chunk2)
			if flusher != nil {
				flusher.Flush()
			}
			close(chunk2Sent)
			<-releaseChunk3
			_, _ = w.Write(chunk3)
			if flusher != nil {
				flusher.Flush()
			}
		case "/bad-hash.gguf":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(bytes.Repeat([]byte("X"), len(fullBody)))
		case "/too-big.gguf":
			// Chunked response (no Content-Length) exceeding byte cap.
			w.WriteHeader(http.StatusOK)
			block := bytes.Repeat([]byte("Z"), 4096)
			for range 10 {
				if _, err := w.Write(block); err != nil {
					return
				}
				if flusher != nil {
					flusher.Flush()
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	store := dbtest.Open(t, db.OpenOptions{})
	clk := clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC))
	hub := adminstream.NewHub(adminstream.HubOptions{Clock: clk})
	t.Cleanup(hub.Shutdown)

	modelsDir := filepath.Join(t.TempDir(), "models")
	catalog := []CatalogModel{
		{
			ID:          "test-ok",
			DisplayName: "Test OK",
			Filename:    "test-ok.gguf",
			DownloadURL: srv.URL + "/ok.gguf",
			SizeBytes:   int64(len(fullBody)),
			SHA256:      sha256Hex(fullBody),
		},
		{
			ID:          "test-bad-hash",
			DisplayName: "Test Bad Hash",
			Filename:    "test-bad-hash.gguf",
			DownloadURL: srv.URL + "/bad-hash.gguf",
			SizeBytes:   int64(len(fullBody)),
			SHA256:      sha256Hex(fullBody),
		},
		{
			ID:          "test-too-big",
			DisplayName: "Test Too Big",
			Filename:    "test-too-big.gguf",
			DownloadURL: srv.URL + "/too-big.gguf",
			SizeBytes:   2048, // cap = 2048 + 1024 = 3072
			SHA256:      sha256Hex(fullBody),
		},
	}

	svc, err := NewService(ServiceOptions{
		DB:                       store,
		Clock:                    clk,
		ModelsDir:                modelsDir,
		AdminStream:              hub,
		AIStatusThrottleInterval: time.Second,
		ModelDownloadClient:      srv.Client(),
		ModelCatalogOverride:     catalog,
		Config:                   config.AIEmbeddingsSettings{},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	evCh := startAdminSSECapture(t, hub)

	// Plant a stale .tmp-* file left behind by a simulated crash; starting the
	// next download must sweep it cleanly.
	if err := os.MkdirAll(modelsDir, 0o750); err != nil {
		t.Fatal(err)
	}
	staleTmp := filepath.Join(modelsDir, ".tmp-job_crashed-999")
	if err := os.WriteFile(staleTmp, []byte("partial-from-crash"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Happy path with throttled SSE progress + verifying + ready + 0640 permissions.
	var (
		progressMu  sync.Mutex
		checkpoints []DownloadStatus
	)
	payloadOK, _ := json.Marshal(downloadModelPayload{ModelID: "test-ok"})
	errCh := make(chan error, 1)
	go func() {
		errCh <- svc.handleDownloadModelJob(t.Context(), jobs.RunContext{
			Job: jobs.Job{ID: "job_ok1", Kind: JobKindDownloadModel, Payload: payloadOK},
			UpdateProgress: func(_ context.Context, raw json.RawMessage) error {
				var st DownloadStatus
				if json.Unmarshal(raw, &st) == nil {
					progressMu.Lock()
					checkpoints = append(checkpoints, st)
					progressMu.Unlock()
				}
				return nil
			},
		})
	}()

	// Initial downloading (0 bytes) event emitted immediately.
	ev := <-evCh
	if ev.Reason != "download" || ev.Download == nil || ev.Download.Stage != DownloadStageDownloading || ev.Download.BytesDownloaded != 0 {
		t.Fatalf("initial SSE event = %+v", ev)
	}
	<-chunk1Sent
	// Advance clock by only 200ms (< 1s throttle) before releasing chunk2: must NOT emit mid-stream yet.
	clk.Advance(200 * time.Millisecond)
	close(releaseChunk2)
	<-chunk2Sent
	// Now advance clock past 1s throttle and release chunk3: must emit mid-stream downloading progress!
	clk.Advance(time.Second)
	close(releaseChunk3)

	if err := <-errCh; err != nil {
		t.Fatalf("handleDownloadModelJob(test-ok): %v", err)
	}

	var stages []string
	var midDownloadingEvents int
	for {
		ev := <-evCh
		if ev.Download == nil {
			continue
		}
		stages = append(stages, ev.Download.Stage)
		if ev.Download.Stage == DownloadStageDownloading && ev.Download.BytesDownloaded > 0 {
			midDownloadingEvents++
		}
		if ev.Download.Stage == DownloadStageReady {
			if ev.Download.BytesDownloaded != int64(len(fullBody)) || ev.Download.TotalBytes != int64(len(fullBody)) {
				t.Fatalf("ready event bytes = %d/%d, want %d", ev.Download.BytesDownloaded, ev.Download.TotalBytes, len(fullBody))
			}
			break
		}
	}
	// Three chunks were streamed: chunk1 (t=0) and chunk2 (t=+200ms) fell inside
	// the 1s throttle window and were suppressed, while chunk3 (t=+1.2s) emitted
	// exactly one mid-stream downloading event.
	if midDownloadingEvents != 1 {
		t.Errorf("mid-download SSE events = %d, want 1 (throttle should suppress chunk1/chunk2 within 1s); stages=%v", midDownloadingEvents, stages)
	}
	if len(stages) < 2 || stages[len(stages)-2] != DownloadStageVerifying || stages[len(stages)-1] != DownloadStageReady {
		t.Fatalf("expected verifying -> ready at end of stages, got %v", stages)
	}
	progressMu.Lock()
	cpCount := len(checkpoints)
	lastCP := checkpoints[cpCount-1]
	progressMu.Unlock()
	if cpCount < 3 || lastCP.Stage != DownloadStageReady || lastCP.BytesDownloaded != int64(len(fullBody)) {
		t.Errorf("unexpected checkpoints: count=%d last=%+v", cpCount, lastCP)
	}

	// Verify directory permissions (0750), file permissions (0640), exact contents, and zero .tmp-* files.
	dirInfo, err := os.Stat(modelsDir)
	if err != nil {
		t.Fatalf("stat modelsDir: %v", err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o750 {
		t.Errorf("modelsDir perm = %o, want 0750", perm)
	}
	finalPath := filepath.Join(modelsDir, "test-ok.gguf")
	fileInfo, err := os.Stat(finalPath)
	if err != nil {
		t.Fatalf("stat final model: %v", err)
	}
	if perm := fileInfo.Mode().Perm(); perm != 0o640 {
		t.Errorf("model file perm = %o, want 0640", perm)
	}
	gotBytes, err := os.ReadFile(finalPath)
	if err != nil || !bytes.Equal(gotBytes, fullBody) {
		t.Fatalf("model bytes mismatch (len=%d, err=%v)", len(gotBytes), err)
	}
	assertNoTempFiles(t, modelsDir)

	// 2. SHA-256 mismatch fails permanently and removes temp file.
	payloadBad, _ := json.Marshal(downloadModelPayload{ModelID: "test-bad-hash"})
	err = svc.handleDownloadModelJob(t.Context(), jobs.RunContext{
		Job: jobs.Job{ID: "job_bad1", Kind: JobKindDownloadModel, Payload: payloadBad},
	})
	if err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("bad hash err = %v, want SHA-256 mismatch error", err)
	}
	if _, statErr := os.Stat(filepath.Join(modelsDir, "test-bad-hash.gguf")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("bad-hash final file should not exist: %v", statErr)
	}
	assertNoTempFiles(t, modelsDir)

	// Drain until failed event for job_bad1.
	for {
		ev := <-evCh
		if ev.Download != nil && ev.Download.JobID == "job_bad1" && ev.Download.Stage == DownloadStageFailed {
			if !strings.Contains(ev.Download.Error, "SHA-256") {
				t.Errorf("bad-hash SSE error = %q, want SHA-256 mention", ev.Download.Error)
			}
			break
		}
	}

	// 3. Hard byte cap aborts oversized chunked download and removes temp file.
	payloadBig, _ := json.Marshal(downloadModelPayload{ModelID: "test-too-big"})
	err = svc.handleDownloadModelJob(t.Context(), jobs.RunContext{
		Job: jobs.Job{ID: "job_big1", Kind: JobKindDownloadModel, Payload: payloadBig},
	})
	if err == nil || !strings.Contains(err.Error(), "maximum allowed size") {
		t.Fatalf("oversized download err = %v, want size cap error", err)
	}
	if _, statErr := os.Stat(filepath.Join(modelsDir, "test-too-big.gguf")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("oversized final file should not exist: %v", statErr)
	}
	assertNoTempFiles(t, modelsDir)
}

func TestDownloadJobCooperativeCancellationCleansTempFile(t *testing.T) {
	t.Parallel()

	firstChunkSent := make(chan struct{})
	serverSawCancel := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(bytes.Repeat([]byte("M"), 1024))
		if flusher != nil {
			flusher.Flush()
		}
		close(firstChunkSent)
		<-r.Context().Done()
		close(serverSawCancel)
	}))
	t.Cleanup(srv.Close)

	store := dbtest.Open(t, db.OpenOptions{})
	clk := clock.NewFake(time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC))
	modelsDir := filepath.Join(t.TempDir(), "models")

	svc, err := NewService(ServiceOptions{
		DB:                  store,
		Clock:               clk,
		ModelsDir:           modelsDir,
		ModelDownloadClient: srv.Client(),
		ModelCatalogOverride: []CatalogModel{{
			ID:          "test-cancel",
			DisplayName: "Test Cancel",
			Filename:    "test-cancel.gguf",
			DownloadURL: srv.URL + "/cancel.gguf",
			SizeBytes:   1 << 20,
			SHA256:      strings.Repeat("0", 64),
		}},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	var cancelled atomic.Bool
	payload, _ := json.Marshal(downloadModelPayload{ModelID: "test-cancel"})
	errCh := make(chan error, 1)
	go func() {
		errCh <- svc.handleDownloadModelJob(t.Context(), jobs.RunContext{
			Job:             jobs.Job{ID: "job_cancel1", Kind: JobKindDownloadModel, Payload: payload},
			CancelRequested: cancelled.Load,
		})
	}()

	<-firstChunkSent
	cancelled.Store(true)

	<-serverSawCancel
	if err := <-errCh; !errors.Is(err, jobs.ErrJobCancelled) {
		t.Fatalf("cancelled download err = %v, want jobs.ErrJobCancelled", err)
	}
	assertNoTempFiles(t, modelsDir)
	if _, err := os.Stat(filepath.Join(modelsDir, "test-cancel.gguf")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled download must not produce final file: %v", err)
	}
}

func assertNoTempFiles(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return
		}
		t.Fatalf("ReadDir(%s): %v", dir, err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			t.Errorf("leftover temp file in %s: %s", dir, e.Name())
		}
	}
}
