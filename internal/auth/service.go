package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	ErrValidation            = errors.New("validation failed")
	ErrInvalidRedirect       = errors.New("invalid redirect target")
	ErrAlreadyInitialized    = errors.New("instance is already initialized")
	ErrInvalidCredentials    = errors.New("invalid email, username, or password")
	ErrUserSuspended         = errors.New("user is suspended")
	ErrLoginModeDisabled     = errors.New("built-in password login is disabled")
	ErrPasswordResetDisabled = errors.New("self-service password reset is disabled")
	ErrRateLimited           = errors.New("too many failed login attempts; please try again later")
	ErrInvalidMFACode        = errors.New("invalid or already-used verification code")
	ErrInvalidMFAChallenge   = errors.New("invalid or expired MFA challenge")
	ErrTOTPAlreadyEnabled    = errors.New("TOTP MFA is already enabled")
	ErrTOTPNotEnabled        = errors.New("TOTP MFA is not enabled")
	ErrTOTPNotEnrolled       = errors.New("no pending TOTP enrollment found")
	ErrNotFound              = errors.New("resource not found")
)

// RateLimitedError carries the deterministic Retry-After duration for 429 responses.
type RateLimitedError struct {
	RetryAfter time.Duration
	Message    string
}

func (e *RateLimitedError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return ErrRateLimited.Error()
}
func (e *RateLimitedError) Unwrap() error { return ErrRateLimited }

// WorkspaceProvisioner gives a new Workspace one Pillar's starting data. It
// runs once, inside the transaction that creates the account, so a failure
// leaves no half-made account behind.
type WorkspaceProvisioner func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error

// StorageS3Assignment supplies S3-compatible storage override settings for a
// newly created Workspace.
type StorageS3Assignment struct {
	Write           *bool   `json:"write,omitempty" doc:"Allow uploads and edits. Read access is required."`
	Delete          *bool   `json:"delete,omitempty" doc:"Allow removals and relocations. Requires write."`
	Endpoint        string  `json:"endpoint" minLength:"1" maxLength:"2048"`
	Region          string  `json:"region,omitempty" maxLength:"128"`
	Bucket          string  `json:"bucket" minLength:"1" maxLength:"255"`
	Prefix          string  `json:"prefix,omitempty" maxLength:"1024"`
	PathStyle       *bool   `json:"path_style,omitempty"`
	AccessKeyID     *string `json:"access_key_id,omitempty" maxLength:"512" writeOnly:"true"`
	SecretAccessKey *string `json:"secret_access_key,omitempty" maxLength:"4096" writeOnly:"true"`
}

// StorageAssignment describes an optional initial Storage Backend override for
// a newly created Workspace ("default", "local", or "s3").
type StorageAssignment struct {
	Backend   string               `json:"backend,omitempty" enum:"default,local,s3" doc:"Storage override mode. Omit to infer from local_root or s3."`
	LocalRoot string               `json:"local_root,omitempty" maxLength:"4096" doc:"Existing absolute directory on the server. Leave empty to use the Instance default."`
	S3        *StorageS3Assignment `json:"s3,omitempty" doc:"Dedicated S3-compatible bucket/prefix override with credentials."`
}

// EffectiveBackend returns the inferred storage backend ("default", "local", or
// "s3") for audit metadata without mutating or validating the assignment.
func (a StorageAssignment) EffectiveBackend() string {
	mode := strings.ToLower(strings.TrimSpace(a.Backend))
	if mode != "" {
		return mode
	}
	switch {
	case a.S3 != nil:
		return "s3"
	case a.LocalRoot != "":
		return "local"
	default:
		return "default"
	}
}

// IsDefault reports whether the assignment explicitly or implicitly selects the
// Instance default Storage Backend with no override fields set.
func (a StorageAssignment) IsDefault() bool {
	mode := strings.ToLower(strings.TrimSpace(a.Backend))
	return (mode == "" || mode == "default") && a.LocalRoot == "" && a.S3 == nil
}

