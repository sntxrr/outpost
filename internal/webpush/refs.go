package webpush

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

const (
	// NotificationRefRetentionDays is the retention window for both resolved
	// references (post-resolution) and unresolved references (post-creation),
	// and the non-sliding ceiling for reusing a single collapse_id.
	NotificationRefRetentionDays = 30
	NotificationRefRetention     = NotificationRefRetentionDays * 24 * time.Hour
)

// NotificationTarget identifies the internal Outpost item represented by a
// zero-content push notification.
type NotificationTarget struct {
	EventType  string
	ResourceID string
	Occurrence string
}

// Validate checks that target carries a supported event type and a matching
// opaque Outpost item identifier.
func (t NotificationTarget) Validate() error {
	switch t.EventType {
	case EventTypeMail:
		if !id.IsValid(id.PrefixMessage, t.ResourceID) || t.Occurrence != "" {
			return ErrInvalidPayload
		}
		return nil
	case EventTypeMailFollowUp:
		if !id.IsValid(id.PrefixMailFollowUp, t.ResourceID) || t.Occurrence != "" {
			return ErrInvalidPayload
		}
		return nil
	case EventTypeCalendarReminder:
		if !id.IsValid(id.PrefixEvent, t.ResourceID) || len(t.Occurrence) > 64 {
			return ErrInvalidPayload
		}
		return nil
	case EventTypeTaskReminder:
		if !id.IsValid(id.PrefixTask, t.ResourceID) || t.Occurrence != "" {
			return ErrInvalidPayload
		}
		return nil
	default:
		return ErrInvalidPayload
	}
}

// Tag returns the canonical internal notification tag for target.
func (t NotificationTarget) Tag() string {
	return NotificationTag(t.EventType, t.ResourceID, t.Occurrence)
}

// NotificationTag builds the stable internal tag for one push event target.
func NotificationTag(eventType, resourceID, occurrence string) string {
	switch eventType {
	case EventTypeMail:
		return "outpost-mail-" + resourceID
	case EventTypeMailFollowUp:
		return "outpost-mail-followup-" + resourceID
	case EventTypeCalendarReminder:
		occ := strings.TrimSpace(occurrence)
		if occ != "" {
			return "outpost-calendar-" + resourceID + "-" + occ
		}
		return "outpost-calendar-" + resourceID
	case EventTypeTaskReminder:
		return "outpost-task-" + resourceID
	default:
		return ""
	}
}

// NotificationRef is an allocated random push reference stored in
// push_notification_refs.
type NotificationRef struct {
	Reference         string
	WorkspaceID       string
	UserID            string
	EventType         string
	ResourceID        string
	Occurrence        string
	Tag               string
	CollapseID        string
	CollapseStartedAt time.Time
	CreatedAt         time.Time
	ResolvedAt        *time.Time
}

// Payload builds the strictly zero-content wire payload for this reference.
func (r NotificationRef) Payload() Payload {
	return Payload{
		Type:       r.EventType,
		Reference:  r.Reference,
		CollapseID: r.CollapseID,
	}
}

func notificationRefFromRow(row sqlcgen.PushNotificationRef) NotificationRef {
	createdAt, _ := time.Parse(db.TimestampFormat, row.CreatedAt)
	collapseStartedAt, err := time.Parse(db.TimestampFormat, row.CollapseStartedAt)
	if err != nil {
		collapseStartedAt = createdAt
	}
	var resolvedAt *time.Time
	if row.ResolvedAt.Valid && row.ResolvedAt.String != "" {
		if t, err := time.Parse(db.TimestampFormat, row.ResolvedAt.String); err == nil {
			utc := t.UTC()
			resolvedAt = &utc
		}
	}
	return NotificationRef{
		Reference:         row.Reference,
		WorkspaceID:       row.WorkspaceID,
		UserID:            row.UserID,
		EventType:         row.EventType,
		ResourceID:        row.ResourceID,
		Occurrence:        row.Occurrence,
		Tag:               row.Tag,
		CollapseID:        row.CollapseID,
		CollapseStartedAt: collapseStartedAt.UTC(),
		CreatedAt:         createdAt.UTC(),
		ResolvedAt:        resolvedAt,
	}
}

// AllocateNotificationRefTx allocates a fresh random prf_... reference inside
// an existing write transaction, reusing the active unresolved op_...
// collapse_id for (workspaceID, tag) when its collapse group started within the
// 30-day non-sliding ceiling and the prior reference is still unresolved; after
// resolution or 30 days from initial allocation, it rotates to a fresh
// collapse_id.
func AllocateNotificationRefTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	now time.Time,
	workspaceID, userID string,
	target NotificationTarget,
) (NotificationRef, error) {
	ref, _, err := AllocateNotificationRefWithResolvedTx(ctx, q, now, workspaceID, userID, target)
	return ref, err
}

