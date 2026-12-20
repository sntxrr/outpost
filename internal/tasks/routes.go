package tasks

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	tasksBasePath  = "/api/v1/tasks"
	privateNoStore = "private, no-store"
)

// RouteDeps supplies the Huma API group and runtime accessors needed to mount
// all Tasks HTTP routes from one entry point in internal/httpapi/router.go.
type RouteDeps struct {
	AuthedAPI huma.API
	Service   func() *Service
	Logger    *slog.Logger
	Clock     clock.Clock
}

type taskOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         TaskResource
}

type completeTaskOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         CompleteTaskResource
}

type taskCreateOutput struct {
	Location     string `header:"Location"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         TaskResource
}

type taskPageOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[TaskResource]
}

type columnOutput struct {
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         ColumnResource
}

type columnCreateOutput struct {
	Location     string `header:"Location"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	Body         ColumnResource
}

type columnsListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []ColumnResource `json:"items" doc:"Board Columns in display order."`
	}
}

type createColumnInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
	Body           struct {
		Name     string `json:"name" minLength:"1" maxLength:"120" doc:"Display name of the new Column."`
		BeforeID string `json:"before_id,omitempty" maxLength:"64" doc:"Optional sibling Column ID to place immediately before."`
		AfterID  string `json:"after_id,omitempty" maxLength:"64" doc:"Optional sibling Column ID to place immediately after."`
	}
}

type updateColumnInput struct {
	ID       string `path:"id" doc:"Column identifier (col_...)."`
	Timezone string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	IfMatch  string `header:"If-Match" required:"false" doc:"Required current ETag of the Column."`
	Body     struct {
		Name     *string `json:"name,omitempty" maxLength:"120" doc:"Updated Column name."`
		BeforeID *string `json:"before_id,omitempty" maxLength:"64" doc:"Optional sibling Column ID to place immediately before."`
		AfterID  *string `json:"after_id,omitempty" maxLength:"64" doc:"Optional sibling Column ID to place immediately after."`
	}
}

type deleteColumnInput struct {
	ID                 string `path:"id" doc:"Column identifier (col_...)."`
	TransferToColumnID string `query:"transfer_to_column_id" maxLength:"64" required:"false" doc:"Optional destination Column ID for the deleted Column's cards; defaults to Inbox."`
	IfMatch            string `header:"If-Match" required:"false" doc:"Optional current ETag of the Column."`
}

type countsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         CountsResource
}

type listColumnsInput struct {
	Timezone string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
}

type countsInput struct {
	Timezone string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
}

type listTaskRemindersInput struct {
	From     time.Time `query:"from" required:"true" doc:"Exclusive beginning of the reminder window."`
	Through  time.Time `query:"through" required:"true" doc:"Inclusive end, up to one hour after from."`
	Timezone string    `query:"timezone" maxLength:"128" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	After    string    `query:"after" maxLength:"256" required:"false" doc:"Opaque pagination cursor from the previous page."`
	Limit    int       `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum reminders per page (default 50, max 200)."`
}

type taskRemindersPageOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         pagination.Page[TaskReminderItem]
}

type searchTasksInput struct {
	Query    string   `query:"q" maxLength:"1024" doc:"Search Tasks and Subtasks by T- reference, bare number, title, tags, plain-text description, and Waiting On text. Supports prefixes, quoted phrases, exclusions, #tag/-#tag shorthand, and operators tag:, column:, priority:, due: (today, tomorrow, overdue, week, none, or YYYY-MM-DD), before:, after:, is:open|done|blocked|recurring, in:archive, and in:trash."`
	Tag      []string `query:"tag,explode" maxItems:"20" required:"false" doc:"Repeatable tag filter with OR semantics; matches tasks carrying any specified tag or a nested descendant. Case-insensitive."`
	ColumnID string   `query:"column_id" maxLength:"64" required:"false" doc:"Optional Board Column ID (col_...) scoping search to that Column."`
	Timezone string   `query:"timezone" maxLength:"128" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	Cursor   string   `query:"cursor" maxLength:"512" required:"false" doc:"Opaque cursor from the previous page."`
	Limit    int      `query:"limit" minimum:"1" maximum:"100" default:"25" doc:"Maximum results per page (default 25, max 100)."`
}

type searchTasksOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         TaskSearchResults
}

type listSharedTagsInput struct {
	Prefix string `query:"prefix" maxLength:"256" required:"false" doc:"Optional tag prefix (leading # ignored, case-insensitive). Empty returns most recently used tags."`
	Limit  int    `query:"limit" minimum:"1" maximum:"8" default:"8" doc:"Maximum merged tag suggestions to return (default 8, max 8)."`
}

type sharedTagsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         SharedTagList
}

type taskTagsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         TaskTagList
}

type listTasksInput struct {
	View     string   `query:"view" required:"false" enum:"board,today,upcoming,archive,trash" doc:"Optional view filter (board, today, upcoming, archive, trash)."`
	ColumnID string   `query:"column_id" maxLength:"64" required:"false" doc:"Filter to tasks in a specific Column (col_...)."`
	ParentID string   `query:"parent_id" maxLength:"64" required:"false" doc:"Filter to Subtasks of a parent task (tsk_... or T-...)."`
	Tag      []string `query:"tag,explode" maxItems:"20" required:"false" doc:"Repeatable tag filter with OR semantics; matches tasks carrying any specified tag or a nested child tag."`
	DueFrom  string   `query:"due_from" maxLength:"10" required:"false" doc:"Inclusive start of due_date range filter (YYYY-MM-DD)."`
	DueTo    string   `query:"due_to" maxLength:"10" required:"false" doc:"Inclusive end of due_date range filter (YYYY-MM-DD)."`
	Timezone string   `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	After    string   `query:"after" maxLength:"256" required:"false" doc:"Opaque pagination cursor from the previous page."`
	Limit    int      `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum tasks per page (default 50, max 200)."`
}