// PreparedStorageAssignment is an opaque handle to a validated and pre-verified
// Workspace storage assignment prepared outside WriteTx.
type PreparedStorageAssignment any

type preparedInviteStorageContextKey struct{}

// WithPreparedInviteStorage attaches a pre-verified invite storage assignment
// to ctx for handoff from the pre-tx middleware hook into the write transaction.
func WithPreparedInviteStorage(ctx context.Context, prepared PreparedStorageAssignment) context.Context {
	return context.WithValue(ctx, preparedInviteStorageContextKey{}, prepared)
}

// PreparedInviteStorageFromContext retrieves the prepared invite storage
// assignment attached by WithPreparedInviteStorage, if any.
func PreparedInviteStorageFromContext(ctx context.Context) PreparedStorageAssignment {
	if ctx == nil {
		return nil
	}
	return ctx.Value(preparedInviteStorageContextKey{})
}

// WorkspaceStorageLifecycle is the narrow Drive seam authentication uses when
// creating or deleting a Workspace or assigning storage to an Invite.
type WorkspaceStorageLifecycle interface {
	AllocateSlug(ctx context.Context, q *sqlcgen.Queries, username string) (string, error)
	ProvisionNewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, slug string) error
	PrepareStorageAssignment(ctx context.Context, assignment StorageAssignment) (PreparedStorageAssignment, error)
	PrepareInviteRenewalStorage(ctx context.Context, row sqlcgen.InviteStorageAssignment, reverify bool) (PreparedStorageAssignment, error)
	PrepareInviteRedemptionStorage(ctx context.Context, row sqlcgen.InviteStorageAssignment) (PreparedStorageAssignment, error)
	PreparedStorageBackend(prepared PreparedStorageAssignment) string
	PreparedStorageVerified(prepared PreparedStorageAssignment) bool
	WithInviteStorageLock(fn func() error) error
	PersistInviteStorageTx(ctx context.Context, q *sqlcgen.Queries, inviteID string, prepared PreparedStorageAssignment) (config.InviteStorageView, error)
	WithStorageProvisioningLock(workspaceID string, fn func() error) error
	ProvisionNewWithStorageTx(ctx context.Context, q *sqlcgen.Queries, userID, workspaceID, slug string, prepared PreparedStorageAssignment) (func(), error)
	RequireIdleS3StorageTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error
	DeleteWorkspaceSearchIndexTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error
	DeleteWorkspaceScratchpad(workspaceID string) error
}

// AccountEmailQueue is the narrow outbound email seam authentication uses to
// enqueue encrypted invite and reset-link emails inside the link-creation
// transaction without importing internal/jobs or internal/mailer.
type AccountEmailQueue interface {
	SMTPConfigured() bool
	EnqueueInviteEmailTx(ctx context.Context, q *sqlcgen.Queries, req InviteEmailRequest) error
	EnqueueResetLinkEmailTx(ctx context.Context, q *sqlcgen.Queries, req ResetLinkEmailRequest) error
}

type accountEmailQueueHolder struct {
	queue AccountEmailQueue
}

// OperationalSettingsLocker serializes operational settings read-modify-write
// transitions shared between OIDC settings in authentication and the Instance
// settings module.
type OperationalSettingsLocker interface {
	WithOperationalSettingsLock(fn func() error) error
}

type localSettingsLocker struct {
	mu sync.Mutex
}

func (l *localSettingsLocker) WithOperationalSettingsLock(fn func() error) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return fn()
}

