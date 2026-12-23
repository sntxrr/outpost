package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	ItemLinkStatusLive    = "live"
	ItemLinkStatusTrashed = "trashed"
	ItemLinkStatusDeleted = "deleted"

	itemLinkScheme = "outpost-item://"
)

// ResolveItemLinkParams identifies an Outpost Item Link (`outpost-item://...`)
// to resolve against live Workspace records.
type ResolveItemLinkParams struct {
	Kind         string
	TargetID     string
	FallbackKey  string
	RecurrenceID string
	Date         string
	// Now optionally supplies the reference clock for Trash retention cutoffs;
	// zero defaults to time.Now().UTC().
	Now time.Time
}

// ItemLinkResolution is the JSON response of POST /api/v1/notes/resolve-item-link,
// carrying live/trashed/deleted state, a durable canonical `outpost-item://` URI,
// and Pillar-specific route metadata for click-through navigation.
type ItemLinkResolution struct {
	Status       string `json:"status" enum:"live,trashed,deleted" doc:"Resolution status of the linked item (live, trashed, or deleted)."`
	Kind         string `json:"kind" enum:"contact,email,task,event,file,note" doc:"Target Pillar kind."`
	TargetID     string `json:"target_id" doc:"Resolved target resource ID (or requested target_id when deleted)."`
	Title        string `json:"title" doc:"Current display title of the resolved item, or empty when deleted."`
	CanonicalURI string `json:"canonical_uri" doc:"Durable outpost-item:// URI carrying healing metadata when available."`

	// Drive and Notes route metadata (file and note kinds).
	ParentID     string `json:"parent_id,omitempty" doc:"Parent Drive folder ID (empty for Workspace root)."`
	Hidden       bool   `json:"hidden,omitempty" doc:"True when the Drive item is hidden (dotfile or external tool directory)."`
	IsFolder     bool   `json:"is_folder,omitempty" doc:"True when the Drive item is a folder."`
	InNoteFolder bool   `json:"in_note_folder,omitempty" doc:"True when the Drive item is an eligible Note inside the Workspace Notes tree."`
	RelPath      string `json:"rel_path,omitempty" doc:"Resolved Workspace-relative Drive path when live."`

	// Mail route metadata (email kind).
	ThreadID  string `json:"thread_id,omitempty" doc:"Resolved Mail conversation/thread ID."`
	IsDraft   bool   `json:"is_draft,omitempty" doc:"True when the resolved email is a local draft or resides in a Drafts folder."`
	MessageID string `json:"message_id,omitempty" doc:"Normalized RFC Message-ID header without angle brackets."`
	AccountID string `json:"account_id,omitempty" doc:"Resolved Mail Account ID."`
	FolderID  string `json:"folder_id,omitempty" doc:"Resolved Mail Folder ID."`

	// Calendar route metadata (event kind).
	CalendarID   string `json:"calendar_id,omitempty" doc:"Resolved Calendar ID."`
	UID          string `json:"uid,omitempty" doc:"iCalendar UID of the event."`
	Date         string `json:"date,omitempty" doc:"Event or occurrence start civil date (YYYY-MM-DD)."`
	RecurrenceID string `json:"recurrence_id,omitempty" doc:"Occurrence RECURRENCE-ID when targeting a recurring instance."`

	// Tasks route metadata (task kind).
	Ref       string `json:"ref,omitempty" doc:"Formatted T- reference when kind is task."`
	ParentRef string `json:"parent_ref,omitempty" doc:"Formatted T- reference of the parent Task when target is a Subtask."`
	Archived  bool   `json:"archived,omitempty" doc:"True when the resolved Task is archived."`
}

