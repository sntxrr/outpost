package app_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func seedRegisteredMCPOAuthClient(t *testing.T, ti *testutil.TestInstance, clientID, clientName string, redirectURIs, grantTypes []string) {
	t.Helper()
	if len(redirectURIs) == 0 {
		t.Fatal("seedRegisteredMCPOAuthClient requires at least one redirect URI")
	}
	urisJSON, err := json.Marshal(redirectURIs)
	if err != nil {
		t.Fatal(err)
	}
	grantsJSON := ""
	if grantTypes != nil {
		b, err := json.Marshal(grantTypes)
		if err != nil {
			t.Fatal(err)
		}
		grantsJSON = string(b)
	}
	loopback := int64(0)
	if strings.HasPrefix(redirectURIs[0], "http://127.0.0.1") ||
		strings.HasPrefix(redirectURIs[0], "http://[::1]") ||
		strings.HasPrefix(redirectURIs[0], "http://localhost") {
		loopback = 1
	}
	nowStr := db.FormatTime(ti.Clock.Now().UTC())
	err = ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.UpsertMCPOAuthClient(ctx, sqlcgen.UpsertMCPOAuthClientParams{
			ID:               clientID,
			RedirectUri:      redirectURIs[0],
			Loopback:         loopback,
			RedirectUrisJson: string(urisJSON),
			RegistrationType: "builtin",
			ClientName:       clientName,
			MetadataOrigin:   "https://assistant.example.test",
			GrantTypesJson:   grantsJSON,
			CreatedAt:        nowStr,
		})
		return err
	})
	if err != nil {
		t.Fatalf("seedRegisteredMCPOAuthClient(%s): %v", clientID, err)
	}
}

func mcpOAuthAuthorizeQuery(clientID, redirectURI, scope, resource, state string) url.Values {
	digest := sha256.Sum256([]byte(oauthVerifier))
	q := url.Values{
		"client_id":             {clientID},
		"response_type":         {"code"},
		"redirect_uri":          {redirectURI},
		"state":                 {state},
		"code_challenge_method": {"S256"},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(digest[:])},
	}
	if scope != "" {
		q.Set("scope", scope)
	}
	if resource != "" {
		q.Set("resource", resource)
	}
	return q
}

func authorizeMCPOAuthCode(t *testing.T, ti *testutil.TestInstance, session *http.Cookie, origin, clientID, redirectURI, scope, resource, state string) (string, *url.URL) {
	t.Helper()
	q := mcpOAuthAuthorizeQuery(clientID, redirectURI, scope, resource, state)
	form := oauthApproval(t, ti, session, auth.OAuthAuthorizePath+"?"+q.Encode())
	resp, body := doJSONReq(t, ti, http.MethodPost, auth.OAuthConsentPath+"/"+form.Get("approval"), map[string]any{
		"decision":    "allow",
		"permissions": settings.ReadOnlyMCPPermissions(),
	}, session, map[string]string{"Origin": origin})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("MCP OAuth approve status %d: %s", resp.StatusCode, body)
	}
	var decision auth.OAuthConsentDecisionResult
	if err := json.Unmarshal(body, &decision); err != nil {
		t.Fatalf("MCP OAuth approve decode: %v (%s)", err, body)
	}
	dest, err := url.Parse(decision.RedirectTo)
	if err != nil {
		t.Fatalf("MCP OAuth approve RedirectTo: %v", err)
	}
	code := dest.Query().Get("code")
	if code == "" {
		t.Fatalf("MCP OAuth approve missing code, redirect=%q", dest.String())
	}
	return code, dest
}

