package tasks

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

const (
	maxTagsPerTask         = 50
	defaultSharedTagsLimit = 8
	maxSharedTagsLimit     = 8
)

// SharedTag is one merged Workspace-wide tag suggestion combining Notes, Tasks, and Drive.
type SharedTag struct {
	Path       string     `json:"path" doc:"Normalized lowercase tag path without a leading hash."`
	Count      int64      `json:"count" doc:"Summed count of eligible Notes, active Tasks, and active Drive items carrying this tag or a descendant."`
	NoteCount  int64      `json:"note_count" doc:"Count of eligible Notes carrying this tag or a descendant."`
	TaskCount  int64      `json:"task_count" doc:"Count of active Tasks carrying this tag or a descendant."`
	DriveCount int64      `json:"drive_count" doc:"Count of active Drive items carrying this tag or a descendant."`
	LastUsedAt *time.Time `json:"last_used_at,omitempty" doc:"Newest timestamp when a Note, Task, or Drive item carrying this tag was updated."`
}

// SharedTagList is the payload of GET /api/v1/tags.
type SharedTagList struct {
	Items []SharedTag `json:"items" nullable:"false" doc:"Merged Workspace-wide tag suggestions ordered by recency (empty prefix) or prefix/nested-segment relevance."`
}

// TaskTagCount is one nested Task tag entry with its active task count for the Tasks sidebar.
type TaskTagCount struct {
	Path  string `json:"path" doc:"Normalized lowercase tag path without a leading hash."`
	Count int64  `json:"count" doc:"Distinct active Tasks carrying this tag or a descendant."`
}

// TaskTagList is the payload of GET /api/v1/tasks/tags.
type TaskTagList struct {
	Items []TaskTagCount `json:"items" nullable:"false" doc:"Nested Task tags and active task counts ordered alphabetically by path."`
}

// ListSharedTagsParams configures GET /api/v1/tags.
type ListSharedTagsParams struct {
	Prefix string
	Limit  int
}

func detectTableOrView(ctx context.Context, store *db.Store, objectType, name string) bool {
	if store == nil || store.Reader() == nil {
		return false
	}
	var found string
	return store.Reader().QueryRowContext(ctx,
		`SELECT name FROM sqlite_master WHERE type = ? AND name = ?`, objectType, name).Scan(&found) == nil
}

func detectTableColumn(ctx context.Context, store *db.Store, table, column string) bool {
	if store == nil || store.Reader() == nil {
		return false
	}
	var count int
	return store.Reader().QueryRowContext(ctx,
		`SELECT count(*) FROM pragma_table_info(?) WHERE name = ?`, table, column).Scan(&count) == nil && count > 0
}

func foldTagKey(raw string) string {
	trimmed := strings.TrimPrefix(strings.TrimSpace(raw), "#")
	if trimmed == "" {
		return ""
	}
	return norm.NFC.String(cases.Fold().String(trimmed))
}

func tagsInputParam(tags []string) *[]string {
	if tags == nil {
		return nil
	}
	return &tags
}

// normalizeTaskTags validates, case-folds, deduplicates, and sorts explicit task tags.
func normalizeTaskTags(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	if len(raw) > maxTagsPerTask {
		return nil, fmt.Errorf("%w: at most %d tags per task", ErrValidation, maxTagsPerTask)
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		normTag := notemeta.NormalizeTag(item)
		if normTag == "" {
			return nil, fmt.Errorf("%w: invalid tag %q", ErrValidation, item)
		}
		if _, dup := seen[normTag]; dup {
			continue
		}
		seen[normTag] = struct{}{}
		out = append(out, normTag)
	}
	slices.Sort(out)
	return out, nil
}

// normalizeTagFilter validates and deduplicates query tag filters.
func normalizeTagFilter(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if strings.TrimSpace(item) == "" {
			continue
		}
		normTag := notemeta.NormalizeTag(item)
		if normTag == "" {
			return nil, fmt.Errorf("%w: invalid tag filter %q", ErrValidation, item)
		}
		if _, dup := seen[normTag]; dup {
			continue
		}
		seen[normTag] = struct{}{}
		out = append(out, normTag)
	}
	return out, nil
}

