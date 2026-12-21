package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

// UserProfileResponse is the public-safe representation of an Outpost User.
type UserProfileResponse struct {
	ID              string     `json:"id" doc:"Type-prefixed UUIDv7 User identifier (usr_...)."`
	WorkspaceID     string     `json:"workspace_id" doc:"Auth-derived Workspace identifier."`
	Email           string     `json:"email" doc:"User email address."`
	Username        string     `json:"username" doc:"User username."`
	DisplayName     string     `json:"display_name" doc:"User display name."`
	IsAdmin         bool       `json:"is_admin" doc:"True if this User holds Admin privileges."`
	Status          string     `json:"status" enum:"active,suspended" doc:"User status."`
	TOTPEnabled     bool       `json:"totp_enabled" doc:"True if TOTP MFA is active for this User."`
	StepUpExpiresAt *time.Time `json:"step_up_expires_at,omitempty" doc:"UTC RFC 3339 timestamp when current 15-minute step-up re-authentication expires."`
	PhotoETag       string     `json:"photo_etag,omitempty" doc:"Tag of the User's profile photo, present only when a photo is set. It changes with every new photo: read the photo at /api/v1/me/photo?v=<photo_etag>."`
	CreatedAt       time.Time  `json:"created_at" doc:"Creation timestamp (UTC RFC 3339)."`
	UpdatedAt       time.Time  `json:"updated_at" doc:"Last update timestamp (UTC RFC 3339)."`
}

// SessionResponse represents an active revocable web session for a User.
type SessionResponse struct {
	ID                string     `json:"id" doc:"Type-prefixed UUIDv7 session identifier (ses_...)."`
	UserAgent         string     `json:"user_agent" doc:"Recorded client User-Agent."`
	ClientIP          string     `json:"client_ip" doc:"Recorded trusted client IP."`
	CreatedAt         time.Time  `json:"created_at" doc:"Session creation timestamp (UTC RFC 3339)."`
	LastSeenAt        time.Time  `json:"last_seen_at" doc:"Last observed activity timestamp (UTC RFC 3339)."`
	IdleExpiresAt     time.Time  `json:"idle_expires_at" doc:"Sliding idle expiration timestamp (UTC RFC 3339)."`
	AbsoluteExpiresAt time.Time  `json:"absolute_expires_at" doc:"Absolute maximum expiration timestamp (UTC RFC 3339)."`
	StepUpAt          *time.Time `json:"step_up_at,omitempty" doc:"Most recent step-up re-authentication timestamp (UTC RFC 3339)."`
	Current           bool       `json:"current" doc:"True when this session is the caller's active session."`
}

// SecurityActivityResponse represents a single read-only entry in a User's own security activity log.
type SecurityActivityResponse struct {
	ID         string          `json:"id" doc:"Type-prefixed UUIDv7 audit log identifier (aud_...)."`
	ActorType  string          `json:"actor_type" doc:"Actor category (user, cli, env, anonymous)."`
	ActorID    string          `json:"actor_id" doc:"Actor identifier."`
	Action     string          `json:"action" doc:"Security event action name."`
	TargetType *string         `json:"target_type,omitempty" doc:"Optional target resource kind."`
	TargetID   *string         `json:"target_id,omitempty" doc:"Optional target resource identifier."`
	ClientIP   *string         `json:"client_ip,omitempty" doc:"Trusted client IP observed when the event occurred."`
	Metadata   json.RawMessage `json:"metadata" doc:"Redacted structured event metadata."`
	CreatedAt  time.Time       `json:"created_at" doc:"Event timestamp (UTC RFC 3339)."`
}

type setupRequestBody struct {
	Email        string `json:"email" doc:"First Admin email address."`
	Username     string `json:"username,omitempty" doc:"Optional username (defaults to sanitized email local-part)."`
	DisplayName  string `json:"display_name,omitempty" doc:"Optional display name."`
	Password     string `json:"password" doc:"Initial Admin password (minimum 8 characters)."`
	InstanceName string `json:"instance_name,omitempty" doc:"Optional Instance display name (ignored if locked by config)."`
	Next         string `json:"next,omitempty" doc:"Optional same-origin relative redirect path."`
}

type setupInput struct {
	Next string `query:"next" required:"false" doc:"Optional same-origin relative redirect path."`
	Body setupRequestBody
}

type setupResponseBody struct {
	User       UserProfileResponse `json:"user"`
	Session    *SessionResponse    `json:"session,omitempty"`
	RedirectTo string              `json:"redirect_to" doc:"Validated same-origin relative redirect path."`
}

type setupOutput struct {
	SetCookie []string `header:"Set-Cookie"`
	Body      setupResponseBody
}

type loginRequestBody struct {
	Identifier   string `json:"identifier" doc:"Email address or username."`
	Password     string `json:"password" doc:"User password."`
	TOTPCode     string `json:"totp_code,omitempty" doc:"Optional 6-digit TOTP code for single-step MFA login."`
	RecoveryCode string `json:"recovery_code,omitempty" doc:"Optional single-use recovery code for MFA login."`
	Next         string `json:"next,omitempty" doc:"Optional same-origin relative redirect path."`
}

type loginInput struct {
	Next string `query:"next" required:"false" doc:"Optional same-origin relative redirect path."`
	Body loginRequestBody
}

