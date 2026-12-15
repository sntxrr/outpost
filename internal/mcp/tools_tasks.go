package mcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

func init() {
	registerToolSet(registerTasksTools)
}

func registerTasksTools(r *ToolRegistrar) {
	deps := r.Deps()

	AddTool(r, ToolSpec{
		Name: "list_task_columns",
		App:  "tasks",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_task_columns",
		Title:       "List Task Columns",
		Description: "List all Board Columns in display order, including protected Inbox and Done Columns and active Board task counts.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Task Columns",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListTaskColumnsInput) (*sdkmcp.CallToolResult, ListTaskColumnsOutput, error) {
		return handleListTaskColumns(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "list_tasks",
		App:  "tasks",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_tasks",
		Title:       "List Tasks",
		Description: "List Tasks or Subtasks filtered by view (board, today, upcoming, archive, trash), column_id, parent_id (tsk_... or T-12), tags, due date range, or open_only. Strips Waiting On blockers, Follow metadata, and cross-App links for Apps this connection cannot read.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Tasks",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListTasksInput) (*sdkmcp.CallToolResult, ListTasksOutput, error) {
		return handleListTasks(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "get_task",
		App:  "tasks",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "get_task",
		Title:       "Get Task",
		Description: "Read full details of a Task or Subtask by tsk_... ID or T-12 reference, including Subtasks, tags, recurrence, and permitted Waiting On / cross-App links (stripping Waiting On blockers, Follow metadata, and links for unreadable Apps).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Get Task",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in GetTaskInput) (*sdkmcp.CallToolResult, GetTaskOutput, error) {
		return handleGetTask(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "create_task",
		App:  "tasks",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "create_task",
		Title:       "Create Task",
		Description: "Create a new top-level Task on the Board or a 1-level Subtask under parent_id (tsk_... or T-12). Supports priority, due/start dates, recurrence, tags, positioning, and cross-App links/Waiting On for readable Apps.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Create Task",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in CreateTaskInput) (*sdkmcp.CallToolResult, TaskMutationOutput, error) {
		return handleCreateTask(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "update_task",
		App:  "tasks",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "update_task",
		Title:       "Update Task",
		Description: "Atomically update Task fields, move to another Column or position, and/or snooze/unsnooze inside a single write transaction under one required etag. Accepts tsk_... ID or T-12 reference.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Update Task",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in UpdateTaskInput) (*sdkmcp.CallToolResult, TaskMutationOutput, error) {
		return handleUpdateTask(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "complete_task",
		App:  "tasks",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "complete_task",
		Title:       "Complete or Archive Task",
		Description: "Run a Task completion or archive lifecycle transition (complete, uncomplete, archive, or unarchive) by tsk_... ID or T-12 reference.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Complete or Archive Task",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in CompleteTaskInput) (*sdkmcp.CallToolResult, CompleteTaskOutput, error) {
		return handleCompleteTask(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "trash_task",
		App:  "tasks",
		Tier: "delete",
	}, &sdkmcp.Tool{
		Name:        "trash_task",
		Title:       "Trash Task",
		Description: "Soft-delete a Task (and its Subtasks) to restorable Tasks Trash by tsk_... ID or T-12 reference. Never permanently purges.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Trash Task",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in TrashTaskInput) (*sdkmcp.CallToolResult, TrashTaskOutput, error) {
		return handleTrashTask(ctx, deps, in)
	})
}

// ListTaskColumnsInput defines arguments for list_task_columns.
type ListTaskColumnsInput struct {
	Timezone string `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override for active Board task counts."`
}

// TaskColumnItem is the structured MCP representation of a Board Column.
type TaskColumnItem struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Role      string    `json:"role,omitempty"`
	Position  string    `json:"position"`
	TaskCount int64     `json:"task_count"`
	ETag      string    `json:"etag"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// ListTaskColumnsOutput is the structured response for list_task_columns.
type ListTaskColumnsOutput struct {
	Columns []TaskColumnItem `json:"columns"`
}

// ListTasksInput defines arguments for list_tasks.
type ListTasksInput struct {
	View     string   `json:"view,omitempty" jsonschema:"Optional Task view filter: board, today, upcoming, archive, or trash."`
	ColumnID string   `json:"column_id,omitempty" jsonschema:"Optional Board Column ID (col_...) filter."`
	ParentID string   `json:"parent_id,omitempty" jsonschema:"Optional parent Task ID (tsk_...) or T-12 reference to list its Subtasks."`
	Tags     []string `json:"tags,omitempty" jsonschema:"Optional list of tag paths to filter by (all must match)."`
	DueFrom  string   `json:"due_from,omitempty" jsonschema:"Optional inclusive start due date (YYYY-MM-DD)."`
	DueTo    string   `json:"due_to,omitempty" jsonschema:"Optional inclusive end due date (YYYY-MM-DD)."`
	OpenOnly bool     `json:"open_only,omitempty" jsonschema:"When true, return only incomplete Tasks."`
	Timezone string   `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override for date-sensitive views."`
	Cursor   string   `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor from a previous list_tasks call."`
	Limit    int      `json:"limit,omitempty" jsonschema:"Maximum Tasks to return (default 25, max 50)."`
}

// TaskRecurrenceItem mirrors a Task's repeat schedule for MCP responses.
type TaskRecurrenceItem struct {
	Frequency         string   `json:"frequency"`
	Interval          int      `json:"interval"`
	Weekdays          []string `json:"weekdays,omitempty"`
	ShowDaysBeforeDue *int     `json:"show_days_before_due,omitempty"`
}

// TaskFollowItem mirrors a permitted one-way Calendar event or Contact birthday follow.
type TaskFollowItem struct {
	Kind           string  `json:"kind"`
	EventID        *string `json:"event_id,omitempty"`
	EventUID       *string `json:"event_uid,omitempty"`
	ContactID      *string `json:"contact_id,omitempty"`
	TargetTitle    *string `json:"target_title,omitempty"`
	ShowDaysBefore *int    `json:"show_days_before,omitempty"`
	Repeating      bool    `json:"repeating,omitempty"`
}

// TaskLinkItem is a resolved cross-App link filtered to readable Apps.
// Links to external-content Apps (email, event) carry untrusted_content=true
// and warning so clients treat their Title and Sender as untrusted data.
type TaskLinkItem struct {
	Kind             string  `json:"kind"`
	TargetID         string  `json:"target_id"`
	Status           string  `json:"status"`
	Title            string  `json:"title"`
	UntrustedContent bool    `json:"untrusted_content,omitempty"`
	Warning          string  `json:"warning,omitempty"`
	Sender           *string `json:"sender,omitempty"`
	Date             *string `json:"date,omitempty"`
	MessageID        *string `json:"message_id,omitempty"`
	ThreadID         *string `json:"thread_id,omitempty"`
	AccountID        *string `json:"account_id,omitempty"`
	FolderID         *string `json:"folder_id,omitempty"`
	CalendarID       *string `json:"calendar_id,omitempty"`
	EventUID         *string `json:"event_uid,omitempty"`
	TaskRef          *string `json:"task_ref,omitempty"`
	RelPath          *string `json:"rel_path,omitempty"`
}

// TaskWaitingOnItem is a resolved Waiting On blocker filtered to readable Apps.
type TaskWaitingOnItem struct {
	Kind     string  `json:"kind"`
	TargetID string  `json:"target_id"`
	Status   string  `json:"status"`
	Label    string  `json:"label"`
	TaskRef  *string `json:"task_ref,omitempty"`
}

// SubtaskItem is the structured MCP representation of a 1-level Subtask nested
// beneath a parent Task (strictly non-recursive to match Outpost's 1-level limit
// and JSON Schema generation).
type SubtaskItem struct {
	ID                 string              `json:"id"`
	TaskNumber         int64               `json:"task_number"`
	Ref                string              `json:"ref"`
	ParentID           *string             `json:"parent_id,omitempty"`
	ParentTitle        *string             `json:"parent_title,omitempty"`
	ColumnID           string              `json:"column_id"`
	PreviousColumnID   *string             `json:"previous_column_id,omitempty"`
	Position           string              `json:"position"`
	Title                string              `json:"title"`
	Description          string              `json:"description,omitempty"`
	DescriptionTruncated bool                `json:"description_truncated,omitempty"`
	Priority             string              `json:"priority"`
	DueDate            *string             `json:"due_date,omitempty"`
	DueTime            *string             `json:"due_time,omitempty"`
	ScheduledDueDate   *string             `json:"scheduled_due_date,omitempty"`
	ScheduledDueTime   *string             `json:"scheduled_due_time,omitempty"`
	StartDate          *string             `json:"start_date,omitempty"`
	Follow             *TaskFollowItem     `json:"follow,omitempty"`
	FollowEventDeleted bool                `json:"follow_event_deleted,omitempty"`
	CompletedAt        *time.Time          `json:"completed_at,omitempty"`
	ArchivedAt         *time.Time          `json:"archived_at,omitempty"`
	DeletedAt          *time.Time          `json:"deleted_at,omitempty"`
	Tags               []string            `json:"tags"`
	Links              []TaskLinkItem      `json:"links"`
	WaitingOn          []TaskWaitingOnItem `json:"waiting_on"`
	IsBlocked          bool                `json:"is_blocked"`
	Version            int64               `json:"version"`
	ETag               string              `json:"etag"`
	CreatedAt          time.Time           `json:"created_at"`
	UpdatedAt          time.Time           `json:"updated_at"`
}

// TaskItem is the structured MCP representation of a Task or Subtask.
type TaskItem struct {
	ID                 string              `json:"id"`
	TaskNumber         int64               `json:"task_number"`
	Ref                string              `json:"ref"`
	ParentID           *string             `json:"parent_id,omitempty"`
	ParentTitle        *string             `json:"parent_title,omitempty"`
	ColumnID           string              `json:"column_id"`
	PreviousColumnID   *string             `json:"previous_column_id,omitempty"`
	Position           string              `json:"position"`
	Title                string              `json:"title"`
	Description          string              `json:"description,omitempty"`
	DescriptionTruncated bool                `json:"description_truncated,omitempty"`
	Priority             string              `json:"priority"`
	DueDate            *string             `json:"due_date,omitempty"`
	DueTime            *string             `json:"due_time,omitempty"`
	ScheduledDueDate   *string             `json:"scheduled_due_date,omitempty"`
	ScheduledDueTime   *string             `json:"scheduled_due_time,omitempty"`
	StartDate          *string             `json:"start_date,omitempty"`
	ReturnDate         *string             `json:"return_date,omitempty"`
	HasRecurrence      bool                `json:"has_recurrence"`
	Recurrence         *TaskRecurrenceItem `json:"recurrence,omitempty"`
	Follow             *TaskFollowItem     `json:"follow,omitempty"`
	FollowEventDeleted bool                `json:"follow_event_deleted,omitempty"`
	CompletionCount    int64               `json:"completion_count,omitempty"`
	LastCompletedAt    *time.Time          `json:"last_completed_at,omitempty"`
	CompletedAt        *time.Time          `json:"completed_at,omitempty"`
	ArchivedAt         *time.Time          `json:"archived_at,omitempty"`
	DeletedAt          *time.Time          `json:"deleted_at,omitempty"`
	Tags               []string            `json:"tags"`
	Links              []TaskLinkItem      `json:"links"`
	WaitingOn          []TaskWaitingOnItem `json:"waiting_on"`
	IsBlocked          bool                `json:"is_blocked"`
	Subtasks           []SubtaskItem       `json:"subtasks"`
	Version            int64               `json:"version"`
	ETag               string              `json:"etag"`
	CreatedAt          time.Time           `json:"created_at"`
	UpdatedAt          time.Time           `json:"updated_at"`
}

// ListTasksOutput is the structured response for list_tasks.
type ListTasksOutput struct {
	Tasks         []TaskItem `json:"tasks"`
	NextCursor    string     `json:"next_cursor,omitempty"`
	HasMore       bool       `json:"has_more"`
	Truncated     bool       `json:"truncated"`
	TotalBytes    int        `json:"total_bytes"`
	ReturnedBytes int        `json:"returned_bytes"`
}

// TrimToBudget sheds trailing tasks until ListTasksOutput fits within budget.
func (o *ListTasksOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 {
		return false
	}
	origRaw, err := json.Marshal(o)
	if err != nil {
		return false
	}
	origBytes := len(origRaw)
	if origBytes <= budget {
		o.TotalBytes = origBytes
		o.ReturnedBytes = origBytes
		return true
	}
	o.Truncated = true
	o.HasMore = true
	o.NextCursor = ""
	o.TotalBytes = origBytes
	for len(o.Tasks) > 0 {
		o.Tasks = o.Tasks[:len(o.Tasks)-1]
		raw, err := json.Marshal(o)
		if err != nil {
			return false
		}
		o.ReturnedBytes = len(raw)
		if len(raw) <= budget {
			if finalRaw, ferr := json.Marshal(o); ferr == nil {
				o.ReturnedBytes = len(finalRaw)
				if len(finalRaw) <= budget {
					return true
				}
			}
		}
	}
	return false
}

// GetTaskInput defines arguments for get_task.
type GetTaskInput struct {
	ID       string `json:"id" jsonschema:"Task identifier (tsk_...) or human-readable T- reference (e.g. T-12)."`
	Timezone string `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override for recurring return projection."`
}

// GetTaskOutput is the structured response for get_task.
type GetTaskOutput struct {
	Task          TaskItem `json:"task"`
	Truncated     bool     `json:"truncated"`
	TotalBytes    int      `json:"total_bytes"`
	ReturnedBytes int      `json:"returned_bytes"`
}

// TaskRecurrenceInputArg configures or clears a Task repeat schedule.
type TaskRecurrenceInputArg struct {
	Frequency         string   `json:"frequency" jsonschema:"Repeat frequency: daily, weekly, monthly, yearly, or none to clear."`
	Interval          int      `json:"interval,omitempty" jsonschema:"Repeat every N units (default 1, max 999)."`
	Weekdays          []string `json:"weekdays,omitempty" jsonschema:"Optional weekly weekdays: MO, TU, WE, TH, FR, SA, SU."`
	ShowDaysBeforeDue *int     `json:"show_days_before_due,omitempty" jsonschema:"For monthly or yearly repeats, return this many days before the next due date (0-365)."`
}

// TaskLinkInputArg specifies one cross-App link attached to a Task.
type TaskLinkInputArg struct {
	Kind     string `json:"kind" jsonschema:"Target App kind: email, event, note, file, contact, or task. Target App must be readable by this connection."`
	TargetID string `json:"target_id" jsonschema:"Target resource ID (msg_..., evt_..., itm_..., cnt_..., tsk_..., or T-12)."`
}

// TaskWaitingOnInputArg specifies one Waiting On blocker attached to a Task.
type TaskWaitingOnInputArg struct {
	Kind     string `json:"kind" jsonschema:"Blocker kind: task, contact, tag, or text. Kind contact requires Contacts: Read."`
	TargetID string `json:"target_id,omitempty" jsonschema:"Target identifier: tsk_.../T-12 (task), cnt_... (contact), tag path (tag), or plain text (text)."`
	Label    string `json:"label,omitempty" jsonschema:"Optional plain-text label when kind is text (or tag path when target_id is omitted)."`
}

// CreateTaskInput defines arguments for create_task.
type CreateTaskInput struct {
	Title       string                  `json:"title" jsonschema:"Plain-text Task title (1-500 chars)."`
	Description string                  `json:"description,omitempty" jsonschema:"Optional Markdown Task description."`
	ColumnID    string                  `json:"column_id,omitempty" jsonschema:"Optional Board Column ID (col_...) for top-level Tasks; defaults to Inbox."`
	ParentID    string                  `json:"parent_id,omitempty" jsonschema:"Optional parent Task ID (tsk_...) or T-12 reference to create a 1-level Subtask."`
	Priority    string                  `json:"priority,omitempty" jsonschema:"Priority: none (default), low, medium, or high."`
	DueDate     *string                 `json:"due_date,omitempty" jsonschema:"Optional due date (YYYY-MM-DD)."`
	DueTime     *string                 `json:"due_time,omitempty" jsonschema:"Optional floating local due time (HH:MM); requires due_date."`
	StartDate   *string                 `json:"start_date,omitempty" jsonschema:"Optional Show on Board from date (YYYY-MM-DD)."`
	Recurrence  *TaskRecurrenceInputArg `json:"recurrence,omitempty" jsonschema:"Optional schedule-based repeat rule (top-level Tasks only)."`
	Tags        []string                `json:"tags,omitempty" jsonschema:"Optional explicit tag paths (with or without leading #)."`
	Links       []TaskLinkInputArg      `json:"links,omitempty" jsonschema:"Optional cross-App links (target Apps must be readable)."`
	WaitingOn   []TaskWaitingOnInputArg `json:"waiting_on,omitempty" jsonschema:"Optional Waiting On blockers (contact blockers require Contacts: Read)."`
	Placement   string                  `json:"placement,omitempty" jsonschema:"Optional placement in Column or parent: top (default for top-level) or bottom (default for Subtasks)."`
	BeforeID    string                  `json:"before_id,omitempty" jsonschema:"Optional sibling Task ID to place immediately before."`
	AfterID     string                  `json:"after_id,omitempty" jsonschema:"Optional sibling Task ID to place immediately after."`
	Timezone    string                  `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override."`
}

// TaskSnoozeInput configures an atomic Snooze inside update_task.
type TaskSnoozeInput struct {
	DueDate string  `json:"due_date" jsonschema:"New snoozed due date (YYYY-MM-DD)."`
	DueTime *string `json:"due_time,omitempty" jsonschema:"Optional snoozed due time (HH:MM); omit to keep existing due_time, pass empty string to clear."`
}

// UpdateTaskInput defines arguments for update_task.
type UpdateTaskInput struct {
	ID          string                   `json:"id" jsonschema:"Task identifier (tsk_...) or T-12 reference."`
	ETag        string                   `json:"etag" jsonschema:"Required current ETag of the Task for optimistic concurrency."`
	Title       *string                  `json:"title,omitempty" jsonschema:"Updated plain-text Task title."`
	Description *string                  `json:"description,omitempty" jsonschema:"Updated Markdown description."`
	Priority    *string                  `json:"priority,omitempty" jsonschema:"Updated priority: none, low, medium, or high."`
	ColumnID    *string                  `json:"column_id,omitempty" jsonschema:"Optional destination Board Column ID (col_...) to move the Task atomically."`
	BeforeID    *string                  `json:"before_id,omitempty" jsonschema:"Optional sibling Task ID to place immediately before."`
	AfterID     *string                  `json:"after_id,omitempty" jsonschema:"Optional sibling Task ID to place immediately after."`
	Placement   string                   `json:"placement,omitempty" jsonschema:"Optional placement (top or bottom) when moving without before_id/after_id."`
	DueDate     *string                  `json:"due_date,omitempty" jsonschema:"Updated due date (YYYY-MM-DD), or empty string to clear."`
	DueTime     *string                  `json:"due_time,omitempty" jsonschema:"Updated due time (HH:MM), or empty string to clear."`
	Snooze      *TaskSnoozeInput         `json:"snooze,omitempty" jsonschema:"Atomically snooze the Task to a new due_date (preserving scheduled_due_date). Mutually exclusive with unsnooze."`
	Unsnooze    bool                     `json:"unsnooze,omitempty" jsonschema:"When true, restore the Task's original scheduled due date/time. Mutually exclusive with snooze."`
	StartDate   *string                  `json:"start_date,omitempty" jsonschema:"Updated start date (YYYY-MM-DD), or empty string to clear."`
	Recurrence  *TaskRecurrenceInputArg  `json:"recurrence,omitempty" jsonschema:"Updated repeat rule, or frequency='none' to stop repeating."`
	Tags        *[]string                `json:"tags,omitempty" jsonschema:"Replace explicit tags when provided (empty array clears all tags)."`
	Links       *[]TaskLinkInputArg      `json:"links,omitempty" jsonschema:"Replace cross-App links when provided (target Apps must be readable)."`
	WaitingOn   *[]TaskWaitingOnInputArg `json:"waiting_on,omitempty" jsonschema:"Replace Waiting On blockers when provided (contact blockers require Contacts: Read)."`
	Timezone    string                   `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override."`
}

// TaskMutationOutput is the structured response for create_task and update_task.
type TaskMutationOutput struct {
	Task TaskItem `json:"task"`
}

// CompleteTaskInput defines arguments for complete_task.
type CompleteTaskInput struct {
	ID                string   `json:"id" jsonschema:"Task identifier (tsk_...) or T-12 reference."`
	Action            string   `json:"action" jsonschema:"Lifecycle transition: complete, uncomplete, archive, or unarchive."`
	ETag              string   `json:"etag,omitempty" jsonschema:"Optional current ETag of the Task for optimistic concurrency."`
	RestoreSubtaskIDs []string `json:"restore_subtask_ids,omitempty" jsonschema:"Optional Subtask IDs to reopen alongside an uncomplete action."`
	Timezone          string   `json:"timezone,omitempty" jsonschema:"Optional IANA timezone override."`
}

// CompleteTaskOutput is the structured response for complete_task.
type CompleteTaskOutput struct {
	Action             string   `json:"action"`
	Task               TaskItem `json:"task"`
	CascadedSubtaskIDs []string `json:"cascaded_subtask_ids"`
}

// TrashTaskInput defines arguments for trash_task.
type TrashTaskInput struct {
	ID   string `json:"id" jsonschema:"Task identifier (tsk_...) or T-12 reference."`
	ETag string `json:"etag,omitempty" jsonschema:"Optional current ETag of the Task for optimistic concurrency."`
}

// TrashTaskOutput is the structured response for trash_task.
type TrashTaskOutput struct {
	ID     string `json:"id"`
	Ref    string `json:"ref,omitempty"`
	Status string `json:"status"`
}

func handleListTaskColumns(ctx context.Context, deps Dependencies, in ListTaskColumnsInput) (*sdkmcp.CallToolResult, ListTaskColumnsOutput, error) {
	principal, _, tasksSvc, err := requireTasksContext(ctx, deps)
	if err != nil {
		return nil, ListTaskColumnsOutput{}, err
	}
	tz, _, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, ListTaskColumnsOutput{}, err
	}
	cols, err := tasksSvc.ListColumns(ctx, principal.WorkspaceID, tz)
	if err != nil {
		return nil, ListTaskColumnsOutput{}, mapTasksToolError(err)
	}
	items := make([]TaskColumnItem, 0, len(cols))
	for _, c := range cols {
		items = append(items, TaskColumnItem{
			ID:        c.ID,
			Name:      c.Name,
			Role:      c.Role,
			Position:  c.Position,
			TaskCount: c.TaskCount,
			ETag:      c.ETag,
			CreatedAt: c.CreatedAt,
			UpdatedAt: c.UpdatedAt,
		})
	}
	return nil, ListTaskColumnsOutput{Columns: items}, nil
}

func handleListTasks(ctx context.Context, deps Dependencies, in ListTasksInput) (*sdkmcp.CallToolResult, ListTasksOutput, error) {
	principal, grant, tasksSvc, err := requireTasksContext(ctx, deps)
	if err != nil {
		return nil, ListTasksOutput{}, err
	}
	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListTasksOutput{}, err
	}
	tz, _, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, ListTasksOutput{}, err
	}
	page, err := tasksSvc.ListTasks(ctx, principal.WorkspaceID, tasks.ListTasksParams{
		View:     strings.TrimSpace(in.View),
		ColumnID: strings.TrimSpace(in.ColumnID),
		ParentID: strings.TrimSpace(in.ParentID),
		Tags:     in.Tags,
		DueFrom:  strings.TrimSpace(in.DueFrom),
		DueTo:    strings.TrimSpace(in.DueTo),
		OpenOnly: in.OpenOnly,
		Timezone: tz,
		After:    strings.TrimSpace(in.Cursor),
		Limit:    limit,
	})
	if err != nil {
		return nil, ListTasksOutput{}, mapTasksToolError(err)
	}
	items := make([]TaskItem, 0, len(page.Items))
	for _, item := range page.Items {
		shaped, _ := shapeTaskItem(item, grant.Effective, maxSearchExcerptBytes)
		items = append(items, shaped)
	}
	out := ListTasksOutput{
		Tasks:   items,
		HasMore: page.HasMore,
	}
	if page.NextCursor != nil {
		out.NextCursor = *page.NextCursor
	}
	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleGetTask(ctx context.Context, deps Dependencies, in GetTaskInput) (*sdkmcp.CallToolResult, GetTaskOutput, error) {
	principal, grant, tasksSvc, err := requireTasksContext(ctx, deps)
	if err != nil {
		return nil, GetTaskOutput{}, err
	}
	idOrRef := strings.TrimSpace(in.ID)
	if idOrRef == "" {
		return nil, GetTaskOutput{}, NewToolInputError("id is required (tsk_... or T-12)")
	}
	tz, _, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, GetTaskOutput{}, err
	}
	res, err := tasksSvc.GetTaskInTimezone(ctx, principal.WorkspaceID, idOrRef, tz)
	if err != nil {
		return nil, GetTaskOutput{}, mapTasksToolError(err)
	}
	shaped, meta := shapeTaskItem(res, grant.Effective, DefaultTextCapBytes)
	return nil, GetTaskOutput{
		Task:          shaped,
		Truncated:     meta.Truncated,
		TotalBytes:    meta.TotalBytes,
		ReturnedBytes: meta.ReturnedBytes,
	}, nil
}

func handleCreateTask(ctx context.Context, deps Dependencies, in CreateTaskInput) (*sdkmcp.CallToolResult, TaskMutationOutput, error) {
	principal, grant, tasksSvc, err := requireTasksContext(ctx, deps)
	if err != nil {
		return nil, TaskMutationOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, TaskMutationOutput{}, search.ErrServiceUnavailable
	}
	tz, _, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, TaskMutationOutput{}, err
	}
	links, err := convertAndAuthorizeTaskLinks(in.Links, grant.Effective)
	if err != nil {
		return nil, TaskMutationOutput{}, err
	}
	waitingOn, err := convertAndAuthorizeTaskWaitingOn(in.WaitingOn, grant.Effective)
	if err != nil {
		return nil, TaskMutationOutput{}, err
	}

	params := tasks.CreateTaskParams{
		Title:       in.Title,
		Description: in.Description,
		ColumnID:    strings.TrimSpace(in.ColumnID),
		ParentID:    strings.TrimSpace(in.ParentID),
		Priority:    strings.TrimSpace(in.Priority),
		DueDate:     in.DueDate,
		DueTime:     in.DueTime,
		StartDate:   in.StartDate,
		Recurrence:  convertTaskRecurrenceInput(in.Recurrence),
		Tags:        in.Tags,
		Links:       links,
		WaitingOn:   waitingOn,
		Placement:   strings.TrimSpace(in.Placement),
		BeforeID:    strings.TrimSpace(in.BeforeID),
		AfterID:     strings.TrimSpace(in.AfterID),
		Timezone:    tz,
	}

	var created tasks.TaskResource
	err = deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorizeMCPMutationTx(ctx, deps, q, principal); err != nil {
			return err
		}
		var txErr error
		created, txErr = tasksSvc.CreateTaskTx(ctx, q, principal.WorkspaceID, params)
		return txErr
	})
	if err != nil {
		return nil, TaskMutationOutput{}, mapTasksToolError(err)
	}
	shaped, _ := shapeTaskItem(created, grant.Effective, DefaultTextCapBytes)
	return nil, TaskMutationOutput{Task: shaped}, nil
}

