package httpapi_test

import (
	"context"
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
)

const testSPAIndexHTML = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>Outpost</title></head><body><div id="root"></div></body></html>`

var smartAppBannerMetaRe = regexp.MustCompile(`<meta name="apple-itunes-app" content="([^"]*)">`)

func testSessionAuth(workspaceID string) func() authctx.Authenticator {
	return func() authctx.Authenticator {
		return authctx.AuthenticatorFunc(func(_ context.Context, r *http.Request) (*authctx.Principal, error) {
			if r.Header.Get("Cookie") == "outpost_session=valid" {
				return &authctx.Principal{
					UserID:      "usr_01965f00-0000-7000-8000-000000000001",
					WorkspaceID: workspaceID,
					AuthKind:    authctx.AuthKindSession,
				}, nil
			}
			return nil, authctx.ErrUnauthenticated
		})
	}
}

func TestSPAHandlerSmartAppBannerInjectionAndCaching(t *testing.T) {
	t.Parallel()

	modTime := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	dist := fstest.MapFS{
		"index.html": {Data: []byte(testSPAIndexHTML), ModTime: modTime},
	}
	handler := httpapi.SPAHandler(dist, testSessionAuth("ws_01965f00-0000-7000-8000-000000000001"))

	t.Run("authenticated Workspace route injects Smart App Banner with private no-store and Vary Cookie", func(t *testing.T) {
		t.Parallel()

		req := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/notes/not_123?tab=edit&q=hello%20world", nil)
		req.Header.Set("Cookie", "outpost_session=valid")
		// Verify conditional & range headers are ignored on personalized HTML.
		req.Header.Set("If-Modified-Since", modTime.Format(http.TimeFormat))
		req.Header.Set("Range", "bytes=0-15")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 (must skip 304/206 on personalized HTML)", rec.Code)
		}
		assertHTMLShellSecurityHeaders(t, rec.Header(), "same-origin")
		assertSingleHeader(t, rec.Header(), "Cache-Control", "private, no-store")
		if !headerHasToken(rec.Header(), "Vary", "Cookie") {
			t.Fatalf("Vary = %q, want Cookie", rec.Header().Values("Vary"))
		}

		body := rec.Body.String()
		if cl := rec.Header().Get("Content-Length"); cl != strconv.Itoa(len(body)) {
			t.Fatalf("Content-Length = %q, want %d", cl, len(body))
		}
		headEnd := strings.Index(body, "</head>")
		metaIdx := strings.Index(body, `<meta name="apple-itunes-app"`)
		if metaIdx < 0 || headEnd < 0 || metaIdx > headEnd {
			t.Fatalf("Smart App Banner meta not injected inside <head>: %s", body)
		}

		match := smartAppBannerMetaRe.FindStringSubmatch(body)
		if len(match) != 2 {
			t.Fatalf("could not parse smart app banner meta tag in %s", body)
		}
		decodedContent := strings.ReplaceAll(match[1], "&amp;", "&")
		wantPrefix := "app-id=6850414235, app-argument="
		if !strings.HasPrefix(decodedContent, wantPrefix) {
			t.Fatalf("meta content = %q, want prefix %q", decodedContent, wantPrefix)
		}
		argURL, err := url.Parse(strings.TrimPrefix(decodedContent, wantPrefix))
		if err != nil {
			t.Fatalf("parse app-argument: %v", err)
		}
		if argURL.Scheme != "com.tumbleweedlabs.outpost" || argURL.Host != "open" {
			t.Fatalf("app-argument = %q, want com.tumbleweedlabs.outpost://open", argURL.String())
		}
		if got := argURL.Query().Get("instance"); got != "https://outpost.example.com" {
			t.Fatalf("instance = %q, want https://outpost.example.com", got)
		}
		if got := argURL.Query().Get("path"); got != "/notes/not_123?tab=edit&q=hello%20world" {
			t.Fatalf("path = %q, want /notes/not_123?tab=edit&q=hello%%20world", got)
		}
	})

	t.Run("HEAD on authenticated Workspace route returns 200 with headers and empty body", func(t *testing.T) {
		t.Parallel()

		req := httptest.NewRequest(http.MethodHead, "https://outpost.example.com/mail", nil)
		req.Header.Set("Cookie", "outpost_session=valid")
		req.Header.Set("If-Modified-Since", modTime.Format(http.TimeFormat))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		assertHTMLShellSecurityHeaders(t, rec.Header(), "same-origin")
		assertSingleHeader(t, rec.Header(), "Cache-Control", "private, no-store")
		if !headerHasToken(rec.Header(), "Vary", "Cookie") {
			t.Fatalf("Vary = %q, want Cookie", rec.Header().Values("Vary"))
		}
		if rec.Body.Len() != 0 {
			t.Fatalf("HEAD response body len = %d, want 0", rec.Body.Len())
		}
		cl, err := strconv.Atoi(rec.Header().Get("Content-Length"))
		if err != nil || cl <= len(testSPAIndexHTML) {
			t.Fatalf("Content-Length = %q, want > %d", rec.Header().Get("Content-Length"), len(testSPAIndexHTML))
		}
	})

	t.Run("unauthenticated request omits Smart App Banner and still supports 304", func(t *testing.T) {
		t.Parallel()

		req := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/mail", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if strings.Contains(rec.Body.String(), "apple-itunes-app") {
			t.Fatalf("unauthenticated response unexpectedly injected Smart App Banner: %s", rec.Body.String())
		}
		assertSingleHeader(t, rec.Header(), "Cache-Control", "no-cache")

		req304 := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/mail", nil)
		req304.Header.Set("If-Modified-Since", modTime.Format(http.TimeFormat))
		rec304 := httptest.NewRecorder()
		handler.ServeHTTP(rec304, req304)
		if rec304.Code != http.StatusNotModified {
			t.Fatalf("unauthenticated If-Modified-Since status = %d, want 304", rec304.Code)
		}
	})

	t.Run("excluded paths omit Smart App Banner even when authenticated", func(t *testing.T) {
		t.Parallel()

		excluded := []string{
			"/s",
			"/s/",
			"/s/public-token-123",
			"/s/public-token-123/nested",
			"/setup",
			"/setup/",
			"/setup/account",
			"/login",
			"/login?next=%2Fmail",
			"/login/mfa",
			"/oauth",
			"/oauth/consent?approval=tok123",
			"/forgot-password",
			"/register",
			"/invite",
			"/reset/password",
		}

		for _, target := range excluded {
			req := httptest.NewRequest(http.MethodGet, "https://outpost.example.com"+target, nil)
			req.Header.Set("Cookie", "outpost_session=valid")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s status = %d, want 200", target, rec.Code)
			}
			if strings.Contains(rec.Body.String(), "apple-itunes-app") {
				t.Fatalf("GET %s unexpectedly injected Smart App Banner: %s", target, rec.Body.String())
			}
		}
	})

	t.Run("special characters in query cannot break out of meta attribute", func(t *testing.T) {
		t.Parallel()

		req := httptest.NewRequest(http.MethodGet, `https://outpost.example.com/mail?q=%22%3E%3Cscript%3Ealert(1)%3C/script%3E`, nil)
		req.Header.Set("Cookie", "outpost_session=valid")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		body := rec.Body.String()
		if strings.Contains(body, "<script>") {
			t.Fatalf("unescaped script tag in body: %s", body)
		}
		if len(smartAppBannerMetaRe.FindAllString(body, -1)) != 1 {
			t.Fatalf("expected exactly one valid smart app banner meta tag in %s", body)
		}
	})

	t.Run("MCP principals do not trigger Smart App Banner", func(t *testing.T) {
		t.Parallel()

		mcpHandler := httpapi.SPAHandler(dist, func() authctx.Authenticator {
			return authctx.AuthenticatorFunc(func(_ context.Context, _ *http.Request) (*authctx.Principal, error) {
				return &authctx.Principal{
					UserID:      "usr_1",
					WorkspaceID: "ws_1",
					AuthKind:    authctx.AuthKindMCP,
				}, nil
			})
		})
		req := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/mail", nil)
		rec := httptest.NewRecorder()
		mcpHandler.ServeHTTP(rec, req)
		if strings.Contains(rec.Body.String(), "apple-itunes-app") {
			t.Fatalf("MCP principal unexpectedly received Smart App Banner: %s", rec.Body.String())
		}
	})
}

