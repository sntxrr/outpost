package tasks

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	LinkKindEmail   = "email"
	LinkKindEvent   = "event"
	LinkKindNote    = "note"
	LinkKindFile    = "file"
	LinkKindContact = "contact"
	LinkKindTask    = "task"

	LinkStatusLive    = "live"
	LinkStatusInTrash = "in_trash"
	LinkStatusDeleted = "deleted"

	maxTaskLinksPerTask = 100
)

// TaskLinkInput specifies a structured cross-Pillar link when creating or updating a Task.
type TaskLinkInput struct {
	Kind     string `json:"kind" enum:"email,event,note,file,contact,task" doc:"Target Pillar kind (email, event, note, file, contact, or task)."`
	TargetID string `json:"target_id" minLength:"1" maxLength:"64" doc:"Target resource ID (msg_, evt_, itm_, cnt_, or tsk_/T- ref)."`
}

// TaskLinkResource is the public JSON representation of a resolved cross-Pillar link on a Task.
type TaskLinkResource struct {
	Kind       string  `json:"kind" enum:"email,event,note,file,contact,task" doc:"Target Pillar kind."`
	TargetID   string  `json:"target_id" doc:"Current resolved target ID (or last stored target ID when deleted)."`
	Status     string  `json:"status" enum:"live,in_trash,deleted" doc:"Live resolution status of the target (live, in_trash, or deleted)."`
	Title      string  `json:"title" doc:"Current live title (or last-known title snapshot when in Trash or deleted)."`
	Sender     *string `json:"sender,omitempty" doc:"Email sender display name or address snapshot (email links only)."`
	Date       *string `json:"date,omitempty" doc:"Email sent/received RFC3339 date snapshot (email links only)."`
	MessageID  *string `json:"message_id,omitempty" doc:"Normalized RFC Message-ID header without angle brackets (email links only, when present)."`
	ThreadID   *string `json:"thread_id,omitempty" doc:"Resolved email conversation/thread ID for navigation (live or in_trash email links)."`
	AccountID  *string `json:"account_id,omitempty" doc:"Resolved or stored Mail Account ID (email links)."`
	FolderID   *string `json:"folder_id,omitempty" doc:"Resolved Mail Folder ID (live or in_trash email links)."`
	CalendarID *string `json:"calendar_id,omitempty" doc:"Resolved Calendar ID for navigation (live event links)."`
	EventUID   *string `json:"event_uid,omitempty" doc:"iCalendar UID (event links only, when present)."`
	TaskRef    *string `json:"task_ref,omitempty" doc:"Formatted T- reference when kind is task."`
	RelPath    *string `json:"rel_path,omitempty" doc:"Resolved Drive relative path (live note or file links)."`
}

// LinkedTasksResult is the response payload of GET /api/v1/tasks/linked.
type LinkedTasksResult struct {
	Items []TaskResource `json:"items" doc:"Active (non-archived, non-trashed) Tasks linked to the target item in the authenticated Workspace."`
}

// ResolveTaskLinkParams identifies the link to re-resolve and heal on a Task.
type ResolveTaskLinkParams struct {
	Kind     string
	TargetID string
}

// ResolveTaskLinkResult is the response payload of POST /api/v1/tasks/{id}/resolve-link.
type ResolveTaskLinkResult struct {
	Link   TaskLinkResource `json:"link" doc:"Resolved link with current status, target_id, title, and navigation metadata."`
	Healed bool             `json:"healed" doc:"True when the stored link row was updated to point at a moved or re-added copy."`
}

type preparedTaskLink struct {
	TargetKind       string
	TargetID         string
	LastKnownTitle   string
	MessageIDHeader  string
	MailAccountID    string
	LastKnownSender  string
	LastKnownDate    string
	CalendarEventUID string
}

func validateLinkKind(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case LinkKindEmail:
		return LinkKindEmail, nil
	case LinkKindEvent:
		return LinkKindEvent, nil
	case LinkKindNote:
		return LinkKindNote, nil
	case LinkKindFile:
		return LinkKindFile, nil
	case LinkKindContact:
		return LinkKindContact, nil
	case LinkKindTask:
		return LinkKindTask, nil
	default:
		return "", fmt.Errorf("%w: invalid link kind %q", ErrValidation, raw)
	}
}

func normalizeMessageID(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "<")
	s = strings.TrimSuffix(s, ">")
	return strings.TrimSpace(s)
}

func emailSenderDisplay(fromName, fromAddress string) string {
	if name := strings.TrimSpace(fromName); name != "" {
		return name
	}
	return strings.TrimSpace(fromAddress)
}

func contactDisplayTitle(firstName, lastName, organization, card string) string {
	if fn := strings.TrimSpace(contacts.FormattedName(card)); fn != "" {
		return fn
	}
	if full := strings.TrimSpace(strings.TrimSpace(firstName) + " " + strings.TrimSpace(lastName)); full != "" {
		return full
	}
	return strings.TrimSpace(organization)
}

func stripMarkdownExt(name string) string {
	if len(name) > 3 && strings.EqualFold(name[len(name)-3:], ".md") {
		return name[:len(name)-3]
	}
	return name
}

