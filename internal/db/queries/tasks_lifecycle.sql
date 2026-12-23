-- name: ArchiveTask :one
UPDATE tasks
SET archived_at = ?,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND id = ?
  AND archived_at IS NULL
  AND deleted_at IS NULL
RETURNING *;

-- name: ArchiveSubtasksByParent :many
UPDATE tasks
SET archived_at = ?,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND parent_id = ?
  AND archived_at IS NULL
  AND deleted_at IS NULL
RETURNING id, parent_id, version;

-- name: UnarchiveTask :one
UPDATE tasks
SET parent_id = ?,
    column_id = ?,
    previous_column_id = ?,
    position = ?,
    completed_at = ?,
    archived_at = NULL,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND id = ?
  AND archived_at IS NOT NULL
  AND deleted_at IS NULL
RETURNING *;

-- name: UnarchiveSubtasksByParentArchivedAt :many
UPDATE tasks
SET column_id = ?,
    archived_at = NULL,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND parent_id = ?
  AND archived_at = ?
  AND deleted_at IS NULL
RETURNING id, parent_id, version;

-- name: RestoreTask :one
UPDATE tasks
SET parent_id = ?,
    column_id = ?,
    previous_column_id = ?,
    position = ?,
    completed_at = ?,
    deleted_at = NULL,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND id = ?
  AND deleted_at IS NOT NULL
  AND deleted_at > sqlc.arg(cutoff)
RETURNING *;

-- name: RestoreSubtasksByParentDeletedAt :many
UPDATE tasks
SET column_id = ?,
    deleted_at = NULL,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND parent_id = ?
  AND deleted_at = ?
RETURNING id, parent_id, version;

-- name: DetachTrashedSubtaskToInbox :one
UPDATE tasks
SET parent_id = NULL,
    column_id = ?,
    previous_column_id = NULL,
    position = '',
    completed_at = NULL,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND id = ?
RETURNING id, parent_id, version;

-- name: PermanentDeleteTask :execrows
DELETE FROM tasks
WHERE workspace_id = ?
  AND id = ?
  AND deleted_at IS NOT NULL;

-- name: ListTrashedTaskIDsForEmpty :many
SELECT id, parent_id, version, deleted_at
FROM tasks
WHERE workspace_id = ?
  AND deleted_at IS NOT NULL
ORDER BY id ASC;

-- name: DeleteAllTrashedTasksInWorkspace :execrows
DELETE FROM tasks
WHERE workspace_id = ?
  AND deleted_at IS NOT NULL;

-- name: ArchiveDoneColumnTasks :many
UPDATE tasks
SET archived_at = ?,
    updated_at = ?,
    version = version + 1
WHERE workspace_id = ?
  AND column_id = ?
  AND parent_id IS NULL
  AND completed_at IS NOT NULL
  AND archived_at IS NULL
  AND deleted_at IS NULL
  AND (recurrence_freq IS NULL OR recurrence_freq = '')
  AND follow_kind <> 'birthday'
  AND return_date IS NULL
RETURNING id, parent_id, version;

-- name: ListWorkspacesWithAutoArchiveCandidates :many
SELECT DISTINCT t.workspace_id
FROM tasks t
JOIN task_columns c ON c.id = t.column_id AND c.workspace_id = t.workspace_id
WHERE c.role = 'done'
  AND t.parent_id IS NULL
  AND t.completed_at IS NOT NULL
  AND t.archived_at IS NULL
  AND t.deleted_at IS NULL
  AND (t.recurrence_freq IS NULL OR t.recurrence_freq = '')
  AND t.follow_kind <> 'birthday'
  AND t.return_date IS NULL
ORDER BY t.workspace_id ASC;

-- name: AutoArchiveDoneTasksBefore :many
UPDATE tasks
SET archived_at = sqlc.arg(archived_at),
    updated_at = sqlc.arg(updated_at),
    version = version + 1
WHERE tasks.workspace_id = sqlc.arg(workspace_id)
  AND tasks.column_id IN (
      SELECT c.id FROM task_columns c
      WHERE c.workspace_id = sqlc.arg(workspace_id)
        AND c.role = 'done'
  )
  AND tasks.parent_id IS NULL
  AND tasks.completed_at IS NOT NULL
  AND tasks.completed_at < sqlc.arg(cutoff)
  AND tasks.archived_at IS NULL
  AND tasks.deleted_at IS NULL
  AND (tasks.recurrence_freq IS NULL OR tasks.recurrence_freq = '')
  AND tasks.follow_kind <> 'birthday'
  AND tasks.return_date IS NULL
RETURNING id, parent_id, version;

-- name: ListExpiredTrashedTasks :many
SELECT id, workspace_id, parent_id, version
FROM tasks
WHERE deleted_at IS NOT NULL
  AND deleted_at <= ?
ORDER BY workspace_id ASC, id ASC;

-- name: DetachNonExpiredChildrenOfExpiredParents :many
UPDATE tasks
SET parent_id = NULL,
    column_id = COALESCE(
        (SELECT c.id FROM task_columns c WHERE c.workspace_id = tasks.workspace_id AND c.role = 'inbox'),
        tasks.column_id
    ),
    previous_column_id = NULL,
    position = '',
    completed_at = NULL,
    updated_at = sqlc.arg(updated_at),
    version = version + 1
WHERE tasks.parent_id IN (
    SELECT p.id FROM tasks p WHERE p.deleted_at IS NOT NULL AND p.deleted_at <= sqlc.arg(cutoff)
)
  AND (tasks.deleted_at IS NULL OR tasks.deleted_at > sqlc.arg(cutoff))
RETURNING id, workspace_id, parent_id, version;

-- name: DeleteExpiredTrashedTasks :execrows
DELETE FROM tasks
WHERE deleted_at IS NOT NULL
  AND deleted_at <= ?;