// expandTaskTagPaths expands explicit tags into every ancestor prefix path,
// mapping each path to whether it was explicitly attached to the task.
func expandTaskTagPaths(explicit []string) map[string]bool {
	paths := make(map[string]bool, len(explicit)*2)
	for _, tag := range explicit {
		parts := strings.Split(tag, "/")
		prefix := ""
		for i, seg := range parts {
			if i == 0 {
				prefix = seg
			} else {
				prefix += "/" + seg
			}
			isExplicit := i == len(parts)-1
			if isExplicit || !paths[prefix] {
				paths[prefix] = isExplicit || paths[prefix]
			}
		}
	}
	return paths
}

// replaceTaskTagsTx synchronizes task_tag_paths for one task inside the caller's
// write transaction, preserving updated_at for unchanged paths so last_used_at
// accurately reflects when each tag was most recently applied.
func (s *Service) replaceTaskTagsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, taskID string,
	explicit []string,
	nowStr string,
) (bool, error) {
	if !s.taskTagsEnabled {
		return false, nil
	}
	existingRows, err := q.ListTaskTagPathsByTask(ctx, sqlcgen.ListTaskTagPathsByTaskParams{
		WorkspaceID: workspaceID,
		TaskID:      taskID,
	})
	if err != nil {
		return false, fmt.Errorf("tasks: list existing task tags: %w", err)
	}
	existing := make(map[string]sqlcgen.ListTaskTagPathsByTaskRow, len(existingRows))
	for _, row := range existingRows {
		existing[row.Path] = row
	}

	target := expandTaskTagPaths(explicit)
	changed := false

	for path := range existing {
		if _, keep := target[path]; !keep {
			if err := q.DeleteTaskTagPath(ctx, sqlcgen.DeleteTaskTagPathParams{
				WorkspaceID: workspaceID,
				TaskID:      taskID,
				Path:        path,
			}); err != nil {
				return false, fmt.Errorf("tasks: delete task tag %q: %w", path, err)
			}
			changed = true
		}
	}

	sortedPaths := make([]string, 0, len(target))
	for path := range target {
		sortedPaths = append(sortedPaths, path)
	}
	slices.Sort(sortedPaths)

	for _, path := range sortedPaths {
		var isExplicit int64
		if target[path] {
			isExplicit = 1
		}
		prev, existed := existing[path]
		if existed && prev.IsExplicit == isExplicit {
			continue
		}
		updatedAt := nowStr
		if existed && isExplicit == 0 {
			// Keep existing timestamp when an explicit tag demotes to ancestor-only.
			updatedAt = prev.UpdatedAt
		}
		if err := q.UpsertTaskTagPath(ctx, sqlcgen.UpsertTaskTagPathParams{
			WorkspaceID: workspaceID,
			TaskID:      taskID,
			Path:        path,
			IsExplicit:  isExplicit,
			UpdatedAt:   updatedAt,
		}); err != nil {
			return false, fmt.Errorf("tasks: upsert task tag %q: %w", path, err)
		}
		changed = true
	}

	return changed, nil
}

// attachTaskTagsTx populates Tags on each target TaskResource and its embedded Subtasks in batch.
func (s *Service) attachTaskTagsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets ...*TaskResource) error {
	if !s.taskTagsEnabled || len(targets) == 0 {
		return nil
	}
	var flat []*TaskResource
	var ids []string
	seen := make(map[string]struct{}, len(targets))
	var collect func(tr *TaskResource)
	collect = func(tr *TaskResource) {
		if tr == nil || tr.ID == "" {
			return
		}
		flat = append(flat, tr)
		if _, ok := seen[tr.ID]; !ok {
			seen[tr.ID] = struct{}{}
			ids = append(ids, tr.ID)
		}
		for i := range tr.Subtasks {
			collect(&tr.Subtasks[i])
		}
	}
	for _, tr := range targets {
		collect(tr)
	}
	if len(ids) == 0 {
		return nil
	}

	idsJSON, err := json.Marshal(ids)
	if err != nil {
		return fmt.Errorf("tasks: marshal tag task ids: %w", err)
	}
	rows, err := q.ListTaskExplicitTagsByTaskIDs(ctx, sqlcgen.ListTaskExplicitTagsByTaskIDsParams{
		WorkspaceID: workspaceID,
		IdsJson:     string(idsJSON),
	})
	if err != nil {
		return fmt.Errorf("tasks: batch load task tags: %w", err)
	}
	byTask := make(map[string][]string)
	for _, row := range rows {
		byTask[row.TaskID] = append(byTask[row.TaskID], row.Path)
	}
	for _, tr := range flat {
		if tags := byTask[tr.ID]; len(tags) > 0 {
			tr.Tags = tags
		} else {
			tr.Tags = nil
		}
	}
	return nil
}