func isDriveItemTrashed(relPath string, inDriveTrash int64) bool {
	return inDriveTrash != 0 || relPath == ".trash" || strings.HasPrefix(relPath, ".trash/")
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func strPtrOrNil(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

func linksInputParam(links []TaskLinkInput) *[]TaskLinkInput {
	if links == nil {
		return nil
	}
	return &links
}

// pickBestMailCopy orders candidate mail_messages sharing a Workspace + Message-ID:
//  1. Non-Trash folder copies ahead of Trash-role folder copies
//  2. Preferred mail_account_id as a tie-breaker only
//  3. Non-Spam folder copies ahead of Spam-role folder copies
//  4. Newest received_at, then newest id
func pickBestMailCopy(rows []sqlcgen.FindTaskLinkMailMessagesByMessageIDRow, preferredAccountID string) sqlcgen.FindTaskLinkMailMessagesByMessageIDRow {
	best := rows[0]
	for _, cand := range rows[1:] {
		if compareMailCopy(cand, best, preferredAccountID) < 0 {
			best = cand
		}
	}
	return best
}

func compareMailCopy(a, b sqlcgen.FindTaskLinkMailMessagesByMessageIDRow, preferredAccountID string) int {
	return compareMailCopyFields(
		a.FolderRole, a.MailAccountID, a.ReceivedAt, a.ID,
		b.FolderRole, b.MailAccountID, b.ReceivedAt, b.ID,
		preferredAccountID,
	)
}

func compareMailCopyFields(
	aFolderRole, aAccountID, aReceivedAt, aID string,
	bFolderRole, bAccountID, bReceivedAt, bID string,
	preferredAccountID string,
) int {
	aTrash := 0
	if aFolderRole == "trash" {
		aTrash = 1
	}
	bTrash := 0
	if bFolderRole == "trash" {
		bTrash = 1
	}
	if c := cmp.Compare(aTrash, bTrash); c != 0 {
		return c
	}
	if preferredAccountID != "" {
		aPref := 1
		if aAccountID == preferredAccountID {
			aPref = 0
		}
		bPref := 1
		if bAccountID == preferredAccountID {
			bPref = 0
		}
		if c := cmp.Compare(aPref, bPref); c != 0 {
			return c
		}
	}
	aSpam := 0
	if aFolderRole == "spam" {
		aSpam = 1
	}
	bSpam := 0
	if bFolderRole == "spam" {
		bSpam = 1
	}
	if c := cmp.Compare(aSpam, bSpam); c != 0 {
		return c
	}
	if c := cmp.Compare(bReceivedAt, aReceivedAt); c != 0 {
		return c
	}
	return cmp.Compare(bID, aID)
}

// prepareTaskLinksTx validates a whole-list set of incoming TaskLinkInput entries
// against the caller's Workspace. On update (existing != nil), links already present
// on this Task whose targets are now deleted or trashed retain their saved snapshots;
// any newly added link must exist in the caller's Workspace (foreign or missing IDs
// return ErrNotFound).
func prepareTaskLinksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, selfTaskID string,
	inputs []TaskLinkInput,
	existing []sqlcgen.TaskLink,
) ([]preparedTaskLink, error) {
	if len(inputs) > maxTaskLinksPerTask {
		return nil, fmt.Errorf("%w: at most %d links per task are allowed", ErrValidation, maxTaskLinksPerTask)
	}
	type linkKey struct {
		kind     string
		targetID string
	}
	existingByStored := make(map[linkKey]sqlcgen.TaskLink, len(existing))
	for _, row := range existing {
		existingByStored[linkKey{kind: row.TargetKind, targetID: row.TargetID}] = row
	}

	seen := make(map[linkKey]struct{}, len(inputs))
	prepared := make([]preparedTaskLink, 0, len(inputs))

	for _, in := range inputs {
		kind, err := validateLinkKind(in.Kind)
		if err != nil {
			return nil, err
		}
		rawID := strings.TrimSpace(in.TargetID)
		if rawID == "" {
			return nil, fmt.Errorf("%w: link target_id is required", ErrValidation)
		}

		existingRow, hasExisting := existingByStored[linkKey{kind: kind, targetID: rawID}]
		item, err := buildPreparedTaskLinkTx(ctx, q, workspaceID, selfTaskID, kind, rawID, existingRow, hasExisting)
		if err != nil {
			return nil, err
		}

		canonical := linkKey{kind: item.TargetKind, targetID: item.TargetID}
		if _, dup := seen[canonical]; dup {
			continue
		}
		seen[canonical] = struct{}{}
		prepared = append(prepared, item)
	}
	return prepared, nil
}

func buildPreparedTaskLinkTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, selfTaskID, kind, targetID string,
	existing sqlcgen.TaskLink,
	hasExisting bool,
) (preparedTaskLink, error) {
	switch kind {
	case LinkKindEmail:
		msg, err := q.GetTaskLinkMailMessageByID(ctx, sqlcgen.GetTaskLinkMailMessageByIDParams{
			WorkspaceID: workspaceID,
			ID:          targetID,
		})
		if err == nil {
			return preparedTaskLink{
				TargetKind:      LinkKindEmail,
				TargetID:        msg.ID,
				LastKnownTitle:  strings.TrimSpace(msg.Subject),
				MessageIDHeader: normalizeMessageID(msg.MessageIDHeader),
				MailAccountID:   msg.MailAccountID,
				LastKnownSender: emailSenderDisplay(msg.FromName, msg.FromAddress),
				LastKnownDate:   firstNonEmpty(msg.SentAt, msg.ReceivedAt),
			}, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return preparedTaskLink{}, err
		}
		if hasExisting {
			// Existing link whose stored msg_ ID moved or was deleted: try Message-ID fallback,
			// otherwise preserve the existing snapshot.
			if msgID := normalizeMessageID(existing.MessageIDHeader); msgID != "" {
				candidates, fErr := q.FindTaskLinkMailMessagesByMessageID(ctx, sqlcgen.FindTaskLinkMailMessagesByMessageIDParams{
					WorkspaceID:     workspaceID,
					MessageIDHeader: msgID,
				})
				if fErr != nil {
					return preparedTaskLink{}, fErr
				}
				if len(candidates) > 0 {
					best := pickBestMailCopy(candidates, existing.MailAccountID)
					return preparedTaskLink{
						TargetKind:      LinkKindEmail,
						TargetID:        best.ID,
						LastKnownTitle:  firstNonEmpty(best.Subject, existing.LastKnownTitle),
						MessageIDHeader: firstNonEmpty(normalizeMessageID(best.MessageIDHeader), msgID),
						MailAccountID:   best.MailAccountID,
						LastKnownSender: firstNonEmpty(emailSenderDisplay(best.FromName, best.FromAddress), existing.LastKnownSender),
						LastKnownDate:   firstNonEmpty(best.SentAt, best.ReceivedAt, existing.LastKnownDate),
					}, nil
				}
			}
			return preparedFromExisting(existing), nil
		}
		return preparedTaskLink{}, ErrNotFound

	case LinkKindEvent:
		evt, err := q.GetTaskLinkCalendarEventByID(ctx, sqlcgen.GetTaskLinkCalendarEventByIDParams{
			WorkspaceID: workspaceID,
			ID:          targetID,
		})
		if err == nil {
			return preparedTaskLink{
				TargetKind:       LinkKindEvent,
				TargetID:         evt.ID,
				LastKnownTitle:   strings.TrimSpace(evt.Summary),
				CalendarEventUID: strings.TrimSpace(evt.Uid),
			}, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return preparedTaskLink{}, err
		}
		if hasExisting {
			if uid := strings.TrimSpace(existing.CalendarEventUid); uid != "" {
				candidates, fErr := q.FindTaskLinkCalendarEventsByUID(ctx, sqlcgen.FindTaskLinkCalendarEventsByUIDParams{
					WorkspaceID: workspaceID,
					Uid:         uid,
				})
				if fErr != nil {
					return preparedTaskLink{}, fErr
				}
				if len(candidates) > 0 {
					best := candidates[0]
					return preparedTaskLink{
						TargetKind:       LinkKindEvent,
						TargetID:         best.ID,
						LastKnownTitle:   firstNonEmpty(best.Summary, existing.LastKnownTitle),
						CalendarEventUID: firstNonEmpty(best.Uid, uid),
					}, nil
				}
			}
			return preparedFromExisting(existing), nil
		}
		return preparedTaskLink{}, ErrNotFound

	case LinkKindNote, LinkKindFile:
		item, err := q.GetTaskLinkDriveItemByID(ctx, sqlcgen.GetTaskLinkDriveItemByIDParams{
			WorkspaceID: workspaceID,
			ID:          targetID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && item.MissingSince > 0) {
			if hasExisting {
				return preparedFromExisting(existing), nil
			}
			return preparedTaskLink{}, ErrNotFound
		}
		if err != nil {
			return preparedTaskLink{}, err
		}
		trashed := isDriveItemTrashed(item.RelPath, item.InDriveTrash)
		if !hasExisting && (item.Classification != "visible" || item.RelPath == ".trash") {
			return preparedTaskLink{}, ErrNotFound
		}
		if kind == LinkKindNote {
			isMD := strings.HasSuffix(strings.ToLower(item.Name), ".md") ||
				(trashed && strings.HasSuffix(strings.ToLower(item.TrashOriginalPath), ".md"))
			if !hasExisting && (item.Kind != "file" || (item.IsEligibleNote == 0 && !isMD)) {
				return preparedTaskLink{}, fmt.Errorf("%w: target %q is not a note", ErrValidation, targetID)
			}
			var title string
			if trashed {
				title = firstNonEmpty(existing.LastKnownTitle, stripMarkdownExt(path.Base(item.TrashOriginalPath)))
			} else {
				title = firstNonEmpty(item.NoteTitle, stripMarkdownExt(item.Name), existing.LastKnownTitle)
			}
			return preparedTaskLink{
				TargetKind:     LinkKindNote,
				TargetID:       item.ID,
				LastKnownTitle: title,
			}, nil
		}
		if !hasExisting && item.Kind != "file" {
			return preparedTaskLink{}, fmt.Errorf("%w: target %q is not a file", ErrValidation, targetID)
		}
		var title string
		if trashed {
			title = firstNonEmpty(existing.LastKnownTitle, path.Base(item.TrashOriginalPath))
		} else {
			title = firstNonEmpty(item.Name, existing.LastKnownTitle)
		}
		return preparedTaskLink{
			TargetKind:     LinkKindFile,
			TargetID:       item.ID,
			LastKnownTitle: title,
		}, nil

	case LinkKindContact:
		contact, err := q.GetTaskLinkContactByID(ctx, sqlcgen.GetTaskLinkContactByIDParams{
			WorkspaceID: workspaceID,
			ID:          targetID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			if hasExisting {
				return preparedFromExisting(existing), nil
			}
			return preparedTaskLink{}, ErrNotFound
		}
		if err != nil {
			return preparedTaskLink{}, err
		}
		return preparedTaskLink{
			TargetKind:     LinkKindContact,
			TargetID:       contact.ID,
			LastKnownTitle: firstNonEmpty(contactDisplayTitle(contact.FirstName, contact.LastName, contact.Organization, contact.Card), existing.LastKnownTitle),
		}, nil

	case LinkKindTask:
		targetTask, err := resolveTaskTx(ctx, q, workspaceID, targetID)
		if errors.Is(err, ErrNotFound) {
			if hasExisting {
				return preparedFromExisting(existing), nil
			}
			return preparedTaskLink{}, ErrNotFound
		}
		if err != nil {
			return preparedTaskLink{}, err
		}
		if selfTaskID != "" && targetTask.ID == selfTaskID {
			return preparedTaskLink{}, fmt.Errorf("%w: task cannot link to itself", ErrValidation)
		}
		if !hasExisting && targetTask.DeletedAt.Valid {
			return preparedTaskLink{}, ErrNotFound
		}
		return preparedTaskLink{
			TargetKind:     LinkKindTask,
			TargetID:       targetTask.ID,
			LastKnownTitle: firstNonEmpty(targetTask.Title, existing.LastKnownTitle),
		}, nil
	}

	return preparedTaskLink{}, fmt.Errorf("%w: unsupported link kind %q", ErrValidation, kind)
}

func preparedFromExisting(row sqlcgen.TaskLink) preparedTaskLink {
	return preparedTaskLink{
		TargetKind:       row.TargetKind,
		TargetID:         row.TargetID,
		LastKnownTitle:   row.LastKnownTitle,
		MessageIDHeader:  row.MessageIDHeader,
		MailAccountID:    row.MailAccountID,
		LastKnownSender:  row.LastKnownSender,
		LastKnownDate:    row.LastKnownDate,
		CalendarEventUID: row.CalendarEventUid,
	}
}

func replaceTaskLinksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, taskID string,
	prepared []preparedTaskLink,
	nowStr string,
) error {
	if err := q.DeleteTaskLinksByTask(ctx, sqlcgen.DeleteTaskLinksByTaskParams{
		WorkspaceID: workspaceID,
		TaskID:      taskID,
	}); err != nil {
		return fmt.Errorf("tasks: clear task links: %w", err)
	}
	for i, item := range prepared {
		if err := q.InsertTaskLink(ctx, sqlcgen.InsertTaskLinkParams{
			WorkspaceID:      workspaceID,
			TaskID:           taskID,
			TargetKind:       item.TargetKind,
			TargetID:         item.TargetID,
			Position:         int64(i),
			LastKnownTitle:   item.LastKnownTitle,
			MessageIDHeader:  item.MessageIDHeader,
			MailAccountID:    item.MailAccountID,
			LastKnownSender:  item.LastKnownSender,
			LastKnownDate:    item.LastKnownDate,
			CalendarEventUid: item.CalendarEventUID,
			CreatedAt:        nowStr,
			UpdatedAt:        nowStr,
		}); err != nil {
			return fmt.Errorf("tasks: insert task link: %w", err)
		}
	}
	return nil
}

// resolveTaskLinkRowTx resolves a single stored task_links row against live
// Pillar tables in workspaceID, implementing Message-ID survival for emails,
// UID survival + deterministic tie-breaking for events, and In Trash / Deleted
// states for all six Pillar kinds.
func resolveTaskLinkRowTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.TaskLink, trashCutoff string) (TaskLinkResource, error) {
	switch row.TargetKind {
	case LinkKindEmail:
		return resolveEmailLinkTx(ctx, q, workspaceID, row)
	case LinkKindEvent:
		return resolveEventLinkTx(ctx, q, workspaceID, row)
	case LinkKindNote, LinkKindFile:
		return resolveDriveLinkTx(ctx, q, workspaceID, row)
	case LinkKindContact:
		return resolveContactLinkTx(ctx, q, workspaceID, row)
	case LinkKindTask:
		return resolveTaskTargetLinkTx(ctx, q, workspaceID, row, trashCutoff)
	default:
		return TaskLinkResource{
			Kind:     row.TargetKind,
			TargetID: row.TargetID,
			Status:   LinkStatusDeleted,
			Title:    row.LastKnownTitle,
		}, nil
	}
}

