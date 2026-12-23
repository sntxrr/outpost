-- name: EnsureTaskCounter :exec
INSERT OR IGNORE INTO task_counters (workspace_id, next_number)
VALUES (?, 1);

-- name: AllocateTaskNumber :one
INSERT INTO task_counters (workspace_id, next_number)
VALUES (?, 2)
ON CONFLICT(workspace_id) DO UPDATE SET next_number = next_number + 1
RETURNING CAST(next_number - 1 AS INTEGER) AS task_number;

-- name: InsertTaskColumn :one
INSERT INTO task_columns (id, workspace_id, name, role, position, version, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, 1, ?, ?)
RETURNING *;

-- name: ListTaskColumns :many
SELECT *
FROM task_columns
WHERE workspace_id = ?
ORDER BY position ASC, id ASC;

-- name: GetTaskColumn :one
SELECT *
FROM task_columns
WHERE workspace_id = ? AND id = ?;

-- name: GetTaskColumnByRole :one
SELECT *
FROM task_columns
WHERE workspace_id = ? AND role = ?;

-- name: CountBoardTasksByColumn :many
SELECT
    CAST(
        CASE
            WHEN t.completed_at IS NOT NULL AND t.return_date IS NOT NULL AND t.return_date <= sqlc.arg(today) THEN
                COALESCE(
                    (SELECT pc.id FROM task_columns pc
                     WHERE pc.workspace_id = t.workspace_id
                       AND pc.id = t.previous_column_id
                       AND pc.role <> 'done'),
                    (SELECT ic.id FROM task_columns ic
                     WHERE ic.workspace_id = t.workspace_id
                       AND ic.role = 'inbox'),
                    t.column_id
                )
            ELSE t.column_id
        END
    AS TEXT) AS column_id,
    COUNT(*) AS task_count
FROM tasks t
JOIN task_columns c ON c.id = t.column_id AND c.workspace_id = t.workspace_id
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND t.parent_id IS NULL
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND (t.completed_at IS NOT NULL OR t.start_date IS NULL OR t.start_date <= sqlc.arg(today))
  AND (c.role = 'done' OR t.return_date IS NULL OR t.return_date <= sqlc.arg(today))
GROUP BY 1;

-- name: InsertTask :one
INSERT INTO tasks (
    id, workspace_id, task_number, parent_id, column_id, previous_column_id,
    position, title, description, priority,
    due_date, due_time, scheduled_due_date, scheduled_due_time, start_date,
    recurrence_freq, recurrence_interval, recurrence_weekdays, show_days_before_due, return_date, recurrence_anchor_date,
    reminder_kind, reminder_offset_minutes, reminder_time,
    follow_kind, follow_event_id, follow_event_uid, follow_contact_id, follow_show_days_before, follow_event_deleted,
    completed_at, archived_at, deleted_at, version, created_at, updated_at
)
VALUES (
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?,
    ?, ?, ?, ?, ?, ?,
    ?, ?, ?, 1, ?, ?
)
RETURNING *;

-- name: GetTaskByID :one
SELECT *
FROM tasks
WHERE workspace_id = ? AND id = ?;

-- name: GetTaskByNumber :one
SELECT *
FROM tasks
WHERE workspace_id = ? AND task_number = ?;

-- name: UpdateTask :one
UPDATE tasks
SET column_id = ?,
    previous_column_id = ?,
    position = ?,
    title = ?,
    description = ?,
    priority = ?,
    due_date = ?,
    due_time = ?,
    scheduled_due_date = ?,
    scheduled_due_time = ?,
    start_date = ?,
    recurrence_freq = ?,
    recurrence_interval = ?,
    recurrence_weekdays = ?,
    show_days_before_due = ?,
    return_date = ?,
    recurrence_anchor_date = ?,
    completed_at = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING *;

-- name: RebalanceTaskPosition :one
UPDATE tasks
SET position = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ? AND id = ?
RETURNING id, parent_id, version;

-- name: UpdateSubtasksColumnByParent :many
UPDATE tasks
SET column_id = ?,
    version = version + 1,
    updated_at = ?
WHERE workspace_id = ?
  AND parent_id = ?
  AND column_id <> ?
RETURNING id, parent_id, version;

-- name: SoftDeleteTaskTree :many
UPDATE tasks
SET deleted_at = ?,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND (id = ? OR parent_id = ?)
  AND deleted_at IS NULL
RETURNING id, parent_id, version;

-- name: ListActiveTasksInColumn :many
SELECT *
FROM tasks
WHERE workspace_id = ?
  AND column_id = ?
  AND parent_id IS NULL
  AND archived_at IS NULL
  AND deleted_at IS NULL
ORDER BY position ASC, id ASC;

-- name: ListActiveTasksByParent :many
SELECT *
FROM tasks
WHERE workspace_id = ?
  AND parent_id = ?
  AND deleted_at IS NULL
ORDER BY position ASC, id ASC;

-- name: ListWorkspaceActiveTasks :many
SELECT *
FROM tasks
WHERE workspace_id = ?
  AND archived_at IS NULL
  AND deleted_at IS NULL
ORDER BY position ASC, id ASC;

-- name: ListWorkspaceArchivedTasks :many
SELECT *
FROM tasks
WHERE workspace_id = ?
  AND archived_at IS NOT NULL
  AND deleted_at IS NULL
ORDER BY archived_at DESC, id DESC;

-- name: ListWorkspaceTrashedTasks :many
SELECT *
FROM tasks
WHERE workspace_id = sqlc.arg(workspace_id)
  AND deleted_at IS NOT NULL
  AND deleted_at > sqlc.arg(cutoff)
ORDER BY deleted_at DESC, id DESC;

-- name: CountTasksToday :one
SELECT
    CAST(COALESCE(SUM(CASE WHEN t.due_date < sqlc.arg(today) THEN 1 ELSE 0 END), 0) AS INTEGER) AS overdue_count,
    CAST(COALESCE(SUM(CASE WHEN t.due_date = sqlc.arg(today) THEN 1 ELSE 0 END), 0) AS INTEGER) AS due_today_count
FROM tasks t
WHERE t.workspace_id = sqlc.arg(workspace_id)
  AND (
    t.completed_at IS NULL
    OR (t.return_date IS NOT NULL AND t.return_date <= sqlc.arg(today))
    OR (
      t.parent_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM tasks p
        WHERE p.id = t.parent_id
          AND p.workspace_id = t.workspace_id
          AND p.completed_at IS NOT NULL
          AND p.return_date IS NOT NULL
          AND p.return_date <= sqlc.arg(today)
      )
    )
  )
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND t.due_date IS NOT NULL
  AND t.due_date <= sqlc.arg(today);
