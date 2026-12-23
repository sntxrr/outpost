// Package mobilepush manages Instance enrollment, encrypted Ed25519 signing
// keys, weekly Push Relay heartbeats, operator notices, and revocation handling
// for Outpost's zero-content mobile push stack.
package mobilepush

import (
	"context"
	"crypto/ed25519"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	StatusDisabled = "disabled"
	StatusEnabled  = "enabled"
	StatusRevoked  = "revoked"

	// JobKindHeartbeat is the periodic PoolMaintenance job that sends a weekly
	// signed heartbeat to the Push Relay while mobile push is enabled and not revoked.
	JobKindHeartbeat = "maintenance.mobile_push_heartbeat"

	// JobKindConfigEnroll is the durable PoolIO job that performs config-managed
	// startup enrollment with exponential retry backoff without blocking boot.
	JobKindConfigEnroll = "maintenance.mobile_push_enroll"

	// JobKindDeliver is the PoolIO worker that sends zero-content notify,
	// Android dismiss, and Android/iOS sweep pushes through the Push Relay.
	JobKindDeliver = "mobilepush.deliver"

	// JobKindDrainUnregisterOutbox is the PoolIO worker that drains
	// mobile_push_unregister_outbox via signed POST /v1/devices/unregister calls.
	JobKindDrainUnregisterOutbox = "mobilepush.drain_unregister_outbox"

	// JobKindSweepUnregisterOutbox is the periodic PoolMaintenance safety-net
	// sweep that wakes JobKindDrainUnregisterOutbox on PoolIO only when rows
	// remain in mobile_push_unregister_outbox (keeping PoolIO idle otherwise).
	JobKindSweepUnregisterOutbox = "maintenance.mobile_push_outbox_sweep"

	// JobKindPruneInactiveDevices is the daily PoolMaintenance job that prunes
	// inactive browser push subscriptions and mobile push devices after 90 days.
	JobKindPruneInactiveDevices = "maintenance.prune_inactive_push_devices"

	// WeeklyHeartbeatInterval is the cadence of the signed relay heartbeat job.
	WeeklyHeartbeatInterval = 7 * 24 * time.Hour

	// OutboxDrainSweepInterval is the periodic safety-net sweep for
	// mobile_push_unregister_outbox so no row can ever remain stranded across a
	// narrow completion-vs-dedupe window or after offline CLI recovery.
	OutboxDrainSweepInterval = 15 * time.Minute

	// InactivePushDeviceRetentionDays is the inactivity window after which
	// browser and mobile push sign-ups are pruned automatically.
	InactivePushDeviceRetentionDays = 90
	InactivePushDeviceRetention     = InactivePushDeviceRetentionDays * 24 * time.Hour

	RegistrationStatePending         = "pending"
	RegistrationStateActive          = "active"
	RegistrationStateNeedsReregister = "needs_reregister"

	configEnrollMaxAttempts = 8
	outboxDrainMaxAttempts  = 8
	deliverMaxAttempts      = 5

	defaultRevokedReason = "Instance access was revoked by the Push Relay"
)

var (
	ErrValidation          = errors.New("mobilepush: validation failed")
	ErrEnrollmentRequired  = errors.New("mobilepush: enrollment is required before enabling mobile push")
	ErrInstanceRevoked     = errors.New("mobilepush: mobile push access has been revoked by the Push Relay")
	ErrRelayUnavailable    = errors.New("mobilepush: Push Relay is unreachable or rejected the request")
	ErrDisabled            = errors.New("mobilepush: mobile push notifications are not active on this Instance")
	ErrNotFound            = errors.New("mobilepush: mobile push device not found")
	ErrMobileOAuthRequired = errors.New("mobilepush: mobile push device registration requires an outpost-mobile OAuth token")
	ErrStaleKeyCounter     = errors.New("mobilepush: key_counter must strictly increase")
	ErrChallengeInvalid    = errors.New("mobilepush: device ownership challenge is invalid or expired")
	ErrDeviceUnregistered  = errors.New("mobilepush: device push token is no longer registered upstream")
	ErrRelayRateLimited    = errors.New("mobilepush: Push Relay rate limit exceeded")
	ErrReregisterRequired  = errors.New("mobilepush: Instance re-enrolled with Push Relay; device must re-register")
)

// OperationalSettingsLock serializes Instance operational-settings writes
// across settings.Service and mobilepush.Service.
type OperationalSettingsLock interface {
	WithOperationalSettingsLock(fn func() error) error
}

// ReenrolledHook is invoked after an Instance automatically re-enrolls upon
// receiving 404 instance_not_found from the Push Relay, allowing #1178 to mark
// stored mobile_push_devices rows as needs_reregister.
type ReenrolledHook func(ctx context.Context, newRelayInstanceID string) error

// Notice is a capped plain-text Push Relay operator notice shown in Admin.
type Notice struct {
	ID          string `json:"id" doc:"Stable operator notice identifier."`
	Text        string `json:"text" doc:"Plain-text operator notice body (capped to 500 characters)."`
	PublishedAt string `json:"published_at" doc:"UTC RFC 3339 timestamp when the notice was published."`
}