type resolvedMailTarget struct {
	Found      bool
	InTrash    bool
	ID         string
	AccountID  string
	FolderID   string
	ThreadID   string
	MessageID  string
	Subject    string
	FromName   string
	FromAddr   string
	SentAt     string
	ReceivedAt string
	FolderRole string
}

func mailTargetFromByIDRow(msg sqlcgen.GetTaskLinkMailMessageByIDRow, inTrash bool) resolvedMailTarget {
	return resolvedMailTarget{
		Found:      true,
		InTrash:    inTrash,
		ID:         msg.ID,
		AccountID:  msg.MailAccountID,
		FolderID:   msg.FolderID,
		ThreadID:   msg.ThreadID,
		MessageID:  msg.MessageIDHeader,
		Subject:    msg.Subject,
		FromName:   msg.FromName,
		FromAddr:   msg.FromAddress,
		SentAt:     msg.SentAt,
		ReceivedAt: msg.ReceivedAt,
		FolderRole: msg.FolderRole,
	}
}

func mailTargetFromCandidateRow(cand sqlcgen.FindTaskLinkMailMessagesByMessageIDRow, inTrash bool) resolvedMailTarget {
	return resolvedMailTarget{
		Found:      true,
		InTrash:    inTrash,
		ID:         cand.ID,
		AccountID:  cand.MailAccountID,
		FolderID:   cand.FolderID,
		ThreadID:   cand.ThreadID,
		MessageID:  cand.MessageIDHeader,
		Subject:    cand.Subject,
		FromName:   cand.FromName,
		FromAddr:   cand.FromAddress,
		SentAt:     cand.SentAt,
		ReceivedAt: cand.ReceivedAt,
		FolderRole: cand.FolderRole,
	}
}

