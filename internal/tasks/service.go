package tasks

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const PillarName = "tasks"

// Options wires runtime dependencies into the Tasks domain Service.
type Options struct {
	Store             *db.Store
	Crypto            httpx.IdempotencyCipher
	Clock             clock.Clock
	Logger            *slog.Logger
	AuthorizeMutation httpx.AuthorizeMutationFunc
	OnWorkspaceChange func(wsync.Change)
	Timezone          func(ctx context.Context, workspaceID string) (string, error)
	WeekStart         func(ctx context.Context, workspaceID string) (string, error)
	ReminderDefaults  func(ctx context.Context, workspaceID string) (ReminderDefaults, error)
}

// Service owns core Tasks storage, ordering, completion sync, and change-log emission.
type Service struct {
	store                 *db.Store
	crypto                httpx.IdempotencyCipher
	clock                 clock.Clock
	logger                *slog.Logger
	authorizeMutation     httpx.AuthorizeMutationFunc
	onWorkspaceChange     func(wsync.Change)
	timezone              func(ctx context.Context, workspaceID string) (string, error)
	weekStart             func(ctx context.Context, workspaceID string) (string, error)
	reminderDefaults      func(ctx context.Context, workspaceID string) (ReminderDefaults, error)
	ftsEnabled            bool
	taskTagsEnabled       bool
	taskWaitingEnabled    bool
	noteTagsEnabled       bool
	driveTagsEnabled      bool
	reminderPushesEnabled bool
}

// NewService constructs a Tasks domain Service.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("tasks: store is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	bgCtx := context.Background()
	reminderPushesEnabled := detectTableOrView(bgCtx, opts.Store, "table", "task_reminder_pushes")
	if !reminderPushesEnabled {
		logger.InfoContext(bgCtx, "tasks: task_reminder_pushes table not present; reminder push clearing disabled until migrated")
	}
	return &Service{
		store:                 opts.Store,
		crypto:                opts.Crypto,
		clock:                 clk,
		logger:                logger,
		authorizeMutation:     opts.AuthorizeMutation,
		onWorkspaceChange:     opts.OnWorkspaceChange,
		timezone:              opts.Timezone,
		weekStart:             opts.WeekStart,
		reminderDefaults:      opts.ReminderDefaults,
		ftsEnabled:            detectTasksSearch(bgCtx, opts.Store, logger),
		taskTagsEnabled:       detectTableOrView(bgCtx, opts.Store, "table", "task_tag_paths"),
		taskWaitingEnabled: detectTableOrView(bgCtx, opts.Store, "table", "task_waiting_on") &&
			detectTableColumn(bgCtx, opts.Store, "task_waiting_on", "mail_message_id_header") &&
			detectTableColumn(bgCtx, opts.Store, "task_waiting_on", "mail_account_id"),
		noteTagsEnabled:       detectTableOrView(bgCtx, opts.Store, "view", "indexed_note_metadata"),
		driveTagsEnabled:      detectTableOrView(bgCtx, opts.Store, "table", "drive_item_tag_paths") && detectTableOrView(bgCtx, opts.Store, "view", "active_note_folders"),
		reminderPushesEnabled: reminderPushesEnabled,
	}, nil
}

// Store returns the underlying SQLite Store.
func (s *Service) Store() *db.Store { return s.store }

// Crypto returns the per-user AEAD cipher for idempotency storage.
func (s *Service) Crypto() httpx.IdempotencyCipher { return s.crypto }

// Clock returns the configured Clock.
func (s *Service) Clock() clock.Clock { return s.clock }

func (s *Service) notifyChange(ch wsync.Change) {
	if s.onWorkspaceChange != nil {
		s.onWorkspaceChange(ch)
	}
}

func (s *Service) authorizeMutationTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
	if s.authorizeMutation == nil {
		return nil
	}
	return s.authorizeMutation(ctx, q, p, false, false)
}

func (s *Service) resolveToday(ctx context.Context, workspaceID, queryTZ string) (string, *time.Location) {
	candidates := make([]string, 0, 2)
	if s.timezone != nil {
		if tz, err := s.timezone(ctx, workspaceID); err == nil && strings.TrimSpace(tz) != "" {
			candidates = append(candidates, strings.TrimSpace(tz))
		}
	}
	if tz := strings.TrimSpace(queryTZ); tz != "" {
		candidates = append(candidates, tz)
	}
	for _, name := range candidates {
		if loc, err := time.LoadLocation(name); err == nil {
			return s.clock.Now().In(loc).Format("2006-01-02"), loc
		}
	}
	return s.clock.Now().UTC().Format("2006-01-02"), time.UTC
}