func handleUpdateTask(ctx context.Context, deps Dependencies, in UpdateTaskInput) (*sdkmcp.CallToolResult, TaskMutationOutput, error) {
	principal, grant, tasksSvc, err := requireTasksContext(ctx, deps)
	if err != nil {
		return nil, TaskMutationOutput{}, err
	}
	idOrRef := strings.TrimSpace(in.ID)
	if idOrRef == "" {
		return nil, TaskMutationOutput{}, NewToolInputError("id is required (tsk_... or T-12)")
	}
	etag := strings.TrimSpace(in.ETag)
	if etag == "" {
		return nil, TaskMutationOutput{}, NewToolInputError("etag is required for update_task")
	}
	tz, _, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, TaskMutationOutput{}, err
	}

	var linksPtr *[]tasks.TaskLinkInput
	if in.Links != nil {
		converted, err := convertAndAuthorizeTaskLinks(*in.Links, grant.Effective)
		if err != nil {
			return nil, TaskMutationOutput{}, err
		}
		linksPtr = &converted
	}
	var waitingPtr *[]tasks.TaskWaitingOnInput
	if in.WaitingOn != nil {
		converted, err := convertAndAuthorizeTaskWaitingOn(*in.WaitingOn, grant.Effective)
		if err != nil {
			return nil, TaskMutationOutput{}, err
		}
		waitingPtr = &converted
	}
	var snooze *tasks.UpdateTaskSnoozeParams
	if in.Snooze != nil {
		snooze = &tasks.UpdateTaskSnoozeParams{
			DueDate: strings.TrimSpace(in.Snooze.DueDate),
			DueTime: in.Snooze.DueTime,
		}
	}

	params := tasks.UpdateTaskParams{
		Title:       in.Title,
		Description: in.Description,
		Priority:    in.Priority,
		ColumnID:    in.ColumnID,
		BeforeID:    in.BeforeID,
		AfterID:     in.AfterID,
		Placement:   strings.TrimSpace(in.Placement),
		DueDate:     in.DueDate,
		DueTime:     in.DueTime,
		Snooze:      snooze,
		Unsnooze:    in.Unsnooze,
		StartDate:   in.StartDate,
		Recurrence:  convertTaskRecurrenceInput(in.Recurrence),
		Tags:        in.Tags,
		Links:       linksPtr,
		WaitingOn:   waitingPtr,
		Timezone:    tz,
		IfMatch:     etag,
	}

	var updated tasks.TaskResource
	if in.Links != nil || in.WaitingOn != nil {
		// Merge any existing links or Waiting On blockers belonging to Apps this
		// connection cannot read inside the same WriteTx so a client that was
		// never shown hidden cross-App items cannot silently wipe them.
		if deps.Store == nil || deps.Store() == nil {
			return nil, TaskMutationOutput{}, search.ErrServiceUnavailable
		}
		err = deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := authorizeMCPMutationTx(ctx, deps, q, principal); err != nil {
				return err
			}
			row, err := resolveTaskRowTx(ctx, q, principal.WorkspaceID, idOrRef)
			if err != nil {
				return err
			}
			if linksPtr != nil {
				existingLinks, err := q.ListTaskLinksByTask(ctx, sqlcgen.ListTaskLinksByTaskParams{
					WorkspaceID: principal.WorkspaceID,
					TaskID:      row.ID,
				})
				if err != nil {
					return err
				}
				merged := make([]tasks.TaskLinkInput, 0, len(*linksPtr)+len(existingLinks))
				merged = append(merged, *linksPtr...)
				for _, el := range existingLinks {
					if !taskLinkAppReadable(el.TargetKind, grant.Effective) {
						merged = append(merged, tasks.TaskLinkInput{
							Kind:     el.TargetKind,
							TargetID: el.TargetID,
						})
					}
				}
				params.Links = &merged
			}
			if waitingPtr != nil {
				existingWaiting, err := q.ListTaskWaitingOnByTask(ctx, sqlcgen.ListTaskWaitingOnByTaskParams{
					WorkspaceID: principal.WorkspaceID,
					TaskID:      row.ID,
				})
				if err != nil {
					return err
				}
				merged := make([]tasks.TaskWaitingOnInput, 0, len(*waitingPtr)+len(existingWaiting))
				merged = append(merged, *waitingPtr...)
				for _, ew := range existingWaiting {
					if !taskWaitingOnAppReadable(ew.Kind, grant.Effective) {
						merged = append(merged, tasks.TaskWaitingOnInput{
							Kind:     ew.Kind,
							TargetID: ew.TargetID,
							Label:    ew.LastKnownLabel,
						})
					}
				}
				params.WaitingOn = &merged
			}
			var txErr error
			updated, txErr = tasksSvc.UpdateTaskTx(ctx, q, principal.WorkspaceID, row.ID, params)
			return txErr
		})
	} else {
		updated, err = tasksSvc.UpdateTask(ctx, principal, idOrRef, params)
	}
	if err != nil {
		return nil, TaskMutationOutput{}, mapTasksToolError(err)
	}
	shaped, _ := shapeTaskItem(updated, grant.Effective, DefaultTextCapBytes)
	return nil, TaskMutationOutput{Task: shaped}, nil
}