// resolveMailTargetTx resolves an email target inside workspaceID by ID first
// (unless skipDirectLookup is true, e.g. after a missing local draft) and then
// falls back to Workspace-wide Message-ID matching via pickBestMailCopy.
func resolveMailTargetTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID, fallbackMsgID, preferredAccountID string,
	skipDirectLookup bool,
) (resolvedMailTarget, error) {
	var (
		stored             sqlcgen.GetTaskLinkMailMessageByIDRow
		storedFoundInTrash bool
	)
	if !skipDirectLookup {
		msg, err := q.GetTaskLinkMailMessageByID(ctx, sqlcgen.GetTaskLinkMailMessageByIDParams{
			WorkspaceID: workspaceID,
			ID:          targetID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return resolvedMailTarget{}, err
		}
		if err == nil && msg.FolderRole != "trash" {
			return mailTargetFromByIDRow(msg, false), nil
		}
		if err == nil {
			stored = msg
			storedFoundInTrash = true
		}
	}

	// Stored msg_ ID is either gone, skipped, or currently in a Trash-role folder.
	// Look across the whole Workspace by Message-ID (preferredAccountID is tie-breaker only).
	msgID := normalizeMessageID(fallbackMsgID)
	if storedFoundInTrash && msgID == "" {
		msgID = normalizeMessageID(stored.MessageIDHeader)
	}
	if msgID != "" {
		candidates, fErr := q.FindTaskLinkMailMessagesByMessageID(ctx, sqlcgen.FindTaskLinkMailMessagesByMessageIDParams{
			WorkspaceID:     workspaceID,
			MessageIDHeader: msgID,
		})
		if fErr != nil {
			return resolvedMailTarget{}, fErr
		}
		if len(candidates) > 0 {
			best := pickBestMailCopy(candidates, preferredAccountID)
			if best.FolderRole == "trash" {
				// Non-Trash sorts strictly ahead of Trash, so every remaining copy sits in Trash.
				if storedFoundInTrash {
					return mailTargetFromByIDRow(stored, true), nil
				}
				return mailTargetFromCandidateRow(best, true), nil
			}
			return mailTargetFromCandidateRow(best, false), nil
		}
	}

	if storedFoundInTrash {
		return mailTargetFromByIDRow(stored, true), nil
	}
	return resolvedMailTarget{}, nil
}

type resolvedEventTarget struct {
	Found      bool
	ID         string
	CalendarID string
	UID        string
	Summary    string
	StartsAt   string
	Recurring  bool
}

func resolveEventTargetTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID, fallbackUID string,
) (resolvedEventTarget, error) {
	evt, err := q.GetTaskLinkCalendarEventByID(ctx, sqlcgen.GetTaskLinkCalendarEventByIDParams{
		WorkspaceID: workspaceID,
		ID:          targetID,
	})
	if err == nil {
		return resolvedEventTarget{
			Found:      true,
			ID:         evt.ID,
			CalendarID: evt.CalendarID,
			UID:        evt.Uid,
			Summary:    evt.Summary,
			StartsAt:   evt.StartsAt,
			Recurring:  evt.Recurring,
		}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return resolvedEventTarget{}, err
	}

	if uid := strings.TrimSpace(fallbackUID); uid != "" {
		candidates, fErr := q.FindTaskLinkCalendarEventsByUID(ctx, sqlcgen.FindTaskLinkCalendarEventsByUIDParams{
			WorkspaceID: workspaceID,
			Uid:         uid,
		})
		if fErr != nil {
			return resolvedEventTarget{}, fErr
		}
		if len(candidates) > 0 {
			best := candidates[0]
			return resolvedEventTarget{
				Found:      true,
				ID:         best.ID,
				CalendarID: best.CalendarID,
				UID:        best.Uid,
				Summary:    best.Summary,
				StartsAt:   best.StartsAt,
				Recurring:  best.Recurring,
			}, nil
		}
	}
	return resolvedEventTarget{}, nil
}

