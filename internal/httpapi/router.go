package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"net/netip"
	"path"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	"github.com/tumbleweedlabs/outpost/internal/mcp"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
	"github.com/tumbleweedlabs/outpost/internal/system"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/version"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
	"github.com/tumbleweedlabs/outpost/web"
)

// Dependencies supplies runtime collaborators to the HTTP router without
// coupling routing to globals or a running database.
type Dependencies struct {
	Config          func() *config.Config
	Logger          *slog.Logger
	Clock           clock.Clock
	IsReady         func(ctx context.Context) bool
	IsInitialized   func(ctx context.Context) bool
	Authenticator   func() authctx.Authenticator
	Auth            func() *auth.Service
	Settings        func() *settings.Service
	ProviderOAuth   func() *provideroauth.Service
	Drive           func() *drive.Service
	Calendar        func() *calendar.Service
	Contacts        func() *contacts.Service
	Tasks           func() *tasks.Service
	DAV             func() *dav.Handler
	SyncConn        func() *syncconn.Service
	Mail            func() *mail.Service
	Mailer          func() *mailer.Sender
	Shares          func() *shares.Service
	Store           func() *db.Store
	Crypto          func() *crypto.Service
	Jobs            func() *jobs.Manager
	Sync            func() *wsync.Service
	SSE             func() *sse.Hub
	AdminStream     func() *adminstream.Hub
	System          func() *system.Service
	WebPush         func() *webpush.Service
	Embeddings      func() *embeddings.Service
	SystemCounters  *system.Counters
	MCPMetrics      *mcp.Metrics
	StaticFS        fs.FS
	ProviderNetwork outbound.Network
}

// Router wraps the root chi HTTP handler, the Huma OpenAPI 3.1 API instance,
// and the mounted built-in MCP Streamable HTTP handler.
type Router struct {
	Handler http.Handler
	API     huma.API
	MCP     *mcp.Handler
}

// OAuthMeta advertises OAuth 2.0 Authorization Code + PKCE endpoints for clients.
type OAuthMeta struct {
	AuthorizationEndpoint string `json:"authorization_endpoint" doc:"OAuth 2.0 PKCE authorization endpoint."`
	TokenEndpoint         string `json:"token_endpoint" doc:"OAuth 2.0 token exchange and refresh endpoint."`
	RevocationEndpoint    string `json:"revocation_endpoint" doc:"OAuth 2.0 token revocation endpoint."`
}

// MetaResponseBody is the payload of unauthenticated GET /api/v1/meta.
type MetaResponseBody struct {
	InstanceName          string    `json:"instance_name" doc:"Human-readable display name of the Instance."`
	ServerVersion         string    `json:"server_version" doc:"Running Outpost server version."`
	APIVersion            string    `json:"api_version" doc:"Current major HTTP API version."`
	MinClientAPIVersion   string    `json:"min_client_api_version" doc:"Minimum client API version supported by this Instance."`
	Initialized           bool      `json:"initialized" doc:"True once initial Admin setup has been completed."`
	LoginModes            []string  `json:"login_modes" doc:"Enabled login modes (built_in, oidc)."`
	ForgotPasswordEnabled bool      `json:"forgot_password_enabled" doc:"True when signed-out Users can request a password reset email from /login."`
	RegistrationMode      string    `json:"registration_mode" enum:"invite_only,open" doc:"Instance registration policy (invite_only or open)."`
	OIDC                  OIDCMeta  `json:"oidc" doc:"External OIDC availability and public display metadata."`
	OAuth                 OAuthMeta `json:"oauth" doc:"OAuth 2.0 PKCE discovery endpoints."`
	InsecureHTTPWarning   bool      `json:"insecure_http_warning" doc:"True when OUTPOST_PUBLIC_URL uses http:// on a non-loopback host."`
}

type OIDCMeta struct {
	Available     bool   `json:"available" doc:"True when the Instance has enabled and configured OIDC sign-in."`
	DisplayName   string `json:"display_name,omitempty" doc:"Provider label displayed by the sign-in UI."`
	StartEndpoint string `json:"start_endpoint,omitempty" doc:"Browser navigation endpoint to begin OIDC sign-in."`
}

type metaOutput struct {
	Body MetaResponseBody
}

