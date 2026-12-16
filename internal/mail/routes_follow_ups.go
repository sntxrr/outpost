package mail

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

const (
	mailFollowUpsPath      = "/api/v1/mail/follow-ups"
	mailFollowUpCountsPath = mailFollowUpsPath + "/counts"
)

type listMailFollowUpsInput struct {
	AccountID string `query:"account_id" maxLength:"64" required:"false" doc:"Optional Mail Account identifier (mac_...) to filter Follow-up Reminders to one account."`
}

type mailFollowUpListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailFollowUpListResponse
}

type mailFollowUpCountsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailFollowUpCounts
}

type createMailFollowUpInput struct {
	Body struct {
		MessageID string    `json:"message_id" minLength:"1" maxLength:"64" doc:"Sent message identifier (msg_...) to arm a Follow-up Reminder on."`
		RemindAt  time.Time `json:"remind_at" doc:"Future RFC 3339 timestamp when the Follow-up Reminder becomes due."`
	}
}

type mailFollowUpCreateOutput struct {
	Location     string `header:"Location"`
	CacheControl string `header:"Cache-Control"`
	Body         MailFollowUpResource
}

type mailFollowUpIDInput struct {
	ID string `path:"id" doc:"Follow-up Reminder identifier (mfu_...)."`
}

type rescheduleMailFollowUpInput struct {
	ID   string `path:"id" doc:"Follow-up Reminder identifier (mfu_...)."`
	Body struct {
		RemindAt time.Time `json:"remind_at" doc:"New future RFC 3339 timestamp when the Follow-up Reminder becomes due."`
	}
}

type mailFollowUpOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailFollowUpResource
}

// registerFollowUpRoutes mounts /api/v1/mail/follow-ups CRUD, counts,
// rescheduling, completion, and cancellation endpoints.
func registerFollowUpRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailFollowUps",
		http.MethodGet,
		mailFollowUpsPath,
		"List active Follow-up Reminders grouped into Due and Waiting with counts",
	), func(ctx context.Context, in *listMailFollowUpsInput) (*mailFollowUpListOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ListFollowUps(ctx, principal.WorkspaceID, in.AccountID)
		if err != nil {
			return nil, mapFollowUpError(ctx, deps, err)
		}
		return &mailFollowUpListOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailFollowUpCounts",
		http.MethodGet,
		mailFollowUpCountsPath,
		"Count active Due and Waiting Follow-up Reminders",
	), func(ctx context.Context, in *listMailFollowUpsInput) (*mailFollowUpCountsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		counts, err := svc.FollowUpCounts(ctx, principal.WorkspaceID, in.AccountID)
		if err != nil {
			return nil, mapFollowUpError(ctx, deps, err)
		}
		return &mailFollowUpCountsOutput{CacheControl: privateNoStore, Body: counts}, nil
	})

	createOp := mailOperation(
		"createMailFollowUp",
		http.MethodPost,
		mailFollowUpsPath,
		"Create or update a Follow-up Reminder retroactively on an already-sent message without moving it out of Sent",
	)
	createOp.DefaultStatus = http.StatusCreated
	huma.Register(deps.AuthedAPI, createOp, func(ctx context.Context, in *createMailFollowUpInput) (*mailFollowUpCreateOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.CreateFollowUp(ctx, principal.WorkspaceID, principal.UserID, CreateFollowUpParams{
			MessageID: in.Body.MessageID,
			RemindAt:  in.Body.RemindAt,
		})
		if err != nil {
			return nil, mapFollowUpError(ctx, deps, err)
		}
		return &mailFollowUpCreateOutput{
			Location:     mailFollowUpsPath + "/" + res.ID,
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"getMailFollowUp",
		http.MethodGet,
		mailFollowUpsPath+"/{id}",
		"Get one Follow-up Reminder by ID",
	), func(ctx context.Context, in *mailFollowUpIDInput) (*mailFollowUpOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.GetFollowUp(ctx, principal.WorkspaceID, in.ID)
		if err != nil {
			return nil, mapFollowUpError(ctx, deps, err)
		}
		return &mailFollowUpOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"rescheduleMailFollowUp",
		http.MethodPatch,
		mailFollowUpsPath+"/{id}",
		"Reschedule an active Follow-up Reminder to a new future remind_at time",
	), func(ctx context.Context, in *rescheduleMailFollowUpInput) (*mailFollowUpOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.RescheduleFollowUp(ctx, principal.WorkspaceID, principal.UserID, in.ID, in.Body.RemindAt)
		if err != nil {
			return nil, mapFollowUpError(ctx, deps, err)
		}
		return &mailFollowUpOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"completeMailFollowUp",
		http.MethodPost,
		mailFollowUpsPath+"/{id}/done",
		"Mark an active Follow-up Reminder as done",
	), func(ctx context.Context, in *mailFollowUpIDInput) (*mailFollowUpOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.CompleteFollowUp(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapFollowUpError(ctx, deps, err)
		}
		return &mailFollowUpOutput{CacheControl: privateNoStore, Body: res}, nil
	})

	deleteOp := mailOperation(
		"cancelMailFollowUp",
		http.MethodDelete,
		mailFollowUpsPath+"/{id}",
		"Cancel an active Follow-up Reminder",
	)
	deleteOp.DefaultStatus = http.StatusNoContent
	huma.Register(deps.AuthedAPI, deleteOp, func(ctx context.Context, in *mailFollowUpIDInput) (*struct{}, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.CancelFollowUp(ctx, principal.WorkspaceID, principal.UserID, in.ID); err != nil {
			return nil, mapFollowUpError(ctx, deps, err)
		}
		return nil, nil
	})
}

func mapFollowUpError(ctx context.Context, deps RouteDeps, err error) error {
	switch {
	case errors.Is(err, ErrFollowUpNotFound), errors.Is(err, ErrMessageNotFound), errors.Is(err, ErrAccountNotFound):
		return newProblem(ctx, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, ErrFollowUpTimePassed):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_follow_up_time_passed", err.Error())
	case errors.Is(err, ErrFollowUpTimeBeforeDeliverAt):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_follow_up_before_deliver_at", err.Error())
	case errors.Is(err, ErrFollowUpNotSentMessage):
		return newProblem(ctx, http.StatusUnprocessableEntity, "mail_follow_up_not_sent", err.Error())
	case errors.Is(err, ErrFollowUpInvalid):
		return newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, ErrFollowUpNotActive):
		return newProblem(ctx, http.StatusConflict, "mail_follow_up_not_active", err.Error())
	default:
		return mapMailError(ctx, deps.Logger, err)
	}
}