type loginResponseBody struct {
	MFARequired  bool                 `json:"mfa_required" doc:"True when a second-factor TOTP/recovery code challenge is required."`
	MFAToken     string               `json:"mfa_token,omitempty" doc:"Short-lived challenge token to submit to POST /api/v1/auth/login/totp."`
	MFAExpiresAt *time.Time           `json:"mfa_expires_at,omitempty" doc:"Expiration timestamp for mfa_token (UTC RFC 3339)."`
	User         *UserProfileResponse `json:"user,omitempty"`
	Session      *SessionResponse     `json:"session,omitempty"`
	RedirectTo   string               `json:"redirect_to" doc:"Validated same-origin relative redirect path."`
}

type loginOutput struct {
	SetCookie []string `header:"Set-Cookie"`
	Body      loginResponseBody
}

type completeMFARequestBody struct {
	MFAToken     string `json:"mfa_token" doc:"Challenge token returned by POST /api/v1/auth/login."`
	Code         string `json:"code,omitempty" doc:"6-digit single-use TOTP verification code."`
	RecoveryCode string `json:"recovery_code,omitempty" doc:"Single-use recovery code."`
	Next         string `json:"next,omitempty" doc:"Optional same-origin relative redirect path."`
}

type completeMFAInput struct {
	Next string `query:"next" required:"false" doc:"Optional same-origin relative redirect path."`
	Body completeMFARequestBody
}

type logoutOutput struct {
	Status         int
	SetCookie      []string `header:"Set-Cookie"`
	Location       string   `header:"Location"`
	CacheControl   string   `header:"Cache-Control"`
	ReferrerPolicy string   `header:"Referrer-Policy"`
}

type stepUpRequestBody struct {
	MasterKeyDownload bool   `json:"master_key_download,omitempty" doc:"Authorize download of the pending generated Master Key after verification over HTTPS."`
	Password          string `json:"password" doc:"Current User password."`
	TOTPCode          string `json:"totp_code,omitempty" doc:"6-digit TOTP code (required when TOTP MFA is enabled)."`
	RecoveryCode      string `json:"recovery_code,omitempty" doc:"Single-use recovery code (alternative when TOTP MFA is enabled)."`
}

type stepUpInput struct {
	Body stepUpRequestBody
}

type stepUpResponseBody struct {
	StepUpAt        time.Time `json:"step_up_at" doc:"Timestamp of the fresh step-up authentication (UTC RFC 3339)."`
	StepUpExpiresAt time.Time `json:"step_up_expires_at" doc:"Timestamp when the 15-minute step-up window expires (UTC RFC 3339)."`
}

type stepUpOutput struct {
	Body stepUpResponseBody
}

type getMeOutput struct {
	Body UserProfileResponse
}

type cursorPageInput struct {
	Cursor string `query:"cursor" required:"false" doc:"Opaque base64url pagination cursor returned as next_cursor by the previous page."`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200" doc:"Maximum items per page (default 50, max 200)."`
}

type listSessionsOutput struct {
	Body pagination.Page[SessionResponse]
}

type revokeSessionInput struct {
	ID string `path:"id" doc:"Type-prefixed session identifier (ses_...)."`
}

type listSecurityActivityOutput struct {
	Body pagination.Page[SecurityActivityResponse]
}

type changePasswordRequestBody struct {
	CurrentPassword      string `json:"current_password" doc:"Current User password."`
	NewPassword          string `json:"new_password" doc:"New password (minimum 8 characters)."`
	RevokeOtherSessions  bool   `json:"revoke_other_sessions,omitempty" doc:"When true, revokes all other active web sessions for this User."`
	RevokeMCPConnections bool   `json:"revoke_mcp_connections,omitempty" doc:"When true, revokes all active OAuth MCP Connections for this User."`
}

type changePasswordInput struct {
	Body changePasswordRequestBody
}

type totpEnrollResponseBody struct {
	Secret     string `json:"secret" doc:"Base32-encoded TOTP secret for manual authenticator entry."`
	OTPAuthURI string `json:"otpauth_uri" doc:"otpauth://totp/... URI for QR code provisioning."`
}

type totpEnrollOutput struct {
	Body totpEnrollResponseBody
}

type totpConfirmRequestBody struct {
	Code string `json:"code" doc:"6-digit TOTP verification code generated by the authenticator app."`
}

type totpConfirmInput struct {
	Body totpConfirmRequestBody
}

type totpConfirmResponseBody struct {
	Enabled       bool     `json:"enabled" doc:"True once TOTP MFA is enabled."`
	RecoveryCodes []string `json:"recovery_codes" doc:"Single-use recovery codes shown once."`
}

type totpConfirmOutput struct {
	Body totpConfirmResponseBody
}

type recoveryCodesResponseBody struct {
	RecoveryCodes []string `json:"recovery_codes" doc:"Newly generated single-use recovery codes shown once."`
}

type recoveryCodesOutput struct {
	Body recoveryCodesResponseBody
}

