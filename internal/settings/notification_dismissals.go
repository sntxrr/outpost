package settings

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// NonDismissibleInsecureHTTPID is the Admin-only insecure HTTP alert ID
	// that must remain visible in the Notification Bell and cannot be dismissed.
	NonDismissibleInsecureHTTPID = "admin:insecure-http"
	// NonDismissibleMobilePushRevokedID is the Admin-only mobile push revocation
	// alert ID that must remain visible while the Instance is revoked.
	NonDismissibleMobilePushRevokedID = "admin:mobile-push-revoked"

	NotificationPillar                = "notifications"
	NotificationDismissalResourceType = "notification_dismissal"

	maxNotificationDismissalBatch   = 200
	maxNotificationDismissalIDLen   = 256
	maxNotificationDismissalRevLen  = 512
	maxNotificationDismissalTagLen  = 256
)

// NotificationDismissal represents a persisted Notification Bell or reminder dismissal.
type NotificationDismissal struct {
	ItemID          string    `json:"item_id" doc:"Stable Notification Bell or reminder item identifier."`
	Revision        string    `json:"revision" doc:"Item revision token at dismissal time; changing revision resurfaces the item."`
	NotificationTag string    `json:"notification_tag,omitempty" doc:"Optional OS/service worker notification tag closed across devices."`
	DismissedAt     time.Time `json:"dismissed_at" doc:"Timestamp when the item was dismissed (UTC RFC 3339)."`
}

// NotificationDismissalInput describes one dismissal to upsert idempotently.
type NotificationDismissalInput struct {
	ItemID          string `json:"item_id" minLength:"1" maxLength:"256" doc:"Stable Notification Bell or reminder item identifier."`
	Revision        string `json:"revision" minLength:"1" maxLength:"512" doc:"Item revision token at dismissal time."`
	NotificationTag string `json:"notification_tag,omitempty" maxLength:"256" doc:"Optional OS/service worker notification tag closed across devices."`
}