// Options configures the auth Service.
type Options struct {
	Store             *db.Store
	Crypto            *crypto.Service
	Drive             WorkspaceStorageLifecycle
	AccountEmailQueue AccountEmailQueue
	// Provisioners run in order for every new Workspace, whichever way its
	// account is created: first-run setup, an Admin creating a User,
	// registration, or a first single sign-on.
	Provisioners                   []WorkspaceProvisioner
	Clock                          clock.Clock
	Config                         func() *config.Config
	ReloadConfig                   func(ctx context.Context) error
	ApplyConfig                    func(*config.Config)
	SettingsLock                   OperationalSettingsLocker
	Logger                         *slog.Logger
	Argon2Params                   Argon2Params
	RateLimit                      RateLimitConfig
	PasswordResetRateLimit         PasswordResetRateLimitConfig
	ResetRedeemRateLimit           IPRateLimitConfig
	MobilePairingExchangeRateLimit IPRateLimitConfig
	OnSessionRevoked               func(sessionID string, reason OAuthTeardownReason)
	OnWorkspaceRevoked             func(workspaceID string)
	OnAdminRevoked                 func(workspaceID string)
	OnWorkspaceChange              func(wsync.Change)
	OnMCPToolsChanged              func(credID string)
	OnMCPCredentialRevoked         func(credID string)
	OnMCPWorkspaceDisabled         func(workspaceID string)
	OAuthPushRelay                 OAuthPushRelayHook
	OIDCHTTPClient                 *http.Client
	ProviderNetwork                outbound.Network
	CIMDFetcher                    *outbound.CIMDFetcher
	CIMDFetchRateLimit             IPRateLimitConfig
}

