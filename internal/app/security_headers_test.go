package app_test

import (
	"net/http"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func assertSingleHeaderValue(t *testing.T, h http.Header, name, want string) {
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

func assertAppHTMLSecurityHeaders(t *testing.T, h http.Header, wantReferrer string) {
	t.Helper()
	assertSingleHeaderValue(t, h, "Content-Security-Policy", httpapi.HTMLEnforcedCSP)
	assertSingleHeaderValue(t, h, "Content-Security-Policy-Report-Only", httpapi.HTMLReportOnlyCSP)
	assertSingleHeaderValue(t, h, "X-Frame-Options", "DENY")
	assertSingleHeaderValue(t, h, "Referrer-Policy", wantReferrer)
}

func TestHTMLSecurityHeadersAcrossSPAAndShareLinksAndUntouchedRoutes(t *testing.T) {
	t.Parallel()

	spaFS := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><html><body><div id=\"root\"></div></body></html>")},
	}
	f := newSingleUserFixture(t, testutil.WithStaticFS(spaFS))
	createOrdinaryDriveFolders(t, f)
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")

	openFile, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, filesFolder.ID, "open.txt", strings.NewReader("public share body"))
	if err != nil {
		t.Fatalf("create open file: %v", err)
	}
	lockedFile, err := f.ti.Instance.Drive().CreateFile(t.Context(), f.alice.WorkspaceID, filesFolder.ID, "locked.txt", strings.NewReader("protected share body"))
	if err != nil {
		t.Fatalf("create locked file: %v", err)
	}

	openShare := createShareLinkForTest(t, f, openFile.ID, "Open file")
	openToken := extractShareToken(t, openShare.URL)

	res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]any{
		"item_id":  lockedFile.ID,
		"label":    "Locked file",
		"password": "correct share passphrase",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, res, raw, http.StatusCreated, "")
	lockedShare := decodeIsolation[shares.ShareLink](t, raw)
	lockedToken := extractShareToken(t, lockedShare.URL)

	// 1. Public Share Link HTML routes backed by real shares.Service:
	// valid open share, password-protected share, and missing token 404.
	shareCases := []struct {
		path       string
		wantStatus int
	}{
		{path: "/s/" + openToken, wantStatus: http.StatusOK},
		{path: "/s/" + lockedToken, wantStatus: http.StatusOK},
		{path: "/s/nonexistenttoken123456", wantStatus: http.StatusNotFound},
	}
	for _, tc := range shareCases {
		resp, _ := doJSONReq(t, f.ti, http.MethodGet, tc.path, nil, nil, nil)
		if resp.StatusCode != tc.wantStatus {
			t.Fatalf("GET %s status = %d, want %d", tc.path, resp.StatusCode, tc.wantStatus)
		}
		assertPublicSharePrivacyHeaders(t, resp)
		assertAppHTMLSecurityHeaders(t, resp.Header, "no-referrer")
	}

	// 2. GET /api/v1/oauth/authorize redirects to React /oauth/consent?approval=... with no-store,
	// and /oauth/consent preserves clickjacking and no-store cache headers.
	authzResp, _ := oauthNavigate(t, f.ti, "/api/v1/oauth/authorize?"+oauthAuthorization("workspace:read").Encode(), f.aliceCookie)
	if authzResp.StatusCode != http.StatusFound {
		t.Fatalf("GET /api/v1/oauth/authorize status = %d, want 302", authzResp.StatusCode)
	}
	consentLoc, err := authzResp.Location()
	if err != nil || consentLoc.Path != "/oauth/consent" || consentLoc.Query().Get("approval") == "" {
		t.Fatalf("GET /api/v1/oauth/authorize Location = %q (err=%v), want /oauth/consent?approval=...", authzResp.Header.Get("Location"), err)
	}
	assertSingleHeaderValue(t, authzResp.Header, "Cache-Control", "no-store")
	assertSingleHeaderValue(t, authzResp.Header, "Pragma", "no-cache")
	assertSingleHeaderValue(t, authzResp.Header, "Referrer-Policy", "no-referrer")

	consentResp, _ := oauthNavigate(t, f.ti, consentLoc.RequestURI(), f.aliceCookie)
	if consentResp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s status = %d, want 200", consentLoc.RequestURI(), consentResp.StatusCode)
	}
	assertAppHTMLSecurityHeaders(t, consentResp.Header, "same-origin")
	assertSingleHeaderValue(t, consentResp.Header, "Cache-Control", "no-store")
	assertSingleHeaderValue(t, consentResp.Header, "Pragma", "no-cache")

	// 3. Public Share Link JSON API remains untouched by HTML security headers middleware.
	pubAPIResp, _ := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/public/shares/"+openToken, nil, nil, nil)
	if pubAPIResp.StatusCode != http.StatusOK {
		t.Fatalf("GET public share JSON status = %d, want 200", pubAPIResp.StatusCode)
	}
	assertPublicSharePrivacyHeaders(t, pubAPIResp)
	assertSingleHeaderValue(t, pubAPIResp.Header, "Content-Security-Policy", "")
	assertSingleHeaderValue(t, pubAPIResp.Header, "Content-Security-Policy-Report-Only", "")
	assertSingleHeaderValue(t, pubAPIResp.Header, "X-Frame-Options", "")

	// 4. Live DAV handler responses remain untouched by HTML security headers middleware.
	davReq, err := http.NewRequestWithContext(t.Context(), http.MethodOptions, f.ti.URL+"/dav/", nil)
	if err != nil {
		t.Fatalf("new DAV request: %v", err)
	}
	davResp, err := f.ti.Client.Do(davReq)
	if err != nil {
		t.Fatalf("OPTIONS /dav/: %v", err)
	}
	_ = davResp.Body.Close()
	assertSingleHeaderValue(t, davResp.Header, "Content-Security-Policy", "")
	assertSingleHeaderValue(t, davResp.Header, "Content-Security-Policy-Report-Only", "")
	assertSingleHeaderValue(t, davResp.Header, "X-Frame-Options", "")
	assertSingleHeaderValue(t, davResp.Header, "Referrer-Policy", "")
}
