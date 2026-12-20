package tasks

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	WaitingKindTask    = "task"
	WaitingKindContact = "contact"
	WaitingKindTag     = "tag"
	WaitingKindText    = "text"
	WaitingKindEmail   = "email"

	WaitingStatusLive    = "live"
	WaitingStatusDeleted = "deleted"

	maxWaitingOnPerTask = 50
	maxWaitingTextRunes = 200
)

// TaskWaitingOnInput specifies one Waiting On blocker when creating or updating a Task.
type TaskWaitingOnInput struct {
	Kind     string `json:"kind" enum:"task,contact,tag,text,email" doc:"Blocker kind (task, contact, tag, text, or email)."`
	TargetID string `json:"target_id,omitempty" maxLength:"200" doc:"Target identifier: tsk_ or T- ref (task), cnt_ ID (contact), msg_ ID (email), tag path (tag), or plain text (text; falls back to label if omitted)."`
	Label    string `json:"label,omitempty" maxLength:"200" doc:"Optional plain-text blocker label when kind is text (or tag path when target_id is omitted)."`
}

// TaskWaitingOnResource is the public JSON representation of a resolved Waiting On blocker.
type TaskWaitingOnResource struct {
	// Keep the v1.0.0 OpenAPI enum values unchanged so oasdiff stays
	// backward-compatible for strict 1.x clients; servers advertising the
	// task_waiting_on_email capability also emit "email".
	Kind      string  `json:"kind" enum:"task,contact,tag,text" doc:"Blocker kind (task, contact, tag, text, or email when task_waiting_on_email is advertised)."`
	TargetID  string  `json:"target_id" doc:"Canonical target identifier (tsk_ ID, cnt_ ID, msg_ ID, normalized tag path, or plain text)."`
	Status    string  `json:"status" enum:"live,deleted" doc:"Live resolution status: live, or deleted when a blocking Task is in Trash/purged, a Contact was deleted, or a blocking Email is in Trash/deleted."`
	Label     string  `json:"label" doc:"Display label (live title/name/subject/tag/text, or last-known snapshot when deleted)."`
	TaskRef   *string `json:"task_ref,omitempty" doc:"Formatted T- reference when kind is task."`
	ThreadID  *string `json:"thread_id,omitempty" doc:"Resolved email conversation/thread ID for navigation (live email blockers)."`
	AccountID *string `json:"account_id,omitempty" doc:"Resolved or stored Mail Account ID (email blockers)."`
	FolderID  *string `json:"folder_id,omitempty" doc:"Resolved Mail Folder ID for navigation (live email blockers)."`
}

// DismissDeletedBlockerParams holds inputs for POST /api/v1/tasks/{id}/dismiss-deleted-blocker.
type DismissDeletedBlockerParams struct {
	TargetID string
	IfMatch  string
}

type preparedTaskWaitingOn struct {
	Kind                string
	TargetID            string
	LastKnownLabel      string
	MailMessageIDHeader string
	MailAccountID       string
}

func validateWaitingKind(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case WaitingKindTask:
		return WaitingKindTask, nil
	case WaitingKindContact:
		return WaitingKindContact, nil
	case WaitingKindTag:
		return WaitingKindTag, nil
	case WaitingKindText:
		return WaitingKindText, nil
	case WaitingKindEmail:
		return WaitingKindEmail, nil
	default:
		return "", fmt.Errorf("%w: invalid waiting_on kind %q", ErrValidation, raw)
	}
}

func emailWaitingLabel(subject, fromName, fromAddress, fallback string) string {
	return firstNonEmpty(subject, emailSenderDisplay(fromName, fromAddress), fallback, "(No subject)")
}

func pickBestWaitingMailCopy(
	rows []sqlcgen.ListWaitingMailMessagesByMessageIDHeadersInWorkspaceRow,
	preferredAccountID string,
) sqlcgen.ListWaitingMailMessagesByMessageIDHeadersInWorkspaceRow {
	best := rows[0]
	for _, cand := range rows[1:] {
		if compareMailCopyFields(
			cand.FolderRole, cand.MailAccountID, cand.ReceivedAt, cand.ID,
			best.FolderRole, best.MailAccountID, best.ReceivedAt, best.ID,
			preferredAccountID,
		) < 0 {
			best = cand
		}
	}
	return best
}

func waitingOnInputParam(items []TaskWaitingOnInput) *[]TaskWaitingOnInput {
	if items == nil {
		return nil
	}
	return &items
}

func isTaskRecurringRow(row sqlcgen.Task) bool {
	return recurrenceFromRow(row) != nil || row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday
}

