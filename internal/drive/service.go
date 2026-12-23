package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	ErrNotFound    = errors.New("drive: item not found")
	ErrUnavailable = errors.New("drive: Workspace storage unavailable")
	ErrIndexing    = errors.New("drive: Workspace indexing")
)

// NoteAutoUpdateLinksFunc reports whether incoming Note links should be
// rewritten automatically when items in workspaceID are renamed or moved.
type NoteAutoUpdateLinksFunc func(ctx context.Context, workspaceID string) (bool, error)

// Options configures Drive service initialization.
type Options struct {
	Config              *config.Config
	Store               *db.Store
	Crypto              *crypto.Service
	Clock               clock.Clock
	Sync                *wsync.Service
	Logger              *slog.Logger
	S3HTTPClient        *http.Client
	NoteAutoUpdateLinks NoteAutoUpdateLinksFunc
}

// Service owns the pinned users directory, root provisioning, and all writes
// to the Drive index. Scans and file commits serialize filesystem changes
// against each other. SQLite transactions are kept out of file streaming.
type Service struct {
	defaultBackend string
	defaultS3      config.S3Settings
	users          *os.Root
	rootID         string
	stageID        string
	dataDir        string
	trashRetention time.Duration
	store          *db.Store
	crypto         *crypto.Service
	s3HTTPClient   *http.Client
	clock          clock.Clock
	sync           *wsync.Service
	jobs           *jobs.Manager
	previews       *previewWorkerPool
	searchEnabled  bool
	logger         *slog.Logger

	noteMetadataEnabled    bool
	notePreviewEnabled     bool
	noteSearchEnabled      bool
	notePropertiesEnabled  bool
	noteLinksEnabled       bool
	driveTagsEnabled       bool
	driveFTSTagsEnabled    bool
	embeddingsTableEnabled bool
	embeddings             atomic.Pointer[embeddings.Service]

	storageData    localDirectory
	storageUsers   localDirectory
	managedStorage map[string]config.WorkspaceLocalRoot
	managedRoots   map[string]localDirectory
	managedS3      map[string]config.WorkspaceS3Override
	workspaceRoots sync.Map // Workspace ID -> SQLite-backed localDirectory
	workspaceS3    sync.Map // Workspace ID -> SQLite-backed s3WorkspaceTarget
	s3WriteChecks  sync.Map // s3WorkspaceTarget -> *s3WriteCheck
	s3Locks        s3KeyLocks

	storageUpdates    sync.Mutex // Serialize attachment overlap checks and binding publication.
	mutationLocksMu   sync.Mutex
	mutationLocks     map[string]*workspaceMutationLock
	uploadLocksMu     sync.Mutex
	uploadLocks       map[string]*workspaceMutationLock
	scratchpadLocksMu sync.Mutex
	scratchpadLocks   map[string]*workspaceMutationLock
	unavailable       sync.Map // Workspace ID -> failed scan
	notesUnavailable  sync.Map // Workspace ID -> Notes provisioning message
	indexing          sync.Map // Workspace ID -> pending scan

	localMissingGrace atomic.Int64 // Nanoseconds; zero means LocalMissingGrace.

	scanMu              sync.Mutex
	scanCtx             context.Context
	scanCancel          context.CancelFunc
	scanWG              sync.WaitGroup
	monitors            map[string]*workspaceMonitor
	newWatcher          func() (*fsnotify.Watcher, error)
	hashFile            func(context.Context, *os.Root, foundItem) (string, error)
	onWatchStatus       func(string, WatchStatus)
	hasActiveSession    func(string) bool
	lastActivity        sync.Map // Workspace ID -> time.Time
	onItemsInvalidated  func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, itemIDs []string, reason string) ([]wsync.Change, error)
	noteAutoUpdateLinks atomic.Pointer[NoteAutoUpdateLinksFunc]
}

// SetOnItemsInvalidated registers a transactional hook invoked whenever Drive
// items are moved to Trash or permanently expired from the index.
func (s *Service) SetOnItemsInvalidated(fn func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, itemIDs []string, reason string) ([]wsync.Change, error)) {
	s.onItemsInvalidated = fn
}

