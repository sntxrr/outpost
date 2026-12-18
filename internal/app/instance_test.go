package app_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

func TestHealthzAndReadyzLifecycle(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithDeferStart())

	// Before Start/migrations: /healthz is 200, /readyz is 503 with minimal JSON.
	resp, err := ti.Client.Get(ti.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /healthz status = %d, want 200", resp.StatusCode)
	}
	var health map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil {
		t.Fatalf("decode /healthz: %v", err)
	}
	if len(health) != 1 || health["status"] != "ok" {
		t.Fatalf("unexpected /healthz payload (must be minimal JSON): %#v", health)
	}

	readyBefore, err := ti.Client.Get(ti.URL + "/readyz")
	if err != nil {
		t.Fatalf("GET /readyz (before start): %v", err)
	}
	defer readyBefore.Body.Close()
	if readyBefore.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("GET /readyz before Start status = %d, want 503", readyBefore.StatusCode)
	}
	var notReady map[string]any
	if err := json.NewDecoder(readyBefore.Body).Decode(&notReady); err != nil {
		t.Fatalf("decode /readyz (before): %v", err)
	}
	if len(notReady) != 1 || notReady["status"] != "not_ready" {
		t.Fatalf("unexpected /readyz (before) payload: %#v", notReady)
	}

	// Start runs DB open + migrations; /readyz flips to 200.
	if err := ti.Instance.Start(context.Background()); err != nil {
		t.Fatalf("Instance.Start(): %v", err)
	}

	readyAfter, err := ti.Client.Get(ti.URL + "/readyz")
	if err != nil {
		t.Fatalf("GET /readyz (after start): %v", err)
	}
	defer readyAfter.Body.Close()
	if readyAfter.StatusCode != http.StatusOK {
		t.Fatalf("GET /readyz after Start status = %d, want 200", readyAfter.StatusCode)
	}
}

