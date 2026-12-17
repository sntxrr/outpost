// Package mail owns Outpost's Email domain service, HTTP route registration,
// and background job registration.
package mail

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/bimi"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Options injects all Instance collaborators required by the Mail service.
type Options struct {
	Config          func() *config.Config
	Store           *db.Store
	Crypto          *crypto.Service
	Clock           clock.Clock
	Logger          *slog.Logger
	Sync            *wsync.Service
	Jobs            *jobs.Manager
	SSE             *sse.Hub
	Drive           *drive.Service
	Shares          *shares.Service
	Embeddings      *embeddings.Service
	ProviderOAuth   *provideroauth.Service
	ProviderNetwork outbound.Network
	// CalendarInvites creates local Calendar events for Mail-composer meeting
	// invites after SMTP acceptance.
	CalendarInvites CalendarEventCreator
	// CalendarAutoApply applies verified email updates, cancellations, and
	// replies to already-saved local Calendar events when enabled.
	CalendarAutoApply CalendarInvitationAutoApplier
	// RemoteImageTimeout bounds one image proxy fetch. Zero means
	// imageproxy.DefaultTimeout.
	RemoteImageTimeout time.Duration
	// OnSyncActivity reports aggregate background mail sync throughput (items
	// synced and sync error counts) for Instance monitoring.
	OnSyncActivity func(items, errs int64)
	// OnNewMail is called best-effort after IMAP or POP3 incremental sync
	// commits genuinely new unread mail to an account's Inbox (never on
	// initial sync, backfill, UIDVALIDITY resets, flag changes, or self-sent
	// mail). Delivery is post-commit so a notification error never rolls back
	// saved mail.
	OnNewMail func(ctx context.Context, arrivals []NewMailArrival)
	// OnFollowUpDue is called best-effort post-commit when mail.wake_follow_up
	// transitions a Follow-up Reminder from pending to due, so downstream Web
	// Push wiring can dispatch zero-content notifications without rolling back
	// the transition.
	OnFollowUpDue func(ctx context.Context, ev FollowUpDueEvent)
	// CheckMCPSourceRevoked resolves live revoked/deleted status for MCP
	// credentials snapshotted on mail_outbox rows. Optional until MCP tables
	// are wired.
	CheckMCPSourceRevoked MCPSourceRevocationChecker
	// AuthorizeMutation re-verifies MCP Principals inside SQLite write
	// transactions so mid-request revocations or ceiling changes cannot race
	// Mail writes, deletes, or Outbox staging.
	AuthorizeMutation func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, requireAdmin, requireStepUp bool) error
}

// NewMailArrival describes one newly arrived, unread message saved to an
// account's Inbox included in All Inboxes during an incremental IMAP or POP3 sync.
type NewMailArrival struct {
	WorkspaceID string
	AccountID   string
	FolderID    string
	MessageID   string
	FromAddress string
	Subject     string
}

// FollowUpDueEvent describes a Follow-up Reminder that just transitioned from
// pending to due. Passed to Options.OnFollowUpDue post-commit for downstream
// Web Push delivery.
type FollowUpDueEvent struct {
	WorkspaceID   string
	UserID        string
	AccountID     string
	FollowUpID    string
	ThreadID      string
	SentMessageID string
	RemindAt      string
}