// SetNoteAutoUpdateLinks registers the preference reader Drive consults when
// renaming or moving items to decide whether incoming Note links should be
// rewritten automatically. When unset, automatic link updates default to true
// to match the Workspace preference default.
func (s *Service) SetNoteAutoUpdateLinks(fn NoteAutoUpdateLinksFunc) {
	if fn == nil {
		s.noteAutoUpdateLinks.Store(nil)
		return
	}
	s.noteAutoUpdateLinks.Store(&fn)
}

func (s *Service) shouldAutoUpdateNoteLinks(ctx context.Context, workspaceID string) (bool, error) {
	fn := s.noteAutoUpdateLinks.Load()
	if fn == nil || *fn == nil {
		return true, nil
	}
	return (*fn)(ctx, workspaceID)
}

func Open(ctx context.Context, cfg *config.Config, store *db.Store, clk clock.Clock, changes *wsync.Service, logger *slog.Logger) (*Service, error) {
	return OpenWithOptions(ctx, Options{
		Config: cfg, Store: store, Clock: clk, Sync: changes, Logger: logger,
	})
}

func OpenWithOptions(ctx context.Context, opts Options) (*Service, error) {
	cfg := opts.Config
	if cfg == nil {
		return nil, errors.New("drive: config is required")
	}
	backend := cfg.StorageBackend
	if backend == "" {
		backend = StorageBackendLocal
	}
	var users *os.Root
	var rootID string
	var defaultS3 config.S3Settings
	var err error
	if backend == StorageBackendS3 {
		defaultS3, err = resolveInstanceS3Credentials(ctx, cfg, opts.Crypto)
		if err != nil {
			return nil, err
		}
		defaultS3, err = config.ValidateS3Settings(defaultS3, true)
		if err != nil {
			return nil, fmt.Errorf("validate S3 storage config: %w", err)
		}
	} else {
		users, rootID, err = bindStorageRoot(ctx, cfg, opts.Store)
		if err != nil {
			return nil, err
		}
	}
	stageID, err := uploadStagingID(ctx, opts.Store, rootID)
	if err != nil {
		if users != nil {
			users.Close()
		}
		return nil, fmt.Errorf("identify upload staging: %w", err)
	}
	s3ClientHTTP := opts.S3HTTPClient
	if s3ClientHTTP == nil {
		s3ClientHTTP = defaultS3HTTPClient()
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	s := &Service{
		defaultBackend:  backend,
		defaultS3:       defaultS3,
		users:           users,
		rootID:          rootID,
		stageID:         stageID,
		dataDir:         cfg.DataDir,
		store:           opts.Store,
		crypto:          opts.Crypto,
		s3HTTPClient:    s3ClientHTTP,
		clock:           clk,
		sync:            opts.Sync,
		logger:          opts.Logger,
		trashRetention:  time.Duration(cfg.DriveTrashRetentionDays) * 24 * time.Hour,
		mutationLocks:   make(map[string]*workspaceMutationLock),
		uploadLocks:     make(map[string]*workspaceMutationLock),
		scratchpadLocks: make(map[string]*workspaceMutationLock),
		monitors:        make(map[string]*workspaceMonitor),
		newWatcher:      func() (*fsnotify.Watcher, error) { return fsnotify.NewBufferedWatcher(256) },
	}
	s.SetNoteAutoUpdateLinks(opts.NoteAutoUpdateLinks)
	s.searchEnabled = detectDriveSearchTables(ctx, opts.Store)
	s.noteMetadataEnabled = detectNoteMetadata(ctx, opts.Store)
	s.notePreviewEnabled = detectNotePreview(ctx, opts.Store)
	s.noteSearchEnabled = detectNoteSearch(ctx, opts.Store)
	s.notePropertiesEnabled = detectNoteProperties(ctx, opts.Store)
	s.noteLinksEnabled = detectNoteLinks(ctx, opts.Store)
	s.driveTagsEnabled = detectDriveTags(ctx, opts.Store)
	s.driveFTSTagsEnabled = detectDriveFTSTags(ctx, opts.Store)
	s.embeddingsTableEnabled = detectEmbeddingsTables(ctx, opts.Store)
	if err := s.loadWorkspaceStorage(ctx, cfg); err != nil {
		if users != nil {
			users.Close()
		}
		return nil, err
	}
	if err := s.reapPrivateUploads(ctx); err != nil {
		if users != nil {
			users.Close()
		}
		return nil, fmt.Errorf("clean up upload staging: %w", err)
	}
	s.previews = newPreviewWorkerPool(previewPoolOptions{
		cacheDir:    filepath.Join(s.dataDir, "cache", "previews"),
		cacheBytes:  cfg.DrivePreviewCacheBytes,
		workers:     cfg.DrivePreviewWorkers,
		logger:      s.logger,
		openContent: s.openThumbnailInput,
	})
	return s, nil
}

func (s *Service) Close() error {
	s.previews.Close()
	s.scanMu.Lock()
	if s.scanCancel != nil {
		s.scanCancel()
		s.scanCancel = nil
	}
	s.scanMu.Unlock()
	s.scanWG.Wait()
	if s.users != nil {
		return s.users.Close()
	}
	return nil
}

// AllocateSlug runs inside the account writer transaction. It never adopts
// bytes from a directory that belongs to a deleted account or has no DB owner.
func (s *Service) AllocateSlug(ctx context.Context, q *sqlcgen.Queries, username string) (string, error) {
	base := strings.NewReplacer(".", "-", "_", "-").Replace(username)
	for n := 1; ; n++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		slug := base
		if n > 1 {
			slug += "-" + strconv.Itoa(n)
		}
		if _, err := normalizeName(slug); err != nil {
			continue
		}
		used, err := q.StorageSlugExists(ctx, slug)
		if err != nil {
			return "", err
		}
		if used {
			continue
		}
		// Config keys can outlive an account. A new account must not inherit
		// a previously configured directory by requesting that username.
		if _, reserved := s.managedStorage[slug]; reserved {
			continue
		}
		if _, reserved := s.managedS3[slug]; reserved {
			continue
		}
		if s.users == nil {
			return slug, nil
		}
		existing, err := findEquivalentName(s.users, slug)
		if err != nil {
			return "", err
		}
		if existing == "" {
			return slug, nil
		}
	}
}