// AdminStatus is the Admin-facing status payload returned by
// GET /api/v1/admin/mobile-push and POST /api/v1/admin/mobile-push/enroll.
type AdminStatus struct {
	Status             string     `json:"status" enum:"disabled,enabled,revoked" doc:"Current mobile push lifecycle state on this Instance."`
	ManagedByConfig    bool       `json:"managed_by_config" doc:"True when mobile_push.enabled is supplied by environment variable or outpost.toml."`
	Locked             bool       `json:"locked" doc:"True when mobile_push.enabled is locked against live Admin UI edits."`
	ContactEmail       string     `json:"contact_email" doc:"Optional contact email shared with the Push Relay operator."`
	ContactEmailLocked bool       `json:"contact_email_locked" doc:"True when mobile_push.contact_email is locked by environment variable or outpost.toml."`
	RelayInstanceID    *string    `json:"relay_instance_id,omitempty" doc:"Opaque Push Relay Instance ID once enrolled."`
	UsingCustomRelay   bool       `json:"using_custom_relay" doc:"True when mobile_push.relay_url overrides the official Push Relay URL."`
	EnrolledAt         *time.Time `json:"enrolled_at,omitempty" doc:"Timestamp when the Instance enrolled with the Push Relay (UTC RFC 3339)."`
	LastHeartbeatAt    *time.Time `json:"last_heartbeat_at,omitempty" doc:"Timestamp of the last successful weekly Push Relay heartbeat (UTC RFC 3339)."`
	RevokedAt          *time.Time `json:"revoked_at,omitempty" doc:"Timestamp when the Push Relay revoked this Instance (UTC RFC 3339)."`
	RevokedReason      *string    `json:"revoked_reason,omitempty" doc:"Plain-text revocation reason reported by the Push Relay."`
	Notices            []Notice   `json:"notices" nullable:"false" doc:"Active plain-text Push Relay operator notices (at most 5)."`
}

// WorkspacePreferences supplies Workspace-level preferences needed when
// delivering zero-content mobile pushes (badge_mode for iOS badge counts and
// calendar timezone for live pre-send resolution checks).
type WorkspacePreferences struct {
	BadgeMode string
	Timezone  string
}

// Options configures a mobilepush Service.
type Options struct {
	Store                *db.Store
	Crypto               *crypto.Service
	Jobs                 *jobs.Manager
	Config               func() *config.Config
	ApplyConfig          func(*config.Config)
	SettingsLock         OperationalSettingsLock
	AuthorizeMutation    httpx.AuthorizeMutationFunc
	AdminStream          *adminstream.Hub
	OnWorkspaceChange    func(wsync.Change)
	Clock                clock.Clock
	Logger               *slog.Logger
	ProviderNetwork      outbound.Network
	OutpostVersion       string
	OnReenrolled         ReenrolledHook
	WorkspacePreferences func(ctx context.Context, workspaceID string) (WorkspacePreferences, error)
	FallbackTimezone     func(ctx context.Context, workspaceID string) string
}

// Service owns Instance-level Push Relay enrollment, signing keys, weekly
// heartbeats, operator notices, and revocation state.
type Service struct {
	store             *db.Store
	crypto            *crypto.Service
	jobs              *jobs.Manager
	cfgFn             func() *config.Config
	applyConfig       func(*config.Config)
	settingsLock      OperationalSettingsLock
	authorize         httpx.AuthorizeMutationFunc
	adminStream       *adminstream.Hub
	onWorkspaceChange func(wsync.Change)
	clock             clock.Clock
	logger            *slog.Logger
	relay             *RelayClient
	outpostVersion    string
	workspacePrefsFn  func(ctx context.Context, workspaceID string) (WorkspacePreferences, error)

	opMu               sync.Mutex
	deviceRelayMu      sync.Mutex // serializes relay device register + commit against outbox unregister (always acquired before opMu)
	keyMu              sync.Mutex
	signingKey         ed25519.PrivateKey
	onReenrolledMu     sync.RWMutex
	onReenrolled       ReenrolledHook
	fallbackTimezoneMu sync.RWMutex
	fallbackTimezoneFn func(ctx context.Context, workspaceID string) string
	drainPending       atomic.Bool
}

// NewService constructs a mobilepush Service.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("mobilepush: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("mobilepush: crypto service is required")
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
	outpostVer := strings.TrimSpace(opts.OutpostVersion)
	if outpostVer == "" {
		outpostVer = version.ServerVersion
	}
	return &Service{
		store:              opts.Store,
		crypto:             opts.Crypto,
		jobs:               opts.Jobs,
		cfgFn:              cfgFn,
		applyConfig:        opts.ApplyConfig,
		settingsLock:       opts.SettingsLock,
		authorize:          opts.AuthorizeMutation,
		adminStream:        opts.AdminStream,
		onWorkspaceChange:  opts.OnWorkspaceChange,
		clock:              clk,
		logger:             logger,
		relay:              NewRelayClient(cfgFn, clk, opts.ProviderNetwork),
		outpostVersion:     outpostVer,
		onReenrolled:       opts.OnReenrolled,
		workspacePrefsFn:   opts.WorkspacePreferences,
		fallbackTimezoneFn: opts.FallbackTimezone,
	}, nil
}

// Close zeroizes cached Ed25519 key material and closes idle relay HTTP connections.
func (s *Service) Close() {
	s.keyMu.Lock()
	if len(s.signingKey) > 0 {
		clear(s.signingKey)
		s.signingKey = nil
	}
	s.keyMu.Unlock()
	if s.relay != nil {
		s.relay.Close()
	}
}