func (s *Service) loadTaskSearchTagsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, taskID string) (string, error) {
	if !s.taskTagsEnabled {
		return "", nil
	}
	tags, err := q.ListTaskExplicitTagsByTask(ctx, sqlcgen.ListTaskExplicitTagsByTaskParams{
		WorkspaceID: workspaceID,
		TaskID:      taskID,
	})
	if err != nil {
		return "", fmt.Errorf("tasks: load task tags for search: %w", err)
	}
	return strings.Join(tags, " "), nil
}

// ListTaskTags returns all nested Task tags and active task counts for workspaceID
// (used by the Tasks sidebar tag tree).
func (s *Service) ListTaskTags(ctx context.Context, workspaceID string) (TaskTagList, error) {
	out := TaskTagList{Items: []TaskTagCount{}}
	if !s.taskTagsEnabled {
		return out, nil
	}
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListActiveTaskTagCounts(ctx, workspaceID)
		if err != nil {
			return fmt.Errorf("tasks: list task tags: %w", err)
		}
		out.Items = make([]TaskTagCount, 0, len(rows))
		for _, row := range rows {
			out.Items = append(out.Items, TaskTagCount{
				Path:  row.Path,
				Count: row.TaskCount,
			})
		}
		return nil
	})
	return out, err
}

