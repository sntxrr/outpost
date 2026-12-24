package tasks

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// FormatRef formats a workspace-scoped sequential task number as T-01..T-99,
// then T-100+.
func FormatRef(taskNumber int64) string {
	if taskNumber < 100 {
		return fmt.Sprintf("T-%02d", taskNumber)
	}
	return fmt.Sprintf("T-%d", taskNumber)
}

// ParseLookup parses a task lookup key, accepting either a canonical tsk_ UUIDv7
// or a T- reference in any case with optional leading zeros (e.g. T-12, T-012, t-12).
func ParseLookup(raw string) (taskID string, taskNumber int64, ok bool) {
	if id.IsValid(id.PrefixTask, raw) {
		return raw, 0, true
	}
	if len(raw) < 3 {
		return "", 0, false
	}
	if (raw[0] != 'T' && raw[0] != 't') || raw[1] != '-' {
		return "", 0, false
	}
	digits := raw[2:]
	for i := 0; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return "", 0, false
		}
	}
	n, err := strconv.ParseInt(digits, 10, 64)
	if err != nil || n <= 0 {
		return "", 0, false
	}
	return "", n, true
}

// ColumnResource is the public JSON representation of a Board Column.
type ColumnResource struct {
	ID        string    `json:"id" doc:"Task Column identifier (col_...)."`
	Name      string    `json:"name" doc:"Display name of the Column."`
	Role      string    `json:"role,omitempty" enum:"inbox,done" doc:"Protected Column role (inbox or done), omitted for user Columns."`
	Position  string    `json:"position" doc:"Lexicographically sortable order key."`
	TaskCount int64     `json:"task_count" doc:"Count of active top-level Board tasks in this Column."`
	ETag      string    `json:"etag" doc:"Opaque strong ETag."`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// TaskResource is the public JSON representation of a Task or Subtask.
type TaskResource struct {
	ID                 string                  `json:"id" doc:"Type-prefixed UUIDv7 task identifier (tsk_...)."`
	TaskNumber         int64                   `json:"task_number" doc:"Workspace-scoped monotonic task number."`
	Ref                string                  `json:"ref" doc:"Permanent human-readable reference (T-01..T-99, then T-100+)."`
	ParentID           *string                 `json:"parent_id,omitempty" doc:"Parent task ID when this row is a Subtask."`
	ParentTitle        *string                 `json:"parent_title,omitempty" doc:"Parent task title when this row is a Subtask."`
	ColumnID           string                  `json:"column_id" doc:"Current Board Column ID (col_...)."`
	PreviousColumnID   *string                 `json:"previous_column_id,omitempty" doc:"Column the task belonged to before completion."`
	Position           string                  `json:"position" doc:"Lexicographically sortable order key within its Column or parent."`
	Title              string                  `json:"title" doc:"Plain-text task title."`
	Description        string                  `json:"description" doc:"Markdown task description."`
	Priority           string                  `json:"priority" enum:"none,low,medium,high" doc:"Task priority."`
	DueDate            *string                 `json:"due_date,omitempty" doc:"Current due date (YYYY-MM-DD)."`
	DueTime            *string                 `json:"due_time,omitempty" doc:"Optional floating local clock time (HH:MM)."`
	ScheduledDueDate   *string                 `json:"scheduled_due_date,omitempty" doc:"Scheduled due date before Snooze (YYYY-MM-DD)."`
	ScheduledDueTime   *string                 `json:"scheduled_due_time,omitempty" doc:"Scheduled due time before Snooze (HH:MM)."`
	StartDate          *string                 `json:"start_date,omitempty" doc:"Optional 'Show on Board from' date (YYYY-MM-DD)."`
	ReturnDate         *string                 `json:"return_date,omitempty" doc:"Date a finished recurring task returns to its previous Column (YYYY-MM-DD)."`
	HasRecurrence      bool                    `json:"has_recurrence" doc:"True when the task repeats on a schedule."`
	Recurrence         *TaskRecurrence         `json:"recurrence,omitempty" doc:"Schedule-based repeat rule when this task repeats."`
	Reminder           *TaskReminder           `json:"reminder,omitempty" doc:"Reminder trigger configuration when enabled on this task."`
	Follow             *TaskFollow             `json:"follow,omitempty" doc:"One-way Calendar event or Contact birthday schedule that this task follows."`
	FollowEventDeleted bool                    `json:"follow_event_deleted,omitempty" doc:"True when the followed Calendar event or birthday was deleted externally and awaits the User's Keep or Delete choice."`
	CompletionCount    int64                   `json:"completion_count,omitempty" doc:"Number of completed occurrences recorded in completion history."`
	LastCompletedAt    *time.Time              `json:"last_completed_at,omitempty" doc:"UTC timestamp of the most recent recorded completion in history."`
	CompletedAt        *time.Time              `json:"completed_at,omitempty" doc:"UTC timestamp when checked off."`
	ArchivedAt         *time.Time              `json:"archived_at,omitempty" doc:"UTC timestamp when archived."`
	DeletedAt          *time.Time              `json:"deleted_at,omitempty" doc:"UTC timestamp when moved to Trash."`
	Tags               []string                `json:"tags,omitempty" doc:"Normalized explicit tags attached to this Task (without leading #)."`
	Links              []TaskLinkResource      `json:"links,omitempty" doc:"Structured cross-Pillar links attached to this Task, resolved against live targets."`
	WaitingOn          []TaskWaitingOnResource `json:"waiting_on,omitempty" doc:"Active Waiting On blockers attached to this Task, resolved against live targets."`
	IsBlocked          bool                    `json:"is_blocked,omitempty" doc:"True when this Task currently has at least one Waiting On blocker."`
	Subtasks           []TaskResource          `json:"subtasks,omitempty" doc:"Active 1-level Subtasks of this Task in display order (populated on Board and single-task responses)."`
	Version            int64                   `json:"version" doc:"Monotonic row version."`
	ETag               string                  `json:"etag" doc:"Opaque strong ETag for If-Match."`
	CreatedAt          time.Time               `json:"created_at"`
	UpdatedAt          time.Time               `json:"updated_at"`
}

// TaskPageResult is a cursor-paginated page of Tasks. RetentionDays is
// populated on view=trash and omitted on all other views.
type TaskPageResult struct {
	pagination.Page[TaskResource]
	RetentionDays int `json:"retention_days,omitempty" doc:"Days trashed Tasks are kept before automatic permanent deletion (returned on view=trash)."`
}

// CompleteTaskResource is the response body of POST /api/v1/tasks/{id}/complete.
type CompleteTaskResource struct {
	TaskResource
	CascadedSubtaskIDs []string `json:"cascaded_subtask_ids,omitempty" doc:"IDs of open Subtasks that were checked off alongside this parent Task, for Undo."`
}

// UncompleteTaskParams holds optional inputs for POST /api/v1/tasks/{id}/uncomplete.
type UncompleteTaskParams struct {
	RestoreSubtaskIDs []string
	Timezone          string
	IfMatch           string
}

// CountsResource is the payload of GET /api/v1/tasks/counts.
type CountsResource struct {
	TodayCount    int64 `json:"today_count" doc:"Count of open Tasks and Subtasks due today or overdue (matching the Today view and Rail badge)."`
	OverdueCount  int64 `json:"overdue_count" doc:"Count of open Tasks and Subtasks due before today."`
	DueTodayCount int64 `json:"due_today_count" doc:"Count of open Tasks and Subtasks due today."`
	UpcomingCount int64 `json:"upcoming_count" doc:"Count of active Tasks and Subtasks waiting in Upcoming (future Start date or finished recurring waiting to return)."`
}

// ListTasksParams filters GET /api/v1/tasks.
type ListTasksParams struct {
	View     string
	ColumnID string
	ParentID string
	Tags     []string
	DueFrom  string
	DueTo    string
	OpenOnly bool
	Timezone string
	After    string
	Limit    int
}

// CreateTaskParams holds validated creation inputs.
type CreateTaskParams struct {
	Title       string
	Description string
	ColumnID    string
	ParentID    string
	Priority    string
	DueDate     *string
	DueTime     *string
	StartDate   *string
	Recurrence  *TaskRecurrenceInput
	Reminder    *TaskReminderInput
	Follow      *TaskFollowInput
	Tags        []string
	Links       []TaskLinkInput
	WaitingOn   []TaskWaitingOnInput
	Placement   string // "top" (default) or "bottom"
	BeforeID    string
	AfterID     string
	Timezone    string
}

// UpdateTaskSnoozeParams configures an atomic Snooze inside UpdateTask.
type UpdateTaskSnoozeParams struct {
	DueDate string
	DueTime *string // nil preserves existing due_time; empty string clears it
}

// UpdateTaskParams holds partial update fields for PATCH /api/v1/tasks/{id}
// and atomic single-ETag field, column/position move, and snooze/unsnooze updates.
type UpdateTaskParams struct {
	Title       *string
	Description *string
	Priority    *string
	ColumnID    *string
	BeforeID    *string
	AfterID     *string
	Placement   string  // optional "top" or "bottom" when moving/repositioning without BeforeID/AfterID
	DueDate     *string // empty string clears
	DueTime     *string // empty string clears
	Snooze      *UpdateTaskSnoozeParams
	Unsnooze    bool
	StartDate   *string // empty string clears
	Recurrence  *TaskRecurrenceInput
	Reminder    *TaskReminderInput
	Follow      *TaskFollowInput
	Tags        *[]string
	Links       *[]TaskLinkInput
	WaitingOn   *[]TaskWaitingOnInput
	Timezone    string
	IfMatch     string
}

// MoveTaskParams holds movement targets for POST /api/v1/tasks/{id}/move.
type MoveTaskParams struct {
	ColumnID *string
	BeforeID *string
	AfterID  *string
	ParentID *string
	Timezone string
	IfMatch  string
}

func validateDate(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) != 10 {
		return "", fmt.Errorf("%w: date must be YYYY-MM-DD", ErrValidation)
	}
	if _, err := time.Parse("2006-01-02", raw); err != nil {
		return "", fmt.Errorf("%w: invalid date %q", ErrValidation, raw)
	}
	return raw, nil
}

func validateTime(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) != 5 {
		return "", fmt.Errorf("%w: time must be HH:MM", ErrValidation)
	}
	if _, err := time.Parse("15:04", raw); err != nil {
		return "", fmt.Errorf("%w: invalid time %q", ErrValidation, raw)
	}
	return raw, nil
}

func validatePriority(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "none":
		return "none", nil
	case "low":
		return "low", nil
	case "medium":
		return "medium", nil
	case "high":
		return "high", nil
	default:
		return "", fmt.Errorf("%w: invalid priority %q", ErrValidation, raw)
	}
}