func handleCompleteTask(ctx context.Context, deps Dependencies, in CompleteTaskInput) (*sdkmcp.CallToolResult, CompleteTaskOutput, error) {
	principal, grant, tasksSvc, err := requireTasksContext(ctx, deps)
	if err != nil {
		return nil, CompleteTaskOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, CompleteTaskOutput{}, search.ErrServiceUnavailable
	}
	idOrRef := strings.TrimSpace(in.ID)
	if idOrRef == "" {
		return nil, CompleteTaskOutput{}, NewToolInputError("id is required (tsk_... or T-12)")
	}
	action := strings.ToLower(strings.TrimSpace(in.Action))
	switch action {
	case "complete", "uncomplete", "archive", "unarchive":
	default:
		return nil, CompleteTaskOutput{}, NewToolInputErrorf("invalid action %q; must be complete, uncomplete, archive, or unarchive", in.Action)
	}
	tz, _, err := resolveWorkspaceTimezone(ctx, deps, principal.WorkspaceID, in.Timezone)
	if err != nil {
		return nil, CompleteTaskOutput{}, err
	}
	etag := strings.TrimSpace(in.ETag)

	var (
		res      tasks.TaskResource
		cascaded []string
	)
	err = deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorizeMCPMutationTx(ctx, deps, q, principal); err != nil {
			return err
		}
		var txErr error
		switch action {
		case "complete":
			completed, cErr := tasksSvc.CompleteTaskTx(ctx, q, principal.WorkspaceID, idOrRef, etag, tz)
			res = completed.TaskResource
			cascaded = completed.CascadedSubtaskIDs
			txErr = cErr
		case "uncomplete":
			res, txErr = tasksSvc.UncompleteTaskTx(ctx, q, principal.WorkspaceID, idOrRef, tasks.UncompleteTaskParams{
				RestoreSubtaskIDs: in.RestoreSubtaskIDs,
				Timezone:          tz,
				IfMatch:           etag,
			})
		case "archive":
			res, txErr = tasksSvc.ArchiveTaskTx(ctx, q, principal.WorkspaceID, idOrRef, etag)
		case "unarchive":
			res, txErr = tasksSvc.UnarchiveTaskTx(ctx, q, principal.WorkspaceID, idOrRef, etag)
		}
		return txErr
	})
	if err != nil {
		return nil, CompleteTaskOutput{}, mapTasksToolError(err)
	}
	if cascaded == nil {
		cascaded = []string{}
	}
	shaped, _ := shapeTaskItem(res, grant.Effective, DefaultTextCapBytes)
	return nil, CompleteTaskOutput{
		Action:             action,
		Task:               shaped,
		CascadedSubtaskIDs: cascaded,
	}, nil
}