// SetOnReenrolled registers the callback invoked when the Instance
// automatically re-enrolls after a 404 instance_not_found response from the relay.
func (s *Service) SetOnReenrolled(fn ReenrolledHook) {
	s.onReenrolledMu.Lock()
	s.onReenrolled = fn
	s.onReenrolledMu.Unlock()
}

func (s *Service) reenrolledHook() ReenrolledHook {
	s.onReenrolledMu.RLock()
	defer s.onReenrolledMu.RUnlock()
	return s.onReenrolled
}

// SetFallbackTimezone wires the Workspace fallback timezone lookup (matching
// pushcoord.Coordinator.WorkspaceFallbackTimezone) used when a Workspace has no
// explicit calendar_timezone preference set.
func (s *Service) SetFallbackTimezone(fn func(ctx context.Context, workspaceID string) string) {
	s.fallbackTimezoneMu.Lock()
	s.fallbackTimezoneFn = fn
	s.fallbackTimezoneMu.Unlock()
}

func (s *Service) fallbackTimezone(ctx context.Context, workspaceID string) string {
	s.fallbackTimezoneMu.RLock()
	fn := s.fallbackTimezoneFn
	s.fallbackTimezoneMu.RUnlock()
	if fn == nil {
		return ""
	}
	return strings.TrimSpace(fn(ctx, workspaceID))
}

// RelayClient returns the underlying signed Push Relay client for sibling
// mobile push workers (such as device registration and delivery in #1178).
func (s *Service) RelayClient() *RelayClient {
	return s.relay
}

// SigningKeyAndInstanceID returns the decrypted Instance Ed25519 signing key
// and active relay_instance_id when enrolled and not revoked.
func (s *Service) SigningKeyAndInstanceID(ctx context.Context) (ed25519.PrivateKey, string, error) {
	st, err := s.loadState(ctx)
	if err != nil {
		return nil, "", err
	}
	if st.RevokedAt != nil {
		return nil, "", ErrInstanceRevoked
	}
	if st.RelayInstanceID == "" {
		return nil, "", ErrEnrollmentRequired
	}
	key, err := s.loadOrCreateSigningKey(ctx)
	if err != nil {
		return nil, "", err
	}
	return key, st.RelayInstanceID, nil
}

// RegisterJobs registers the config-managed enrollment worker (PoolIO),
// unregister outbox drainer (PoolIO), weekly Push Relay heartbeat job
// (PoolMaintenance), and 90-day inactive push device pruning job (PoolMaintenance).
func (s *Service) RegisterJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return errors.New("mobilepush: jobs manager is required")
	}
	s.jobs = mgr
	if err := mgr.Register(JobKindConfigEnroll, jobs.PoolIO, func(ctx context.Context, _ jobs.RunContext) error {
		return s.EnsureConfigManagedEnrollment(ctx)
	}); err != nil {
		return err
	}
	if err := mgr.Register(JobKindDeliver, jobs.PoolIO, s.runDeliverJob); err != nil {
		return err
	}
	if err := mgr.Register(JobKindDrainUnregisterOutbox, jobs.PoolIO, func(ctx context.Context, _ jobs.RunContext) error {
		return s.DrainUnregisterOutbox(ctx)
	}); err != nil {
		return err
	}
	if err := mgr.Register(JobKindSweepUnregisterOutbox, jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		s.WakeUnregisterOutbox(ctx)
		return nil
	}); err != nil {
		return err
	}
	if err := mgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        JobKindSweepUnregisterOutbox,
		Pool:        jobs.PoolMaintenance,
		Interval:    OutboxDrainSweepInterval,
		DedupeKey:   "periodic:" + JobKindSweepUnregisterOutbox,
		MaxAttempts: 3,
	}); err != nil {
		return err
	}
	if err := mgr.Register(JobKindHeartbeat, jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		return s.RunHeartbeat(ctx)
	}); err != nil {
		return err
	}
	if err := mgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        JobKindHeartbeat,
		Pool:        jobs.PoolMaintenance,
		Interval:    WeeklyHeartbeatInterval,
		DedupeKey:   "weekly:" + JobKindHeartbeat,
		MaxAttempts: 3,
	}); err != nil {
		return err
	}
	if err := mgr.Register(JobKindPruneInactiveDevices, jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		prunedBrowsers, prunedMobile, err := s.PruneInactivePushDevices(ctx)
		if err != nil {
			return err
		}
		if prunedBrowsers > 0 || prunedMobile > 0 {
			s.logger.InfoContext(ctx, "pruned inactive push sign-ups",
				"pruned_browsers", prunedBrowsers,
				"pruned_mobile", prunedMobile,
				"retention_days", InactivePushDeviceRetentionDays,
			)
		}
		return nil
	}); err != nil {
		return err
	}
	return mgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        JobKindPruneInactiveDevices,
		Pool:        jobs.PoolMaintenance,
		Interval:    jobs.DailyPruningInterval,
		DedupeKey:   "daily:" + JobKindPruneInactiveDevices,
		MaxAttempts: 3,
	})
}