// TestInstanceDefaultRoutingSPAAndConfigReload exercises default routing,
// RFC 9457 unknown-API/405 responses, SPA deep-link fallback, immutable asset
// headers, loopback insecure_http_warning=false, and SQLite config reload on
// one shared default TestInstance. Full Env > TOML > SQLite > Default
// precedence and URL scheme helpers are unit-tested in internal/config.
func TestInstanceDefaultRoutingSPAAndConfigReload(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	ti := testutil.NewTestInstance(t)

	// Default loopback http://127.0.0.1:8080 does not emit insecure HTTP warning.
	metaDefault := fetchMeta(t, ti)
	if metaDefault.InsecureHTTPWarning {
		t.Fatal("expected insecure_http_warning=false for loopback http://127.0.0.1:8080")
	}
	if metaDefault.ServerVersion != version.ServerVersion || metaDefault.APIVersion != version.APIVersion || metaDefault.MinClientAPIVersion != version.MinClientAPIVersion {
		t.Fatalf("unexpected version metadata: %+v", metaDefault)
	}

	// SQLite operational setting overrides default after ReloadConfig.
	if err := ti.DB.SetOperationalSetting(ctx, "instance.name", "From SQLite"); err != nil {
		t.Fatalf("set sqlite instance.name: %v", err)
	}
	if err := ti.Instance.ReloadConfig(ctx); err != nil {
		t.Fatalf("ReloadConfig: %v", err)
	}
	if metaDB := fetchMeta(t, ti); metaDB.InstanceName != "From SQLite" {
		t.Fatalf("meta.instance_name = %q, want From SQLite", metaDB.InstanceName)
	}
	if s, _ := ti.Instance.Config().Setting("instance.name"); s.Source != config.SourceDB || s.Locked {
		t.Fatalf("expected db source unlocked, got %+v", s)
	}

	// Unknown API routes return RFC 9457 JSON, never SPA HTML.
	for _, p := range []string{"/api/v1/does-not-exist", "/api/unknown", "/api/v1/openapi.json", "/api/v1/docs"} {
		resp, err := ti.Client.Get(ti.URL + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()

		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET %s status = %d, want 404 (body=%s)", p, resp.StatusCode, string(body))
		}
		if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, httpapi.ProblemContentType) {
			t.Fatalf("GET %s Content-Type = %q, want %q", p, ct, httpapi.ProblemContentType)
		}
		if strings.Contains(string(body), "<!doctype html") || strings.Contains(string(body), "<html") {
			t.Fatalf("GET %s leaked SPA HTML: %s", p, string(body))
		}

		var prob httpapi.Problem
		if err := json.Unmarshal(body, &prob); err != nil {
			t.Fatalf("GET %s invalid problem JSON: %v (%s)", p, err, string(body))
		}
		if prob.Status != 404 || prob.Code != "not_found" || prob.RequestID == "" || prob.Type == "" {
			t.Fatalf("GET %s incomplete RFC 9457 problem: %+v", p, prob)
		}
		if hdr := resp.Header.Get("X-Request-Id"); hdr != prob.RequestID {
			t.Fatalf("GET %s X-Request-Id %q != problem.request_id %q", p, hdr, prob.RequestID)
		}
	}

	// Wrong HTTP method on known API route returns RFC 9457 405.
	req, _ := http.NewRequest(http.MethodDelete, ti.URL+"/api/v1/meta", nil)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("DELETE /api/v1/meta: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("DELETE /api/v1/meta status = %d, want 405", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, httpapi.ProblemContentType) {
		t.Fatalf("405 Content-Type = %q, want %q", ct, httpapi.ProblemContentType)
	}

	// Deep link falls back to index.html.
	for _, route := range []string{"/", "/mail/inbox", "/drive/folder/itm_123"} {
		resp, err := ti.Client.Get(ti.URL + route)
		if err != nil {
			t.Fatalf("GET %s: %v", route, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", route, resp.StatusCode)
		}
		if !strings.Contains(string(body), `<div id="root">`) {
			t.Fatalf("GET %s did not return SPA index.html: %s", route, string(body))
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
			t.Fatalf("GET %s Cache-Control = %q, want no-cache", route, cc)
		}
	}

	// Hashed assets under /assets/ get immutable long-cache headers.
	assetResp, err := ti.Client.Get(ti.URL + "/assets/app-placeholder.js")
	if err != nil {
		t.Fatalf("GET /assets/app-placeholder.js: %v", err)
	}
	defer assetResp.Body.Close()
	if assetResp.StatusCode != http.StatusOK {
		t.Fatalf("GET asset status = %d, want 200", assetResp.StatusCode)
	}
	if cc := assetResp.Header.Get("Cache-Control"); cc != "public, max-age=31536000, immutable" {
		t.Fatalf("asset Cache-Control = %q, want immutable header", cc)
	}

	// Missing asset under /assets/ returns 404 (not SPA index.html).
	missingResp, err := ti.Client.Get(ti.URL + "/assets/does-not-exist.js")
	if err != nil {
		t.Fatalf("GET missing asset: %v", err)
	}
	defer missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing asset status = %d, want 404", missingResp.StatusCode)
	}
}

func TestConfigEnvAndTOMLLockingObservedThroughMeta(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	tomlPath := filepath.Join(t.TempDir(), "outpost.toml")
	if err := os.WriteFile(tomlPath, []byte("[instance]\nname = \"From TOML\"\n"), 0o600); err != nil {
		t.Fatalf("write toml: %v", err)
	}
	tiEnv := testutil.NewTestInstance(t,
		testutil.WithTOMLPath(tomlPath),
		testutil.WithEnv(map[string]string{"OUTPOST_INSTANCE_NAME": "From Env"}),
	)
	if err := tiEnv.DB.SetOperationalSetting(ctx, "instance.name", "From SQLite"); err != nil {
		t.Fatalf("set sqlite: %v", err)
	}
	if err := tiEnv.Instance.ReloadConfig(ctx); err != nil {
		t.Fatalf("ReloadConfig: %v", err)
	}
	if metaEnv := fetchMeta(t, tiEnv); metaEnv.InstanceName != "From Env" {
		t.Fatalf("meta.instance_name = %q, want From Env", metaEnv.InstanceName)
	}
	if s, _ := tiEnv.Instance.Config().Setting("instance.name"); s.Source != config.SourceEnv || !s.Locked {
		t.Fatalf("expected env source locked, got %+v", s)
	}
}

