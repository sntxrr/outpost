package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const (
	pushTag          = "Push"
	maxPushRefLength = 128
	// legacyPushDetailIDSunsetDate records the end of the 6-month sunset window
	// for legacy msg_/mfu_/evt_/tsk_ IDs on GET /api/v1/push/notifications/{id}
	// (Spec #1161 / #1170). Remove the legacy branch after this date once all
	// supported clients hydrate strictly via prf_... references.
	legacyPushDetailIDSunsetDate = "2027-06-20"
	targetKindMailMsg            = "mail_message"
	targetKindMailThrd           = "mail_thread"
	targetKindMailFU             = "mail_followup"
	targetKindCalEvent           = "calendar_event"
	targetKindTask               = "task"
)

type vapidKeyOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Enabled   bool   `json:"enabled" doc:"True when Web Push notifications are enabled on this Instance."`
		PublicKey string `json:"public_key,omitempty" doc:"Base64url-encoded P-256 VAPID application server public key, omitted when Web Push is off."`
	}
}

type createPushSubscriptionInput struct {
	UserAgent string `header:"User-Agent" hidden:"true"`
	Timezone  string `header:"X-Outpost-Timezone" hidden:"true"`
	Body      struct {
		Endpoint    string `json:"endpoint" minLength:"1" maxLength:"2048" doc:"HTTPS push service endpoint URL from PushManager.subscribe()."`
		P256DH      string `json:"p256dh" minLength:"1" maxLength:"256" doc:"Base64url-encoded 65-byte uncompressed P-256 client public key."`
		Auth        string `json:"auth" minLength:"1" maxLength:"128" doc:"Base64url-encoded 16-byte client authentication secret."`
		DeviceLabel string `json:"device_label,omitempty" maxLength:"128" doc:"Optional human-readable browser label shown in Settings."`
	}
}

type pushSubscriptionOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         webpush.Subscription
}

type listPushSubscriptionsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Items []webpush.Subscription `json:"items"`
	}
}

type deletePushSubscriptionInput struct {
	ID string `path:"id" doc:"Type-prefixed push subscription identifier (psb_...)."`
}

type getPushNotificationDetailInput struct {
	ID         string `path:"id" doc:"Random push notification reference (prf_...) from the push payload, or a legacy Outpost resource ID (msg_..., mfu_..., evt_..., or tsk_...) during the 6-month sunset window."`
	Type       string `query:"type" required:"false" enum:"mail,mail_followup,calendar_reminder,task_reminder" doc:"Optional event type hint from the push payload."`
	Occurrence string `query:"occurrence" required:"false" maxLength:"64" doc:"Optional recurrence identifier for legacy recurring Calendar reminders."`
	Timezone   string `header:"X-Outpost-Timezone" hidden:"true"`
}

// PushNotificationDetail is the signed-in notification text and destination
// fetched by the service worker or mobile extension after receiving a
// zero-content push ping.
type PushNotificationDetail struct {
	Type       string `json:"type" enum:"mail,calendar_reminder,task_reminder"`
	EventType  string `json:"event_type,omitempty" doc:"Specific notification event type when type uses a broader backwards-compatible category (for example, mail_followup)."`
	ID         string `json:"id"`
	Reference  string `json:"reference,omitempty" doc:"Random per-notification push reference (prf_...) when resolved via push_notification_refs."`
	CollapseID string `json:"collapse_id,omitempty" doc:"Random per-active-item collapse identifier (op_...) when resolved via push_notification_refs."`
	TargetKind string `json:"target_kind,omitempty" enum:"mail_message,mail_thread,mail_followup,calendar_event,task" doc:"Normalized resource kind of target_id for client link routing."`
	TargetID   string `json:"target_id" doc:"Conversation/message ID, follow-up thread/message ID, event ID, or task ID opened on click."`
	Occurrence string `json:"occurrence,omitempty" doc:"Recurrence identifier for recurring Calendar reminders."`
	Title      string `json:"title"`
	Body       string `json:"body"`
	URL        string `json:"url" doc:"App-relative URL to open or focus when the notification is clicked."`
	Tag        string `json:"tag" doc:"Stable notification tag for deduplication."`
	UserID     string `json:"user_id,omitempty" doc:"Authenticated User identifier owning this notification."`
	Resolved   bool   `json:"resolved,omitempty" doc:"True when the underlying mail, follow-up reminder, event reminder, or task reminder has already been read, moved out of Inbox, completed, cancelled, rescheduled, archived, or cleared."`
}

type getPushNotificationDetailOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         PushNotificationDetail
}

type checkPushNotificationStatusInput struct {
	Timezone string `header:"X-Outpost-Timezone" hidden:"true"`
	Body     struct {
		References []string `json:"references" minItems:"1" maxItems:"200" doc:"1 to 200 random push notification references (prf_...) to evaluate."`
	}
}

// PushNotificationStatus reports whether one notification reference has been resolved.
type PushNotificationStatus struct {
	Resolved bool `json:"resolved" doc:"True when the underlying item is resolved, dismissed, deleted, pruned, or unknown to the caller's Workspace."`
}

// PushNotificationStatusResponse is returned by POST /api/v1/push/notifications/status.
type PushNotificationStatusResponse struct {
	Statuses map[string]PushNotificationStatus `json:"statuses" doc:"Resolution status keyed by each requested reference."`
	Badge    *int                              `json:"badge,omitempty" minimum:"0" doc:"Current OS app icon badge count computed per Workspace badge_mode and timezone (unread Inbox mail + open due/overdue Tasks when badge_mode is count; 0 when dot or off)."`
}

type checkPushNotificationStatusOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         PushNotificationStatusResponse
}

func registerWebPush(api huma.API, deps Dependencies) {
	resolvePush := func(ctx context.Context) (*webpush.Service, *authctx.Principal, error) {
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, nil, err
		}
		var svc *webpush.Service
		if deps.WebPush != nil {
			svc = deps.WebPush()
		}
		if svc == nil {
			return nil, nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "web push service unavailable")
		}
		return svc, principal, nil
	}

	huma.Register(api, accountOperation("getWebPushVAPIDKey", http.MethodGet, "/api/v1/push/vapid-key", "Get the Instance VAPID public key for Web Push", pushTag),
		func(ctx context.Context, _ *struct{}) (*vapidKeyOutput, error) {
			svc, _, err := resolvePush(ctx)
			if err != nil {
				return nil, err
			}
			out := &vapidKeyOutput{CacheControl: "private, no-store"}
			if !svc.Enabled() {
				out.Body.Enabled = false
				return out, nil
			}
			pubKey, err := svc.VAPIDPublicKey(ctx)
			if err != nil {
				return nil, mapWebPushError(ctx, deps, err)
			}
			out.Body.Enabled = true
			out.Body.PublicKey = pubKey
			return out, nil
		})

	createOp := accountOperation("createPushSubscription", http.MethodPost, "/api/v1/push/subscriptions", "Register a browser for Web Push notifications", pushTag)
	createOp.DefaultStatus = http.StatusCreated
	createOp.Security = sessionSecurity
	createOp.Errors = []int{http.StatusForbidden, http.StatusUnprocessableEntity}
	huma.Register(api, createOp, func(ctx context.Context, input *createPushSubscriptionInput) (*pushSubscriptionOutput, error) {
		svc, p, err := resolvePush(ctx)
		if err != nil {
			return nil, err
		}
		if p.AuthKind != authctx.AuthKindSession || p.TokenID == "" {
			return nil, NewProblem(http.StatusForbidden, "session_required", "Web Push sign-up requires an interactive browser session.")
		}
		sub, err := svc.Subscribe(ctx, webpush.SubscribeInput{
			UserID:      p.UserID,
			WorkspaceID: p.WorkspaceID,
			SessionID:   p.TokenID,
			Endpoint:    input.Body.Endpoint,
			P256DH:      input.Body.P256DH,
			Auth:        input.Body.Auth,
			DeviceLabel: input.Body.DeviceLabel,
			UserAgent:   input.UserAgent,
			Timezone:    input.Timezone,
		})
		if err != nil {
			return nil, mapWebPushError(ctx, deps, err)
		}
		return &pushSubscriptionOutput{
			CacheControl: "private, no-store",
			Body:         sub,
		}, nil
	})

	huma.Register(api, accountOperation("listPushSubscriptions", http.MethodGet, "/api/v1/push/subscriptions", "List browsers signed up for Web Push notifications", pushTag),
		func(ctx context.Context, _ *struct{}) (*listPushSubscriptionsOutput, error) {
			svc, p, err := resolvePush(ctx)
			if err != nil {
				return nil, err
			}
			sessionID := ""
			if p.AuthKind == authctx.AuthKindSession {
				sessionID = p.TokenID
			}
			items, err := svc.ListSubscriptions(ctx, p.WorkspaceID, sessionID)
			if err != nil {
				return nil, mapWebPushError(ctx, deps, err)
			}
			out := &listPushSubscriptionsOutput{CacheControl: "private, no-store"}
			out.Body.Items = items
			return out, nil
		})

	delOp := accountOperation("deletePushSubscription", http.MethodDelete, "/api/v1/push/subscriptions/{id}", "Remove a browser's Web Push sign-up", pushTag)
	delOp.DefaultStatus = http.StatusNoContent
	delOp.Errors = []int{http.StatusNotFound}
	huma.Register(api, delOp, func(ctx context.Context, input *deletePushSubscriptionInput) (*struct{}, error) {
		svc, p, err := resolvePush(ctx)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteSubscription(ctx, p.WorkspaceID, p.UserID, input.ID); err != nil {
			return nil, mapWebPushError(ctx, deps, err)
		}
		return nil, nil
	})

	detailOp := accountOperation("getPushNotificationDetail", http.MethodGet, "/api/v1/push/notifications/{id}", "Fetch notification details for a zero-content push", pushTag)
	detailOp.Description = "Called by the service worker or mobile notification extension with the caller's sign-in after receiving a zero-content push ping. Accepts random prf_... references (and legacy msg_/mfu_/evt_/tsk_ IDs during the 6-month sunset window) scoped strictly to the authenticated Workspace, returning 404 for unknown or cross-Workspace identifiers."
	detailOp.Errors = []int{http.StatusNotFound}
	huma.Register(api, detailOp, func(ctx context.Context, input *getPushNotificationDetailInput) (*getPushNotificationDetailOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		var store *db.Store
		if deps.Store != nil {
			store = deps.Store()
		}
		if store == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable")
		}
		detail, err := loadPushNotificationDetail(ctx, deps, store, p, input.ID, input.Type, input.Occurrence, input.Timezone)
		if err != nil {
			return nil, err
		}
		touchMobilePushDeviceLastSeen(ctx, deps, p)
		return &getPushNotificationDetailOutput{
			CacheControl: "private, no-store",
			Body:         detail,
		}, nil
	})

	statusOp := accountOperation("checkPushNotificationStatus", http.MethodPost, "/api/v1/push/notifications/status", "Check resolution status for push notification references", pushTag)
	statusOp.Description = "Evaluates 1 to 200 random push notification references (prf_...) for the authenticated Workspace, returning resolved: true for resolved, dismissed, deleted, unknown, pruned, or cross-Workspace references without leaking cross-Workspace existence, plus the current badge count for the Workspace's badge_mode and timezone."
	statusOp.Errors = []int{http.StatusUnprocessableEntity}
	huma.Register(api, statusOp, func(ctx context.Context, input *checkPushNotificationStatusInput) (*checkPushNotificationStatusOutput, error) {
		p, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		var store *db.Store
		if deps.Store != nil {
			store = deps.Store()
		}
		if store == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable")
		}
		res, err := checkPushNotificationStatus(ctx, deps, store, p, input.Body.References, input.Timezone)
		if err != nil {
			return nil, err
		}
		touchMobilePushDeviceLastSeen(ctx, deps, p)
		return &checkPushNotificationStatusOutput{
			CacheControl: "private, no-store",
			Body:         res,
		}, nil
	})
}