func handleTrashTask(ctx context.Context, deps Dependencies, in TrashTaskInput) (*sdkmcp.CallToolResult, TrashTaskOutput, error) {
	principal, _, tasksSvc, err := requireTasksContext(ctx, deps)
	if err != nil {
		return nil, TrashTaskOutput{}, err
	}
	idOrRef := strings.TrimSpace(in.ID)
	if idOrRef == "" {
		return nil, TrashTaskOutput{}, NewToolInputError("id is required (tsk_... or T-12)")
	}
	if err := tasksSvc.DeleteTask(ctx, principal, idOrRef, strings.TrimSpace(in.ETag)); err != nil {
		return nil, TrashTaskOutput{}, mapTasksToolError(err)
	}
	canonicalID := idOrRef
	canonicalRef := ""
	if deps.Store != nil && deps.Store() != nil {
		if row, rErr := resolveTaskRowTx(ctx, deps.Store().Queries(), principal.WorkspaceID, idOrRef); rErr == nil {
			canonicalID = row.ID
			canonicalRef = tasks.FormatRef(row.TaskNumber)
		}
	}
	return nil, TrashTaskOutput{
		ID:     canonicalID,
		Ref:    canonicalRef,
		Status: "trashed",
	}, nil
}

func resolveTaskRowTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string) (sqlcgen.Task, error) {
	taskID, taskNum, ok := tasks.ParseLookup(idOrRef)
	if !ok {
		return sqlcgen.Task{}, tasks.ErrNotFound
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
		return sqlcgen.Task{}, tasks.ErrNotFound
	}
	return row, err
}