// JobResponseBody is the Workspace-scoped payload of GET /api/v1/jobs/{id}.
type JobResponseBody struct {
	ID          string          `json:"id" doc:"Type-prefixed UUIDv7 job identifier (job_...)."`
	Kind        string          `json:"kind" doc:"Job kind."`
	Status      string          `json:"status" enum:"queued,running,succeeded,failed,cancelled" doc:"Current lifecycle status."`
	Attempts    int64           `json:"attempts" doc:"Number of execution attempts made so far."`
	MaxAttempts int64           `json:"max_attempts" doc:"Maximum execution attempts allowed."`
	Progress    json.RawMessage `json:"progress,omitempty" doc:"Optional JSON progress payload."`
	LastError   *string         `json:"last_error,omitempty" doc:"Last error summary when retrying or failed."`
	RunAt       time.Time       `json:"run_at" doc:"Next scheduled or last run timestamp (UTC RFC 3339)."`
	CreatedAt   time.Time       `json:"created_at" doc:"Creation timestamp (UTC RFC 3339)."`
	UpdatedAt   time.Time       `json:"updated_at" doc:"Last update timestamp (UTC RFC 3339)."`
}

type getJobInput struct {
	ID string `path:"id" doc:"Type-prefixed job identifier (job_...)."`
}

type getJobOutput struct {
	Body JobResponseBody
}

// SyncChangeItem represents a single ordered mutation in GET /api/v1/sync/changes.
type SyncChangeItem struct {
	Seq          int64     `json:"seq" doc:"Monotonic workspace_changes sequence number."`
	Pillar       string    `json:"pillar" doc:"Pillar owning the changed resource."`
	ResourceType string    `json:"resource_type" doc:"Resource kind within the pillar."`
	ResourceID   string    `json:"resource_id" doc:"Type-prefixed UUIDv7 resource identifier."`
	ParentID     *string   `json:"parent_id,omitempty" doc:"Optional parent resource identifier."`
	Op           string    `json:"op" enum:"upsert,delete" doc:"Change operation (upsert or delete tombstone)."`
	ETag         *string   `json:"etag,omitempty" doc:"Opaque resource ETag after the change."`
	ChangedAt    time.Time `json:"changed_at" doc:"Timestamp when the change was committed (UTC RFC 3339)."`
}

// SyncChangesResponseBody is the payload of GET /api/v1/sync/changes.
type SyncChangesResponseBody struct {
	Items     []SyncChangeItem `json:"items" doc:"Ordered delta changes strictly after since."`
	LatestSeq int64            `json:"latest_seq" doc:"Latest known workspace_changes sequence number for this Workspace."`
	HasMore   bool             `json:"has_more" doc:"True when additional changes exist beyond this page."`
}

type listSyncChangesInput struct {
	Since   int64  `query:"since" default:"0" minimum:"0" doc:"Return changes strictly after this sequence number."`
	Pillars string `query:"pillars" required:"false" doc:"Optional comma-separated list of pillars to filter by."`
	Limit   int    `query:"limit" default:"50" minimum:"1" maximum:"200" doc:"Maximum number of changes to return (default 50, max 200)."`
}

type listSyncChangesOutput struct {
	Body SyncChangesResponseBody
}

type healthPayload struct {
	Status string `json:"status"`
}