func enableInstanceAndUserMCP(t *testing.T, f isolationFixture, headers map[string]string) {
	t.Helper()
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"enabled": true,
		"ceiling": settings.ReadOnlyMCPPermissions(),
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, userMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

func TestMCPOAuthDiscoveryMetadataAndSPABypass(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t, testutil.WithEnv(map[string]string{
		"OUTPOST_PUBLIC_URL": "https://outpost.example.com/",
	}))
	const canonicalIssuer = "https://outpost.example.com"
	const canonicalResource = "https://outpost.example.com/mcp"
	headers := map[string]string{"Origin": canonicalIssuer}

	getNoRedirect := func(method, path string, extraHeaders map[string]string) (*http.Response, []byte) {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), method, f.ti.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		for k, v := range extraHeaders {
			req.Header.Set(k, v)
		}
		return oauthBrowserRequest(t, f.ti, req)
	}

	// 1. While Instance MCP is OFF:
	// - /mcp, /mcp/, /mcp/*, and /.well-known/oauth-protected-resource* return true 404 (no SPA HTML, no redirects).
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/mcp"},
		{http.MethodPost, "/mcp"},
		{http.MethodGet, "/mcp/"},
		{http.MethodGet, "/mcp/subpath"},
		{http.MethodGet, auth.OAuthProtectedResourcePath},
		{http.MethodGet, auth.OAuthProtectedResourcePath + "/"},
		{http.MethodGet, auth.OAuthProtectedResourceMCPPath},
		{http.MethodGet, auth.OAuthProtectedResourcePath + "/other"},
	} {
		resp, body := getNoRedirect(tc.method, tc.path, nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("while MCP off: %s %s status = %d, want 404 (body=%q)", tc.method, tc.path, resp.StatusCode, body)
		}
		if resp.Header.Get("Location") != "" {
			t.Fatalf("while MCP off: %s %s unexpectedly redirected to %q", tc.method, tc.path, resp.Header.Get("Location"))
		}
		if strings.Contains(strings.ToLower(string(body)), "<html") {
			t.Fatalf("while MCP off: %s %s returned SPA HTML: %q", tc.method, tc.path, body)
		}
	}

	// Existing CalDAV/CardDAV discovery routes remain untouched.
	for _, davPath := range []string{"/.well-known/caldav", "/.well-known/carddav"} {
		resp, _ := getNoRedirect(http.MethodGet, davPath, nil)
		if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") != "/dav/" {
			t.Fatalf("GET %s = (%d, Location=%q), want (307, /dav/)", davPath, resp.StatusCode, resp.Header.Get("Location"))
		}
	}

	// RFC 8414 Authorization Server Metadata strips trailing / and omits MCP fields while Instance MCP is off.
	resp, body := getNoRedirect(http.MethodGet, auth.OAuthAuthorizationServerPath, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s status = %d: %s", auth.OAuthAuthorizationServerPath, resp.StatusCode, body)
	}
	if resp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("unexpected CORS header on AS metadata: %q", resp.Header.Get("Access-Control-Allow-Origin"))
	}
	var rawAS map[string]any
	if err := json.Unmarshal(body, &rawAS); err != nil {
		t.Fatalf("unmarshal AS metadata: %v", err)
	}
	if rawAS["issuer"] != canonicalIssuer {
		t.Fatalf("issuer = %v, want %q", rawAS["issuer"], canonicalIssuer)
	}
	if rawAS["authorization_endpoint"] != canonicalIssuer+auth.OAuthAuthorizePath {
		t.Fatalf("authorization_endpoint = %v", rawAS["authorization_endpoint"])
	}
	if rawAS["token_endpoint"] != canonicalIssuer+auth.OAuthTokenPath {
		t.Fatalf("token_endpoint = %v", rawAS["token_endpoint"])
	}
	if rawAS["revocation_endpoint"] != canonicalIssuer+auth.OAuthRevokePath {
		t.Fatalf("revocation_endpoint = %v", rawAS["revocation_endpoint"])
	}
	if _, exists := rawAS["registration_endpoint"]; exists {
		t.Fatalf("registration_endpoint must be omitted while MCP is off, got %v", rawAS["registration_endpoint"])
	}
	if _, exists := rawAS["client_id_metadata_document_supported"]; exists {
		t.Fatalf("client_id_metadata_document_supported must be omitted while MCP is off, got %v", rawAS["client_id_metadata_document_supported"])
	}
	if rawAS["authorization_response_iss_parameter_supported"] != true {
		t.Fatalf("authorization_response_iss_parameter_supported = %v, want true", rawAS["authorization_response_iss_parameter_supported"])
	}
	var asMeta struct {
		TokenAuthMethods []string `json:"token_endpoint_auth_methods_supported"`
		ChallengeMethods []string `json:"code_challenge_methods_supported"`
		Scopes           []string `json:"scopes_supported"`
	}
	if err := json.Unmarshal(body, &asMeta); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(asMeta.TokenAuthMethods, []string{"none"}) {
		t.Fatalf("token_endpoint_auth_methods_supported = %v, want [none]", asMeta.TokenAuthMethods)
	}
	if !slices.Equal(asMeta.ChallengeMethods, []string{"S256"}) {
		t.Fatalf("code_challenge_methods_supported = %v, want [S256]", asMeta.ChallengeMethods)
	}
	if slices.Contains(asMeta.Scopes, auth.ScopeMCP) {
		t.Fatalf("scopes_supported must omit mcp while Instance MCP is off: %v", asMeta.Scopes)
	}

	// Cross-origin Origin on discovery metadata is rejected with 403 (zero CORS).
	resp, _ = getNoRedirect(http.MethodGet, auth.OAuthAuthorizationServerPath, map[string]string{"Origin": "https://evil.example.test"})
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("cross-origin AS metadata = %d CORS=%q, want 403 without CORS", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}

	// 2. Turn Instance MCP ON (default: CIMD allowlisted, DCR off).
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{"enabled": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	for _, prPath := range []string{auth.OAuthProtectedResourcePath, auth.OAuthProtectedResourceMCPPath} {
		resp, body := getNoRedirect(http.MethodGet, prPath, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("while MCP on: GET %s status = %d: %s", prPath, resp.StatusCode, body)
		}
		if resp.Header.Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("unexpected CORS header on %s", prPath)
		}
		var pr struct {
			Resource               string   `json:"resource"`
			AuthorizationServers   []string `json:"authorization_servers"`
			ScopesSupported        []string `json:"scopes_supported"`
			BearerMethodsSupported []string `json:"bearer_methods_supported"`
		}
		if err := json.Unmarshal(body, &pr); err != nil {
			t.Fatalf("unmarshal %s: %v", prPath, err)
		}
		if pr.Resource != canonicalResource ||
			!slices.Equal(pr.AuthorizationServers, []string{canonicalIssuer}) ||
			!slices.Equal(pr.ScopesSupported, []string{auth.ScopeMCP}) ||
			!slices.Equal(pr.BearerMethodsSupported, []string{"header"}) {
			t.Fatalf("GET %s = %+v, want resource=%q authz=[%q] scopes=[mcp] bearer=[header]", prPath, pr, canonicalResource, canonicalIssuer)
		}

		// Cross-origin Origin rejected on protected resource metadata too.
		badResp, _ := getNoRedirect(http.MethodGet, prPath, map[string]string{"Origin": "https://evil.example.test"})
		if badResp.StatusCode != http.StatusForbidden {
			t.Fatalf("cross-origin %s status = %d, want 403", prPath, badResp.StatusCode)
		}
	}

	// Unmatched protected-resource subpaths still return true 404 (never SPA HTML).
	resp, body = getNoRedirect(http.MethodGet, auth.OAuthProtectedResourcePath+"/unknown", nil)
	if resp.StatusCode != http.StatusNotFound || strings.Contains(strings.ToLower(string(body)), "<html") {
		t.Fatalf("GET /.well-known/oauth-protected-resource/unknown = %d %q, want true 404", resp.StatusCode, body)
	}

	// AS metadata now advertises mcp scope and client_id_metadata_document_supported=true, still omits registration_endpoint (DCR=off).
	resp, body = getNoRedirect(http.MethodGet, auth.OAuthAuthorizationServerPath, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET AS metadata status = %d", resp.StatusCode)
	}
	rawAS = nil
	if err := json.Unmarshal(body, &rawAS); err != nil {
		t.Fatal(err)
	}
	if rawAS["client_id_metadata_document_supported"] != true {
		t.Fatalf("client_id_metadata_document_supported = %v, want true", rawAS["client_id_metadata_document_supported"])
	}
	if _, exists := rawAS["registration_endpoint"]; exists {
		t.Fatalf("registration_endpoint must be omitted while DCR is off, got %v", rawAS["registration_endpoint"])
	}
	asMeta.Scopes = nil
	if err := json.Unmarshal(body, &asMeta); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(asMeta.Scopes, auth.ScopeMCP) {
		t.Fatalf("scopes_supported must include mcp while Instance MCP is on: %v", asMeta.Scopes)
	}

	// 3. Enable DCR -> registration_endpoint appears; disable CIMD -> client_id_metadata_document_supported disappears.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminAIMCPPath, map[string]any{
		"dcr_mode":  "allowlisted",
		"cimd_mode": "off",
	}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = getNoRedirect(http.MethodGet, auth.OAuthAuthorizationServerPath, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET AS metadata status = %d", resp.StatusCode)
	}
	rawAS = nil
	if err := json.Unmarshal(body, &rawAS); err != nil {
		t.Fatal(err)
	}
	if rawAS["registration_endpoint"] != canonicalIssuer+auth.OAuthRegisterPath {
		t.Fatalf("registration_endpoint = %v, want %q", rawAS["registration_endpoint"], canonicalIssuer+auth.OAuthRegisterPath)
	}
	if _, exists := rawAS["client_id_metadata_document_supported"]; exists {
		t.Fatalf("client_id_metadata_document_supported must be omitted when CIMD is off, got %v", rawAS["client_id_metadata_document_supported"])
	}

	// 4. Turn Instance MCP OFF -> protected-resource returns 404 again and AS metadata omits all MCP fields.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminAIMCPPath+"/disable", map[string]any{"confirm": true}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, _ = getNoRedirect(http.MethodGet, auth.OAuthProtectedResourceMCPPath, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("after MCP disable, protected resource status = %d, want 404", resp.StatusCode)
	}
	resp, body = getNoRedirect(http.MethodGet, auth.OAuthAuthorizationServerPath, nil)
	rawAS = nil
	if err := json.Unmarshal(body, &rawAS); err != nil {
		t.Fatal(err)
	}
	if _, exists := rawAS["registration_endpoint"]; exists {
		t.Fatalf("after MCP disable, registration_endpoint must be omitted")
	}
	if _, exists := rawAS["client_id_metadata_document_supported"]; exists {
		t.Fatalf("after MCP disable, client_id_metadata_document_supported must be omitted")
	}
}