func registerAuthRoutes(api huma.API, authedAPI huma.API, stepUpAPI huma.API, deps Dependencies) {
	httpsAPI := newHTTPSEnforcedGroup(api, deps.Config)

	resolveAuth := func(ctx context.Context) (*auth.Service, error) {
		if deps.Auth != nil {
			if svc := deps.Auth(); svc != nil {
				return svc, nil
			}
		}
		p := NewProblem(http.StatusServiceUnavailable, "service_unavailable", "authentication service unavailable")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return nil, p
	}

	huma.Register(httpsAPI, huma.Operation{
		OperationID:   "setupInstance",
		Method:        http.MethodPost,
		Path:          "/api/v1/auth/setup",
		DefaultStatus: http.StatusCreated,
		Summary:       "Complete one-time first-run Admin setup",
		Description:   "Transactionally creates the first Admin User and permanently disables /setup. Concurrent requests produce at most one Admin; subsequent calls return 409 already_initialized.",
		Tags:          []string{"Auth"},
	}, func(ctx context.Context, input *setupInput) (*setupOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		nextTarget, err := pickAndValidateNext(input.Next, input.Body.Next)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		ci := ClientInfoFromContext(ctx)
		res, err := svc.SetupFirstAdmin(ctx, auth.SetupInput{
			Email:         input.Body.Email,
			Username:      input.Body.Username,
			DisplayName:   input.Body.DisplayName,
			Password:      input.Body.Password,
			InstanceName:  input.Body.InstanceName,
			Next:          nextTarget,
			Source:        "web",
			ClientIP:      ci.IP,
			UserAgent:     ci.UserAgent,
			CreateSession: true,
		})
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}

		out := &setupOutput{
			Body: setupResponseBody{
				User:       toUserProfile(res.User, stepUpExpiryFromSession(res.Session)),
				RedirectTo: res.RedirectTo,
			},
		}
		if res.Session != nil {
			s := toSessionResponse(*res.Session)
			out.Body.Session = &s
			out.SetCookie = []string{buildSessionCookie(auth.UseSecureCookiesContext(ctx, deps.Config()), deps.Clock, res.SessionToken, res.SessionExpires).String()}
		}
		return out, nil
	})

	huma.Register(httpsAPI, huma.Operation{
		OperationID: "login",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/login",
		Summary:     "Sign in with email or username and password",
		Description: "Authenticates a User via Argon2id with failed-login burst rate limiting (429 rate_limited). When TOTP MFA is enabled and no inline code is supplied, returns an mfa_token challenge.",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, input *loginInput) (*loginOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		nextTarget, err := pickAndValidateNext(input.Next, input.Body.Next)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		ci := ClientInfoFromContext(ctx)
		res, err := svc.Login(ctx, auth.LoginInput{
			Identifier:   input.Body.Identifier,
			Password:     input.Body.Password,
			TOTPCode:     input.Body.TOTPCode,
			RecoveryCode: input.Body.RecoveryCode,
			Next:         nextTarget,
			ClientIP:     ci.IP,
			UserAgent:    ci.UserAgent,
		})
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return buildLoginOutput(ctx, deps, svc, res), nil
	})

	huma.Register(httpsAPI, huma.Operation{
		OperationID: "completeMFALogin",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/login/totp",
		Summary:     "Complete TOTP or recovery-code MFA login",
		Description: "Verifies a single-use 6-digit TOTP code or single-use recovery code against an mfa_token challenge and issues a web session cookie.",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, input *completeMFAInput) (*loginOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		var nextTarget string
		if input.Next != "" || input.Body.Next != "" {
			nextTarget, err = pickAndValidateNext(input.Next, input.Body.Next)
			if err != nil {
				return nil, mapAuthError(ctx, deps.Logger, err)
			}
		}
		ci := ClientInfoFromContext(ctx)
		res, err := svc.CompleteMFALogin(ctx, auth.CompleteMFAInput{
			MFAToken:     input.Body.MFAToken,
			TOTPCode:     input.Body.Code,
			RecoveryCode: input.Body.RecoveryCode,
			Next:         nextTarget,
			ClientIP:     ci.IP,
			UserAgent:    ci.UserAgent,
		})
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return buildLoginOutput(ctx, deps, svc, res), nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID:   "logout",
		Method:        http.MethodPost,
		Path:          "/api/v1/auth/logout",
		DefaultStatus: http.StatusNoContent,
		Responses: map[string]*huma.Response{
			"303": {Description: "Local logout completed. Continue to the provider's end-session endpoint.",
				Headers: map[string]*huma.Header{"Location": {Schema: &huma.Schema{Type: "string"}}}},
		},
		Summary:     "Sign out and revoke the current credentials",
		Description: "Revokes the current web session or OAuth token family and disconnects its SSE streams. OIDC browser sessions may return a provider sign-out URL in Location.",
		Tags:        []string{"Auth"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, _ *struct{}) (*logoutOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		ci := ClientInfoFromContext(ctx)
		if principal.AuthKind == authctx.AuthKindOAuthBearer {
			if err := svc.LogoutOAuth(ctx, principal, ci.IP); err != nil {
				return nil, mapAuthError(ctx, deps.Logger, err)
			}
			return &logoutOutput{Status: http.StatusNoContent, CacheControl: "no-store"}, nil
		}
		location := svc.OIDCLogoutURL(ctx, principal.TokenID)
		if principal.AuthKind == authctx.AuthKindSession && principal.TokenID != "" {
			if err := svc.Logout(ctx, principal.UserID, principal.WorkspaceID, principal.TokenID, ci.IP); err != nil {
				return nil, mapAuthError(ctx, deps.Logger, err)
			}
		}
		status := http.StatusNoContent
		if location != "" {
			status = http.StatusSeeOther
		}
		return &logoutOutput{
			Status:    status,
			SetCookie: buildClearSessionCookieHeaders(auth.UseSecureCookiesContext(ctx, deps.Config())),
			Location:  location, CacheControl: "no-store", ReferrerPolicy: "no-referrer",
		}, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID: "stepUpAuth",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/step-up",
		Summary:     "Re-authenticate to refresh the 15-minute step-up window",
		Description: "Verifies the User's current password (and TOTP/recovery code if MFA is enabled) to unlock step-up-gated security mutations for 15 minutes.",
		Tags:        []string{"Auth"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, input *stepUpInput) (*stepUpOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		ci := ClientInfoFromContext(ctx)
		if input.Body.MasterKeyDownload {
			if err := requireMasterKeyHTTPS(ctx); err != nil {
				return nil, err
			}
			if err := svc.CheckMasterKeyBackup(ctx, principal); err != nil {
				return nil, mapAuthError(ctx, deps.Logger, err)
			}
		}
		res, err := svc.StepUp(ctx, auth.StepUpInput{
			UserID:       principal.UserID,
			WorkspaceID:  principal.WorkspaceID,
			SessionID:    principal.TokenID,
			Password:     input.Body.Password,
			TOTPCode:     input.Body.TOTPCode,
			RecoveryCode: input.Body.RecoveryCode,
			ClientIP:     ci.IP,
		})
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		if input.Body.MasterKeyDownload {
			svc.GrantMasterKeyDownload(principal, res.StepUpExpiresAt)
		}
		return &stepUpOutput{
			Body: stepUpResponseBody{
				StepUpAt:        res.StepUpAt,
				StepUpExpiresAt: res.StepUpExpiresAt,
			},
		}, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID: "getMe",
		Method:      http.MethodGet,
		Path:        "/api/v1/me",
		Summary:     "Get the authenticated User's profile",
		Description: "Returns profile, Admin flag, TOTP status, and step-up expiration for the authenticated User.",
		Tags:        []string{"Me"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, _ *struct{}) (*getMeOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		user, err := svc.GetUser(ctx, principal.UserID)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		profile, err := userProfile(ctx, deps, svc, *user, svc.StepUpExpiresAt(principal))
		if err != nil {
			return nil, err
		}
		return &getMeOutput{Body: profile}, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID: "listMySessions",
		Method:      http.MethodGet,
		Path:        "/api/v1/me/sessions",
		Summary:     "List active web sessions for the authenticated User",
		Description: "Returns opaque keyset-paginated active web sessions belonging exclusively to the authenticated User.",
		Tags:        []string{"Security"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, input *cursorPageInput) (*listSessionsOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListSessions(ctx, principal.UserID, principal.TokenID, input.Cursor, input.Limit)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		items := make([]SessionResponse, 0, len(page.Items))
		for _, s := range page.Items {
			items = append(items, toSessionResponse(s))
		}
		return &listSessionsOutput{
			Body: pagination.Page[SessionResponse]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID:   "revokeMySession",
		Method:        http.MethodDelete,
		Path:          "/api/v1/me/sessions/{id}",
		DefaultStatus: http.StatusNoContent,
		Summary:       "Revoke one of the authenticated User's active web sessions",
		Description:   "Revokes the specified web session and disconnects any SSE streams bound to it. Unknown or cross-User session IDs return 404.",
		Tags:          []string{"Security"},
		Security:      authenticatedSecurity,
	}, func(ctx context.Context, input *revokeSessionInput) (*struct{}, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		ci := ClientInfoFromContext(ctx)
		if err := svc.RevokeSession(ctx, principal.UserID, principal.WorkspaceID, input.ID, ci.IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID: "listMySecurityActivity",
		Method:      http.MethodGet,
		Path:        "/api/v1/me/security/activity",
		Summary:     "List the authenticated User's own security activity",
		Description: "Returns an opaque keyset-paginated read-only feed of the authenticated User's own login, session, password, TOTP, and App Password events from audit_logs.",
		Tags:        []string{"Security"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, input *cursorPageInput) (*listSecurityActivityOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListSecurityActivity(ctx, principal.WorkspaceID, input.Cursor, input.Limit)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		items := make([]SecurityActivityResponse, 0, len(page.Items))
		for _, it := range page.Items {
			items = append(items, SecurityActivityResponse{
				ID:         it.ID,
				ActorType:  it.ActorType,
				ActorID:    it.ActorID,
				Action:     it.Action,
				TargetType: it.TargetType,
				TargetID:   it.TargetID,
				ClientIP:   it.ClientIP,
				Metadata:   it.Metadata,
				CreatedAt:  it.CreatedAt,
			})
		}
		return &listSecurityActivityOutput{
			Body: pagination.Page[SecurityActivityResponse]{
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})

	// Step-up-gated security mutations (require fresh auth within 15 minutes).
	huma.Register(stepUpAPI, huma.Operation{
		OperationID:   "changeMyPassword",
		Method:        http.MethodPost,
		Path:          "/api/v1/me/security/password",
		DefaultStatus: http.StatusNoContent,
		Summary:       "Change the authenticated User's password",
		Description:   "Changes the User's Argon2id password hash. Requires step-up re-authentication within the last 15 minutes (403 step_up_required otherwise).",
		Tags:          []string{"Security"},
		Security:      authenticatedSecurity,
	}, func(ctx context.Context, input *changePasswordInput) (*struct{}, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, _ := authctx.FromContext(ctx)
		ci := ClientInfoFromContext(ctx)
		if err := svc.ChangePassword(ctx, auth.ChangePasswordInput{
			UserID:               principal.UserID,
			WorkspaceID:          principal.WorkspaceID,
			SessionID:            principal.TokenID,
			CurrentPassword:      input.Body.CurrentPassword,
			NewPassword:          input.Body.NewPassword,
			RevokeOtherSessions:  input.Body.RevokeOtherSessions,
			RevokeMCPConnections: input.Body.RevokeMCPConnections,
			ClientIP:             ci.IP,
		}); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	huma.Register(stepUpAPI, huma.Operation{
		OperationID: "enrollTOTP",
		Method:      http.MethodPost,
		Path:        "/api/v1/me/security/totp/enroll",
		Summary:     "Begin TOTP MFA enrollment",
		Description: "Generates a pending encrypted TOTP secret and otpauth URI. Requires step-up re-authentication within the last 15 minutes.",
		Tags:        []string{"Security"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, _ *struct{}) (*totpEnrollOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, _ := authctx.FromContext(ctx)
		res, err := svc.EnrollTOTP(ctx, principal.UserID)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &totpEnrollOutput{
			Body: totpEnrollResponseBody{
				Secret:     res.Secret,
				OTPAuthURI: res.OTPAuthURI,
			},
		}, nil
	})

	huma.Register(stepUpAPI, huma.Operation{
		OperationID: "confirmTOTP",
		Method:      http.MethodPost,
		Path:        "/api/v1/me/security/totp/confirm",
		Summary:     "Confirm and activate TOTP MFA enrollment",
		Description: "Verifies a 6-digit TOTP code against the pending enrollment secret, enables TOTP MFA, consumes the time step, and returns single-use recovery codes once. Requires step-up re-authentication.",
		Tags:        []string{"Security"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, input *totpConfirmInput) (*totpConfirmOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, _ := authctx.FromContext(ctx)
		ci := ClientInfoFromContext(ctx)
		codes, err := svc.ConfirmTOTP(ctx, principal.UserID, principal.WorkspaceID, input.Body.Code, ci.IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &totpConfirmOutput{
			Body: totpConfirmResponseBody{
				Enabled:       true,
				RecoveryCodes: codes,
			},
		}, nil
	})

	huma.Register(stepUpAPI, huma.Operation{
		OperationID:   "disableTOTP",
		Method:        http.MethodDelete,
		Path:          "/api/v1/me/security/totp",
		DefaultStatus: http.StatusNoContent,
		Summary:       "Disable TOTP MFA for the authenticated User",
		Description:   "Disables TOTP MFA and removes stored secrets and recovery codes. Requires step-up re-authentication within the last 15 minutes.",
		Tags:          []string{"Security"},
		Security:      authenticatedSecurity,
	}, func(ctx context.Context, _ *struct{}) (*struct{}, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, _ := authctx.FromContext(ctx)
		ci := ClientInfoFromContext(ctx)
		if err := svc.DisableTOTP(ctx, principal.UserID, principal.WorkspaceID, ci.IP); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	huma.Register(stepUpAPI, huma.Operation{
		OperationID: "regenerateTOTPRecoveryCodes",
		Method:      http.MethodPost,
		Path:        "/api/v1/me/security/totp/recovery-codes/regenerate",
		Summary:     "Regenerate single-use TOTP recovery codes",
		Description: "Replaces all existing recovery codes with a fresh single-use set shown once. Requires step-up re-authentication within the last 15 minutes.",
		Tags:        []string{"Security"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, _ *struct{}) (*recoveryCodesOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, _ := authctx.FromContext(ctx)
		ci := ClientInfoFromContext(ctx)
		codes, err := svc.RegenerateRecoveryCodes(ctx, principal.UserID, principal.WorkspaceID, ci.IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return &recoveryCodesOutput{
			Body: recoveryCodesResponseBody{RecoveryCodes: codes},
		}, nil
	})
}

func requirePrincipal(ctx context.Context) (*authctx.Principal, error) {
	return httpx.RequirePrincipal(ctx)
}

func pickAndValidateNext(queryNext, bodyNext string) (string, error) {
	if queryNext != "" {
		if _, err := auth.ValidateNextRedirect(queryNext); err != nil {
			return "", err
		}
	}
	if bodyNext != "" {
		return auth.ValidateNextRedirect(bodyNext)
	}
	return auth.ValidateNextRedirect(queryNext)
}

func buildLoginOutput(ctx context.Context, deps Dependencies, svc *auth.Service, res *auth.LoginResult) *loginOutput {
	out := &loginOutput{
		Body: loginResponseBody{
			MFARequired: res.MFARequired,
			RedirectTo:  res.RedirectTo,
		},
	}
	if res.MFARequired {
		out.Body.MFAToken = res.MFAToken
		exp := res.MFAExpiresAt
		out.Body.MFAExpiresAt = &exp
		return out
	}
	if res.User != nil {
		u := toUserProfile(*res.User, stepUpExpiryFromSession(res.Session))
		// The sign-in is already committed, and with MFA a recovery code may
		// be spent. A failed photo lookup must not turn it into an error: the
		// client reads the tag from GET /api/v1/me instead.
		if etag, err := svc.ProfilePhotoETag(ctx, res.User.ID); err != nil {
			if deps.Logger != nil {
				deps.Logger.WarnContext(ctx, "sign-in answered without the profile photo tag", "error", err)
			}
		} else {
			u.PhotoETag = etag
		}
		out.Body.User = &u
	}
	if res.Session != nil {
		s := toSessionResponse(*res.Session)
		out.Body.Session = &s
		out.SetCookie = []string{buildSessionCookie(auth.UseSecureCookiesContext(ctx, deps.Config()), deps.Clock, res.SessionToken, res.SessionExpires).String()}
	}
	return out
}

func buildSessionCookie(secure bool, clk clock.Clock, rawToken string, expiresAt time.Time) *http.Cookie {
	if clk == nil {
		clk = clock.RealClock{}
	}
	maxAge := int(expiresAt.Sub(clk.Now().UTC()).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	return &http.Cookie{
		Name:     auth.SessionCookieNameForHTTPS(secure),
		Value:    rawToken,
		Path:     "/",
		Domain:   "",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
		Expires:  expiresAt.UTC(),
		MaxAge:   maxAge,
	}
}

func buildClearCookie(name string, secure bool) *http.Cookie {
	return &http.Cookie{
		Name:     name,
		Value:    "",
		Path:     "/",
		Domain:   "",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
		Expires:  time.Unix(0, 0).UTC(),
		MaxAge:   -1,
	}
}

func buildClearSessionCookies(secure bool) []*http.Cookie {
	if secure {
		return []*http.Cookie{
			buildClearCookie(auth.HostSessionCookieName, true),
			buildClearCookie(auth.SessionCookieName, true),
		}
	}
	return []*http.Cookie{
		buildClearCookie(auth.SessionCookieName, false),
	}
}

func buildClearSessionCookieHeaders(secure bool) []string {
	cookies := buildClearSessionCookies(secure)
	headers := make([]string, len(cookies))
	for i, c := range cookies {
		headers[i] = c.String()
	}
	return headers
}

// userProfile is the User's own profile, with the tag of their profile photo
// when one is set. The tag stays out of auth.User so Admin responses, which
// are built from it, never mention another User's photo.
func userProfile(ctx context.Context, deps Dependencies, svc *auth.Service, u auth.User, stepUpExp *time.Time) (UserProfileResponse, error) {
	profile := toUserProfile(u, stepUpExp)
	etag, err := svc.ProfilePhotoETag(ctx, u.ID)
	if err != nil {
		return profile, mapAuthError(ctx, deps.Logger, err)
	}
	profile.PhotoETag = etag
	return profile, nil
}

func toUserProfile(u auth.User, stepUpExp *time.Time) UserProfileResponse {
	return UserProfileResponse{
		ID:              u.ID,
		WorkspaceID:     u.WorkspaceID,
		Email:           u.Email,
		Username:        u.Username,
		DisplayName:     u.DisplayName,
		IsAdmin:         u.IsAdmin,
		Status:          u.Status,
		TOTPEnabled:     u.TOTPEnabled,
		StepUpExpiresAt: stepUpExp,
		CreatedAt:       u.CreatedAt,
		UpdatedAt:       u.UpdatedAt,
	}
}

func toSessionResponse(s auth.Session) SessionResponse {
	return SessionResponse{
		ID:                s.ID,
		UserAgent:         s.UserAgent,
		ClientIP:          s.ClientIP,
		CreatedAt:         s.CreatedAt,
		LastSeenAt:        s.LastSeenAt,
		IdleExpiresAt:     s.IdleExpiresAt,
		AbsoluteExpiresAt: s.AbsoluteExpiresAt,
		StepUpAt:          s.StepUpAt,
		Current:           s.Current,
	}
}

func stepUpExpiryFromSession(s *auth.Session) *time.Time {
	if s == nil || s.StepUpAt == nil {
		return nil
	}
	exp := s.StepUpAt.UTC().Add(auth.StepUpWindow)
	return &exp
}

func mapAuthError(ctx context.Context, logger *slog.Logger, err error) *Problem {
	reqID := logging.RequestIDFromContext(ctx)

	var rlErr *auth.RateLimitedError
	if errors.As(err, &rlErr) {
		sec := int(rlErr.RetryAfter.Seconds())
		if sec < 1 {
			sec = 1
		}
		p := NewProblem(http.StatusTooManyRequests, "rate_limited", rlErr.Error()).
			WithHeader("Retry-After", strconv.Itoa(sec)).
			WithExtension("retry_after_seconds", sec)
		p.RequestID = reqID
		return p
	}

	var userMCPDisableErr *auth.UserMCPDisableConfirmationError
	var p *Problem
	switch {
	case errors.As(err, &userMCPDisableErr):
		p = NewProblem(http.StatusConflict, "mcp_disable_confirmation_required", userMCPDisableErr.Error()).
			WithExtension("active_connections", userMCPDisableErr.ActiveConnections).
			WithExtension("active_access_tokens", userMCPDisableErr.ActiveAccessTokens)
	case errors.Is(err, auth.ErrMCPDisabled):
		p = NewProblem(http.StatusForbidden, "mcp_disabled", err.Error())
	case errors.Is(err, auth.ErrMCPUserDisabled):
		p = NewProblem(http.StatusForbidden, "mcp_user_disabled", err.Error())
	case errors.Is(err, auth.ErrMCPAccessTokensDisabled):
		p = NewProblem(http.StatusForbidden, "mcp_access_tokens_disabled", err.Error())
	case errors.Is(err, auth.ErrMCPPermissionDenied):
		p = NewProblem(http.StatusForbidden, "mcp_permission_denied", err.Error())
	case errors.Is(err, auth.ErrMCPAdminCeilingEmpty):
		p = NewProblem(http.StatusForbidden, "mcp_admin_ceiling_empty", err.Error())
	case errors.Is(err, auth.ErrMCPNoPermissionsSelected):
		p = NewProblem(http.StatusUnprocessableEntity, "mcp_no_permissions_selected", err.Error())
	case errors.Is(err, auth.ErrOAuthClient):
		p = NewProblem(http.StatusBadRequest, "invalid_client", err.Error())
	case errors.Is(err, auth.ErrOAuthRedirect):
		p = NewProblem(http.StatusBadRequest, "invalid_redirect_uri", err.Error())
	case errors.Is(err, auth.ErrOAuthScope):
		p = NewProblem(http.StatusBadRequest, "invalid_scope", err.Error())
	case errors.Is(err, authctx.ErrUnauthenticated):
		p = NewProblem(http.StatusUnauthorized, "unauthenticated", err.Error())
	case errors.Is(err, auth.ErrAdminRequired):
		p = NewProblem(http.StatusForbidden, "admin_required", err.Error())
	case errors.Is(err, auth.ErrMasterKeyBackupUnavailable):
		return NewProblem(http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, auth.ErrStepUpRequired):
		p = NewProblem(http.StatusForbidden, "step_up_required", err.Error())
	case errors.Is(err, config.ErrSettingLocked):
		p = NewProblem(http.StatusConflict, "managed_by_config", err.Error())
	case errors.Is(err, auth.ErrOIDCDisabled):
		p = NewProblem(http.StatusForbidden, "oidc_disabled", err.Error())
	case errors.Is(err, auth.ErrOIDCProvider):
		p = NewProblem(http.StatusBadGateway, "oidc_provider_unavailable", err.Error())
	case errors.Is(err, auth.ErrOIDCFlow):
		p = NewProblem(http.StatusBadRequest, "oidc_invalid_request", err.Error())
	case errors.Is(err, auth.ErrOIDCIdentity):
		p = NewProblem(http.StatusUnauthorized, "oidc_invalid_identity", err.Error())
	case errors.Is(err, auth.ErrOIDCUnlinked):
		p = NewProblem(http.StatusForbidden, "oidc_identity_unlinked", err.Error())
	case errors.Is(err, auth.ErrOIDCDisallowed):
		p = NewProblem(http.StatusForbidden, "oidc_access_denied", err.Error())
	case errors.Is(err, auth.ErrOIDCConflict):
		p = NewProblem(http.StatusConflict, "oidc_identity_conflict", err.Error())
	case errors.Is(err, auth.ErrOIDCUnlinkLast):
		p = NewProblem(http.StatusConflict, "oidc_login_method_required", err.Error())
	case errors.Is(err, auth.ErrAlreadyExists):
		p = NewProblem(http.StatusConflict, "already_exists", err.Error())
	case errors.Is(err, auth.ErrLastAdmin):
		p = NewProblem(http.StatusConflict, "cannot_remove_last_admin", err.Error())
	case errors.Is(err, auth.ErrRegistrationClosed):
		p = NewProblem(http.StatusForbidden, "registration_closed", err.Error())
	case errors.Is(err, auth.ErrInvalidAccountLink):
		p = NewProblem(http.StatusUnprocessableEntity, "invalid_account_link", err.Error())
	case errors.Is(err, auth.ErrInviteNotRenewable):
		p = NewProblem(http.StatusConflict, "invite_not_renewable", err.Error())
	case errors.Is(err, auth.ErrInviteStoragePurged):
		p = NewProblem(http.StatusConflict, "invite_storage_purged", "This invite's storage assignment was purged and cannot be renewed. Create a new invite instead.")
	case errors.Is(err, auth.ErrInviteStorageUnavailable):
		p = NewProblem(http.StatusServiceUnavailable, "storage_unavailable", "Your workspace storage could not be prepared. Ask your administrator for help.")
	case errors.Is(err, auth.ErrAlreadyInitialized):
		p = NewProblem(http.StatusConflict, "already_initialized", err.Error())
	case errors.Is(err, auth.ErrInvalidCredentials):
		p = NewProblem(http.StatusUnauthorized, "invalid_credentials", err.Error())
	case errors.Is(err, auth.ErrUserSuspended):
		p = NewProblem(http.StatusForbidden, "user_suspended", err.Error())
	case errors.Is(err, auth.ErrLoginModeDisabled):
		p = NewProblem(http.StatusForbidden, "login_mode_disabled", err.Error())
	case errors.Is(err, auth.ErrPasswordResetDisabled):
		p = NewProblem(http.StatusForbidden, "password_reset_disabled", err.Error())
	case errors.Is(err, auth.ErrInvalidMFACode):
		p = NewProblem(http.StatusUnauthorized, "invalid_mfa_code", err.Error())
	case errors.Is(err, auth.ErrInvalidMFAChallenge):
		p = NewProblem(http.StatusUnauthorized, "invalid_mfa_challenge", err.Error())
	case errors.Is(err, auth.ErrInvalidMobilePairingCode):
		p = NewProblem(http.StatusUnauthorized, "invalid_pairing_code", err.Error())
	case errors.Is(err, auth.ErrTOTPAlreadyEnabled):
		p = NewProblem(http.StatusConflict, "totp_already_enabled", err.Error())
	case errors.Is(err, auth.ErrTOTPNotEnabled):
		p = NewProblem(http.StatusConflict, "totp_not_enabled", err.Error())
	case errors.Is(err, auth.ErrTOTPNotEnrolled):
		p = NewProblem(http.StatusConflict, "totp_not_enrolled", err.Error())
	case errors.Is(err, auth.ErrInvalidRedirect):
		p = NewProblem(http.StatusUnprocessableEntity, "invalid_redirect", err.Error())
		p.Errors = []FieldError{{Location: "next", Message: err.Error(), Code: "invalid_redirect"}}
	case errors.Is(err, auth.ErrValidation):
		p = NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, pagination.ErrInvalidCursor):
		p = NewProblem(http.StatusUnprocessableEntity, "invalid_cursor", err.Error())
		p.Errors = []FieldError{{Location: "query.cursor", Message: err.Error(), Code: "invalid_cursor"}}
	case errors.Is(err, pagination.ErrInvalidLimit):
		p = NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
		p.Errors = []FieldError{{Location: "query.limit", Message: err.Error(), Code: "invalid_limit"}}
	case errors.Is(err, auth.ErrNotFound):
		p = NewProblem(http.StatusNotFound, "not_found", err.Error())
	default:
		if logger != nil {
			logging.FromContext(ctx, logger).ErrorContext(ctx, "auth handler internal error", "error", err)
		}
		p = NewProblem(http.StatusInternalServerError, "internal_error", "an internal error occurred")
	}
	p.RequestID = reqID
	return p
}

func mapSettingsError(ctx context.Context, logger *slog.Logger, err error) error {
	reqID := logging.RequestIDFromContext(ctx)
	var p *Problem
	var prefConflict *settings.PreferenceConflict
	var modelSwitchErr *settings.ModelSwitchConfirmationError
	var licenseErr *settings.LicenseAcceptanceError
	var downloadBusy *embeddings.ModelDownloadInProgressError
	var mcpDisableErr *settings.MCPDisableConfirmationError
	var mcpPurgeErr *settings.MCPPurgeConfirmationError
	var mcpTokensDisableErr *settings.MCPAccessTokensDisableConfirmationError
	switch {
	case errors.Is(err, settings.ErrIfMatchRequired):
		p = NewProblem(http.StatusPreconditionRequired, "precondition_required", err.Error())
	case errors.As(err, &prefConflict):
		p = NewProblem(http.StatusPreconditionFailed, "version_conflict", err.Error()).WithExtension("current_etag", prefConflict.ETag)
		if prefConflict.UpdatedAt != nil {
			p.WithExtension("updated_at", prefConflict.UpdatedAt)
		}
	case errors.As(err, &modelSwitchErr):
		p = NewProblem(http.StatusConflict, "model_switch_confirmation_required", modelSwitchErr.Error()).
			WithExtension("current_model", modelSwitchErr.CurrentModel).
			WithExtension("target_model", modelSwitchErr.TargetModel)
	case errors.As(err, &mcpDisableErr):
		p = NewProblem(http.StatusConflict, "mcp_disable_confirmation_required", mcpDisableErr.Error()).
			WithExtension("active_connections", mcpDisableErr.Counts.ActiveConnections).
			WithExtension("active_access_tokens", mcpDisableErr.Counts.ActiveAccessTokens).
			WithExtension("enabled_users", mcpDisableErr.Counts.EnabledUsers).
			WithExtension("affected_users", mcpDisableErr.Counts.AffectedUsers)
	case errors.As(err, &mcpPurgeErr):
		p = NewProblem(http.StatusConflict, "mcp_purge_confirmation_required", mcpPurgeErr.Error()).
			WithExtension("active_connections", mcpPurgeErr.Counts.ActiveConnections).
			WithExtension("active_access_tokens", mcpPurgeErr.Counts.ActiveAccessTokens).
			WithExtension("enabled_users", mcpPurgeErr.Counts.EnabledUsers).
			WithExtension("affected_users", mcpPurgeErr.Counts.AffectedUsers)
	case errors.As(err, &mcpTokensDisableErr):
		p = NewProblem(http.StatusConflict, "mcp_access_tokens_disable_confirmation_required", mcpTokensDisableErr.Error()).
			WithExtension("active_access_tokens", mcpTokensDisableErr.ActiveAccessTokens).
			WithExtension("affected_users", mcpTokensDisableErr.AffectedUsers)
	case errors.As(err, &licenseErr):
		p = NewProblem(http.StatusBadRequest, "license_acceptance_required", licenseErr.Error()).
			WithExtension("model_id", licenseErr.ModelID).
			WithExtension("license_name", licenseErr.LicenseName).
			WithExtension("license_url", licenseErr.LicenseURL)
		if licenseErr.ProhibitedUseURL != "" {
			p.WithExtension("prohibited_use_url", licenseErr.ProhibitedUseURL)
		}
	case errors.Is(err, embeddings.ErrUnknownModel):
		p = NewProblem(http.StatusBadRequest, "unknown_model", err.Error())
	case errors.Is(err, embeddings.ErrInvalidModelFilename):
		p = NewProblem(http.StatusBadRequest, "invalid_model_filename", err.Error())
	case errors.Is(err, embeddings.ErrModelsDirNotWritable):
		p = NewProblem(http.StatusUnprocessableEntity, "models_dir_not_writable", "The Instance models directory is not writable. Check directory permissions or mount options.")
	case errors.As(err, &downloadBusy):
		p = NewProblem(http.StatusConflict, "model_download_in_progress", downloadBusy.Error()).
			WithExtension("active_job_id", downloadBusy.ActiveJobID).
			WithExtension("active_model_id", downloadBusy.ActiveModelID)
	case errors.Is(err, embeddings.ErrModelInUse):
		p = NewProblem(http.StatusConflict, "model_in_use", err.Error())
	case errors.Is(err, embeddings.ErrModelNotFound):
		p = NewProblem(http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, settings.ErrAIEmbeddingsNotConfigured):
		p = NewProblem(http.StatusUnprocessableEntity, "ai_embeddings_not_configured", err.Error())
	case errors.Is(err, settings.ErrMobilePushEnrollmentRequired), errors.Is(err, mobilepush.ErrEnrollmentRequired):
		p = NewProblem(http.StatusUnprocessableEntity, "enrollment_required", err.Error())
	case errors.Is(err, settings.ErrMobilePushRevoked), errors.Is(err, mobilepush.ErrInstanceRevoked):
		p = NewProblem(http.StatusConflict, "instance_revoked", err.Error())
	case errors.Is(err, settings.ErrServiceUnavailable):
		p = NewProblem(http.StatusServiceUnavailable, "service_unavailable", err.Error())
	case errors.Is(err, settings.ErrValidation):
		p = NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, settings.ErrNotFound):
		p = NewProblem(http.StatusNotFound, "not_found", err.Error())
	default:
		return mapAuthError(ctx, logger, err)
	}
	p.RequestID = reqID
	return p
}