// ListSharedTags returns the merged, case-insensitive Workspace-wide tag list
// combining eligible Notes (note_tag_paths), active Tasks (task_tag_paths),
// and active Drive items (drive_item_tag_paths), summing counts and taking
// newest last_used_at.
//
// Empty prefix returns the most recently used tags (capped at limit, max 8).
// Non-empty prefix ranks prefix matches first, then nested-segment prefix matches
// (e.g. "out" -> "project/outpost"), breaking ties by summed count descending,
// then last_used_at descending, then path ascending.
func (s *Service) ListSharedTags(ctx context.Context, workspaceID string, params ListSharedTagsParams) (SharedTagList, error) {
	limit := params.Limit
	if limit == 0 {
		limit = defaultSharedTagsLimit
	}
	if limit < 1 || limit > maxSharedTagsLimit {
		return SharedTagList{Items: []SharedTag{}}, fmt.Errorf("%w: limit must be between 1 and %d", ErrValidation, maxSharedTagsLimit)
	}

	prefix := foldTagKey(params.Prefix)
	merged := make(map[string]*SharedTag)
	mergeTimestamp := func(dst **time.Time, cand time.Time) {
		if cand.IsZero() {
			return
		}
		u := cand.UTC()
		if *dst == nil || u.After(**dst) {
			*dst = &u
		}
	}

	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if s.taskTagsEnabled {
			taskRows, err := q.ListActiveTaskTagCounts(ctx, workspaceID)
			if err != nil {
				return fmt.Errorf("tasks: list active task tag counts: %w", err)
			}
			for _, row := range taskRows {
				key := foldTagKey(row.Path)
				if key == "" {
					continue
				}
				entry, ok := merged[key]
				if !ok {
					entry = &SharedTag{Path: key}
					merged[key] = entry
				}
				entry.TaskCount += row.TaskCount
				entry.Count += row.TaskCount
				if ts, pErr := time.Parse(time.RFC3339Nano, row.LastUsedAt); pErr == nil {
					mergeTimestamp(&entry.LastUsedAt, ts)
				}
			}
		}

		if s.noteTagsEnabled {
			noteRows, err := q.ListActiveNoteTagCounts(ctx, workspaceID)
			if err != nil && !isMissingTableErr(err) {
				return fmt.Errorf("tasks: list active note tag counts: %w", err)
			}
			for _, row := range noteRows {
				key := foldTagKey(row.Path)
				if key == "" {
					continue
				}
				entry, ok := merged[key]
				if !ok {
					entry = &SharedTag{Path: key}
					merged[key] = entry
				}
				entry.NoteCount += row.NoteCount
				entry.Count += row.NoteCount
				if row.LastUsedNs > 0 {
					mergeTimestamp(&entry.LastUsedAt, time.Unix(0, row.LastUsedNs))
				}
			}
		}

		if s.driveTagsEnabled {
			driveRows, err := q.ListActiveDriveTagCounts(ctx, workspaceID)
			if err != nil && !isMissingTableErr(err) {
				return fmt.Errorf("tasks: list active drive tag counts: %w", err)
			}
			for _, row := range driveRows {
				key := foldTagKey(row.Path)
				if key == "" {
					continue
				}
				entry, ok := merged[key]
				if !ok {
					entry = &SharedTag{Path: key}
					merged[key] = entry
				}
				entry.DriveCount += row.DriveCount
				entry.Count += row.DriveCount
				if ts, pErr := time.Parse(time.RFC3339Nano, row.LastUsedAt); pErr == nil {
					mergeTimestamp(&entry.LastUsedAt, ts)
				}
			}
		}
		return nil
	})
	if err != nil {
		return SharedTagList{Items: []SharedTag{}}, err
	}

	type rankedTag struct {
		tag  SharedTag
		rank int // 0 = exact match, 1 = prefix match, 2 = nested-segment prefix match
	}
	candidates := make([]rankedTag, 0, len(merged))
	for _, entry := range merged {
		if prefix == "" {
			candidates = append(candidates, rankedTag{tag: *entry, rank: 0})
			continue
		}
		switch {
		case entry.Path == prefix:
			candidates = append(candidates, rankedTag{tag: *entry, rank: 0})
		case strings.HasPrefix(entry.Path, prefix):
			candidates = append(candidates, rankedTag{tag: *entry, rank: 1})
		case strings.Contains(entry.Path, "/"+prefix):
			candidates = append(candidates, rankedTag{tag: *entry, rank: 2})
		}
	}

	compareTimeDesc := func(a, b *time.Time) int {
		switch {
		case a == nil && b == nil:
			return 0
		case a == nil:
			return 1
		case b == nil:
			return -1
		case a.After(*b):
			return -1
		case b.After(*a):
			return 1
		default:
			return 0
		}
	}

	if prefix == "" {
		slices.SortFunc(candidates, func(a, b rankedTag) int {
			if c := compareTimeDesc(a.tag.LastUsedAt, b.tag.LastUsedAt); c != 0 {
				return c
			}
			if c := cmp.Compare(b.tag.Count, a.tag.Count); c != 0 {
				return c
			}
			return cmp.Compare(a.tag.Path, b.tag.Path)
		})
	} else {
		slices.SortFunc(candidates, func(a, b rankedTag) int {
			if c := cmp.Compare(a.rank, b.rank); c != 0 {
				return c
			}
			if c := cmp.Compare(b.tag.Count, a.tag.Count); c != 0 {
				return c
			}
			if c := compareTimeDesc(a.tag.LastUsedAt, b.tag.LastUsedAt); c != 0 {
				return c
			}
			return cmp.Compare(a.tag.Path, b.tag.Path)
		})
	}

	if len(candidates) > limit {
		candidates = candidates[:limit]
	}
	items := make([]SharedTag, len(candidates))
	for i, c := range candidates {
		items[i] = c.tag
	}
	return SharedTagList{Items: items}, nil
}

func isMissingTableErr(err error) bool {
	if err == nil {
		return false
	}
	return strings.Contains(strings.ToLower(err.Error()), "no such table")
}

// listTaskIDsByTagPathsTx returns the set of task IDs in workspaceID matching any of paths.
func (s *Service) listTaskIDsByTagPathsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, paths []string) (map[string]struct{}, error) {
	if !s.taskTagsEnabled || len(paths) == 0 {
		return map[string]struct{}{}, nil
	}
	pathsJSON, err := json.Marshal(paths)
	if err != nil {
		return nil, fmt.Errorf("tasks: marshal tag filter paths: %w", err)
	}
	ids, err := q.ListTaskIDsByTagPaths(ctx, sqlcgen.ListTaskIDsByTagPathsParams{
		WorkspaceID: workspaceID,
		PathsJson:   string(pathsJSON),
	})
	if err != nil {
		return nil, fmt.Errorf("tasks: filter by tag paths: %w", err)
	}
	out := make(map[string]struct{}, len(ids))
	for _, taskID := range ids {
		out[taskID] = struct{}{}
	}
	return out, nil
}