// ListNotificationDismissals returns all persisted dismissals for the authenticated User's Workspace.
func (s *Service) ListNotificationDismissals(ctx context.Context, p *authctx.Principal) ([]NotificationDismissal, error) {
	if p == nil {
		return nil, authctx.ErrUnauthenticated
	}
	rows, err := s.store.Queries().ListNotificationDismissals(ctx, sqlcgen.ListNotificationDismissalsParams{
		UserID:      p.UserID,
		WorkspaceID: p.WorkspaceID,
	})
	if err != nil {
		return nil, fmt.Errorf("settings: list notification dismissals: %w", err)
	}
	items := make([]NotificationDismissal, 0, len(rows))
	for _, row := range rows {
		item, err := notificationDismissalFromRow(row)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

// UpsertNotificationDismissals validates and idempotently upserts a batch of
// Notification Bell / reminder dismissals, emitting thin item.changed signals.
func (s *Service) UpsertNotificationDismissals(
	ctx context.Context,
	p *authctx.Principal,
	inputs []NotificationDismissalInput,
) ([]NotificationDismissal, error) {
	if p == nil {
		return nil, authctx.ErrUnauthenticated
	}
	if len(inputs) == 0 {
		return nil, fmt.Errorf("%w: at least one dismissal item is required", ErrValidation)
	}
	if len(inputs) > maxNotificationDismissalBatch {
		return nil, fmt.Errorf("%w: at most %d dismissal items are allowed per request", ErrValidation, maxNotificationDismissalBatch)
	}

	deduped := make([]NotificationDismissalInput, 0, len(inputs))
	indexByID := make(map[string]int, len(inputs))
	for _, raw := range inputs {
		itemID := strings.TrimSpace(raw.ItemID)
		if itemID == "" || len(itemID) > maxNotificationDismissalIDLen {
			return nil, fmt.Errorf("%w: item_id must be 1..%d characters", ErrValidation, maxNotificationDismissalIDLen)
		}
		if strings.EqualFold(itemID, NonDismissibleInsecureHTTPID) {
			return nil, fmt.Errorf("%w: %s cannot be dismissed", ErrValidation, NonDismissibleInsecureHTTPID)
		}
		if strings.EqualFold(itemID, NonDismissibleMobilePushRevokedID) {
			return nil, fmt.Errorf("%w: %s cannot be dismissed", ErrValidation, NonDismissibleMobilePushRevokedID)
		}
		if strings.TrimSpace(raw.Revision) == "" || len(raw.Revision) > maxNotificationDismissalRevLen {
			return nil, fmt.Errorf("%w: revision must be 1..%d characters", ErrValidation, maxNotificationDismissalRevLen)
		}
		tag := strings.TrimSpace(raw.NotificationTag)
		if len(tag) > maxNotificationDismissalTagLen {
			return nil, fmt.Errorf("%w: notification_tag must be at most %d characters", ErrValidation, maxNotificationDismissalTagLen)
		}
		normalized := NotificationDismissalInput{
			ItemID:          itemID,
			Revision:        raw.Revision,
			NotificationTag: tag,
		}
		if idx, exists := indexByID[itemID]; exists {
			deduped[idx] = normalized
		} else {
			indexByID[itemID] = len(deduped)
			deduped = append(deduped, normalized)
		}
	}

	results := make([]NotificationDismissal, 0, len(deduped))
	changes := make([]wsync.Change, 0, len(deduped))
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		for _, in := range deduped {
			existing, getErr := q.GetNotificationDismissal(ctx, sqlcgen.GetNotificationDismissalParams{
				UserID:      p.UserID,
				WorkspaceID: p.WorkspaceID,
				ItemID:      in.ItemID,
			})
			if getErr == nil && existing.Revision == in.Revision && existing.NotificationTag == in.NotificationTag {
				item, err := notificationDismissalFromRow(existing)
				if err != nil {
					return err
				}
				results = append(results, item)
				continue
			}
			if getErr != nil && !errors.Is(getErr, sql.ErrNoRows) {
				return fmt.Errorf("settings: get notification dismissal: %w", getErr)
			}

			row, err := q.UpsertNotificationDismissal(ctx, sqlcgen.UpsertNotificationDismissalParams{
				UserID:          p.UserID,
				WorkspaceID:     p.WorkspaceID,
				ItemID:          in.ItemID,
				Revision:        in.Revision,
				NotificationTag: in.NotificationTag,
				DismissedAt:     nowStr,
			})
			if err != nil {
				return fmt.Errorf("settings: upsert notification dismissal: %w", err)
			}
			item, err := notificationDismissalFromRow(row)
			if err != nil {
				return err
			}
			results = append(results, item)

			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  p.WorkspaceID,
				Pillar:       NotificationPillar,
				ResourceType: NotificationDismissalResourceType,
				ResourceID:   row.ItemID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if s.onWorkspaceChange != nil {
		for _, ch := range changes {
			s.onWorkspaceChange(ch)
		}
	}
	return results, nil
}

// DeleteNotificationDismissals removes the named dismissed item IDs for the
// authenticated User's Workspace, emitting thin item.changed signals only for
// rows actually deleted. Deleting unknown or cross-Workspace item IDs is a no-op.
func (s *Service) DeleteNotificationDismissals(
	ctx context.Context,
	p *authctx.Principal,
	itemIDs []string,
) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	if len(itemIDs) == 0 {
		return fmt.Errorf("%w: at least one item_id is required", ErrValidation)
	}
	if len(itemIDs) > maxNotificationDismissalBatch {
		return fmt.Errorf("%w: at most %d item_ids are allowed per request", ErrValidation, maxNotificationDismissalBatch)
	}

	seen := make(map[string]struct{}, len(itemIDs))
	unique := make([]string, 0, len(itemIDs))
	for _, raw := range itemIDs {
		itemID := strings.TrimSpace(raw)
		if itemID == "" || len(itemID) > maxNotificationDismissalIDLen {
			return fmt.Errorf("%w: item_id must be 1..%d characters", ErrValidation, maxNotificationDismissalIDLen)
		}
		if _, ok := seen[itemID]; ok {
			continue
		}
		seen[itemID] = struct{}{}
		unique = append(unique, itemID)
	}

	changes := make([]wsync.Change, 0, len(unique))
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		for _, itemID := range unique {
			affected, err := q.DeleteNotificationDismissal(ctx, sqlcgen.DeleteNotificationDismissalParams{
				UserID:      p.UserID,
				WorkspaceID: p.WorkspaceID,
				ItemID:      itemID,
			})
			if err != nil {
				return fmt.Errorf("settings: delete notification dismissal: %w", err)
			}
			if affected == 0 {
				continue
			}
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  p.WorkspaceID,
				Pillar:       NotificationPillar,
				ResourceType: NotificationDismissalResourceType,
				ResourceID:   itemID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if s.onWorkspaceChange != nil {
		for _, ch := range changes {
			s.onWorkspaceChange(ch)
		}
	}
	return nil
}

func notificationDismissalFromRow(row sqlcgen.NotificationDismissal) (NotificationDismissal, error) {
	dismissedAt, err := time.Parse(time.RFC3339Nano, row.DismissedAt)
	if err != nil {
		return NotificationDismissal{}, fmt.Errorf("settings: parse notification dismissal timestamp %q: %w", row.DismissedAt, err)
	}
	return NotificationDismissal{
		ItemID:          row.ItemID,
		Revision:        row.Revision,
		NotificationTag: row.NotificationTag,
		DismissedAt:     dismissedAt.UTC(),
	}, nil
}