type createTaskInput struct {
	Timezone       string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
	Body           struct {
		Title       string               `json:"title" minLength:"1" maxLength:"500" doc:"Plain-text task title."`
		Description string               `json:"description,omitempty" maxLength:"100000" doc:"Markdown task description."`
		ColumnID    string               `json:"column_id,omitempty" maxLength:"64" doc:"Target Column ID (col_...); defaults to Inbox."`
		ParentID    string               `json:"parent_id,omitempty" maxLength:"64" doc:"Optional parent task ID to create a 1-level Subtask."`
		Priority    string               `json:"priority,omitempty" enum:"none,low,medium,high" doc:"Task priority (default none)."`
		DueDate     *string              `json:"due_date,omitempty" maxLength:"10" doc:"Due date (YYYY-MM-DD)."`
		DueTime     *string              `json:"due_time,omitempty" maxLength:"5" doc:"Optional floating local time (HH:MM); requires due_date."`
		StartDate   *string              `json:"start_date,omitempty" maxLength:"10" doc:"Optional 'Show on Board from' date (YYYY-MM-DD)."`
		Recurrence  *TaskRecurrenceInput `json:"recurrence,omitempty" doc:"Optional schedule-based repeat rule; requires due_date."`
		Reminder    *TaskReminderInput   `json:"reminder,omitempty" doc:"Optional explicit reminder configuration; omit to apply Workspace default reminder settings."`
		Follow      *TaskFollowInput     `json:"follow,omitempty" doc:"Optional one-way Calendar event or Contact birthday schedule to follow; mutually exclusive with manual recurrence."`
		Tags        []string             `json:"tags,omitempty" maxItems:"50" doc:"Optional tags to attach to the new Task (case-folded, leading # stripped)."`
		Links       []TaskLinkInput      `json:"links,omitempty" maxItems:"100" doc:"Optional structured cross-Pillar links to attach to the new Task."`
		WaitingOn   []TaskWaitingOnInput `json:"waiting_on,omitempty" maxItems:"50" doc:"Optional Waiting On blockers (task, contact, tag, text, or email) to attach to the new Task."`
		Position    string               `json:"position,omitempty" enum:"top,bottom" doc:"Insert placement in the target Column (default top, or bottom for Subtasks)."`
		BeforeID    string               `json:"before_id,omitempty" maxLength:"64" doc:"Optional sibling task ID to insert immediately before."`
		AfterID     string               `json:"after_id,omitempty" maxLength:"64" doc:"Optional sibling task ID to insert immediately after."`
	}
}

type taskPathInput struct {
	ID       string `path:"id" doc:"Task ID (tsk_...) or T- reference (e.g. T-12, T-012, t-12)."`
	Timezone string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
}

type updateTaskInput struct {
	ID       string `path:"id" doc:"Task ID (tsk_...) or T- reference."`
	Timezone string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	IfMatch  string `header:"If-Match" required:"false" doc:"Required current ETag of the task."`
	Body     struct {
		Title       *string              `json:"title,omitempty" maxLength:"500"`
		Description *string              `json:"description,omitempty" maxLength:"100000"`
		Priority    *string              `json:"priority,omitempty" enum:"none,low,medium,high"`
		ColumnID    *string              `json:"column_id,omitempty" maxLength:"64"`
		DueDate     *string              `json:"due_date,omitempty" maxLength:"10" doc:"YYYY-MM-DD, or empty string to clear."`
		DueTime     *string              `json:"due_time,omitempty" maxLength:"5" doc:"HH:MM, or empty string to clear."`
		StartDate   *string              `json:"start_date,omitempty" maxLength:"10" doc:"YYYY-MM-DD, or empty string to clear."`
		Recurrence  *TaskRecurrenceInput `json:"recurrence,omitempty" doc:"Set or update schedule-based repeat rule, or pass frequency='none' to stop repeating."`
		Reminder    *TaskReminderInput   `json:"reminder,omitempty" doc:"Set or clear (kind='none') this task's reminder."`
		Follow      *TaskFollowInput     `json:"follow,omitempty" doc:"Attach or update one-way event/birthday following, or pass kind='none' to stop following."`
		Tags        []string             `json:"tags,omitempty" maxItems:"50" doc:"Whole-list replacement of task tags; omit to leave unchanged, pass an empty array to clear."`
		Links       []TaskLinkInput      `json:"links,omitempty" maxItems:"100" doc:"Whole-list replacement of structured cross-Pillar links; omit to leave unchanged, pass an empty array to clear."`
		WaitingOn   []TaskWaitingOnInput `json:"waiting_on,omitempty" maxItems:"50" doc:"Whole-list replacement of Waiting On blockers; omit to leave unchanged, pass an empty array to clear."`
	}
}

