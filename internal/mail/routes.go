package mail

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	mailAccountsPath = "/api/v1/mail/accounts"
	privateNoStore   = "private, no-store"
)

func newProblem(ctx context.Context, status int, code, detail string) *httpx.Problem {
	return httpx.NewProblemWithContext(ctx, status, code, detail)
}

// RouteDeps supplies the HTTP router groups and runtime accessors needed to
// mount all Mail JSON, streaming, and Admin routes from one entry point.
type RouteDeps struct {
	Root           chi.Router
	API            huma.API
	AuthedAPI      huma.API
	StepUpAPI      huma.API
	AdminAPI       huma.API
	AdminStepUpAPI huma.API
	RequireAuth    func(http.Handler) http.Handler
	Service        func() *Service
	Config         func() *config.Config
	Logger         *slog.Logger
	Clock          clock.Clock
}

type mailAccountOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailAccountResource
}

type mailAccountCreateOutput struct {
	Location     string `header:"Location"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         MailAccountResource
}

type mailAccountListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[MailAccountResource]
}

type mailAccountTestOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         IMAPTestResult
}

type testMailAccountInput struct {
	Body struct {
		Provider         string `json:"provider,omitempty" enum:"gmail,microsoft365,fastmail,icloud,generic,pop3" doc:"Provider preset; pop3 tests the incoming server over POP3 instead of IMAP."`
		IMAPHost         string `json:"imap_host" minLength:"1" maxLength:"253" doc:"IMAP server hostname or loopback address."`
		IMAPPort         int    `json:"imap_port" minimum:"1" maximum:"65535" doc:"IMAP server TCP port (typically 993 for TLS, 143 for STARTTLS)."`
		IMAPSecurity     string `json:"imap_security" enum:"tls,starttls,local_bridge" doc:"Transport security mode: tls, starttls, or loopback-only local_bridge."`
		IMAPUsername     string `json:"imap_username" minLength:"1" maxLength:"320" doc:"IMAP login username."`
		IMAPPassword     string `json:"imap_password" minLength:"1" maxLength:"1024" writeOnly:"true" doc:"IMAP password or app password."`
		TLSPinnedCertPEM string `json:"tls_pinned_cert_pem,omitempty" maxLength:"16384" doc:"Optional PEM-encoded X.509 certificate pinned exclusively for this connection."`
		SMTPHost         string `json:"smtp_host,omitempty" maxLength:"253" doc:"Optional outgoing server. When set, SMTP is tested after IMAP."`
		SMTPPort         int    `json:"smtp_port,omitempty" minimum:"0" maximum:"65535"`
		SMTPSecurity     string `json:"smtp_security,omitempty" enum:"tls,starttls,local_bridge"`
		SMTPUsername     string `json:"smtp_username,omitempty" maxLength:"320" doc:"Defaults to the IMAP username."`
		SMTPPassword     string `json:"smtp_password,omitempty" maxLength:"1024" writeOnly:"true" doc:"Defaults to the IMAP password."`
	}
}

type discoverMailServersInput struct {
	Body struct {
		Email string `json:"email" minLength:"3" maxLength:"320" doc:"Email address whose domain is looked up."`
	}
}

type discoverMailServersOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailServerDiscovery
}

type createMailAccountInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key cached for 24 hours."`
	Body           struct {
		Name             string `json:"name" minLength:"1" maxLength:"128" doc:"User-chosen display name for the Mail Account."`
		Email            string `json:"email" minLength:"3" maxLength:"320" doc:"Email address for the Mail Account."`
		Color            string `json:"color,omitempty" pattern:"^#[0-9a-fA-F]{6}$" doc:"Display color as #rrggbb."`
		Provider         string `json:"provider,omitempty" enum:"gmail,microsoft365,fastmail,icloud,generic,pop3" doc:"Provider preset identifier (defaults to generic)."`
		IMAPHost         string `json:"imap_host" minLength:"1" maxLength:"253"`
		IMAPPort         int    `json:"imap_port" minimum:"1" maximum:"65535"`
		IMAPSecurity     string `json:"imap_security" enum:"tls,starttls,local_bridge"`
		IMAPUsername     string `json:"imap_username" minLength:"1" maxLength:"320"`
		IMAPPassword     string `json:"imap_password,omitempty" maxLength:"1024" writeOnly:"true" doc:"Required unless oauth_grant_id is set."`
		OAuthGrantID     string `json:"oauth_grant_id,omitempty" maxLength:"64" doc:"A completed Sign in with Google or Microsoft (ogr_...). The account then signs in with OAuth and takes no password."`
		SMTPHost         string `json:"smtp_host,omitempty" maxLength:"253"`
		SMTPPort         int    `json:"smtp_port,omitempty" minimum:"0" maximum:"65535"`
		SMTPSecurity     string `json:"smtp_security,omitempty" enum:"tls,starttls,local_bridge"`
		SMTPUsername     string `json:"smtp_username,omitempty" maxLength:"320"`
		SMTPPassword     string `json:"smtp_password,omitempty" maxLength:"1024" writeOnly:"true"`
		SavesSentMail    *bool  `json:"saves_sent_mail,omitempty" doc:"Whether the provider automatically saves sent mail (defaults from provider preset)."`
		TLSPinnedCertPEM string `json:"tls_pinned_cert_pem,omitempty" maxLength:"16384" doc:"Optional PEM-encoded X.509 certificate pinned exclusively to this Mail Account."`
	}
}