func TestOpenAPIDocsToggleInProductionVsEnabledAndDevMode(t *testing.T) {
	t.Parallel()

	// Production default (already asserted 404 above); verify opt-in api.docs_enabled=true.
	tiOptIn := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_API_DOCS_ENABLED": "true",
	}))
	assertOpenAPIEndpointsLive(t, tiOptIn)

	// Dev mode automatically enables OpenAPI JSON and docs.
	tiDev := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_DEV_MODE": "true",
	}))
	assertOpenAPIEndpointsLive(t, tiDev)
}

func assertOpenAPIEndpointsLive(t *testing.T, ti *testutil.TestInstance) {
	t.Helper()

	specResp, err := ti.Client.Get(ti.URL + "/api/v1/openapi.json")
	if err != nil {
		t.Fatalf("GET /api/v1/openapi.json: %v", err)
	}
	defer specResp.Body.Close()
	if specResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/openapi.json status = %d, want 200", specResp.StatusCode)
	}
	var doc map[string]any
	if err := json.NewDecoder(specResp.Body).Decode(&doc); err != nil {
		t.Fatalf("decode openapi.json: %v", err)
	}
	if doc["openapi"] != "3.1.0" {
		t.Fatalf("openapi version = %v, want 3.1.0", doc["openapi"])
	}
	paths, _ := doc["paths"].(map[string]any)
	if _, ok := paths["/api/v1/meta"]; !ok {
		t.Fatalf("expected /api/v1/meta in OpenAPI paths, got %v", paths)
	}

	docsResp, err := ti.Client.Get(ti.URL + "/api/v1/docs")
	if err != nil {
		t.Fatalf("GET /api/v1/docs: %v", err)
	}
	body, _ := io.ReadAll(docsResp.Body)
	_ = docsResp.Body.Close()
	if docsResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/docs status = %d, want 200", docsResp.StatusCode)
	}
	if !strings.Contains(string(body), "/api/v1/openapi.") {
		t.Fatalf("expected /api/v1/docs HTML to reference /api/v1/openapi.*, got: %s", string(body))
	}
}

func TestNonLoopbackHTTPWarningAndBannerSignal(t *testing.T) {
	t.Parallel()

	// Warn mode (default): non-loopback http:// emits startup warning about next release and guidance.
	// HTTPS and loopback false cases are covered in internal/config (TestPublicURLSchemeHelpers)
	// and TestInstanceDefaultRoutingSPAAndConfigReload.
	tiWarn := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL": "http://outpost.lan:8080",
	}))
	metaWarn := fetchMeta(t, tiWarn)
	if !metaWarn.InsecureHTTPWarning {
		t.Fatal("expected insecure_http_warning=true for http://outpost.lan:8080")
	}
	warnLogs := tiWarn.Logs.String()
	for _, want := range []string{
		`"level":"WARN"`,
		`"insecure_http_warning":true`,
		`"https_enforcement":"warn"`,
		"next release will refuse plain-HTTP sign-in",
		"OUTPOST_TRUSTED_PROXIES",
		"OUTPOST_HTTPS_ENFORCEMENT=enforce",
	} {
		if !strings.Contains(warnLogs, want) {
			t.Fatalf("warn startup log missing %q:\n%s", want, warnLogs)
		}
	}

	// Enforce mode: non-loopback http:// still boots into a limited state and logs refusal clearly.
	tiEnforce := testutil.NewTestInstance(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL":        "http://outpost.lan:8080",
		"OUTPOST_HTTPS_ENFORCEMENT": "enforce",
	}))
	enforceLogs := tiEnforce.Logs.String()
	for _, want := range []string{
		`"level":"WARN"`,
		`"https_enforcement":"enforce"`,
		`"limited_http_state":true`,
		"limited state refusing sign-in, authenticated requests, and Share Links",
		"OUTPOST_PUBLIC_URL is changed to https://",
	} {
		if !strings.Contains(enforceLogs, want) {
			t.Fatalf("enforce startup log missing %q:\n%s", want, enforceLogs)
		}
	}
}

func fetchMeta(t *testing.T, ti *testutil.TestInstance) httpapi.MetaResponseBody {
	t.Helper()
	resp, err := ti.Client.Get(ti.URL + "/api/v1/meta")
	if err != nil {
		t.Fatalf("GET /api/v1/meta: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/meta status = %d, want 200", resp.StatusCode)
	}
	var body httpapi.MetaResponseBody
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode /api/v1/meta: %v", err)
	}
	return body
}