// Service is the single runtime entry point for Email sync, sending, caching,
// outbound connections, and background jobs.
type Service struct {
	config            func() *config.Config
	store             *db.Store
	crypto            *crypto.Service
	clock             clock.Clock
	logger            *slog.Logger
	syncSvc           *wsync.Service
	jobs              *jobs.Manager
	sse               *sse.Hub
	drive             *drive.Service
	shares            *shares.Service
	providerOAuth     *provideroauth.Service
	providerNetwork   outbound.Network
	calendarInvites   CalendarEventCreator
	calendarAutoApply CalendarInvitationAutoApplier
	// remoteImageTimeout bounds one image proxy fetch.
	remoteImageTimeout time.Duration
	// imageSlots caps how many proxied images the Instance holds in memory
	// at once, across every reader.
	imageSlots            chan struct{}
	onSyncActivity        func(items, errs int64)
	onNewMail             func(ctx context.Context, arrivals []NewMailArrival)
	onFollowUpDue         func(ctx context.Context, ev FollowUpDueEvent)
	checkMCPSourceRevoked MCPSourceRevocationChecker
	authorizeMutation     func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, requireAdmin, requireStepUp bool) error

	mu           sync.Mutex
	closed       bool
	embeddings   *embeddings.Service
	blobs        *BlobStore
	bimiResolver *bimi.Resolver
	dkimVerifier *dkimVerifier
	testInFlight sync.Map
	// discoverInFlight allows one server discovery per User at a time.
	discoverInFlight sync.Map
	flagSyncLocks    sync.Map
	// commandSlots holds each Mail Account's one command connection slot
	// (connslot.go).
	commandSlots sync.Map
	// onCommandSlotWait is a test hook invoked after a caller queues on an
	// account's command slot and before it blocks waiting for handoff.
	onCommandSlotWait atomic.Pointer[func(accountID string, priority commandSlotPriority)]
	// syncDirty marks accounts whose server reported a change while a sync
	// was queued or running (connslot.go).
	syncDirty sync.Map
	// cache keeps blob eviction away from blobs in use.
	cache blobCache
	// ops tracks cancel funcs for in-flight background operations per account/Workspace.
	ops activeOpTracker
	// archiveBackfillOps tracks cancel funcs for in-flight per-account search
	// archive backfill slices so turning search_all_mail off cancels them at once.
	archiveBackfillOps searchArchiveOpTracker
	// idle holds each active account's IDLE connection on INBOX (idle.go).
	idle *idleCoordinator
	// beforeApplyDeltaTx is a test hook invoked inside applyFolderDelta just
	// before opening its WriteTx, to exercise interleaving with a User action.
	beforeApplyDeltaTx func()
	// beforeExecArrivalRules is a test hook invoked inside
	// executeArrivalRulesSavepoint before evaluating rules in the arrival
	// commit savepoint, to exercise error isolation and atomic visibility.
	beforeExecArrivalRules func(workspaceID string, messageIDs []string) error
	// beforeRunRuleChunk is a test hook invoked before each chunk of
	// mail.run_rule to exercise mid-run account removal and terminal failures
	// deterministically without wall-clock sleeps (guarded by mu).
	beforeRunRuleChunk func(ctx context.Context, workspaceID, runID string, chunkIndex int) error
	// beforeUnsubscribePost is a test hook invoked inside mail.unsubscribe_post
	// right before executing the outbound HTTPS POST to exercise mid-flight
	// account removal deterministically without wall-clock sleeps (guarded by mu).
	beforeUnsubscribePost func(ctx context.Context, workspaceID, unsubscribeID, accountID string) error
	// beforeWakeFollowUp is a test hook invoked inside mail.wake_follow_up
	// right before opening its transition WriteTx to exercise mid-flight
	// account removal deterministically without wall-clock sleeps (guarded by mu).
	beforeWakeFollowUp func(ctx context.Context, workspaceID, followUpID, accountID string) error
	// noListHeaders remembers cached raw blob SHAs already checked for List-Id /
	// List-Unsubscribe and found to have neither, so repeat opens avoid disk I/O.
	noListHeadersMu sync.Mutex
	noListHeaders   map[string]struct{}

	// unverifiedAuth remembers (accountID, sha256, learnedAuthserv, dkimEnabled)
	// combinations already re-checked on open and still unverified, so repeat
	// opens avoid disk I/O and DNS lookups until learned filter or DNS settings change.
	unverifiedAuthMu sync.Mutex
	unverifiedAuth   map[unverifiedAuthCacheKey]struct{}

	// Tuning and test hooks for maintenance.mail_html_text_backfill (guarded by mu).
	htmlBackfillBatchSize          int
	htmlBackfillSliceBudget        time.Duration
	htmlBackfillDeferDelay         time.Duration
	htmlBackfillMaxBatchesPerSlice int
	onHTMLBackfillSlice            func(htmlTextBackfillProgress)

	// Tuning and test hooks for maintenance.mail_views_backfill (guarded by mu).
	viewsBackfillBatchSize          int
	viewsBackfillSliceBudget        time.Duration
	viewsBackfillDeferDelay         time.Duration
	viewsBackfillMaxBatchesPerSlice int
	beforeViewsBackfillBatch        func(ctx context.Context, workspaceID, accountID string, batchIndex int) error

	// Tuning and test hooks for maintenance.mail_rule_view_backfill (guarded by mu).
	ruleViewBackfillBatchSize          int
	ruleViewBackfillSliceBudget        time.Duration
	ruleViewBackfillDeferDelay         time.Duration
	ruleViewBackfillMaxBatchesPerSlice int
	beforeRuleViewBackfillBatch        func(ctx context.Context, workspaceID, ruleID string, batchIndex int) error

	// Tuning and test hooks for mail.reconcile_purchases (guarded by mu).
	reconcilePurchasesBatch       int
	beforeReconcilePurchasesBatch func(ctx context.Context, workspaceID string, batchIndex int) error

	// Tuning and hooks for maintenance.mail_search_archive_purge and backfill (guarded by mu).
	searchArchivePurgeBatchSize             int
	searchArchivePurgeSliceBudget           time.Duration
	searchArchivePurgeDeferDelay            time.Duration
	searchArchivePurgeMaxBatchesPerSlice    int
	onSearchArchivePurgeSlice               func(searchArchivePurgeProgress)
	onEnqueueSearchArchiveBackfill          func(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) error
	onCancelSearchArchiveBackfill           func(accountID string)
	searchArchiveBackfillBatchSize          int
	searchArchiveBackfillBatchMaxBytes      int64
	searchArchiveBackfillBatchTimeout       time.Duration
	searchArchiveBackfillSliceBudget        time.Duration
	searchArchiveBackfillDeferDelay         time.Duration
	searchArchiveBackfillMaxBatchesPerSlice int
	searchArchiveDailyBudgetBytes           int64
	searchArchiveGmailDailyBudgetBytes      int64
	searchArchiveSelectReadWrite            bool
	onSearchArchiveBackfillSlice            func(searchArchiveBackfillAdminProgress)
	beforeSearchArchiveBackfillStore        func(ctx context.Context, accountID string)
	onSearchArchiveBackfillIMAPFetch        func(accountID string, uid imap.UID, section []int)
	// archiveSkipped remembers per-account message keys (id:uidvalidity:uid)
	// permanently skipped as empty-text or server-refused so post-completion
	// wakes for newly arrived mail never re-fetch them over IMAP (bounded).
	archiveSkipped map[string]map[string]struct{}
}

