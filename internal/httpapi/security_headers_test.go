package httpapi_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

const wantReportOnlyCSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

func assertSingleHeader(t *testing.T, h http.Header, name, want string) {
	t.Helper()
	vals := h.Values(name)
	if want == "" {
		if len(vals) != 0 {
			t.Fatalf("%s = %q, want absent", name, vals)
		}
		return
	}
	if len(vals) != 1 || vals[0] != want {
		t.Fatalf("%s = %q, want single value %q", name, vals, want)
	}
}

func assertHTMLShellSecurityHeaders(t *testing.T, h http.Header, wantReferrer string) {
	t.Helper()
	assertSingleHeader(t, h, "Content-Security-Policy", "frame-ancestors 'none'")
	assertSingleHeader(t, h, "Content-Security-Policy-Report-Only", wantReportOnlyCSP)
	assertSingleHeader(t, h, "X-Frame-Options", "DENY")
	assertSingleHeader(t, h, "Referrer-Policy", wantReferrer)
}

func TestHTMLSecurityHeadersRouterCoverage(t *testing.T) {
	t.Parallel()

	modTime := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	spaFS := fstest.MapFS{
		"index.html": {
			Data:    []byte(`<!doctype html><html><head><title>Outpost</title><script src="/assets/appearance-bootstrap-12345678.js"></script></head><body><div id="root"></div></body></html>`),
			ModTime: modTime,
		},
		"assets/appearance-bootstrap-12345678.js": {
			Data:    []byte(`document.documentElement.dataset.theme="graphite";`),
			ModTime: modTime,
		},
		"sw.js": {
			Data:    []byte(`self.addEventListener("install", () => {});`),
			ModTime: modTime,
		},
		"favicon.svg": {
			Data:    []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`),
			ModTime: modTime,
		},
	}

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_API_DOCS_ENABLED": "true",
		},
	})
	if err != nil {
		t.Fatalf("resolve config: %v", err)
	}

	router, err := httpapi.NewRouter(httpapi.Dependencies{
		Config:   func() *config.Config { return cfg },
		StaticFS: spaFS,
	})
	if err != nil {
		t.Fatalf("NewRouter: %v", err)
	}

	htmlCases := []struct {
		name         string
		method       string
		path         string
		wantStatus   int
		wantReferrer string
	}{
		{name: "GET root SPA", method: http.MethodGet, path: "/", wantStatus: http.StatusOK, wantReferrer: "same-origin"},
		{name: "HEAD root SPA", method: http.MethodHead, path: "/", wantStatus: http.StatusOK, wantReferrer: "same-origin"},
		{name: "GET deep app route", method: http.MethodGet, path: "/mail/inbox", wantStatus: http.StatusOK, wantReferrer: "same-origin"},
		{name: "HEAD deep app route", method: http.MethodHead, path: "/settings/security", wantStatus: http.StatusOK, wantReferrer: "same-origin"},
		{name: "GET /oauth/consent", method: http.MethodGet, path: "/oauth/consent?approval=tok123", wantStatus: http.StatusOK, wantReferrer: "same-origin"},
		{name: "HEAD /oauth/consent", method: http.MethodHead, path: "/oauth/consent", wantStatus: http.StatusOK, wantReferrer: "same-origin"},
		{name: "GET /s", method: http.MethodGet, path: "/s", wantStatus: http.StatusNotFound, wantReferrer: "no-referrer"},
		{name: "HEAD /s", method: http.MethodHead, path: "/s", wantStatus: http.StatusNotFound, wantReferrer: "no-referrer"},
		{name: "GET /s/", method: http.MethodGet, path: "/s/", wantStatus: http.StatusNotFound, wantReferrer: "no-referrer"},
		{name: "HEAD /s/", method: http.MethodHead, path: "/s/", wantStatus: http.StatusNotFound, wantReferrer: "no-referrer"},
		{name: "GET /s/{token} missing", method: http.MethodGet, path: "/s/missingtoken1234567890", wantStatus: http.StatusNotFound, wantReferrer: "no-referrer"},
		{name: "HEAD /s/{token} missing", method: http.MethodHead, path: "/s/missingtoken1234567890", wantStatus: http.StatusNotFound, wantReferrer: "no-referrer"},
		{name: "GET /s/* nested", method: http.MethodGet, path: "/s/some-token/extra/path", wantStatus: http.StatusNotFound, wantReferrer: "no-referrer"},
		{name: "HEAD /s/* nested", method: http.MethodHead, path: "/s/some-token/extra/path", wantStatus: http.StatusNotFound, wantReferrer: "no-referrer"},
	}

	for _, tc := range htmlCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(tc.method, "http://example.test"+tc.path, nil)
			rec := httptest.NewRecorder()
			router.Handler.ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantStatus)
			}
			assertHTMLShellSecurityHeaders(t, rec.Header(), tc.wantReferrer)
			if strings.HasPrefix(tc.path, "/oauth/consent") {
				assertSingleHeader(t, rec.Header(), "Cache-Control", "no-store")
				assertSingleHeader(t, rec.Header(), "Pragma", "no-cache")
			} else if !strings.HasPrefix(tc.path, "/s") {
				assertSingleHeader(t, rec.Header(), "Cache-Control", "no-cache")
			}
		})
	}

	t.Run("GET /oauth/consent 304 Not Modified preserves security and no-store headers", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "http://example.test/oauth/consent?approval=tok123", nil)
		req.Header.Set("If-Modified-Since", modTime.Format(http.TimeFormat))
		rec := httptest.NewRecorder()
		router.Handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusNotModified {
			t.Fatalf("status = %d, want 304", rec.Code)
		}
		assertHTMLShellSecurityHeaders(t, rec.Header(), "same-origin")
		assertSingleHeader(t, rec.Header(), "Cache-Control", "no-store")
		assertSingleHeader(t, rec.Header(), "Pragma", "no-cache")
	})

	t.Run("GET root SPA 304 Not Modified preserves security headers", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "http://example.test/", nil)
		req.Header.Set("If-Modified-Since", modTime.Format(http.TimeFormat))
		rec := httptest.NewRecorder()
		router.Handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusNotModified {
			t.Fatalf("status = %d, want 304", rec.Code)
		}
		assertHTMLShellSecurityHeaders(t, rec.Header(), "same-origin")
	})

	t.Run("API docs route preserves Huma CSP untouched", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "http://example.test/api/v1/docs", nil)
		rec := httptest.NewRecorder()
		router.Handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		cspVals := rec.Header().Values("Content-Security-Policy")
		if len(cspVals) != 1 || cspVals[0] == httpapi.HTMLEnforcedCSP || !strings.Contains(cspVals[0], "default-src 'none'") {
			t.Fatalf("Content-Security-Policy = %q, want Huma's own CSP preserved", cspVals)
		}
		assertSingleHeader(t, rec.Header(), "Content-Security-Policy-Report-Only", "")
		assertSingleHeader(t, rec.Header(), "X-Frame-Options", "")
		assertSingleHeader(t, rec.Header(), "Referrer-Policy", "")
	})

	untouchedCases := []struct {
		name       string
		path       string
		wantStatus int
	}{
		{name: "API meta route", path: "/api/v1/meta", wantStatus: http.StatusOK},
		{name: "unmatched API route", path: "/api/v1/does-not-exist", wantStatus: http.StatusNotFound},
		{name: "DAV route", path: "/dav/does-not-exist", wantStatus: http.StatusServiceUnavailable},
		{name: "healthz", path: "/healthz", wantStatus: http.StatusOK},
		{name: "static JS asset", path: "/assets/appearance-bootstrap-12345678.js", wantStatus: http.StatusOK},
		{name: "service worker script", path: "/sw.js", wantStatus: http.StatusOK},
		{name: "favicon svg", path: "/favicon.svg", wantStatus: http.StatusOK},
	}

	for _, tc := range untouchedCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(http.MethodGet, "http://example.test"+tc.path, nil)
			rec := httptest.NewRecorder()
			router.Handler.ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantStatus)
			}
			assertSingleHeader(t, rec.Header(), "Content-Security-Policy", "")
			assertSingleHeader(t, rec.Header(), "Content-Security-Policy-Report-Only", "")
			assertSingleHeader(t, rec.Header(), "X-Frame-Options", "")
			assertSingleHeader(t, rec.Header(), "Referrer-Policy", "")
		})
	}
}

func TestHTMLSecurityHeadersMiddlewarePreservesExistingStricterHeaders(t *testing.T) {
	t.Parallel()

	const strictCSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"

	handler := httpapi.HTMLSecurityHeadersMiddleware()(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", strictCSP)
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<!doctype html><html><body>Consent</body></html>"))
	}))

	req := httptest.NewRequest(http.MethodGet, "http://example.test/custom", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	assertSingleHeader(t, rec.Header(), "Content-Security-Policy", strictCSP)
	assertSingleHeader(t, rec.Header(), "Content-Security-Policy-Report-Only", wantReportOnlyCSP)
	assertSingleHeader(t, rec.Header(), "X-Frame-Options", "DENY")
	assertSingleHeader(t, rec.Header(), "Referrer-Policy", "no-referrer")
}

func TestSPAHandlerDirectWrapsSecurityHeaders(t *testing.T) {
	t.Parallel()

	spa := httpapi.SPAHandler(fstest.MapFS{
		"index.html":  {Data: []byte("<!doctype html><html><body>App</body></html>")},
		"assets/a.js": {Data: []byte("console.log(1);")},
	}, nil)

	req := httptest.NewRequest(http.MethodGet, "http://example.test/drive", nil)
	rec := httptest.NewRecorder()
	spa.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	assertHTMLShellSecurityHeaders(t, rec.Header(), "same-origin")

	assetReq := httptest.NewRequest(http.MethodGet, "http://example.test/assets/a.js", nil)
	assetRec := httptest.NewRecorder()
	spa.ServeHTTP(assetRec, assetReq)
	if assetRec.Code != http.StatusOK {
		t.Fatalf("asset status = %d, want 200", assetRec.Code)
	}
	assertSingleHeader(t, assetRec.Header(), "Content-Security-Policy", "")
	assertSingleHeader(t, assetRec.Header(), "Content-Security-Policy-Report-Only", "")
	assertSingleHeader(t, assetRec.Header(), "X-Frame-Options", "")
	assertSingleHeader(t, assetRec.Header(), "Referrer-Policy", "")

	davReq := httptest.NewRequest(http.MethodGet, "http://example.test/dav/missing", nil)
	davRec := httptest.NewRecorder()
	spa.ServeHTTP(davRec, davReq)
	if davRec.Code != http.StatusNotFound {
		t.Fatalf("dav status = %d, want 404", davRec.Code)
	}
	assertSingleHeader(t, davRec.Header(), "Content-Security-Policy", "")
	assertSingleHeader(t, davRec.Header(), "Content-Security-Policy-Report-Only", "")
	assertSingleHeader(t, davRec.Header(), "X-Frame-Options", "")
	assertSingleHeader(t, davRec.Header(), "Referrer-Policy", "")
}