func (s *Service) openWorkspace(workspaceID, slug string) (*os.Root, error) {
	return s.openWorkspaceRoot(slug, s.workspaceOverride(workspaceID, slug))
}

func (s *Service) openWorkspaceRoot(slug string, dir localDirectory) (*os.Root, error) {
	if err := checkSlug(slug); err != nil {
		return nil, err
	}
	if dir.path != "" {
		return dir.open()
	}
	if s.users == nil {
		return nil, ErrUnavailable
	}
	return openDirectory(s.users, slug)
}

// openWorkspaceStorage resolves the live binding for an already provisioned
// Workspace. Scans and mutations use this entry point.
func (s *Service) openWorkspaceStorage(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (*os.Root, error) {
	slug, err := q.GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if s.isS3Workspace(workspaceID, slug) {
		return nil, ErrReadOnly
	}
	return s.openWorkspace(workspaceID, slug)
}

// ProvisionNewTx prepares Workspace storage and schedules S3 seeding after commit. If a later local DB
// step rolls back, a retry allocates a fresh slug rather than claiming an
// unowned directory. Startup adopts directories only for known Workspaces.
func (s *Service) ProvisionNewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, slug string) error {
	if err := checkSlug(slug); err != nil {
		return err
	}
	if target, isS3 := s.resolveS3Target(workspaceID, slug); isS3 {
		if err := s.markSearchSchemaCurrentTx(ctx, q, workspaceID); err != nil {
			return err
		}
		if err := rememberStorageBinding(ctx, q, workspaceID, target.binding()); err != nil {
			return err
		}
		return s.enqueueS3SeedTx(ctx, q, workspaceID, target)
	}
	if s.users == nil {
		return ErrUnavailable
	}
	if err := s.users.Mkdir(slug, 0o750); err != nil {
		return err
	}
	root, err := s.openWorkspace(workspaceID, slug)
	if err != nil {
		return err
	}
	defer root.Close()
	return s.seedTx(ctx, q, root, workspaceID, s.workspaceOverride(workspaceID, slug).binding())
}

