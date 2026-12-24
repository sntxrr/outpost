package drive

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

const (
	s3MutationJobKind = "drive.s3_mutation"
	s3SeedJobKind     = "drive.s3_seed"
)

var (
	ErrStorageBusy      = errors.New("drive: a storage job is already active")
	ErrPurgeScopeDenied = errors.New("drive: permanent trash purge is not permitted for this OAuth token")
)

type S3Action string

const (
	S3Move    S3Action = "move"
	S3Copy    S3Action = "copy"
	S3Rename  S3Action = "rename"
	S3Trash   S3Action = "trash"
	S3Restore S3Action = "restore"
	S3Purge   S3Action = "purge"
	S3Empty   S3Action = "empty"
)

type s3MutationRequest struct {
	Action               S3Action
	ItemIDs              []string
	DestinationID        string
	Name                 string
	UpdateLinks          bool
	EnforceShareLinkWall bool
	ExpectedWriteETags   map[string]string
}

type s3MutationPayload struct {
	Binding              string
	Action               S3Action
	Name                 string
	Plans                []s3MutationPlan
	Prepared             bool
	CleanupPending       bool
	Automatic            bool
	Next                 int
	Progress             S3JobProgress
	UpdateLinks          bool                 `json:",omitempty"`
	LinkUpdates          []incomingLinkUpdate `json:",omitempty"`
	EnforceShareLinkWall bool                 `json:",omitempty"`
	Attribution          WriteAttribution     `json:"attribution,omitzero"`
}

type s3MutationPlan struct {
	ItemID                       string
	Source                       string
	Target                       string
	Folder                       bool
	Parents                      []string
	Objects                      []s3MutationObject
	Skipped                      int
	TrashToken                   string
	OriginalPath                 string
	Published                    bool
	Name                         string
	ExplicitTags                 map[string][]string `json:",omitempty"`
	ExplicitTagsSnapshotted      bool                `json:",omitempty"`
	ExpectedWriteETag            string              `json:",omitempty"`
	ExpectedDescendantWriteETags map[string]string   `json:",omitempty"`
}

type s3MutationObject struct {
	Source        string
	Target        string
	ETag          string
	PublishedETag string
	Size          int64
	ContentSHA256 string `json:"content_sha256,omitempty"`
}

type S3JobProgress struct {
	Completed   int                `json:"completed"`
	Total       int                `json:"total"`
	Skipped     int                `json:"skipped,omitempty"`
	LinkUpdates *LinkUpdateSummary `json:"link_updates,omitempty"`
}

type S3JobActivity struct {
	ID        string         `json:"id"`
	Name      string         `json:"name,omitempty"`
	Operation S3Action       `json:"operation" enum:"move,copy,rename,trash,restore,purge,empty"`
	Status    string         `json:"status" enum:"queued,running,succeeded,failed,cancelled"`
	Attempts  int64          `json:"attempts"`
	Progress  *S3JobProgress `json:"progress,omitempty"`
	Error     *string        `json:"error,omitempty"`
}

func (s *Service) RegisterS3Jobs(manager *jobs.Manager) error {
	if manager == nil {
		return nil
	}
	s.jobs = manager
	if err := manager.Register(s3MutationJobKind, jobs.PoolIO, s.runS3Mutation); err != nil {
		return err
	}
	return manager.Register(s3SeedJobKind, jobs.PoolIO, s.runS3Seed)
}

func (s *Service) ListS3Jobs(ctx context.Context, workspaceID string) ([]S3JobActivity, error) {
	rows, err := s.store.Queries().ListDriveS3Jobs(ctx, jobText(workspaceID))
	if err != nil {
		return nil, err
	}
	result := make([]S3JobActivity, 0, len(rows))
	for _, row := range rows {
		entry := S3JobActivity{ID: row.ID, Operation: S3Action(row.Operation), Name: row.Name, Status: row.Status, Attempts: row.Attempts}
		if row.ProgressJson.Valid {
			if err := json.Unmarshal([]byte(row.ProgressJson.String), &entry.Progress); err != nil {
				return nil, err
			}
		}
		if row.LastError.Valid {
			entry.Error = &row.LastError.String
		}
		result = append(result, entry)
	}
	return result, nil
}