// NewService constructs a Mail service bound to an Instance's collaborators.
func NewService(opts Options) (*Service, error) {
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	var bimiDNS bimi.TXTResolver
	var dkimDNS DKIMTXTResolver
	if opts.ProviderNetwork.LookupIP != nil || opts.ProviderNetwork.Dial != nil {
		// Hermetic test/dev networks intercept outbound IP/TCP traffic via
		// ProviderNetwork; avoid leaking real _bimi or _domainkey DNS queries
		// out of the machine unless a test injects a fixture resolver.
		bimiDNS = hermeticNoTXTDNS{}
		dkimDNS = hermeticNoTXTDNS{}
	}
	providerOAuthSvc := opts.ProviderOAuth
	if providerOAuthSvc == nil && opts.Store != nil && opts.Crypto != nil {
		var err error
		providerOAuthSvc, err = provideroauth.NewService(provideroauth.Options{
			Store:           opts.Store,
			Crypto:          opts.Crypto,
			Clock:           clk,
			Config:          opts.Config,
			Logger:          logger,
			ProviderNetwork: opts.ProviderNetwork,
		})
		if err != nil {
			return nil, err
		}
	}
	s := &Service{
		config:                opts.Config,
		store:                 opts.Store,
		crypto:                opts.Crypto,
		clock:                 clk,
		logger:                logger,
		syncSvc:               opts.Sync,
		jobs:                  opts.Jobs,
		sse:                   opts.SSE,
		drive:                 opts.Drive,
		shares:                opts.Shares,
		embeddings:            opts.Embeddings,
		providerOAuth:         providerOAuthSvc,
		providerNetwork:       opts.ProviderNetwork,
		calendarInvites:       opts.CalendarInvites,
		calendarAutoApply:     opts.CalendarAutoApply,
		remoteImageTimeout:    opts.RemoteImageTimeout,
		imageSlots:            make(chan struct{}, remoteImageSlots),
		onSyncActivity:        opts.OnSyncActivity,
		onNewMail:             opts.OnNewMail,
		onFollowUpDue:         opts.OnFollowUpDue,
		checkMCPSourceRevoked: opts.CheckMCPSourceRevoked,
		authorizeMutation:     opts.AuthorizeMutation,
		bimiResolver: bimi.NewResolver(bimi.Config{
			DNS: bimiDNS,
			Fetcher: bimi.HTTPFetcher{
				Policy: outbound.Policy{Network: opts.ProviderNetwork},
			},
			Clock: clk,
		}),
		dkimVerifier: newDKIMVerifier(dkimDNS, clk),
	}
	if s.providerOAuth != nil {
		s.providerOAuth.RegisterCompleter(provideroauth.PurposeMail, s.oauthCompleter())
	}
	s.idle = newIdleCoordinator(s)
	return s, nil
}

type hermeticNoTXTDNS struct{}

func (hermeticNoTXTDNS) LookupTXT(_ context.Context, name string) ([]string, error) {
	return nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
}