type listMailAccountsInput struct {
	After string `query:"after" maxLength:"256" required:"false" doc:"Opaque pagination cursor from the previous page."`
	Limit int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum accounts per page (default 50, max 200)."`
}

type getMailAccountInput struct {
	ID string `path:"id" doc:"Mail Account identifier (mac_...)."`
}

type updateMailAccountInput struct {
	ID      string `path:"id" doc:"Mail Account identifier (mac_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional optimistic concurrency ETag."`
	Body    struct {
		Name             *string `json:"name,omitempty" minLength:"1" maxLength:"128" doc:"Updated display name."`
		Color            *string `json:"color,omitempty" pattern:"^#[0-9a-fA-F]{6}$" doc:"Updated display color as #rrggbb."`
		SavesSentMail    *bool   `json:"saves_sent_mail,omitempty" doc:"Updated provider auto-saves-sent-mail setting."`
		TLSPinnedCertPEM *string `json:"tls_pinned_cert_pem,omitempty" maxLength:"16384" doc:"Replacement PEM certificate to pin, or empty string to clear the pin."`
		LocalCopyWindow  *string `json:"local_copy_window,omitempty" enum:"30d,90d,1y,all" doc:"How far back to keep full messages: 30d, 90d, 1y or all. Widening it downloads the newly covered messages."`
		// IncludeInAllInboxes is the "include in All Inboxes" setting.
		IncludeInAllInboxes *bool `json:"include_in_all_inboxes,omitempty" doc:"Whether this account's Inbox shows in the All Inboxes view."`
		PlainTextDefault    *bool `json:"plain_text_default,omitempty" doc:"Whether new messages from this account start in plain text."`
		SearchAllMail       *bool `json:"search_all_mail,omitempty" doc:"Whether Outpost indexes plain text for older IMAP messages so full-text and semantic search find them without storing raw copies on disk. Rejected for POP3 accounts."`
	}
}

func mailOperation(opID, method, path, summary string) huma.Operation {
	op := httpx.AuthenticatedOperation(opID, method, path, summary, "Mail")
	op.Errors = []int{400, 401, 403, 404, 409, 412, 422, 429, 500, 503}
	return op
}