// ProvisionNewWithStorageTx provisions a brand-new Workspace with a pre-verified
// Local directory or S3 override inside the account creation WriteTx. Callers
// must hold WithStorageUpdateLock (and operational settings lock when checking
// pending Instance defaults) across WriteTx and the returned postCommit hook.
func (s *Service) ProvisionNewWithStorageTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	userID, workspaceID, slug string,
	prepared *PreparedWorkspaceStorage,
	nextDefaultLocal string,
	pendingS3 *config.S3Settings,
) (func(), error) {
	if prepared == nil || prepared.mode == "" || prepared.mode == "default" {
		return nil, s.ProvisionNewTx(ctx, q, workspaceID, slug)
	}
	if err := checkSlug(slug); err != nil {
		return nil, err
	}
	switch prepared.mode {
	case StorageBackendLocal:
		dir := prepared.localDir
		rows, err := q.ListWorkspaceStorageOverrides(ctx)
		if err != nil {
			return nil, err
		}
		if err := s.checkStorageOverlap(dir, workspaceID, nextDefaultLocal, rows); err != nil {
			return nil, err
		}
		inviteRows, err := s.listActiveInviteLocalAssignments(ctx, q)
		if err != nil {
			return nil, err
		}
		if err := checkInviteLocalOverlap(dir, prepared.excludeInviteID, inviteRows); err != nil {
			return nil, err
		}
		if err := q.SetWorkspaceStorageOverride(ctx, sqlcgen.SetWorkspaceStorageOverrideParams{
			ID:                workspaceID,
			LocalRootOverride: dir.path,
		}); err != nil {
			return nil, err
		}
		root, err := dir.open()
		if err != nil {
			return nil, ErrStoragePath
		}
		defer root.Close()
		if err := s.seedTx(ctx, q, root, workspaceID, dir.binding()); err != nil {
			return nil, err
		}
		return func() {
			s.workspaceS3.Delete(workspaceID)
			s.workspaceRoots.Store(workspaceID, dir)
			s.startBackgroundScan([]sqlcgen.ListDriveWorkspacesRow{{WorkspaceID: workspaceID, StorageSlug: slug}}, false)
		}, nil
	case StorageBackendS3:
		if s.crypto == nil {
			return nil, ErrUnavailable
		}
		target := prepared.s3Target
		s3Rows, err := q.ListWorkspaceS3Overrides(ctx)
		if err != nil {
			return nil, err
		}
		if err := s.checkS3Overlap(target.cfg, workspaceID, pendingS3, s3Rows); err != nil {
			return nil, err
		}
		inviteS3Rows, err := s.listActiveInviteS3Assignments(ctx, q)
		if err != nil {
			return nil, err
		}
		if err := checkInviteS3Overlap(target.cfg.Endpoint, target.cfg.Bucket, target.cfg.Prefix, prepared.excludeInviteID, inviteS3Rows); err != nil {
			return nil, err
		}
		akEnc, err := s.crypto.EncryptWithUserDEKTx(ctx, q, userID, workspaceID, s3WorkspaceAKPurpose, []byte(target.cfg.AccessKeyID))
		if err != nil {
			return nil, err
		}
		skEnc, err := s.crypto.EncryptWithUserDEKTx(ctx, q, userID, workspaceID, s3WorkspaceSKPurpose, []byte(target.cfg.SecretAccessKey))
		if err != nil {
			return nil, err
		}
		psInt := int64(0)
		if target.cfg.PathStyle {
			psInt = 1
		}
		if err := q.UpsertWorkspaceS3Override(ctx, sqlcgen.UpsertWorkspaceS3OverrideParams{
			WorkspaceID:        workspaceID,
			Permissions:        target.permissions,
			Endpoint:           target.cfg.Endpoint,
			Region:             target.cfg.Region,
			Bucket:             target.cfg.Bucket,
			Prefix:             target.cfg.Prefix,
			PathStyle:          psInt,
			AccessKeyIDEnc:     akEnc,
			SecretAccessKeyEnc: skEnc,
			UpdatedAt:          db.FormatTime(s.clock.Now()),
		}); err != nil {
			return nil, err
		}
		if err := s.markSearchSchemaCurrentTx(ctx, q, workspaceID); err != nil {
			return nil, err
		}
		if err := rememberStorageBinding(ctx, q, workspaceID, target.binding()); err != nil {
			return nil, err
		}
		if err := s.enqueueS3SeedTx(ctx, q, workspaceID, target); err != nil {
			return nil, err
		}
		return func() {
			s.workspaceRoots.Delete(workspaceID)
			s.workspaceS3.Store(workspaceID, target)
			s.startBackgroundScan([]sqlcgen.ListDriveWorkspacesRow{{WorkspaceID: workspaceID, StorageSlug: slug}}, false)
		}, nil
	default:
		return nil, ErrStorageS3Config
	}
}

