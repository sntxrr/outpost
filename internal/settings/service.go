// Package settings owns Instance operational settings (General, Storage, SMTP,
// Share Link policy, Workspace storage overrides), User preferences, Workspace
// and Instance storage usage accounting, and storage quota warning jobs.
package settings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	ErrValidation         = errors.New("validation failed")
	ErrNotFound           = errors.New("resource not found")
	ErrIfMatchRequired    = errors.New("If-Match header is required")
	ErrServiceUnavailable = errors.New("service unavailable")
)

// DriveStorage is the narrow Drive seam operational settings uses to validate
// default storage paths/buckets and manage per-Workspace storage overrides.
type DriveStorage interface {
	ValidateRoot(ctx context.Context, q *sqlcgen.Queries, path string) error
	ValidateS3Default(ctx context.Context, q *sqlcgen.Queries, proposed config.S3Settings, verifyConnect bool) error
	WorkspaceStorage(ctx context.Context, workspaceID string) (drive.WorkspaceStorage, error)
	UpdateWorkspaceStorageV2(ctx context.Context, workspaceID string, update drive.WorkspaceStorageUpdate, nextDefault string, pendingS3 *config.S3Settings, authorize func(context.Context, *sqlcgen.Queries) error) (drive.WorkspaceStorage, error)
}

// Mailer is the narrow outbound mail seam used to send storage warning notices.
type Mailer interface {
	Configured() bool
	Send(ctx context.Context, msg mailer.Message) (mailer.SendResult, error)
}

// PreferencesChangedHook runs inside UpdatePreferences's SQLite write
// transaction right after preferences are saved, allowing downstream pillars
// (such as Mail) to enqueue deduped background reconciliation jobs atomically.
type PreferencesChangedHook func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, prev, next Preferences) error

// Options configures the Instance operational settings Service.
type Options struct {
	Store                   *db.Store
	Crypto                  *crypto.Service
	Drive                   DriveStorage
	Clock                   clock.Clock
	Config                  func() *config.Config
	ApplyConfig             func(*config.Config)
	ApplyAIEmbeddingsConfig func(context.Context, *config.Config, embeddings.ReconfigureOptions) error
	Embeddings              func() *embeddings.Service
	ProviderNetwork         outbound.Network
	Logger                  *slog.Logger
	AuthorizeMutation         httpx.AuthorizeMutationFunc
	OnWorkspaceChange         func(wsync.Change)
	OnPreferencesChanged      PreferencesChangedHook
	OnMCPPolicyChanged        func()
	OnMCPDisabled             func()
	OnMCPAccessTokensDisabled  func()
	ValidateMobilePushEnable   func(ctx context.Context, q *sqlcgen.Queries) error
	OnMobilePushEnabledChanged func(ctx context.Context)
	Mailer                     Mailer
}

// Service coordinates Instance operational settings, User preferences, storage
// usage accounting, and storage threshold warning notifications.
type Service struct {
	store                     *db.Store
	crypto                    *crypto.Service
	drive                     DriveStorage
	clock                     clock.Clock
	cfgFn                     func() *config.Config
	applyConfig               func(*config.Config)
	applyAIEmbeddingsConfig   func(context.Context, *config.Config, embeddings.ReconfigureOptions) error
	embeddingsFn              func() *embeddings.Service
	providerNetwork           outbound.Network
	logger                    *slog.Logger
	authorize                 httpx.AuthorizeMutationFunc
	onWorkspaceChange         func(wsync.Change)
	onPreferencesChangedMu    sync.RWMutex
	onPreferencesChanged      []PreferencesChangedHook
	onMCPPolicyChanged        func()
	onMCPDisabled             func()
	onMCPAccessTokensDisabled  func()
	validateMobilePushEnable   func(ctx context.Context, q *sqlcgen.Queries) error
	onMobilePushEnabledChanged func(ctx context.Context)
	mailer                     Mailer
	jobs                      atomic.Pointer[jobs.Manager]
	settingsMu                sync.Mutex
}

// NewService constructs a settings Service.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("settings: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("settings: crypto service is required")
	}
	if opts.AuthorizeMutation == nil {
		return nil, errors.New("settings: authorize mutation callback is required")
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
	svc := &Service{
		store:                   opts.Store,
		crypto:                  opts.Crypto,
		drive:                   opts.Drive,
		clock:                   clk,
		cfgFn:                   cfgFn,
		applyConfig:             opts.ApplyConfig,
		applyAIEmbeddingsConfig: opts.ApplyAIEmbeddingsConfig,
		embeddingsFn:            opts.Embeddings,
		providerNetwork:         opts.ProviderNetwork,
		logger:                  logger,
		authorize:                 opts.AuthorizeMutation,
		onWorkspaceChange:         opts.OnWorkspaceChange,
		onMCPPolicyChanged:        opts.OnMCPPolicyChanged,
		onMCPDisabled:             opts.OnMCPDisabled,
		onMCPAccessTokensDisabled:  opts.OnMCPAccessTokensDisabled,
		validateMobilePushEnable:   opts.ValidateMobilePushEnable,
		onMobilePushEnabledChanged: opts.OnMobilePushEnabledChanged,
		mailer:                     opts.Mailer,
	}
	if opts.OnPreferencesChanged != nil {
		svc.onPreferencesChanged = []PreferencesChangedHook{opts.OnPreferencesChanged}
	}
	return svc, nil
}

// RegisterOnPreferencesChanged appends a transactional hook invoked inside
// UpdatePreferences's SQLite write transaction after preferences are saved.
func (s *Service) RegisterOnPreferencesChanged(hook PreferencesChangedHook) {
	if s == nil || hook == nil {
		return
	}
	s.onPreferencesChangedMu.Lock()
	s.onPreferencesChanged = append(s.onPreferencesChanged, hook)
	s.onPreferencesChangedMu.Unlock()
}

func (s *Service) preferencesChangedHooks() []PreferencesChangedHook {
	s.onPreferencesChangedMu.RLock()
	defer s.onPreferencesChangedMu.RUnlock()
	if len(s.onPreferencesChanged) == 0 {
		return nil
	}
	hooks := make([]PreferencesChangedHook, len(s.onPreferencesChanged))
	copy(hooks, s.onPreferencesChanged)
	return hooks
}

// WithOperationalSettingsLock runs fn while holding the single Instance
// operational-settings mutex so sibling modules (such as OIDC settings in
// authentication) serialize read-modify-write config updates with General,
// Storage, SMTP, and Workspace storage updates.
func (s *Service) WithOperationalSettingsLock(fn func() error) error {
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	return fn()
}

func (s *Service) authorizeMutation(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	return s.authorize(ctx, q, p, admin, stepUp)
}

func findWorkspaceIDByUserID(ctx context.Context, q *sqlcgen.Queries, userID string) (string, error) {
	row, err := q.GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	return row.WorkspaceID, nil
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

func parseTimestamp(raw string) (time.Time, error) {
	ts, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, err
	}
	return ts.UTC(), nil
}