func jobText(s string) sql.NullString {
	return sql.NullString{String: s, Valid: s != ""}
}

func (s *Service) activeS3Job(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (bool, error) {
	_, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
		Column1: workspaceID, DedupeKey: jobText(s3MutationJobKind),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (s *Service) RequireIdleS3StorageTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
	active, err := s.activeS3Job(ctx, q, workspaceID)
	if err != nil {
		return err
	}
	if active {
		return ErrStorageBusy
	}
	return nil
}

func (s *Service) canRunS3Action(ctx context.Context, target s3WorkspaceTarget, action S3Action) bool {
	if action == S3Copy {
		return s.s3Writable(ctx, target)
	}
	return s.s3Deletable(ctx, target)
}

// queueS3Mutation validates scoped IDs and the destination before accepting a
// durable operation. A blank job ID delegates to the local operation.
func (s *Service) queueS3Mutation(ctx context.Context, workspaceID string, req s3MutationRequest) (string, error) {
	outcome, handled, err := queueS3MutationWithOptions(ctx, s, workspaceID, req, MutationOptions[struct{}]{})
	if err != nil || !handled {
		return "", err
	}
	return outcome.JobID, nil
}

func queueS3MutationWithOptions[T any](ctx context.Context, s *Service, workspaceID string, req s3MutationRequest, opts MutationOptions[T]) (MutationOutcome[T], bool, error) {
	var zero MutationOutcome[T]
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	target, remote, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if err != nil || !remote {
		return zero, false, err
	}
	if opts.Before != nil {
		replayed, err := opts.Before(ctx)
		if err != nil {
			return zero, true, err
		}
		if replayed != nil {
			return *replayed, true, nil
		}
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return zero, true, err
	}
	if !s.canRunS3Action(ctx, target, req.Action) {
		return zero, true, ErrReadOnly
	}
	m := s.newS3Mutation(workspaceID, target, s.store.Queries())
	m.enforceShareLinkWall = req.EnforceShareLinkWall
	plans, err := s.planS3Mutation(ctx, m, req)
	if err != nil {
		return zero, true, err
	}
	var rememberJob func(context.Context, *sqlcgen.Queries, string) error
	if opts.Remember != nil {
		rememberJob = func(ctx context.Context, q *sqlcgen.Queries, jobID string) error {
			return opts.Remember(ctx, q, MutationOutcome[T]{JobID: jobID})
		}
	}
	jobID, err := s.enqueueS3Mutation(ctx, workspaceID, target, req.Action, plans, false, req.UpdateLinks, req.EnforceShareLinkWall, WriteAttributionFromContext(ctx), rememberJob)
	if err != nil {
		return zero, true, err
	}
	return MutationOutcome[T]{JobID: jobID}, true, nil
}

func (s *Service) enqueueS3Mutation(ctx context.Context, workspaceID string, target s3WorkspaceTarget, action S3Action, plans []s3MutationPlan, automatic, updateLinks, enforceShareLinkWall bool, attr WriteAttribution, remember func(context.Context, *sqlcgen.Queries, string) error) (string, error) {
	if s.jobs == nil {
		return "", ErrUnavailable
	}
	payload := s3MutationPayload{
		Binding: target.bindingKey(), Action: action, Plans: plans, Automatic: automatic,
		UpdateLinks: updateLinks, EnforceShareLinkWall: enforceShareLinkWall,
		Attribution: normalizeWriteAttribution(attr),
	}
	if len(plans) != 0 {
		payload.Name = plans[0].Name
		if len(plans) > 1 {
			payload.Name = fmt.Sprintf("%s +%d", payload.Name, len(plans)-1)
		}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	var job jobs.Job
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetDriveStorageSlug(ctx, workspaceID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}
		if err := s.RequireIdleS3StorageTx(ctx, q, workspaceID); err != nil {
			return err
		}
		if enforceShareLinkWall {
			if err := s.checkS3PlansShareLinkWallTx(ctx, q.DB(), workspaceID, action, plans); err != nil {
				return err
			}
		}
		var err error
		job, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID, Kind: s3MutationJobKind, DedupeKey: s3MutationJobKind, Payload: body,
		})
		if err != nil {
			return err
		}
		if remember != nil {
			return remember(ctx, q, job.ID)
		}
		return nil
	})
	return job.ID, err
}

