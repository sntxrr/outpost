package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// GetCounts returns the Today / Overdue / Upcoming task counts for the Rail badge and sidebar.
func (s *Service) GetCounts(ctx context.Context, workspaceID, queryTZ string) (CountsResource, error) {
	today, _ := s.resolveToday(ctx, workspaceID, queryTZ)
	var out CountsResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.CountTasksToday(ctx, sqlcgen.CountTasksTodayParams{
			Today:       sql.NullString{String: today, Valid: true},
			WorkspaceID: workspaceID,
		})
		if err != nil {
			return err
		}
		upcomingCount, err := q.CountTasksUpcoming(ctx, sqlcgen.CountTasksUpcomingParams{
			WorkspaceID: workspaceID,
			Today:       sql.NullString{String: today, Valid: true},
		})
		if err != nil {
			return err
		}
		out = CountsResource{
			TodayCount:    row.OverdueCount + row.DueTodayCount,
			OverdueCount:  row.OverdueCount,
			DueTodayCount: row.DueTodayCount,
			UpcomingCount: upcomingCount,
		}
		return nil
	})
	return out, err
}

// GetTask looks up a single Task or Subtask by tsk_ ID or T- ref.
func (s *Service) GetTask(ctx context.Context, workspaceID, idOrRef string) (TaskResource, error) {
	return s.GetTaskInTimezone(ctx, workspaceID, idOrRef, "")
}

// GetTaskInTimezone looks up a single Task or Subtask by tsk_ ID or T- ref,
// projecting returned recurring tasks (and their Subtasks) at read time using
// calendar_timezone or the optional browser timezone fallback.
func (s *Service) GetTaskInTimezone(ctx context.Context, workspaceID, idOrRef, queryTZ string) (TaskResource, error) {
	today, _ := s.resolveToday(ctx, workspaceID, queryTZ)
	cutoff := s.trashCutoff()
	var out TaskResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
		if err != nil {
			return err
		}
		if isTrashExpired(row.DeletedAt, cutoff) {
			return ErrNotFound
		}
		out, err = taskResourceFromRow(row)
		if err != nil {
			return err
		}
		rowReturned := IsReturnedRecurring(row, today)
		if rowReturned && !row.ParentID.Valid {
			restoredColID, rErr := resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
			if rErr != nil {
				return rErr
			}
			out.ColumnID = restoredColID
			out.PreviousColumnID = nil
			out.CompletedAt = nil
			out.ReturnDate = nil
		} else if rowReturned {
			out.PreviousColumnID = nil
			out.CompletedAt = nil
			out.ReturnDate = nil
		}

		if row.ParentID.Valid {
			if parent, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
				WorkspaceID: workspaceID,
				ID:          row.ParentID.String,
			}); err == nil && !isTrashExpired(parent.DeletedAt, cutoff) {
				pt := parent.Title
				out.ParentTitle = &pt
				if IsReturnedRecurring(parent, today) {
					if restoredColID, rErr := resolveRestoredColumnIDTx(ctx, q, workspaceID, parent.PreviousColumnID); rErr == nil {
						out.ColumnID = restoredColID
					}
					out.CompletedAt = nil
					out.ReturnDate = nil
					out.PreviousColumnID = nil
				}
			}
		} else {
			subRows, err := q.ListAllTasksByParent(ctx, sqlcgen.ListAllTasksByParentParams{
				WorkspaceID: workspaceID,
				ParentID:    sql.NullString{String: row.ID, Valid: true},
			})
			if err != nil {
				return err
			}
			if len(subRows) > 0 {
				subs := make([]TaskResource, 0, len(subRows))
				for _, sr := range subRows {
					switch {
					case row.DeletedAt.Valid:
						if !sr.DeletedAt.Valid || isTrashExpired(sr.DeletedAt, cutoff) {
							continue
						}
					case row.ArchivedAt.Valid:
						if sr.DeletedAt.Valid || !sr.ArchivedAt.Valid {
							continue
						}
					default:
						if sr.DeletedAt.Valid || sr.ArchivedAt.Valid {
							continue
						}
					}
					subRes, err := taskResourceFromRow(sr)
					if err != nil {
						return err
					}
					if rowReturned || IsReturnedRecurring(sr, today) {
						subRes.CompletedAt = nil
						subRes.ReturnDate = nil
						subRes.PreviousColumnID = nil
						subRes.ColumnID = out.ColumnID
					}
					pt := out.Title
					subRes.ParentTitle = &pt
					subs = append(subs, subRes)
				}
				if len(subs) > 0 {
					out.Subtasks = subs
				}
			}
		}
		return s.enrichTaskResourcesTx(ctx, q, workspaceID, &out)
	})
	return out, err
}