// ScheduleConfigManagedEnrollment enqueues the durable PoolIO startup
// enrollment job when mobile_push.enabled = true is supplied by environment
// variable or outpost.toml and the Instance is not yet enrolled or revoked.
// It never blocks Instance boot on network I/O and retries automatically with
// exponential backoff if the Push Relay is transiently unreachable.
func (s *Service) ScheduleConfigManagedEnrollment(ctx context.Context) error {
	cfg := s.cfgFn()
	if cfg == nil || !cfg.MobilePush.Enabled {
		return nil
	}
	setting, ok := cfg.Setting(config.MobilePushEnabledKey)
	if !ok || (setting.Source != config.SourceEnv && setting.Source != config.SourceTOML) {
		return nil
	}
	st, err := s.loadState(ctx)
	if err != nil {
		return err
	}
	if st.RevokedAt != nil || st.RelayInstanceID != "" {
		return nil
	}
	if s.jobs == nil {
		return s.EnsureConfigManagedEnrollment(ctx)
	}
	_, err = s.jobs.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolIO,
		Kind:        JobKindConfigEnroll,
		DedupeKey:   "startup:" + JobKindConfigEnroll,
		MaxAttempts: configEnrollMaxAttempts,
	})
	return err
}

// PublishStatusUpdate reads the current mobile push status and broadcasts a
// privacy-safe mobile_push.updated event to any connected Admin SSE streams.
func (s *Service) PublishStatusUpdate(ctx context.Context) {
	if s == nil {
		return
	}
	if s.Enabled() {
		s.WakeUnregisterOutbox(ctx)
	}
	if s.adminStream == nil {
		return
	}
	st, err := s.Status(ctx)
	if err != nil {
		s.logger.WarnContext(ctx, "failed to read mobile push status for Admin SSE broadcast", "error", err)
		return
	}
	s.publishAdminUpdate(st)
}

// Enabled reports whether mobile_push.enabled is currently true in Instance config.
func (s *Service) Enabled() bool {
	cfg := s.cfgFn()
	return cfg != nil && cfg.MobilePush.Enabled
}

// CanEnqueue reports whether the Mobile Push service has a durable jobs manager
// wired for enqueueing delivery and dismissal jobs.
func (s *Service) CanEnqueue() bool {
	return s != nil && s.jobs != nil
}

// CanDeliver reports whether mobile push is enabled, has a jobs manager wired,
// is enrolled with a signing key, and is not revoked.
func (s *Service) CanDeliver() bool {
	return s != nil && s.jobs != nil && s.IsActive(context.Background())
}

// IsActive reports whether mobile push is enabled, enrolled with the Push
// Relay, has a signing key, and is not revoked. Used to populate
// features.mobile_push in GET /api/v1/me/capabilities.
func (s *Service) IsActive(ctx context.Context) bool {
	if !s.Enabled() {
		return false
	}
	q := s.store.Queries()
	st, err := loadStateTx(ctx, q)
	if err != nil || st.RelayInstanceID == "" || st.RevokedAt != nil {
		return false
	}
	hasKey, err := s.hasSigningKeyTx(ctx, q)
	return err == nil && hasKey
}

// Status returns the current Admin-facing mobile push enrollment, config-lock,
// revocation, and operator notice snapshot.
func (s *Service) Status(ctx context.Context) (AdminStatus, error) {
	st, err := s.loadState(ctx)
	if err != nil {
		return AdminStatus{}, err
	}
	return s.buildAdminStatus(s.cfgFn(), st), nil
}

func (s *Service) buildAdminStatus(cfg *config.Config, st storedState) AdminStatus {
	var (
		enabledSetting      config.ResolvedSetting
		contactEmailSetting config.ResolvedSetting
		contactEmail        string
		usingCustomRelay    bool
		enabled             bool
	)
	if cfg != nil {
		enabledSetting, _ = cfg.Setting(config.MobilePushEnabledKey)
		contactEmailSetting, _ = cfg.Setting(config.MobilePushContactEmailKey)
		contactEmail = cfg.MobilePush.ContactEmail
		usingCustomRelay = cfg.MobilePush.UsingCustomRelay()
		enabled = cfg.MobilePush.Enabled
	}
	managedByConfig := enabledSetting.Source == config.SourceEnv || enabledSetting.Source == config.SourceTOML
	status := StatusDisabled
	switch {
	case st.RevokedAt != nil:
		status = StatusRevoked
	case enabled && st.RelayInstanceID != "":
		status = StatusEnabled
	}

	out := AdminStatus{
		Status:             status,
		ManagedByConfig:    managedByConfig,
		Locked:             enabledSetting.Locked,
		ContactEmail:       contactEmail,
		ContactEmailLocked: contactEmailSetting.Locked,
		UsingCustomRelay:   usingCustomRelay,
		EnrolledAt:         cloneTimePtr(st.EnrolledAt),
		LastHeartbeatAt:    cloneTimePtr(st.LastHeartbeatAt),
		RevokedAt:          cloneTimePtr(st.RevokedAt),
		Notices:            make([]Notice, 0, len(st.Notices)),
	}
	if st.RelayInstanceID != "" {
		idCopy := st.RelayInstanceID
		out.RelayInstanceID = &idCopy
	}
	if st.RevokedReason != "" {
		reasonCopy := st.RevokedReason
		out.RevokedReason = &reasonCopy
	}
	out.Notices = append(out.Notices, st.Notices...)
	return out
}

