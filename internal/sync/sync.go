package sync

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	stdsync "sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	// TimestampFormat is a fixed-width UTC RFC 3339 format with microsecond
	// precision so SQLite lexicographical comparisons match chronological order.
	TimestampFormat = db.TimestampFormat

	DefaultLimit = 50
	MaxLimit     = 200

	// HeaderLatestSeq carries the Workspace's latest workspace_changes sequence
	// number observed in a response snapshot or when an SSE stream registers.
	HeaderLatestSeq = "X-Outpost-Latest-Seq"

	// PillarSettings and ResourcePushDevice identify workspace_changes and SSE
	// item.changed events for push-device and browser-subscription mutations.
	PillarSettings     = "settings"
	ResourcePushDevice = "push_device"

	// PillarDrive is the canonical change-log and SSE pillar name for Drive.
	PillarDrive = "drive"
)

// EnforceDrivePillars restricts a requested pillar filter strictly to
// PillarDrive whenever driveScoped is true, regardless of whether the caller
// omitted pillars or requested other pillars.
func EnforceDrivePillars(requested []string, driveScoped bool) []string {
	if driveScoped {
		return []string{PillarDrive}
	}
	return requested
}

// Op classifies a workspace_changes mutation as either an upsert or delete tombstone.
type Op string

const (
	OpUpsert Op = "upsert"
	OpDelete Op = "delete"
)

// ErrCursorExpired is returned when a client's since cursor predates the
// Workspace's pruned retention horizon (HTTP 410 Gone, code: sync_cursor_expired).
var ErrCursorExpired = errors.New("sync: cursor expired")

// CursorExpiredError carries horizon metadata alongside ErrCursorExpired.
type CursorExpiredError struct {
	Since           int64
	PrunedBeforeSeq int64
	LatestSeq       int64
}

func (e *CursorExpiredError) Error() string {
	return fmt.Sprintf("sync cursor %d predates pruned horizon %d; full resync required", e.Since, e.PrunedBeforeSeq)
}

func (e *CursorExpiredError) Unwrap() error { return ErrCursorExpired }

// Change represents one compact row in the unified per-Workspace monotonic change log.
type Change struct {
	Seq          int64     `json:"seq"`
	WorkspaceID  string    `json:"-"`
	Pillar       string    `json:"pillar"`
	ResourceType string    `json:"resource_type"`
	ResourceID   string    `json:"resource_id"`
	ParentID     *string   `json:"parent_id,omitempty"`
	Op           Op        `json:"op"`
	ETag         *string   `json:"etag,omitempty"`
	ChangedAt    time.Time `json:"changed_at"`
}

// AppendInput specifies the fields for appending a workspace_changes row.
type AppendInput struct {
	WorkspaceID  string
	Pillar       string
	ResourceType string
	ResourceID   string
	ParentID     string
	Op           Op
	ETag         string
}

// ListParams configures a GET /api/v1/sync/changes delta catch-up query.
type ListParams struct {
	WorkspaceID string
	Since       int64
	Pillars     []string
	DriveScoped bool
	Limit       int
}

// ListResult is the ordered delta response for a Workspace.
type ListResult struct {
	Items     []Change `json:"items"`
	LatestSeq int64    `json:"latest_seq"`
	HasMore   bool     `json:"has_more"`
}

// ReplayResult is returned to SSE reconnect handlers for Last-Event-ID catch-up.
type ReplayResult struct {
	Items          []Change
	LatestSeq      int64
	ResyncRequired bool
	ResyncReason   string
}

// AppendChangeTx inserts a workspace_changes row inside an existing writer-pool
// SQLite transaction (so mutations and their change-log entry commit atomically).
func AppendChangeTx(ctx context.Context, q *sqlcgen.Queries, clk clock.Clock, in AppendInput) (Change, error) {
	if q == nil {
		return Change{}, errors.New("sync: sqlc queries handle is required")
	}
	if in.WorkspaceID == "" || in.Pillar == "" || in.ResourceType == "" || in.ResourceID == "" {
		return Change{}, errors.New("sync: workspace_id, pillar, resource_type, and resource_id are required")
	}
	if in.Op != OpUpsert && in.Op != OpDelete {
		return Change{}, fmt.Errorf("sync: invalid op %q (must be upsert or delete)", in.Op)
	}
	if clk == nil {
		clk = clock.RealClock{}
	}

	now := clk.Now().UTC()
	row, err := q.InsertWorkspaceChange(ctx, sqlcgen.InsertWorkspaceChangeParams{
		WorkspaceID:  in.WorkspaceID,
		Pillar:       in.Pillar,
		ResourceType: in.ResourceType,
		ResourceID:   in.ResourceID,
		ParentID:     nullString(in.ParentID),
		Op:           string(in.Op),
		Etag:         nullString(in.ETag),
		ChangedAt:    now.Format(TimestampFormat),
	})
	if err != nil {
		return Change{}, fmt.Errorf("sync: insert workspace_change: %w", err)
	}
	return changeFromRow(row)
}

type changeSubscriber struct {
	id uint64
	fn func(Change)
}