func checkPushNotificationStatus(
	ctx context.Context,
	deps Dependencies,
	store *db.Store,
	p *authctx.Principal,
	references []string,
	headerTZ string,
) (PushNotificationStatusResponse, error) {
	if len(references) == 0 || len(references) > 200 {
		return PushNotificationStatusResponse{}, NewProblem(http.StatusUnprocessableEntity, "validation_error", "references must contain between 1 and 200 items")
	}
	statuses := make(map[string]PushNotificationStatus, len(references))
	validRefs := make([]string, 0, len(references))
	seenValid := make(map[string]struct{}, len(references))
	for _, raw := range references {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || len(raw) > maxPushRefLength {
			return PushNotificationStatusResponse{}, NewProblem(http.StatusUnprocessableEntity, "validation_error", "each reference must be a non-empty string up to 128 characters")
		}
		// Default every requested reference to resolved: true so unknown,
		// pruned, malformed, and cross-Workspace references are indistinguishable.
		statuses[raw] = PushNotificationStatus{Resolved: true}
		if wire.IsValidReference(raw) {
			if _, dup := seenValid[raw]; !dup {
				seenValid[raw] = struct{}{}
				validRefs = append(validRefs, raw)
			}
		}
	}

	badgeMode := "dot"
	if deps.Settings != nil {
		if settingsSvc := deps.Settings(); settingsSvc != nil {
			if prefs, perr := settingsSvc.Preferences(ctx, p.WorkspaceID); perr == nil && prefs.BadgeMode != "" {
				badgeMode = prefs.BadgeMode
			}
		}
	}
	loc, _ := resolvePushTimezone(ctx, deps, store, p, headerTZ)
	now := time.Now().UTC()
	if deps.Clock != nil {
		now = deps.Clock.Now().UTC()
	}
	today := now.In(loc).Format("2006-01-02")

	var badge *int
	err := store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if len(validRefs) > 0 {
			rows, err := q.ListPushNotificationRefsByReferences(ctx, sqlcgen.ListPushNotificationRefsByReferencesParams{
				WorkspaceID: p.WorkspaceID,
				References:  validRefs,
			})
			if err != nil {
				return err
			}
			for _, row := range rows {
				resolved, err := webpush.IsRefResolved(ctx, q, row, today)
				if err != nil {
					return err
				}
				statuses[row.Reference] = PushNotificationStatus{Resolved: resolved}
			}
		}
		count, err := webpush.ComputeWorkspaceBadgeCount(ctx, q, p.WorkspaceID, badgeMode, today)
		if err != nil {
			return err
		}
		badge = &count
		return nil
	})
	if err != nil {
		return PushNotificationStatusResponse{}, internalWebPushError(ctx, deps, err)
	}
	return PushNotificationStatusResponse{
		Statuses: statuses,
		Badge:    badge,
	}, nil
}