// AllocateNotificationRefWithResolvedTx behaves identically to
// AllocateNotificationRefTx and also returns any prior unresolved references
// for (workspaceID, tag) that were discovered to be live-resolved and stamped
// with resolved_at during collapse_id rotation, so callers (such as
// internal/pushcoord) can dispatch cross-device dismissals inside the same
// WriteTx.
func AllocateNotificationRefWithResolvedTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	now time.Time,
	workspaceID, userID string,
	target NotificationTarget,
) (NotificationRef, []NotificationRef, error) {
	target.Occurrence = strings.TrimSpace(target.Occurrence)
	if err := target.Validate(); err != nil {
		return NotificationRef{}, nil, err
	}
	if workspaceID == "" {
		return NotificationRef{}, nil, errors.New("webpush: workspace_id is required")
	}
	if userID == "" {
		var err error
		userID, err = q.GetWorkspaceUserIDForPush(ctx, workspaceID)
		if err != nil {
			return NotificationRef{}, nil, fmt.Errorf("webpush: lookup workspace owner: %w", err)
		}
	}

	nowUTC := now.UTC()
	nowStr := db.FormatTime(nowUTC)
	minStartedAt := db.FormatTime(nowUTC.Add(-NotificationRefRetention))
	todayUTC := nowUTC.Format("2006-01-02")
	tag := target.Tag()

	collapseID := ""
	collapseStartedAt := nowStr
	var newlyResolved []NotificationRef

	activeRow, err := q.GetActivePushRefByTag(ctx, sqlcgen.GetActivePushRefByTagParams{
		WorkspaceID:  workspaceID,
		Tag:          tag,
		MinStartedAt: minStartedAt,
	})
	if err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			return NotificationRef{}, nil, fmt.Errorf("webpush: lookup active collapse_id: %w", err)
		}
	} else if wire.IsValidCollapseID(activeRow.CollapseID) {
		// Verify the prior active reference has not already resolved/been
		// dismissed before reusing its collapse_id.
		resolved, rerr := IsRefResolved(ctx, q, activeRow, todayUTC)
		if rerr != nil {
			return NotificationRef{}, nil, fmt.Errorf("webpush: check active ref resolution: %w", rerr)
		}
		if resolved {
			unresolvedRows, lerr := q.ListUnresolvedPushNotificationRefsByWorkspace(ctx, workspaceID)
			if lerr != nil {
				return NotificationRef{}, nil, fmt.Errorf("webpush: list unresolved refs before rotation: %w", lerr)
			}
			for _, urow := range unresolvedRows {
				if urow.Tag != tag {
					continue
				}
				converted := notificationRefFromRow(urow)
				resolvedAt := nowUTC
				converted.ResolvedAt = &resolvedAt
				newlyResolved = append(newlyResolved, converted)
			}
			if _, merr := q.MarkPushNotificationRefsResolvedByTag(ctx, sqlcgen.MarkPushNotificationRefsResolvedByTagParams{
				ResolvedAt:  sql.NullString{String: nowStr, Valid: true},
				WorkspaceID: workspaceID,
				Tag:         tag,
			}); merr != nil {
				return NotificationRef{}, nil, fmt.Errorf("webpush: mark resolved tag before rotation: %w", merr)
			}
		} else {
			collapseID = activeRow.CollapseID
			if activeRow.CollapseStartedAt != "" {
				collapseStartedAt = activeRow.CollapseStartedAt
			} else {
				collapseStartedAt = activeRow.CreatedAt
			}
		}
	}

	if !wire.IsValidCollapseID(collapseID) {
		collapseID, err = wire.NewCollapseID()
		if err != nil {
			return NotificationRef{}, nil, fmt.Errorf("webpush: generate collapse_id: %w", err)
		}
		collapseStartedAt = nowStr
	}

	reference, err := wire.NewReference()
	if err != nil {
		return NotificationRef{}, nil, fmt.Errorf("webpush: generate reference: %w", err)
	}

	row, err := q.InsertPushNotificationRef(ctx, sqlcgen.InsertPushNotificationRefParams{
		Reference:         reference,
		WorkspaceID:       workspaceID,
		UserID:            userID,
		EventType:         target.EventType,
		ResourceID:        target.ResourceID,
		Occurrence:        target.Occurrence,
		Tag:               tag,
		CollapseID:        collapseID,
		CollapseStartedAt: collapseStartedAt,
		CreatedAt:         nowStr,
	})
	if err != nil {
		return NotificationRef{}, nil, fmt.Errorf("webpush: insert push notification ref: %w", err)
	}
	return notificationRefFromRow(row), newlyResolved, nil
}

// AllocateNotificationRef allocates and persists a random push notification
// reference for target in workspaceID.
func (s *Service) AllocateNotificationRef(ctx context.Context, workspaceID string, target NotificationTarget) (NotificationRef, error) {
	var out NotificationRef
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var aerr error
		out, aerr = AllocateNotificationRefTx(ctx, q, s.clock.Now(), workspaceID, "", target)
		return aerr
	})
	return out, err
}

// MarkNotificationRefResolved stamps resolved_at on one unresolved reference in
// workspaceID so subsequent status checks short-circuit to resolved and future
// notifications for the same item rotate collapse_id.
func (s *Service) MarkNotificationRefResolved(ctx context.Context, workspaceID, reference string) (int64, error) {
	if !wire.IsValidReference(reference) {
		return 0, nil
	}
	nowStr := db.FormatTime(s.clock.Now())
	var affected int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var uerr error
		affected, uerr = q.MarkPushNotificationRefResolved(ctx, sqlcgen.MarkPushNotificationRefResolvedParams{
			ResolvedAt:  sql.NullString{String: nowStr, Valid: true},
			WorkspaceID: workspaceID,
			Reference:   reference,
		})
		return uerr
	})
	return affected, err
}

// MarkNotificationTagResolved stamps resolved_at on all unresolved references
// sharing tag in workspaceID so future notifications for that item rotate to a
// fresh collapse_id.
func (s *Service) MarkNotificationTagResolved(ctx context.Context, workspaceID, tag string) (int64, error) {
	if strings.TrimSpace(tag) == "" {
		return 0, nil
	}
	nowStr := db.FormatTime(s.clock.Now())
	var affected int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var uerr error
		affected, uerr = q.MarkPushNotificationRefsResolvedByTag(ctx, sqlcgen.MarkPushNotificationRefsResolvedByTagParams{
			ResolvedAt:  sql.NullString{String: nowStr, Valid: true},
			WorkspaceID: workspaceID,
			Tag:         tag,
		})
		return uerr
	})
	return affected, err
}