// Service manages the unified per-Workspace workspace_changes log, delta queries,
// SSE Last-Event-ID replay, and atomic retention pruning.
type Service struct {
	store *db.Store
	clock clock.Clock

	mu          stdsync.RWMutex
	nextSubID   uint64
	subscribers []changeSubscriber
}

// NewService creates a delta-sync Service backed by store and clk.
func NewService(store *db.Store, clk clock.Clock) *Service {
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &Service{
		store: store,
		clock: clk,
	}
}

// Subscribe registers a post-commit listener invoked whenever a Change is
// committed and dispatched via AppendChange or NotifyChange. Listeners run
// synchronously in registration order. Calling the returned unsubscribe
// function removes only this listener and is safe to call more than once.
func (s *Service) Subscribe(fn func(Change)) func() {
	if fn == nil {
		return func() {}
	}
	s.mu.Lock()
	s.nextSubID++
	id := s.nextSubID
	next := make([]changeSubscriber, len(s.subscribers)+1)
	copy(next, s.subscribers)
	next[len(s.subscribers)] = changeSubscriber{id: id, fn: fn}
	s.subscribers = next
	s.mu.Unlock()

	var once stdsync.Once
	return func() {
		once.Do(func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			idx := slices.IndexFunc(s.subscribers, func(sub changeSubscriber) bool {
				return sub.id == id
			})
			if idx < 0 {
				return
			}
			next := make([]changeSubscriber, 0, len(s.subscribers)-1)
			next = append(next, s.subscribers[:idx]...)
			next = append(next, s.subscribers[idx+1:]...)
			s.subscribers = next
		})
	}
}

// AppendChange appends a change inside its own writer-pool transaction and,
// after commit, dispatches the post-commit change listeners in registration order.
func (s *Service) AppendChange(ctx context.Context, in AppendInput) (Change, error) {
	var ch Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var aerr error
		ch, aerr = AppendChangeTx(ctx, q, s.clock, in)
		return aerr
	})
	if err != nil {
		return Change{}, err
	}
	s.NotifyChange(ch)
	return ch, nil
}

// NotifyChange invokes all registered post-commit listeners in registration
// order for a Change committed inside a caller-managed WriteTx via AppendChangeTx.
func (s *Service) NotifyChange(ch Change) {
	s.mu.RLock()
	subs := s.subscribers
	s.mu.RUnlock()
	for _, sub := range subs {
		sub.fn(ch)
	}
}

// ListChanges returns ordered changes strictly after params.Since for params.WorkspaceID.
// If params.Since < pruned_before_seq, it returns *CursorExpiredError (ErrCursorExpired).
// Both horizon and delta reads run inside a single read-only SQLite WAL snapshot
// transaction so concurrent PruneBefore calls cannot cause silently skipped deltas.
func (s *Service) ListChanges(ctx context.Context, params ListParams) (ListResult, error) {
	if params.WorkspaceID == "" {
		return ListResult{}, errors.New("sync: workspace_id is required")
	}
	if params.Since < 0 {
		return ListResult{}, errors.New("sync: since must be >= 0")
	}

	limit := params.Limit
	if limit <= 0 {
		limit = DefaultLimit
	}
	if limit > MaxLimit {
		limit = MaxLimit
	}

	var result ListResult
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		prunedBefore, latestSeq, err := workspaceHorizonTx(ctx, q, params.WorkspaceID)
		if err != nil {
			return err
		}
		if params.Since < prunedBefore {
			return &CursorExpiredError{
				Since:           params.Since,
				PrunedBeforeSeq: prunedBefore,
				LatestSeq:       latestSeq,
			}
		}

		pillars := EnforceDrivePillars(params.Pillars, params.DriveScoped)
		rows, err := fetchSinceTx(ctx, q, params.WorkspaceID, params.Since, pillars, int64(limit+1))
		if err != nil {
			return err
		}

		hasMore := false
		if len(rows) > limit {
			hasMore = true
			rows = rows[:limit]
		}

		items := make([]Change, 0, len(rows))
		for _, r := range rows {
			ch, err := changeFromRow(r)
			if err != nil {
				return err
			}
			items = append(items, ch)
		}

		result = ListResult{
			Items:     items,
			LatestSeq: latestSeq,
			HasMore:   hasMore,
		}
		return nil
	})
	if err != nil {
		return ListResult{}, err
	}
	return result, nil
}