// prepareTaskWaitingOnTx validates a whole-list set of incoming Waiting On
// blockers against the caller's Workspace, enforcing strict Workspace isolation
// (404 on foreign Task/Contact) and acyclic Task dependencies (409
// task_dependency_cycle on self-wait or transitive cycles).
func prepareTaskWaitingOnTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, selfTaskID string,
	inputs []TaskWaitingOnInput,
	existing []sqlcgen.TaskWaitingOn,
) ([]preparedTaskWaitingOn, error) {
	if len(inputs) > maxWaitingOnPerTask {
		return nil, fmt.Errorf("%w: at most %d waiting_on blockers per task are allowed", ErrValidation, maxWaitingOnPerTask)
	}

	type waitKey struct {
		kind     string
		targetID string
	}
	existingByKey := make(map[waitKey]sqlcgen.TaskWaitingOn, len(existing))
	for _, row := range existing {
		existingByKey[waitKey{kind: row.Kind, targetID: row.TargetID}] = row
	}

	seen := make(map[waitKey]struct{}, len(inputs))
	seenEmailMsgIDs := make(map[string]struct{})
	prepared := make([]preparedTaskWaitingOn, 0, len(inputs))
	taskTargets := make([]string, 0, len(inputs))

	for _, in := range inputs {
		kind, err := validateWaitingKind(in.Kind)
		if err != nil {
			return nil, err
		}

		var item preparedTaskWaitingOn
		switch kind {
		case WaitingKindTask:
			rawTarget := strings.TrimSpace(in.TargetID)
			if rawTarget == "" {
				return nil, fmt.Errorf("%w: target_id is required for task blocker", ErrValidation)
			}
			// Check existing first so untouched trashed/deleted task blockers survive
			// whole-list PATCHes that add or remove other blockers.
			if prev, ok := existingByKey[waitKey{kind: WaitingKindTask, targetID: rawTarget}]; ok {
				if selfTaskID != "" && prev.TargetID == selfTaskID {
					return nil, ErrDependencyCycle
				}
				label := prev.LastKnownLabel
				if liveRow, rErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
					WorkspaceID: workspaceID,
					ID:          prev.TargetID,
				}); rErr == nil && !liveRow.DeletedAt.Valid && !liveRow.ArchivedAt.Valid {
					label = firstNonEmpty(liveRow.Title, FormatRef(liveRow.TaskNumber), prev.LastKnownLabel)
				}
				item = preparedTaskWaitingOn{
					Kind:           WaitingKindTask,
					TargetID:       prev.TargetID,
					LastKnownLabel: label,
				}
			} else {
				target, tErr := resolveTaskTx(ctx, q, workspaceID, rawTarget)
				if tErr != nil {
					return nil, tErr
				}
				if selfTaskID != "" && target.ID == selfTaskID {
					return nil, ErrDependencyCycle
				}
				// Caller may have passed a T- ref for an already-existing trashed blocker.
				if prev, ok := existingByKey[waitKey{kind: WaitingKindTask, targetID: target.ID}]; ok {
					label := prev.LastKnownLabel
					if !target.DeletedAt.Valid && !target.ArchivedAt.Valid {
						label = firstNonEmpty(target.Title, FormatRef(target.TaskNumber), prev.LastKnownLabel)
					}
					item = preparedTaskWaitingOn{
						Kind:           WaitingKindTask,
						TargetID:       target.ID,
						LastKnownLabel: label,
					}
				} else {
					if target.DeletedAt.Valid || target.ArchivedAt.Valid {
						return nil, ErrNotFound
					}
					if target.CompletedAt.Valid && !isTaskRecurringRow(target) {
						return nil, fmt.Errorf("%w: cannot wait on a completed task", ErrValidation)
					}
					item = preparedTaskWaitingOn{
						Kind:           WaitingKindTask,
						TargetID:       target.ID,
						LastKnownLabel: firstNonEmpty(target.Title, FormatRef(target.TaskNumber)),
					}
				}
			}
			taskTargets = append(taskTargets, item.TargetID)

		case WaitingKindContact:
			rawTarget := strings.TrimSpace(in.TargetID)
			if rawTarget == "" {
				return nil, fmt.Errorf("%w: target_id is required for contact blocker", ErrValidation)
			}
			if prev, ok := existingByKey[waitKey{kind: WaitingKindContact, targetID: rawTarget}]; ok {
				label := prev.LastKnownLabel
				if c, cErr := q.GetTaskLinkContactByID(ctx, sqlcgen.GetTaskLinkContactByIDParams{
					WorkspaceID: workspaceID,
					ID:          rawTarget,
				}); cErr == nil {
					label = firstNonEmpty(contactDisplayTitle(c.FirstName, c.LastName, c.Organization, c.Card), prev.LastKnownLabel)
				}
				item = preparedTaskWaitingOn{
					Kind:           WaitingKindContact,
					TargetID:       prev.TargetID,
					LastKnownLabel: label,
				}
			} else {
				if !id.IsValid(id.PrefixContact, rawTarget) {
					return nil, ErrNotFound
				}
				c, cErr := q.GetTaskLinkContactByID(ctx, sqlcgen.GetTaskLinkContactByIDParams{
					WorkspaceID: workspaceID,
					ID:          rawTarget,
				})
				if errors.Is(cErr, sql.ErrNoRows) {
					return nil, ErrNotFound
				}
				if cErr != nil {
					return nil, cErr
				}
				item = preparedTaskWaitingOn{
					Kind:           WaitingKindContact,
					TargetID:       c.ID,
					LastKnownLabel: firstNonEmpty(contactDisplayTitle(c.FirstName, c.LastName, c.Organization, c.Card), c.ID),
				}
			}

		case WaitingKindTag:
			rawTag := firstNonEmpty(in.TargetID, in.Label)
			normTag := notemeta.NormalizeTag(rawTag)
			if normTag == "" {
				return nil, fmt.Errorf("%w: invalid tag blocker %q", ErrValidation, rawTag)
			}
			item = preparedTaskWaitingOn{
				Kind:           WaitingKindTag,
				TargetID:       normTag,
				LastKnownLabel: normTag,
			}

		case WaitingKindText:
			txt := strings.TrimSpace(firstNonEmpty(in.Label, in.TargetID))
			if txt == "" {
				return nil, fmt.Errorf("%w: text blocker cannot be empty", ErrValidation)
			}
			if utf8.RuneCountInString(txt) > maxWaitingTextRunes {
				return nil, fmt.Errorf("%w: text blocker exceeds %d characters", ErrValidation, maxWaitingTextRunes)
			}
			item = preparedTaskWaitingOn{
				Kind:           WaitingKindText,
				TargetID:       txt,
				LastKnownLabel: txt,
			}

		case WaitingKindEmail:
			rawTarget := strings.TrimSpace(in.TargetID)
			if rawTarget == "" {
				return nil, fmt.Errorf("%w: target_id is required for email blocker", ErrValidation)
			}
			if prev, ok := existingByKey[waitKey{kind: WaitingKindEmail, targetID: rawTarget}]; ok {
				resolved, rErr := resolveMailTargetTx(ctx, q, workspaceID, prev.TargetID, prev.MailMessageIDHeader, prev.MailAccountID, false)
				if rErr != nil {
					return nil, rErr
				}
				if resolved.Found && !resolved.InTrash {
					item = preparedTaskWaitingOn{
						Kind:                WaitingKindEmail,
						TargetID:            resolved.ID,
						LastKnownLabel:      emailWaitingLabel(resolved.Subject, resolved.FromName, resolved.FromAddr, prev.LastKnownLabel),
						MailMessageIDHeader: firstNonEmpty(normalizeMessageID(resolved.MessageID), normalizeMessageID(prev.MailMessageIDHeader)),
						MailAccountID:       firstNonEmpty(resolved.AccountID, prev.MailAccountID),
					}
				} else {
					label := prev.LastKnownLabel
					msgID := normalizeMessageID(prev.MailMessageIDHeader)
					acctID := prev.MailAccountID
					if resolved.Found {
						label = firstNonEmpty(resolved.Subject, emailSenderDisplay(resolved.FromName, resolved.FromAddr), label)
						msgID = firstNonEmpty(normalizeMessageID(resolved.MessageID), msgID)
						acctID = firstNonEmpty(resolved.AccountID, acctID)
					}
					item = preparedTaskWaitingOn{
						Kind:                WaitingKindEmail,
						TargetID:            prev.TargetID,
						LastKnownLabel:      label,
						MailMessageIDHeader: msgID,
						MailAccountID:       acctID,
					}
				}
			} else {
				if !id.IsValid(id.PrefixMessage, rawTarget) {
					return nil, ErrNotFound
				}
				msg, mErr := q.GetTaskLinkMailMessageByID(ctx, sqlcgen.GetTaskLinkMailMessageByIDParams{
					WorkspaceID: workspaceID,
					ID:          rawTarget,
				})
				if errors.Is(mErr, sql.ErrNoRows) {
					return nil, ErrNotFound
				}
				if mErr != nil {
					return nil, mErr
				}
				if msg.FolderRole == "trash" {
					resolved, rErr := resolveMailTargetTx(ctx, q, workspaceID, msg.ID, msg.MessageIDHeader, msg.MailAccountID, false)
					if rErr != nil {
						return nil, rErr
					}
					if !resolved.Found || resolved.InTrash {
						return nil, ErrNotFound
					}
					item = preparedTaskWaitingOn{
						Kind:                WaitingKindEmail,
						TargetID:            resolved.ID,
						LastKnownLabel:      emailWaitingLabel(resolved.Subject, resolved.FromName, resolved.FromAddr, ""),
						MailMessageIDHeader: normalizeMessageID(resolved.MessageID),
						MailAccountID:       resolved.AccountID,
					}
				} else {
					item = preparedTaskWaitingOn{
						Kind:                WaitingKindEmail,
						TargetID:            msg.ID,
						LastKnownLabel:      emailWaitingLabel(msg.Subject, msg.FromName, msg.FromAddress, ""),
						MailMessageIDHeader: normalizeMessageID(msg.MessageIDHeader),
						MailAccountID:       msg.MailAccountID,
					}
				}
			}
		}

		k := waitKey{kind: item.Kind, targetID: item.TargetID}
		if _, dup := seen[k]; dup {
			continue
		}
		if item.Kind == WaitingKindEmail && item.MailMessageIDHeader != "" {
			if _, dup := seenEmailMsgIDs[item.MailMessageIDHeader]; dup {
				continue
			}
			seenEmailMsgIDs[item.MailMessageIDHeader] = struct{}{}
		}
		seen[k] = struct{}{}
		prepared = append(prepared, item)
	}

	// Enforce acyclic dependency graph: if any target (directly or transitively)
	// waits on selfTaskID, adding selfTaskID -> target forms a cycle.
	if selfTaskID != "" && len(taskTargets) > 0 {
		edges, err := q.ListWorkspaceTaskWaitingEdges(ctx, workspaceID)
		if err != nil {
			return nil, fmt.Errorf("tasks: load waiting edges for cycle check: %w", err)
		}
		adj := make(map[string][]string, len(edges))
		for _, e := range edges {
			if e.TaskID == selfTaskID {
				continue
			}
			adj[e.TaskID] = append(adj[e.TaskID], e.TargetID)
		}
		visited := make(map[string]struct{}, len(taskTargets))
		queue := make([]string, 0, len(taskTargets))
		for _, tid := range taskTargets {
			if tid == selfTaskID {
				return nil, ErrDependencyCycle
			}
			if _, ok := visited[tid]; !ok {
				visited[tid] = struct{}{}
				queue = append(queue, tid)
			}
		}
		for len(queue) > 0 {
			curr := queue[0]
			queue = queue[1:]
			for _, next := range adj[curr] {
				if next == selfTaskID {
					return nil, ErrDependencyCycle
				}
				if _, ok := visited[next]; !ok {
					visited[next] = struct{}{}
					queue = append(queue, next)
				}
			}
		}
	}

	return prepared, nil
}

func replaceTaskWaitingOnTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, taskID string,
	prepared []preparedTaskWaitingOn,
	nowStr string,
) error {
	if err := q.DeleteTaskWaitingOnByTask(ctx, sqlcgen.DeleteTaskWaitingOnByTaskParams{
		WorkspaceID: workspaceID,
		TaskID:      taskID,
	}); err != nil {
		return fmt.Errorf("tasks: clear waiting_on: %w", err)
	}
	for i, item := range prepared {
		if err := q.InsertTaskWaitingOn(ctx, sqlcgen.InsertTaskWaitingOnParams{
			WorkspaceID:         workspaceID,
			TaskID:              taskID,
			Kind:                item.Kind,
			TargetID:            item.TargetID,
			Position:            int64(i),
			LastKnownLabel:      item.LastKnownLabel,
			MailMessageIDHeader: item.MailMessageIDHeader,
			MailAccountID:       item.MailAccountID,
			CreatedAt:           nowStr,
			UpdatedAt:           nowStr,
		}); err != nil {
			return fmt.Errorf("tasks: insert waiting_on: %w", err)
		}
	}
	return nil
}

// attachTaskWaitingOnTx batch-loads and resolves Waiting On blockers onto all
// target TaskResources and any embedded Subtasks.
func (s *Service) attachTaskWaitingOnTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	targets ...*TaskResource,
) error {
	if !s.taskWaitingEnabled || len(targets) == 0 {
		return nil
	}

	var all []*TaskResource
	var collect func(list []*TaskResource)
	collect = func(list []*TaskResource) {
		for _, t := range list {
			if t == nil {
				continue
			}
			all = append(all, t)
			if len(t.Subtasks) > 0 {
				subPtrs := make([]*TaskResource, len(t.Subtasks))
				for i := range t.Subtasks {
					subPtrs[i] = &t.Subtasks[i]
				}
				collect(subPtrs)
			}
		}
	}
	collect(targets)
	if len(all) == 0 {
		return nil
	}

	idSet := make(map[string]struct{}, len(all))
	ids := make([]string, 0, len(all))
	for _, t := range all {
		if _, ok := idSet[t.ID]; !ok {
			idSet[t.ID] = struct{}{}
			ids = append(ids, t.ID)
		}
	}
	idsJSON, err := json.Marshal(ids)
	if err != nil {
		return fmt.Errorf("tasks: marshal waiting_on task ids: %w", err)
	}
	rows, err := q.ListTaskWaitingOnByTaskIDs(ctx, sqlcgen.ListTaskWaitingOnByTaskIDsParams{
		TaskIdsJson: string(idsJSON),
		WorkspaceID: workspaceID,
	})
	if err != nil {
		return fmt.Errorf("tasks: batch load waiting_on: %w", err)
	}
	if len(rows) == 0 {
		for _, t := range all {
			t.WaitingOn = nil
			t.IsBlocked = false
		}
		return nil
	}

	// Collect unique target Task, Contact, and Email IDs for batch resolution (zero N+1 queries).
	var taskTargetIDs, contactTargetIDs, emailTargetIDs []string
	seenTasks := make(map[string]struct{})
	seenContacts := make(map[string]struct{})
	seenEmails := make(map[string]struct{})
	rowsByTask := make(map[string][]sqlcgen.TaskWaitingOn, len(all))
	for _, r := range rows {
		rowsByTask[r.TaskID] = append(rowsByTask[r.TaskID], r)
		switch r.Kind {
		case WaitingKindTask:
			if _, ok := seenTasks[r.TargetID]; !ok {
				seenTasks[r.TargetID] = struct{}{}
				taskTargetIDs = append(taskTargetIDs, r.TargetID)
			}
		case WaitingKindContact:
			if _, ok := seenContacts[r.TargetID]; !ok {
				seenContacts[r.TargetID] = struct{}{}
				contactTargetIDs = append(contactTargetIDs, r.TargetID)
			}
		case WaitingKindEmail:
			if _, ok := seenEmails[r.TargetID]; !ok {
				seenEmails[r.TargetID] = struct{}{}
				emailTargetIDs = append(emailTargetIDs, r.TargetID)
			}
		}
	}

	tasksByID := make(map[string]sqlcgen.Task, len(taskTargetIDs))
	if len(taskTargetIDs) > 0 {
		raw, err := json.Marshal(taskTargetIDs)
		if err != nil {
			return fmt.Errorf("tasks: marshal waiting target task ids: %w", err)
		}
		loaded, err := q.ListTasksByIDsInWorkspace(ctx, sqlcgen.ListTasksByIDsInWorkspaceParams{
			TaskIdsJson: string(raw),
			WorkspaceID: workspaceID,
		})
		if err != nil {
			return fmt.Errorf("tasks: load waiting target tasks: %w", err)
		}
		for _, tr := range loaded {
			tasksByID[tr.ID] = tr
		}
	}

	contactsByID := make(map[string]sqlcgen.ListContactsByIDsInWorkspaceRow, len(contactTargetIDs))
	if len(contactTargetIDs) > 0 {
		raw, err := json.Marshal(contactTargetIDs)
		if err != nil {
			return fmt.Errorf("tasks: marshal waiting target contact ids: %w", err)
		}
		loaded, err := q.ListContactsByIDsInWorkspace(ctx, sqlcgen.ListContactsByIDsInWorkspaceParams{
			ContactIdsJson: string(raw),
			WorkspaceID:    workspaceID,
		})
		if err != nil {
			return fmt.Errorf("tasks: load waiting target contacts: %w", err)
		}
		for _, cr := range loaded {
			contactsByID[cr.ID] = cr
		}
	}

	emailsByID := make(map[string]sqlcgen.ListWaitingMailMessagesByIDsInWorkspaceRow, len(emailTargetIDs))
	emailCandidatesByMsgID := make(map[string][]sqlcgen.ListWaitingMailMessagesByMessageIDHeadersInWorkspaceRow)
	if len(emailTargetIDs) > 0 {
		raw, err := json.Marshal(emailTargetIDs)
		if err != nil {
			return fmt.Errorf("tasks: marshal waiting target email ids: %w", err)
		}
		loaded, err := q.ListWaitingMailMessagesByIDsInWorkspace(ctx, sqlcgen.ListWaitingMailMessagesByIDsInWorkspaceParams{
			WorkspaceID:    workspaceID,
			MessageIdsJson: string(raw),
		})
		if err != nil {
			return fmt.Errorf("tasks: load waiting target emails: %w", err)
		}
		for _, er := range loaded {
			emailsByID[er.ID] = er
		}

		// Collect fallback Message-IDs for any email blocker whose stored msg_ ID
		// moved, disappeared, or now sits in a Trash-role folder.
		var fallbackMsgIDs []string
		seenFallbackMsgIDs := make(map[string]struct{})
		for _, r := range rows {
			if r.Kind != WaitingKindEmail {
				continue
			}
			direct, ok := emailsByID[r.TargetID]
			if ok && direct.FolderRole != "trash" {
				continue
			}
			msgID := normalizeMessageID(r.MailMessageIDHeader)
			if msgID == "" && ok {
				msgID = normalizeMessageID(direct.MessageIDHeader)
			}
			if msgID == "" {
				continue
			}
			if _, dup := seenFallbackMsgIDs[msgID]; !dup {
				seenFallbackMsgIDs[msgID] = struct{}{}
				fallbackMsgIDs = append(fallbackMsgIDs, msgID)
			}
		}
		if len(fallbackMsgIDs) > 0 {
			rawMsgIDs, err := json.Marshal(fallbackMsgIDs)
			if err != nil {
				return fmt.Errorf("tasks: marshal waiting target email message_ids: %w", err)
			}
			candidates, err := q.ListWaitingMailMessagesByMessageIDHeadersInWorkspace(ctx, sqlcgen.ListWaitingMailMessagesByMessageIDHeadersInWorkspaceParams{
				WorkspaceID:          workspaceID,
				MessageIDHeadersJson: string(rawMsgIDs),
			})
			if err != nil {
				return fmt.Errorf("tasks: load waiting target emails by message_id: %w", err)
			}
			for _, cand := range candidates {
				key := normalizeMessageID(cand.MessageIDHeader)
				if key == "" {
					continue
				}
				emailCandidatesByMsgID[key] = append(emailCandidatesByMsgID[key], cand)
			}
		}
	}

	for _, t := range all {
		taskRows := rowsByTask[t.ID]
		if len(taskRows) == 0 {
			t.WaitingOn = nil
			t.IsBlocked = false
			continue
		}
		resolved := make([]TaskWaitingOnResource, 0, len(taskRows))
		for _, r := range taskRows {
			switch r.Kind {
			case WaitingKindTask:
				if target, ok := tasksByID[r.TargetID]; ok {
					ref := FormatRef(target.TaskNumber)
					status := WaitingStatusLive
					if target.DeletedAt.Valid || target.ArchivedAt.Valid {
						status = WaitingStatusDeleted
					}
					resolved = append(resolved, TaskWaitingOnResource{
						Kind:     WaitingKindTask,
						TargetID: r.TargetID,
						Status:   status,
						Label:    firstNonEmpty(target.Title, r.LastKnownLabel, ref),
						TaskRef:  &ref,
					})
				} else {
					resolved = append(resolved, TaskWaitingOnResource{
						Kind:     WaitingKindTask,
						TargetID: r.TargetID,
						Status:   WaitingStatusDeleted,
						Label:    firstNonEmpty(r.LastKnownLabel, r.TargetID),
					})
				}
			case WaitingKindContact:
				if c, ok := contactsByID[r.TargetID]; ok {
					resolved = append(resolved, TaskWaitingOnResource{
						Kind:     WaitingKindContact,
						TargetID: r.TargetID,
						Status:   WaitingStatusLive,
						Label:    firstNonEmpty(contactDisplayTitle(c.FirstName, c.LastName, c.Organization, c.Card), r.LastKnownLabel, r.TargetID),
					})
				} else {
					resolved = append(resolved, TaskWaitingOnResource{
						Kind:     WaitingKindContact,
						TargetID: r.TargetID,
						Status:   WaitingStatusDeleted,
						Label:    firstNonEmpty(r.LastKnownLabel, "Deleted contact"),
					})
				}
			case WaitingKindTag:
				resolved = append(resolved, TaskWaitingOnResource{
					Kind:     WaitingKindTag,
					TargetID: r.TargetID,
					Status:   WaitingStatusLive,
					Label:    r.TargetID,
				})
			case WaitingKindText:
				resolved = append(resolved, TaskWaitingOnResource{
					Kind:     WaitingKindText,
					TargetID: r.TargetID,
					Status:   WaitingStatusLive,
					Label:    firstNonEmpty(r.LastKnownLabel, r.TargetID),
				})
			case WaitingKindEmail:
				direct, hasDirect := emailsByID[r.TargetID]
				if hasDirect && direct.FolderRole != "trash" {
					resolved = append(resolved, TaskWaitingOnResource{
						Kind:      WaitingKindEmail,
						TargetID:  direct.ID,
						Status:    WaitingStatusLive,
						Label:     emailWaitingLabel(direct.Subject, direct.FromName, direct.FromAddress, r.LastKnownLabel),
						ThreadID:  strPtrOrNil(direct.ThreadID),
						AccountID: strPtrOrNil(direct.MailAccountID),
						FolderID:  strPtrOrNil(direct.FolderID),
					})
					continue
				}
				msgID := normalizeMessageID(r.MailMessageIDHeader)
				if msgID == "" && hasDirect {
					msgID = normalizeMessageID(direct.MessageIDHeader)
				}
				if candidates := emailCandidatesByMsgID[msgID]; len(candidates) > 0 {
					best := pickBestWaitingMailCopy(candidates, r.MailAccountID)
					if best.FolderRole != "trash" {
						resolved = append(resolved, TaskWaitingOnResource{
							Kind:      WaitingKindEmail,
							TargetID:  best.ID,
							Status:    WaitingStatusLive,
							Label:     emailWaitingLabel(best.Subject, best.FromName, best.FromAddress, r.LastKnownLabel),
							ThreadID:  strPtrOrNil(best.ThreadID),
							AccountID: strPtrOrNil(best.MailAccountID),
							FolderID:  strPtrOrNil(best.FolderID),
						})
						continue
					}
					label := firstNonEmpty(r.LastKnownLabel, best.Subject, emailSenderDisplay(best.FromName, best.FromAddress), "Deleted email")
					acctID := firstNonEmpty(best.MailAccountID, r.MailAccountID)
					if hasDirect {
						label = firstNonEmpty(r.LastKnownLabel, direct.Subject, emailSenderDisplay(direct.FromName, direct.FromAddress), "Deleted email")
						acctID = firstNonEmpty(direct.MailAccountID, r.MailAccountID)
					}
					resolved = append(resolved, TaskWaitingOnResource{
						Kind:      WaitingKindEmail,
						TargetID:  r.TargetID,
						Status:    WaitingStatusDeleted,
						Label:     label,
						AccountID: strPtrOrNil(acctID),
					})
					continue
				}
				if hasDirect {
					resolved = append(resolved, TaskWaitingOnResource{
						Kind:      WaitingKindEmail,
						TargetID:  r.TargetID,
						Status:    WaitingStatusDeleted,
						Label:     firstNonEmpty(r.LastKnownLabel, direct.Subject, emailSenderDisplay(direct.FromName, direct.FromAddress), "Deleted email"),
						AccountID: strPtrOrNil(firstNonEmpty(direct.MailAccountID, r.MailAccountID)),
					})
					continue
				}
				resolved = append(resolved, TaskWaitingOnResource{
					Kind:      WaitingKindEmail,
					TargetID:  r.TargetID,
					Status:    WaitingStatusDeleted,
					Label:     firstNonEmpty(r.LastKnownLabel, "Deleted email"),
					AccountID: strPtrOrNil(r.MailAccountID),
				})
			}
		}
		t.WaitingOn = resolved
		t.IsBlocked = len(resolved) > 0
	}
	return nil
}