func requireTasksContext(ctx context.Context, deps Dependencies) (*authctx.Principal, auth.MCPGrant, *tasks.Service, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, auth.MCPGrant{}, nil, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok {
		return nil, auth.MCPGrant{}, nil, auth.ErrMCPPermissionDenied
	}
	if deps.Tasks == nil || deps.Tasks() == nil {
		return nil, auth.MCPGrant{}, nil, search.ErrServiceUnavailable
	}
	return principal, grant, deps.Tasks(), nil
}

func authorizeMCPMutationTx(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, principal *authctx.Principal) error {
	if deps.Auth == nil || deps.Auth() == nil {
		return nil
	}
	return deps.Auth().AuthorizeMutation(ctx, q, principal, false, false)
}

func taskLinkAppReadable(kind string, perms auth.MCPPermissions) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case tasks.LinkKindEmail:
		return perms.Mail.Read
	case tasks.LinkKindEvent:
		return perms.Calendar.Read
	case tasks.LinkKindNote:
		return perms.Notes.Read
	case tasks.LinkKindFile:
		return perms.Drive.Read
	case tasks.LinkKindContact:
		return perms.Contacts.Read
	case tasks.LinkKindTask:
		return perms.Tasks.Read
	default:
		return false
	}
}

func taskWaitingOnAppReadable(kind string, perms auth.MCPPermissions) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case tasks.WaitingKindContact:
		return perms.Contacts.Read
	case tasks.WaitingKindTask:
		return perms.Tasks.Read
	case tasks.WaitingKindTag, tasks.WaitingKindText:
		return true
	default:
		return false
	}
}

