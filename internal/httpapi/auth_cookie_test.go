package httpapi

import (
	"context"
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

type stubClockAuthenticator struct {
	clk clock.Clock
	fn  func(ctx context.Context, r *http.Request) (*authctx.Principal, error)
}

func (s stubClockAuthenticator) Authenticate(ctx context.Context, r *http.Request) (*authctx.Principal, error) {
	return s.fn(ctx, r)
}

func (s stubClockAuthenticator) Clock() clock.Clock {
	return s.clk
}

func assertHostSessionCookieAttrs(t *testing.T, c *http.Cookie, wantValue string) {
	t.Helper()
	if c == nil {
		t.Fatalf("expected %s cookie, got nil", auth.HostSessionCookieName)
	}
	if c.Name != auth.HostSessionCookieName {
		t.Fatalf("cookie Name = %q, want %q", c.Name, auth.HostSessionCookieName)
	}
	if c.Value != wantValue {
		t.Fatalf("cookie Value = %q, want %q", c.Value, wantValue)
	}
	if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" {
		t.Fatalf("unexpected __Host- cookie attributes: %+v", c)
	}
	if strings.Contains(strings.ToLower(c.String()), "domain=") {
		t.Fatalf("__Host- Set-Cookie must not include Domain attribute: %q", c.String())
	}
}

func assertClearedCookie(t *testing.T, c *http.Cookie, wantName string, wantSecure bool) {
	t.Helper()
	if c == nil {
		t.Fatalf("expected cleared %s cookie, got nil", wantName)
	}
	if c.Name != wantName || c.Value != "" || c.MaxAge >= 0 || c.Path != "/" || c.Domain != "" ||
		!c.HttpOnly || c.Secure != wantSecure || c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("unexpected cleared cookie %s: %+v (want secure=%v)", wantName, c, wantSecure)
	}
}

func TestBuildSessionAndClearCookies(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	exp := clk.Now().Add(48 * time.Hour)

	httpsCfg, err := config.Resolve(config.Input{Env: map[string]string{"OUTPOST_PUBLIC_URL": "https://outpost.example.com"}})
	if err != nil {
		t.Fatalf("resolve https config: %v", err)
	}
	httpCfg, err := config.Resolve(config.Input{Env: map[string]string{"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080"}})
	if err != nil {
		t.Fatalf("resolve http config: %v", err)
	}

	hostCookie := buildSessionCookie(auth.UseSecureCookies(httptest.NewRequest(http.MethodGet, "https://outpost.example.com/", nil), httpsCfg), clk, "tok-https", exp)
	assertHostSessionCookieAttrs(t, hostCookie, "tok-https")
	if hostCookie.MaxAge != int((48*time.Hour).Seconds()) || !hostCookie.Expires.Equal(exp) {
		t.Fatalf("HTTPS cookie expiry = (%v, maxAge=%d), want (%v, %d)", hostCookie.Expires, hostCookie.MaxAge, exp, int((48 * time.Hour).Seconds()))
	}

	plainReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/", nil)
	plainReq.RemoteAddr = "127.0.0.1:54321"
	plainCookie := buildSessionCookie(auth.UseSecureCookies(plainReq, httpCfg), clk, "tok-http", exp)
	if plainCookie.Name != auth.SessionCookieName || plainCookie.Value != "tok-http" || plainCookie.Secure ||
		!plainCookie.HttpOnly || plainCookie.SameSite != http.SameSiteLaxMode || plainCookie.Path != "/" || plainCookie.Domain != "" {
		t.Fatalf("unexpected HTTP session cookie: %+v", plainCookie)
	}

	httpsClears := buildClearSessionCookies(true)
	if len(httpsClears) != 2 {
		t.Fatalf("HTTPS clear cookie count = %d, want 2", len(httpsClears))
	}
	assertClearedCookie(t, httpsClears[0], auth.HostSessionCookieName, true)
	assertClearedCookie(t, httpsClears[1], auth.SessionCookieName, true)

	httpClears := buildClearSessionCookies(false)
	if len(httpClears) != 1 {
		t.Fatalf("HTTP clear cookie count = %d, want 1", len(httpClears))
	}
	assertClearedCookie(t, httpClears[0], auth.SessionCookieName, false)
}