// BIMIResolver returns the Mail service's BIMI lookup and verification resolver.
func (s *Service) BIMIResolver() *bimi.Resolver {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bimiResolver
}

// SetBIMIResolver replaces the Mail service's BIMI resolver. Used by tests to
// inject fixture DNS, fetchers, and trust roots.
func (s *Service) SetBIMIResolver(r *bimi.Resolver) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bimiResolver = r
}

// SetDKIMResolver replaces the Mail service's DKIM DNS TXT resolver and clears
// its TXT cache. Used by tests to inject fixture DNS public keys without real
// network traffic.
func (s *Service) SetDKIMResolver(r DKIMTXTResolver) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dkimVerifier = newDKIMVerifier(r, s.clock)
}

func (s *Service) dkimVerifierInstance() *dkimVerifier {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dkimVerifier
}

type unverifiedAuthCacheKey struct {
	accountID       string
	sha256          string
	learnedAuthserv string
	dkimEnabled     bool
}

const maxUnverifiedAuthCacheEntries = 4096

func (s *Service) hasUnverifiedAuthChecked(key unverifiedAuthCacheKey) bool {
	s.unverifiedAuthMu.Lock()
	defer s.unverifiedAuthMu.Unlock()
	_, ok := s.unverifiedAuth[key]
	return ok
}

func (s *Service) rememberUnverifiedAuthChecked(key unverifiedAuthCacheKey) {
	s.unverifiedAuthMu.Lock()
	defer s.unverifiedAuthMu.Unlock()
	if s.unverifiedAuth == nil {
		s.unverifiedAuth = make(map[unverifiedAuthCacheKey]struct{}, 64)
	}
	if len(s.unverifiedAuth) >= maxUnverifiedAuthCacheEntries {
		clear(s.unverifiedAuth)
	}
	s.unverifiedAuth[key] = struct{}{}
}

func (s *Service) clearUnverifiedAuthCacheForAccount(accountID string) {
	s.unverifiedAuthMu.Lock()
	defer s.unverifiedAuthMu.Unlock()
	for k := range s.unverifiedAuth {
		if k.accountID == accountID {
			delete(s.unverifiedAuth, k)
		}
	}
}

func (s *Service) emitNewMail(ctx context.Context, arrivals []NewMailArrival) {
	if len(arrivals) == 0 {
		return
	}
	s.mu.Lock()
	fn := s.onNewMail
	s.mu.Unlock()
	if fn != nil {
		fn(ctx, arrivals)
	}
}

// SetOnFollowUpDue registers or clears the post-commit callback invoked when
// mail.wake_follow_up transitions a Follow-up Reminder from pending to due.
func (s *Service) SetOnFollowUpDue(fn func(ctx context.Context, ev FollowUpDueEvent)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onFollowUpDue = fn
}

func (s *Service) emitFollowUpDue(ctx context.Context, ev FollowUpDueEvent) {
	s.mu.Lock()
	fn := s.onFollowUpDue
	s.mu.Unlock()
	if fn != nil {
		fn(ctx, ev)
	}
}

func (s *Service) recordSyncActivity(items, errs int64) {
	if s.onSyncActivity != nil && (items > 0 || errs > 0) {
		s.onSyncActivity(items, errs)
	}
}

// RegisterJobs registers all Mail background job handlers and periodic
// schedules on the Instance job manager. Later Mail tickets add their jobs
// here without modifying internal/app/instance.go.
func (s *Service) RegisterJobs(mgr *jobs.Manager) error {
	if err := s.registerSyncJobs(mgr); err != nil {
		return err
	}
	if err := s.registerComposeJobs(mgr); err != nil {
		return err
	}
	if err := s.registerThreadJobs(mgr); err != nil {
		return err
	}
	if err := s.registerHTMLTextBackfillJobs(mgr); err != nil {
		return err
	}
	if err := s.registerSearchArchivePurgeJobs(mgr); err != nil {
		return err
	}
	if err := s.registerSearchArchiveBackfillJobs(mgr); err != nil {
		return err
	}
	if err := s.registerSnoozeJobs(mgr); err != nil {
		return err
	}
	if err := s.registerAutoApplyInviteJobs(mgr); err != nil {
		return err
	}
	if err := s.registerRuleJobs(mgr); err != nil {
		return err
	}
	if err := s.registerUnsubscribeJobs(mgr); err != nil {
		return err
	}
	if err := s.registerFollowUpJobs(mgr); err != nil {
		return err
	}
	if err := s.registerViewsBackfillJobs(mgr); err != nil {
		return err
	}
	if err := s.registerRuleViewBackfillJobs(mgr); err != nil {
		return err
	}
	if err := s.registerPurchasesReconcileJobs(mgr); err != nil {
		return err
	}
	return s.registerTriageJobs(mgr)
}