func TestMCPOAuthPKCEPublicClientIssResourceAndSurfaceIsolation(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)
	headers := sameOriginHeaders(f.ti)
	enableInstanceAndUserMCP(t, f, headers)

	canonicalIssuer := strings.TrimRight(f.ti.Instance.Config().PublicURL, "/")
	canonicalResource := auth.CanonicalMCPResourceURL(canonicalIssuer)

	const clientID = "https://assistant.example.test/oauth/client.json"
	const queryRedirect = "https://assistant.example.test/callback?flow=mcp&env=test"
	const noRefreshClientID = "https://assistant.example.test/oauth/ephemeral.json"
	const loopbackReg = "http://127.0.0.1/mcp/cb"
	const loopbackReq = "http://127.0.0.1:51234/mcp/cb"

	seedRegisteredMCPOAuthClient(t, f.ti, clientID, "Assistant Pro", []string{queryRedirect, loopbackReg}, []string{"authorization_code", "refresh_token"})
	seedRegisteredMCPOAuthClient(t, f.ti, noRefreshClientID, "Ephemeral Client", []string{loopbackReg}, []string{"authorization_code"})

	// 1. RFC 9207 iss is included on EVERY /authorize redirect and appends & when redirect_uri already has query params.
	badMethod := mcpOAuthAuthorizeQuery(clientID, queryRedirect, "mcp", canonicalResource, "st-err-1")
	badMethod.Set("code_challenge_method", "plain")
	resp, _ := oauthNavigate(t, f.ti, auth.OAuthAuthorizePath+"?"+badMethod.Encode(), f.aliceCookie)
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("plain PKCE status = %d, want 302", resp.StatusCode)
	}
	loc, err := resp.Location()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(resp.Header.Get("Location"), queryRedirect+"&") {
		t.Fatalf("redirect did not preserve existing query params with &: %q", resp.Header.Get("Location"))
	}
	if loc.Query().Get("flow") != "mcp" || loc.Query().Get("env") != "test" ||
		loc.Query().Get("error") != "invalid_request" || loc.Query().Get("iss") != canonicalIssuer || loc.Query().Get("state") != "st-err-1" {
		t.Fatalf("unexpected error redirect query: %q", loc.String())
	}

	// MCP client rejects non-MCP scopes (workspace:read, dav, admin) with invalid_scope + iss.
	for _, badScope := range []string{"workspace:read", "mcp workspace:read", "dav", "admin", "offline_access"} {
		q := mcpOAuthAuthorizeQuery(clientID, queryRedirect, badScope, canonicalResource, "st-scope")
		resp, _ := oauthNavigate(t, f.ti, auth.OAuthAuthorizePath+"?"+q.Encode(), f.aliceCookie)
		if resp.StatusCode != http.StatusFound {
			t.Fatalf("scope %q status = %d, want 302", badScope, resp.StatusCode)
		}
		qv := redirectValues(t, resp)
		if qv.Get("error") != "invalid_scope" || qv.Get("iss") != canonicalIssuer {
			t.Fatalf("scope %q redirect = %v, want invalid_scope + iss", badScope, qv)
		}
	}

	// MCP client rejects mismatched RFC 8707 resource with invalid_target + iss.
	for _, badRes := range []string{"https://evil.example.test/mcp", canonicalIssuer + "/api/v1", canonicalResource + "/"} {
		q := mcpOAuthAuthorizeQuery(clientID, queryRedirect, "mcp", badRes, "st-res")
		resp, _ := oauthNavigate(t, f.ti, auth.OAuthAuthorizePath+"?"+q.Encode(), f.aliceCookie)
		if resp.StatusCode != http.StatusFound {
			t.Fatalf("resource %q status = %d, want 302", badRes, resp.StatusCode)
		}
		qv := redirectValues(t, resp)
		if qv.Get("error") != "invalid_target" || qv.Get("iss") != canonicalIssuer {
			t.Fatalf("resource %q redirect = %v, want invalid_target + iss", badRes, qv)
		}
	}

	// Built-in API client (outpost-desktop) rejects mcp scope and rejects MCP resource, and ALSO receives iss on redirects.
	apiBadScope := oauthAuthorization("mcp")
	resp, _ = oauthNavigate(t, f.ti, auth.OAuthAuthorizePath+"?"+apiBadScope.Encode(), f.aliceCookie)
	if qv := redirectValues(t, resp); resp.StatusCode != http.StatusFound || qv.Get("error") != "invalid_scope" || qv.Get("iss") != canonicalIssuer {
		t.Fatalf("outpost-desktop scope=mcp redirect = (%d, %v), want (302, invalid_scope + iss)", resp.StatusCode, qv)
	}
	apiBadRes := oauthAuthorization("workspace:read")
	apiBadRes.Set("resource", canonicalResource)
	resp, _ = oauthNavigate(t, f.ti, auth.OAuthAuthorizePath+"?"+apiBadRes.Encode(), f.aliceCookie)
	if qv := redirectValues(t, resp); resp.StatusCode != http.StatusFound || qv.Get("error") != "invalid_target" || qv.Get("iss") != canonicalIssuer {
		t.Fatalf("outpost-desktop resource=mcp redirect = (%d, %v), want (302, invalid_target + iss)", resp.StatusCode, qv)
	}

	// 2. Full MCP authorization with omitted scope (defaults to mcp) and query-bearing redirect_uri.
	code, dest := authorizeMCPOAuthCode(t, f.ti, f.aliceCookie, f.ti.URL, clientID, queryRedirect, "", canonicalResource, "st-ok")
	if !strings.HasPrefix(dest.String(), queryRedirect+"&") {
		t.Fatalf("success redirect did not append with &: %q", dest.String())
	}
	if dest.Query().Get("iss") != canonicalIssuer || dest.Query().Get("state") != "st-ok" || dest.Query().Get("flow") != "mcp" {
		t.Fatalf("success redirect missing iss/state/flow: %q", dest.String())
	}

	// Reject non-empty client_secret and Authorization header on /api/v1/oauth/token.
	exchangeForm := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {clientID},
		"redirect_uri":  {queryRedirect},
		"code":          {code},
		"code_verifier": {oauthVerifier},
		"resource":      {canonicalResource},
		"client_secret": {"not-allowed"},
	}
	status, tokResp := oauthPost(t, f.ti, "token", exchangeForm)
	if status != http.StatusBadRequest || tokResp.Error != "invalid_client" {
		t.Fatalf("non-empty client_secret = (%d, %q), want (400, invalid_client)", status, tokResp.Error)
	}

	// Reject mismatched resource on /token without consuming the code.
	exchangeForm.Set("client_secret", "")
	exchangeForm.Set("resource", "https://evil.example.test/mcp")
	status, tokResp = oauthPost(t, f.ti, "token", exchangeForm)
	if status != http.StatusBadRequest || tokResp.Error != "invalid_target" {
		t.Fatalf("mismatched token resource = (%d, %q), want (400, invalid_target)", status, tokResp.Error)
	}

	// Empty client_secret= is accepted as absent, and refresh token is issued automatically without offline_access!
	exchangeForm.Set("resource", canonicalResource)
	status, tokens := oauthPost(t, f.ti, "token", exchangeForm)
	if status != http.StatusOK || tokens.Type != "Bearer" || tokens.Expires != 900 || tokens.Access == "" || tokens.Refresh == "" {
		t.Fatalf("MCP code exchange with empty client_secret= failed: status=%d resp=%+v", status, tokens)
	}

	// Check authorization_code-only MCP client receives NO refresh token (only 15m access token).
	ephemeralCode, _ := authorizeMCPOAuthCode(t, f.ti, f.aliceCookie, f.ti.URL, noRefreshClientID, loopbackReq, "mcp", "", "st-eph")
	status, ephTokens := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {noRefreshClientID},
		"redirect_uri":  {loopbackReq},
		"code":          {ephemeralCode},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || ephTokens.Access == "" || ephTokens.Refresh != "" || ephTokens.Expires != 900 {
		t.Fatalf("authorization_code-only MCP client = (%d, %+v), want 200 with access only", status, ephTokens)
	}

	// 3. Surface isolation: OAuth-issued MCP access token works on /mcp,
	//    and is REJECTED on /api/v1/* (including /api/v1/auth/logout) and /dav/*.
	mcpReq := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	mcpReq.Header.Set("Authorization", "Bearer "+tokens.Access)
	principal, err := f.ti.Instance.Auth().Authenticate(t.Context(), mcpReq)
	if err != nil || principal == nil || principal.AuthKind != authctx.AuthKindMCP ||
		principal.MCPCredentialKind != authctx.MCPCredentialConnection || !principal.HasScope(auth.ScopeMCP) {
		t.Fatalf("Authenticate(/mcp) with OAuth-issued MCP token = (%+v, %v), want AuthKindMCP connection", principal, err)
	}

	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/me"},
		{http.MethodPost, "/api/v1/auth/logout"},
		{http.MethodGet, "/api/v1/admin/users"},
		{http.MethodGet, "/dav/"},
		{"PROPFIND", "/dav/"},
	} {
		req, err := http.NewRequestWithContext(t.Context(), tc.method, f.ti.URL+tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+tokens.Access)
		res, err := f.ti.Client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", tc.method, tc.path, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Fatalf("OAuth-issued MCP token on %s %s = %d, want 401", tc.method, tc.path, res.StatusCode)
		}
	}

	// Confirm rejected /api/v1/auth/logout did NOT revoke the MCP connection.
	if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), mcpReq); err != nil || p == nil {
		t.Fatalf("MCP token stopped working after rejected /api/v1/auth/logout: (%+v, %v)", p, err)
	}

	// 4. Replaying an already-used MCP authorization code revokes the entire family and MCP connection!
	status, replayed := oauthPost(t, f.ti, "token", exchangeForm)
	if status != http.StatusBadRequest || replayed.Error != "invalid_grant" {
		t.Fatalf("replayed MCP code = (%d, %q), want (400, invalid_grant)", status, replayed.Error)
	}
	if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), mcpReq); p != nil || !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("MCP token after code replay = (%+v, %v), want revoked/ErrUnauthenticated", p, err)
	}
}