type resolvedDriveTarget struct {
	Found   bool
	Trashed bool
	Item    sqlcgen.GetTaskLinkDriveItemByIDRow
}

func resolveDriveTargetTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID string,
) (resolvedDriveTarget, error) {
	item, err := q.GetTaskLinkDriveItemByID(ctx, sqlcgen.GetTaskLinkDriveItemByIDParams{
		WorkspaceID: workspaceID,
		ID:          targetID,
	})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && item.MissingSince > 0) {
		return resolvedDriveTarget{}, nil
	}
	if err != nil {
		return resolvedDriveTarget{}, err
	}
	return resolvedDriveTarget{
		Found:   true,
		Trashed: isDriveItemTrashed(item.RelPath, item.InDriveTrash),
		Item:    item,
	}, nil
}

func trashedDriveItemBaseName(kind, trashOriginalPath string) string {
	if trashOriginalPath == "" {
		return ""
	}
	base := path.Base(trashOriginalPath)
	if kind == LinkKindNote {
		return stripMarkdownExt(base)
	}
	return base
}

type resolvedContactTarget struct {
	Found bool
	ID    string
	Title string
}

func resolveContactTargetTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID string,
) (resolvedContactTarget, error) {
	contact, err := q.GetTaskLinkContactByID(ctx, sqlcgen.GetTaskLinkContactByIDParams{
		WorkspaceID: workspaceID,
		ID:          targetID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return resolvedContactTarget{}, nil
	}
	if err != nil {
		return resolvedContactTarget{}, err
	}
	return resolvedContactTarget{
		Found: true,
		ID:    contact.ID,
		Title: contactDisplayTitle(contact.FirstName, contact.LastName, contact.Organization, contact.Card),
	}, nil
}

type resolvedTaskTarget struct {
	Found     bool
	Trashed   bool
	Archived  bool
	ID        string
	Title     string
	Ref       string
	ParentRef string
}

func resolveTaskTargetTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID string,
	lookupParentRef bool,
	trashCutoff string,
) (resolvedTaskTarget, error) {
	target, err := resolveTaskTx(ctx, q, workspaceID, targetID)
	if errors.Is(err, ErrNotFound) {
		return resolvedTaskTarget{}, nil
	}
	if err != nil {
		return resolvedTaskTarget{}, err
	}
	if isTrashExpired(target.DeletedAt, trashCutoff) {
		return resolvedTaskTarget{}, nil
	}

	var parentRef string
	if lookupParentRef && target.ParentID.Valid && target.ParentID.String != "" {
		if parent, pErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          target.ParentID.String,
		}); pErr == nil && !isTrashExpired(parent.DeletedAt, trashCutoff) {
			parentRef = FormatRef(parent.TaskNumber)
		}
	}
	return resolvedTaskTarget{
		Found:     true,
		Trashed:   target.DeletedAt.Valid,
		Archived:  target.ArchivedAt.Valid,
		ID:        target.ID,
		Title:     target.Title,
		Ref:       FormatRef(target.TaskNumber),
		ParentRef: parentRef,
	}, nil
}

func resolveEmailLinkTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.TaskLink) (TaskLinkResource, error) {
	resolved, err := resolveMailTargetTx(ctx, q, workspaceID, row.TargetID, row.MessageIDHeader, row.MailAccountID, false)
	if err != nil {
		return TaskLinkResource{}, err
	}
	if !resolved.Found {
		return TaskLinkResource{
			Kind:      LinkKindEmail,
			TargetID:  row.TargetID,
			Status:    LinkStatusDeleted,
			Title:     row.LastKnownTitle,
			Sender:    strPtrOrNil(row.LastKnownSender),
			Date:      strPtrOrNil(row.LastKnownDate),
			MessageID: strPtrOrNil(row.MessageIDHeader),
			AccountID: strPtrOrNil(row.MailAccountID),
		}, nil
	}
	status := LinkStatusLive
	if resolved.InTrash {
		status = LinkStatusInTrash
	}
	return mailLinkFromMessage(resolved, status, row), nil
}

func mailLinkFromMessage(msg resolvedMailTarget, status string, stored sqlcgen.TaskLink) TaskLinkResource {
	title := firstNonEmpty(msg.Subject, stored.LastKnownTitle)
	sender := firstNonEmpty(emailSenderDisplay(msg.FromName, msg.FromAddr), stored.LastKnownSender)
	date := firstNonEmpty(msg.SentAt, msg.ReceivedAt, stored.LastKnownDate)
	normMsgID := firstNonEmpty(normalizeMessageID(msg.MessageID), normalizeMessageID(stored.MessageIDHeader))
	return TaskLinkResource{
		Kind:      LinkKindEmail,
		TargetID:  msg.ID,
		Status:    status,
		Title:     title,
		Sender:    strPtrOrNil(sender),
		Date:      strPtrOrNil(date),
		MessageID: strPtrOrNil(normMsgID),
		ThreadID:  strPtrOrNil(msg.ThreadID),
		AccountID: strPtrOrNil(msg.AccountID),
		FolderID:  strPtrOrNil(msg.FolderID),
	}
}

func resolveEventLinkTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.TaskLink) (TaskLinkResource, error) {
	resolved, err := resolveEventTargetTx(ctx, q, workspaceID, row.TargetID, row.CalendarEventUid)
	if err != nil {
		return TaskLinkResource{}, err
	}
	if !resolved.Found {
		return TaskLinkResource{
			Kind:     LinkKindEvent,
			TargetID: row.TargetID,
			Status:   LinkStatusDeleted,
			Title:    row.LastKnownTitle,
			EventUID: strPtrOrNil(row.CalendarEventUid),
		}, nil
	}
	calID := resolved.CalendarID
	return TaskLinkResource{
		Kind:       LinkKindEvent,
		TargetID:   resolved.ID,
		Status:     LinkStatusLive,
		Title:      firstNonEmpty(resolved.Summary, row.LastKnownTitle),
		CalendarID: &calID,
		EventUID:   strPtrOrNil(firstNonEmpty(resolved.UID, row.CalendarEventUid)),
	}, nil
}

func resolveDriveLinkTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.TaskLink) (TaskLinkResource, error) {
	resolved, err := resolveDriveTargetTx(ctx, q, workspaceID, row.TargetID)
	if err != nil {
		return TaskLinkResource{}, err
	}
	if !resolved.Found {
		return TaskLinkResource{
			Kind:     row.TargetKind,
			TargetID: row.TargetID,
			Status:   LinkStatusDeleted,
			Title:    row.LastKnownTitle,
		}, nil
	}
	item := resolved.Item
	if resolved.Trashed {
		fallbackName := trashedDriveItemBaseName(row.TargetKind, item.TrashOriginalPath)
		return TaskLinkResource{
			Kind:     row.TargetKind,
			TargetID: item.ID,
			Status:   LinkStatusInTrash,
			Title:    firstNonEmpty(row.LastKnownTitle, fallbackName),
		}, nil
	}

	var title string
	if row.TargetKind == LinkKindNote {
		title = firstNonEmpty(item.NoteTitle, stripMarkdownExt(item.Name), row.LastKnownTitle)
	} else {
		title = firstNonEmpty(item.Name, row.LastKnownTitle)
	}
	relPath := item.RelPath
	return TaskLinkResource{
		Kind:     row.TargetKind,
		TargetID: item.ID,
		Status:   LinkStatusLive,
		Title:    title,
		RelPath:  &relPath,
	}, nil
}

func resolveContactLinkTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.TaskLink) (TaskLinkResource, error) {
	resolved, err := resolveContactTargetTx(ctx, q, workspaceID, row.TargetID)
	if err != nil {
		return TaskLinkResource{}, err
	}
	if !resolved.Found {
		return TaskLinkResource{
			Kind:     LinkKindContact,
			TargetID: row.TargetID,
			Status:   LinkStatusDeleted,
			Title:    row.LastKnownTitle,
		}, nil
	}
	return TaskLinkResource{
		Kind:     LinkKindContact,
		TargetID: resolved.ID,
		Status:   LinkStatusLive,
		Title:    firstNonEmpty(resolved.Title, row.LastKnownTitle),
	}, nil
}

func resolveTaskTargetLinkTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.TaskLink, trashCutoff string) (TaskLinkResource, error) {
	resolved, err := resolveTaskTargetTx(ctx, q, workspaceID, row.TargetID, false, trashCutoff)
	if err != nil {
		return TaskLinkResource{}, err
	}
	if !resolved.Found {
		return TaskLinkResource{
			Kind:     LinkKindTask,
			TargetID: row.TargetID,
			Status:   LinkStatusDeleted,
			Title:    row.LastKnownTitle,
		}, nil
	}
	status := LinkStatusLive
	if resolved.Trashed {
		status = LinkStatusInTrash
	}
	ref := resolved.Ref
	return TaskLinkResource{
		Kind:     LinkKindTask,
		TargetID: resolved.ID,
		Status:   status,
		Title:    firstNonEmpty(resolved.Title, row.LastKnownTitle),
		TaskRef:  &ref,
	}, nil
}

// attachTaskLinksTx batch-loads and resolves task_links for all provided TaskResource
// pointers (and their embedded Subtasks) in a single transaction.
func (s *Service) attachTaskLinksTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets ...*TaskResource) error {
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

	linkRows, err := q.ListTaskLinksByTaskIDs(ctx, sqlcgen.ListTaskLinksByTaskIDsParams{
		WorkspaceID: workspaceID,
		TaskIds:     ids,
	})
	if err != nil {
		return fmt.Errorf("tasks: list task links: %w", err)
	}
	if len(linkRows) == 0 {
		return nil
	}

	cutoff := s.trashCutoff()
	resolvedByTask := make(map[string][]TaskLinkResource)
	for _, lr := range linkRows {
		res, err := resolveTaskLinkRowTx(ctx, q, workspaceID, lr, cutoff)
		if err != nil {
			return err
		}
		resolvedByTask[lr.TaskID] = append(resolvedByTask[lr.TaskID], res)
	}
	for _, tr := range flat {
		if links := resolvedByTask[tr.ID]; len(links) > 0 {
			tr.Links = links
		}
	}
	return nil
}