func (s *Service) planS3Mutation(ctx context.Context, m *storageMutation, req s3MutationRequest) ([]s3MutationPlan, error) {
	if req.Action == S3Empty {
		rows, err := m.queries.ListDriveTrashForEmpty(ctx, m.workspaceID)
		if err != nil {
			return nil, err
		}
		return s3PurgePlans(rows), nil
	}
	if len(req.ItemIDs) == 0 || len(req.ItemIDs) > MaxTransferItems {
		return nil, ErrInvalidSelection
	}
	if req.Action == S3Restore || req.Action == S3Purge {
		row, err := s.findRestorableTrash(ctx, m, req.ItemIDs[0])
		if err != nil {
			return nil, err
		}
		plans := s3PurgePlans([]sqlcgen.DriveTrashItem{row})
		if req.EnforceShareLinkWall {
			if err := s.checkS3PlansShareLinkWallTx(ctx, m.queries.DB(), m.workspaceID, req.Action, plans); err != nil {
				return nil, err
			}
		}
		return plans, nil
	}

	var dest string
	if req.Action == S3Copy || req.Action == S3Move {
		var err error
		dest, err = m.folderPath(ctx, req.DestinationID)
		if err != nil {
			return nil, err
		}
		if req.EnforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), m.workspaceID, req.DestinationID, dest, false); err != nil {
				return nil, err
			}
		}
		if err := m.backend.RequireFolder(ctx, dest); err != nil {
			return nil, err
		}
	}
	paths := make(map[string]struct{}, len(req.ItemIDs))
	names := make(map[string]bool, len(req.ItemIDs))
	plans := make([]s3MutationPlan, 0, len(req.ItemIDs))
	rows := make([]sqlcgen.DriveItem, 0, len(req.ItemIDs))
	type plannedTarget struct {
		parent string
		name   string
		except string
	}
	targets := make([]plannedTarget, 0, len(req.ItemIDs))
	for _, itemID := range req.ItemIDs {
		row, err := findActiveItem(ctx, m.queries, m.workspaceID, itemID)
		if err != nil {
			return nil, err
		}
		if req.Action != S3Copy && protectedNotes(row) {
			return nil, ErrProtectedNotes
		}
		if _, exists := paths[row.RelPath]; exists {
			return nil, ErrInvalidSelection
		}
		paths[row.RelPath] = struct{}{}
		plan := s3MutationPlan{ItemID: row.ID, Source: row.RelPath, Name: row.Name, Folder: row.Kind == "folder"}
		if req.Action == S3Trash {
			plan.Target = itemPath(trashDirectory, row.ID)
			plans = append(plans, plan)
			rows = append(rows, row)
			targets = append(targets, plannedTarget{})
			continue
		}
		name, parent, except := row.Name, dest, ""
		if req.Action == S3Rename {
			name, parent, except = req.Name, path.Dir(row.RelPath), row.Name
		}
		if req.Action == S3Move && path.Dir(row.RelPath) == parent ||
			plan.Folder && (parent == row.RelPath || strings.HasPrefix(parent, row.RelPath+"/")) {
			return nil, ErrInvalidDestination
		}
		name, err = normalizeName(name)
		if err != nil {
			if req.Action == S3Rename {
				return nil, err
			}
			return nil, &TransferNameError{Path: row.RelPath, Cause: err}
		}
		plan.Target = itemPath(parent, name)
		plans = append(plans, plan)
		rows = append(rows, row)
		targets = append(targets, plannedTarget{parent: parent, name: name, except: except})
	}
	if req.Action != S3Trash {
		for _, plan := range plans {
			if underSkippedPath(path.Dir(plan.Source), paths) {
				return nil, ErrInvalidSelection
			}
		}
	}
	for i, row := range rows {
		expected := req.ExpectedWriteETags[row.ID]
		if expected == "" {
			continue
		}
		if err := checkS3WriteETag(ctx, m.s3, row, expected); err != nil {
			return nil, err
		}
		plans[i].ExpectedWriteETag = expected
	}
	if req.Action == S3Trash {
		collapsedExpected := make(map[string]string)
		plans = slices.DeleteFunc(plans, func(plan s3MutationPlan) bool {
			if underSkippedPath(path.Dir(plan.Source), paths) {
				if plan.ExpectedWriteETag != "" {
					collapsedExpected[plan.Source] = plan.ExpectedWriteETag
				}
				return true
			}
			return false
		})
		for srcPath, expected := range collapsedExpected {
			for i := range plans {
				if plans[i].Folder && strings.HasPrefix(srcPath, plans[i].Source+"/") {
					if plans[i].ExpectedDescendantWriteETags == nil {
						plans[i].ExpectedDescendantWriteETags = make(map[string]string)
					}
					plans[i].ExpectedDescendantWriteETags[srcPath] = expected
				}
			}
		}
		return plans, nil
	}
	for i, plan := range plans {
		t := targets[i]
		child, err := m.backend.LookupEquivalentChild(ctx, t.parent, t.name, t.except)
		if err != nil {
			return nil, err
		}
		if child.Name != "" || names[equivalentName(t.name)] {
			return nil, ErrNameTaken
		}
		names[equivalentName(t.name)] = true
		if req.Action == S3Copy && s.driveTagsEnabled {
			tagsByPath, tagErr := s.loadSourceExplicitTagsForCopyTx(ctx, m.queries, m.workspaceID, plan.Source)
			if tagErr != nil {
				return nil, tagErr
			}
			plans[i].ExplicitTags = tagsByPath
			plans[i].ExplicitTagsSnapshotted = true
		}
	}
	if req.EnforceShareLinkWall {
		if err := s.checkS3PlansShareLinkWallTx(ctx, m.queries.DB(), m.workspaceID, req.Action, plans); err != nil {
			return nil, err
		}
	}
	return plans, nil
}