func taskFollowAppReadable(kind string, perms auth.MCPPermissions) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case tasks.FollowKindEvent:
		return perms.Calendar.Read
	case tasks.FollowKindBirthday:
		return perms.Contacts.Read
	default:
		return false
	}
}

func convertTaskRecurrenceInput(in *TaskRecurrenceInputArg) *tasks.TaskRecurrenceInput {
	if in == nil {
		return nil
	}
	return &tasks.TaskRecurrenceInput{
		Frequency:         in.Frequency,
		Interval:          in.Interval,
		Weekdays:          in.Weekdays,
		ShowDaysBeforeDue: in.ShowDaysBeforeDue,
	}
}

func convertAndAuthorizeTaskLinks(in []TaskLinkInputArg, perms auth.MCPPermissions) ([]tasks.TaskLinkInput, error) {
	out := make([]tasks.TaskLinkInput, 0, len(in))
	for _, link := range in {
		kind := strings.ToLower(strings.TrimSpace(link.Kind))
		switch kind {
		case tasks.LinkKindEmail, tasks.LinkKindEvent, tasks.LinkKindNote, tasks.LinkKindFile, tasks.LinkKindContact, tasks.LinkKindTask:
			if !taskLinkAppReadable(kind, perms) {
				return nil, NewToolInputErrorf("cannot link %s item without Read permission for that App", kind)
			}
		default:
			return nil, NewToolInputErrorf("invalid link kind %q", link.Kind)
		}
		out = append(out, tasks.TaskLinkInput{
			Kind:     kind,
			TargetID: strings.TrimSpace(link.TargetID),
		})
	}
	return out, nil
}