func TestLegacySessionCookieReissueMiddleware(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	remaining := 36*time.Hour + 15*time.Minute
	exp := clk.Now().Add(remaining)

	httpsCfg, err := config.Resolve(config.Input{Env: map[string]string{"OUTPOST_PUBLIC_URL": "https://outpost.example.com"}})
	if err != nil {
		t.Fatalf("resolve https config: %v", err)
	}
	httpCfg, err := config.Resolve(config.Input{Env: map[string]string{"OUTPOST_PUBLIC_URL": "http://127.0.0.1:8080"}})
	if err != nil {
		t.Fatalf("resolve http config: %v", err)
	}

	sessionAuth := stubClockAuthenticator{
		clk: clk,
		fn: func(_ context.Context, r *http.Request) (*authctx.Principal, error) {
			if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
				return &authctx.Principal{
					UserID:      "usr_1",
					WorkspaceID: "ws_1",
					AuthKind:    authctx.AuthKindOAuthBearer,
					Scopes:      []string{auth.ScopeRead, auth.ScopeWrite},
					ExpiresAt:   &exp,
				}, nil
			}
			return &authctx.Principal{
				UserID:      "usr_1",
				WorkspaceID: "ws_1",
				AuthKind:    authctx.AuthKindSession,
				TokenID:     "ses_1",
				ExpiresAt:   &exp,
			}, nil
		},
	}

	newChiHandler := func(cfg *config.Config) http.Handler {
		mw := RequireAuthMiddleware(func() authctx.Authenticator { return sessionAuth }, func() *config.Config { return cfg })
		return mw(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
	}

	newHumaHandler := func(cfg *config.Config) http.Handler {
		root := chi.NewRouter()
		api := humachi.New(root, huma.DefaultConfig("Test", "1.0.0"))
		authed := huma.NewGroup(api)
		authed.UseMiddleware(humaAuthMiddleware(api, func() authctx.Authenticator { return sessionAuth }, func() *config.Config { return cfg }))
		huma.Register(authed, huma.Operation{
			OperationID: "ping",
			Method:      http.MethodGet,
			Path:        "/api/v1/me",
		}, func(_ context.Context, _ *struct{}) (*struct{}, error) {
			return nil, nil
		})
		huma.Register(authed, huma.Operation{
			OperationID:   "mutate",
			Method:        http.MethodPost,
			Path:          "/api/v1/me",
			DefaultStatus: http.StatusNoContent,
		}, func(_ context.Context, _ *struct{}) (*struct{}, error) {
			return nil, nil
		})
		huma.Register(authed, huma.Operation{
			OperationID:   "logoutTest",
			Method:        http.MethodPost,
			Path:          "/api/v1/auth/logout",
			DefaultStatus: http.StatusNoContent,
		}, func(_ context.Context, _ *struct{}) (*struct{}, error) {
			return nil, nil
		})
		return root
	}

	for _, mode := range []struct {
		name      string
		build     func(*config.Config) http.Handler
		wantOK    int
		wantNoCtx int
	}{
		{"RequireAuthMiddleware", newChiHandler, http.StatusOK, http.StatusOK},
		{"humaAuthMiddleware", newHumaHandler, http.StatusNoContent, http.StatusNoContent},
	} {
		t.Run(mode.name, func(t *testing.T) {
			t.Parallel()
			httpsHandler := mode.build(httpsCfg)
			httpHandler := mode.build(httpCfg)

			// 1. HTTPS + legacy outpost_session -> reissues __Host-outpost_session and clears outpost_session.
			req := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/api/v1/me", nil)
			req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "legacy-token-123"})
			rec := httptest.NewRecorder()
			httpsHandler.ServeHTTP(rec, req)
			if rec.Code != mode.wantOK {
				t.Fatalf("status = %d, want %d", rec.Code, mode.wantOK)
			}
			cookies := rec.Result().Cookies()
			if len(cookies) != 2 {
				t.Fatalf("got %d Set-Cookie headers (%v), want 2", len(cookies), rec.Header().Values("Set-Cookie"))
			}
			var reissued, cleared *http.Cookie
			for _, c := range cookies {
				switch c.Name {
				case auth.HostSessionCookieName:
					reissued = c
				case auth.SessionCookieName:
					cleared = c
				}
			}
			assertHostSessionCookieAttrs(t, reissued, "legacy-token-123")
			if reissued.MaxAge != int(remaining.Seconds()) || !reissued.Expires.Equal(exp) {
				t.Fatalf("reissued expiry = (%v, maxAge=%d), want (%v, %d)", reissued.Expires, reissued.MaxAge, exp, int(remaining.Seconds()))
			}
			assertClearedCookie(t, cleared, auth.SessionCookieName, true)

			// 2. HTTPS + __Host-outpost_session already present -> no Set-Cookie.
			reqHost := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/api/v1/me", nil)
			reqHost.AddCookie(&http.Cookie{Name: auth.HostSessionCookieName, Value: "host-token"})
			reqHost.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "legacy-token"})
			recHost := httptest.NewRecorder()
			httpsHandler.ServeHTTP(recHost, reqHost)
			if recHost.Code != mode.wantOK {
				t.Fatalf("host cookie status = %d, want %d", recHost.Code, mode.wantOK)
			}
			if len(recHost.Result().Cookies()) != 0 {
				t.Fatalf("unexpected Set-Cookie when __Host- cookie already present: %v", recHost.Header().Values("Set-Cookie"))
			}

			// 3. HTTPS + OAuth Bearer (even if legacy cookie also sent) -> no Set-Cookie.
			reqBearer := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/api/v1/me", nil)
			reqBearer.Header.Set("Authorization", "Bearer oauth-tok")
			reqBearer.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "legacy-token"})
			recBearer := httptest.NewRecorder()
			httpsHandler.ServeHTTP(recBearer, reqBearer)
			if recBearer.Code != mode.wantOK {
				t.Fatalf("bearer status = %d, want %d", recBearer.Code, mode.wantOK)
			}
			if len(recBearer.Result().Cookies()) != 0 {
				t.Fatalf("unexpected Set-Cookie on OAuth Bearer request: %v", recBearer.Header().Values("Set-Cookie"))
			}

			// 4. HTTPS + POST /api/v1/auth/logout with legacy cookie -> middleware does NOT reissue.
			reqLogout := httptest.NewRequest(http.MethodPost, "https://outpost.example.com/api/v1/auth/logout", nil)
			reqLogout.Header.Set("Origin", "https://outpost.example.com")
			reqLogout.Header.Set("Sec-Fetch-Site", "same-origin")
			reqLogout.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "legacy-token"})
			recLogout := httptest.NewRecorder()
			httpsHandler.ServeHTTP(recLogout, reqLogout)
			if recLogout.Code != mode.wantNoCtx {
				t.Fatalf("logout status = %d, want %d", recLogout.Code, mode.wantNoCtx)
			}
			if len(recLogout.Result().Cookies()) != 0 {
				t.Fatalf("unexpected middleware Set-Cookie on /api/v1/auth/logout: %v", recLogout.Header().Values("Set-Cookie"))
			}

			// 5. HTTPS + CSRF failure with legacy cookie -> 403 and no Set-Cookie.
			reqBadCSRF := httptest.NewRequest(http.MethodPost, "https://outpost.example.com/api/v1/me", nil)
			reqBadCSRF.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "legacy-token"})
			recBadCSRF := httptest.NewRecorder()
			httpsHandler.ServeHTTP(recBadCSRF, reqBadCSRF)
			if recBadCSRF.Code != http.StatusForbidden {
				t.Fatalf("CSRF rejection status = %d, want %d", recBadCSRF.Code, http.StatusForbidden)
			}
			if len(recBadCSRF.Result().Cookies()) != 0 {
				t.Fatalf("unexpected Set-Cookie after CSRF rejection: %v", recBadCSRF.Header().Values("Set-Cookie"))
			}

			// 6. HTTPS + duplicate legacy outpost_session cookies -> middleware refuses to reissue.
			reqDup := httptest.NewRequest(http.MethodGet, "https://outpost.example.com/api/v1/me", nil)
			reqDup.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "planted-token"})
			reqDup.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "victim-token"})
			recDup := httptest.NewRecorder()
			httpsHandler.ServeHTTP(recDup, reqDup)
			if recDup.Code != mode.wantOK {
				t.Fatalf("duplicate legacy cookie status = %d, want %d", recDup.Code, mode.wantOK)
			}
			if len(recDup.Result().Cookies()) != 0 {
				t.Fatalf("unexpected Set-Cookie when duplicate legacy cookies present: %v", recDup.Header().Values("Set-Cookie"))
			}

			// 7. Plain HTTP + outpost_session -> no reissue.
			reqHTTP := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/api/v1/me", nil)
			reqHTTP.RemoteAddr = "127.0.0.1:54321"
			reqHTTP.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "http-token"})
			recHTTP := httptest.NewRecorder()
			httpHandler.ServeHTTP(recHTTP, reqHTTP)
			if recHTTP.Code != mode.wantOK {
				t.Fatalf("plain HTTP status = %d, want %d", recHTTP.Code, mode.wantOK)
			}
			if len(recHTTP.Result().Cookies()) != 0 {
				t.Fatalf("unexpected Set-Cookie on plain HTTP request: %v", recHTTP.Header().Values("Set-Cookie"))
			}

			// 8. Verified direct TLS with http:// public URL still reissues __Host-outpost_session.
			reqTLSWithHTTPPub := httptest.NewRequest(http.MethodGet, "https://127.0.0.1:8080/api/v1/me", nil)
			reqTLSWithHTTPPub.TLS = &tls.ConnectionState{}
			reqTLSWithHTTPPub.RemoteAddr = "127.0.0.1:54321"
			reqTLSWithHTTPPub.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "upgraded-token"})
			recTLSWithHTTPPub := httptest.NewRecorder()
			httpHandler.ServeHTTP(recTLSWithHTTPPub, reqTLSWithHTTPPub)
			if recTLSWithHTTPPub.Code != mode.wantOK {
				t.Fatalf("TLS with http public URL status = %d, want %d", recTLSWithHTTPPub.Code, mode.wantOK)
			}
			if got := recTLSWithHTTPPub.Result().Cookies(); len(got) != 2 {
				t.Fatalf("expected __Host- reissue + legacy clear over verified TLS, got %v", recTLSWithHTTPPub.Header().Values("Set-Cookie"))
			}
		})
	}
}