func s3PurgePlans(rows []sqlcgen.DriveTrashItem) []s3MutationPlan {
	plans := make([]s3MutationPlan, 0, len(rows))
	for _, row := range rows {
		plans = append(plans, s3MutationPlan{
			ItemID: row.ItemID, Source: itemPath(trashDirectory, row.ItemID), Folder: row.Kind == "folder", TrashToken: row.StorageIdentity, OriginalPath: row.OriginalPath, Name: path.Base(row.OriginalPath),
		})
	}
	return plans
}

func (m *s3StorageBackend) restoreParents(ctx context.Context, desired string) (string, []string, error) {
	parent := "."
	var parents []string
	if desired == "." {
		return parent, parents, nil
	}
	for part := range strings.SplitSeq(desired, "/") {
		for n := 0; ; n++ {
			name := restoreName(part, n, false)
			child, err := m.equivalentChild(ctx, parent, name, "")
			if err != nil {
				return "", nil, err
			}
			if child.folder {
				parent = itemPath(parent, child.name)
				parents = append(parents, parent)
				break
			}
			if child.name == "" {
				parent = itemPath(parent, name)
				parents = append(parents, parent)
				break
			}
		}
	}
	return parent, parents, nil
}

func (s *Service) RetryS3Job(ctx context.Context, workspaceID, jobID string, allowPurge bool) error {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	if s.jobs == nil {
		return ErrUnavailable
	}
	job, err := s.jobs.GetJobForWorkspace(ctx, jobID, workspaceID)
	if errors.Is(err, jobs.ErrJobNotFound) || err == nil && job.Kind != s3MutationJobKind {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	var payload s3MutationPayload
	if err := json.Unmarshal(job.Payload, &payload); err != nil {
		return err
	}
	if !allowPurge && (payload.Action == S3Purge || payload.Action == S3Empty) {
		return ErrPurgeScopeDenied
	}
	target, remote, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if err != nil {
		return err
	}
	if !remote || target.bindingKey() != payload.Binding {
		return ErrDestinationChanged
	}
	if err := s.RequireIdleS3StorageTx(ctx, s.store.Queries(), workspaceID); err != nil {
		return err
	}
	if !s.canRunS3Action(ctx, target, payload.Action) {
		return ErrReadOnly
	}
	if job.Status != jobs.StatusFailed {
		return ErrStorageBusy
	}
	if err := s.jobs.RequeueDriveS3Job(ctx, job); err != nil {
		if errors.Is(err, jobs.ErrJobBusy) {
			return ErrStorageBusy
		}
		return fmt.Errorf("requeue Drive job: %w", err)
	}
	return nil
}

// DismissS3Job acknowledges and clears a failed S3 storage job from the
// Workspace's Activity & Uploads list.
func (s *Service) DismissS3Job(ctx context.Context, workspaceID, jobID string) error {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	if s.jobs == nil {
		return ErrUnavailable
	}
	job, err := s.jobs.GetJobForWorkspace(ctx, jobID, workspaceID)
	if errors.Is(err, jobs.ErrJobNotFound) || (err == nil && job.Kind != s3MutationJobKind) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if job.Status != jobs.StatusFailed {
		return ErrStorageBusy
	}
	if job.ClearedAt != nil {
		return nil
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := s.jobs.ClearJobTx(ctx, q, job.ID); err != nil && !errors.Is(err, jobs.ErrJobNotClearable) {
			return fmt.Errorf("dismiss Drive job: %w", err)
		}
		return nil
	})
}