// ResolveItemLink resolves a cross-Pillar `outpost-item://` link strictly inside
// workspaceID, reusing Tasks' Email Message-ID and Calendar UID healing logic.
// Missing or cross-Workspace targets return Status=deleted with no leaked metadata.
func ResolveItemLink(
	ctx context.Context,
	store *db.Store,
	workspaceID string,
	params ResolveItemLinkParams,
) (ItemLinkResolution, error) {
	if store == nil {
		return ItemLinkResolution{}, fmt.Errorf("tasks: store is unavailable")
	}
	kind, err := validateLinkKind(params.Kind)
	if err != nil {
		return ItemLinkResolution{}, err
	}
	targetID := strings.TrimSpace(params.TargetID)
	if targetID == "" {
		return ItemLinkResolution{}, fmt.Errorf("%w: target_id is required", ErrValidation)
	}
	fallbackKey := strings.TrimSpace(params.FallbackKey)
	recurrenceID := strings.TrimSpace(params.RecurrenceID)
	reqDate := validateCivilDate(strings.TrimSpace(params.Date))

	now := params.Now.UTC()
	if params.Now.IsZero() {
		now = time.Now().UTC()
	}

	var out ItemLinkResolution
	err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var rErr error
		switch kind {
		case LinkKindEmail:
			out, rErr = resolveItemLinkEmailTx(ctx, q, workspaceID, targetID, fallbackKey)
		case LinkKindEvent:
			out, rErr = resolveItemLinkEventTx(ctx, q, workspaceID, targetID, fallbackKey, recurrenceID, reqDate, now)
		case LinkKindFile, LinkKindNote:
			out, rErr = resolveItemLinkDriveTx(ctx, q, workspaceID, kind, targetID)
		case LinkKindContact:
			out, rErr = resolveItemLinkContactTx(ctx, q, workspaceID, targetID)
		case LinkKindTask:
			out, rErr = resolveItemLinkTaskTx(ctx, q, workspaceID, targetID, now)
		default:
			return fmt.Errorf("%w: unsupported link kind %q", ErrValidation, kind)
		}
		return rErr
	})
	return out, err
}

func validateCivilDate(raw string) string {
	if len(raw) != 10 {
		return ""
	}
	parsed, err := time.Parse("2006-01-02", raw)
	if err != nil || parsed.Format("2006-01-02") != raw {
		return ""
	}
	return raw
}

func formatItemLinkCanonicalURI(params ResolveItemLinkParams) string {
	base := itemLinkScheme + params.Kind + "/" + url.PathEscape(params.TargetID)
	var parts []string
	switch params.Kind {
	case LinkKindEmail:
		if mid := normalizeMessageID(params.FallbackKey); mid != "" {
			parts = append(parts, "mid="+url.QueryEscape(mid))
		}
	case LinkKindEvent:
		if uid := strings.TrimSpace(params.FallbackKey); uid != "" {
			parts = append(parts, "uid="+url.QueryEscape(uid))
		}
		if occ := strings.TrimSpace(params.RecurrenceID); occ != "" {
			parts = append(parts, "occ="+url.QueryEscape(occ))
		}
		if d := validateCivilDate(strings.TrimSpace(params.Date)); d != "" {
			parts = append(parts, "date="+url.QueryEscape(d))
		}
	}
	if len(parts) == 0 {
		return base
	}
	return base + "?" + strings.Join(parts, "&")
}

func deletedItemLinkResolution(params ResolveItemLinkParams) ItemLinkResolution {
	return ItemLinkResolution{
		Status:       ItemLinkStatusDeleted,
		Kind:         params.Kind,
		TargetID:     params.TargetID,
		Title:        "",
		CanonicalURI: formatItemLinkCanonicalURI(params),
	}
}

func resolveItemLinkEmailTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID, fallbackKey string,
) (ItemLinkResolution, error) {
	isDraftPrefix := strings.HasPrefix(targetID, "drf_")
	if isDraftPrefix {
		draft, err := q.GetItemLinkMailDraftByID(ctx, sqlcgen.GetItemLinkMailDraftByIDParams{
			WorkspaceID: workspaceID,
			ID:          targetID,
		})
		if err == nil {
			return ItemLinkResolution{
				Status:       ItemLinkStatusLive,
				Kind:         LinkKindEmail,
				TargetID:     draft.ID,
				Title:        strings.TrimSpace(draft.Subject),
				CanonicalURI: formatItemLinkCanonicalURI(ResolveItemLinkParams{Kind: LinkKindEmail, TargetID: draft.ID}),
				IsDraft:      true,
				AccountID:    draft.MailAccountID,
			}, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return ItemLinkResolution{}, err
		}
		// Draft was sent or deleted: fall through to Message-ID healing if fallbackKey was supplied.
	}

	resolved, err := resolveMailTargetTx(ctx, q, workspaceID, targetID, fallbackKey, "", isDraftPrefix)
	if err != nil {
		return ItemLinkResolution{}, err
	}
	if !resolved.Found {
		return deletedItemLinkResolution(ResolveItemLinkParams{
			Kind:        LinkKindEmail,
			TargetID:    targetID,
			FallbackKey: fallbackKey,
		}), nil
	}

	status := ItemLinkStatusLive
	if resolved.InTrash {
		status = ItemLinkStatusTrashed
	}
	return itemLinkFromMailMessage(resolved, status, fallbackKey), nil
}