// User represents a public-safe view of an Outpost User.
type User struct {
	ID          string    `json:"id"`
	WorkspaceID string    `json:"workspace_id"`
	Email       string    `json:"email"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	IsAdmin     bool      `json:"is_admin"`
	Status      string    `json:"status"`
	TOTPEnabled bool      `json:"totp_enabled"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// SecurityActivityItem is a single read-only entry in a User's own security activity log.
type SecurityActivityItem struct {
	ID         string          `json:"id"`
	ActorType  string          `json:"actor_type"`
	ActorID    string          `json:"actor_id"`
	Action     string          `json:"action"`
	TargetType *string         `json:"target_type,omitempty"`
	TargetID   *string         `json:"target_id,omitempty"`
	ClientIP   *string         `json:"client_ip,omitempty"`
	Metadata   json.RawMessage `json:"metadata"`
	CreatedAt  time.Time       `json:"created_at"`
}

// Service owns built-in authentication, first-run setup, TOTP MFA, server-side
// web sessions, step-up verification, and User security activity queries.
type Service struct {
	store                  *db.Store
	crypto                 *crypto.Service
	drive                  WorkspaceStorageLifecycle
	accountEmailQueue      atomic.Pointer[accountEmailQueueHolder]
	oauthPushRelay         atomic.Pointer[oauthPushRelayHolder]
	provisioners           []WorkspaceProvisioner
	clock                  clock.Clock
	cfgFn                  func() *config.Config
	reloadConfig           func(ctx context.Context) error
	applyConfig            func(*config.Config)
	settingsLock           OperationalSettingsLocker
	logger                 *slog.Logger
	argon2                 Argon2Params
	limiter                *LoginRateLimiter
	resetRequestLimiter    *PasswordResetRateLimiter
	resetRedeemLimiter     *IPRateLimiter
	mobilePairingLimiter   *IPRateLimiter
	mcpAuthLimiter         *MCPAuthFailureRateLimiter
	cimdFetchLimiter       *IPRateLimiter
	dcrLimiter             *MCPDCRRateLimiter
	cimdFetcher            *outbound.CIMDFetcher
	mcpLastTouchMu         sync.Mutex
	mcpLastTouch           map[string]time.Time
	onSessionRevoked       func(sessionID string, reason OAuthTeardownReason)
	onWorkspaceRevoked     func(workspaceID string)
	onAdminRevoked         func(workspaceID string)
	onWorkspaceChange      func(wsync.Change)
	onMCPToolsChanged      func(credID string)
	onMCPCredentialRevoked func(credID string)
	onMCPWorkspaceDisabled func(workspaceID string)
	oidcHTTPClient         *http.Client
	masterKeyDownloadsMu   sync.Mutex
	masterKeyDownloads     map[string]time.Time

	dummyHashOnce sync.Once
	dummyHash     string
}

// NewService constructs an auth Service.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("auth: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("auth: crypto service is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	cfgFn := opts.Config
	if cfgFn == nil {
		defCfg, err := config.Resolve(config.Input{})
		if err != nil {
			return nil, err
		}
		cfgFn = func() *config.Config { return defCfg }
	}
	settingsLock := opts.SettingsLock
	if settingsLock == nil {
		if opts.ApplyConfig != nil {
			return nil, errors.New("auth: operational settings lock is required when ApplyConfig is configured")
		}
		settingsLock = &localSettingsLocker{}
	}
	params := opts.Argon2Params.withDefaults()
	cimdFetcher := opts.CIMDFetcher
	if cimdFetcher == nil {
		cimdFetcher = outbound.NewCIMDFetcher(outbound.CIMDFetcherOptions{
			Network: opts.ProviderNetwork,
			Now:     clk.Now,
		})
	}
	cimdLimitCfg := opts.CIMDFetchRateLimit
	if cimdLimitCfg.MaxIPAttempts <= 0 {
		cimdLimitCfg.MaxIPAttempts = MCPCIMDFetchIPLimit
	}
	if cimdLimitCfg.Window <= 0 {
		cimdLimitCfg.Window = MCPCIMDFetchIPWindow
	}
	mobilePairingLimitCfg := opts.MobilePairingExchangeRateLimit
	if mobilePairingLimitCfg.MaxIPAttempts <= 0 {
		mobilePairingLimitCfg.MaxIPAttempts = DefaultMobilePairingExchangeIPLimit
	}
	if mobilePairingLimitCfg.Window <= 0 {
		mobilePairingLimitCfg.Window = DefaultMobilePairingExchangeWindow
	}

	svc := &Service{
		store:                  opts.Store,
		crypto:                 opts.Crypto,
		drive:                  opts.Drive,
		provisioners:           opts.Provisioners,
		clock:                  clk,
		cfgFn:                  cfgFn,
		reloadConfig:           opts.ReloadConfig,
		applyConfig:            opts.ApplyConfig,
		settingsLock:           settingsLock,
		logger:                 logger,
		argon2:                 params,
		limiter:                NewLoginRateLimiter(clk, opts.RateLimit),
		resetRequestLimiter:    NewPasswordResetRateLimiter(clk, opts.PasswordResetRateLimit),
		resetRedeemLimiter:     NewIPRateLimiter(clk, opts.ResetRedeemRateLimit),
		mobilePairingLimiter:   NewIPRateLimiter(clk, mobilePairingLimitCfg),
		mcpAuthLimiter:         NewMCPAuthFailureRateLimiter(clk),
		cimdFetchLimiter:       NewIPRateLimiter(clk, cimdLimitCfg),
		dcrLimiter:             NewMCPDCRRateLimiter(clk),
		cimdFetcher:            cimdFetcher,
		mcpLastTouch:           make(map[string]time.Time),
		onSessionRevoked:       opts.OnSessionRevoked,
		onWorkspaceRevoked:     opts.OnWorkspaceRevoked,
		onAdminRevoked:         opts.OnAdminRevoked,
		onWorkspaceChange:      opts.OnWorkspaceChange,
		onMCPToolsChanged:      opts.OnMCPToolsChanged,
		onMCPCredentialRevoked: opts.OnMCPCredentialRevoked,
		onMCPWorkspaceDisabled: opts.OnMCPWorkspaceDisabled,
		oidcHTTPClient:         oidcHTTPClient(opts.OIDCHTTPClient),
	}
	if opts.AccountEmailQueue != nil {
		svc.SetAccountEmailQueue(opts.AccountEmailQueue)
	}
	if opts.OAuthPushRelay != nil {
		svc.SetOAuthPushRelayHook(opts.OAuthPushRelay)
	}
	return svc, nil
}

// SetAccountEmailQueue binds the outbound account-email queue seam after the
// durable job manager is constructed.
func (s *Service) SetAccountEmailQueue(q AccountEmailQueue) {
	if q == nil {
		s.accountEmailQueue.Store(nil)
		return
	}
	s.accountEmailQueue.Store(&accountEmailQueueHolder{queue: q})
}