func loadPushNotificationDetail(
	ctx context.Context,
	deps Dependencies,
	store *db.Store,
	p *authctx.Principal,
	idOrRef, typeHint, occurrence, headerTZ string,
) (PushNotificationDetail, error) {
	if wire.IsValidReference(idOrRef) {
		ref, err := store.Queries().GetPushNotificationRef(ctx, sqlcgen.GetPushNotificationRefParams{
			WorkspaceID: p.WorkspaceID,
			Reference:   idOrRef,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		if err != nil {
			return PushNotificationDetail{}, internalWebPushError(ctx, deps, err)
		}
		if typeHint != "" && typeHint != ref.EventType {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		detail, err := loadPushNotificationDetailForTarget(
			ctx, deps, store, p,
			webpush.NotificationTarget{
				EventType:  ref.EventType,
				ResourceID: ref.ResourceID,
				Occurrence: ref.Occurrence,
			},
			ref.CreatedAt,
			headerTZ,
		)
		if err != nil {
			return PushNotificationDetail{}, err
		}
		detail.Reference = ref.Reference
		detail.CollapseID = ref.CollapseID
		if ref.ResolvedAt.Valid && ref.ResolvedAt.String != "" {
			detail.Resolved = true
		}
		return detail, nil
	}

	// 6-month sunset fallback for legacy item IDs (msg_/mfu_/evt_/tsk_),
	// scheduled for removal after legacyPushDetailIDSunsetDate.
	_ = legacyPushDetailIDSunsetDate
	var target webpush.NotificationTarget
	switch {
	case id.IsValid(id.PrefixMessage, idOrRef):
		if typeHint != "" && typeHint != webpush.EventTypeMail {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		target = webpush.NotificationTarget{EventType: webpush.EventTypeMail, ResourceID: idOrRef}
	case id.IsValid(id.PrefixMailFollowUp, idOrRef):
		if typeHint != "" && typeHint != webpush.EventTypeMailFollowUp {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		target = webpush.NotificationTarget{EventType: webpush.EventTypeMailFollowUp, ResourceID: idOrRef}
	case id.IsValid(id.PrefixEvent, idOrRef):
		if typeHint != "" && typeHint != webpush.EventTypeCalendarReminder {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		target = webpush.NotificationTarget{EventType: webpush.EventTypeCalendarReminder, ResourceID: idOrRef, Occurrence: strings.TrimSpace(occurrence)}
	case id.IsValid(id.PrefixTask, idOrRef):
		if typeHint != "" && typeHint != webpush.EventTypeTaskReminder {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		target = webpush.NotificationTarget{EventType: webpush.EventTypeTaskReminder, ResourceID: idOrRef}
	default:
		return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
	}
	return loadPushNotificationDetailForTarget(ctx, deps, store, p, target, "", headerTZ)
}

func loadPushNotificationDetailForTarget(
	ctx context.Context,
	deps Dependencies,
	store *db.Store,
	p *authctx.Principal,
	target webpush.NotificationTarget,
	refCreatedAt, headerTZ string,
) (PushNotificationDetail, error) {
	switch target.EventType {
	case webpush.EventTypeMail:
		msg, err := store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: p.WorkspaceID,
			ID:          target.ResourceID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		if err != nil {
			return PushNotificationDetail{}, internalWebPushError(ctx, deps, err)
		}
		grouping := true
		if deps.Settings != nil {
			if settingsSvc := deps.Settings(); settingsSvc != nil {
				if prefs, perr := settingsSvc.Preferences(ctx, p.WorkspaceID); perr == nil {
					grouping = prefs.MailConversationGrouping
				}
			}
		}
		targetID := msg.ID
		targetKind := targetKindMailMsg
		if grouping && msg.ThreadID != "" {
			targetID = msg.ThreadID
			targetKind = targetKindMailThrd
		}
		title := strings.TrimSpace(msg.FromName)
		if title == "" {
			title = strings.TrimSpace(msg.FromAddress)
		}
		if title == "" {
			title = "New message"
		}
		body := strings.TrimSpace(msg.Subject)
		if body == "" {
			body = "(no subject)"
		}
		resolved, err := webpush.IsMailMessageResolved(ctx, store.Queries(), p.WorkspaceID, msg)
		if err != nil {
			return PushNotificationDetail{}, internalWebPushError(ctx, deps, err)
		}
		return PushNotificationDetail{
			Type:       webpush.EventTypeMail,
			ID:         msg.ID,
			TargetKind: targetKind,
			TargetID:   targetID,
			Title:      title,
			Body:       body,
			URL:        "/mail?message=" + url.QueryEscape(targetID),
			Tag:        webpush.NotificationTag(webpush.EventTypeMail, msg.ID, ""),
			UserID:     p.UserID,
			Resolved:   resolved,
		}, nil

	case webpush.EventTypeMailFollowUp:
		var fu mail.MailFollowUpResource
		if deps.Mail != nil {
			if mailSvc := deps.Mail(); mailSvc != nil {
				var ferr error
				fu, ferr = mailSvc.GetFollowUp(ctx, p.WorkspaceID, target.ResourceID)
				if errors.Is(ferr, mail.ErrFollowUpNotFound) {
					return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
				}
				if ferr != nil {
					return PushNotificationDetail{}, internalWebPushError(ctx, deps, ferr)
				}
			}
		}
		if fu.ID == "" {
			row, ferr := store.Queries().GetMailFollowUp(ctx, sqlcgen.GetMailFollowUpParams{
				WorkspaceID: p.WorkspaceID,
				ID:          target.ResourceID,
			})
			if errors.Is(ferr, sql.ErrNoRows) {
				return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
			}
			if ferr != nil {
				return PushNotificationDetail{}, internalWebPushError(ctx, deps, ferr)
			}
			fu = mail.MailFollowUpResource{
				ID:            row.ID,
				ThreadID:      row.ThreadID,
				SentMessageID: row.SentMessageID,
				Status:        row.Status,
			}
		}
		grouping := true
		if deps.Settings != nil {
			if settingsSvc := deps.Settings(); settingsSvc != nil {
				if prefs, perr := settingsSvc.Preferences(ctx, p.WorkspaceID); perr == nil {
					grouping = prefs.MailConversationGrouping
				}
			}
		}
		targetID := ""
		targetKind := targetKindMailFU
		if grouping && fu.ThreadID != "" {
			targetID = fu.ThreadID
			targetKind = targetKindMailThrd
		} else if fu.SentMessageID != "" {
			targetID = fu.SentMessageID
			targetKind = targetKindMailMsg
		} else if fu.ThreadID != "" {
			targetID = fu.ThreadID
			targetKind = targetKindMailThrd
		}
		deepLink := "/mail?view=follow_ups"
		if targetID != "" {
			deepLink += "&message=" + url.QueryEscape(targetID)
		} else {
			targetID = fu.ID
		}
		subject := strings.TrimSpace(fu.Subject)
		title := "Follow-up reminder"
		if subject != "" {
			title = "Follow up: " + subject
		}
		body := truncatePushPreview(strings.TrimSpace(fu.Snippet), 160)
		if body == "" {
			if rcpt := formatFollowUpRecipients(fu.To); rcpt != "" {
				body = "No reply from " + rcpt
			} else {
				body = "No reply yet"
			}
		}
		tag := webpush.NotificationTag(webpush.EventTypeMailFollowUp, fu.ID, "")
		resolved, err := webpush.IsMailFollowUpResolved(ctx, store.Queries(), p.WorkspaceID, fu.Status, tag, refCreatedAt)
		if err != nil {
			return PushNotificationDetail{}, internalWebPushError(ctx, deps, err)
		}
		return PushNotificationDetail{
			Type:       webpush.EventTypeMail,
			EventType:  webpush.EventTypeMailFollowUp,
			ID:         fu.ID,
			TargetKind: targetKind,
			TargetID:   targetID,
			Title:      title,
			Body:       body,
			URL:        deepLink,
			Tag:        tag,
			UserID:     p.UserID,
			Resolved:   resolved,
		}, nil

	case webpush.EventTypeCalendarReminder:
		ev, err := store.Queries().GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
			WorkspaceID: p.WorkspaceID,
			ID:          target.ResourceID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		if err != nil {
			return PushNotificationDetail{}, internalWebPushError(ctx, deps, err)
		}
		zone, tz := resolvePushTimezone(ctx, deps, store, p, headerTZ)
		title := strings.TrimSpace(ev.Summary)
		occ := strings.TrimSpace(target.Occurrence)
		var dateStr string
		if resolvedSummary, resolvedDate, ok := calendar.ReminderDetailForOccurrence(ev.Ical, occ, zone); ok {
			if resolvedSummary != "" {
				title = resolvedSummary
			}
			dateStr = resolvedDate
		}
		if title == "" {
			title = "Untitled event"
		}
		if dateStr == "" {
			dateStr = calendarEventDateForURL(ev.StartsAt, occ, tz)
		}
		q := url.Values{}
		if dateStr != "" {
			q.Set("date", dateStr)
		}
		q.Set("view", "agenda")
		q.Set("event", ev.ID)
		if occ != "" {
			q.Set("occurrence", occ)
		}
		tag := webpush.NotificationTag(webpush.EventTypeCalendarReminder, ev.ID, occ)
		resolved, err := webpush.IsCalendarEventReminderResolved(ctx, store.Queries(), p.WorkspaceID, ev, tag, refCreatedAt)
		if err != nil {
			return PushNotificationDetail{}, internalWebPushError(ctx, deps, err)
		}
		return PushNotificationDetail{
			Type:       webpush.EventTypeCalendarReminder,
			ID:         ev.ID,
			TargetKind: targetKindCalEvent,
			TargetID:   ev.ID,
			Occurrence: occ,
			Title:      title,
			Body:       "Calendar reminder",
			URL:        "/calendar?" + q.Encode(),
			Tag:        tag,
			UserID:     p.UserID,
			Resolved:   resolved,
		}, nil

	case webpush.EventTypeTaskReminder:
		task, err := store.Queries().GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: p.WorkspaceID,
			ID:          target.ResourceID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && task.DeletedAt.Valid) {
			return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
		}
		if err != nil {
			return PushNotificationDetail{}, internalWebPushError(ctx, deps, err)
		}
		title := strings.TrimSpace(task.Title)
		if title == "" {
			title = "Untitled task"
		}
		ref := tasks.FormatRef(task.TaskNumber)
		zone, _ := resolvePushTimezone(ctx, deps, store, p, headerTZ)
		now := time.Now().UTC()
		if deps.Clock != nil {
			now = deps.Clock.Now().UTC()
		}
		today := now.In(zone).Format("2006-01-02")
		tag := webpush.NotificationTag(webpush.EventTypeTaskReminder, task.ID, "")
		resolved, err := webpush.IsTaskReminderResolved(ctx, store.Queries(), p.WorkspaceID, task, tag, webpush.ResolveOptions{
			Today:        today,
			RefCreatedAt: refCreatedAt,
		})
		if err != nil {
			return PushNotificationDetail{}, internalWebPushError(ctx, deps, err)
		}
		return PushNotificationDetail{
			Type:       webpush.EventTypeTaskReminder,
			ID:         task.ID,
			TargetKind: targetKindTask,
			TargetID:   task.ID,
			Title:      title,
			Body:       "Task reminder",
			URL:        "/tasks/" + ref,
			Tag:        tag,
			UserID:     p.UserID,
			Resolved:   resolved,
		}, nil

	default:
		return PushNotificationDetail{}, NewProblem(http.StatusNotFound, "not_found", "notification target not found")
	}
}

func resolvePushTimezone(ctx context.Context, deps Dependencies, store *db.Store, p *authctx.Principal, headerTZ string) (*time.Location, string) {
	tz := ""
	if deps.Settings != nil {
		if settingsSvc := deps.Settings(); settingsSvc != nil {
			if prefs, perr := settingsSvc.Preferences(ctx, p.WorkspaceID); perr == nil && strings.TrimSpace(prefs.CalendarTimezone) != "" {
				tz = strings.TrimSpace(prefs.CalendarTimezone)
			}
		}
	}
	if tz == "" {
		if h := strings.TrimSpace(headerTZ); h != "" && h != "Local" && len(h) <= 128 {
			if _, err := time.LoadLocation(h); err == nil {
				tz = h
			}
		}
	}
	if tz == "" && p.AuthKind == authctx.AuthKindOAuthBearer && p.OAuthFamilyID != "" && deps.MobilePush != nil {
		if mp := deps.MobilePush(); mp != nil {
			tz = mp.DeviceTimezoneByFamily(ctx, p.WorkspaceID, p.OAuthFamilyID)
		}
	}
	if tz == "" && store != nil {
		if subs, serr := store.Queries().ListActivePushSubscriptionsByWorkspace(ctx, p.WorkspaceID); serr == nil {
			for _, sub := range subs {
				if p.AuthKind == authctx.AuthKindSession && p.TokenID != "" && sub.SessionID == p.TokenID && sub.Timezone != "" {
					tz = sub.Timezone
					break
				}
				if tz == "" && sub.Timezone != "" {
					tz = sub.Timezone
				}
			}
		}
	}
	if tz == "" && deps.PushCoord != nil {
		if pc := deps.PushCoord(); pc != nil {
			tz = pc.WorkspaceFallbackTimezone(ctx, p.WorkspaceID)
		}
	}
	if tz == "" {
		tz = "UTC"
	}
	return calendar.ResolveReminderZone(tz), tz
}

func touchMobilePushDeviceLastSeen(ctx context.Context, deps Dependencies, p *authctx.Principal) {
	if p == nil || p.AuthKind != authctx.AuthKindOAuthBearer || p.OAuthFamilyID == "" {
		return
	}
	if deps.MobilePush == nil {
		return
	}
	mp := deps.MobilePush()
	if mp == nil {
		return
	}
	if err := mp.TouchLastSeenByFamily(ctx, p.WorkspaceID, p.OAuthFamilyID); err != nil && deps.Logger != nil {
		deps.Logger.WarnContext(ctx, "failed to touch mobile push device last_seen_at",
			"workspace_id", p.WorkspaceID,
			"error", err,
		)
	}
}

func truncatePushPreview(s string, maxRunes int) string {
	if s == "" || maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "…"
}

func formatFollowUpRecipients(addrs []mail.MailAddress) string {
	var labels []string
	for _, a := range addrs {
		label := strings.TrimSpace(a.Name)
		if label == "" {
			label = strings.TrimSpace(a.Address)
		}
		if label != "" {
			labels = append(labels, label)
		}
	}
	if len(labels) == 0 {
		return ""
	}
	if len(labels) == 1 {
		return labels[0]
	}
	return labels[0] + " +" + strconv.Itoa(len(labels)-1) + " more"
}

func calendarEventDateForURL(startsAt, occurrence, tzName string) string {
	loc := time.UTC
	if tzName != "" {
		if loaded, err := time.LoadLocation(tzName); err == nil {
			loc = loaded
		}
	}
	for _, candidate := range []string{occurrence, startsAt} {
		s := strings.TrimSpace(candidate)
		if s == "" {
			continue
		}
		if len(s) == 10 && s[4] == '-' && s[7] == '-' {
			if _, err := time.Parse("2006-01-02", s); err == nil {
				return s
			}
		}
		for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "20060102T150405Z", "2006-01-02T15:04:05"} {
			if t, err := time.Parse(layout, s); err == nil {
				if layout == "2006-01-02T15:04:05" {
					return t.Format("2006-01-02")
				}
				return t.In(loc).Format("2006-01-02")
			}
		}
	}
	return ""
}

func mapWebPushError(ctx context.Context, deps Dependencies, err error) error {
	switch {
	case errors.Is(err, webpush.ErrDisabled):
		return NewProblem(http.StatusForbidden, "web_push_disabled", "Web Push notifications are turned off by the Instance administrator.")
	case errors.Is(err, webpush.ErrNotFound):
		return NewProblem(http.StatusNotFound, "not_found", "push subscription not found")
	case errors.Is(err, webpush.ErrDisallowedEndpoint):
		return NewProblem(http.StatusUnprocessableEntity, "push_service_not_allowed", "This push service host is not on the allowed browser push service list.")
	case errors.Is(err, webpush.ErrInvalidEndpoint), errors.Is(err, webpush.ErrInvalidKeys), errors.Is(err, webpush.ErrInvalidPayload):
		return NewProblem(http.StatusUnprocessableEntity, "validation_error", err.Error())
	default:
		return internalWebPushError(ctx, deps, err)
	}
}

func internalWebPushError(ctx context.Context, deps Dependencies, err error) error {
	if deps.Logger != nil {
		logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "web push request failed", "error", err)
	}
	p := NewProblem(http.StatusInternalServerError, "internal_error", "an internal error occurred")
	p.RequestID = logging.RequestIDFromContext(ctx)
	return p
}
