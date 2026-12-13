package app_test

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	adminAIEmbeddingsPath     = "/api/v1/admin/ai/embeddings"
	adminAIEmbeddingsTestPath = "/api/v1/admin/ai/embeddings/test"
	adminAIModelsDownloadPath = "/api/v1/admin/ai/models/download"
	adminAIModelsBasePath     = "/api/v1/admin/ai/models"
)

func init() {
	registerAdminContentCheck("admin_ai_embeddings", func(t *testing.T, f adminContentFixture) []byte {
		stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
		headers := sameOriginHeaders(f.ti)

		embedSrv := httptest.NewServer(newAppFakeEmbedHandler(4))
		t.Cleanup(embedSrv.Close)

		var out bytes.Buffer
		appendBytes := func(b []byte) {
			out.Write(b)
			out.WriteByte('\n')
		}

		// 1. Plant an unused local .gguf and inspect GET before enabling (must reflect
		// Alice's planted eligible items and local installed_models without leaking text).
		modelsDir := filepath.Join(f.ti.DataDir, "models")
		if err := os.MkdirAll(modelsDir, 0o750); err != nil {
			t.Fatalf("mkdir models dir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(modelsDir, "privacy-check.gguf"), []byte("GGUF-privacy-check"), 0o640); err != nil {
			t.Fatalf("write privacy-check.gguf: %v", err)
		}

		initialBody := f.getAdmin(t, adminAIEmbeddingsPath)
		appendBytes(initialBody)
		initial := decodeIsolation[settings.AIEmbeddingsResource](t, initialBody)
		if initial.Status.EligibleItems.Total == 0 {
			t.Fatalf("expected Alice's planted items in eligible_items.total, got %+v", initial.Status.EligibleItems)
		}
		if len(initial.InstalledModels) == 0 {
			t.Fatalf("expected planted privacy-check.gguf in installed_models, got %+v", initial.InstalledModels)
		}

		// Exercise model download validation error, 202 download response, live
		// status.download in GET, and model deletion surfaces without hitting any external network.
		resp, dlErrBody := doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
			"model_id": embeddings.CatalogIDEmbeddingGemma300MQ8,
		}, f.adminCookie, headers)
		assertAccountStatus(t, resp, dlErrBody, http.StatusBadRequest, "license_acceptance_required")
		appendBytes(dlErrBody)

		queuedJob, qerr := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
			Pool:        jobs.PoolMaintenance,
			Kind:        embeddings.JobKindDownloadModel,
			DedupeKey:   embeddings.DownloadModelDedupeKey,
			Payload:     json.RawMessage(`{"model_id":"` + embeddings.CatalogIDAllMiniLML6V2Q8 + `"}`),
			MaxAttempts: 1,
			RunAt:       f.ti.Clock.Now().Add(time.Hour),
		})
		if qerr != nil {
			t.Fatalf("enqueue future download job for privacy check: %v", qerr)
		}
		resp, dl202Body := doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{
			"model_id": embeddings.CatalogIDAllMiniLML6V2Q8,
		}, f.adminCookie, headers)
		assertAccountStatus(t, resp, dl202Body, http.StatusAccepted, "")
		appendBytes(dl202Body)

		withDownloadBody := f.getAdmin(t, adminAIEmbeddingsPath)
		appendBytes(withDownloadBody)
		withDownload := decodeIsolation[settings.AIEmbeddingsResource](t, withDownloadBody)
		if withDownload.Status.Download == nil || withDownload.Status.Download.JobID != queuedJob.ID {
			t.Fatalf("expected status.download populated in GET during privacy check, got %+v", withDownload.Status.Download)
		}

		resp, cancelBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/jobs/"+queuedJob.ID+"/cancel", nil, f.adminCookie, headers)
		assertAccountStatus(t, resp, cancelBody, http.StatusOK, "")
		appendBytes(cancelBody)

		resp, delBody := doJSONReq(t, f.ti, http.MethodDelete, adminAIModelsBasePath+"/privacy-check.gguf", nil, f.adminCookie, headers)
		assertAccountStatus(t, resp, delBody, http.StatusNoContent, "")
		appendBytes(delBody)

		// 2. Test connection against loopback fake server.
		resp, testBody := doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
			"mode":  "external",
			"url":   embedSrv.URL,
			"model": "privacy-check-embed",
		}, f.adminCookie, headers)
		assertAccountStatus(t, resp, testBody, http.StatusOK, "")
		appendBytes(testBody)

		// 3. Subscribe to Admin SSE stream and enable external embeddings so backfill
		// indexes Alice's planted items and emits ai.status events.
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		sseResp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
		defer sseResp.Body.Close()

		resp, patchBody := doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
			"mode":  "external",
			"url":   embedSrv.URL,
			"model": "privacy-check-embed",
		}, f.adminCookie, headers)
		assertAccountStatus(t, resp, patchBody, http.StatusOK, "")
		appendBytes(patchBody)

		// Wait on real ai.status SSE events until the active index promotes.
		for {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				t.Fatalf("read admin event stream waiting for ai.status active index: %v", err)
			}
			appendBytes([]byte(ev.Raw))
			if ev.Event != adminstream.EventAIStatus {
				continue
			}
			var payload adminstream.AIStatusEvent
			if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
				t.Fatalf("decode ai.status event %s: %v", ev.Data, err)
			}
			if payload.ActiveIndex != nil && payload.ActiveIndex.Model == "privacy-check-embed" && payload.Backfill != nil && payload.Backfill.Status == "completed" {
				break
			}
		}

		// 4. Inspect GET with populated active index and chunks from Alice's planted items.
		activeBody := f.getAdmin(t, adminAIEmbeddingsPath)
		appendBytes(activeBody)

		// 5. Cleanly disable with clear_vectors so sibling content checks run on a clean state.
		resp, offBody := doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
			"mode":          "disabled",
			"clear_vectors": true,
		}, f.adminCookie, headers)
		assertAccountStatus(t, resp, offBody, http.StatusOK, "")
		appendBytes(offBody)

		for {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				t.Fatalf("read admin event stream waiting for ai.status disabled: %v", err)
			}
			appendBytes([]byte(ev.Raw))
			if ev.Event != adminstream.EventAIStatus {
				continue
			}
			var payload adminstream.AIStatusEvent
			if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
				t.Fatalf("decode ai.status event %s: %v", ev.Data, err)
			}
			if payload.Mode == string(config.AIEmbeddingsDisabled) && payload.ActiveIndex == nil {
				break
			}
		}

		return out.Bytes()
	})
}

