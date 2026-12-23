package httpapi

import (
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

// The redirect and form endpoints use chi so they can implement the wire
// formats expected by browsers and OAuth clients. Publish their contracts
// alongside the JSON routes.
func registerAuthProtocolOperations(api huma.API) {
	oas := api.OpenAPI()
	tokenSchema := registerNamedSchema[auth.OAuthTokens](oas.Components.Schemas, "OAuthTokenResponse")
	dcrReqSchema := registerNamedSchema[auth.DCRRegistrationRequest](oas.Components.Schemas, "OAuthDCRRegistrationRequest")
	dcrRespSchema := registerNamedSchema[auth.DCRRegistrationResponse](oas.Components.Schemas, "OAuthDCRRegistrationResponse")
	problemSchema := registerNamedSchema[Problem](oas.Components.Schemas, "Problem")
	oauthErrorSchema := &huma.Schema{
		Type: "object", Required: []string{"error"},
		Properties: map[string]*huma.Schema{
			"error":                        {Type: "string"},
			"error_description":            {Type: "string"},
			"min_mobile_protocol_revision": {Type: "integer"},
			"min_drive_protocol_revision":  {Type: "integer"},
			"revocation_action":            {Type: "string", Enum: []any{"wipe", "lock"}, Description: "Additive Outpost Drive revocation disposition returned on 400 invalid_grant refresh errors when the dead refresh token matches an oauth_drive_revocations record."},
		},
	}
	oauthError := &huma.Response{Description: "OAuth protocol error", Content: map[string]*huma.MediaType{
		"application/json": {Schema: oauthErrorSchema},
	}}
	problem := &huma.Response{Description: "Request rejected", Content: map[string]*huma.MediaType{
		ProblemContentType: {Schema: problemSchema},
	}}
	redirect := &huma.Response{
		Description: "Browser redirect",
		Headers:     map[string]*huma.Header{"Location": {Schema: &huma.Schema{Type: "string"}}},
	}
	oas.AddOperation(&huma.Operation{
		OperationID: "oauthAuthorize", Method: http.MethodGet, Path: auth.OAuthAuthorizePath, Tags: []string{"OAuth"},
		Summary: "Authorize a first-party or MCP public client",
		Parameters: []*huma.Param{
			authQuery("response_type", "Must be code.", true),
			authQuery("client_id", "Registered client ID or allowlisted CIMD metadata URL.", true),
			authQuery("redirect_uri", "Registered or allowlisted callback URI.", true),
			authQuery("code_challenge", "Unpadded base64url SHA-256 digest of the code verifier.", true),
			authQuery("code_challenge_method", "Must be S256.", true),
			authQuery("scope", "Space-separated scopes. Defaults to workspace:read for desktop/mobile apps, drive:read for outpost-drive, or mcp for MCP clients.", false),
			authQuery("resource", "RFC 8707 canonical MCP resource URL for MCP clients.", false),
			authQuery("state", "Client-generated value echoed in the redirect.", false),
			authQuery("device_name", "Optional human-readable device name shown during consent and stored on the sign-in.", false),
			authQuery("device_platform", "Optional client platform identifier (for example ios or android).", false),
			authQuery("app_version", "Optional client app version string.", false),
			authQuery(ParamMobileProtocolRevision, "Integer mobile protocol revision. Required for outpost-mobile (unless supplied via X-Outpost-Mobile-Protocol); optional for desktop, web, and MCP clients.", false),
			authHeader(HeaderMobileProtocolRevision, "Optional integer mobile protocol revision header. Enforced for outpost-mobile when mobile_protocol_revision is omitted.", false),
			authQuery(ParamDriveProtocolRevision, "Integer Outpost Drive protocol revision. Required for outpost-drive (unless supplied via X-Outpost-Drive-Protocol); checked pre-auth when present.", false),
			authHeader(HeaderDriveProtocolRevision, "Optional integer Outpost Drive protocol revision header. Enforced pre-auth when present and required for outpost-drive.", false),
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Legacy server-rendered consent page (superseded by 302 redirect to /oauth/consent).", Content: map[string]*huma.MediaType{"text/html": {Schema: &huma.Schema{Type: "string"}}}},
			"302": redirect, "400": oauthError, "426": oauthError, "429": oauthError, "503": oauthError, "500": oauthError,
		},
	})
	oas.AddOperation(&huma.Operation{
		OperationID: "oauthAuthorizeDecision", Method: http.MethodPost, Path: auth.OAuthAuthorizePath, Tags: []string{"OAuth"},
		Deprecated:  true,
		Summary:     "Approve or deny an OAuth consent request (deprecated; replaced by POST /api/v1/oauth/consent/{id})",
		RequestBody: oauthFormSchema([]string{"approval", "decision"}, "approval", "decision"),
		Responses: map[string]*huma.Response{
			"302": redirect, "400": oauthError, "401": problem, "403": problem, "503": oauthError, "500": oauthError,
		},
	})
	oauthTokenBody := oauthFormSchema([]string{"client_id", "grant_type"},
		"client_id", "grant_type", "code", "redirect_uri", "code_verifier", "refresh_token", "scope", "resource",
		"attempt_id", "device_name", "device_platform", "app_version", ParamMobileProtocolRevision, ParamDriveProtocolRevision)
	maxAttemptIDLen := 128
	oauthTokenBody.Content["application/x-www-form-urlencoded"].Schema.Properties["attempt_id"] = &huma.Schema{
		Type:        "string",
		Description: "Client-generated retry identifier (1-128 ASCII [A-Za-z0-9._:-] characters). Required for outpost-mobile and outpost-drive refresh_token grants to bind the 72-hour retry window.",
		MaxLength:   &maxAttemptIDLen,
	}
	oauthTokenBody.Content["application/x-www-form-urlencoded"].Schema.Properties[ParamMobileProtocolRevision] = &huma.Schema{
		Type:        "string",
		Description: "Integer mobile protocol revision. Required for outpost-mobile (unless supplied via X-Outpost-Mobile-Protocol) and checked before token validation; optional for desktop and MCP clients.",
	}
	oauthTokenBody.Content["application/x-www-form-urlencoded"].Schema.Properties[ParamDriveProtocolRevision] = &huma.Schema{
		Type:        "string",
		Description: "Integer Outpost Drive protocol revision. Required for outpost-drive (unless supplied via X-Outpost-Drive-Protocol) and checked before token validation.",
	}
	oas.AddOperation(&huma.Operation{
		OperationID: "oauthToken", Method: http.MethodPost, Path: auth.OAuthTokenPath, Tags: []string{"OAuth"},
		Summary: "Exchange an authorization code or rotate a refresh token",
		Parameters: []*huma.Param{
			authHeader(HeaderMobileProtocolRevision, "Integer mobile protocol revision header. Enforced for outpost-mobile before token validation (unless supplied via mobile_protocol_revision); optional for desktop and MCP clients.", false),
			authHeader(HeaderDriveProtocolRevision, "Integer Outpost Drive protocol revision header. Enforced pre-auth when present and required for outpost-drive before token validation (unless supplied via drive_protocol_revision).", false),
		},
		RequestBody: oauthTokenBody,
		Responses: map[string]*huma.Response{
			"200": {Description: "Issued tokens", Content: map[string]*huma.MediaType{"application/json": {Schema: tokenSchema}}},
			"400": oauthError, "426": oauthError, "503": oauthError, "500": oauthError,
		},
	})
	oas.AddOperation(&huma.Operation{
		OperationID: "oauthRevoke", Method: http.MethodPost, Path: auth.OAuthRevokePath, Tags: []string{"OAuth"},
		Summary:     "Revoke an OAuth token family",
		RequestBody: oauthFormSchema([]string{"client_id", "token"}, "client_id", "token", "token_type_hint"),
		Responses:   map[string]*huma.Response{"200": {Description: "Token revoked or already invalid"}, "400": oauthError, "503": oauthError, "500": oauthError},
	})
	oas.AddOperation(&huma.Operation{
		OperationID: "oauthRegister", Method: http.MethodPost, Path: auth.OAuthRegisterPath, Tags: []string{"OAuth"},
		Summary:  "Dynamically register a public PKCE MCP client (RFC 7591, allowlisted)",
		Security: []map[string][]string{},
		RequestBody: &huma.RequestBody{
			Required: true,
			Content: map[string]*huma.MediaType{
				"application/json": {Schema: dcrReqSchema},
			},
		},
		Responses: map[string]*huma.Response{
			"201": {Description: "Registered public MCP client", Content: map[string]*huma.MediaType{"application/json": {Schema: dcrRespSchema}}},
			"400": oauthError,
			"403": oauthError,
			"404": problem,
			"429": oauthError,
			"503": oauthError,
			"500": oauthError,
		},
	})
	oas.AddOperation(&huma.Operation{
		OperationID: "startOIDCLogin", Method: http.MethodGet, Path: auth.OIDCStartPath, Tags: []string{"Auth"},
		Summary:    "Start external OIDC sign-in",
		Parameters: []*huma.Param{authQuery("next", "Same-origin path to resume on success.", false)},
		Responses:  map[string]*huma.Response{"302": redirect, "400": problem, "403": problem, "422": problem, "500": problem, "502": problem, "503": problem},
	})
	oas.AddOperation(&huma.Operation{
		OperationID: "completeOIDCFlow", Method: http.MethodGet, Path: auth.OIDCCallbackPath, Tags: []string{"Auth"},
		Summary: "Complete the provider sign-in, link, or re-authentication flow",
		Parameters: []*huma.Param{
			authQuery("state", "Provider-echoed browser flow state.", true),
			authQuery("code", "Provider-issued authorization code.", false),
			authQuery("error", "Provider error returned in place of code.", false),
		},
		Responses: map[string]*huma.Response{"302": redirect, "400": problem, "401": problem, "403": problem, "409": problem, "500": problem, "502": problem, "503": problem},
	})
}

func authQuery(name, description string, required bool) *huma.Param {
	return &huma.Param{Name: name, In: "query", Required: required, Description: description, Schema: &huma.Schema{Type: "string"}}
}

func authHeader(name, description string, required bool) *huma.Param {
	return &huma.Param{Name: name, In: "header", Required: required, Description: description, Schema: &huma.Schema{Type: "string"}}
}

func oauthFormSchema(required []string, fields ...string) *huma.RequestBody {
	properties := make(map[string]*huma.Schema, len(fields))
	for _, name := range fields {
		properties[name] = &huma.Schema{Type: "string"}
	}
	return &huma.RequestBody{
		Required: true,
		Content: map[string]*huma.MediaType{
			"application/x-www-form-urlencoded": {Schema: &huma.Schema{
				Type: "object", Required: required, Properties: properties,
			}},
		},
	}
}