type parsedListTasksQuery struct {
	limit       int
	cursor      pagination.Cursor
	view        string
	dueFrom     string
	dueTo       string
	hasDueRange bool
	filterTags  []string
}

type listFilterContext struct {
	view                       string
	filterColID                string
	filterParentID             string
	dueFrom                    string
	dueTo                      string
	hasDueRange                bool
	openOnly                   bool
	filterTags                 []string
	matchingTagTaskIDs         map[string]struct{}
	parentsWithMatchingSubtask map[string]bool
	presentIDs                 map[string]struct{}
	today                      string
	loc                        *time.Location
	doneColID                  string
	returnedParents            map[string]string
	effCol                     func(sqlcgen.Task) string
}

// ListTasks returns a cursor-paginated page of tasks filtered by view, column_id, or parent_id.
func (s *Service) ListTasks(ctx context.Context, workspaceID string, params ListTasksParams) (TaskPageResult, error) {
	query, err := parseListTasksParams(params)
	if err != nil {
		return TaskPageResult{}, err
	}

	today, loc := s.resolveToday(ctx, workspaceID, params.Timezone)
	cutoff := s.trashCutoff()

	var result TaskPageResult
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// Validate explicit column_id / parent_id ownership first so cross-Workspace IDs 404.
		filterColID, filterParentID, err := resolveListFiltersTx(ctx, q, workspaceID, params, cutoff)
		if err != nil {
			return err
		}

		cols, err := q.ListTaskColumns(ctx, workspaceID)
		if err != nil {
			return err
		}
		colIndex := make(map[string]int, len(cols))
		colByID := make(map[string]sqlcgen.TaskColumn, len(cols))
		doneColID := ""
		inboxColID := ""
		for i, c := range cols {
			colIndex[c.ID] = i
			colByID[c.ID] = c
			if c.Role == ColumnRoleDone {
				doneColID = c.ID
			}
			if c.Role == ColumnRoleInbox {
				inboxColID = c.ID
			}
		}

		rows, err := fetchListTaskRowsTx(ctx, q, workspaceID, query, filterParentID, cutoff)
		if err != nil {
			return err
		}

		presentIDs := make(map[string]struct{}, len(rows))
		if (query.view == "archive" || query.view == "trash") && filterParentID == "" {
			for _, r := range rows {
				if !r.ParentID.Valid {
					presentIDs[r.ID] = struct{}{}
				}
			}
		}

		returnedParents := returnedParentColumns(rows, today, colByID, inboxColID)
		effCol := func(r sqlcgen.Task) string {
			if parentColID, ok := isSubtaskOfReturnedParent(r, returnedParents); ok {
				return parentColID
			}
			return effectiveColumnIDForRow(r, today, colByID, inboxColID)
		}

		matchingTagTaskIDs, parentsWithMatchingSubtask, err := s.resolveListTagFiltersTx(ctx, q, workspaceID, query.view, filterParentID, query.filterTags, rows)
		if err != nil {
			return err
		}

		filtered := filterListTaskRows(rows, listFilterContext{
			view:                       query.view,
			filterColID:                filterColID,
			filterParentID:             filterParentID,
			dueFrom:                    query.dueFrom,
			dueTo:                      query.dueTo,
			hasDueRange:                query.hasDueRange,
			openOnly:                   params.OpenOnly,
			filterTags:                 query.filterTags,
			matchingTagTaskIDs:         matchingTagTaskIDs,
			parentsWithMatchingSubtask: parentsWithMatchingSubtask,
			presentIDs:                 presentIDs,
			today:                      today,
			loc:                        loc,
			doneColID:                  doneColID,
			returnedParents:            returnedParents,
			effCol:                     effCol,
		})

		sortListTaskRows(filtered, query.view, query.hasDueRange, colIndex, doneColID, today, loc, returnedParents, effCol)

		start := seekListTaskCursor(filtered, query.cursor, query.view)
		window := filtered[start:]
		if len(window) > query.limit+1 {
			window = window[:query.limit+1]
		}

		resources := make([]TaskResource, 0, len(window))
		for _, r := range window {
			res, err := taskResourceFromRow(r)
			if err != nil {
				return err
			}
			projectReturnedTaskResource(&res, r, today, colByID, inboxColID)
			if parentColID, ok := isSubtaskOfReturnedParent(r, returnedParents); ok {
				res.ColumnID = parentColID
				res.CompletedAt = nil
				res.ReturnDate = nil
				res.PreviousColumnID = nil
			}
			resources = append(resources, res)
		}

		embedSubtasks := filterParentID == "" && (query.view == "board" || query.view == "archive" || query.view == "trash")
		if err := attachSubtasksAndParentTitles(rows, resources, embedSubtasks, query.view, today, returnedParents); err != nil {
			return err
		}
		resolveMissingParentTitlesTx(ctx, q, workspaceID, resources, cutoff)

		linkTargets := make([]*TaskResource, len(resources))
		for i := range resources {
			linkTargets[i] = &resources[i]
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, linkTargets...); err != nil {
			return err
		}
		page, err := pagination.BuildPage(resources, query.limit, buildListTaskCursor(query.view))
		if err != nil {
			return err
		}
		result = TaskPageResult{Page: page}
		if query.view == "trash" {
			result.RetentionDays = TrashRetentionDays
		}
		return nil
	})
	return result, err
}