// loadTaskSearchWaitingOnTx formats a Task's Waiting On blockers for tasks_fts.waiting_on
// (ADR-0010, Story 77): plain-text and Contact Waiting On text only (never linked
// item titles or blocking Task T- refs so searching a T- ref stays focused on that task).
func (s *Service) loadTaskSearchWaitingOnTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, taskID string) (string, error) {
	if !s.taskWaitingEnabled {
		return "", nil
	}
	rows, err := q.ListTaskWaitingOnByTask(ctx, sqlcgen.ListTaskWaitingOnByTaskParams{
		WorkspaceID: workspaceID,
		TaskID:      taskID,
	})
	if err != nil {
		return "", fmt.Errorf("tasks: load waiting_on for search index: %w", err)
	}
	if len(rows) == 0 {
		return "", nil
	}
	parts := make([]string, 0, len(rows))
	for _, r := range rows {
		switch r.Kind {
		case WaitingKindText:
			if v := strings.TrimSpace(firstNonEmpty(r.LastKnownLabel, r.TargetID)); v != "" {
				parts = append(parts, v)
			}
		case WaitingKindContact:
			label := r.LastKnownLabel
			if c, cErr := q.GetTaskLinkContactByID(ctx, sqlcgen.GetTaskLinkContactByIDParams{
				WorkspaceID: workspaceID,
				ID:          r.TargetID,
			}); cErr == nil {
				label = firstNonEmpty(contactDisplayTitle(c.FirstName, c.LastName, c.Organization, c.Card), label)
			}
			if v := strings.TrimSpace(label); v != "" {
				parts = append(parts, v)
			}
		}
	}
	return strings.Join(parts, " "), nil
}