// CheckCanEnableTx verifies inside an existing transaction that the Instance
// has an active, non-revoked enrollment before PATCH /api/v1/admin/settings
// sets mobile_push_enabled = true.
func (s *Service) CheckCanEnableTx(ctx context.Context, q *sqlcgen.Queries) error {
	st, err := loadStateTx(ctx, q)
	if err != nil {
		return err
	}
	if st.RevokedAt != nil {
		return ErrInstanceRevoked
	}
	if st.RelayInstanceID == "" {
		return ErrEnrollmentRequired
	}
	hasKey, err := s.hasSigningKeyTx(ctx, q)
	if err != nil {
		return err
	}
	if !hasKey {
		return ErrEnrollmentRequired
	}
	return nil
}

// Enroll performs one-click Admin enrollment with the Push Relay, encrypting
// and persisting the Instance Ed25519 signing key, storing non-secret
// enrollment metadata, enabling mobile_push.enabled, and writing an
// admin.mobile_push_enabled audit log entry.
func (s *Service) Enroll(
	ctx context.Context,
	p *authctx.Principal,
	contactEmail *string,
	clientIP string,
) (AdminStatus, error) {
	if p == nil {
		return AdminStatus{}, authctx.ErrUnauthenticated
	}
	if s.applyConfig == nil {
		return AdminStatus{}, errors.New("mobilepush: runtime configuration updates are unavailable")
	}

	var normalizedEmail string
	if contactEmail != nil {
		var err error
		normalizedEmail, err = config.ValidateMobilePushContactEmail(*contactEmail)
		if err != nil {
			return AdminStatus{}, fmt.Errorf("%w: %v", ErrValidation, err)
		}
	}

	s.opMu.Lock()
	defer s.opMu.Unlock()

	// Phase 1: Authorize, validate config locks, and inspect existing state
	// before making any network call.
	var (
		preState         storedState
		effectiveEmail   string
		enabledLocked    bool
		contactLocked    bool
		currentlyEnabled bool
	)
	if err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if s.authorize != nil {
			if err := s.authorize(ctx, q, p, true, true); err != nil {
				return err
			}
		}
		var err error
		preState, err = loadStateTx(ctx, q)
		return err
	}); err != nil {
		return AdminStatus{}, err
	}

	cfg := s.cfgFn()
	enabledSetting, _ := cfg.Setting(config.MobilePushEnabledKey)
	contactSetting, _ := cfg.Setting(config.MobilePushContactEmailKey)
	enabledLocked = enabledSetting.Locked
	contactLocked = contactSetting.Locked
	currentlyEnabled = cfg.MobilePush.Enabled

	if enabledLocked && !currentlyEnabled {
		return AdminStatus{}, fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MobilePushEnabledKey)
	}
	if contactLocked {
		if contactEmail != nil && normalizedEmail != cfg.MobilePush.ContactEmail {
			return AdminStatus{}, fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MobilePushContactEmailKey)
		}
		effectiveEmail = cfg.MobilePush.ContactEmail
	} else if contactEmail != nil {
		effectiveEmail = normalizedEmail
	} else {
		effectiveEmail = cfg.MobilePush.ContactEmail
	}

	if preState.RevokedAt != nil {
		return AdminStatus{}, ErrInstanceRevoked
	}
	if preState.RelayInstanceID != "" && contactEmail != nil && normalizedEmail != cfg.MobilePush.ContactEmail {
		return AdminStatus{}, fmt.Errorf("%w: contact_email cannot be changed after enrollment because the Push Relay does not update contact emails in place", ErrValidation)
	}

	// Phase 2: If not yet enrolled with the relay, generate/load the Instance
	// Ed25519 key and perform signed POST /v1/instances/enroll outside SQLite tx.
	var enrolledID string
	var newlyEnrolled bool
	if preState.RelayInstanceID == "" {
		privKey, err := s.loadOrCreateSigningKey(ctx)
		if err != nil {
			return AdminStatus{}, err
		}
		defer clear(privKey)

		pubB64 := wire.EncodeEd25519PublicKey(privKey.Public().(ed25519.PublicKey))
		resp, err := s.relay.Enroll(ctx, privKey, wire.EnrollRequest{
			PublicKeyEd25519:  pubB64,
			OutpostVersion:    s.outpostVersion,
			AdminContactEmail: effectiveEmail,
		})
		if err != nil {
			if IsInstanceRevoked(err) {
				var rerr *RelayError
				reason := defaultRevokedReason
				if errors.As(err, &rerr) && rerr.Message != "" {
					reason = rerr.Message
				}
				if merr := s.markRevokedLocked(ctx, reason); merr != nil {
					s.logger.ErrorContext(ctx, "failed to persist Push Relay revocation during enrollment", "error", merr)
				}
				return AdminStatus{}, ErrInstanceRevoked
			}
			return AdminStatus{}, fmt.Errorf("%w: %w", ErrRelayUnavailable, err)
		}
		enrolledID = resp.RelayInstanceID
		newlyEnrolled = true
	}

	// Phase 3: Commit state + operational settings + audit log atomically under
	// the operational-settings lock.
	var (
		resolved   *config.Config
		finalState storedState
	)
	commit := func() error {
		return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if s.authorize != nil {
				if err := s.authorize(ctx, q, p, true, true); err != nil {
					return err
				}
			}
			curCfg := s.cfgFn()
			curEnabledSetting, _ := curCfg.Setting(config.MobilePushEnabledKey)
			curContactSetting, _ := curCfg.Setting(config.MobilePushContactEmailKey)

			if curEnabledSetting.Locked && !curCfg.MobilePush.Enabled {
				return fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MobilePushEnabledKey)
			}
			if curContactSetting.Locked && contactEmail != nil && normalizedEmail != curCfg.MobilePush.ContactEmail {
				return fmt.Errorf("%w: %s", config.ErrSettingLocked, config.MobilePushContactEmailKey)
			}

			st, err := loadStateTx(ctx, q)
			if err != nil {
				return err
			}
			if st.RevokedAt != nil {
				return ErrInstanceRevoked
			}

			now := s.clock.Now().UTC()
			nowStr := db.FormatTime(now)
			if newlyEnrolled {
				st.RelayInstanceID = enrolledID
				st.EnrolledAt = &now
				if err := saveStateTx(ctx, q, st, nowStr); err != nil {
					return err
				}
			}

			changes := make(map[string]string, 2)
			if !curEnabledSetting.Locked {
				changes[config.MobilePushEnabledKey] = "true"
			}
			if !curContactSetting.Locked && contactEmail != nil {
				changes[config.MobilePushContactEmailKey] = effectiveEmail
			}
			nextCfg := curCfg
			if len(changes) > 0 {
				nextCfg, err = curCfg.WithOperationalSettings(changes)
				if err != nil {
					return err
				}
				for k, v := range changes {
					if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
						Key:       k,
						Value:     v,
						UpdatedAt: nowStr,
					}); err != nil {
						return err
					}
				}
			}

			if newlyEnrolled || !curCfg.MobilePush.Enabled {
				if err := insertAuditLogTx(ctx, q, nowStr, p.WorkspaceID, p.UserID, "admin.mobile_push_enabled", clientIP, map[string]any{
					"relay_instance_id": st.RelayInstanceID,
					"has_contact_email": effectiveEmail != "",
				}); err != nil {
					return err
				}
			}

			resolved = nextCfg
			finalState = st
			return nil
		})
	}

	if err := s.withSettingsLock(commit); err != nil {
		return AdminStatus{}, err
	}
	if resolved != nil {
		s.applyConfig(resolved)
	}
	status := s.buildAdminStatus(s.cfgFn(), finalState)
	s.publishAdminUpdate(status)
	s.WakeUnregisterOutbox(ctx)
	return status, nil
}

