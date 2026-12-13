package app_test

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
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func testSHA256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func assertNoModelTempFiles(t *testing.T, modelsDir string) {
	t.Helper()
	entries, err := os.ReadDir(modelsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return
		}
		t.Fatalf("ReadDir(%s): %v", modelsDir, err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			t.Errorf("unexpected leftover temp file in %s: %s", modelsDir, e.Name())
		}
	}
}

func TestAdminAIModelDownloadLifecycleLicenseGateDedupeSSEAndAudit(t *testing.T) {
	t.Parallel()

	chunk1 := append([]byte("GGUF"), bytes.Repeat([]byte("1"), 2044)...)
	chunk2 := bytes.Repeat([]byte("2"), 2048)
	chunk3 := bytes.Repeat([]byte("3"), 2048)
	gemmaBytes := append(append(append([]byte(nil), chunk1...), chunk2...), chunk3...)
	nomicBytes := append([]byte("GGUF"), bytes.Repeat([]byte("N"), 2044)...)

	chunk1Sent := make(chan struct{})
	releaseChunk2 := make(chan struct{})
	chunk2Sent := make(chan struct{})
	releaseChunk3 := make(chan struct{})

	dlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		switch r.URL.Path {
		case "/gemma.gguf":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(chunk1)
			if flusher != nil {
				flusher.Flush()
			}
			close(chunk1Sent)
			select {
			case <-releaseChunk2:
			case <-r.Context().Done():
				return
			}
			_, _ = w.Write(chunk2)
			if flusher != nil {
				flusher.Flush()
			}
			close(chunk2Sent)
			select {
			case <-releaseChunk3:
			case <-r.Context().Done():
				return
			}
			_, _ = w.Write(chunk3)
			if flusher != nil {
				flusher.Flush()
			}
		case "/nomic.gguf":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(nomicBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(dlSrv.Close)

	catalog := []embeddings.CatalogModel{
		{
			ID:                        embeddings.CatalogIDEmbeddingGemma300MQ8,
			DisplayName:               "EmbeddingGemma 300M",
			Quantization:              "Q8_0",
			Tier:                      embeddings.TierRecommended,
			TierLabel:                 "Recommended",
			Filename:                  "embeddinggemma-300M-Q8_0.gguf",
			DownloadURL:               dlSrv.URL + "/gemma.gguf",
			SizeBytes:                 int64(len(gemmaBytes)),
			SHA256:                    testSHA256Hex(gemmaBytes),
			Dimensions:                768,
			ContextTokens:             embeddings.StandardContextTokens,
			LicenseName:               "Gemma Terms of Use",
			LicenseURL:                "https://ai.google.dev/gemma/terms",
			ProhibitedUseURL:          "https://ai.google.dev/gemma/prohibited_use_policy",
			RequiresLicenseAcceptance: true,
		},
		{
			ID:                        embeddings.CatalogIDNomicEmbedTextV15Q8,
			DisplayName:               "Nomic Embed Text v1.5",
			Quantization:              "Q8_0",
			Tier:                      embeddings.TierBalanced,
			TierLabel:                 "Balanced",
			Filename:                  "nomic-embed-text-v1.5.Q8_0.gguf",
			DownloadURL:               dlSrv.URL + "/nomic.gguf",
			SizeBytes:                 int64(len(nomicBytes)),
			SHA256:                    testSHA256Hex(nomicBytes),
			Dimensions:                768,
			ContextTokens:             embeddings.StandardContextTokens,
			LicenseName:               "Apache-2.0",
			LicenseURL:                "https://www.apache.org/licenses/LICENSE-2.0",
			RequiresLicenseAcceptance: false,
		},
	}

	f := newSingleUserFixture(t,
		testutil.WithModelDownloadClient(dlSrv.Client()),
		testutil.WithModelCatalogOverride(catalog),
	)
	headers := sameOriginHeaders(f.ti)

	// 1. Unknown model_id returns 400 unknown_model.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id": "https://evil.example/arbitrary.gguf",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "unknown_model")

	// 2. Gemma without accept_license: true returns 400 license_acceptance_required.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id":       embeddings.CatalogIDEmbeddingGemma300MQ8,
		"accept_license": false,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusBadRequest, "license_acceptance_required")
	var licenseProb map[string]any
	if err := json.Unmarshal(body, &licenseProb); err != nil {
		t.Fatalf("decode license problem: %v", err)
	}
	if licenseProb["license_name"] != "Gemma Terms of Use" || licenseProb["license_url"] != "https://ai.google.dev/gemma/terms" {
		t.Fatalf("unexpected license problem extensions: %+v", licenseProb)
	}

	// 3. Subscribe to Admin SSE stream and start Gemma download with accept_license: true.
	sseCtx, sseCancel := context.WithCancel(t.Context())
	defer sseCancel()
	sseResp, reader := openSSEWithCookie(t, f.ti, sseCtx, adminEventsPath, f.adminCookie)
	defer sseResp.Body.Close()

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id":       embeddings.CatalogIDEmbeddingGemma300MQ8,
		"accept_license": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("POST download Cache-Control = %q, want no-store", got)
	}
	dlResp := decodeIsolation[settings.AIModelDownloadResponse](t, body)
	if dlResp.JobID == "" || dlResp.ModelID != embeddings.CatalogIDEmbeddingGemma300MQ8 ||
		dlResp.Filename != "embeddinggemma-300M-Q8_0.gguf" || dlResp.TotalBytes != int64(len(gemmaBytes)) {
		t.Fatalf("unexpected 202 download response: %+v", dlResp)
	}

	// Wait for the fake HTTP server to send chunk1 (meaning the worker claimed the job and is streaming).
	<-chunk1Sent

	// Drain SSE until we observe the initial "downloading" event.
	for {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read admin SSE waiting for downloading: %v", err)
		}
		if ev.Event != adminstream.EventAIStatus {
			continue
		}
		var payload adminstream.AIStatusEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode ai.status: %v", err)
		}
		if payload.Download != nil && payload.Download.JobID == dlResp.JobID && payload.Download.Stage == embeddings.DownloadStageDownloading {
			break
		}
	}

	// 4. While download is active:
	// - GET /api/v1/admin/ai/embeddings reports live status.download.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	res := decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Status.Download == nil || res.Status.Download.JobID != dlResp.JobID ||
		res.Status.Download.ModelID != embeddings.CatalogIDEmbeddingGemma300MQ8 ||
		res.Status.Download.Stage != embeddings.DownloadStageDownloading ||
		res.Status.Download.TotalBytes != int64(len(gemmaBytes)) {
		t.Fatalf("expected live status.download during download, got %+v", res.Status.Download)
	}

	// - Duplicate request for the SAME model dedupes cleanly to the existing job_id.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id":       embeddings.CatalogIDEmbeddingGemma300MQ8,
		"accept_license": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	dupResp := decodeIsolation[settings.AIModelDownloadResponse](t, body)
	if dupResp.JobID != dlResp.JobID {
		t.Fatalf("duplicate same-model download created new job %q, want deduped %q", dupResp.JobID, dlResp.JobID)
	}

	// - Request for a DIFFERENT model returns 409 Conflict (single Instance-wide download cap).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id": embeddings.CatalogIDNomicEmbedTextV15Q8,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "model_download_in_progress")

	// - DELETE on the actively downloading filename returns 409 Conflict.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminAIModelsBasePath+"/embeddinggemma-300M-Q8_0.gguf", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "model_download_in_progress")

	// 5. Advance FakeClock past 1s throttle, release chunk2, then release chunk3 to complete download.
	f.ti.Clock.Advance(time.Second)
	close(releaseChunk2)
	<-chunk2Sent
	close(releaseChunk3)

	var sawMidProgress, sawVerifying, sawReady bool
	for !sawReady {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read admin SSE waiting for ready: %v", err)
		}
		if ev.Event != adminstream.EventAIStatus {
			continue
		}
		var payload adminstream.AIStatusEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode ai.status: %v", err)
		}
		if payload.Download == nil || payload.Download.JobID != dlResp.JobID {
			continue
		}
		switch payload.Download.Stage {
		case embeddings.DownloadStageDownloading:
			if payload.Download.BytesDownloaded > 0 {
				sawMidProgress = true
			}
		case embeddings.DownloadStageVerifying:
			sawVerifying = true
		case embeddings.DownloadStageReady:
			if payload.Download.BytesDownloaded != int64(len(gemmaBytes)) {
				t.Fatalf("ready bytes_downloaded = %d, want %d", payload.Download.BytesDownloaded, len(gemmaBytes))
			}
			sawReady = true
		}
	}
	if !sawMidProgress || !sawVerifying || !sawReady {
		t.Fatalf("expected downloading(progress)->verifying->ready SSE stages, got mid=%v verifying=%v ready=%v", sawMidProgress, sawVerifying, sawReady)
	}

	// 6. Verify installed file on disk (0640, exact bytes, no .tmp-* leftovers), GET listing, and audit log.
	modelsDir := filepath.Join(f.ti.DataDir, "models")
	installedPath := filepath.Join(modelsDir, "embeddinggemma-300M-Q8_0.gguf")
	info, err := os.Stat(installedPath)
	if err != nil {
		t.Fatalf("stat installed model: %v", err)
	}
	if info.Mode().Perm() != 0o640 {
		t.Errorf("installed model perm = %o, want 0640", info.Mode().Perm())
	}
	gotBytes, err := os.ReadFile(installedPath)
	if err != nil || !bytes.Equal(gotBytes, gemmaBytes) {
		t.Fatalf("installed bytes mismatch (len=%d err=%v)", len(gotBytes), err)
	}
	assertNoModelTempFiles(t, modelsDir)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	res = decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Status.Download != nil {
		t.Fatalf("expected status.download == nil after completion, got %+v", res.Status.Download)
	}
	if len(res.InstalledModels) != 1 ||
		res.InstalledModels[0].Filename != "embeddinggemma-300M-Q8_0.gguf" ||
		res.InstalledModels[0].CatalogModelID != embeddings.CatalogIDEmbeddingGemma300MQ8 ||
		res.InstalledModels[0].SizeBytes != int64(len(gemmaBytes)) ||
		res.InstalledModels[0].Active {
		t.Fatalf("unexpected installed_models after download: %+v", res.InstalledModels)
	}

	// Exactly one audit entry for admin.ai_model_download_started (dedupe did not duplicate it).
	var auditCount int
	var auditMeta string
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT COUNT(*), COALESCE(MAX(metadata_json), '') FROM audit_logs WHERE action = 'admin.ai_model_download_started'",
	).Scan(&auditCount, &auditMeta); err != nil {
		t.Fatalf("query download audit log: %v", err)
	}
	if auditCount != 1 || !strings.Contains(auditMeta, embeddings.CatalogIDEmbeddingGemma300MQ8) {
		t.Fatalf("download audit count=%d meta=%s, want 1 with model_id", auditCount, auditMeta)
	}
}