func TestSPAHandlerSmartAppBannerRouterTrustedProxyOrigin(t *testing.T) {
	t.Parallel()

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.com",
			"OUTPOST_TRUSTED_PROXIES": "10.0.0.0/8",
		},
	})
	if err != nil {
		t.Fatalf("resolve config: %v", err)
	}

	router, err := httpapi.NewRouter(httpapi.Dependencies{
		Config:        func() *config.Config { return cfg },
		StaticFS:      fstest.MapFS{"index.html": {Data: []byte(testSPAIndexHTML)}},
		Authenticator: testSessionAuth("ws_01965f00-0000-7000-8000-000000000001"),
	})
	if err != nil {
		t.Fatalf("NewRouter: %v", err)
	}

	// Trusted proxy forwards https + public host.
	trustedReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/tasks/tsk_1", nil)
	trustedReq.RemoteAddr = "10.0.0.5:43210"
	trustedReq.Header.Set("X-Forwarded-Proto", "https")
	trustedReq.Header.Set("X-Forwarded-Host", "outpost.example.com")
	trustedReq.Header.Set("Cookie", "outpost_session=valid")
	trustedRec := httptest.NewRecorder()
	router.Handler.ServeHTTP(trustedRec, trustedReq)

	if trustedRec.Code != http.StatusOK {
		t.Fatalf("trusted proxy status = %d, want 200", trustedRec.Code)
	}
	trustedMatch := smartAppBannerMetaRe.FindStringSubmatch(trustedRec.Body.String())
	if len(trustedMatch) != 2 {
		t.Fatalf("expected Smart App Banner in trusted proxy response: %s", trustedRec.Body.String())
	}
	trustedArg := strings.TrimPrefix(strings.ReplaceAll(trustedMatch[1], "&amp;", "&"), "app-id=6850414235, app-argument=")
	parsedTrusted, err := url.Parse(trustedArg)
	if err != nil {
		t.Fatalf("parse trusted app-argument: %v", err)
	}
	if got := parsedTrusted.Query().Get("instance"); got != "https://outpost.example.com" {
		t.Fatalf("trusted instance = %q, want https://outpost.example.com", got)
	}
	if got := parsedTrusted.Query().Get("path"); got != "/tasks/tsk_1" {
		t.Fatalf("trusted path = %q, want /tasks/tsk_1", got)
	}

	// Untrusted proxy spoofing X-Forwarded-Host is ignored.
	untrustedReq := httptest.NewRequest(http.MethodGet, "https://real.example.com/drive", nil)
	untrustedReq.TLS = &tls.ConnectionState{}
	untrustedReq.RemoteAddr = "198.51.100.9:55555"
	untrustedReq.Header.Set("X-Forwarded-Host", "evil.example.com")
	untrustedReq.Header.Set("Cookie", "outpost_session=valid")
	untrustedRec := httptest.NewRecorder()
	router.Handler.ServeHTTP(untrustedRec, untrustedReq)

	untrustedMatch := smartAppBannerMetaRe.FindStringSubmatch(untrustedRec.Body.String())
	if len(untrustedMatch) != 2 {
		t.Fatalf("expected Smart App Banner in direct TLS response: %s", untrustedRec.Body.String())
	}
	untrustedArg := strings.TrimPrefix(strings.ReplaceAll(untrustedMatch[1], "&amp;", "&"), "app-id=6850414235, app-argument=")
	parsedUntrusted, err := url.Parse(untrustedArg)
	if err != nil {
		t.Fatalf("parse untrusted app-argument: %v", err)
	}
	if got := parsedUntrusted.Query().Get("instance"); got != "https://real.example.com" {
		t.Fatalf("untrusted instance = %q, want https://real.example.com (spoofed header must be ignored)", got)
	}
}

func headerHasToken(h http.Header, name, token string) bool {
	for _, val := range h.Values(name) {
		for _, part := range strings.Split(val, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}