// EnsureConfigManagedEnrollment automatically enrolls the Instance on startup
// when mobile_push.enabled = true is explicitly supplied by environment
// variable or outpost.toml (counting as explicit Admin consent). Never enrolls
// when disabled, when enabled only via DB, or when already revoked.
func (s *Service) EnsureConfigManagedEnrollment(ctx context.Context) error {
	cfg := s.cfgFn()
	if cfg == nil || !cfg.MobilePush.Enabled {
		return nil
	}
	setting, ok := cfg.Setting(config.MobilePushEnabledKey)
	if !ok || (setting.Source != config.SourceEnv && setting.Source != config.SourceTOML) {
		return nil
	}

	s.opMu.Lock()
	defer s.opMu.Unlock()

	st, err := s.loadState(ctx)
	if err != nil {
		return err
	}
	if st.RevokedAt != nil {
		s.logger.WarnContext(ctx, "mobile push is revoked; skipping config-managed startup enrollment",
			"relay_instance_id", st.RelayInstanceID,
		)
		return nil
	}
	if st.RelayInstanceID != "" {
		return nil
	}
	return s.enrollConfigManagedLocked(ctx, cfg.MobilePush.ContactEmail)
}

func (s *Service) enrollConfigManagedLocked(ctx context.Context, contactEmail string) error {
	privKey, err := s.loadOrCreateSigningKey(ctx)
	if err != nil {
		return err
	}
	defer clear(privKey)

	pubB64 := wire.EncodeEd25519PublicKey(privKey.Public().(ed25519.PublicKey))
	resp, err := s.relay.Enroll(ctx, privKey, wire.EnrollRequest{
		PublicKeyEd25519:  pubB64,
		OutpostVersion:    s.outpostVersion,
		AdminContactEmail: contactEmail,
	})
	if err != nil {
		if IsInstanceRevoked(err) {
			var rerr *RelayError
			reason := defaultRevokedReason
			if errors.As(err, &rerr) && rerr.Message != "" {
				reason = rerr.Message
			}
			if merr := s.markRevokedLocked(ctx, reason); merr != nil {
				s.logger.ErrorContext(ctx, "failed to persist Push Relay revocation during config-managed enrollment", "error", merr)
			}
			return nil
		}
		return fmt.Errorf("%w: %w", ErrRelayUnavailable, err)
	}

	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	var finalState storedState
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		st, err := loadStateTx(ctx, q)
		if err != nil {
			return err
		}
		if st.RevokedAt != nil {
			finalState = st
			return nil
		}
		st.RelayInstanceID = resp.RelayInstanceID
		st.EnrolledAt = &now
		finalState = st
		return saveStateTx(ctx, q, st, nowStr)
	}); err != nil {
		return err
	}

	s.logger.InfoContext(ctx, "auto-enrolled Instance with Push Relay from config",
		"relay_instance_id", finalState.RelayInstanceID,
	)
	s.publishAdminUpdate(s.buildAdminStatus(s.cfgFn(), finalState))
	return nil
}