func parseListTasksParams(params ListTasksParams) (parsedListTasksQuery, error) {
	limit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return parsedListTasksQuery{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}
	var cursor pagination.Cursor
	if strings.TrimSpace(params.After) != "" {
		cursor, err = pagination.DecodeCursor(params.After)
		if err == nil {
			_, err = id.Parse(id.PrefixTask, cursor.ID)
		}
		if err != nil {
			return parsedListTasksQuery{}, ErrInvalidCursor
		}
	}

	view := strings.ToLower(strings.TrimSpace(params.View))
	switch view {
	case "", "board", "today", "upcoming", "archive", "trash":
	default:
		return parsedListTasksQuery{}, fmt.Errorf("%w: unknown view %q", ErrValidation, params.View)
	}

	var dueFrom, dueTo string
	if raw := strings.TrimSpace(params.DueFrom); raw != "" {
		dueFrom, err = validateDate(raw)
		if err != nil {
			return parsedListTasksQuery{}, err
		}
	}
	if raw := strings.TrimSpace(params.DueTo); raw != "" {
		dueTo, err = validateDate(raw)
		if err != nil {
			return parsedListTasksQuery{}, err
		}
	}
	if dueFrom != "" && dueTo != "" && dueFrom > dueTo {
		return parsedListTasksQuery{}, fmt.Errorf("%w: due_from must not be after due_to", ErrValidation)
	}

	filterTags, err := normalizeTagFilter(params.Tags)
	if err != nil {
		return parsedListTasksQuery{}, err
	}

	return parsedListTasksQuery{
		limit:       limit,
		cursor:      cursor,
		view:        view,
		dueFrom:     dueFrom,
		dueTo:       dueTo,
		hasDueRange: dueFrom != "" || dueTo != "",
		filterTags:  filterTags,
	}, nil
}

func resolveListFiltersTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, params ListTasksParams, cutoff string) (filterColID, filterParentID string, err error) {
	if raw := strings.TrimSpace(params.ColumnID); raw != "" {
		col, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{WorkspaceID: workspaceID, ID: raw})
		if errors.Is(err, sql.ErrNoRows) {
			return "", "", ErrNotFound
		}
		if err != nil {
			return "", "", err
		}
		filterColID = col.ID
	}
	if raw := strings.TrimSpace(params.ParentID); raw != "" {
		parent, err := resolveTaskTx(ctx, q, workspaceID, raw)
		if err != nil {
			return "", "", err
		}
		if isTrashExpired(parent.DeletedAt, cutoff) {
			return "", "", ErrNotFound
		}
		filterParentID = parent.ID
	}
	return filterColID, filterParentID, nil
}

func fetchListTaskRowsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, query parsedListTasksQuery, filterParentID, cutoff string) ([]sqlcgen.Task, error) {
	switch {
	case filterParentID != "" && (query.view == "archive" || query.view == "trash"):
		allChildren, err := q.ListAllTasksByParent(ctx, sqlcgen.ListAllTasksByParentParams{
			WorkspaceID: workspaceID,
			ParentID:    sql.NullString{String: filterParentID, Valid: true},
		})
		if err != nil {
			return nil, err
		}
		var rows []sqlcgen.Task
		for _, child := range allChildren {
			if query.view == "archive" && child.ArchivedAt.Valid && !child.DeletedAt.Valid {
				rows = append(rows, child)
			} else if query.view == "trash" && child.DeletedAt.Valid && !isTrashExpired(child.DeletedAt, cutoff) {
				rows = append(rows, child)
			}
		}
		return rows, nil
	case filterParentID != "":
		return q.ListActiveTasksByParent(ctx, sqlcgen.ListActiveTasksByParentParams{
			WorkspaceID: workspaceID,
			ParentID:    sql.NullString{String: filterParentID, Valid: true},
		})
	case query.view == "archive":
		return q.ListWorkspaceArchivedTasks(ctx, workspaceID)
	case query.view == "trash":
		return q.ListWorkspaceTrashedTasks(ctx, sqlcgen.ListWorkspaceTrashedTasksParams{
			WorkspaceID: workspaceID,
			Cutoff:      sql.NullString{String: cutoff, Valid: true},
		})
	case query.view == "" && query.hasDueRange:
		return q.ListWorkspaceTasksByDueRange(ctx, sqlcgen.ListWorkspaceTasksByDueRangeParams{
			WorkspaceID: workspaceID,
			DueFrom:     query.dueFrom,
			DueTo:       query.dueTo,
		})
	default:
		return q.ListWorkspaceActiveTasks(ctx, workspaceID)
	}
}

func (s *Service) resolveListTagFiltersTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, view, filterParentID string,
	filterTags []string,
	rows []sqlcgen.Task,
) (map[string]struct{}, map[string]bool, error) {
	if len(filterTags) == 0 {
		return nil, nil, nil
	}
	matchingTagTaskIDs, err := s.listTaskIDsByTagPathsTx(ctx, q, workspaceID, filterTags)
	if err != nil {
		return nil, nil, err
	}
	var parentsWithMatchingSubtask map[string]bool
	if view == "board" && filterParentID == "" && len(matchingTagTaskIDs) > 0 {
		parentsWithMatchingSubtask = make(map[string]bool)
		for _, r := range rows {
			if r.ParentID.Valid && !r.DeletedAt.Valid && !r.ArchivedAt.Valid {
				if _, ok := matchingTagTaskIDs[r.ID]; ok {
					parentsWithMatchingSubtask[r.ParentID.String] = true
				}
			}
		}
	}
	return matchingTagTaskIDs, parentsWithMatchingSubtask, nil
}