func (s *Service) seedTx(ctx context.Context, q *sqlcgen.Queries, root *os.Root, workspaceID string, binding sqlcgen.GetDriveStorageBindingRow) error {
	// Drive remains usable when Notes cannot be created. The first scan
	// reports the current Notes location and provisioning error.
	info, created, err := ensureLocalNotes(root)
	if err == nil {
		found := foundItem{relPath: notesRoot, info: info, class: visible, localID: localIdentityIn(root, notesRoot, info)}
		if _, _, err := s.indexItemTx(WithServerAttribution(ctx), q, workspaceID, 0, found, created); err != nil {
			return err
		}
	}
	if err := s.markSearchSchemaCurrentTx(ctx, q, workspaceID); err != nil {
		return err
	}
	return rememberStorageBinding(ctx, q, workspaceID, binding)
}

// StartInitialScan schedules the startup sweep before serving HTTP and starts
// following Workspaces created after the Instance came online.
func (s *Service) StartInitialScan(ctx context.Context) error {
	var workspaces []sqlcgen.ListDriveWorkspacesRow
	if err := s.forEachWorkspace(ctx, func(workspace sqlcgen.ListDriveWorkspacesRow) error {
		workspaces = append(workspaces, workspace)
		return nil
	}); err != nil {
		return err
	}
	s.scanMu.Lock()
	if s.scanCtx == nil {
		s.scanCtx, s.scanCancel = context.WithCancel(context.WithoutCancel(ctx))
		s.scanWG.Go(s.discoverWorkspaces)
	}
	s.scanMu.Unlock()
	s.startBackgroundScan(workspaces, true)
	return nil
}

func (s *Service) ScanExisting(ctx context.Context) error {
	return s.forEachWorkspace(ctx, func(workspace sqlcgen.ListDriveWorkspacesRow) error {
		unlock := s.lockWorkspace(workspace.WorkspaceID)
		var err error
		if s.isS3Workspace(workspace.WorkspaceID, workspace.StorageSlug) {
			unlock()
			var outcome scanOutcome
			outcome, err = s.scanS3Workspace(ctx, workspace)
			if outcome.s3NoteTarget != nil {
				err = s.refreshS3NoteMetadata(ctx, workspace.WorkspaceID, *outcome.s3NoteTarget)
			}
		} else {
			_, err = s.scanAndReport(ctx, workspace, false, nil)
			unlock()
		}
		if ctx.Err() != nil {
			return err
		}
		return nil // Keep inspecting other Workspaces after a storage failure.
	})
}

func (s *Service) forEachWorkspace(ctx context.Context, visit func(sqlcgen.ListDriveWorkspacesRow) error) error {
	var after string
	for {
		workspaces, err := s.store.Queries().ListDriveWorkspaces(ctx, after)
		if err != nil || len(workspaces) == 0 {
			return err
		}
		for _, workspace := range workspaces {
			if err := visit(workspace); err != nil {
				return err
			}
			after = workspace.WorkspaceID
		}
	}
}