// RunHeartbeat sends one signed weekly heartbeat to the Push Relay when mobile
// push is enabled and not revoked. Pauses cleanly with zero network traffic
// when disabled or revoked; auto-re-enrolls on 404 instance_not_found; hard-stops
// and alerts Admins on 403 instance_revoked without ever auto-re-enrolling.
func (s *Service) RunHeartbeat(ctx context.Context) error {
	cfg := s.cfgFn()
	if cfg == nil || !cfg.MobilePush.Enabled {
		return nil
	}

	s.opMu.Lock()
	defer s.opMu.Unlock()

	// Re-check under opMu in case mobile push was disabled concurrently.
	cfg = s.cfgFn()
	if cfg == nil || !cfg.MobilePush.Enabled {
		return nil
	}

	st, err := s.loadState(ctx)
	if err != nil {
		return err
	}
	if st.RevokedAt != nil {
		return nil
	}
	if st.RelayInstanceID == "" {
		// Retry config-managed enrollment if startup enrollment failed while
		// the relay was temporarily unreachable.
		setting, _ := cfg.Setting(config.MobilePushEnabledKey)
		if setting.Source == config.SourceEnv || setting.Source == config.SourceTOML {
			return s.enrollConfigManagedLocked(ctx, cfg.MobilePush.ContactEmail)
		}
		return nil
	}

	privKey, ok, err := s.loadSigningKey(ctx, s.store.Queries())
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}
	defer clear(privKey)

	resp, err := s.relay.Heartbeat(ctx, privKey, wire.HeartbeatRequest{
		RelayInstanceID: st.RelayInstanceID,
		OutpostVersion:  s.outpostVersion,
	})
	if err != nil {
		if IsInstanceRevoked(err) {
			var rerr *RelayError
			reason := defaultRevokedReason
			if errors.As(err, &rerr) && rerr.Message != "" {
				reason = rerr.Message
			}
			return s.markRevokedLocked(ctx, reason)
		}
		if IsInstanceNotFound(err) {
			_, reErr := s.reenrollOnNotFoundLocked(ctx, privKey, cfg.MobilePush.ContactEmail)
			if errors.Is(reErr, ErrInstanceRevoked) {
				return nil
			}
			return reErr
		}
		return err
	}

	notices := sanitizeNotices(resp.Notices)
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	var (
		noticesChanged bool
		finalState     storedState
	)
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cur, err := loadStateTx(ctx, q)
		if err != nil {
			return err
		}
		if cur.RevokedAt != nil {
			finalState = cur
			return nil
		}
		noticesChanged = !noticesEqual(cur.Notices, notices)
		cur.LastHeartbeatAt = &now
		cur.Notices = notices
		finalState = cur
		return saveStateTx(ctx, q, cur, nowStr)
	}); err != nil {
		return err
	}

	if noticesChanged {
		s.publishAdminUpdate(s.buildAdminStatus(s.cfgFn(), finalState))
	}
	return nil
}

// HandleInstanceRevoked transitions the Instance permanently to revoked,
// halting future heartbeat and delivery retries and alerting Admins.
func (s *Service) HandleInstanceRevoked(ctx context.Context, reason string) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	return s.markRevokedLocked(ctx, reason)
}

func (s *Service) markRevokedLocked(ctx context.Context, reason string) error {
	cleanReason := sanitizePlainText(reason, maxRevokedReasonRunes)
	if cleanReason == "" {
		cleanReason = defaultRevokedReason
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)

	var finalState storedState
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		st, err := loadStateTx(ctx, q)
		if err != nil {
			return err
		}
		if st.RevokedAt == nil {
			st.RevokedAt = &now
		}
		st.RevokedReason = cleanReason
		finalState = st
		return saveStateTx(ctx, q, st, nowStr)
	}); err != nil {
		return err
	}

	s.logger.WarnContext(ctx, "Push Relay revoked mobile push access for this Instance; halting retries",
		"relay_instance_id", finalState.RelayInstanceID,
		"revoked_reason", cleanReason,
	)
	s.publishAdminUpdate(s.buildAdminStatus(s.cfgFn(), finalState))
	return nil
}

// HandleInstanceNotFound automatically re-enrolls the Instance after the Push
// Relay returns 404 instance_not_found for staleRelayInstanceID (for example
// after 30-day inactivity pruning) and invokes OnReenrolled so stored mobile
// devices can be marked needs_reregister. If another concurrent caller already
// re-enrolled the Instance to a newer relay_instance_id, HandleInstanceNotFound
// returns that current ID without creating a duplicate relay record. Never
// re-enrolls a disabled or revoked Instance.
func (s *Service) HandleInstanceNotFound(ctx context.Context, staleRelayInstanceID string) (string, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	cfg := s.cfgFn()
	if cfg == nil || !cfg.MobilePush.Enabled {
		return "", nil
	}
	st, err := s.loadState(ctx)
	if err != nil {
		return "", err
	}
	if st.RevokedAt != nil {
		return "", ErrInstanceRevoked
	}
	if st.RelayInstanceID == "" {
		return "", ErrEnrollmentRequired
	}
	if staleRelayInstanceID != "" && st.RelayInstanceID != staleRelayInstanceID {
		return st.RelayInstanceID, nil
	}
	privKey, ok, err := s.loadSigningKey(ctx, s.store.Queries())
	if err != nil {
		return "", err
	}
	if !ok {
		return "", ErrEnrollmentRequired
	}
	defer clear(privKey)

	return s.reenrollOnNotFoundLocked(ctx, privKey, cfg.MobilePush.ContactEmail)
}