// RegisterRoutes mounts all Mail HTTP endpoints. Called once from
// internal/httpapi/router.go so later Mail tickets register routes inside
// internal/mail without modifying router.go.
func RegisterRoutes(deps RouteDeps) {
	if deps.AuthedAPI == nil {
		return
	}

	huma.Register(deps.AuthedAPI, mailOperation(
		"testMailAccountConnection",
		http.MethodPost,
		mailAccountsPath+"/test",
		"Test the IMAP connection, and SMTP when it is given, before saving a Mail Account",
	), func(ctx context.Context, in *testMailAccountInput) (*mailAccountTestOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if _, busy := svc.testInFlight.LoadOrStore(principal.UserID, struct{}{}); busy {
			return nil, newProblem(ctx, http.StatusTooManyRequests, "mail_test_busy", "Another mail connection test is already running. Try again when it finishes.")
		}
		defer svc.testInFlight.Delete(principal.UserID)

		res, err := svc.TestIncomingConnection(ctx, in.Body.Provider, IMAPConnectConfig{
			Host:          in.Body.IMAPHost,
			Port:          in.Body.IMAPPort,
			Security:      in.Body.IMAPSecurity,
			Username:      in.Body.IMAPUsername,
			Password:      in.Body.IMAPPassword,
			PinnedCertPEM: in.Body.TLSPinnedCertPEM,
		})
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		if in.Body.SMTPHost != "" {
			host, port, err := validateEndpoint(in.Body.SMTPHost, in.Body.SMTPPort, in.Body.SMTPSecurity)
			if err != nil {
				return nil, mapMailError(ctx, deps.Logger, err)
			}
			username, password := strings.TrimSpace(in.Body.SMTPUsername), in.Body.SMTPPassword
			if username == "" {
				username = strings.TrimSpace(in.Body.IMAPUsername)
			}
			if password == "" {
				password = in.Body.IMAPPassword
			}
			smtpRes, err := svc.TestSMTPConnection(ctx, SMTPConnectConfig{
				Host: host, Port: port, Security: in.Body.SMTPSecurity,
				Username: username, Password: password, PinnedCertPEM: in.Body.TLSPinnedCertPEM,
			})
			if err != nil {
				return nil, mapMailError(ctx, deps.Logger, err)
			}
			res.SMTP = &smtpRes
		}
		return &mailAccountTestOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"discoverMailServers",
		http.MethodPost,
		mailAccountsPath+"/discover",
		"Look up the incoming and outgoing mail servers for an email address",
	), func(ctx context.Context, in *discoverMailServersInput) (*discoverMailServersOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if _, busy := svc.discoverInFlight.LoadOrStore(principal.UserID, struct{}{}); busy {
			return nil, newProblem(ctx, http.StatusTooManyRequests, "mail_discover_busy", "Already looking up servers. Try again when it finishes.")
		}
		defer svc.discoverInFlight.Delete(principal.UserID)

		policy, err := svc.OutboundPolicy(ctx)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		res, err := DiscoverMailServers(ctx, policy, in.Body.Email)
		if errors.Is(err, ErrDiscoveryEmail) {
			return nil, newProblem(ctx, http.StatusUnprocessableEntity, "invalid_email", err.Error())
		}
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &discoverMailServersOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailAccounts",
		http.MethodGet,
		mailAccountsPath,
		"List connected Mail Accounts in the authenticated Workspace",
	), func(ctx context.Context, in *listMailAccountsInput) (*mailAccountListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListAccounts(ctx, principal.WorkspaceID, in.After, in.Limit)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &mailAccountListOutput{
			CacheControl: privateNoStore,
			Body:         page,
		}, nil
	})

	createOp := mailOperation(
		"createMailAccount",
		http.MethodPost,
		mailAccountsPath,
		"Connect a new Mail Account to the authenticated Workspace",
	)
	createOp.DefaultStatus = http.StatusCreated
	createOp.Middlewares = huma.Middlewares{func(hc huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(hc)
		if len(r.Header.Values("Idempotency-Key")) > 1 {
			p := newProblem(hc.Context(), http.StatusUnprocessableEntity, "invalid_idempotency_key", ErrInvalidIdempotencyKey.Error())
			_ = huma.WriteErr(deps.AuthedAPI, hc, p.Status, p.Detail, p)
			return
		}
		next(hc)
	}}
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createMailAccountInput) (*mailAccountCreateOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		acct, err := svc.createAccountWithIdempotency(
			ctx,
			principal.WorkspaceID,
			principal.UserID,
			CreateAccountParams{
				Name:             in.Body.Name,
				Email:            in.Body.Email,
				Color:            in.Body.Color,
				Provider:         in.Body.Provider,
				IMAPHost:         in.Body.IMAPHost,
				IMAPPort:         in.Body.IMAPPort,
				IMAPSecurity:     in.Body.IMAPSecurity,
				IMAPUsername:     in.Body.IMAPUsername,
				IMAPPassword:     in.Body.IMAPPassword,
				SMTPHost:         in.Body.SMTPHost,
				SMTPPort:         in.Body.SMTPPort,
				SMTPSecurity:     in.Body.SMTPSecurity,
				SMTPUsername:     in.Body.SMTPUsername,
				SMTPPassword:     in.Body.SMTPPassword,
				SavesSentMail:    in.Body.SavesSentMail,
				TLSPinnedCertPEM: in.Body.TLSPinnedCertPEM,
				OAuthGrantID:     in.Body.OAuthGrantID,
			},
			http.MethodPost,
			mailAccountsPath,
			in.IdempotencyKey,
		)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &mailAccountCreateOutput{
			Location:     mailAccountsPath + "/" + acct.ID,
			ETag:         acct.ETag,
			CacheControl: privateNoStore,
			Body:         acct,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailAccount",
		http.MethodGet,
		mailAccountsPath+"/{id}",
		"Get a single connected Mail Account",
	), func(ctx context.Context, in *getMailAccountInput) (*mailAccountOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		acct, err := svc.GetAccount(ctx, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &mailAccountOutput{
			ETag:         acct.ETag,
			CacheControl: privateNoStore,
			Body:         acct,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"updateMailAccount",
		http.MethodPatch,
		mailAccountsPath+"/{id}",
		"Rename a Mail Account or change its color",
	), func(ctx context.Context, in *updateMailAccountInput) (*mailAccountOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		acct, err := svc.UpdateAccount(ctx, principal.WorkspaceID, principal.UserID, in.ID, UpdateAccountParams{
			Name:             in.Body.Name,
			Color:            in.Body.Color,
			SavesSentMail:    in.Body.SavesSentMail,
			TLSPinnedCertPEM: in.Body.TLSPinnedCertPEM,
			LocalCopyWindow:  in.Body.LocalCopyWindow,
			IncludeInAll:     in.Body.IncludeInAllInboxes,
			PlainTextDefault: in.Body.PlainTextDefault,
			SearchAllMail:    in.Body.SearchAllMail,
			IfMatch:          in.IfMatch,
		})
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &mailAccountOutput{
			ETag:         acct.ETag,
			CacheControl: privateNoStore,
			Body:         acct,
		}, nil
	})

	registerAccountExtraRoutes(deps)
	registerAccountRemoveRoutes(deps)
	registerMessageRoutes(deps)
	registerFolderRoutes(deps)
	registerFolderManageRoutes(deps)
	registerMoveSuggestionRoutes(deps)
	registerHTMLRoutes(deps)
	registerRemoteImageRoutes(deps)
	registerComposeRoutes(deps)
	registerDraftAttachmentRoutes(deps)
	registerMessagePartRoutes(deps)
	registerAttachmentRoutes(deps)
	registerDriveSaveRoutes(deps)
	registerDriveAttachRoutes(deps)
	registerConversationRoutes(deps)
	registerTriageRoutes(deps)
	registerSnoozeRoutes(deps)
	registerSearchRoutes(deps)
	registerRecipientRoutes(deps)
	registerSenderPhotoRoutes(deps)
	registerSearchRemoteRoutes(deps)
	registerReconnectRoutes(deps)
	registerPOP3Routes(deps)
	registerOAuthRoutes(deps)
	registerIdentityRoutes(deps)
	registerSignatureRoutes(deps)
	registerRuleRoutes(deps)
	registerUnsubscribeRoutes(deps)
	registerFollowUpRoutes(deps)
	registerViewRoutes(deps)
	registerVIPRoutes(deps)
	registerScheduledRoutes(deps)
}

func requireMailService(ctx context.Context, deps RouteDeps) (*Service, *authctx.Principal, error) {
	principal, err := httpx.RequirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	var svc *Service
	if deps.Service != nil {
		svc = deps.Service()
	}
	if svc == nil || svc.store == nil || svc.crypto == nil {
		return nil, nil, newProblem(ctx, http.StatusServiceUnavailable, "service_unavailable", "mail service unavailable")
	}
	return svc, principal, nil
}

func mapMailError(ctx context.Context, logger *slog.Logger, err error) error {
	var conflict *VersionConflictError
	switch {
	case errors.As(err, &conflict):
		return newProblem(ctx, http.StatusPreconditionFailed, "version_conflict", conflict.Error()).
			WithExtension("current_etag", conflict.CurrentETag)
	case errors.Is(err, ErrUnauthenticated):
		return newProblem(ctx, http.StatusUnauthorized, "unauthenticated", "authentication required")
	case errors.Is(err, ErrAccountNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", ErrAccountNotFound.Error())
	case errors.Is(err, ErrMailAuthFailed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_auth_failed", ErrMailAuthFailed.Error())
	case errors.Is(err, ErrMailDestinationBlocked):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_destination_blocked", err.Error())
	case errors.Is(err, ErrMailConnectionFailed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_connection_failed", err.Error())
	case errors.Is(err, ErrMessageBodyUnavailable):
		return newProblem(ctx, http.StatusServiceUnavailable, "mail_body_unavailable", err.Error())
	case errors.Is(err, ErrInvalidAccount):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, ErrSMTPAuthFailed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "smtp_auth_failed", ErrSMTPAuthFailed.Error())
	case errors.Is(err, ErrSMTPConnectionFailed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "smtp_connection_failed", err.Error())
	case errors.Is(err, ErrSMTPNotConfigured):
		return newProblem(ctx, http.StatusUnprocessableEntity, "smtp_not_configured", ErrSMTPNotConfigured.Error())
	case errors.Is(err, ErrInvalidIdempotencyKey):
		return newProblem(ctx, http.StatusUnprocessableEntity, "invalid_idempotency_key", err.Error())
	case errors.Is(err, ErrIdempotencyConflict):
		return newProblem(ctx, http.StatusUnprocessableEntity, "idempotency_key_reused", err.Error())
	case errors.Is(err, ErrIdempotencyUnavailable):
		return newProblem(ctx, http.StatusConflict, "idempotency_response_unavailable", err.Error())
	default:
		if logger != nil {
			// Log only a redacted error marker; never log request payloads or credentials.
			logging.FromContext(ctx, logger).ErrorContext(ctx, "mail request failed", "error", err.Error())
		}
		return newProblem(ctx, http.StatusInternalServerError, "internal_error", "an internal error occurred")
	}
}