// NewRouter constructs the complete Outpost HTTP surface: health probes,
// versioned /api/v1 Huma routes, raw streaming SSE, RFC 9457 error handling,
// OpenAPI 3.1 contract, and embedded SPA.
func NewRouter(deps Dependencies) (*Router, error) {
	configureHumaErrors()

	configProvided := deps.Config != nil
	if deps.Config == nil {
		defaultCfg, err := config.Resolve(config.Input{})
		if err != nil {
			return nil, err
		}
		deps.Config = func() *config.Config { return defaultCfg }
	}
	if deps.Clock == nil {
		deps.Clock = clock.RealClock{}
	}
	if deps.StaticFS == nil {
		deps.StaticFS = web.DistFS()
	}

	root := chi.NewRouter()
	root.Use(logging.RequestIDMiddleware(deps.Logger, func() time.Time { return deps.Clock.Now() }))
	root.Use(metricsMiddleware(deps.SystemCounters))
	root.Use(TrustedProxyMiddleware(func() []netip.Prefix {
		if cfg := deps.Config(); cfg != nil {
			return cfg.TrustedProxyPrefixes()
		}
		return nil
	}))
	root.Use(HSTSMiddleware(deps.Config))
	root.Use(recoverMiddleware(deps.Logger))
	root.Use(dav.Middleware(deps.DAV))

	// Unauthenticated health probes with minimal JSON and zero internal details.
	root.Get("/healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, healthPayload{Status: "ok"})
	})
	root.Get("/readyz", func(w http.ResponseWriter, r *http.Request) {
		if deps.IsReady != nil && deps.IsReady(r.Context()) {
			writeJSON(w, http.StatusOK, healthPayload{Status: "ok"})
			return
		}
		writeJSON(w, http.StatusServiceUnavailable, healthPayload{Status: "not_ready"})
	})

	// Prometheus metrics are served exclusively on the dedicated internal
	// metrics listener, never on the main port. Explicit 404 prevents SPA fallback.
	root.HandleFunc("/metrics", http.NotFound)
	root.HandleFunc("/metrics/*", http.NotFound)

	// Built-in stateless Streamable HTTP MCP server at exact /mcp.
	// Trailing-slash /mcp/ and subpaths /mcp/* fall through to SPAHandler's
	// explicit MCP exclusion and return a true 404 without redirects.
	mcpHandler := mcp.NewHandler(mcp.Dependencies{
		Config:     deps.Config,
		Logger:     deps.Logger,
		Clock:      deps.Clock,
		Auth:       deps.Auth,
		Settings:   deps.Settings,
		Store:      deps.Store,
		Mail:       deps.Mail,
		Drive:      deps.Drive,
		Calendar:   deps.Calendar,
		Contacts:   deps.Contacts,
		Tasks:      deps.Tasks,
		Shares:     deps.Shares,
		Embeddings: deps.Embeddings,
		Metrics:    deps.MCPMetrics,
	})
	root.Handle("/mcp", mcpHandler)

	humaCfg := huma.DefaultConfig("Outpost API", version.ServerVersion)
	humaCfg.OpenAPI.OpenAPI = "3.1.0"
	humaCfg.OpenAPI.Info.Description = "Outpost personal workspace and productivity suite HTTP API."
	// Disable Huma's default SchemaLinkTransformer hook so responses omit bogus
	// $schema links when schemas are disabled and custom MarshalJSON (RFC 9457
	// Problem Details extensions such as pruned_before_seq / current_etag) is preserved.
	humaCfg.CreateHooks = nil
	humaCfg.Transformers = nil
	registerSecuritySchemes(humaCfg.OpenAPI)

	cfg := deps.Config()
	if cfg != nil && cfg.DocsEnabled() {
		humaCfg.OpenAPIPath = "/api/v1/openapi"
		humaCfg.DocsPath = "/api/v1/docs"
		humaCfg.SchemasPath = "/api/v1/schemas"
	} else {
		// Disabled by default in production; spec remains available via `outpost openapi dump`.
		humaCfg.OpenAPIPath = ""
		humaCfg.DocsPath = ""
		humaCfg.SchemasPath = ""
	}

	api := humachi.New(root, humaCfg)

	huma.Register(api, huma.Operation{
		OperationID: "getMeta",
		Method:      http.MethodGet,
		Path:        "/api/v1/meta",
		Summary:     "Discover Instance metadata and capabilities",
		Description: "Returns unauthenticated Instance version, display name, login modes, OAuth 2.0 PKCE endpoints, and insecure HTTP warning state.",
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
			insecureWarn = cur.IsNonLoopbackHTTP()
			loginModes = cur.EnabledLoginModes()
			if !initialized && cur.OIDCEnabled() {
				// External sign-in starts only after first-run setup.
				loginModes = loginModes[:len(loginModes)-1]
			}
			registrationMode = cur.AuthRegistrationMode
		}
		oidcMeta := OIDCMeta{}
		if initialized && cur != nil && cur.OIDCEnabled() {
			oidcMeta = OIDCMeta{Available: true, DisplayName: cur.OIDC.DisplayName, StartEndpoint: baseURL + auth.OIDCStartPath}
		}
		forgotPasswordEnabled := initialized && cur != nil && cur.BuiltInLoginEnabled() &&
			deps.Mailer != nil && deps.Mailer() != nil && deps.Mailer().Configured()
		return &metaOutput{
			Body: MetaResponseBody{
				InstanceName:          instanceName,
				ServerVersion:         version.ServerVersion,
				APIVersion:            version.APIVersion,
				MinClientAPIVersion:   version.MinClientAPIVersion,
				Initialized:           initialized,
				LoginModes:            loginModes,
				ForgotPasswordEnabled: forgotPasswordEnabled,
				OIDC:                  oidcMeta,
				RegistrationMode:      registrationMode,
				OAuth: OAuthMeta{
					AuthorizationEndpoint: baseURL + auth.OAuthAuthorizePath,
					TokenEndpoint:         baseURL + auth.OAuthTokenPath,
					RevocationEndpoint:    baseURL + auth.OAuthRevokePath,
				},
				InsecureHTTPWarning: insecureWarn,
			},
		}, nil
	})

	authedAPI := huma.NewGroup(api)
	authedAPI.UseMiddleware(humaAuthMiddleware(api, deps.Authenticator, deps.Config))

	stepUpAPI := huma.NewGroup(authedAPI)
	stepUpAPI.UseMiddleware(humaStepUpMiddleware(api, deps.Clock))

	registerOAuthRoutes(root, authedAPI, deps)
	registerAuthRoutes(api, authedAPI, stepUpAPI, deps)
	registerPreferences(authedAPI, deps)
	registerNotifications(authedAPI, deps)
	registerProfile(authedAPI, deps)
	registerWebPush(authedAPI, deps)
	registerMyStorageUsage(authedAPI, deps)
	registerDrive(authedAPI, deps)
	registerNotes(authedAPI, deps)
	registerCalendar(authedAPI, deps)
	registerSyncConnections(authedAPI, deps)
	registerSyncOAuthFlow(root, authedAPI, deps)
	registerGoogleWebhooks(root, deps)
	registerContacts(authedAPI, deps)
	registerContactSearch(authedAPI, deps)
	registerMergeContacts(authedAPI, deps)
	registerContactGroups(authedAPI, deps)
	registerContactImport(authedAPI, deps)
	registerContactExport(authedAPI, deps)
	registerWorkspaceSearch(authedAPI, deps)
	registerDriveUpload(root, api, deps)
	registerDriveTUS(root, api, deps)
	registerDriveDownloads(root, api, deps)
	registerDrivePreview(root, authedAPI, api, deps)
	registerDriveThumbnail(root, api, deps)
	registerShares(authedAPI, deps)
	registerPublicShares(root, api, deps)
	registerAppPasswords(authedAPI, deps)
	registerUserMCP(authedAPI, stepUpAPI, deps)
	registerDAVSetup(authedAPI, deps)
	registerPublicAccountRoutes(api, deps)
	adminAPI := huma.NewGroup(authedAPI)
	adminAPI.UseMiddleware(adminMiddleware)
	adminStepUpAPI := huma.NewGroup(adminAPI)
	adminStepUpAPI.UseMiddleware(humaStepUpMiddleware(api, deps.Clock))
	adminRoot := root.With(requireAdminMiddleware(deps.Authenticator, deps.Config))
	registerAdminUsers(adminAPI, adminStepUpAPI, deps)
	registerAdminWorkspaceStorage(adminAPI, adminStepUpAPI, deps)
	registerAdminInvites(adminAPI, deps)
	registerAdminSettings(adminAPI, adminStepUpAPI, deps)
	registerSyncProviderSettings(adminAPI, adminStepUpAPI, deps)
	registerSyncOAuthApplications(adminAPI, adminStepUpAPI, deps)
	registerAdminStorageSettings(adminAPI, adminStepUpAPI, deps)
	registerAdminStorageUsage(adminAPI, adminStepUpAPI, deps)
	registerAdminSystem(adminRoot, api, adminAPI, adminStepUpAPI, deps)
	registerAdminJobs(adminRoot, api, adminAPI, adminStepUpAPI, deps)
	registerAdminAuditLog(adminRoot, api, adminAPI, adminStepUpAPI, deps)
	registerAdminBackups(adminRoot, api, adminAPI, adminStepUpAPI, deps)
	registerAdminSMTP(adminRoot, api, adminAPI, adminStepUpAPI, deps)
	registerAdminAI(adminRoot, api, adminAPI, adminStepUpAPI, deps)
	registerAdminMCP(adminAPI, adminStepUpAPI, deps)
	registerOIDCRoutes(root, authedAPI, stepUpAPI, adminAPI, adminStepUpAPI, deps)
	mail.RegisterRoutes(mail.RouteDeps{
		Root:           root,
		API:            api,
		AuthedAPI:      authedAPI,
		StepUpAPI:      stepUpAPI,
		AdminAPI:       adminAPI,
		AdminStepUpAPI: adminStepUpAPI,
		RequireAuth:    RequireAuthMiddleware(deps.Authenticator, deps.Config),
		Service:        deps.Mail,
		Config:         deps.Config,
		Logger:         deps.Logger,
		Clock:          deps.Clock,
	})
	tasks.RegisterRoutes(tasks.RouteDeps{
		AuthedAPI: authedAPI,
		Service:   deps.Tasks,
		Logger:    deps.Logger,
		Clock:     deps.Clock,
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID: "getJob",
		Method:      http.MethodGet,
		Path:        "/api/v1/jobs/{id}",
		Summary:     "Inspect an asynchronous Workspace job",
		Description: "Returns status and progress of a durable background job owned by the authenticated Workspace. Unknown or cross-Workspace job IDs return 404.",
		Tags:        []string{"Jobs"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, input *getJobInput) (*getJobOutput, error) {
		principal, ok := authctx.FromContext(ctx)
		if !ok || principal == nil {
			return nil, NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
		}
		mgr := (*jobs.Manager)(nil)
		if deps.Jobs != nil {
			mgr = deps.Jobs()
		}
		if mgr == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "job runner unavailable")
		}

		job, err := mgr.GetJobForWorkspace(ctx, input.ID, principal.WorkspaceID)
		if errors.Is(err, jobs.ErrJobNotFound) {
			p := NewProblem(http.StatusNotFound, "not_found", "job not found")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		if err != nil {
			if deps.Logger != nil {
				logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "failed to load job", "job_id", input.ID, "error", err)
			}
			p := NewProblem(http.StatusInternalServerError, "internal_error", "failed to load job")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}

		return &getJobOutput{
			Body: JobResponseBody{
				ID:          job.ID,
				Kind:        job.Kind,
				Status:      string(job.Status),
				Attempts:    job.Attempts,
				MaxAttempts: job.MaxAttempts,
				Progress:    job.Progress,
				LastError:   job.LastError,
				RunAt:       job.RunAt,
				CreatedAt:   job.CreatedAt,
				UpdatedAt:   job.UpdatedAt,
			},
		}, nil
	})

	huma.Register(authedAPI, huma.Operation{
		OperationID: "listSyncChanges",
		Method:      http.MethodGet,
		Path:        "/api/v1/sync/changes",
		Summary:     "Fetch unified per-Workspace delta-sync changes",
		Description: "Returns ordered upsert/delete tombstones strictly after since for the authenticated Workspace, or 410 Gone (code: sync_cursor_expired) if since predates the pruned retention horizon.",
		Tags:        []string{"Sync"},
		Security:    authenticatedSecurity,
	}, func(ctx context.Context, input *listSyncChangesInput) (*listSyncChangesOutput, error) {
		principal, ok := authctx.FromContext(ctx)
		if !ok || principal == nil {
			return nil, NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
		}
		syncSvc := (*wsync.Service)(nil)
		if deps.Sync != nil {
			syncSvc = deps.Sync()
		}
		if syncSvc == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "sync service unavailable")
		}

		var pillars []string
		if raw := strings.TrimSpace(input.Pillars); raw != "" {
			for _, part := range strings.Split(raw, ",") {
				if p := strings.ToLower(strings.TrimSpace(part)); p != "" {
					pillars = append(pillars, p)
				}
			}
		}

		res, err := syncSvc.ListChanges(ctx, wsync.ListParams{
			WorkspaceID: principal.WorkspaceID,
			Since:       input.Since,
			Pillars:     pillars,
			Limit:       input.Limit,
		})
		if err != nil {
			var expErr *wsync.CursorExpiredError
			if errors.As(err, &expErr) {
				p := NewProblem(http.StatusGone, "sync_cursor_expired", "sync cursor predates the retained change-log horizon; perform a full resync").
					WithExtension("pruned_before_seq", expErr.PrunedBeforeSeq).
					WithExtension("latest_seq", expErr.LatestSeq)
				p.RequestID = logging.RequestIDFromContext(ctx)
				return nil, p
			}
			if deps.Logger != nil {
				logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "failed to load sync changes", "since", input.Since, "error", err)
			}
			p := NewProblem(http.StatusInternalServerError, "internal_error", "failed to load sync changes")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}

		items := make([]SyncChangeItem, 0, len(res.Items))
		for _, ch := range res.Items {
			items = append(items, SyncChangeItem{
				Seq:          ch.Seq,
				Pillar:       ch.Pillar,
				ResourceType: ch.ResourceType,
				ResourceID:   ch.ResourceID,
				ParentID:     ch.ParentID,
				Op:           string(ch.Op),
				ETag:         ch.ETag,
				ChangedAt:    ch.ChangedAt,
			})
		}

		return &listSyncChangesOutput{
			Body: SyncChangesResponseBody{
				Items:     items,
				LatestSeq: res.LatestSeq,
				HasMore:   res.HasMore,
			},
		}, nil
	})

	// Raw chi streaming endpoint for thin-signal per-User SSE + OpenAPI 3.1 documentation.
	root.With(RequireAuthMiddleware(deps.Authenticator, deps.Config)).Get("/api/v1/events", func(w http.ResponseWriter, r *http.Request) {
		var hub *sse.Hub
		if deps.SSE != nil {
			hub = deps.SSE()
		}
		if hub == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "event stream unavailable"))
			return
		}
		hub.ServeHTTP(w, r)
	})
	registerSSEOpenAPISchemas(api)
	registerAuthProtocolOperations(api)

	// Return RFC 9457 Problem Details for wrong HTTP methods on /api/* routes.
	root.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			WriteProblem(w, r, NewProblem(http.StatusMethodNotAllowed, "method_not_allowed", "HTTP method not allowed for this endpoint"))
			return
		}
		http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
	})

	// Embedded SPA fallback for all non-API, non-DAV routes.
	// SPAHandler also guarantees unmatched /api/* paths return RFC 9457 404 JSON.
	spa := SPAHandler(deps.StaticFS)
	root.NotFound(func(w http.ResponseWriter, r *http.Request) {
		p := path.Clean("/" + r.URL.Path)
		if p == "/metrics" || strings.HasPrefix(p, "/metrics/") {
			http.NotFound(w, r)
			return
		}
		spa.ServeHTTP(w, r)
	})
	root.Get("/", spa.ServeHTTP)
	root.Head("/", spa.ServeHTTP)

	if configProvided && cfg != nil && !cfg.DocsEnabled() {
		// Docs and OpenAPI endpoints are disabled in production; release the
		// route documentation map while keeping Components.Schemas for Huma's
		// request validators. DumpOpenAPIJSON omits deps.Config and keeps all paths.
		api.OpenAPI().Paths = nil
	}

	return &Router{
		Handler: root,
		API:     api,
		MCP:     mcpHandler,
	}, nil
}