func TestMCPOAuthRotatingRefreshTokensGraceReuseAndLifetimes(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)
	headers := sameOriginHeaders(f.ti)
	enableInstanceAndUserMCP(t, f, headers)

	canonicalResource := auth.CanonicalMCPResourceURL(f.ti.Instance.Config().PublicURL)
	const clientID = "https://assistant.example.test/oauth/default-grants.json"
	const redirectURI = "https://assistant.example.test/callback"

	// Empty grant_types_json -> default grants include refresh_token automatically even without offline_access.
	seedRegisteredMCPOAuthClient(t, f.ti, clientID, "Default Grants Assistant", []string{redirectURI}, nil)

	mintConnection := func(state string) oauthTestTokens {
		t.Helper()
		code, _ := authorizeMCPOAuthCode(t, f.ti, f.aliceCookie, f.ti.URL, clientID, redirectURI, "mcp", canonicalResource, state)
		status, tok := oauthPost(t, f.ti, "token", url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {clientID},
			"redirect_uri":  {redirectURI},
			"code":          {code},
			"code_verifier": {oauthVerifier},
			"resource":      {canonicalResource},
		})
		if status != http.StatusOK || tok.Access == "" || tok.Refresh == "" || tok.Expires != 900 {
			t.Fatalf("mintConnection(%s) = (%d, %+v), want 200 with access+refresh (900s)", state, status, tok)
		}
		return tok
	}

	// 1. Concurrent refresh within 20s retry grace returns identical rotated pair;
	//    replaying after 20s triggers reuse detection and revokes the family + MCP Connection.
	first := mintConnection("st-reuse")
	refreshReq := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {clientID},
		"refresh_token": {first.Refresh},
		"client_secret": {""},
	}

	// Refresh rejects wrong resource and non-MCP scope.
	badResForm := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {clientID},
		"refresh_token": {first.Refresh},
		"resource":      {"https://evil.example.test/mcp"},
	}
	if status, res := oauthPost(t, f.ti, "token", badResForm); status != http.StatusBadRequest || res.Error != "invalid_target" {
		t.Fatalf("refresh with bad resource = (%d, %q), want (400, invalid_target)", status, res.Error)
	}
	badScopeForm := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {clientID},
		"refresh_token": {first.Refresh},
		"scope":         {"workspace:read"},
	}
	if status, res := oauthPost(t, f.ti, "token", badScopeForm); status != http.StatusBadRequest || res.Error != "invalid_scope" {
		t.Fatalf("refresh with bad scope = (%d, %q), want (400, invalid_scope)", status, res.Error)
	}

	var rotated [2]oauthTestTokens
	var wg sync.WaitGroup
	for i := range rotated {
		wg.Go(func() {
			status, res := oauthPost(t, f.ti, "token", refreshReq)
			if status != http.StatusOK {
				t.Errorf("concurrent MCP refresh status %d error %q", status, res.Error)
			}
			rotated[i] = res
		})
	}
	wg.Wait()
	if rotated[0].Access == "" || rotated[0].Refresh == "" || rotated[0].Refresh == first.Refresh || rotated[0] != rotated[1] {
		t.Fatalf("concurrent MCP refresh within 20s grace mismatch: [0]=%+v [1]=%+v", rotated[0], rotated[1])
	}

	// Advancing past 20s grace and replaying first.Refresh triggers reuse detection.
	f.ti.Clock.Advance(20 * time.Second)
	status, reused := oauthPost(t, f.ti, "token", refreshReq)
	if status != http.StatusBadRequest || reused.Error != "invalid_grant" {
		t.Fatalf("replayed MCP refresh after 20s = (%d, %q), want (400, invalid_grant)", status, reused.Error)
	}
	// Both access tokens and the rotated refresh token are now dead.
	for _, access := range []string{first.Access, rotated[0].Access} {
		req := httptest.NewRequest(http.MethodPost, "/mcp", nil)
		req.Header.Set("Authorization", "Bearer "+access)
		if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), req); p != nil || !errors.Is(err, authctx.ErrUnauthenticated) {
			t.Fatalf("access token after refresh reuse = (%+v, %v), want revoked", p, err)
		}
	}
	if status, res := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {clientID},
		"refresh_token": {rotated[0].Refresh},
	}); status != http.StatusBadRequest || res.Error != "invalid_grant" {
		t.Fatalf("rotated refresh after reuse revocation = (%d, %q), want (400, invalid_grant)", status, res.Error)
	}

	// 2. Verify 15m access expiry, 30d idle expiry, and 90d absolute max lifetime.
	stepUpAccount(t, f.ti, f.aliceCookie, isolationPassword)
	idleTok := mintConnection("st-idle")
	activeTok := mintConnection("st-active")

	// Access token expires at 15 minutes.
	f.ti.Clock.Advance(15 * time.Minute)
	expiredAccessReq := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	expiredAccessReq.Header.Set("Authorization", "Bearer "+activeTok.Access)
	if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), expiredAccessReq); p != nil || !errors.Is(err, authctx.ErrUnauthenticated) {
		t.Fatalf("15m-expired MCP access token = (%+v, %v), want ErrUnauthenticated", p, err)
	}

	// Refresh activeTok every 29 days (day 29, 58, 87) while letting idleTok expire after 30 days.
	for i := range 3 {
		f.ti.Clock.Advance(29 * 24 * time.Hour)
		status, next := oauthPost(t, f.ti, "token", url.Values{
			"grant_type":    {"refresh_token"},
			"client_id":     {clientID},
			"refresh_token": {activeTok.Refresh},
		})
		if status != http.StatusOK || next.Access == "" || next.Refresh == "" {
			t.Fatalf("MCP refresh iteration %d = (%d, %+v), want 200", i, status, next)
		}
		activeTok = next
		if i == 1 {
			// 58 days elapsed > 30d idle window.
			status, res := oauthPost(t, f.ti, "token", url.Values{
				"grant_type":    {"refresh_token"},
				"client_id":     {clientID},
				"refresh_token": {idleTok.Refresh},
			})
			if status != http.StatusBadRequest || res.Error != "invalid_grant" {
				t.Fatalf("30d idle-expired MCP refresh = (%d, %q), want (400, invalid_grant)", status, res.Error)
			}
		}
	}

	// Advancing past day 90 enforces the 90-day absolute lifetime cap.
	f.ti.Clock.Advance(3 * 24 * time.Hour)
	if status, res := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {clientID},
		"refresh_token": {activeTok.Refresh},
	}); status != http.StatusBadRequest || res.Error != "invalid_grant" {
		t.Fatalf("90d absolute-expired MCP refresh = (%d, %q), want (400, invalid_grant)", status, res.Error)
	}
}