type authCaptureEmbedServer struct {
	mu       sync.Mutex
	wantAuth string
	dim      int
	calls    int
	auths    []string
	models   []string
}

func newAuthCaptureEmbedServer(t *testing.T, dim int, wantAuth string) (*httptest.Server, *authCaptureEmbedServer) {
	t.Helper()
	rec := &authCaptureEmbedServer{dim: dim, wantAuth: wantAuth}
	srv := httptest.NewServer(rec)
	t.Cleanup(srv.Close)
	return srv, rec
}

func (s *authCaptureEmbedServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	authHeader := r.Header.Get("Authorization")
	var req struct {
		Model string   `json:"model"`
		Input []string `json:"input"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}

	s.mu.Lock()
	s.calls++
	s.auths = append(s.auths, authHeader)
	s.models = append(s.models, req.Model)
	wantAuth := s.wantAuth
	dim := s.dim
	s.mu.Unlock()

	if wantAuth != "" && authHeader != wantAuth {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, "unauthorized")
		return
	}

	type datum struct {
		Index     int       `json:"index"`
		Embedding []float32 `json:"embedding"`
	}
	resp := struct {
		Data []datum `json:"data"`
	}{Data: make([]datum, len(req.Input))}
	for i := range req.Input {
		vec := make([]float32, dim)
		for d := range dim {
			vec[d] = float32(d + 1)
		}
		resp.Data[i] = datum{Index: i, Embedding: vec}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func (s *authCaptureEmbedServer) snapshot() (calls int, auths, models []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls, slices.Clone(s.auths), slices.Clone(s.models)
}

func TestAdminAIEmbeddingsAuthAndStepUp(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Unauthenticated requests are rejected with 401.
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, adminAIEmbeddingsPath, nil},
		{http.MethodPatch, adminAIEmbeddingsPath, map[string]any{}},
		{http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{}},
		{http.MethodPost, adminAIModelsDownloadPath, map[string]any{"model_id": embeddings.CatalogIDNomicEmbedTextV15Q8}},
		{http.MethodDelete, adminAIModelsBasePath + "/placeholder-id", nil},
	} {
		resp, body := doJSONReq(t, f.ti, tc.method, tc.path, tc.body, nil, headers)
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	}

	// Non-Admin requests are rejected with 403 admin_required.
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, adminAIEmbeddingsPath, nil},
		{http.MethodPatch, adminAIEmbeddingsPath, map[string]any{}},
		{http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{}},
		{http.MethodPost, adminAIModelsDownloadPath, map[string]any{"model_id": embeddings.CatalogIDNomicEmbedTextV15Q8}},
		{http.MethodDelete, adminAIModelsBasePath + "/placeholder-id", nil},
	} {
		resp, body := doJSONReq(t, f.ti, tc.method, tc.path, tc.body, f.bobCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")
	}

	// Expired step-up allows GET (adminAPI) but rejects mutating routes with 403 step_up_required.
	f.ti.Clock.Advance(auth.StepUpWindow + time.Minute)
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{"threads": 2}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIModelsDownloadPath, map[string]any{"model_id": embeddings.CatalogIDNomicEmbedTextV15Q8}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, adminAIModelsBasePath+"/placeholder-id", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")
}

func TestAdminAIEmbeddingsLifecycleEncryptionGuardsAndAudit(t *testing.T) {
	t.Parallel()

	const (
		secretKey1 = "sk-admin-ai-secret-key-alpha-9182"
		secretKey2 = "sk-admin-ai-secret-key-beta-7364"
	)
	srv1, rec1 := newAuthCaptureEmbedServer(t, 4, "Bearer "+secretKey1)
	srv2, rec2 := newAuthCaptureEmbedServer(t, 6, "")

	f := newSingleUserFixture(t)
	headers := sameOriginHeaders(f.ti)

	// Plant a Note so eligible_items and live backfill have real content to index.
	createNoteHTTP(t, f, map[string]any{
		"name":    "Architecture.md",
		"content": "Outpost semantic search live reload test note.",
	}, nil)

	// 1. Initial GET: disabled, unlocked defaults, curated 4-model catalog, runtime host info.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("GET Cache-Control = %q, want no-store", got)
	}
	res := decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Settings.Mode != config.AIEmbeddingsDisabled || res.Settings.APIKeySet ||
		len(res.Settings.ManagedFields) != 0 ||
		res.Settings.Sources.URL.Source != config.SourceDefault || res.Settings.Sources.URL.Locked ||
		res.Settings.Sources.ModelFile.Source != config.SourceDefault ||
		res.Settings.Sources.Model.Source != config.SourceDefault ||
		res.Settings.Sources.APIKey.Source != config.SourceDefault ||
		res.Settings.Sources.Threads.Source != config.SourceDefault {
		t.Fatalf("unexpected initial settings: %+v", res.Settings)
	}
	if res.Status.Mode != config.AIEmbeddingsDisabled || res.Status.Enabled ||
		res.Status.Helper.HostCores < 1 || res.Status.Helper.EffectiveThreads < 1 ||
		res.Status.EligibleItems.Notes < 1 || res.Status.EligibleItems.Total < 1 {
		t.Fatalf("unexpected initial status: %+v", res.Status)
	}
	if len(res.Catalog) != 4 || res.Catalog[0].ID != embeddings.CatalogIDEmbeddingGemma300MQ8 {
		t.Fatalf("unexpected catalog: %+v", res.Catalog)
	}

	// POST /test with empty body while disabled returns 422 ai_embeddings_not_configured.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "ai_embeddings_not_configured")

	// clear_vectors: true is rejected when not turning semantic search off.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":          "external",
		"url":           srv1.URL,
		"model":         "model-a",
		"api_key":       secretKey1,
		"clear_vectors": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 2. Live transition Off -> External with encrypted API key (no restart).
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	sseResp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
	defer sseResp.Body.Close()

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":    "external",
		"url":     srv1.URL,
		"model":   "model-a",
		"api_key": secretKey1,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), secretKey1) {
		t.Fatalf("PATCH response leaked api_key secret: %s", body)
	}
	var rawPatch struct {
		Settings map[string]any `json:"settings"`
	}
	if err := json.Unmarshal(body, &rawPatch); err != nil {
		t.Fatalf("decode raw PATCH response: %v", err)
	}
	if _, hasPlainField := rawPatch.Settings["api_key"]; hasPlainField {
		t.Fatalf("PATCH response settings exposed plaintext api_key field: %s", body)
	}
	res = decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Settings.Mode != config.AIEmbeddingsExternal || res.Settings.URL != srv1.URL ||
		res.Settings.Model != "model-a" || res.Settings.EffectiveModel != "model-a" ||
		!res.Settings.APIKeySet || res.Settings.Sources.URL.Source != config.SourceDB ||
		res.Settings.Sources.APIKey.Source != config.SourceDB {
		t.Fatalf("unexpected external settings: %+v", res.Settings)
	}

	// Verify SQLite holds encrypted ciphertext (never plaintext) and logs never leak secretKey1.
	var storedCipher string
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT value FROM instance_settings WHERE key = ?",
		config.AIEmbeddingsAPIKeyKey,
	).Scan(&storedCipher); err != nil {
		t.Fatalf("read stored ai.embeddings.api_key: %v", err)
	}
	if storedCipher == "" || strings.Contains(storedCipher, secretKey1) {
		t.Fatalf("stored ai.embeddings.api_key must be encrypted ciphertext, got %q", storedCipher)
	}
	if strings.Contains(f.ti.Logs.String(), secretKey1) {
		t.Fatal("API key leaked into structured logs")
	}

	// Verify audit log recorded save without leaking plaintext key.
	var auditActor, auditMeta string
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT actor_id, metadata_json FROM audit_logs WHERE action = 'admin.ai_embeddings_settings_updated' ORDER BY created_at DESC, id DESC LIMIT 1",
	).Scan(&auditActor, &auditMeta); err != nil {
		t.Fatalf("query ai settings audit log: %v", err)
	}
	if auditActor != f.admin.ID || strings.Contains(auditMeta, secretKey1) ||
		!strings.Contains(auditMeta, `"mode":"external"`) ||
		!strings.Contains(auditMeta, `"api_key_set":true`) {
		t.Fatalf("unexpected audit log entry: actor=%q meta=%s", auditActor, auditMeta)
	}

	// Wait via real ai.status SSE event for live backfill to promote model-a.
	for {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read SSE waiting for model-a active index: %v", err)
		}
		if ev.Event != adminstream.EventAIStatus {
			continue
		}
		var payload adminstream.AIStatusEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode ai.status: %v", err)
		}
		if payload.ActiveIndex != nil && payload.ActiveIndex.Model == "model-a" && payload.Backfill != nil && payload.Backfill.Status == "completed" {
			break
		}
	}

	calls1, auths1, _ := rec1.snapshot()
	if calls1 == 0 || !slices.Contains(auths1, "Bearer "+secretKey1) {
		t.Fatalf("expected live backfill calls authenticated with decrypted DB key, got calls=%d auths=%v", calls1, auths1)
	}

	// GET confirms active index metadata, chunk count, and vector bytes without leaking api_key.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), secretKey1) {
		t.Fatal("GET response leaked api_key")
	}
	res = decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Status.ActiveIndex == nil || res.Status.ActiveIndex.Model != "model-a" ||
		res.Status.ActiveIndex.Dimensions != 4 || res.Status.TotalChunkCount == 0 ||
		res.Status.TotalVectorBytes == 0 {
		t.Fatalf("unexpected active status after backfill: %+v", res.Status)
	}

	// 3. URL-swap API key guard: changing url while DB key exists without replacement or clear_api_key is rejected.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"url": srv2.URL,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	if c2, _, _ := rec2.snapshot(); c2 != 0 {
		t.Fatalf("rejected URL swap contacted srv2 (%d calls)", c2)
	}

	// 4. confirm_model_switch enforcement: switching model without flag returns 409 model_switch_confirmation_required.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"model": "model-b",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "model_switch_confirmation_required")
	var problemBody map[string]any
	if err := json.Unmarshal(body, &problemBody); err != nil {
		t.Fatalf("decode problem: %v", err)
	}
	if problemBody["current_model"] != "model-a" || problemBody["target_model"] != "model-b" {
		t.Fatalf("unexpected model switch problem extensions: %+v", problemBody)
	}

	// Updating threads or rotating api_key on the same model does NOT require confirm_model_switch.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"threads": 2,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if decodeIsolation[settings.AIEmbeddingsResource](t, body).Settings.Threads != 2 {
		t.Fatalf("expected threads=2, got %s", body)
	}

	// 5. Switch model + URL live with confirm_model_switch: true and clear_api_key: true (4-dim -> 6-dim atomic switch).
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":                 "external",
		"url":                  srv2.URL,
		"model":                "model-b",
		"clear_api_key":        true,
		"confirm_model_switch": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	res = decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Settings.APIKeySet || res.Settings.URL != srv2.URL || res.Settings.Model != "model-b" {
		t.Fatalf("unexpected settings after switch: %+v", res.Settings)
	}

	for {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read SSE waiting for model-b promotion: %v", err)
		}
		if ev.Event != adminstream.EventAIStatus {
			continue
		}
		var payload adminstream.AIStatusEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode ai.status: %v", err)
		}
		if payload.ActiveIndex != nil && payload.ActiveIndex.Model == "model-b" && payload.ActiveIndex.Dimensions == 6 && payload.Backfill != nil && payload.Backfill.Status == "completed" {
			break
		}
	}
	calls2, auths2, _ := rec2.snapshot()
	if calls2 == 0 || slices.Contains(auths2, "Bearer "+secretKey1) {
		t.Fatalf("srv2 backfill calls=%d auths=%v (must be >0 and never contain old key)", calls2, auths2)
	}

	// 6. Clean mode-switch key semantics: External -> Built-in without confirm_model_switch is rejected with 409,
	// and with confirm_model_switch: true clears url and model so EffectiveModel derives from model_file.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":       "built_in",
		"model_file": "bge-small-en-v1.5-q8_0.gguf",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusConflict, "model_switch_confirmation_required")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":                 "built_in",
		"model_file":           "bge-small-en-v1.5-q8_0.gguf",
		"confirm_model_switch": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	res = decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Settings.Mode != config.AIEmbeddingsBuiltIn || res.Settings.URL != "" ||
		res.Settings.Model != "" || res.Settings.ModelFile != "bge-small-en-v1.5-q8_0.gguf" ||
		res.Settings.EffectiveModel != "bge-small-en-v1.5-q8_0" {
		t.Fatalf("unexpected settings after External->Built-in switch: %+v", res.Settings)
	}
	// Missing model file on disk degrades gracefully instead of failing PATCH.
	if res.Status.ErrorCode == "" {
		t.Fatalf("expected degraded status error_code for missing built-in model/binary, got %+v", res.Status)
	}

	// Built-in -> External clears model_file.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":                 "external",
		"url":                  srv2.URL,
		"model":                "model-b",
		"confirm_model_switch": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	res = decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Settings.Mode != config.AIEmbeddingsExternal || res.Settings.ModelFile != "" || res.Settings.URL != srv2.URL {
		t.Fatalf("unexpected settings after Built-in->External switch: %+v", res.Settings)
	}

	// 7. Turn Off with clear_vectors: true clears url/model_file/model and purges stored vectors.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":          "disabled",
		"clear_vectors": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	res = decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Settings.Mode != config.AIEmbeddingsDisabled || res.Settings.URL != "" ||
		res.Settings.ModelFile != "" || res.Settings.Model != "" {
		t.Fatalf("expected cleared keys on Off, got %+v", res.Settings)
	}
	if res.Status.Enabled || res.Status.ActiveIndex != nil || res.Status.TotalChunkCount != 0 || res.Status.TotalVectorBytes != 0 {
		t.Fatalf("expected purged vectors after clear_vectors: true, got %+v", res.Status)
	}
	rs, err := f.ti.Embeddings.Store().GetRuntimeState(t.Context())
	if err != nil || rs.Enabled {
		t.Fatalf("embedding_runtime_state after Off = (%+v, %v), want enabled=false", rs, err)
	}

	// 8. Two-step URL-swap guard: turning Off without clear_api_key must still block
	// re-enabling on another URL without explicitly replacing or clearing the saved DB key.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":    "external",
		"url":     srv1.URL,
		"model":   "model-c",
		"api_key": secretKey2,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode": "disabled",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":  "external",
		"url":   srv2.URL,
		"model": "model-c",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// Turning Off with clear_api_key: true clears the stored DB key cleanly.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":          "disabled",
		"clear_api_key": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if decodeIsolation[settings.AIEmbeddingsResource](t, body).Settings.APIKeySet {
		t.Fatal("expected api_key_set=false after clear_api_key: true")
	}

	if logs := f.ti.Logs.String(); strings.Contains(logs, secretKey1) || strings.Contains(logs, secretKey2) {
		t.Fatal("API key secret leaked into Instance logs")
	}
}

func TestAdminAIEmbeddingsConfigOverridesAndLocks(t *testing.T) {
	t.Parallel()

	const envAPIKey = "sk-env-managed-ai-key-4455"
	srv, _ := newAuthCaptureEmbedServer(t, 4, "Bearer "+envAPIKey)

	f := newSingleUserFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_AI_EMBEDDINGS_URL":     srv.URL,
			"OUTPOST_AI_EMBEDDINGS_MODEL":   "env-locked-model",
			"OUTPOST_AI_EMBEDDINGS_API_KEY": envAPIKey,
		}),
		testutil.WithTOMLBytes([]byte(`
[ai.embeddings]
threads = 3
`)),
	)
	headers := sameOriginHeaders(f.ti)

	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), envAPIKey) {
		t.Fatal("GET leaked env-managed API key")
	}
	res := decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if res.Settings.Mode != config.AIEmbeddingsExternal || !res.Settings.APIKeySet || res.Settings.Threads != 3 {
		t.Fatalf("unexpected managed settings: %+v", res.Settings)
	}
	if res.Settings.Sources.URL.Source != config.SourceEnv || !res.Settings.Sources.URL.Locked ||
		res.Settings.Sources.Model.Source != config.SourceEnv || !res.Settings.Sources.Model.Locked ||
		res.Settings.Sources.APIKey.Source != config.SourceEnv || !res.Settings.Sources.APIKey.Locked ||
		res.Settings.Sources.Threads.Source != config.SourceTOML || !res.Settings.Sources.Threads.Locked ||
		res.Settings.Sources.ModelFile.Source != config.SourceDefault || res.Settings.Sources.ModelFile.Locked {
		t.Fatalf("unexpected field sources: %+v", res.Settings.Sources)
	}
	for _, field := range []string{"url", "model", "api_key", "threads"} {
		if !slices.Contains(res.Settings.ManagedFields, field) {
			t.Fatalf("expected %q in managed_fields %v", field, res.Settings.ManagedFields)
		}
	}

	// All edits touching env/toml-locked fields or switching away from an env-locked mode return 409 managed_by_config.
	for _, patch := range []map[string]any{
		{"url": "http://127.0.0.1:19999"},
		{"model": "other-model"},
		{"api_key": "sk-override"},
		{"clear_api_key": true},
		{"threads": 4},
		{"mode": "disabled"},
		{"mode": "built_in", "model_file": "bge-small-en-v1.5-q8_0.gguf"},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, patch, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")
	}

	// Partial lock: only threads locked in TOML still allows DB edits to unlocked mode/url/model.
	fPartial := newSingleUserFixture(t, testutil.WithTOMLBytes([]byte(`
[ai.embeddings]
threads = 2
`)))
	partialHeaders := sameOriginHeaders(fPartial.ti)

	resp, body = doJSONReq(t, fPartial.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"threads": 5,
	}, fPartial.adminCookie, partialHeaders)
	assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")

	resp, body = doJSONReq(t, fPartial.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":    "external",
		"url":     srv.URL,
		"model":   "unlocked-model",
		"api_key": envAPIKey,
	}, fPartial.adminCookie, partialHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	partialRes := decodeIsolation[settings.AIEmbeddingsResource](t, body)
	if partialRes.Settings.Threads != 2 || partialRes.Settings.Mode != config.AIEmbeddingsExternal || partialRes.Settings.Model != "unlocked-model" {
		t.Fatalf("unexpected partial-lock settings: %+v", partialRes.Settings)
	}

	// Env-managed api_key with unlocked DB URL: Admin can configure URL without touching locked key,
	// and POST /test never forwards the env key to a different submitted URL.
	srvOther, recOther := newAuthCaptureEmbedServer(t, 4, "")
	fEnvKey := newSingleUserFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_AI_EMBEDDINGS_API_KEY": envAPIKey,
	}))
	envKeyHeaders := sameOriginHeaders(fEnvKey.ti)
	resp, body = doJSONReq(t, fEnvKey.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":  "external",
		"url":   srv.URL,
		"model": "env-key-db-url",
	}, fEnvKey.adminCookie, envKeyHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, fEnvKey.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":  "external",
		"url":   srvOther.URL,
		"model": "other",
	}, fEnvKey.adminCookie, envKeyHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if calls, auths, _ := recOther.snapshot(); calls != 1 || auths[0] != "" {
		t.Fatalf("POST /test leaked env api_key to different URL: calls=%d auths=%v", calls, auths)
	}
}

func TestAdminAIEmbeddingsTestEndpointOptionBAndSecretSafety(t *testing.T) {
	t.Parallel()

	const savedKey = "sk-test-saved-db-secret-3344"

	srvAuth, recAuth := newAuthCaptureEmbedServer(t, 4, "Bearer "+savedKey)
	srvOther, recOther := newAuthCaptureEmbedServer(t, 8, "")

	// Private LAN / Docker target server.
	privateHandler := newAppFakeEmbedHandler(5)
	privateSrv := httptest.NewServer(privateHandler)
	t.Cleanup(privateSrv.Close)
	_, privatePort, err := net.SplitHostPort(privateSrv.Listener.Addr().String())
	if err != nil {
		t.Fatalf("SplitHostPort(private): %v", err)
	}

	// Public HTTPS target server.
	publicHandler := newAppFakeEmbedHandler(7)
	publicTLSSrv := httptest.NewTLSServer(publicHandler)
	t.Cleanup(publicTLSSrv.Close)
	roots := x509.NewCertPool()
	roots.AddCert(publicTLSSrv.Certificate())

	var privateDials atomic.Int32
	var publicDials atomic.Int32

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(outbound.Network{
		RootCAs: roots,
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch host {
			case "ollama", "ollama.lan.example.":
				return []netip.Addr{netip.MustParseAddr(fixturePrivateIP)}, nil
			case "example.com.":
				return []netip.Addr{netip.MustParseAddr(fixturePublicIP)}, nil
			default:
				return nil, errors.New("unknown host: " + host)
			}
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, _, derr := net.SplitHostPort(address)
			if derr != nil {
				return nil, derr
			}
			switch host {
			case fixturePrivateIP:
				privateDials.Add(1)
				return (&net.Dialer{}).DialContext(ctx, network, privateSrv.Listener.Addr().String())
			case fixturePublicIP:
				publicDials.Add(1)
				return (&net.Dialer{}).DialContext(ctx, network, publicTLSSrv.Listener.Addr().String())
			default:
				return (&net.Dialer{}).DialContext(ctx, network, address)
			}
		},
	}))
	headers := sameOriginHeaders(f.ti)

	// 1. Loopback probe succeeds with latency & dimensions without saving any settings.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":    "external",
		"url":     srvAuth.URL,
		"model":   "probe-model",
		"api_key": savedKey,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), savedKey) {
		t.Fatal("POST /test response leaked submitted api_key")
	}
	tr := decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if !tr.OK || tr.Mode != config.AIEmbeddingsExternal || tr.Dimensions != 4 ||
		tr.LatencyMS < 0 || tr.RemotePublicHost || tr.PrivateOriginBlocked || tr.Host != "127.0.0.1" {
		t.Fatalf("unexpected loopback test result: %+v", tr)
	}
	// Verify nothing was saved.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAIEmbeddingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if decodeIsolation[settings.AIEmbeddingsResource](t, body).Settings.Mode != config.AIEmbeddingsDisabled {
		t.Fatal("POST /test unexpectedly modified saved settings")
	}

	// Verify audit log entry was written for the test action without leaking the key.
	var testAuditMeta string
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT metadata_json FROM audit_logs WHERE action = 'admin.ai_embeddings_tested' ORDER BY created_at DESC, id DESC LIMIT 1",
	).Scan(&testAuditMeta); err != nil {
		t.Fatalf("query ai test audit log: %v", err)
	}
	if strings.Contains(testAuditMeta, savedKey) || !strings.Contains(testAuditMeta, `"ok":true`) || !strings.Contains(testAuditMeta, `"dimensions":4`) {
		t.Fatalf("unexpected ai test audit metadata: %s", testAuditMeta)
	}

	// 2. Unapproved single-label Docker origin returns private_origin_blocked: true with 0 dials.
	ollamaOrigin := "http://ollama:" + privatePort
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":  "external",
		"url":   ollamaOrigin,
		"model": "nomic-embed-text",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if tr.OK || !tr.PrivateOriginBlocked || tr.PrivateOrigin != ollamaOrigin ||
		tr.RemotePublicHost || tr.ErrorCode != "private_origin_blocked" {
		t.Fatalf("unexpected unapproved Docker origin test result: %+v", tr)
	}
	if privateDials.Load() != 0 {
		t.Fatalf("unapproved Docker host was dialed %d times, want 0", privateDials.Load())
	}

	// 3. Unapproved multi-label LAN DNS resolving to private RFC1918 IP also reports private_origin_blocked: true
	// and remote_public_host: false with 0 dials.
	lanOrigin := "http://ollama.lan.example:" + privatePort
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":  "external",
		"url":   lanOrigin,
		"model": "nomic-embed-text",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if tr.OK || !tr.PrivateOriginBlocked || tr.PrivateOrigin != lanOrigin ||
		tr.RemotePublicHost || tr.ErrorCode != "private_origin_blocked" {
		t.Fatalf("unexpected unapproved LAN DNS test result: %+v", tr)
	}
	if privateDials.Load() != 0 {
		t.Fatalf("unapproved LAN host was dialed %d times, want 0", privateDials.Load())
	}

	// 4. Approving the Docker origin in Connected accounts -> Servers on your own network makes POST /test succeed immediately.
	putAdminSyncPrivateOrigins(t, f, []string{ollamaOrigin})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":  "external",
		"url":   ollamaOrigin,
		"model": "nomic-embed-text",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if !tr.OK || tr.Dimensions != 5 || tr.PrivateOriginBlocked || tr.RemotePublicHost || tr.Host != "ollama" {
		t.Fatalf("unexpected approved Docker origin test result: %+v", tr)
	}

	// 5. Public remote HTTPS host succeeds and flags remote_public_host: true with host name for privacy warning.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":  "external",
		"url":   "https://example.com",
		"model": "remote-embed",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if !tr.OK || tr.Dimensions != 7 || !tr.RemotePublicHost || tr.Host != "example.com" || tr.PrivateOriginBlocked {
		t.Fatalf("unexpected public remote host test result: %+v", tr)
	}

	// 6. Plain HTTP with API key to public host is blocked cleanly without dialing.
	dialsBefore := publicDials.Load()
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":    "external",
		"url":     "http://example.com",
		"model":   "remote-embed",
		"api_key": "sk-must-not-send-over-http",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if tr.OK || tr.PrivateOriginBlocked || !tr.RemotePublicHost || tr.ErrorCode != "insecure_http_api_key" {
		t.Fatalf("unexpected insecure HTTP+key test result: %+v", tr)
	}
	if publicDials.Load() != dialsBefore {
		t.Fatal("insecure HTTP+key request dialed public host")
	}

	// Raw private IP literal is blocked and NOT marked as approvable private_origin_blocked.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":  "external",
		"url":   "http://192.168.1.50:11434",
		"model": "nomic-embed-text",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if tr.OK || tr.PrivateOriginBlocked || tr.ErrorCode != "destination_blocked" {
		t.Fatalf("unexpected raw private IP test result: %+v", tr)
	}

	// 7. Saved DB API key is reused ONLY for the exact saved URL and NEVER sent to a different URL.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
		"mode":    "external",
		"url":     srvAuth.URL,
		"model":   "saved-model",
		"api_key": savedKey,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Probe saved config ({}): reuses decrypted DB key and succeeds.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if !tr.OK || tr.Dimensions != 4 {
		t.Fatalf("saved config probe failed: %+v", tr)
	}

	// Probe a DIFFERENT URL without supplying api_key: NEVER sends saved DB key!
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":  "external",
		"url":   srvOther.URL,
		"model": "other-model",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if !tr.OK || tr.Dimensions != 8 {
		t.Fatalf("different URL probe failed: %+v", tr)
	}
	otherCalls, otherAuths, _ := recOther.snapshot()
	if otherCalls != 1 || otherAuths[0] != "" {
		t.Fatalf("POST /test leaked saved DB key to different URL: calls=%d auths=%v", otherCalls, otherAuths)
	}

	// Probe saved URL with clear_api_key: true omits the saved key (triggering 401 unauthorized).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"clear_api_key": true,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if tr.OK || tr.ErrorCode != "unauthorized" {
		t.Fatalf("expected unauthorized when clear_api_key: true omits saved key, got %+v", tr)
	}

	// 8. Built-in readiness probe and PATCH restrict browser-supplied model_file
	// strictly to plain .gguf filenames contained inside <data.dir>/models/.
	outsideFile := filepath.Join(t.TempDir(), "outside.gguf")
	if err := os.WriteFile(outsideFile, []byte("GGUF\x03\x00\x00\x00"), 0o600); err != nil {
		t.Fatalf("write outside gguf: %v", err)
	}
	modelsDir := f.ti.Instance.Config().AIModelsDir()
	if err := os.MkdirAll(modelsDir, 0o750); err != nil {
		t.Fatalf("mkdir models dir: %v", err)
	}
	escapeLink := filepath.Join(modelsDir, "escape-link.gguf")
	if err := os.Symlink(outsideFile, escapeLink); err != nil {
		t.Fatalf("symlink escape: %v", err)
	}
	corruptLocal := filepath.Join(modelsDir, "corrupt-local.gguf")
	if err := os.WriteFile(corruptLocal, []byte("NOTG\x00\x00\x00\x00"), 0o600); err != nil {
		t.Fatalf("write corrupt local gguf: %v", err)
	}

	for _, badPath := range []string{"/etc/passwd", outsideFile, "../outside.gguf", "escape-link.gguf", "plain.txt"} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
			"mode":       "built_in",
			"model_file": badPath,
		}, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

		resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIEmbeddingsPath, map[string]any{
			"mode":                 "built_in",
			"model_file":           badPath,
			"confirm_model_switch": true,
		}, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":       "built_in",
		"model_file": "corrupt-local.gguf",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if tr.OK || tr.Mode != config.AIEmbeddingsBuiltIn || (tr.ErrorCode != "invalid_model_file" && tr.ErrorCode != "missing_binary" && tr.ErrorCode != "missing_prlimit") {
		t.Fatalf("unexpected built-in corrupt local file test result: %+v", tr)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIEmbeddingsTestPath, map[string]any{
		"mode":       "built_in",
		"model_file": "nonexistent-model.gguf",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	tr = decodeIsolation[settings.AIEmbeddingsTestResult](t, body)
	if tr.OK || tr.Mode != config.AIEmbeddingsBuiltIn || (tr.ErrorCode != "missing_binary" && tr.ErrorCode != "missing_model" && tr.ErrorCode != "missing_prlimit") {
		t.Fatalf("unexpected built-in readiness test result: %+v", tr)
	}

	// Confirm saved key never leaked to srvAuth's non-authorized callers or Instance logs.
	if _, auths, _ := recAuth.snapshot(); len(auths) == 0 {
		t.Fatal("expected authenticated probe calls to srvAuth")
	}
	if strings.Contains(f.ti.Logs.String(), savedKey) {
		t.Fatal("saved DB API key leaked into Instance logs")
	}
}