// clearWaitingOnBlockedByTasksTx removes all Task-kind Waiting On rows pointing
// at any task in blockerTaskIDs (called on completion or permanent purge),
// bumping versions, refreshing tasks_fts, and emitting workspace_changes + SSE
// for every newly unblocked task. Returns the bumped task rows keyed by ID so
// callers can refresh their own response row if a self-cascaded task was touched.
func (s *Service) clearWaitingOnBlockedByTasksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, nowStr string,
	blockerTaskIDs ...string,
) (map[string]sqlcgen.Task, error) {
	if !s.taskWaitingEnabled || len(blockerTaskIDs) == 0 {
		return nil, nil
	}

	seenBlockers := make(map[string]struct{}, len(blockerTaskIDs))
	affectedSet := make(map[string]struct{})
	for _, bid := range blockerTaskIDs {
		bid = strings.TrimSpace(bid)
		if bid == "" {
			continue
		}
		if _, dup := seenBlockers[bid]; dup {
			continue
		}
		seenBlockers[bid] = struct{}{}

		waiters, err := q.ListTaskIDsWaitingOnTask(ctx, sqlcgen.ListTaskIDsWaitingOnTaskParams{
			WorkspaceID: workspaceID,
			TargetID:    bid,
		})
		if err != nil {
			return nil, fmt.Errorf("tasks: list tasks waiting on %s: %w", bid, err)
		}
		if len(waiters) == 0 {
			continue
		}
		if _, err := q.DeleteTaskWaitingOnByTarget(ctx, sqlcgen.DeleteTaskWaitingOnByTargetParams{
			WorkspaceID: workspaceID,
			Kind:        WaitingKindTask,
			TargetID:    bid,
		}); err != nil {
			return nil, fmt.Errorf("tasks: clear waiting_on for blocker %s: %w", bid, err)
		}
		for _, wid := range waiters {
			affectedSet[wid] = struct{}{}
		}
	}

	if len(affectedSet) == 0 {
		return nil, nil
	}
	return s.refreshWaitingTasksTx(ctx, q, workspaceID, nowStr, affectedSet)
}