func convertAndAuthorizeTaskWaitingOn(in []TaskWaitingOnInputArg, perms auth.MCPPermissions) ([]tasks.TaskWaitingOnInput, error) {
	out := make([]tasks.TaskWaitingOnInput, 0, len(in))
	for _, w := range in {
		kind := strings.ToLower(strings.TrimSpace(w.Kind))
		switch kind {
		case tasks.WaitingKindContact:
			if !perms.Contacts.Read {
				return nil, NewToolInputError("cannot add contact waiting_on blocker without Contacts: Read permission")
			}
		case tasks.WaitingKindTask:
			if !perms.Tasks.Read {
				return nil, NewToolInputError("cannot add task waiting_on blocker without Tasks: Read permission")
			}
		case tasks.WaitingKindTag, tasks.WaitingKindText:
		default:
			return nil, NewToolInputErrorf("invalid waiting_on kind %q", w.Kind)
		}
		out = append(out, tasks.TaskWaitingOnInput{
			Kind:     kind,
			TargetID: strings.TrimSpace(w.TargetID),
			Label:    strings.TrimSpace(w.Label),
		})
	}
	return out, nil
}

// shapeTaskItem converts a tasks.TaskResource into an MCP TaskItem while
// stripping Waiting On blockers, Follow metadata, and cross-App links for
// any App not readable by perms (recursively across Subtasks).
func shapeTaskItem(res tasks.TaskResource, perms auth.MCPPermissions, maxDescBytes int) (TaskItem, TruncationMeta) {
	desc, meta := TruncateTextUTF8(res.Description, maxDescBytes)

	tags := make([]string, len(res.Tags))
	copy(tags, res.Tags)

	links := make([]TaskLinkItem, 0, len(res.Links))
	for _, l := range res.Links {
		if !taskLinkAppReadable(l.Kind, perms) {
			continue
		}
		item := TaskLinkItem{
			Kind:       l.Kind,
			TargetID:   l.TargetID,
			Status:     l.Status,
			Title:      l.Title,
			Sender:     l.Sender,
			Date:       l.Date,
			MessageID:  l.MessageID,
			ThreadID:   l.ThreadID,
			AccountID:  l.AccountID,
			FolderID:   l.FolderID,
			CalendarID: l.CalendarID,
			EventUID:   l.EventUID,
			TaskRef:    l.TaskRef,
			RelPath:    l.RelPath,
		}
		if l.Kind == tasks.LinkKindEmail || l.Kind == tasks.LinkKindEvent {
			item.UntrustedContent = true
			item.Warning = UntrustedContentWarning
			item.Title, _ = TruncateTextUTF8(item.Title, maxSearchExcerptBytes)
			if item.Sender != nil {
				s, _ := TruncateTextUTF8(*item.Sender, maxSearchExcerptBytes)
				item.Sender = &s
			}
		}
		links = append(links, item)
	}

	waitingOn := make([]TaskWaitingOnItem, 0, len(res.WaitingOn))
	for _, w := range res.WaitingOn {
		if !taskWaitingOnAppReadable(w.Kind, perms) {
			continue
		}
		waitingOn = append(waitingOn, TaskWaitingOnItem{
			Kind:     w.Kind,
			TargetID: w.TargetID,
			Status:   w.Status,
			Label:    w.Label,
			TaskRef:  w.TaskRef,
		})
	}

	var rec *TaskRecurrenceItem
	if res.Recurrence != nil {
		var weekdays []string
		if len(res.Recurrence.Weekdays) > 0 {
			weekdays = make([]string, len(res.Recurrence.Weekdays))
			copy(weekdays, res.Recurrence.Weekdays)
		}
		rec = &TaskRecurrenceItem{
			Frequency:         res.Recurrence.Frequency,
			Interval:          res.Recurrence.Interval,
			Weekdays:          weekdays,
			ShowDaysBeforeDue: res.Recurrence.ShowDaysBeforeDue,
		}
	}

	var follow *TaskFollowItem
	followDeleted := false
	if res.Follow != nil && taskFollowAppReadable(res.Follow.Kind, perms) {
		follow = &TaskFollowItem{
			Kind:           res.Follow.Kind,
			EventID:        res.Follow.EventID,
			EventUID:       res.Follow.EventUID,
			ContactID:      res.Follow.ContactID,
			TargetTitle:    res.Follow.TargetTitle,
			ShowDaysBefore: res.Follow.ShowDaysBefore,
			Repeating:      res.Follow.Repeating,
		}
		followDeleted = res.FollowEventDeleted
	}

	subtasks := make([]SubtaskItem, 0, len(res.Subtasks))
	for _, sub := range res.Subtasks {
		shapedSub, _ := shapeTaskItem(sub, perms, maxSearchExcerptBytes)
		subtasks = append(subtasks, SubtaskItem{
			ID:                 shapedSub.ID,
			TaskNumber:         shapedSub.TaskNumber,
			Ref:                shapedSub.Ref,
			ParentID:           shapedSub.ParentID,
			ParentTitle:        shapedSub.ParentTitle,
			ColumnID:           shapedSub.ColumnID,
			PreviousColumnID:   shapedSub.PreviousColumnID,
			Position:           shapedSub.Position,
			Title:                shapedSub.Title,
			Description:          shapedSub.Description,
			DescriptionTruncated: shapedSub.DescriptionTruncated,
			Priority:             shapedSub.Priority,
			DueDate:            shapedSub.DueDate,
			DueTime:            shapedSub.DueTime,
			ScheduledDueDate:   shapedSub.ScheduledDueDate,
			ScheduledDueTime:   shapedSub.ScheduledDueTime,
			StartDate:          shapedSub.StartDate,
			Follow:             shapedSub.Follow,
			FollowEventDeleted: shapedSub.FollowEventDeleted,
			CompletedAt:        shapedSub.CompletedAt,
			ArchivedAt:         shapedSub.ArchivedAt,
			DeletedAt:          shapedSub.DeletedAt,
			Tags:               shapedSub.Tags,
			Links:              shapedSub.Links,
			WaitingOn:          shapedSub.WaitingOn,
			IsBlocked:          shapedSub.IsBlocked,
			Version:            shapedSub.Version,
			ETag:               shapedSub.ETag,
			CreatedAt:          shapedSub.CreatedAt,
			UpdatedAt:          shapedSub.UpdatedAt,
		})
	}

	return TaskItem{
		ID:                 res.ID,
		TaskNumber:         res.TaskNumber,
		Ref:                res.Ref,
		ParentID:           res.ParentID,
		ParentTitle:        res.ParentTitle,
		ColumnID:           res.ColumnID,
		PreviousColumnID:   res.PreviousColumnID,
		Position:           res.Position,
		Title:                res.Title,
		Description:          desc,
		DescriptionTruncated: meta.Truncated,
		Priority:             res.Priority,
		DueDate:            res.DueDate,
		DueTime:            res.DueTime,
		ScheduledDueDate:   res.ScheduledDueDate,
		ScheduledDueTime:   res.ScheduledDueTime,
		StartDate:          res.StartDate,
		ReturnDate:         res.ReturnDate,
		HasRecurrence:      res.HasRecurrence,
		Recurrence:         rec,
		Follow:             follow,
		FollowEventDeleted: followDeleted,
		CompletionCount:    res.CompletionCount,
		LastCompletedAt:    res.LastCompletedAt,
		CompletedAt:        res.CompletedAt,
		ArchivedAt:         res.ArchivedAt,
		DeletedAt:          res.DeletedAt,
		Tags:               tags,
		Links:              links,
		WaitingOn:          waitingOn,
		IsBlocked:          res.IsBlocked,
		Subtasks:           subtasks,
		Version:            res.Version,
		ETag:               res.ETag,
		CreatedAt:          res.CreatedAt,
		UpdatedAt:          res.UpdatedAt,
	}, meta
}