// Start launches Mail's long-lived coordinators after the Instance job manager
// is running.
func (s *Service) Start(ctx context.Context) error {
	if err := s.enqueueThreadBackfill(ctx); err != nil {
		return err
	}
	if err := s.enqueueHTMLTextBackfill(ctx); err != nil {
		return err
	}
	if err := s.enqueuePendingViewsBackfills(ctx); err != nil {
		return err
	}
	if err := s.enqueuePendingSearchArchivePurges(ctx); err != nil {
		return err
	}
	if err := s.enqueuePendingSearchArchiveBackfill(ctx); err != nil {
		return err
	}
	s.idle.start()
	return nil
}

// Close stops Mail's active background coordinators cleanly. It is idempotent.
func (s *Service) Close() error {
	s.idle.stop()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if s.blobs != nil {
		err := s.blobs.Close()
		s.blobs = nil
		return err
	}
	return nil
}

// BlobStore returns the Workspace-partitioned zstd content-addressed mail cache
// under <data_dir>/cache/mail, initializing it on first use.
func (s *Service) BlobStore() (*BlobStore, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.blobs != nil {
		return s.blobs, nil
	}
	cfg := s.Config()
	if cfg == nil || cfg.DataDir == "" {
		return nil, errors.New("mail: data directory not configured for blob store")
	}
	bs, err := NewBlobStore(filepath.Join(cfg.DataDir, "cache", "mail"))
	if err != nil {
		return nil, err
	}
	s.blobs = bs
	return bs, nil
}

// OutboundPolicy returns the current Instance outbound policy (including
// Admin-approved private origins from SQLite) bound to the ProviderNetwork hook.
func (s *Service) OutboundPolicy(ctx context.Context) (outbound.Policy, error) {
	policy := outbound.Policy{Network: s.providerNetwork}
	if s.store == nil {
		return policy, nil
	}
	row, err := s.store.Queries().GetSyncProviderSettings(ctx)
	if err != nil {
		return outbound.Policy{}, err
	}
	if err := json.Unmarshal([]byte(row.PrivateOriginsJson), &policy.PrivateOrigins); err != nil {
		return outbound.Policy{}, err
	}
	return policy, nil
}

// DialContext opens a TCP connection through the current Instance outbound policy.
func (s *Service) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	policy, err := s.OutboundPolicy(ctx)
	if err != nil {
		return nil, err
	}
	return policy.DialContext(ctx, network, address)
}

// DialTLSContext opens a TLS-over-TCP connection through the current Instance
// outbound policy, keeping the original hostname for TLS certificate verification.
func (s *Service) DialTLSContext(ctx context.Context, network, address string, tlsConfig *tls.Config) (net.Conn, error) {
	policy, err := s.OutboundPolicy(ctx)
	if err != nil {
		return nil, err
	}
	return policy.DialTLSContext(ctx, network, address, tlsConfig)
}

// DialLocalBridge opens a loopback-only plain TCP connection for local mail
// bridges (such as Proton Mail Bridge), refusing any non-loopback address.
func (s *Service) DialLocalBridge(ctx context.Context, network, address string) (net.Conn, error) {
	policy := outbound.Policy{Network: s.providerNetwork}
	return policy.DialLocalBridge(ctx, network, address)
}

// Store returns the Instance SQLite store.
func (s *Service) Store() *db.Store { return s.store }

// Crypto returns the Instance envelope encryption service.
func (s *Service) Crypto() *crypto.Service { return s.crypto }

// Clock returns the Instance clock.
func (s *Service) Clock() clock.Clock { return s.clock }

// Logger returns the Instance logger.
func (s *Service) Logger() *slog.Logger { return s.logger }

// Sync returns the workspace_changes delta-sync service.
func (s *Service) Sync() *wsync.Service { return s.syncSvc }

// Jobs returns the durable background job manager.
func (s *Service) Jobs() *jobs.Manager { return s.jobs }

// SSE returns the per-User SSE hub.
func (s *Service) SSE() *sse.Hub { return s.sse }

// Drive returns the Drive service for attachment preview and Save/Attach links.
func (s *Service) Drive() *drive.Service { return s.drive }

// Shares returns the Share Links service for inline composer links.
func (s *Service) Shares() *shares.Service { return s.shares }

// Config returns the current resolved Instance configuration, or nil if unset.
func (s *Service) Config() *config.Config {
	if s.config == nil {
		return nil
	}
	return s.config()
}