func TestAdminAIModelDownloadCancelMismatchByteCapAndUnwritableDir(t *testing.T) {
	t.Parallel()

	validBytes := append([]byte("GGUF"), bytes.Repeat([]byte("V"), 2044)...)
	cancelStarted := make(chan struct{})
	cancelObservedByServer := make(chan struct{})

	dlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		switch r.URL.Path {
		case "/cancel.gguf":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(bytes.Repeat([]byte("C"), 1024))
			if flusher != nil {
				flusher.Flush()
			}
			close(cancelStarted)
			<-r.Context().Done()
			close(cancelObservedByServer)
		case "/mismatch.gguf":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(bytes.Repeat([]byte("B"), len(validBytes)))
		case "/oversized.gguf":
			w.WriteHeader(http.StatusOK)
			block := bytes.Repeat([]byte("O"), 4096)
			for range 8 {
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
	t.Cleanup(dlSrv.Close)

	catalog := []embeddings.CatalogModel{
		{
			ID:          "cancel-model",
			DisplayName: "Cancel Model",
			Filename:    "cancel-model.gguf",
			DownloadURL: dlSrv.URL + "/cancel.gguf",
			SizeBytes:   1 << 20,
			SHA256:      testSHA256Hex(validBytes),
		},
		{
			ID:          "mismatch-model",
			DisplayName: "Mismatch Model",
			Filename:    "mismatch-model.gguf",
			DownloadURL: dlSrv.URL + "/mismatch.gguf",
			SizeBytes:   int64(len(validBytes)),
			SHA256:      testSHA256Hex(validBytes),
		},
		{
			ID:          "oversized-model",
			DisplayName: "Oversized Model",
			Filename:    "oversized-model.gguf",
			DownloadURL: dlSrv.URL + "/oversized.gguf",
			SizeBytes:   2048,
			SHA256:      testSHA256Hex(validBytes),
		},
	}

	f := newSingleUserFixture(t,
		testutil.WithModelDownloadClient(dlSrv.Client()),
		testutil.WithModelCatalogOverride(catalog),
	)
	headers := sameOriginHeaders(f.ti)
	modelsDir := filepath.Join(f.ti.DataDir, "models")

	sseCtx, sseCancel := context.WithCancel(t.Context())
	defer sseCancel()
	sseResp, reader := openSSEWithCookie(t, f.ti, sseCtx, adminEventsPath, f.adminCookie)
	defer sseResp.Body.Close()

	waitForStageAndJobTerminal := func(jobID, wantStage string, wantStatus jobs.Status) adminstream.AIDownloadStatus {
		t.Helper()
		var (
			gotStage   bool
			gotJob     bool
			lastStatus adminstream.AIDownloadStatus
		)
		for !gotStage || !gotJob {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				t.Fatalf("read SSE waiting for %s / %s on %s: %v", wantStage, wantStatus, jobID, err)
			}
			switch ev.Event {
			case adminstream.EventAIStatus:
				var payload adminstream.AIStatusEvent
				if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
					t.Fatalf("decode ai.status: %v", err)
				}
				if payload.Download != nil && payload.Download.JobID == jobID && payload.Download.Stage == wantStage {
					lastStatus = *payload.Download
					gotStage = true
				}
			case adminstream.EventJobUpdated:
				var payload httpapi.AdminJobUpdatedEvent
				if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
					t.Fatalf("decode job.updated: %v", err)
				}
				if payload.Job.ID == jobID && payload.Job.Status == string(wantStatus) {
					gotJob = true
				}
			}
		}
		return lastStatus
	}

	// 1. Cooperative cancellation via POST /api/v1/admin/jobs/{id}/cancel.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id": "cancel-model",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	cancelJobID := decodeIsolation[settings.AIModelDownloadResponse](t, body).JobID

	<-cancelStarted

	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/jobs/"+cancelJobID+"/cancel", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	<-cancelObservedByServer
	waitForStageAndJobTerminal(cancelJobID, embeddings.DownloadStageCancelled, jobs.StatusCancelled)
	assertNoModelTempFiles(t, modelsDir)
	if _, err := os.Stat(filepath.Join(modelsDir, "cancel-model.gguf")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled model should not exist on disk: %v", err)
	}

	// 2. SHA-256 mismatch fails cleanly and cleans up temp file.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id": "mismatch-model",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	mismatchJobID := decodeIsolation[settings.AIModelDownloadResponse](t, body).JobID

	dlStatus := waitForStageAndJobTerminal(mismatchJobID, embeddings.DownloadStageFailed, jobs.StatusFailed)
	if !strings.Contains(dlStatus.Error, "SHA-256") {
		t.Errorf("mismatch SSE error = %q, want SHA-256", dlStatus.Error)
	}
	assertNoModelTempFiles(t, modelsDir)
	if _, err := os.Stat(filepath.Join(modelsDir, "mismatch-model.gguf")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("mismatch model should not exist on disk: %v", err)
	}

	// 3. Hard byte cap aborts oversized chunked download and cleans up temp file.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id": "oversized-model",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	oversizedJobID := decodeIsolation[settings.AIModelDownloadResponse](t, body).JobID

	dlStatus = waitForStageAndJobTerminal(oversizedJobID, embeddings.DownloadStageFailed, jobs.StatusFailed)
	if !strings.Contains(dlStatus.Error, "maximum allowed size") {
		t.Errorf("oversized SSE error = %q, want maximum allowed size", dlStatus.Error)
	}
	assertNoModelTempFiles(t, modelsDir)

	// 4. Unwritable models directory (blocked by a regular file at <data.dir>/models)
	// fails cleanly with 422 models_dir_not_writable before enqueueing any job.
	fRO := newSingleUserFixture(t,
		testutil.WithModelDownloadClient(dlSrv.Client()),
		testutil.WithModelCatalogOverride(catalog),
	)
	roHeaders := sameOriginHeaders(fRO.ti)
	if err := os.WriteFile(filepath.Join(fRO.ti.DataDir, "models"), []byte("not-a-dir"), 0o444); err != nil {
		t.Fatalf("block models dir path: %v", err)
	}
	resp, body = doJSONReq(t, fRO.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id": "mismatch-model",
	}, fRO.adminCookie, roHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "models_dir_not_writable")
}