// notifyWaitingTasksForBlockersTx bumps version, refreshes tasks_fts, and emits
// workspace_changes + SSE for every task waiting on any blocker in blockerTaskIDs
// (called when a blocking Task moves to Trash/Archive or is restored/unarchived).
func (s *Service) notifyWaitingTasksForBlockersTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, nowStr string,
	blockerTaskIDs ...string,
) (map[string]sqlcgen.Task, error) {
	if !s.taskWaitingEnabled || len(blockerTaskIDs) == 0 {
		return nil, nil
	}

	seenBlockers := make(map[string]struct{}, len(blockerTaskIDs))
	affectedSet := make(map[string]struct{})
	for _, bid := range blockerTaskIDs {
		bid = strings.TrimSpace(bid)
		if bid == "" {
			continue
		}
		if _, dup := seenBlockers[bid]; dup {
			continue
		}
		seenBlockers[bid] = struct{}{}

		waiters, err := q.ListTaskIDsWaitingOnTask(ctx, sqlcgen.ListTaskIDsWaitingOnTaskParams{
			WorkspaceID: workspaceID,
			TargetID:    bid,
		})
		if err != nil {
			return nil, fmt.Errorf("tasks: list tasks waiting on %s: %w", bid, err)
		}
		for _, wid := range waiters {
			affectedSet[wid] = struct{}{}
		}
	}
	if len(affectedSet) == 0 {
		return nil, nil
	}
	return s.refreshWaitingTasksTx(ctx, q, workspaceID, nowStr, affectedSet)
}