// ListLinkedTasks performs reverse lookup for GET /api/v1/tasks/linked: verifies
// that (kind, targetID) belongs to workspaceID (returning ErrNotFound for foreign
// or missing targets), then returns all active (non-archived, non-trashed) Tasks
// linked to that item — resolving emails by Workspace + Message-ID and events by
// Workspace + UID so moved copies keep their linked-tasks list.
func (s *Service) ListLinkedTasks(ctx context.Context, workspaceID, rawKind, rawTargetID string) (LinkedTasksResult, error) {
	kind, err := validateLinkKind(rawKind)
	if err != nil {
		return LinkedTasksResult{}, err
	}
	targetID := strings.TrimSpace(rawTargetID)
	if targetID == "" {
		return LinkedTasksResult{}, fmt.Errorf("%w: target_id is required", ErrValidation)
	}

	out := LinkedTasksResult{Items: []TaskResource{}}
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var rows []sqlcgen.Task
		switch kind {
		case LinkKindEmail:
			msg, mErr := q.GetTaskLinkMailMessageByID(ctx, sqlcgen.GetTaskLinkMailMessageByIDParams{
				WorkspaceID: workspaceID,
				ID:          targetID,
			})
			if errors.Is(mErr, sql.ErrNoRows) {
				return ErrNotFound
			}
			if mErr != nil {
				return mErr
			}
			normMsgID := normalizeMessageID(msg.MessageIDHeader)
			rows, err = q.ListTasksLinkedToEmail(ctx, sqlcgen.ListTasksLinkedToEmailParams{
				WorkspaceID:     workspaceID,
				TargetID:        msg.ID,
				MessageIDHeader: normMsgID,
			})
			if err == nil && s.taskWaitingEnabled {
				waitingRows, wErr := q.ListTasksWaitingOnEmail(ctx, sqlcgen.ListTasksWaitingOnEmailParams{
					WorkspaceID:         workspaceID,
					TargetID:            msg.ID,
					MailMessageIDHeader: normMsgID,
				})
				if wErr != nil {
					err = wErr
				} else if len(waitingRows) > 0 {
					seen := make(map[string]struct{}, len(rows))
					for _, r := range rows {
						seen[r.ID] = struct{}{}
					}
					for _, wr := range waitingRows {
						if _, dup := seen[wr.ID]; !dup {
							seen[wr.ID] = struct{}{}
							rows = append(rows, wr)
						}
					}
				}
			}
		case LinkKindEvent:
			evt, eErr := q.GetTaskLinkCalendarEventByID(ctx, sqlcgen.GetTaskLinkCalendarEventByIDParams{
				WorkspaceID: workspaceID,
				ID:          targetID,
			})
			if errors.Is(eErr, sql.ErrNoRows) {
				return ErrNotFound
			}
			if eErr != nil {
				return eErr
			}
			rows, err = q.ListTasksLinkedToEvent(ctx, sqlcgen.ListTasksLinkedToEventParams{
				WorkspaceID:      workspaceID,
				TargetID:         evt.ID,
				CalendarEventUid: strings.TrimSpace(evt.Uid),
			})
		case LinkKindNote, LinkKindFile:
			item, dErr := q.GetTaskLinkDriveItemByID(ctx, sqlcgen.GetTaskLinkDriveItemByIDParams{
				WorkspaceID: workspaceID,
				ID:          targetID,
			})
			if errors.Is(dErr, sql.ErrNoRows) || (dErr == nil && (item.MissingSince > 0 || item.Classification != "visible")) {
				return ErrNotFound
			}
			if dErr != nil {
				return dErr
			}
			rows, err = q.ListTasksLinkedToDriveItem(ctx, sqlcgen.ListTasksLinkedToDriveItemParams{
				WorkspaceID: workspaceID,
				TargetID:    item.ID,
			})
		case LinkKindContact:
			contact, cErr := q.GetTaskLinkContactByID(ctx, sqlcgen.GetTaskLinkContactByIDParams{
				WorkspaceID: workspaceID,
				ID:          targetID,
			})
			if errors.Is(cErr, sql.ErrNoRows) {
				return ErrNotFound
			}
			if cErr != nil {
				return cErr
			}
			rows, err = q.ListTasksLinkedToTarget(ctx, sqlcgen.ListTasksLinkedToTargetParams{
				WorkspaceID: workspaceID,
				TargetKind:  LinkKindContact,
				TargetID:    contact.ID,
			})
			if err == nil && s.taskWaitingEnabled {
				waitingRows, wErr := q.ListTasksWaitingOnContact(ctx, sqlcgen.ListTasksWaitingOnContactParams{
					WorkspaceID: workspaceID,
					TargetID:    contact.ID,
				})
				if wErr != nil {
					err = wErr
				} else if len(waitingRows) > 0 {
					seen := make(map[string]struct{}, len(rows))
					for _, r := range rows {
						seen[r.ID] = struct{}{}
					}
					for _, wr := range waitingRows {
						if _, dup := seen[wr.ID]; !dup {
							seen[wr.ID] = struct{}{}
							rows = append(rows, wr)
						}
					}
				}
			}
		case LinkKindTask:
			targetTask, tErr := resolveTaskTx(ctx, q, workspaceID, targetID)
			if tErr != nil {
				return tErr
			}
			if targetTask.DeletedAt.Valid {
				return ErrNotFound
			}
			rows, err = q.ListTasksLinkedToTarget(ctx, sqlcgen.ListTasksLinkedToTargetParams{
				WorkspaceID: workspaceID,
				TargetKind:  LinkKindTask,
				TargetID:    targetTask.ID,
			})
		}
		if err != nil {
			return fmt.Errorf("tasks: list linked tasks: %w", err)
		}

		items := make([]TaskResource, 0, len(rows))
		parentTitles := make(map[string]string)
		for _, r := range rows {
			res, convErr := taskResourceFromRow(r)
			if convErr != nil {
				return convErr
			}
			if r.ParentID.Valid {
				pid := r.ParentID.String
				title, cached := parentTitles[pid]
				if !cached {
					if parentRow, pErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
						WorkspaceID: workspaceID,
						ID:          pid,
					}); pErr == nil {
						title = parentRow.Title
					}
					parentTitles[pid] = title
				}
				if title != "" {
					pt := title
					res.ParentTitle = &pt
				}
			}
			items = append(items, res)
		}
		ptrs := make([]*TaskResource, len(items))
		for i := range items {
			ptrs[i] = &items[i]
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, ptrs...); err != nil {
			return err
		}
		out.Items = items
		return nil
	})
	return out, err
}