func TestAdminAIModelsListingAndDeleteGuards(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)
	headers := sameOriginHeaders(f.ti)

	modelsDir := filepath.Join(f.ti.DataDir, "models")
	if err := os.MkdirAll(modelsDir, 0o750); err != nil {
		t.Fatal(err)
	}

	outsideFile := filepath.Join(f.ti.DataDir, "outside.gguf")
	if err := os.WriteFile(outsideFile, []byte("GGUF-outside"), 0o640); err != nil {
		t.Fatal(err)
	}

	activeFile := "nomic-embed-text-v1.5.Q8_0.gguf"
	unusedFile := "custom-unused.gguf"
	if err := os.WriteFile(filepath.Join(modelsDir, activeFile), []byte("GGUF-active-model"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, unusedFile), []byte("GGUF-unused-model"), 0o640); err != nil {
		t.Fatal(err)
	}
	// Files/entries that must be ignored in listing and rejected on delete:
	if err := os.WriteFile(filepath.Join(modelsDir, ".tmp-job_1-abc.gguf"), []byte("tmp"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, ".hidden.gguf"), []byte("hidden"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, "readme.txt"), []byte("readme"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(modelsDir, "subdir.gguf"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(modelsDir, "escape.gguf")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(modelsDir, "missing.gguf"), filepath.Join(modelsDir, "dangling.gguf")); err != nil {
		t.Fatal(err)
	}

	// Configure activeFile as the active built-in model_file.
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":       "built_in",
		"model_file": activeFile,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// GET /api/v1/admin/ai/embeddings lists ONLY the two valid regular .gguf files with active flag & catalog_model_id.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	res := decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if len(res.InstalledModels) != 2 {
		t.Fatalf("installed_models = %+v, want 2 entries", res.InstalledModels)
	}
	if res.InstalledModels[0].Filename != unusedFile || res.InstalledModels[0].Active || res.InstalledModels[0].CatalogModelID != "" {
		t.Errorf("installed_models[0] = %+v, want unused custom file", res.InstalledModels[0])
	}
	if res.InstalledModels[1].Filename != activeFile || !res.InstalledModels[1].Active ||
		res.InstalledModels[1].CatalogModelID != embeddings.CatalogIDNomicEmbedTextV15Q8 {
		t.Errorf("installed_models[1] = %+v, want active nomic file", res.InstalledModels[1])
	}

	// DELETE rejects traversal, separators, non-.gguf, dotfiles, temp files, directories, escaping and dangling symlinks with 400.
	for _, rawSegment := range []string{
		"..%2Foutside.gguf",
		"foo%5Cbar.gguf",
		"a..b.gguf",
		".hidden.gguf",
		".tmp-job_1-abc.gguf",
		"readme.txt",
		"subdir.gguf",
		"escape.gguf",
		"dangling.gguf",
		"placeholder-id",
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodDelete, adminAIModelsBasePath+"/"+rawSegment, nil, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusBadRequest, "invalid_model_filename")
	}
	// Verify outside file and escaping symlink remain untouched.
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("outside.gguf must not be removed: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(modelsDir, "escape.gguf")); err != nil {
		t.Fatalf("escape.gguf symlink must not be removed: %v", err)
	}

	// DELETE missing .gguf returns 404.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminAIModelsBasePath+"/missing-model.gguf", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// DELETE currently configured active model_file returns 409 model_in_use and keeps file on disk.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminAIModelsBasePath+"/"+activeFile, nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "model_in_use")
	if _, err := os.Stat(filepath.Join(modelsDir, activeFile)); err != nil {
		t.Fatalf("active model file must not be deleted: %v", err)
	}

	// POST /download for an already-installed active model also returns 409 model_in_use
	// rather than silently overwriting the active file on disk.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
		"model_id": embeddings.CatalogIDNomicEmbedTextV15Q8,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "model_in_use")

	// DELETE unused .gguf returns 204 No Content, removes file, updates GET listing, and writes audit log entry.
	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminAIModelsBasePath+"/"+unusedFile, nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	if _, err := os.Stat(filepath.Join(modelsDir, unusedFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unused model should have been deleted: %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	res = decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if len(res.InstalledModels) != 1 || res.InstalledModels[0].Filename != activeFile {
		t.Fatalf("installed_models after delete = %+v, want only %s", res.InstalledModels, activeFile)
	}

	var delAuditMeta string
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT metadata_json FROM audit_logs WHERE action = 'admin.ai_model_deleted' ORDER BY created_at DESC, id DESC LIMIT 1",
	).Scan(&delAuditMeta); err != nil {
		t.Fatalf("query delete audit log: %v", err)
	}
	if !strings.Contains(delAuditMeta, unusedFile) {
		t.Fatalf("unexpected delete audit metadata: %s", delAuditMeta)
	}
}