// onContactUpsertWaitingTx keeps last_known_label and tasks_fts in sync when a
// Contact that tasks are Waiting On is renamed, without bumping tasks when the
// Contact's display name did not change.
func (s *Service) onContactUpsertWaitingTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	row sqlcgen.Contact,
	nowStr string,
) error {
	if !s.taskWaitingEnabled {
		return nil
	}
	displayName := strings.TrimSpace(contactDisplayTitle(row.FirstName, row.LastName, row.Organization, row.Card))
	if displayName == "" {
		return nil
	}
	taskIDs, err := q.UpdateTaskWaitingOnLabelIfChanged(ctx, sqlcgen.UpdateTaskWaitingOnLabelIfChangedParams{
		NewLabel:    displayName,
		UpdatedAt:   nowStr,
		WorkspaceID: row.WorkspaceID,
		Kind:        WaitingKindContact,
		TargetID:    row.ID,
	})
	if err != nil {
		return fmt.Errorf("tasks: update waiting_on contact label on upsert: %w", err)
	}
	if len(taskIDs) == 0 {
		return nil
	}
	affected := make(map[string]struct{}, len(taskIDs))
	for _, wid := range taskIDs {
		affected[wid] = struct{}{}
	}
	_, err = s.refreshWaitingTasksTx(ctx, q, row.WorkspaceID, nowStr, affected)
	return err
}

// onContactDeleteWaitingTx snapshots the deleted Contact's latest display name
// into task_waiting_on.last_known_label and refreshes waiting tasks so open
// clients flip to the greyed deleted-contact chip immediately via SSE (Story 76).
func (s *Service) onContactDeleteWaitingTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	row sqlcgen.Contact,
	nowStr string,
) error {
	if !s.taskWaitingEnabled {
		return nil
	}
	waiters, err := q.ListTaskIDsWaitingOnContact(ctx, sqlcgen.ListTaskIDsWaitingOnContactParams{
		WorkspaceID: row.WorkspaceID,
		TargetID:    row.ID,
	})
	if err != nil {
		return fmt.Errorf("tasks: list tasks waiting on deleted contact: %w", err)
	}
	if len(waiters) == 0 {
		return nil
	}
	displayName := strings.TrimSpace(contactDisplayTitle(row.FirstName, row.LastName, row.Organization, row.Card))
	if displayName != "" {
		if _, err := q.UpdateTaskWaitingOnLabelByTarget(ctx, sqlcgen.UpdateTaskWaitingOnLabelByTargetParams{
			LastKnownLabel: displayName,
			UpdatedAt:      nowStr,
			WorkspaceID:    row.WorkspaceID,
			Kind:           WaitingKindContact,
			TargetID:       row.ID,
		}); err != nil {
			return fmt.Errorf("tasks: snapshot deleted contact waiting_on label: %w", err)
		}
	}
	affected := make(map[string]struct{}, len(waiters))
	for _, wid := range waiters {
		affected[wid] = struct{}{}
	}
	_, err = s.refreshWaitingTasksTx(ctx, q, row.WorkspaceID, nowStr, affected)
	return err
}