func TestMCPOAuthSessionDecouplingAcrossLogoutAndRevokeSession(t *testing.T) {
	t.Parallel()

	f := newSingleUserFixture(t)
	headers := sameOriginHeaders(f.ti)
	enableInstanceAndUserMCP(t, f, headers)

	canonicalResource := auth.CanonicalMCPResourceURL(f.ti.Instance.Config().PublicURL)
	const clientID = "https://assistant.example.test/oauth/decoupled.json"
	const redirectURI = "https://assistant.example.test/callback"
	seedRegisteredMCPOAuthClient(t, f.ti, clientID, "Decoupled Assistant", []string{redirectURI}, []string{"authorization_code", "refresh_token"})

	// Create two browser sessions for the same user.
	session1 := f.aliceCookie
	session2 := loginAccount(t, f.ti, f.alice.Username, isolationPassword)
	stepUpAccount(t, f.ti, session2, isolationPassword)

	// On session1:
	// (a) Complete an MCP OAuth exchange -> creates MCP Connection with purpose='mcp', session_id IS NULL.
	mcpCode1, _ := authorizeMCPOAuthCode(t, f.ti, session1, f.ti.URL, clientID, redirectURI, "mcp", canonicalResource, "s1-mcp")
	status, mcpTokens1 := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {clientID},
		"redirect_uri":  {redirectURI},
		"code":          {mcpCode1},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || mcpTokens1.Access == "" || mcpTokens1.Refresh == "" {
		t.Fatalf("session1 MCP exchange = (%d, %+v)", status, mcpTokens1)
	}

	// Verify DB row has purpose='mcp' AND session_id IS NULL.
	var purpose string
	var sessID sql.NullString
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT purpose, session_id FROM oauth_families WHERE client_id = ? AND user_id = ?`, clientID, f.alice.ID).
		Scan(&purpose, &sessID); err != nil {
		t.Fatalf("query MCP oauth_families: %v", err)
	}
	if purpose != "mcp" || sessID.Valid {
		t.Fatalf("MCP oauth_families = (purpose=%q, session_id=%+v), want ('mcp', NULL)", purpose, sessID)
	}

	// (b) Also create a session-bound API OAuth token on session1.
	_, apiTokens1 := oauthPost(t, f.ti, "token", oauthCode(t, f.ti, session1, "workspace:read offline_access"))

	// (c) Create a pending MCP approval and an unexchanged MCP auth code bound to session1.
	pendingApprovalForm1 := oauthApproval(t, f.ti, session1, auth.OAuthAuthorizePath+"?"+mcpOAuthAuthorizeQuery(clientID, redirectURI, "mcp", canonicalResource, "s1-pending").Encode())
	unexchangedCode1, _ := authorizeMCPOAuthCode(t, f.ti, session1, f.ti.URL, clientID, redirectURI, "mcp", canonicalResource, "s1-unexchanged")

	// 1. Browser Logout on session1.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/logout", nil, session1, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// API OAuth token bound to session1 is revoked.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me", nil, nil, bearer(apiTokens1.Access))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// Pending approval and unexchanged auth code bound to session1 are deleted from SQLite and invalidated.
	var remainingSession1Approvals, remainingSession1Unexchanged int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_approvals`).Scan(&remainingSession1Approvals); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_auth_codes WHERE family_id IS NULL`).Scan(&remainingSession1Unexchanged); err != nil {
		t.Fatal(err)
	}
	if remainingSession1Approvals != 0 || remainingSession1Unexchanged != 0 {
		t.Fatalf("after Logout: pending approvals=%d, unexchanged codes=%d; want 0, 0", remainingSession1Approvals, remainingSession1Unexchanged)
	}
	resp, _ = doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+pendingApprovalForm1.Get("approval"), map[string]any{
		"decision":    "allow",
		"permissions": settings.ReadOnlyMCPPermissions(),
	}, session1, headers)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("approving pending MCP approval after logout status = %d, want 401", resp.StatusCode)
	}
	status, badExchange := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {clientID},
		"redirect_uri":  {redirectURI},
		"code":          {unexchangedCode1},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusBadRequest || badExchange.Error != "invalid_grant" {
		t.Fatalf("exchanging unexchanged MCP code after logout = (%d, %q), want (400, invalid_grant)", status, badExchange.Error)
	}

	// Active MCP Connection SURVIVES Logout: access token works on /mcp AND refresh token rotates!
	mcpReq := httptest.NewRequest(http.MethodPost, "/mcp", nil)
	mcpReq.Header.Set("Authorization", "Bearer "+mcpTokens1.Access)
	if p, err := f.ti.Instance.Auth().Authenticate(t.Context(), mcpReq); err != nil || p == nil || p.AuthKind != authctx.AuthKindMCP {
		t.Fatalf("MCP access token after browser Logout = (%+v, %v), want active AuthKindMCP", p, err)
	}
	status, refreshedAfterLogout := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {clientID},
		"refresh_token": {mcpTokens1.Refresh},
	})
	if status != http.StatusOK || refreshedAfterLogout.Access == "" || refreshedAfterLogout.Refresh == "" {
		t.Fatalf("MCP refresh after browser Logout = (%d, %+v), want 200", status, refreshedAfterLogout)
	}

	// 2. Now test RevokeSession on session2 (revoked from a fresh session3).
	session3 := loginAccount(t, f.ti, f.alice.Username, isolationPassword)
	mcpCode2, _ := authorizeMCPOAuthCode(t, f.ti, session2, f.ti.URL, clientID, redirectURI, "mcp", canonicalResource, "s2-mcp")
	status, mcpTokens2 := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {clientID},
		"redirect_uri":  {redirectURI},
		"code":          {mcpCode2},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusOK || mcpTokens2.Refresh == "" {
		t.Fatalf("session2 MCP exchange = (%d, %+v)", status, mcpTokens2)
	}
	unexchangedCode2, _ := authorizeMCPOAuthCode(t, f.ti, session2, f.ti.URL, clientID, redirectURI, "mcp", canonicalResource, "s2-unexchanged")
	_ = oauthApproval(t, f.ti, session2, auth.OAuthAuthorizePath+"?"+mcpOAuthAuthorizeQuery(clientID, redirectURI, "mcp", canonicalResource, "s2-pending").Encode())

	// Identify session2's ID via /api/v1/me/sessions from session3.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/sessions", nil, session3, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var sessList struct {
		Items []struct {
			ID      string `json:"id"`
			Current bool   `json:"current"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &sessList); err != nil {
		t.Fatal(err)
	}
	var session2ID string
	for _, s := range sessList.Items {
		if !s.Current {
			session2ID = s.ID
			break
		}
	}
	if session2ID == "" {
		t.Fatalf("could not find non-current session2 in %s", body)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodDelete, "/api/v1/me/sessions/"+session2ID, nil, session3, headers)
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")

	// Unexchanged code bound to revoked session2 is rejected, and its pending approval row is deleted.
	status, badExchange2 := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {clientID},
		"redirect_uri":  {redirectURI},
		"code":          {unexchangedCode2},
		"code_verifier": {oauthVerifier},
	})
	if status != http.StatusBadRequest || badExchange2.Error != "invalid_grant" {
		t.Fatalf("exchanging unexchanged MCP code after RevokeSession = (%d, %q), want (400, invalid_grant)", status, badExchange2.Error)
	}
	var remainingApprovals, remainingUnexchanged int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_approvals WHERE session_id = ?`, session2ID).Scan(&remainingApprovals); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM oauth_auth_codes WHERE session_id = ? AND family_id IS NULL`, session2ID).Scan(&remainingUnexchanged); err != nil {
		t.Fatal(err)
	}
	if remainingApprovals != 0 || remainingUnexchanged != 0 {
		t.Fatalf("after RevokeSession: pending approvals=%d, unexchanged codes=%d for session2; want 0, 0", remainingApprovals, remainingUnexchanged)
	}

	// Refused MCP approval (when User MCP is off) returns 403 mcp_user_disabled without consuming the approval row,
	// allowing the User to cancel and return access_denied.
	stepUpAccount(t, f.ti, session3, isolationPassword)
	refusedForm := oauthApproval(t, f.ti, session3, auth.OAuthAuthorizePath+"?"+mcpOAuthAuthorizeQuery(clientID, redirectURI, "mcp", canonicalResource, "s3-refuse").Encode())
	if err := f.ti.DB.WriteQueries().SetUserMCPEnabled(t.Context(), sqlcgen.SetUserMCPEnabledParams{
		McpEnabled: 0,
		UpdatedAt:  db.FormatTime(f.ti.Clock.Now().UTC()),
		ID:         f.alice.ID,
	}); err != nil {
		t.Fatal(err)
	}
	refusedResp, refusedBody := doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+refusedForm.Get("approval"), map[string]any{
		"decision":    "allow",
		"permissions": settings.ReadOnlyMCPPermissions(),
	}, session3, headers)
	assertAccountStatus(t, refusedResp, refusedBody, http.StatusForbidden, "mcp_user_disabled")
	// Canceling consumes the approval and returns access_denied.
	denyResp, denyBody := doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+refusedForm.Get("approval"), map[string]any{
		"decision": "deny",
	}, session3, headers)
	assertAccountStatus(t, denyResp, denyBody, http.StatusOK, "")
	if u, err := url.Parse(decodeIsolation[auth.OAuthConsentDecisionResult](t, denyBody).RedirectTo); err != nil || u.Query().Get("error") != "access_denied" {
		t.Fatalf("MCP cancel redirect = %s, want access_denied", denyBody)
	}
	// Re-enabling User MCP and re-submitting the consumed approval must fail (404 not_found).
	if err := f.ti.DB.WriteQueries().SetUserMCPEnabled(t.Context(), sqlcgen.SetUserMCPEnabledParams{
		McpEnabled: 1,
		UpdatedAt:  db.FormatTime(f.ti.Clock.Now().UTC()),
		ID:         f.alice.ID,
	}); err != nil {
		t.Fatal(err)
	}
	replayRefusedResp, replayRefusedBody := doJSONReq(t, f.ti, http.MethodPost, auth.OAuthConsentPath+"/"+refusedForm.Get("approval"), map[string]any{
		"decision":    "allow",
		"permissions": settings.ReadOnlyMCPPermissions(),
	}, session3, headers)
	assertAccountStatus(t, replayRefusedResp, replayRefusedBody, http.StatusNotFound, "not_found")

	// Active MCP Connection from session2 SURVIVES RevokeSession up to its 90-day deadline!
	f.ti.Clock.Advance(29 * 24 * time.Hour)
	status, refreshed2 := oauthPost(t, f.ti, "token", url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {clientID},
		"refresh_token": {mcpTokens2.Refresh},
	})
	if status != http.StatusOK || refreshed2.Access == "" || refreshed2.Refresh == "" {
		t.Fatalf("MCP refresh after RevokeSession + 29d = (%d, %+v), want 200", status, refreshed2)
	}
}