func (s *Service) emailQueue() AccountEmailQueue {
	if h := s.accountEmailQueue.Load(); h != nil {
		return h.queue
	}
	return nil
}

func (s *Service) withSettingsLock(fn func() error) error {
	return s.settingsLock.WithOperationalSettingsLock(fn)
}

// WithInviteStorageLock serializes invite storage writes with Workspace and
// Instance storage updates while preserving the settingsMu -> storageUpdates lock order.
func (s *Service) WithInviteStorageLock(fn func() error) error {
	if s.drive != nil {
		return s.drive.WithInviteStorageLock(fn)
	}
	return s.withSettingsLock(fn)
}

// Clock returns the clock used by the auth service for session timestamps and expiries.
func (s *Service) Clock() clock.Clock {
	return s.clock
}

// Authenticate accepts credentials strictly isolated by request surface:
//   - /mcp (and /mcp/*) accepts only MCP Access Tokens (op_mcp_...) or MCP
//     OAuth 2.1 Bearer access tokens, rejecting sessions, Basic Auth, DAV App
//     Passwords, and REST/DAV OAuth tokens.
//   - All other surfaces (/api/v1/* including /api/v1/auth/logout, /dav/*)
//     accept only web sessions or REST/DAV OAuth Bearer tokens, rejecting MCP
//     Access Tokens and MCP OAuth tokens (mcp scope, MCP resource, or purpose='mcp').
func (s *Service) Authenticate(ctx context.Context, r *http.Request) (*authctx.Principal, error) {
	if isMCPSurfaceRequest(r) {
		return s.authenticateMCP(ctx, r)
	}
	if values := r.Header.Values("Authorization"); len(values) != 0 {
		fields := strings.Fields(values[0])
		if len(values) != 1 || len(fields) != 2 || !strings.EqualFold(fields[0], "Bearer") {
			return nil, authctx.ErrUnauthenticated
		}
		if strings.HasPrefix(fields[1], MCPAccessTokenScheme) {
			return nil, authctx.ErrUnauthenticated
		}
		return s.authenticateOAuth(ctx, fields[1])
	}
	return s.AuthenticateSession(ctx, r)
}

// GetUser returns the public profile of userID.
func (s *Service) GetUser(ctx context.Context, userID string) (*User, error) {
	row, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	u := userRecordFromByIDRow(row).toPublic()
	return &u, nil
}

// ListSecurityActivity returns keyset-paginated read-only security events from
// audit_logs scoped strictly to workspaceID.
func (s *Service) ListSecurityActivity(ctx context.Context, workspaceID, rawCursor string, limit int) (pagination.Page[SecurityActivityItem], error) {
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[SecurityActivityItem]{}, err
	}

	wsNull := sql.NullString{String: workspaceID, Valid: true}
	var rows []sqlcgen.AuditLog
	if strings.TrimSpace(rawCursor) == "" {
		rows, err = s.store.Queries().ListUserSecurityActivityFirstPage(ctx, sqlcgen.ListUserSecurityActivityFirstPageParams{
			WorkspaceID: wsNull,
			Limit:       int64(normLimit + 1),
		})
	} else {
		cur, cerr := pagination.DecodeCursor(rawCursor)
		if cerr != nil {
			return pagination.Page[SecurityActivityItem]{}, cerr
		}
		rows, err = s.store.Queries().ListUserSecurityActivityAfterCursor(ctx, sqlcgen.ListUserSecurityActivityAfterCursorParams{
			WorkspaceID: wsNull,
			CreatedAt:   cur.Timestamp,
			CreatedAt_2: cur.Timestamp,
			ID:          cur.ID,
			Limit:       int64(normLimit + 1),
		})
	}
	if err != nil {
		return pagination.Page[SecurityActivityItem]{}, err
	}

	items := make([]SecurityActivityItem, 0, len(rows))
	rawByID := make(map[string]string, len(rows))
	for _, r := range rows {
		items = append(items, activityFromAuditRow(r))
		rawByID[r.ID] = r.CreatedAt
	}

	return pagination.BuildPage(items, normLimit, func(it SecurityActivityItem) pagination.Cursor {
		return pagination.Cursor{
			Timestamp: rawByID[it.ID],
			ID:        it.ID,
		}
	})
}