func mapTasksToolError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, auth.ErrMCPPermissionDenied) {
		return err
	}
	if errors.Is(err, auth.ErrMCPDisabled) || errors.Is(err, auth.ErrMCPUserDisabled) || errors.Is(err, authctx.ErrUnauthenticated) {
		return auth.ErrMCPPermissionDenied
	}
	var conflict *tasks.VersionConflictError
	if errors.As(err, &conflict) {
		return NewToolInputError("etag mismatch: task was modified; reload it with get_task and retry")
	}
	switch {
	case errors.Is(err, tasks.ErrNotFound):
		return NewToolInputError("task or column not found")
	case errors.Is(err, tasks.ErrNestingTooDeep):
		return NewToolInputError("subtasks cannot be nested more than one level deep")
	case errors.Is(err, tasks.ErrDependencyCycle):
		return NewToolInputError("waiting_on dependency cycle detected")
	case errors.Is(err, tasks.ErrColumnProtected):
		return NewToolInputError("Inbox and Done columns cannot be deleted")
	case errors.Is(err, tasks.ErrPreconditionRequired):
		return NewToolInputError("etag is required for this task mutation")
	case errors.Is(err, tasks.ErrValidation), errors.Is(err, tasks.ErrInvalidCursor):
		return err
	}
	return err
}
