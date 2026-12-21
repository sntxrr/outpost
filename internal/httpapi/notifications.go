package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const (
	notificationDismissalsPath = "/api/v1/me/notifications/dismissals"
	notificationsTag           = "Notifications"
)

type notificationDismissalsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []settings.NotificationDismissal `json:"items" nullable:"false" doc:"Persisted Notification Bell and reminder dismissals for the authenticated User."`
	}
}

type upsertNotificationDismissalsInput struct {
	Body struct {
		Items []settings.NotificationDismissalInput `json:"items" minItems:"1" maxItems:"200" doc:"Notification dismissals to upsert idempotently."`
	}
}

type deleteNotificationDismissalsInput struct {
	Body struct {
		ItemIDs []string `json:"item_ids" minItems:"1" maxItems:"200" doc:"Dismissed Notification Bell item IDs to restore."`
	}
}

func registerNotifications(api huma.API, deps Dependencies) {
	listOp := accountOperation("listMyNotificationDismissals", http.MethodGet, notificationDismissalsPath, "List dismissed Notification Bell and reminder items", notificationsTag)
	listOp.Description = "Returns the authenticated User's persisted Notification Bell and reminder dismissals scoped to their Workspace."
	huma.Register(api, listOp, func(ctx context.Context, _ *struct{}) (*notificationDismissalsOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListNotificationDismissals(ctx, p)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		out := &notificationDismissalsOutput{CacheControl: "private, no-store"}
		out.Body.Items = items
		return out, nil
	})

	putOp := accountOperation("upsertMyNotificationDismissals", http.MethodPut, notificationDismissalsPath, "Dismiss one or more Notification Bell or reminder items", notificationsTag)
	putOp.Description = "Idempotently upserts dismissals with revision and optional OS notification_tag, rejects non-dismissible admin:insecure-http, and emits item.changed events across open devices."
	putOp.Errors = []int{http.StatusUnprocessableEntity}
	huma.Register(api, putOp, func(ctx context.Context, input *upsertNotificationDismissalsInput) (*notificationDismissalsOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.UpsertNotificationDismissals(ctx, p, input.Body.Items)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		// Belt-and-braces direct hook: settings.UpsertNotificationDismissals
		// already emits a notifications sync change for new/updated rows, but
		// idempotent upserts skip sync_changes; notifying pushcoord ensures
		// unresolved refs are still re-checked if any dismissal bypassed sync.
		if deps.PushCoord != nil {
			if pc := deps.PushCoord(); pc != nil {
				pc.NotifyWorkspaceChanged(p.WorkspaceID)
			}
		}
		out := &notificationDismissalsOutput{CacheControl: "private, no-store"}
		out.Body.Items = items
		return out, nil
	})

	delOp := accountOperation("deleteMyNotificationDismissals", http.MethodDelete, notificationDismissalsPath, "Restore dismissed Notification Bell items", notificationsTag)
	delOp.Description = "Deletes the named Notification Bell dismissal item_ids for the authenticated User's Workspace so Restore dismissed only restores active Bell notices without resurrecting old Calendar or Task reminders."
	delOp.DefaultStatus = http.StatusNoContent
	delOp.Errors = []int{http.StatusUnprocessableEntity}
	huma.Register(api, delOp, func(ctx context.Context, input *deleteNotificationDismissalsInput) (*struct{}, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteNotificationDismissals(ctx, p, input.Body.ItemIDs); err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}