// onContactsMergedWaitingTx rebinds Contact-kind Waiting On rows from merged
// duplicates onto the surviving Contact (deduplicating when a task already waits
// on the survivor) and refreshes affected tasks.
func (s *Service) onContactsMergedWaitingTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	survivor sqlcgen.Contact,
	duplicates []sqlcgen.Contact,
	nowStr string,
) error {
	if !s.taskWaitingEnabled || len(duplicates) == 0 {
		return nil
	}
	survivorLabel := strings.TrimSpace(contactDisplayTitle(survivor.FirstName, survivor.LastName, survivor.Organization, survivor.Card))
	affected := make(map[string]struct{})
	for _, dup := range duplicates {
		if dup.ID == "" || dup.ID == survivor.ID {
			continue
		}
		waiters, err := q.ListTaskIDsWaitingOnContact(ctx, sqlcgen.ListTaskIDsWaitingOnContactParams{
			WorkspaceID: survivor.WorkspaceID,
			TargetID:    dup.ID,
		})
		if err != nil {
			return fmt.Errorf("tasks: list waiting tasks for merged duplicate contact: %w", err)
		}
		if len(waiters) == 0 {
			continue
		}
		if _, err := q.DeleteDuplicateContactWaitingOnMerge(ctx, sqlcgen.DeleteDuplicateContactWaitingOnMergeParams{
			WorkspaceID: survivor.WorkspaceID,
			DuplicateID: dup.ID,
			SurvivorID:  survivor.ID,
		}); err != nil {
			return fmt.Errorf("tasks: deduplicate merged contact waiting_on: %w", err)
		}
		if _, err := q.RebindContactWaitingOnMerge(ctx, sqlcgen.RebindContactWaitingOnMergeParams{
			SurvivorID:    survivor.ID,
			SurvivorLabel: survivorLabel,
			UpdatedAt:     nowStr,
			WorkspaceID:   survivor.WorkspaceID,
			DuplicateID:   dup.ID,
		}); err != nil {
			return fmt.Errorf("tasks: rebind merged contact waiting_on: %w", err)
		}
		for _, wid := range waiters {
			affected[wid] = struct{}{}
		}
	}
	if len(affected) == 0 {
		return nil
	}
	_, err := s.refreshWaitingTasksTx(ctx, q, survivor.WorkspaceID, nowStr, affected)
	return err
}

func (s *Service) refreshWaitingTasksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, nowStr string,
	affectedSet map[string]struct{},
) (map[string]sqlcgen.Task, error) {
	affected := make([]string, 0, len(affectedSet))
	for wid := range affectedSet {
		affected = append(affected, wid)
	}
	slices.Sort(affected)

	touchedByID := make(map[string]sqlcgen.Task, len(affected))
	for _, wid := range affected {
		touched, err := q.TouchTaskRow(ctx, sqlcgen.TouchTaskRowParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          wid,
		})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("tasks: bump version on waiting task %s: %w", wid, err)
		}
		if err := s.indexTaskTx(ctx, q, touched); err != nil {
			return nil, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, touched.ID, touched.ParentID.String, TaskETag(touched.ID, touched.Version), wsync.OpUpsert); err != nil {
			return nil, err
		}
		touchedByID[touched.ID] = touched
	}
	return touchedByID, nil
}

// DismissDeletedBlockerTx dismisses one named deleted Task blocker (or all
// deleted Task blockers when params.TargetID is empty) from a waiting Task
// inside the caller's write transaction, refreshing tasks_fts and emitting
// workspace_changes + SSE.
func (s *Service) DismissDeletedBlockerTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, idOrRef string,
	params DismissDeletedBlockerParams,
) (TaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if err := checkETag(params.IfMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return TaskResource{}, err
	}
	if !s.taskWaitingEnabled {
		res, err := taskResourceFromRow(row)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
		return res, nil
	}

	existing, err := q.ListTaskWaitingOnByTask(ctx, sqlcgen.ListTaskWaitingOnByTaskParams{
		WorkspaceID: workspaceID,
		TaskID:      row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: list waiting_on for dismiss: %w", err)
	}

	toDelete := make([]string, 0, len(existing))
	rawTarget := strings.TrimSpace(params.TargetID)
	if rawTarget != "" {
		// Accept either the stored tsk_ ID or a T- reference.
		resolvedTargetID := rawTarget
		if tRow, tErr := resolveTaskTx(ctx, q, workspaceID, rawTarget); tErr == nil {
			resolvedTargetID = tRow.ID
		}
		var matched *sqlcgen.TaskWaitingOn
		for i := range existing {
			if existing[i].Kind == WaitingKindTask && (existing[i].TargetID == resolvedTargetID || existing[i].TargetID == rawTarget) {
				matched = &existing[i]
				break
			}
		}
		if matched == nil {
			return TaskResource{}, ErrNotFound
		}
		targetRow, tErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          matched.TargetID,
		})
		if tErr == nil && !targetRow.DeletedAt.Valid && !targetRow.ArchivedAt.Valid {
			return TaskResource{}, fmt.Errorf("%w: blocker task is still active", ErrValidation)
		}
		if tErr != nil && !errors.Is(tErr, sql.ErrNoRows) {
			return TaskResource{}, tErr
		}
		toDelete = append(toDelete, matched.TargetID)
	} else {
		for _, w := range existing {
			if w.Kind != WaitingKindTask {
				continue
			}
			targetRow, tErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
				WorkspaceID: workspaceID,
				ID:          w.TargetID,
			})
			if errors.Is(tErr, sql.ErrNoRows) || (tErr == nil && (targetRow.DeletedAt.Valid || targetRow.ArchivedAt.Valid)) {
				toDelete = append(toDelete, w.TargetID)
			} else if tErr != nil {
				return TaskResource{}, tErr
			}
		}
	}

	updated := row
	if len(toDelete) > 0 {
		for _, tid := range toDelete {
			if _, err := q.DeleteTaskWaitingOnOne(ctx, sqlcgen.DeleteTaskWaitingOnOneParams{
				WorkspaceID: workspaceID,
				TaskID:      row.ID,
				Kind:        WaitingKindTask,
				TargetID:    tid,
			}); err != nil {
				return TaskResource{}, fmt.Errorf("tasks: dismiss deleted blocker: %w", err)
			}
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		updated, err = q.TouchTaskRow(ctx, sqlcgen.TouchTaskRowParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          row.ID,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: bump version after dismiss deleted blocker: %w", err)
		}
		if err := s.indexTaskTx(ctx, q, updated); err != nil {
			return TaskResource{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
			return TaskResource{}, err
		}
	}

	out, err := taskResourceFromRow(updated)
	if err != nil {
		return TaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return TaskResource{}, err
	}
	return out, nil
}