// ReplayChanges loads up to maxReplay changes after since for SSE Last-Event-ID
// reconnection. If since predates the retention horizon or more than maxReplay
// changes exist, ResyncRequired is returned as true with the reason.
func (s *Service) ReplayChanges(ctx context.Context, workspaceID string, since int64, pillars []string, maxReplay int) (ReplayResult, error) {
	if maxReplay <= 0 {
		maxReplay = MaxLimit
	}

	var result ReplayResult
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		prunedBefore, latestSeq, err := workspaceHorizonTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		if since < prunedBefore {
			result = ReplayResult{
				LatestSeq:      latestSeq,
				ResyncRequired: true,
				ResyncReason:   "cursor_expired",
			}
			return nil
		}

		rows, err := fetchSinceTx(ctx, q, workspaceID, since, pillars, int64(maxReplay+1))
		if err != nil {
			return err
		}
		if len(rows) > maxReplay {
			result = ReplayResult{
				LatestSeq:      latestSeq,
				ResyncRequired: true,
				ResyncReason:   "gap_too_large",
			}
			return nil
		}

		items := make([]Change, 0, len(rows))
		for _, r := range rows {
			ch, err := changeFromRow(r)
			if err != nil {
				return err
			}
			items = append(items, ch)
		}
		result = ReplayResult{
			Items:     items,
			LatestSeq: latestSeq,
		}
		return nil
	})
	if err != nil {
		return ReplayResult{}, err
	}
	return result, nil
}

// LatestSeq returns the latest known workspace_changes sequence number for workspaceID
// (taking pruned_before_seq into account if all historical rows have been pruned).
func (s *Service) LatestSeq(ctx context.Context, workspaceID string) (int64, error) {
	if workspaceID == "" {
		return 0, errors.New("sync: workspace_id is required")
	}
	var latest int64
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		l, err := LatestSeqTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		latest = l
		return nil
	})
	return latest, err
}

// LatestSeqTx returns the latest known workspace_changes sequence number for
// workspaceID inside an existing SQLite transaction snapshot (taking
// pruned_before_seq into account if historical rows have been pruned).
func LatestSeqTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (int64, error) {
	if q == nil {
		return 0, errors.New("sync: sqlc queries handle is required")
	}
	if workspaceID == "" {
		return 0, errors.New("sync: workspace_id is required")
	}
	_, latest, err := workspaceHorizonTx(ctx, q, workspaceID)
	return latest, err
}

// PruneBefore atomically advances workspace_sync_state.pruned_before_seq for
// every affected Workspace and deletes workspace_changes rows older than cutoff.
func (s *Service) PruneBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	cutoffStr := db.FormatTime(cutoff)
	var deleted int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		maxRows, err := q.ListMaxExpiredSeqByWorkspace(ctx, cutoffStr)
		if err != nil {
			return fmt.Errorf("sync: list max expired seq: %w", err)
		}
		for _, r := range maxRows {
			if err := q.AdvanceWorkspacePrunedBeforeSeq(ctx, sqlcgen.AdvanceWorkspacePrunedBeforeSeqParams{
				WorkspaceID:     r.WorkspaceID,
				PrunedBeforeSeq: r.MaxSeq,
			}); err != nil {
				return fmt.Errorf("sync: advance pruned_before_seq for %q: %w", r.WorkspaceID, err)
			}
		}
		n, err := q.DeleteWorkspaceChangesBefore(ctx, cutoffStr)
		if err != nil {
			return fmt.Errorf("sync: delete expired workspace_changes: %w", err)
		}
		deleted = n
		return nil
	})
	return deleted, err
}

func workspaceHorizonTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (prunedBefore int64, latestSeq int64, err error) {
	state, err := q.GetWorkspaceSyncState(ctx, workspaceID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, 0, fmt.Errorf("sync: get workspace_sync_state: %w", err)
	}
	if err == nil {
		prunedBefore = state.PrunedBeforeSeq
	}

	latest, err := q.GetWorkspaceLatestSeq(ctx, workspaceID)
	if err != nil {
		return 0, 0, fmt.Errorf("sync: get latest seq: %w", err)
	}
	if prunedBefore > latest {
		latest = prunedBefore
	}
	return prunedBefore, latest, nil
}

func fetchSinceTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, since int64, pillars []string, limit int64) ([]sqlcgen.WorkspaceChange, error) {
	if len(pillars) > 0 {
		return q.ListWorkspaceChangesSinceByPillars(ctx, sqlcgen.ListWorkspaceChangesSinceByPillarsParams{
			WorkspaceID: workspaceID,
			Seq:         since,
			Pillars:     pillars,
			Limit:       limit,
		})
	}
	return q.ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: workspaceID,
		Seq:         since,
		Limit:       limit,
	})
}

func changeFromRow(r sqlcgen.WorkspaceChange) (Change, error) {
	ts, err := time.Parse(time.RFC3339Nano, r.ChangedAt)
	if err != nil {
		return Change{}, fmt.Errorf("sync: parse changed_at %q: %w", r.ChangedAt, err)
	}
	var parentID *string
	if r.ParentID.Valid {
		v := r.ParentID.String
		parentID = &v
	}
	var etag *string
	if r.Etag.Valid {
		v := r.Etag.String
		etag = &v
	}
	return Change{
		Seq:          r.Seq,
		WorkspaceID:  r.WorkspaceID,
		Pillar:       r.Pillar,
		ResourceType: r.ResourceType,
		ResourceID:   r.ResourceID,
		ParentID:     parentID,
		Op:           Op(r.Op),
		ETag:         etag,
		ChangedAt:    ts.UTC(),
	}, nil
}

func nullString(s string) sql.NullString {
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}