type listLinkedTasksInput struct {
	Kind     string `query:"kind" enum:"email,event,note,file,contact,task" required:"true" doc:"Target Pillar kind (email, event, note, file, contact, or task)."`
	TargetID string `query:"target_id" minLength:"1" maxLength:"64" required:"true" doc:"Target resource ID in the authenticated Workspace."`
}

type listLinkedTasksOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         LinkedTasksResult
}

type resolveTaskLinkInput struct {
	ID             string `path:"id" doc:"Task ID (tsk_...) or T- reference."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
	Body           struct {
		Kind     string `json:"kind" enum:"email,event,note,file,contact,task" doc:"Target Pillar kind of the link to resolve."`
		TargetID string `json:"target_id" minLength:"1" maxLength:"64" doc:"Stored or currently resolved target ID of the link on this Task."`
	}
}

type resolveTaskLinkOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         ResolveTaskLinkResult
}

type deleteTaskInput struct {
	ID      string `path:"id" doc:"Task ID (tsk_...) or T- reference."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional current ETag of the task."`
}

type taskActionInput struct {
	ID             string `path:"id" doc:"Task ID (tsk_...) or T- reference."`
	Timezone       string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	IfMatch        string `header:"If-Match" required:"false" doc:"Optional current ETag of the task."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
}

type uncompleteTaskInput struct {
	ID             string `path:"id" doc:"Task ID (tsk_...) or T- reference."`
	Timezone       string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	IfMatch        string `header:"If-Match" required:"false" doc:"Optional current ETag of the task."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
	Body           *struct {
		RestoreSubtaskIDs []string `json:"restore_subtask_ids,omitempty" maxItems:"500" doc:"Optional IDs of Subtasks checked off by a parent cascade to reopen on Undo."`
	}
}

type dismissDeletedBlockerInput struct {
	ID             string `path:"id" doc:"Task ID (tsk_...) or T- reference."`
	IfMatch        string `header:"If-Match" required:"false" doc:"Optional current ETag of the task."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
	Body           *struct {
		TargetID string `json:"target_id,omitempty" maxLength:"64" doc:"Optional deleted blocker Task ID (tsk_... or T-...) to dismiss; omit to dismiss all deleted Task blockers on this Task."`
	}
}

type snoozeTaskInput struct {
	ID             string `path:"id" doc:"Task ID (tsk_...) or T- reference."`
	Timezone       string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	IfMatch        string `header:"If-Match" required:"false" doc:"Optional current ETag of the task."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
	Body           struct {
		DueDate string  `json:"due_date" minLength:"10" maxLength:"10" doc:"Target snoozed due date (YYYY-MM-DD)."`
		DueTime *string `json:"due_time,omitempty" maxLength:"5" doc:"Optional floating local clock time (HH:MM), or empty string to clear; omit to preserve existing due_time."`
	}
}

type moveTaskInput struct {
	ID             string `path:"id" doc:"Task ID (tsk_...) or T- reference."`
	Timezone       string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	IfMatch        string `header:"If-Match" required:"false" doc:"Optional current ETag of the task."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
	Body           struct {
		ColumnID *string `json:"column_id,omitempty" maxLength:"64" doc:"Target Column ID (col_...)."`
		BeforeID *string `json:"before_id,omitempty" maxLength:"64" doc:"Sibling task ID to place immediately before."`
		AfterID  *string `json:"after_id,omitempty" maxLength:"64" doc:"Sibling task ID to place immediately after."`
		ParentID *string `json:"parent_id,omitempty" maxLength:"64" doc:"Optional target parent ID (tsk_... or T-...) to nest under, or empty string to promote a Subtask to top-level."`
	}
}

type bulkTasksInput struct {
	Timezone       string `query:"timezone" maxLength:"64" required:"false" doc:"Optional browser IANA timezone fallback when calendar_timezone is unset."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
	Body           struct {
		TaskIDs    []string `json:"task_ids" minItems:"1" maxItems:"100" doc:"Task IDs (tsk_...) or T- references to update (1 to 100)."`
		Action     string   `json:"action" enum:"move,priority,due_date,tag,archive,delete" doc:"Bulk action to apply (move, priority, due_date, tag, archive, delete)."`
		ColumnID   *string  `json:"column_id,omitempty" maxLength:"64" doc:"Target Column ID (col_...) when action is move."`
		Priority   *string  `json:"priority,omitempty" enum:"none,low,medium,high" doc:"Target priority when action is priority."`
		DueDate    *string  `json:"due_date,omitempty" maxLength:"10" doc:"Target due date (YYYY-MM-DD, or empty string to clear) when action is due_date."`
		DueTime    *string  `json:"due_time,omitempty" maxLength:"5" doc:"Optional floating local time (HH:MM, or empty string to clear) when action is due_date."`
		AddTags    []string `json:"add_tags,omitempty" maxItems:"50" doc:"Tags to add to each selected Task when action is tag."`
		RemoveTags []string `json:"remove_tags,omitempty" maxItems:"50" doc:"Tags to remove from each selected Task when action is tag."`
	}
}

type bulkTasksOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         BulkTasksResult
}

type archiveColumnDoneInput struct {
	ID             string `path:"id" doc:"Done Column identifier (col_...)."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
}

type archiveColumnDoneOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         ArchiveDoneResult
}

type emptyTrashInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional UUID retry key retained for 24 hours."`
}

type emptyTrashOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         EmptyTrashResult
}

func tasksOperation(opID, method, path, summary string) huma.Operation {
	op := httpx.AuthenticatedOperation(opID, method, path, summary, "Tasks")
	op.Errors = []int{400, 401, 403, 404, 409, 412, 422, 428, 500, 503}
	return op
}

func transactionalMiddleware(deps RouteDeps) func(huma.Context, func(huma.Context)) {
	return httpx.TransactionalCreation(httpx.TransactionalCreationConfig{
		PreCheck: func(ctx context.Context, _ *authctx.Principal) *httpx.Problem {
			if deps.Service == nil || deps.Service() == nil {
				return httpx.NewProblemWithContext(ctx, http.StatusServiceUnavailable, "service_unavailable", "tasks service unavailable")
			}
			return nil
		},
		Cipher: func() httpx.IdempotencyCipher {
			if deps.Service != nil {
				if svc := deps.Service(); svc != nil {
					return svc.Crypto()
				}
			}
			return nil
		},
		Clock: deps.Clock,
		WriteTx: func(_ string) httpx.WriteTxFunc {
			if deps.Service != nil {
				if svc := deps.Service(); svc != nil && svc.Store() != nil {
					return svc.Store().WriteTx
				}
			}
			return nil
		},
		AuthorizeReplay: func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
			if deps.Service == nil {
				return nil
			}
			if svc := deps.Service(); svc != nil {
				return svc.authorizeMutationTx(ctx, q, p)
			}
			return nil
		},
		AuthorizeMutation: func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
			if deps.Service == nil {
				return nil
			}
			if svc := deps.Service(); svc != nil {
				return svc.authorizeMutationTx(ctx, q, p)
			}
			return nil
		},
		MapError: func(ctx context.Context, err error) *httpx.Problem {
			return mapTasksError(ctx, deps.Logger, err)
		},
	})
}