func (s *Service) reenrollOnNotFoundLocked(ctx context.Context, privKey ed25519.PrivateKey, contactEmail string) (string, error) {
	s.logger.InfoContext(ctx, "Push Relay returned 404 instance_not_found; auto-re-enrolling Instance")

	pubB64 := wire.EncodeEd25519PublicKey(privKey.Public().(ed25519.PublicKey))
	resp, err := s.relay.Enroll(ctx, privKey, wire.EnrollRequest{
		PublicKeyEd25519:  pubB64,
		OutpostVersion:    s.outpostVersion,
		AdminContactEmail: contactEmail,
	})
	if err != nil {
		if IsInstanceRevoked(err) {
			var rerr *RelayError
			reason := defaultRevokedReason
			if errors.As(err, &rerr) && rerr.Message != "" {
				reason = rerr.Message
			}
			if merr := s.markRevokedLocked(ctx, reason); merr != nil {
				s.logger.ErrorContext(ctx, "failed to persist Push Relay revocation during auto-re-enrollment", "error", merr)
			}
			return "", ErrInstanceRevoked
		}
		return "", err
	}

	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	var (
		finalState storedState
		changes    []wsync.Change
	)
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
		st, err := loadStateTx(ctx, q)
		if err != nil {
			return err
		}
		if st.RevokedAt != nil {
			finalState = st
			return ErrInstanceRevoked
		}
		st.RelayInstanceID = resp.RelayInstanceID
		st.EnrolledAt = &now
		finalState = st
		if err := saveStateTx(ctx, q, st, nowStr); err != nil {
			return err
		}
		markedRows, err := q.MarkAllMobilePushDevicesNeedsReregister(ctx)
		if err != nil {
			return fmt.Errorf("mobilepush: mark devices needs_reregister: %w", err)
		}
		for _, row := range markedRows {
			ch, cerr := s.appendPushDeviceChangeTx(ctx, q, row.WorkspaceID, row.ID, wsync.OpUpsert)
			if cerr != nil {
				return fmt.Errorf("mobilepush: record needs_reregister sync change: %w", cerr)
			}
			changes = append(changes, ch)
		}
		return nil
	}); err != nil {
		return "", err
	}
	s.notifyWorkspaceChanges(changes)

	if hook := s.reenrolledHook(); hook != nil {
		if herr := hook(ctx, resp.RelayInstanceID); herr != nil {
			s.logger.WarnContext(ctx, "OnReenrolled hook failed after Push Relay auto-re-enrollment",
				"relay_instance_id", resp.RelayInstanceID,
				"error", herr,
			)
		}
	}

	// Best-effort immediate heartbeat to refresh operator notices and last_heartbeat_at.
	if hbResp, hbErr := s.relay.Heartbeat(ctx, privKey, wire.HeartbeatRequest{
		RelayInstanceID: resp.RelayInstanceID,
		OutpostVersion:  s.outpostVersion,
	}); hbErr == nil {
		notices := sanitizeNotices(hbResp.Notices)
		hbNow := s.clock.Now().UTC()
		hbNowStr := db.FormatTime(hbNow)
		_ = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			st, err := loadStateTx(ctx, q)
			if err != nil || st.RevokedAt != nil {
				return err
			}
			st.LastHeartbeatAt = &hbNow
			st.Notices = notices
			finalState = st
			return saveStateTx(ctx, q, st, hbNowStr)
		})
	}

	s.logger.InfoContext(ctx, "auto-re-enrolled Instance with Push Relay",
		"relay_instance_id", resp.RelayInstanceID,
	)
	s.publishAdminUpdate(s.buildAdminStatus(s.cfgFn(), finalState))
	return resp.RelayInstanceID, nil
}

func (s *Service) withSettingsLock(fn func() error) error {
	if s.settingsLock != nil {
		return s.settingsLock.WithOperationalSettingsLock(fn)
	}
	return fn()
}

func (s *Service) publishAdminUpdate(status AdminStatus) {
	if s.adminStream == nil {
		return
	}
	s.adminStream.Publish(adminstream.EventMobilePushUpdated, "", status)
}

func (s *Service) appendPushDeviceChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, resourceID string, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       wsync.PillarSettings,
		ResourceType: wsync.ResourcePushDevice,
		ResourceID:   resourceID,
		Op:           op,
	})
}

func (s *Service) notifyWorkspaceChanges(changes []wsync.Change) {
	if s == nil || s.onWorkspaceChange == nil {
		return
	}
	for _, ch := range changes {
		s.onWorkspaceChange(ch)
	}
}

func insertAuditLogTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	nowStr, workspaceID, actorID, action, clientIP string,
	metadata map[string]any,
) error {
	audID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	metaJSON := "{}"
	if len(metadata) > 0 {
		if b, merr := json.Marshal(metadata); merr == nil {
			metaJSON = string(b)
		}
	}
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           audID,
		WorkspaceID:  nullStr(workspaceID),
		ActorType:    "user",
		ActorID:      actorID,
		Action:       action,
		TargetType:   nullStr("instance"),
		TargetID:     sql.NullString{},
		ClientIp:     nullStr(strings.TrimSpace(clientIP)),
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

func cloneTimePtr(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	utc := t.UTC()
	return &utc
}