// ResolveTaskLinkTx re-resolves a single link on a Task inside the caller's
// write transaction and heals the stored target_id (and snapshot/account metadata)
// when an email moved across folders or accounts or a calendar event moved across
// calendars.
func (s *Service) ResolveTaskLinkTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, idOrRef string,
	params ResolveTaskLinkParams,
) (ResolveTaskLinkResult, error) {
	kind, err := validateLinkKind(params.Kind)
	if err != nil {
		return ResolveTaskLinkResult{}, err
	}
	targetID := strings.TrimSpace(params.TargetID)
	if targetID == "" {
		return ResolveTaskLinkResult{}, fmt.Errorf("%w: target_id is required", ErrValidation)
	}

	taskRow, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return ResolveTaskLinkResult{}, err
	}
	if taskRow.DeletedAt.Valid {
		return ResolveTaskLinkResult{}, ErrNotFound
	}

	lookupTargetID := targetID
	if kind == LinkKindTask {
		if resolvedTarget, tErr := resolveTaskTx(ctx, q, workspaceID, targetID); tErr == nil {
			lookupTargetID = resolvedTarget.ID
		}
	}

	var stored sqlcgen.TaskLink
	var resolved TaskLinkResource
	var found bool
	cutoff := s.trashCutoff()

	direct, gErr := q.GetTaskLink(ctx, sqlcgen.GetTaskLinkParams{
		WorkspaceID: workspaceID,
		TaskID:      taskRow.ID,
		TargetKind:  kind,
		TargetID:    lookupTargetID,
	})
	if gErr == nil {
		stored = direct
		resolved, err = resolveTaskLinkRowTx(ctx, q, workspaceID, stored, cutoff)
		if err != nil {
			return ResolveTaskLinkResult{}, err
		}
		found = true
	} else if !errors.Is(gErr, sql.ErrNoRows) {
		return ResolveTaskLinkResult{}, gErr
	} else {
		// Caller may pass the read-time resolved target_id while the DB still stores
		// the pre-move target_id; scan this Task's links of the requested kind.
		allLinks, lErr := q.ListTaskLinksByTask(ctx, sqlcgen.ListTaskLinksByTaskParams{
			WorkspaceID: workspaceID,
			TaskID:      taskRow.ID,
		})
		if lErr != nil {
			return ResolveTaskLinkResult{}, lErr
		}
		for _, cand := range allLinks {
			if cand.TargetKind != kind {
				continue
			}
			res, rErr := resolveTaskLinkRowTx(ctx, q, workspaceID, cand, cutoff)
			if rErr != nil {
				return ResolveTaskLinkResult{}, rErr
			}
			if res.TargetID == lookupTargetID || res.TargetID == targetID {
				stored = cand
				resolved = res
				found = true
				break
			}
		}
	}
	if !found {
		return ResolveTaskLinkResult{}, ErrNotFound
	}

	if resolved.Status == LinkStatusDeleted {
		return ResolveTaskLinkResult{Link: resolved, Healed: false}, nil
	}

	newAccountID := stored.MailAccountID
	if resolved.AccountID != nil {
		newAccountID = *resolved.AccountID
	}
	newSender := stored.LastKnownSender
	if resolved.Sender != nil {
		newSender = *resolved.Sender
	}
	newDate := stored.LastKnownDate
	if resolved.Date != nil {
		newDate = *resolved.Date
	}
	newMsgID := stored.MessageIDHeader
	if resolved.MessageID != nil {
		newMsgID = *resolved.MessageID
	}
	newEventUID := stored.CalendarEventUid
	if resolved.EventUID != nil {
		newEventUID = *resolved.EventUID
	}
	newTitle := stored.LastKnownTitle
	if resolved.Status == LinkStatusLive && resolved.Title != "" {
		newTitle = resolved.Title
	}

	targetMoved := resolved.TargetID != stored.TargetID
	accountChanged := kind == LinkKindEmail && newAccountID != "" && newAccountID != stored.MailAccountID
	healed := targetMoved || accountChanged
	snapshotChanged := newTitle != stored.LastKnownTitle ||
		newSender != stored.LastKnownSender ||
		newDate != stored.LastKnownDate ||
		newMsgID != stored.MessageIDHeader ||
		newEventUID != stored.CalendarEventUid

	if healed || snapshotChanged {
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if targetMoved {
			// If this Task already has a separate link row pointing at the healed target_id,
			// remove the stale pre-move row and refresh the surviving row instead of colliding
			// on PRIMARY KEY (task_id, target_kind, target_id).
			_, dupErr := q.GetTaskLink(ctx, sqlcgen.GetTaskLinkParams{
				WorkspaceID: workspaceID,
				TaskID:      taskRow.ID,
				TargetKind:  kind,
				TargetID:    resolved.TargetID,
			})
			if dupErr == nil {
				if err := q.DeleteTaskLink(ctx, sqlcgen.DeleteTaskLinkParams{
					WorkspaceID: workspaceID,
					TaskID:      taskRow.ID,
					TargetKind:  kind,
					TargetID:    stored.TargetID,
				}); err != nil {
					return ResolveTaskLinkResult{}, fmt.Errorf("tasks: deduplicate healed link: %w", err)
				}
				if err := q.UpdateTaskLinkResolved(ctx, sqlcgen.UpdateTaskLinkResolvedParams{
					NewTargetID:      resolved.TargetID,
					LastKnownTitle:   newTitle,
					MessageIDHeader:  newMsgID,
					MailAccountID:    newAccountID,
					LastKnownSender:  newSender,
					LastKnownDate:    newDate,
					CalendarEventUid: newEventUID,
					UpdatedAt:        nowStr,
					WorkspaceID:      workspaceID,
					TaskID:           taskRow.ID,
					TargetKind:       kind,
					OldTargetID:      resolved.TargetID,
				}); err != nil {
					return ResolveTaskLinkResult{}, fmt.Errorf("tasks: update deduplicated link: %w", err)
				}
			} else if !errors.Is(dupErr, sql.ErrNoRows) {
				return ResolveTaskLinkResult{}, dupErr
			} else {
				if err := q.UpdateTaskLinkResolved(ctx, sqlcgen.UpdateTaskLinkResolvedParams{
					NewTargetID:      resolved.TargetID,
					LastKnownTitle:   newTitle,
					MessageIDHeader:  newMsgID,
					MailAccountID:    newAccountID,
					LastKnownSender:  newSender,
					LastKnownDate:    newDate,
					CalendarEventUid: newEventUID,
					UpdatedAt:        nowStr,
					WorkspaceID:      workspaceID,
					TaskID:           taskRow.ID,
					TargetKind:       kind,
					OldTargetID:      stored.TargetID,
				}); err != nil {
					return ResolveTaskLinkResult{}, fmt.Errorf("tasks: heal task link: %w", err)
				}
			}
		} else {
			if err := q.UpdateTaskLinkResolved(ctx, sqlcgen.UpdateTaskLinkResolvedParams{
				NewTargetID:      stored.TargetID,
				LastKnownTitle:   newTitle,
				MessageIDHeader:  newMsgID,
				MailAccountID:    newAccountID,
				LastKnownSender:  newSender,
				LastKnownDate:    newDate,
				CalendarEventUid: newEventUID,
				UpdatedAt:        nowStr,
				WorkspaceID:      workspaceID,
				TaskID:           taskRow.ID,
				TargetKind:       kind,
				OldTargetID:      stored.TargetID,
			}); err != nil {
				return ResolveTaskLinkResult{}, fmt.Errorf("tasks: refresh task link: %w", err)
			}
		}

		if healed {
			touched, err := q.TouchTaskVersion(ctx, sqlcgen.TouchTaskVersionParams{
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ID:          taskRow.ID,
			})
			if err != nil {
				return ResolveTaskLinkResult{}, fmt.Errorf("tasks: bump version after link heal: %w", err)
			}
			if err := s.recordTaskChangeTx(ctx, q, workspaceID, touched.ID, touched.ParentID.String, TaskETag(touched.ID, touched.Version), wsync.OpUpsert); err != nil {
				return ResolveTaskLinkResult{}, err
			}
		}
	}

	return ResolveTaskLinkResult{
		Link:   resolved,
		Healed: healed,
	}, nil
}