func (s *Service) queueS3Retention(ctx context.Context, workspaceID string, target s3WorkspaceTarget) error {
	q := s.store.Queries()
	rows, err := q.ListDriveTrashMaintenance(ctx, sqlcgen.ListDriveTrashMaintenanceParams{
		WorkspaceID: workspaceID, ExpiresAt: s.clock.Now().Unix(),
	})
	if err != nil {
		return err
	}
	rows = slices.DeleteFunc(rows, func(row sqlcgen.DriveTrashItem) bool { return row.State != trashReady })
	if len(rows) == 0 || !s.s3Deletable(ctx, target) {
		return nil
	}
	failed, err := q.ListFailedS3RetentionItems(ctx, sqlcgen.ListFailedS3RetentionItemsParams{
		WorkspaceID: jobText(workspaceID), Binding: target.bindingKey(),
	})
	if err != nil {
		return err
	}
	for _, row := range rows {
		if slices.Contains(failed, row.ItemID) {
			continue
		}
		_, err := s.enqueueS3Mutation(ctx, workspaceID, target, S3Purge, s3PurgePlans([]sqlcgen.DriveTrashItem{row}), true, false, false, ServerWriteAttribution(), nil)
		if errors.Is(err, ErrStorageBusy) {
			return nil // A user action took the slot before retention.
		}
		return err
	}
	return nil
}

func checkpointS3Mutation(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, payload s3MutationPayload) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	updated, err := q.CheckpointDriveS3Job(ctx, sqlcgen.CheckpointDriveS3JobParams{
		ID: job.ID, WorkspaceID: jobText(job.WorkspaceID), LeaseOwner: jobText(job.LeaseOwner), PayloadJson: string(raw),
	})
	if err == nil && updated != 1 {
		return jobs.ErrLeaseLost
	}
	return err
}

func s3TrashExpiry(s *Service) int64 {
	return s.clock.Now().Add(s.trashRetention).Unix()
}

func (s *Service) OnS3JobUpdated(job jobs.Job) {
	if (job.Kind == s3MutationJobKind || job.Kind == s3SeedJobKind) &&
		(job.Status == jobs.StatusSucceeded || job.Status == jobs.StatusFailed || job.Status == jobs.StatusCancelled) {
		s.queueS3Scan(job.WorkspaceID)
	}
}