// PruneExpiredAuthState removes expired sessions, MFA challenges, reset links,
// OAuth state, and stale dynamically registered MCP clients (unapproved >24h,
// idle zero-grant >90d).
func (s *Service) PruneExpiredAuthState(ctx context.Context) (int64, error) {
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	var total int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n1, err := q.DeleteExpiredOrRevokedSessions(ctx, sqlcgen.DeleteExpiredOrRevokedSessionsParams{
			IdleExpiresAt:     nowStr,
			AbsoluteExpiresAt: nowStr,
		})
		if err != nil {
			return err
		}
		n2, err := q.DeleteExpiredMFAChallenges(ctx, nowStr)
		if err != nil {
			return err
		}
		n3, err := q.DeleteExpiredResetLinks(ctx, nowStr)
		if err != nil {
			return err
		}
		total = n1 + n2 + n3
		for _, prune := range []func(context.Context, string) (int64, error){
			q.DeleteExpiredOAuthApprovals, q.DeleteExpiredOAuthCodes, q.DeleteExpiredOAuthAccess, q.DeleteExpiredOAuthFamilies, q.DeleteExpiredOIDCFlows, q.DeleteExpiredMobilePairingCodes,
		} {
			n, err := prune(ctx, nowStr)
			if err != nil {
				return err
			}
			total += n
		}
		nUnapprovedDCR, err := q.DeleteUnapprovedDCRClientsBefore(ctx, db.FormatTime(now.Add(-dcrUnapprovedRetention)))
		if err != nil {
			return err
		}
		nIdleDCR, err := q.DeleteIdleDCRClientsBefore(ctx, nullStr(db.FormatTime(now.Add(-dcrIdleRetention))))
		if err != nil {
			return err
		}
		total += nUnapprovedDCR + nIdleDCR
		n, err := q.ClearOAuthRetryEnvelopes(ctx, sqlcgen.ClearOAuthRetryEnvelopesParams{
			LongLivedBefore: db.FormatTime(now.Add(-longLivedRefreshGrace)),
			DefaultBefore:   db.FormatTime(now.Add(-refreshGrace)),
		})
		if err != nil {
			return err
		}
		total += n
		driveRevCutoff := db.FormatTime(now.Add(-driveRevocationRetention))
		nDriveRev, err := q.DeleteExpiredOAuthDriveRevocations(ctx, driveRevCutoff)
		if err != nil {
			return err
		}
		nDriveRevTok, err := q.DeleteExpiredOAuthDriveRevocationTokens(ctx, driveRevCutoff)
		if err != nil {
			return err
		}
		total += nDriveRev + nDriveRevTok
		nInviteStorage, err := q.DeleteExpiredInviteStorageAssignments(ctx, db.FormatTime(now.Add(-inviteStoragePruneGrace)))
		total += nInviteStorage
		return err
	})
	return total, err
}

type auditEntry struct {
	WorkspaceID string
	ActorType   string
	ActorID     string
	Action      string
	TargetType  string
	TargetID    string
	ClientIP    string
	Metadata    map[string]any
}

func (s *Service) recordAuditBestEffort(ctx context.Context, e auditEntry) {
	nowStr := db.FormatTime(s.clock.Now())
	if err := insertAuditLog(ctx, s.store.WriteQueries(), nowStr, e); err != nil {
		s.logger.WarnContext(ctx, "failed to write audit log", "action", e.Action, "error", err)
	}
}

