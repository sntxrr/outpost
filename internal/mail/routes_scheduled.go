package mail

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

const mailScheduledPath = "/api/v1/mail/scheduled"

type listMailScheduledInput struct {
	AccountID string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account identifier (mac_...) to filter scheduled messages to one account."`
	Cursor    string `query:"cursor" maxLength:"256" required:"false" doc:"Opaque keyset pagination cursor from the previous page."`
	Limit     int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Maximum scheduled messages per page (default 50, max 200)."`
}

type mailScheduledListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailScheduledPage
}

type rescheduleMailScheduledInput struct {
	ID      string `path:"id" doc:"Scheduled Outbox entry identifier (obx_...)."`
	IfMatch string `header:"If-Match" required:"false" doc:"Optional ETag; when set, the schedule only changes if it still matches."`
	Body    struct {
		DeliverAt time.Time                `json:"deliver_at" doc:"New future RFC 3339 time when the message should be sent."`
		FollowUp  OptionalMailFollowUpSpec `json:"follow_up,omitempty" doc:"Optional Follow-up Reminder update for this scheduled message. Omit to keep existing; send null to clear."`
	}
}

// registerScheduledRoutes mounts the Scheduled view listing and reschedule endpoint.
func registerScheduledRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailScheduled",
		http.MethodGet,
		mailScheduledPath,
		"List the Workspace's scheduled messages, soonest to send first, with a total count",
	), func(ctx context.Context, in *listMailScheduledInput) (*mailScheduledListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		page, err := svc.ListScheduled(ctx, principal.WorkspaceID, ScheduledListParams{
			AccountID: in.AccountID,
			Cursor:    in.Cursor,
			Limit:     in.Limit,
		})
		if err != nil {
			return nil, mapScheduledError(ctx, deps, err)
		}
		return &mailScheduledListOutput{CacheControl: privateNoStore, Body: page}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"rescheduleMailScheduled",
		http.MethodPatch,
		mailScheduledPath+"/{id}",
		"Change when a scheduled message will be sent. 409 once it is already sending or sent",
	), func(ctx context.Context, in *rescheduleMailScheduledInput) (*mailOutboxOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		o, err := svc.RescheduleOutboxWithOptions(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.IfMatch, in.Body.DeliverAt, RescheduleOutboxOptions{
			FollowUp:    in.Body.FollowUp.Value,
			FollowUpSet: in.Body.FollowUp.Set,
		})
		if err != nil {
			return nil, mapScheduledError(ctx, deps, err)
		}
		return &mailOutboxOutput{ETag: o.ETag, CacheControl: privateNoStore, Body: o}, nil
	})
}

func mapScheduledError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrScheduleTimePassed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_schedule_time_passed", err.Error())
	case errors.Is(err, ErrOutboxNotScheduled):
		return newProblem(ctx, http.StatusConflict, "not_scheduled", err.Error())
	default:
		return mapComposeError(ctx, deps, err)
	}
}