func itemLinkFromMailMessage(msg resolvedMailTarget, status, fallbackMsgID string) ItemLinkResolution {
	normMsgID := firstNonEmpty(normalizeMessageID(msg.MessageID), normalizeMessageID(fallbackMsgID))
	return ItemLinkResolution{
		Status:   status,
		Kind:     LinkKindEmail,
		TargetID: msg.ID,
		Title:    strings.TrimSpace(msg.Subject),
		CanonicalURI: formatItemLinkCanonicalURI(ResolveItemLinkParams{
			Kind:        LinkKindEmail,
			TargetID:    msg.ID,
			FallbackKey: normMsgID,
		}),
		ThreadID:  msg.ThreadID,
		IsDraft:   msg.FolderRole == "drafts",
		MessageID: normMsgID,
		AccountID: msg.AccountID,
		FolderID:  msg.FolderID,
	}
}

const calendarTrashRetentionWindow = 30 * 24 * time.Hour

func resolveItemLinkEventTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID, fallbackKey, recurrenceID, reqDate string,
	now time.Time,
) (ItemLinkResolution, error) {
	resolved, err := resolveEventTargetTx(ctx, q, workspaceID, targetID, fallbackKey)
	if err != nil {
		return ItemLinkResolution{}, err
	}
	if resolved.Found {
		return itemLinkFromCalendarEvent(resolved, ItemLinkStatusLive, fallbackKey, recurrenceID, reqDate), nil
	}

	cutoff := db.FormatTime(now.UTC().Add(-calendarTrashRetentionWindow))
	if trashed, err := q.GetCalendarEventTrashByIDForLink(ctx, sqlcgen.GetCalendarEventTrashByIDForLinkParams{
		WorkspaceID: workspaceID,
		ID:          targetID,
		Cutoff:      cutoff,
	}); err == nil {
		return itemLinkFromCalendarEvent(resolvedEventTarget{
			Found:      true,
			ID:         trashed.ID,
			CalendarID: trashed.CalendarID.String,
			UID:        trashed.Uid,
			Summary:    trashed.Summary,
			StartsAt:   trashed.StartsAt,
			Recurring:  trashed.Recurring != 0,
		}, ItemLinkStatusTrashed, fallbackKey, recurrenceID, reqDate), nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return ItemLinkResolution{}, err
	}

	if fallbackKey != "" {
		if trashed, err := q.FindCalendarEventTrashByUIDForLink(ctx, sqlcgen.FindCalendarEventTrashByUIDForLinkParams{
			WorkspaceID: workspaceID,
			Uid:         fallbackKey,
			Cutoff:      cutoff,
		}); err == nil {
			return itemLinkFromCalendarEvent(resolvedEventTarget{
				Found:      true,
				ID:         trashed.ID,
				CalendarID: trashed.CalendarID.String,
				UID:        trashed.Uid,
				Summary:    trashed.Summary,
				StartsAt:   trashed.StartsAt,
				Recurring:  trashed.Recurring != 0,
			}, ItemLinkStatusTrashed, fallbackKey, recurrenceID, reqDate), nil
		} else if !errors.Is(err, sql.ErrNoRows) {
			return ItemLinkResolution{}, err
		}
	}

	return deletedItemLinkResolution(ResolveItemLinkParams{
		Kind:         LinkKindEvent,
		TargetID:     targetID,
		FallbackKey:  fallbackKey,
		RecurrenceID: recurrenceID,
		Date:         reqDate,
	}), nil
}

func itemLinkFromCalendarEvent(evt resolvedEventTarget, status, fallbackUID, recurrenceID, reqDate string) ItemLinkResolution {
	uid := firstNonEmpty(evt.UID, fallbackUID)
	effectiveRecID := ""
	if evt.Recurring && recurrenceID != "" {
		effectiveRecID = recurrenceID
	}
	var effectiveDate string
	var canonicalDate string
	if effectiveRecID != "" {
		effectiveDate = reqDate
		if effectiveDate == "" && len(effectiveRecID) >= 10 {
			effectiveDate = validateCivilDate(effectiveRecID[:10])
		}
		if effectiveDate == "" && len(evt.StartsAt) >= 10 {
			effectiveDate = validateCivilDate(evt.StartsAt[:10])
		}
		canonicalDate = effectiveDate
	} else if len(evt.StartsAt) >= 10 {
		// Non-recurring events (and series-level links without an occurrence) always
		// resolve to the event's current start day and omit date= from canonical_uri
		// so rescheduling the event never strands stored links on an old date.
		effectiveDate = validateCivilDate(evt.StartsAt[:10])
	}
	return ItemLinkResolution{
		Status:   status,
		Kind:     LinkKindEvent,
		TargetID: evt.ID,
		Title:    strings.TrimSpace(evt.Summary),
		CanonicalURI: formatItemLinkCanonicalURI(ResolveItemLinkParams{
			Kind:         LinkKindEvent,
			TargetID:     evt.ID,
			FallbackKey:  uid,
			RecurrenceID: effectiveRecID,
			Date:         canonicalDate,
		}),
		CalendarID:   evt.CalendarID,
		UID:          uid,
		Date:         effectiveDate,
		RecurrenceID: effectiveRecID,
	}
}

func resolveItemLinkDriveTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, kind, targetID string,
) (ItemLinkResolution, error) {
	resolved, err := resolveDriveTargetTx(ctx, q, workspaceID, targetID)
	if err != nil {
		return ItemLinkResolution{}, err
	}
	if !resolved.Found || resolved.Item.RelPath == ".trash" {
		return deletedItemLinkResolution(ResolveItemLinkParams{Kind: kind, TargetID: targetID}), nil
	}

	item := resolved.Item
	isFolder := item.Kind == "folder"
	inNoteFolder := item.IsEligibleNote != 0

	if resolved.Trashed {
		orig := trashedDriveItemBaseName(kind, item.TrashOriginalPath)
		var title string
		if kind == LinkKindNote {
			title = firstNonEmpty(orig, stripMarkdownExt(item.Name), item.Name)
		} else {
			title = firstNonEmpty(orig, item.Name)
		}
		return ItemLinkResolution{
			Status:       ItemLinkStatusTrashed,
			Kind:         kind,
			TargetID:     item.ID,
			Title:        title,
			CanonicalURI: formatItemLinkCanonicalURI(ResolveItemLinkParams{Kind: kind, TargetID: item.ID}),
			IsFolder:     isFolder,
			InNoteFolder: inNoteFolder || kind == LinkKindNote,
		}, nil
	}

	hidden := item.Classification != "visible"
	var title string
	if inNoteFolder || kind == LinkKindNote {
		title = firstNonEmpty(item.NoteTitle, stripMarkdownExt(item.Name), item.Name)
	} else {
		title = item.Name
	}

	return ItemLinkResolution{
		Status:       ItemLinkStatusLive,
		Kind:         kind,
		TargetID:     item.ID,
		Title:        title,
		CanonicalURI: formatItemLinkCanonicalURI(ResolveItemLinkParams{Kind: kind, TargetID: item.ID}),
		ParentID:     item.ParentID,
		Hidden:       hidden,
		IsFolder:     isFolder,
		InNoteFolder: inNoteFolder,
		RelPath:      item.RelPath,
	}, nil
}

func resolveItemLinkContactTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID string,
) (ItemLinkResolution, error) {
	resolved, err := resolveContactTargetTx(ctx, q, workspaceID, targetID)
	if err != nil {
		return ItemLinkResolution{}, err
	}
	if !resolved.Found {
		return deletedItemLinkResolution(ResolveItemLinkParams{Kind: LinkKindContact, TargetID: targetID}), nil
	}
	return ItemLinkResolution{
		Status:       ItemLinkStatusLive,
		Kind:         LinkKindContact,
		TargetID:     resolved.ID,
		Title:        resolved.Title,
		CanonicalURI: formatItemLinkCanonicalURI(ResolveItemLinkParams{Kind: LinkKindContact, TargetID: resolved.ID}),
	}, nil
}

func resolveItemLinkTaskTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID string,
	now time.Time,
) (ItemLinkResolution, error) {
	resolved, err := resolveTaskTargetTx(ctx, q, workspaceID, targetID, true, trashCutoffAt(now))
	if err != nil {
		return ItemLinkResolution{}, err
	}
	if !resolved.Found {
		return deletedItemLinkResolution(ResolveItemLinkParams{Kind: LinkKindTask, TargetID: targetID}), nil
	}

	status := ItemLinkStatusLive
	if resolved.Trashed {
		status = ItemLinkStatusTrashed
	}
	return ItemLinkResolution{
		Status:       status,
		Kind:         LinkKindTask,
		TargetID:     resolved.ID,
		Title:        strings.TrimSpace(resolved.Title),
		CanonicalURI: formatItemLinkCanonicalURI(ResolveItemLinkParams{Kind: LinkKindTask, TargetID: resolved.Ref}),
		Ref:          resolved.Ref,
		ParentRef:    resolved.ParentRef,
		Archived:     resolved.Archived,
	}, nil
}