func (s *Service) recordTaskChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, taskID, parentID, etag string, op wsync.Op) error {
	ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       PillarName,
		ResourceType: "task",
		ResourceID:   taskID,
		ParentID:     parentID,
		Op:           op,
		ETag:         etag,
	})
	if err != nil {
		return err
	}
	db.AfterCommit(ctx, func() { s.notifyChange(ch) })
	return nil
}

func resolveTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string) (sqlcgen.Task, error) {
	taskID, taskNum, ok := ParseLookup(idOrRef)
	if !ok {
		return sqlcgen.Task{}, ErrNotFound
	}
	var (
		row sqlcgen.Task
		err error
	)
	if taskID != "" {
		row, err = q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{WorkspaceID: workspaceID, ID: taskID})
	} else {
		row, err = q.GetTaskByNumber(ctx, sqlcgen.GetTaskByNumberParams{WorkspaceID: workspaceID, TaskNumber: taskNum})
	}
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.Task{}, ErrNotFound
	}
	return row, err
}

func checkETag(ifMatch, current string, required bool) error {
	match := strings.TrimSpace(ifMatch)
	if match == "" {
		if required {
			return ErrPreconditionRequired
		}
		return nil
	}
	if match != current {
		return &VersionConflictError{CurrentETag: current}
	}
	return nil
}

func columnResourceFromRow(row sqlcgen.TaskColumn, taskCount int64) (ColumnResource, error) {
	createdAt, err := time.Parse(time.RFC3339Nano, row.CreatedAt)
	if err != nil {
		return ColumnResource{}, err
	}
	updatedAt, err := time.Parse(time.RFC3339Nano, row.UpdatedAt)
	if err != nil {
		return ColumnResource{}, err
	}
	return ColumnResource{
		ID:        row.ID,
		Name:      row.Name,
		Role:      row.Role,
		Position:  row.Position,
		TaskCount: taskCount,
		ETag:      ColumnETag(row.ID, row.Version),
		CreatedAt: createdAt.UTC(),
		UpdatedAt: updatedAt.UTC(),
	}, nil
}

func taskResourceFromRow(row sqlcgen.Task) (TaskResource, error) {
	createdAt, err := time.Parse(time.RFC3339Nano, row.CreatedAt)
	if err != nil {
		return TaskResource{}, err
	}
	updatedAt, err := time.Parse(time.RFC3339Nano, row.UpdatedAt)
	if err != nil {
		return TaskResource{}, err
	}
	res := TaskResource{
		ID:                 row.ID,
		TaskNumber:         row.TaskNumber,
		Ref:                FormatRef(row.TaskNumber),
		ParentID:           nullStringPtr(row.ParentID),
		ColumnID:           row.ColumnID,
		PreviousColumnID:   nullStringPtr(row.PreviousColumnID),
		Position:           row.Position,
		Title:              row.Title,
		Description:        row.Description,
		Priority:           row.Priority,
		DueDate:            nullStringPtr(row.DueDate),
		DueTime:            nullStringPtr(row.DueTime),
		ScheduledDueDate:   nullStringPtr(row.ScheduledDueDate),
		ScheduledDueTime:   nullStringPtr(row.ScheduledDueTime),
		StartDate:          nullStringPtr(row.StartDate),
		ReturnDate:         nullStringPtr(row.ReturnDate),
		HasRecurrence:      (row.RecurrenceFreq.Valid && row.RecurrenceFreq.String != "") || row.FollowKind == FollowKindBirthday,
		Recurrence:         recurrenceFromRow(row),
		Reminder:           reminderFromRow(row),
		Follow:             followFromRow(row),
		FollowEventDeleted: row.FollowEventDeleted != 0,
		Version:            row.Version,
		ETag:               TaskETag(row.ID, row.Version),
		CreatedAt:          createdAt.UTC(),
		UpdatedAt:          updatedAt.UTC(),
	}
	if row.CompletedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.CompletedAt.String)
		if err != nil {
			return TaskResource{}, err
		}
		u := ts.UTC()
		res.CompletedAt = &u
	}
	if row.ArchivedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.ArchivedAt.String)
		if err != nil {
			return TaskResource{}, err
		}
		u := ts.UTC()
		res.ArchivedAt = &u
	}
	if row.DeletedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.DeletedAt.String)
		if err != nil {
			return TaskResource{}, err
		}
		u := ts.UTC()
		res.DeletedAt = &u
	}
	return res, nil
}

func nullStringPtr(s sql.NullString) *string {
	if !s.Valid || s.String == "" {
		return nil
	}
	v := s.String
	return &v
}