func insertAuditLog(ctx context.Context, q *sqlcgen.Queries, nowStr string, e auditEntry) error {
	audID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	metaJSON := "{}"
	if len(e.Metadata) > 0 {
		if b, merr := json.Marshal(e.Metadata); merr == nil {
			metaJSON = string(b)
		}
	}
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           audID,
		WorkspaceID:  nullStr(e.WorkspaceID),
		ActorType:    e.ActorType,
		ActorID:      e.ActorID,
		Action:       e.Action,
		TargetType:   nullStr(e.TargetType),
		TargetID:     nullStr(e.TargetID),
		ClientIp:     nullStr(strings.TrimSpace(e.ClientIP)),
		MetadataJson: metaJSON,
		CreatedAt:    nowStr,
	})
}

func nullStr(v string) sql.NullString {
	if v == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: v, Valid: true}
}

func hashOpaqueToken(purpose, raw string) string {
	h := sha256.New()
	h.Write([]byte("outpost:v1:"))
	h.Write([]byte(purpose))
	h.Write([]byte(":"))
	h.Write([]byte(raw))
	return hex.EncodeToString(h.Sum(nil))
}

func generateOpaqueToken(numBytes int) (string, error) {
	b := make([]byte, numBytes)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return "", fmt.Errorf("auth: generate random token: %w", err)
	}
	defer clear(b)
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func newInternalID(prefix string) (string, error) {
	u, err := uuid.NewV7()
	if err != nil {
		return "", fmt.Errorf("auth: generate %s id: %w", prefix, err)
	}
	return prefix + "_" + u.String(), nil
}

func parseTimestamp(raw string) (time.Time, error) {
	if t, err := time.Parse(db.TimestampFormat, raw); err == nil {
		return t.UTC(), nil
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, err
	}
	return t.UTC(), nil
}

func sanitizeUserAgent(ua string) string {
	ua = strings.TrimSpace(ua)
	if len(ua) > 512 {
		ua = ua[:512]
	}
	return ua
}

func normalizeAndValidateEmail(raw string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(raw))
	if email == "" || len(email) > 254 {
		return "", fmt.Errorf("%w: valid email address is required", ErrValidation)
	}
	if strings.ContainsAny(email, " \t\r\n") {
		return "", fmt.Errorf("%w: email must not contain whitespace", ErrValidation)
	}
	local, domain, ok := strings.Cut(email, "@")
	if !ok || local == "" || domain == "" || strings.Contains(domain, "@") {
		return "", fmt.Errorf("%w: valid email address is required", ErrValidation)
	}
	return email, nil
}

