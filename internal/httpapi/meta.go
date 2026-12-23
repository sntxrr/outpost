package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

// OAuthMeta advertises OAuth 2.0 Authorization Code + PKCE endpoints for clients.
type OAuthMeta struct {
	AuthorizationEndpoint string `json:"authorization_endpoint" doc:"OAuth 2.0 PKCE authorization endpoint."`
	TokenEndpoint         string `json:"token_endpoint" doc:"OAuth 2.0 token exchange and refresh endpoint."`
	RevocationEndpoint    string `json:"revocation_endpoint" doc:"OAuth 2.0 token revocation endpoint."`
}

// MetaResponseBody is the payload of unauthenticated GET /api/v1/meta.
type MetaResponseBody struct {
	InstanceName               string    `json:"instance_name" doc:"Human-readable display name of the Instance."`
	ServerVersion              string    `json:"server_version" doc:"Running Outpost server version."`
	APIVersion                 string    `json:"api_version" doc:"Current major HTTP API version."`
	MinClientAPIVersion        string    `json:"min_client_api_version" doc:"Minimum client API version supported by this Instance."`
	MobileProtocolRevision     int       `json:"mobile_protocol_revision" doc:"Current whole-number mobile protocol revision supported by this Instance."`
	MinMobileProtocolRevision  int       `json:"min_mobile_protocol_revision" doc:"Lowest mobile protocol revision this Instance accepts before returning app_too_old."`
	WarnMobileProtocolRevision int       `json:"warn_mobile_protocol_revision" doc:"Mobile protocol revision below which apps show an update-soon warning."`
	DriveProtocolRevision      int       `json:"drive_protocol_revision" doc:"Current whole-number Outpost Drive protocol revision supported by this Instance."`
	MinDriveProtocolRevision   int       `json:"min_drive_protocol_revision" doc:"Lowest Outpost Drive protocol revision this Instance accepts before returning app_too_old."`
	WarnDriveProtocolRevision  int       `json:"warn_drive_protocol_revision" doc:"Outpost Drive protocol revision below which Outpost Drive clients show an update-soon warning."`
	Capabilities               []string  `json:"capabilities" nullable:"false" doc:"Named Instance-level capabilities supported by this server."`
	Initialized                bool      `json:"initialized" doc:"True once initial Admin setup has been completed."`
	LoginModes                 []string  `json:"login_modes" doc:"Enabled login modes (built_in, oidc)."`
	ForgotPasswordEnabled      bool      `json:"forgot_password_enabled" doc:"True when signed-out Users can request a password reset email from /login."`
	RegistrationMode           string    `json:"registration_mode" enum:"invite_only,open" doc:"Instance registration policy (invite_only or open)."`
	OIDC                       OIDCMeta  `json:"oidc" doc:"External OIDC availability and public display metadata."`
	OAuth                      OAuthMeta `json:"oauth" doc:"OAuth 2.0 PKCE discovery endpoints."`
	InsecureHTTPWarning        bool      `json:"insecure_http_warning" doc:"True when OUTPOST_PUBLIC_URL uses http:// on a non-loopback host in Warn mode; always false when HTTPS enforcement is active."`
	SignInRefusedReason        string    `json:"sign_in_refused_reason,omitempty" enum:"https_required,untrusted_proxy,public_url_not_https" doc:"Request-scoped reason sign-in and authenticated requests are refused under HTTPS enforcement; omitted when allowed."`
	HTTPSURL                   string    `json:"https_url,omitempty" doc:"Canonical https:// Instance URL to open when sign-in is refused because this request arrived over plain HTTP."`
}

type OIDCMeta struct {
	Available     bool   `json:"available" doc:"True when the Instance has enabled and configured OIDC sign-in."`
	DisplayName   string `json:"display_name,omitempty" doc:"Provider label displayed by the sign-in UI."`
	StartEndpoint string `json:"start_endpoint,omitempty" doc:"Browser navigation endpoint to begin OIDC sign-in."`
}

type metaOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MetaResponseBody
}

func registerMetaRoute(api huma.API, deps Dependencies) {
	// Explicitly exempt from Enforce-mode HTTPS refusal so browsers and clients
	// can inspect sign_in_refused_reason and https_url before showing sign-in forms.
	huma.Register(api, huma.Operation{
		OperationID: "getMeta",
		Method:      http.MethodGet,
		Path:        "/api/v1/meta",
		Summary:     "Discover Instance metadata and capabilities",
		Description: "Returns unauthenticated Instance version, display name, login modes, OAuth 2.0 PKCE endpoints, insecure HTTP warning state, and request-scoped HTTPS refusal signals.",
		Tags:        []string{"Discovery"},
	}, func(ctx context.Context, _ *struct{}) (*metaOutput, error) {
		cur := deps.Config()
		baseURL := canonicalPublicURL(cur)
		initialized := false
		if deps.IsInitialized != nil {
			initialized = deps.IsInitialized(ctx)
		}
		instanceName := "Outpost"
		insecureWarn := false
		loginModes := []string{"built_in"}
		registrationMode := "invite_only"
		if cur != nil {
			instanceName = cur.InstanceName
			insecureWarn = cur.IsNonLoopbackHTTP() && !cur.HTTPSEnforced()
			loginModes = cur.EnabledLoginModes()
			if !initialized && cur.OIDCEnabled() {
				// External sign-in starts only after first-run setup.
				loginModes = loginModes[:len(loginModes)-1]
			}
			registrationMode = cur.AuthRegistrationMode
		}
		decision := EvaluateHTTPSPolicyContext(ctx, cur)
		signInRefusedReason := decision.RefusedReason
		httpsURL := ""
		if signInRefusedReason == HTTPSRefusedReasonRequired && cur != nil && cur.IsHTTPS() {
			httpsURL = baseURL
		}
		oidcMeta := OIDCMeta{}
		if initialized && cur != nil && cur.OIDCEnabled() {
			oidcMeta = OIDCMeta{Available: true, DisplayName: cur.OIDC.DisplayName, StartEndpoint: baseURL + auth.OIDCStartPath}
		}
		forgotPasswordEnabled := initialized && cur != nil && cur.BuiltInLoginEnabled() &&
			deps.Mailer != nil && deps.Mailer() != nil && deps.Mailer().Configured()
		protoPolicy := mobileProtocolPolicy(deps)
		driveProtoPolicy := driveProtocolPolicy(deps)
		return &metaOutput{
			CacheControl: "no-store",
			Body: MetaResponseBody{
				InstanceName:               instanceName,
				ServerVersion:              version.ServerVersion,
				APIVersion:                 version.APIVersion,
				MinClientAPIVersion:        version.MinClientAPIVersion,
				MobileProtocolRevision:     protoPolicy.Current,
				MinMobileProtocolRevision:  protoPolicy.Min,
				WarnMobileProtocolRevision: protoPolicy.Warn,
				DriveProtocolRevision:      driveProtoPolicy.Current,
				MinDriveProtocolRevision:   driveProtoPolicy.Min,
				WarnDriveProtocolRevision:  driveProtoPolicy.Warn,
				Capabilities:               instanceCapabilities(),
				Initialized:                initialized,
				LoginModes:                 loginModes,
				ForgotPasswordEnabled:      forgotPasswordEnabled,
				OIDC:                       oidcMeta,
				RegistrationMode:           registrationMode,
				OAuth: OAuthMeta{
					AuthorizationEndpoint: baseURL + auth.OAuthAuthorizePath,
					TokenEndpoint:         baseURL + auth.OAuthTokenPath,
					RevocationEndpoint:    baseURL + auth.OAuthRevokePath,
				},
				InsecureHTTPWarning: insecureWarn,
				SignInRefusedReason: signInRefusedReason,
				HTTPSURL:            httpsURL,
			},
		}, nil
	})
}