func (s *Service) scanAndReport(ctx context.Context, workspace sqlcgen.ListDriveWorkspacesRow, startup bool, observeDir func(*os.Root, string)) (scanOutcome, error) {
	outcome, err := s.scanWorkspace(ctx, workspace.WorkspaceID, workspace.StorageSlug, startup, observeDir)
	if ctx.Err() != nil {
		return outcome, ctx.Err()
	}
	if err != nil {
		if _, failed := s.unavailable.LoadOrStore(workspace.WorkspaceID, struct{}{}); !failed {
			s.logger.ErrorContext(ctx, "could not scan Workspace storage", "workspace_id", workspace.WorkspaceID, scanErrorAttr(err))
		}
	} else {
		s.unavailable.Delete(workspace.WorkspaceID)
	}
	return outcome, err
}

func (s *Service) markIndexing(workspaceID string) bool {
	_, loaded := s.indexing.LoadOrStore(workspaceID, struct{}{})
	return !loaded
}

func (s *Service) finishIndexing(workspaceID string) {
	if _, loaded := s.indexing.LoadAndDelete(workspaceID); loaded && s.jobs != nil {
		_ = s.jobs.RunNowByKind(context.Background(), workspaceID, driveBodyExtractionJob)
		_ = s.jobs.RunNowByKind(context.Background(), workspaceID, DriveSearchRebuildJobKind)
	}
}

func (s *Service) isIndexing(workspaceID string) bool {
	_, ok := s.indexing.Load(workspaceID)
	return ok
}

func (s *Service) workspaceStatus(workspaceID string) error {
	if s.isIndexing(workspaceID) {
		return ErrIndexing
	}
	if _, failed := s.unavailable.Load(workspaceID); failed {
		return ErrUnavailable
	}
	return nil
}

func (s *Service) scanWorkspace(ctx context.Context, workspaceID, slug string, startup bool, observeDir func(*os.Root, string)) (scanOutcome, error) {
	dir := s.workspaceOverride(workspaceID, slug)
	binding := dir.binding()
	indexed, err := s.store.Queries().GetDriveStorageBinding(ctx, workspaceID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return scanOutcome{}, err
	}
	rebind := err != nil || isS3Binding(indexed) || !sameStorageDirectory(indexed, binding)
	if err == nil && rebind && !isS3Binding(indexed) && indexed.LocalRootConfiguredPath == binding.LocalRootConfiguredPath {
		// An existing mountpoint can resolve successfully while its volume
		// is absent. An unchanged setting never authorizes a new tree.
		return scanOutcome{}, fmt.Errorf("%w: restore the attached directory at its configured path", ErrUnavailable)
	}
	if rebind || indexed != binding {
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			// The account can be removed while this background scan is
			// queued. Check its live mapping before creating directories.
			if _, err := q.GetDriveStorageSlug(ctx, workspaceID); err != nil {
				return err
			}
			if rebind {
				return s.rebindWorkspaceTx(ctx, q, workspaceID, slug, dir)
			}
			return rememberStorageBinding(ctx, q, workspaceID, binding)
		})
		if errors.Is(err, sql.ErrNoRows) {
			return scanOutcome{}, nil
		}
		if err != nil {
			return scanOutcome{}, err
		}
	}
	root, err := s.openWorkspaceStorage(ctx, s.store.Queries(), workspaceID)
	if errors.Is(err, ErrNotFound) {
		return scanOutcome{}, nil
	}
	if err != nil {
		return scanOutcome{}, err
	}
	defer root.Close()
	return s.scan(ctx, root, workspaceID, startup, observeDir)
}

func parentItemID(ctx context.Context, q *sqlcgen.Queries, workspaceID, rel string) (string, error) {
	parent := path.Dir(rel)
	if parent == "." {
		return "", nil
	}
	row, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: parent})
	return row.ID, err
}