// RegisterRoutes mounts all Tasks HTTP endpoints once from internal/httpapi/router.go.
func RegisterRoutes(deps RouteDeps) {
	if deps.AuthedAPI == nil {
		return
	}

	txMW := transactionalMiddleware(deps)

	huma.Register(deps.AuthedAPI, tasksOperation(
		"listTaskColumns",
		http.MethodGet,
		tasksBasePath+"/columns",
		"List Board Columns for the authenticated Workspace",
	), func(ctx context.Context, in *listColumnsInput) (*columnsListOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListColumns(ctx, principal.WorkspaceID, in.Timezone)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		out := &columnsListOutput{CacheControl: privateNoStore}
		out.Body.Items = items
		return out, nil
	})

	createColOp := tasksOperation(
		"createTaskColumn",
		http.MethodPost,
		tasksBasePath+"/columns",
		"Create a Board Column for the authenticated Workspace",
	)
	createColOp.DefaultStatus = http.StatusCreated
	createColOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, createColOp, func(ctx context.Context, in *createColumnInput) (*columnCreateOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		col, err := svc.CreateColumnTx(ctx, q, principal.WorkspaceID, CreateColumnParams{
			Name:     in.Body.Name,
			BeforeID: in.Body.BeforeID,
			AfterID:  in.Body.AfterID,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &columnCreateOutput{
			Location:     tasksBasePath + "/columns/" + col.ID,
			ETag:         col.ETag,
			CacheControl: privateNoStore,
			Body:         col,
		}, nil
	})

	huma.Register(deps.AuthedAPI, tasksOperation(
		"updateTaskColumn",
		http.MethodPatch,
		tasksBasePath+"/columns/{id}",
		"Rename or reorder a Board Column (requires If-Match)",
	), func(ctx context.Context, in *updateColumnInput) (*columnOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		col, err := svc.UpdateColumn(ctx, principal, in.ID, UpdateColumnParams{
			Name:     in.Body.Name,
			BeforeID: in.Body.BeforeID,
			AfterID:  in.Body.AfterID,
			Timezone: in.Timezone,
			IfMatch:  in.IfMatch,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &columnOutput{
			ETag:         col.ETag,
			CacheControl: privateNoStore,
			Body:         col,
		}, nil
	})

	deleteColOp := tasksOperation(
		"deleteTaskColumn",
		http.MethodDelete,
		tasksBasePath+"/columns/{id}",
		"Delete a non-protected Board Column and transfer its cards (default Inbox)",
	)
	deleteColOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteColOp, func(ctx context.Context, in *deleteColumnInput) (*struct{}, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteColumn(ctx, principal, in.ID, DeleteColumnParams{
			TransferToColumnID: in.TransferToColumnID,
			IfMatch:            in.IfMatch,
		}); err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	archiveDoneOp := tasksOperation(
		"archiveColumnDone",
		http.MethodPost,
		tasksBasePath+"/columns/{id}/archive-done",
		"Archive all non-recurring completed Tasks in the Done Column",
	)
	archiveDoneOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, archiveDoneOp, func(ctx context.Context, in *archiveColumnDoneInput) (*archiveColumnDoneOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		res, err := svc.ArchiveDoneColumnTx(ctx, q, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &archiveColumnDoneOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	huma.Register(deps.AuthedAPI, tasksOperation(
		"getTaskCounts",
		http.MethodGet,
		tasksBasePath+"/counts",
		"Get Today and Overdue open task counts for the Rail badge",
	), func(ctx context.Context, in *countsInput) (*countsOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		counts, err := svc.GetCounts(ctx, principal.WorkspaceID, in.Timezone)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &countsOutput{
			CacheControl: privateNoStore,
			Body:         counts,
		}, nil
	})

	huma.Register(deps.AuthedAPI, tasksOperation(
		"listTaskReminders",
		http.MethodGet,
		tasksBasePath+"/reminders",
		"List due Task reminders in a rolling window",
	), func(ctx context.Context, in *listTaskRemindersInput) (*taskRemindersPageOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListReminders(ctx, principal.WorkspaceID, in.From, in.Through, in.Timezone, in.After, in.Limit)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskRemindersPageOutput{
			CacheControl: privateNoStore,
			Body:         page,
		}, nil
	})

	searchOp := tasksOperation(
		"searchTasks",
		http.MethodGet,
		tasksBasePath+"/search",
		"Search Tasks and Subtasks in the authenticated Workspace",
	)
	searchOp.Description = "Searches active Tasks and Subtasks (including Upcoming) via tasks_fts, pinning exact T- references and bare task numbers first and ranking remaining hits by field-weighted BM25 (title highest, then tags). Archive and Trash are excluded unless in:archive or in:trash is supplied."
	huma.Register(deps.AuthedAPI, searchOp, func(ctx context.Context, in *searchTasksInput) (*searchTasksOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		results, err := svc.Search(ctx, principal.WorkspaceID, SearchParams{
			Query:         in.Query,
			Tags:          in.Tag,
			ColumnID:      in.ColumnID,
			Timezone:      in.Timezone,
			Cursor:        in.Cursor,
			Limit:         in.Limit,
			ScopedToTasks: true,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &searchTasksOutput{
			CacheControl: privateNoStore,
			Body:         results,
		}, nil
	})

	huma.Register(deps.AuthedAPI, tasksOperation(
		"listLinkedTasks",
		http.MethodGet,
		tasksBasePath+"/linked",
		"List active Tasks linked to an item in the authenticated Workspace",
	), func(ctx context.Context, in *listLinkedTasksInput) (*listLinkedTasksOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListLinkedTasks(ctx, principal.WorkspaceID, in.Kind, in.TargetID)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &listLinkedTasksOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	sharedTagsOp := httpx.AuthenticatedOperation(
		"listSharedTags",
		http.MethodGet,
		"/api/v1/tags",
		"List merged Workspace-wide tags across Notes, Tasks, and Drive",
		"Tags",
	)
	sharedTagsOp.Description = "Case-insensitively merges Notes, Task, and Drive tags for the authenticated Workspace, summing counts and taking newest last_used_at. Empty prefix returns the most recently used tags; non-empty prefix ranks prefix matches then nested-segment prefix matches with ties broken by count, capped at 8 rows."
	sharedTagsOp.Errors = []int{400, 401, 403, 422, 500, 503}
	huma.Register(deps.AuthedAPI, sharedTagsOp, func(ctx context.Context, in *listSharedTagsInput) (*sharedTagsOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListSharedTags(ctx, principal.WorkspaceID, ListSharedTagsParams{
			Prefix: in.Prefix,
			Limit:  in.Limit,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &sharedTagsOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	huma.Register(deps.AuthedAPI, tasksOperation(
		"listTaskTags",
		http.MethodGet,
		tasksBasePath+"/tags",
		"List nested Task tags and active task counts for the authenticated Workspace",
	), func(ctx context.Context, _ *struct{}) (*taskTagsOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListTaskTags(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskTagsOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	huma.Register(deps.AuthedAPI, tasksOperation(
		"listTasks",
		http.MethodGet,
		tasksBasePath,
		"List tasks for the authenticated Workspace",
	), func(ctx context.Context, in *listTasksInput) (*taskPageOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListTasks(ctx, principal.WorkspaceID, ListTasksParams{
			View:     in.View,
			ColumnID: in.ColumnID,
			ParentID: in.ParentID,
			Tags:     in.Tag,
			DueFrom:  in.DueFrom,
			DueTo:    in.DueTo,
			Timezone: in.Timezone,
			After:    in.After,
			Limit:    in.Limit,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskPageOutput{
			CacheControl: privateNoStore,
			Body:         page,
		}, nil
	})

	createOp := tasksOperation(
		"createTask",
		http.MethodPost,
		tasksBasePath,
		"Create a Task or 1-level Subtask",
	)
	createOp.DefaultStatus = http.StatusCreated
	createOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createTaskInput) (*taskCreateOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		task, err := svc.CreateTaskTx(ctx, q, principal.WorkspaceID, CreateTaskParams{
			Title:       in.Body.Title,
			Description: in.Body.Description,
			ColumnID:    in.Body.ColumnID,
			ParentID:    in.Body.ParentID,
			Priority:    in.Body.Priority,
			DueDate:     in.Body.DueDate,
			DueTime:     in.Body.DueTime,
			StartDate:   in.Body.StartDate,
			Recurrence:  in.Body.Recurrence,
			Reminder:    in.Body.Reminder,
			Follow:      in.Body.Follow,
			Tags:        in.Body.Tags,
			Links:       in.Body.Links,
			WaitingOn:   in.Body.WaitingOn,
			Placement:   in.Body.Position,
			BeforeID:    in.Body.BeforeID,
			AfterID:     in.Body.AfterID,
			Timezone:    in.Timezone,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskCreateOutput{
			Location:     tasksBasePath + "/" + task.ID,
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	bulkOp := tasksOperation(
		"bulkTasks",
		http.MethodPost,
		tasksBasePath+"/bulk",
		"Apply a bulk action (move, priority, due_date, tag, archive, delete) to selected Tasks",
	)
	bulkOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, bulkOp, func(ctx context.Context, in *bulkTasksInput) (*bulkTasksOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		res, err := svc.BulkTasksTx(ctx, q, principal.WorkspaceID, BulkTasksParams{
			TaskIDs:    in.Body.TaskIDs,
			Action:     in.Body.Action,
			ColumnID:   in.Body.ColumnID,
			Priority:   in.Body.Priority,
			DueDate:    in.Body.DueDate,
			DueTime:    in.Body.DueTime,
			AddTags:    in.Body.AddTags,
			RemoveTags: in.Body.RemoveTags,
			Timezone:   in.Timezone,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &bulkTasksOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	emptyTrashOp := tasksOperation(
		"emptyTaskTrash",
		http.MethodPost,
		tasksBasePath+"/trash/empty",
		"Permanently delete all trashed Tasks and Subtasks in the authenticated Workspace",
	)
	emptyTrashOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, emptyTrashOp, func(ctx context.Context, in *emptyTrashInput) (*emptyTrashOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		res, err := svc.EmptyTrashTx(ctx, q, principal.WorkspaceID)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &emptyTrashOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	huma.Register(deps.AuthedAPI, tasksOperation(
		"getTask",
		http.MethodGet,
		tasksBasePath+"/{id}",
		"Get a single Task or Subtask by tsk_ ID or T- reference",
	), func(ctx context.Context, in *taskPathInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		task, err := svc.GetTaskInTimezone(ctx, principal.WorkspaceID, in.ID, in.Timezone)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	huma.Register(deps.AuthedAPI, tasksOperation(
		"updateTask",
		http.MethodPatch,
		tasksBasePath+"/{id}",
		"Update a Task or Subtask (requires If-Match)",
	), func(ctx context.Context, in *updateTaskInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		task, err := svc.UpdateTask(ctx, principal, in.ID, UpdateTaskParams{
			Title:       in.Body.Title,
			Description: in.Body.Description,
			Priority:    in.Body.Priority,
			ColumnID:    in.Body.ColumnID,
			DueDate:     in.Body.DueDate,
			DueTime:     in.Body.DueTime,
			StartDate:   in.Body.StartDate,
			Recurrence:  in.Body.Recurrence,
			Reminder:    in.Body.Reminder,
			Follow:      in.Body.Follow,
			Tags:        tagsInputParam(in.Body.Tags),
			Links:       linksInputParam(in.Body.Links),
			WaitingOn:   waitingOnInputParam(in.Body.WaitingOn),
			Timezone:    in.Timezone,
			IfMatch:     in.IfMatch,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	deleteOp := tasksOperation(
		"deleteTask",
		http.MethodDelete,
		tasksBasePath+"/{id}",
		"Move a Task (and its Subtasks) to Trash",
	)
	deleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *deleteTaskInput) (*struct{}, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteTask(ctx, principal, in.ID, in.IfMatch); err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return nil, nil
	})

	completeOp := tasksOperation(
		"completeTask",
		http.MethodPost,
		tasksBasePath+"/{id}/complete",
		"Check off a Task (cascading to open Subtasks) and move it to Done",
	)
	completeOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, completeOp, func(ctx context.Context, in *taskActionInput) (*completeTaskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		res, err := svc.CompleteTaskTx(ctx, q, principal.WorkspaceID, in.ID, in.IfMatch, in.Timezone)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &completeTaskOutput{
			ETag:         res.ETag,
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	uncompleteOp := tasksOperation(
		"uncompleteTask",
		http.MethodPost,
		tasksBasePath+"/{id}/uncomplete",
		"Uncheck a Task and restore it to its previous Column (or Inbox)",
	)
	uncompleteOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, uncompleteOp, func(ctx context.Context, in *uncompleteTaskInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		var restoreIDs []string
		if in.Body != nil {
			restoreIDs = in.Body.RestoreSubtaskIDs
		}
		task, err := svc.UncompleteTaskTx(ctx, q, principal.WorkspaceID, in.ID, UncompleteTaskParams{
			RestoreSubtaskIDs: restoreIDs,
			Timezone:          in.Timezone,
			IfMatch:           in.IfMatch,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	moveOp := tasksOperation(
		"moveTask",
		http.MethodPost,
		tasksBasePath+"/{id}/move",
		"Move a Task to another Column, reorder it, or change its Subtask parent",
	)
	moveOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, moveOp, func(ctx context.Context, in *moveTaskInput) (*completeTaskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		res, err := svc.MoveTaskTx(ctx, q, principal.WorkspaceID, in.ID, MoveTaskParams{
			ColumnID: in.Body.ColumnID,
			BeforeID: in.Body.BeforeID,
			AfterID:  in.Body.AfterID,
			ParentID: in.Body.ParentID,
			Timezone: in.Timezone,
			IfMatch:  in.IfMatch,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &completeTaskOutput{
			ETag:         res.ETag,
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	snoozeOp := tasksOperation(
		"snoozeTask",
		http.MethodPost,
		tasksBasePath+"/{id}/snooze",
		"Snooze a Task to a new due date while preserving its Column, Start date, and scheduled due date",
	)
	snoozeOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, snoozeOp, func(ctx context.Context, in *snoozeTaskInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		task, err := svc.SnoozeTaskTx(ctx, q, principal.WorkspaceID, in.ID, SnoozeTaskParams{
			DueDate:  in.Body.DueDate,
			DueTime:  in.Body.DueTime,
			Timezone: in.Timezone,
			IfMatch:  in.IfMatch,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	stopRepeatingOp := tasksOperation(
		"stopTaskRepeating",
		http.MethodPost,
		tasksBasePath+"/{id}/stop-repeating",
		"Stop repeating a recurring Task and leave an ordinary Task",
	)
	stopRepeatingOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, stopRepeatingOp, func(ctx context.Context, in *taskActionInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		task, err := svc.StopRepeatingTaskTx(ctx, q, principal.WorkspaceID, in.ID, in.IfMatch, in.Timezone)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	showNowOp := tasksOperation(
		"showTaskNow",
		http.MethodPost,
		tasksBasePath+"/{id}/show-now",
		"Bring an Upcoming Task onto the Board immediately by clearing its Start or return date",
	)
	showNowOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, showNowOp, func(ctx context.Context, in *taskActionInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		task, err := svc.ShowNowTaskTx(ctx, q, principal.WorkspaceID, in.ID, in.IfMatch)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	keepAfterDeletedOp := tasksOperation(
		"keepTaskAfterEventDeleted",
		http.MethodPost,
		tasksBasePath+"/{id}/keep-after-event-deleted",
		"Dismiss the external event-deleted notice and keep the detached Task with its last due date",
	)
	keepAfterDeletedOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, keepAfterDeletedOp, func(ctx context.Context, in *taskActionInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		task, err := svc.KeepTaskAfterEventDeletedTx(ctx, q, principal.WorkspaceID, in.ID, in.IfMatch)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	dismissBlockerOp := tasksOperation(
		"dismissDeletedBlocker",
		http.MethodPost,
		tasksBasePath+"/{id}/dismiss-deleted-blocker",
		"Dismiss a deleted or trashed Task blocker chip from a waiting Task",
	)
	dismissBlockerOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, dismissBlockerOp, func(ctx context.Context, in *dismissDeletedBlockerInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		var targetID string
		if in.Body != nil {
			targetID = in.Body.TargetID
		}
		task, err := svc.DismissDeletedBlockerTx(ctx, q, principal.WorkspaceID, in.ID, DismissDeletedBlockerParams{
			TargetID: targetID,
			IfMatch:  in.IfMatch,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	archiveOp := tasksOperation(
		"archiveTask",
		http.MethodPost,
		tasksBasePath+"/{id}/archive",
		"Permanently archive a Task (and its active Subtasks)",
	)
	archiveOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, archiveOp, func(ctx context.Context, in *taskActionInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		task, err := svc.ArchiveTaskTx(ctx, q, principal.WorkspaceID, in.ID, in.IfMatch)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	unarchiveOp := tasksOperation(
		"unarchiveTask",
		http.MethodPost,
		tasksBasePath+"/{id}/unarchive",
		"Return an archived Task (and Subtasks archived with it) to the Board",
	)
	unarchiveOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, unarchiveOp, func(ctx context.Context, in *taskActionInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		task, err := svc.UnarchiveTaskTx(ctx, q, principal.WorkspaceID, in.ID, in.IfMatch)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	restoreOp := tasksOperation(
		"restoreTask",
		http.MethodPost,
		tasksBasePath+"/{id}/restore",
		"Restore a trashed Task (or orphaned Subtask to Inbox)",
	)
	restoreOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, restoreOp, func(ctx context.Context, in *taskActionInput) (*taskOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		task, err := svc.RestoreTaskTx(ctx, q, principal.WorkspaceID, in.ID, in.IfMatch)
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &taskOutput{
			ETag:         task.ETag,
			CacheControl: privateNoStore,
			Body:         task,
		}, nil
	})

	resolveLinkOp := tasksOperation(
		"resolveTaskLink",
		http.MethodPost,
		tasksBasePath+"/{id}/resolve-link",
		"Re-resolve a Task link against live Pillar targets and heal stored target_id when moved",
	)
	resolveLinkOp.Middlewares = huma.Middlewares{txMW}
	huma.Register(deps.AuthedAPI, resolveLinkOp, func(ctx context.Context, in *resolveTaskLinkInput) (*resolveTaskLinkOutput, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}
		res, err := svc.ResolveTaskLinkTx(ctx, q, principal.WorkspaceID, in.ID, ResolveTaskLinkParams{
			Kind:     in.Body.Kind,
			TargetID: in.Body.TargetID,
		})
		if err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return &resolveTaskLinkOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	permDeleteOp := tasksOperation(
		"permanentDeleteTask",
		http.MethodDelete,
		tasksBasePath+"/{id}/permanent",
		"Permanently delete a trashed Task (and Subtasks trashed with it)",
	)
	permDeleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, permDeleteOp, func(ctx context.Context, in *deleteTaskInput) (*struct{}, error) {
		svc, principal, err := requireTasksService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.PermanentDeleteTask(ctx, principal, in.ID, in.IfMatch); err != nil {
			return nil, mapTasksError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}

func requireTasksService(ctx context.Context, deps RouteDeps) (*Service, *authctx.Principal, error) {
	principal, err := httpx.RequirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	var svc *Service
	if deps.Service != nil {
		svc = deps.Service()
	}
	if svc == nil || svc.store == nil {
		return nil, nil, httpx.NewProblemWithContext(ctx, http.StatusServiceUnavailable, "service_unavailable", "tasks service unavailable")
	}
	return svc, principal, nil
}

func mapTasksError(ctx context.Context, logger *slog.Logger, err error) *httpx.Problem {
	var prob *httpx.Problem
	if errors.As(err, &prob) {
		return prob
	}
	var conflict *VersionConflictError
	switch {
	case errors.As(err, &conflict):
		return httpx.NewProblemWithContext(ctx, http.StatusPreconditionFailed, "version_conflict", conflict.Error()).
			WithExtension("current_etag", conflict.CurrentETag)
	case errors.Is(err, authctx.ErrUnauthenticated):
		return httpx.NewProblemWithContext(ctx, http.StatusUnauthorized, "unauthenticated", "authentication required")
	case errors.Is(err, ErrNotFound):
		return httpx.NewProblemWithContext(ctx, http.StatusNotFound, "not_found", "task or column not found")
	case errors.Is(err, ErrNestingTooDeep):
		return httpx.NewProblemWithContext(ctx, http.StatusUnprocessableEntity, "task_nesting_too_deep", err.Error())
	case errors.Is(err, ErrDependencyCycle):
		return httpx.NewProblemWithContext(ctx, http.StatusConflict, "task_dependency_cycle", err.Error())
	case errors.Is(err, ErrColumnProtected):
		return httpx.NewProblemWithContext(ctx, http.StatusConflict, "column_protected", err.Error())
	case errors.Is(err, ErrPreconditionRequired):
		return httpx.NewProblemWithContext(ctx, http.StatusPreconditionRequired, "precondition_required", err.Error())
	case errors.Is(err, ErrInvalidCursor):
		return httpx.NewProblemWithContext(ctx, http.StatusUnprocessableEntity, "invalid_cursor", err.Error())
	case errors.Is(err, ErrValidation):
		return httpx.NewProblemWithContext(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	default:
		if logger != nil {
			logging.FromContext(ctx, logger).ErrorContext(ctx, "tasks request failed", "error", err.Error())
		}
		return httpx.NewProblemWithContext(ctx, http.StatusInternalServerError, "internal_error", "an internal error occurred")
	}
}