func filterListTaskRows(rows []sqlcgen.Task, fc listFilterContext) []sqlcgen.Task {
	filtered := make([]sqlcgen.Task, 0, len(rows))
	for _, r := range rows {
		if fc.filterColID != "" && fc.effCol(r) != fc.filterColID {
			continue
		}
		if len(fc.filterTags) > 0 {
			_, selfMatch := fc.matchingTagTaskIDs[r.ID]
			subMatch := fc.view == "board" && fc.filterParentID == "" && fc.parentsWithMatchingSubtask[r.ID]
			if !selfMatch && !subMatch {
				continue
			}
		}
		if fc.openOnly {
			_, parentReturned := isSubtaskOfReturnedParent(r, fc.returnedParents)
			if !IsTaskEffectivelyOpen(r, fc.today) && !parentReturned {
				continue
			}
		}
		if fc.hasDueRange {
			if !r.DueDate.Valid {
				continue
			}
			if fc.dueFrom != "" && r.DueDate.String < fc.dueFrom {
				continue
			}
			if fc.dueTo != "" && r.DueDate.String > fc.dueTo {
				continue
			}
		}
		switch fc.view {
		case "board":
			if fc.filterParentID == "" && r.ParentID.Valid {
				continue
			}
			if !r.CompletedAt.Valid && r.StartDate.Valid && r.StartDate.String > fc.today {
				continue
			}
			if r.ReturnDate.Valid && r.ReturnDate.String > fc.today && r.ColumnID != fc.doneColID {
				continue
			}
		case "today":
			if !isTodayTask(r, fc.today, fc.loc, fc.returnedParents) {
				continue
			}
		case "upcoming":
			if !IsUpcomingTask(r, fc.today) {
				continue
			}
		case "archive", "trash":
			if fc.filterParentID == "" && r.ParentID.Valid {
				if _, parentPresent := fc.presentIDs[r.ParentID.String]; parentPresent {
					continue
				}
			}
		}
		filtered = append(filtered, r)
	}
	return filtered
}

// resolveMissingParentTitlesTx resolves ParentTitle for Subtasks whose parent fell
// outside the query window (e.g. a dated Subtask returned by due_from/due_to whose
// parent has no due date).
func resolveMissingParentTitlesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, resources []TaskResource, cutoff string) {
	missingParents := make(map[string]string)
	for i := range resources {
		if resources[i].ParentID == nil || resources[i].ParentTitle != nil {
			continue
		}
		pid := *resources[i].ParentID
		if title, cached := missingParents[pid]; cached {
			if title != "" {
				t := title
				resources[i].ParentTitle = &t
			}
			continue
		}
		parentRow, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          pid,
		})
		if err == nil && !isTrashExpired(parentRow.DeletedAt, cutoff) {
			missingParents[pid] = parentRow.Title
			t := parentRow.Title
			resources[i].ParentTitle = &t
		} else {
			missingParents[pid] = ""
		}
	}
}

func archiveSortKey(r sqlcgen.Task) string {
	if r.CompletedAt.Valid && r.CompletedAt.String != "" {
		return r.CompletedAt.String
	}
	return r.ArchivedAt.String
}

func isTodayTask(r sqlcgen.Task, today string, loc *time.Location, returnedParents map[string]string) bool {
	_, parentReturned := isSubtaskOfReturnedParent(r, returnedParents)
	if IsTaskEffectivelyOpen(r, today) || parentReturned {
		return r.DueDate.Valid && r.DueDate.String <= today
	}
	// Checked off today stays visible and crossed out until tomorrow.
	ts, err := time.Parse(time.RFC3339Nano, r.CompletedAt.String)
	if err != nil {
		return false
	}
	return ts.In(loc).Format("2006-01-02") == today
}