func TestMCPOAuthHTTPSEnforcementAndSharedIPRateLimiter(t *testing.T) {
	t.Parallel()

	const clientID = "https://assistant.example.test/oauth/https-client.json"
	const redirectURI = "https://assistant.example.test/callback"

	// Subtest 1: Off-loopback https:// PublicURL with NO trusted proxies:
	// - Plain HTTP (even with spoofed X-Forwarded-Proto: https) rejected with 403 without consuming code
	// - Direct TLS (r.TLS != nil) succeeds with 200
	t.Run("direct_tls_and_untrusted_proxy_rejection", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL": "https://outpost.example.com/",
		}))
		const pub = "https://outpost.example.com"
		enableInstanceAndUserMCP(t, f, map[string]string{"Origin": pub})
		seedRegisteredMCPOAuthClient(t, f.ti, clientID, "TLS Assistant", []string{redirectURI}, []string{"authorization_code", "refresh_token"})

		code, _ := authorizeMCPOAuthCode(t, f.ti, f.aliceCookie, pub, clientID, redirectURI, "mcp", pub+"/mcp", "st-tls")

		form := url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {clientID},
			"redirect_uri":  {redirectURI},
			"code":          {code},
			"code_verifier": {oauthVerifier},
			"resource":      {pub + "/mcp"},
		}

		// Plain HTTP with spoofed X-Forwarded-Proto: https MUST be rejected (403) and MUST NOT consume the code.
		spoofReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+auth.OAuthTokenPath, strings.NewReader(form.Encode()))
		if err != nil {
			t.Fatal(err)
		}
		spoofReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		spoofReq.Header.Set("X-Forwarded-Proto", "https")
		spoofResp, err := f.ti.Client.Do(spoofReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = spoofResp.Body.Close()
		if spoofResp.StatusCode != http.StatusForbidden {
			t.Fatalf("untrusted X-Forwarded-Proto: https on MCP /token = %d, want 403", spoofResp.StatusCode)
		}

		// Direct TLS (r.TLS != nil) succeeds and exchanges the unconsumed code.
		tlsSrv := httptest.NewTLSServer(f.ti.Instance.Handler())
		t.Cleanup(tlsSrv.Close)

		tlsReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, tlsSrv.URL+auth.OAuthTokenPath, strings.NewReader(form.Encode()))
		if err != nil {
			t.Fatal(err)
		}
		tlsReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		tlsResp, err := tlsSrv.Client().Do(tlsReq)
		if err != nil {
			t.Fatal(err)
		}
		defer tlsResp.Body.Close()
		rawBody, err := io.ReadAll(tlsResp.Body)
		if err != nil {
			t.Fatal(err)
		}
		if tlsResp.StatusCode != http.StatusOK {
			t.Fatalf("direct TLS MCP /token = %d: %s", tlsResp.StatusCode, rawBody)
		}
		var tok oauthTestTokens
		if err := json.Unmarshal(rawBody, &tok); err != nil || tok.Access == "" || tok.Refresh == "" {
			t.Fatalf("direct TLS MCP /token response = %s: %v", rawBody, err)
		}

		// Refresh over plain HTTP is also rejected (403), while direct TLS refresh succeeds (200).
		refreshForm := url.Values{
			"grant_type":    {"refresh_token"},
			"client_id":     {clientID},
			"refresh_token": {tok.Refresh},
		}
		plainRefreshReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+auth.OAuthTokenPath, strings.NewReader(refreshForm.Encode()))
		plainRefreshReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		plainRefreshResp, err := f.ti.Client.Do(plainRefreshReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = plainRefreshResp.Body.Close()
		if plainRefreshResp.StatusCode != http.StatusForbidden {
			t.Fatalf("plain HTTP MCP refresh = %d, want 403", plainRefreshResp.StatusCode)
		}

		tlsRefreshReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, tlsSrv.URL+auth.OAuthTokenPath, strings.NewReader(refreshForm.Encode()))
		tlsRefreshReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		tlsRefreshResp, err := tlsSrv.Client().Do(tlsRefreshReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = tlsRefreshResp.Body.Close()
		if tlsRefreshResp.StatusCode != http.StatusOK {
			t.Fatalf("direct TLS MCP refresh = %d, want 200", tlsRefreshResp.StatusCode)
		}
	})

	// Subtest 2: Trusted proxy X-Forwarded-Proto: https allowed vs http rejected, plus shared 30/5m IP limiter.
	t.Run("trusted_proxy_https_and_shared_ip_rate_limiter", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.com",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32,::1/128",
		}))
		const pub = "https://outpost.example.com"
		enableInstanceAndUserMCP(t, f, map[string]string{"Origin": pub})
		seedRegisteredMCPOAuthClient(t, f.ti, clientID, "Proxied Assistant", []string{redirectURI}, []string{"authorization_code", "refresh_token"})

		code, _ := authorizeMCPOAuthCode(t, f.ti, f.aliceCookie, pub, clientID, redirectURI, "mcp", pub+"/mcp", "st-proxy")

		postToken := func(form url.Values, proto, xff string) *http.Response {
			t.Helper()
			req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+auth.OAuthTokenPath, strings.NewReader(form.Encode()))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			if proto != "" {
				req.Header.Set("X-Forwarded-Proto", proto)
			}
			if xff != "" {
				req.Header.Set("X-Forwarded-For", xff)
			}
			res, err := f.ti.Client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			return res
		}

		exchangeForm := url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {clientID},
			"redirect_uri":  {redirectURI},
			"code":          {code},
			"code_verifier": {oauthVerifier},
			"resource":      {pub + "/mcp"},
		}

		// Trusted proxy asserting http -> 403 Forbidden.
		resHTTP := postToken(exchangeForm, "http", "203.0.113.10")
		_ = resHTTP.Body.Close()
		if resHTTP.StatusCode != http.StatusForbidden {
			t.Fatalf("trusted proxy X-Forwarded-Proto: http = %d, want 403", resHTTP.StatusCode)
		}

		// Trusted proxy asserting https -> 200 OK.
		resHTTPS := postToken(exchangeForm, "https", "203.0.113.10")
		_ = resHTTPS.Body.Close()
		if resHTTPS.StatusCode != http.StatusOK {
			t.Fatalf("trusted proxy X-Forwarded-Proto: https = %d, want 200", resHTTPS.StatusCode)
		}

		// Shared 30 auth failures / 5m per-IP limiter across MCP /token failures and /mcp auth failures.
		const attackerIP = "203.0.113.77"
		badGrantForm := url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {clientID},
			"redirect_uri":  {redirectURI},
			"code":          {"0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"},
			"code_verifier": {oauthVerifier},
		}
		for i := range 20 {
			res := postToken(badGrantForm, "https", attackerIP)
			_ = res.Body.Close()
			if res.StatusCode != http.StatusBadRequest {
				t.Fatalf("MCP token failure %d = %d, want 400", i+1, res.StatusCode)
			}
		}
		for range 10 {
			f.ti.Instance.Auth().RecordMCPAuthFailure(attackerIP)
		}
		blocked := postToken(badGrantForm, "https", attackerIP)
		_ = blocked.Body.Close()
		if blocked.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("31st combined auth failure = %d, want 429", blocked.StatusCode)
		}
		if secs, err := strconv.Atoi(blocked.Header.Get("Retry-After")); err != nil || secs < 1 {
			t.Fatalf("Retry-After = %q, want positive integer", blocked.Header.Get("Retry-After"))
		}
		if err := f.ti.Instance.Auth().CheckMCPAuthRateLimit(t.Context(), attackerIP, "mcp"); !errors.Is(err, auth.ErrRateLimited) {
			t.Fatalf("shared /mcp limiter check = %v, want ErrRateLimited", err)
		}

		// Advancing clock past 5 minutes lifts the lockout.
		f.ti.Clock.Advance(auth.MCPAuthFailureWindow + time.Second)
		recovered := postToken(badGrantForm, "https", attackerIP)
		_ = recovered.Body.Close()
		if recovered.StatusCode != http.StatusBadRequest {
			t.Fatalf("post-window recovery = %d, want 400", recovered.StatusCode)
		}
	})

	// Subtest 3: Non-loopback http:// PublicURL rejects plain HTTP MCP token exchanges.
	t.Run("non_loopback_http_public_url_rejected", func(t *testing.T) {
		t.Parallel()
		f := newSingleUserFixture(t, testutil.WithPlainHTTP(), testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL": "http://outpost.example.com",
		}))
		const pub = "http://outpost.example.com"
		enableInstanceAndUserMCP(t, f, map[string]string{"Origin": pub})
		seedRegisteredMCPOAuthClient(t, f.ti, clientID, "Insecure Host Assistant", []string{redirectURI}, []string{"authorization_code", "refresh_token"})

		code, _ := authorizeMCPOAuthCode(t, f.ti, f.aliceCookie, pub, clientID, redirectURI, "mcp", pub+"/mcp", "st-http")
		res, err := f.ti.Client.PostForm(f.ti.URL+auth.OAuthTokenPath, url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {clientID},
			"redirect_uri":  {redirectURI},
			"code":          {code},
			"code_verifier": {oauthVerifier},
		})
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("non-loopback http:// PublicURL MCP /token = %d, want 403", res.StatusCode)
		}
	})
}