func normalizeAndValidateUsername(raw string) (string, error) {
	u := strings.ToLower(strings.TrimSpace(raw))
	if len(u) < 2 || len(u) > 64 {
		return "", fmt.Errorf("%w: username must be between 2 and 64 characters", ErrValidation)
	}
	for i := 0; i < len(u); i++ {
		c := u[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		isPunct := c == '.' || c == '_' || c == '-'
		if !isAlphaNum && !isPunct {
			return "", fmt.Errorf("%w: username may only contain lowercase letters, digits, '.', '_', or '-'", ErrValidation)
		}
		if (i == 0 || i == len(u)-1) && !isAlphaNum {
			return "", fmt.Errorf("%w: username must start and end with a letter or digit", ErrValidation)
		}
	}
	return u, nil
}

func deriveUsernameFromEmail(email string) string {
	local, _, _ := strings.Cut(email, "@")
	var b strings.Builder
	for i := 0; i < len(local) && b.Len() < 32; i++ {
		c := local[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-' {
			b.WriteByte(c)
		}
	}
	s := strings.Trim(b.String(), "._-")
	if len(s) < 2 {
		return "admin"
	}
	return s
}

func buildStorageSlug(username, userID string) string {
	var b strings.Builder
	for i := 0; i < len(username) && b.Len() < 32; i++ {
		c := username[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' {
			b.WriteByte(c)
		} else {
			b.WriteByte('-')
		}
	}
	base := strings.Trim(b.String(), "-")
	if base == "" {
		base = "user"
	}
	suffix := userID
	if len(suffix) > 8 {
		suffix = suffix[len(suffix)-8:]
	}
	return base + "-" + suffix
}

type userRecord struct {
	ID                  string
	WorkspaceID         string
	Email               string
	Username            string
	DisplayName         string
	IsAdmin             bool
	Status              string
	TOTPEnabled         bool
	TOTPSecretEncrypted sql.NullString
	TOTPLastUsedStep    sql.NullInt64
	AuthGeneration      int64
	CreatedAt           string
	UpdatedAt           string
}

func (u userRecord) toPublic() User {
	createdAt, _ := parseTimestamp(u.CreatedAt)
	updatedAt, _ := parseTimestamp(u.UpdatedAt)
	return User{
		ID:          u.ID,
		WorkspaceID: u.WorkspaceID,
		Email:       u.Email,
		Username:    u.Username,
		DisplayName: u.DisplayName,
		IsAdmin:     u.IsAdmin,
		Status:      u.Status,
		TOTPEnabled: u.TOTPEnabled,
		CreatedAt:   createdAt,
		UpdatedAt:   updatedAt,
	}
}

func userRecordFromByIDRow(r sqlcgen.GetUserWithWorkspaceByIDRow) userRecord {
	return userRecord{
		ID:                  r.ID,
		WorkspaceID:         r.WorkspaceID,
		Email:               r.Email,
		Username:            r.Username,
		DisplayName:         r.DisplayName,
		IsAdmin:             r.IsAdmin != 0,
		Status:              r.Status,
		TOTPEnabled:         r.TotpEnabled != 0,
		TOTPSecretEncrypted: r.TotpSecretEncrypted,
		TOTPLastUsedStep:    r.TotpLastUsedStep,
		AuthGeneration:      r.AuthGeneration,
		CreatedAt:           r.CreatedAt,
		UpdatedAt:           r.UpdatedAt,
	}
}

func userRecordFromByIdentifierRow(r sqlcgen.GetUserWithWorkspaceByIdentifierRow) userRecord {
	return userRecord{
		ID:                  r.ID,
		WorkspaceID:         r.WorkspaceID,
		Email:               r.Email,
		Username:            r.Username,
		DisplayName:         r.DisplayName,
		IsAdmin:             r.IsAdmin != 0,
		Status:              r.Status,
		TOTPEnabled:         r.TotpEnabled != 0,
		TOTPSecretEncrypted: r.TotpSecretEncrypted,
		TOTPLastUsedStep:    r.TotpLastUsedStep,
		AuthGeneration:      r.AuthGeneration,
		CreatedAt:           r.CreatedAt,
		UpdatedAt:           r.UpdatedAt,
	}
}

func userFromInsertRow(r sqlcgen.InsertUserRow, workspaceID string) User {
	createdAt, _ := parseTimestamp(r.CreatedAt)
	updatedAt, _ := parseTimestamp(r.UpdatedAt)
	return User{
		ID:          r.ID,
		WorkspaceID: workspaceID,
		Email:       r.Email,
		Username:    r.Username,
		DisplayName: r.DisplayName,
		IsAdmin:     r.IsAdmin != 0,
		Status:      r.Status,
		TOTPEnabled: r.TotpEnabled != 0,
		CreatedAt:   createdAt,
		UpdatedAt:   updatedAt,
	}
}

func activityFromAuditRow(r sqlcgen.AuditLog) SecurityActivityItem {
	createdAt, _ := parseTimestamp(r.CreatedAt)
	item := SecurityActivityItem{
		ID:        r.ID,
		ActorType: r.ActorType,
		ActorID:   r.ActorID,
		Action:    r.Action,
		Metadata:  json.RawMessage(r.MetadataJson),
		CreatedAt: createdAt,
	}
	if r.TargetType.Valid {
		v := r.TargetType.String
		item.TargetType = &v
	}
	if r.TargetID.Valid {
		v := r.TargetID.String
		item.TargetID = &v
	}
	if r.ClientIp.Valid {
		v := r.ClientIp.String
		item.ClientIP = &v
	}
	if len(item.Metadata) == 0 {
		item.Metadata = json.RawMessage(`{}`)
	}
	return item
}