// DumpOpenAPIJSON constructs the Huma API without requiring a database and
// returns the formatted OpenAPI 3.1 JSON document.
func DumpOpenAPIJSON() ([]byte, error) {
	r, err := NewRouter(Dependencies{})
	if err != nil {
		return nil, err
	}
	return json.MarshalIndent(r.API.OpenAPI(), "", "  ")
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	httpx.WriteJSON(w, status, payload)
}

func requireAdminMiddleware(authFn func() authctx.Authenticator, cfgFn func() *config.Config) func(http.Handler) http.Handler {
	requireAuth := RequireAuthMiddleware(authFn, cfgFn)
	return func(next http.Handler) http.Handler {
		return requireAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, ok := authctx.FromContext(r.Context())
			if !ok || !p.IsAdmin {
				WriteProblem(w, r, NewProblem(http.StatusForbidden, "admin_required", auth.ErrAdminRequired.Error()))
				return
			}
			next.ServeHTTP(w, r)
		}))
	}
}

func recoverMiddleware(logger *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if rec := recover(); rec != nil {
					if rec == http.ErrAbortHandler {
						panic(rec)
					}
					if logger != nil {
						logging.FromContext(r.Context(), logger).Error("http handler panic recovered", "panic", rec)
					}
					WriteProblem(w, r, NewProblem(http.StatusInternalServerError, "internal_error", "an internal error occurred"))
				}
			}()
			next.ServeHTTP(w, r)
		})
	}
}
