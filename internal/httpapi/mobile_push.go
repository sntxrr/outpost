package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
)

const (
	adminMobilePushPath       = "/api/v1/admin/mobile-push"
	adminMobilePushEnrollPath = "/api/v1/admin/mobile-push/enroll"
)

type adminMobilePushOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         mobilepush.AdminStatus
}

type enrollAdminMobilePushInput struct {
	Body struct {
		ContactEmail *string `json:"contact_email,omitempty" maxLength:"254" doc:"Optional contact email shared with the Push Relay operator for outage or policy notices (no verification loop). Omit or leave blank to share no email."`
	}
}

func mobilePushService(ctx context.Context, deps Dependencies) (*mobilepush.Service, *authctx.Principal, error) {
	p, err := requirePrincipal(ctx)
	if err != nil {
		return nil, nil, err
	}
	if deps.MobilePush == nil || deps.MobilePush() == nil {
		return nil, nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "mobile push service unavailable")
	}
	return deps.MobilePush(), p, nil
}

func registerAdminMobilePush(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	getOp := accountOperation(
		"getAdminMobilePush",
		http.MethodGet,
		adminMobilePushPath,
		"Get mobile push enrollment status, config locks, revocation state, and operator notices",
		adminTag,
	)
	getOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(adminAPI, getOp, func(ctx context.Context, _ *struct{}) (*adminMobilePushOutput, error) {
		svc, _, err := mobilePushService(ctx, deps)
		if err != nil {
			return nil, err
		}
		st, err := svc.Status(ctx)
		if err != nil {
			return nil, mapMobilePushError(ctx, deps.Logger, err)
		}
		return &adminMobilePushOutput{
			CacheControl: "no-store",
			Body:         st,
		}, nil
	})

	enrollOp := accountOperation(
		"enrollAdminMobilePush",
		http.MethodPost,
		adminMobilePushEnrollPath,
		"Enroll Instance with the Push Relay and enable mobile push",
		adminTag,
	)
	enrollOp.Description = "Requires recent Step-up Re-authentication. Signs an enrollment request with the Instance's encrypted Ed25519 key, stores the opaque relay Instance ID, enables mobile_push.enabled, and records admin.mobile_push_enabled in the audit log."
	enrollOp.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity, http.StatusBadGateway, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, enrollOp, func(ctx context.Context, in *enrollAdminMobilePushInput) (*adminMobilePushOutput, error) {
		svc, p, err := mobilePushService(ctx, deps)
		if err != nil {
			return nil, err
		}
		st, err := svc.Enroll(ctx, p, in.Body.ContactEmail, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapMobilePushError(ctx, deps.Logger, err)
		}
		return &adminMobilePushOutput{
			CacheControl: "no-store",
			Body:         st,
		}, nil
	})
}

func mapMobilePushError(ctx context.Context, logger *slog.Logger, err error) error {
	reqID := logging.RequestIDFromContext(ctx)
	var p *Problem
	switch {
	case errors.Is(err, config.ErrSettingLocked):
		p = NewProblem(http.StatusConflict, "managed_by_config", err.Error())
	case errors.Is(err, mobilepush.ErrInstanceRevoked):
		p = NewProblem(http.StatusConflict, "instance_revoked", err.Error())
	case errors.Is(err, mobilepush.ErrEnrollmentRequired):
		p = NewProblem(http.StatusUnprocessableEntity, "enrollment_required", err.Error())
	case errors.Is(err, mobilepush.ErrValidation):
		p = NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
	case errors.Is(err, mobilepush.ErrRelayUnavailable):
		p = NewProblem(http.StatusBadGateway, "relay_unavailable", "Could not reach the Push Relay. Check your network connection or relay configuration and try again.")
	default:
		return mapAuthError(ctx, logger, err)
	}
	p.RequestID = reqID
	return p
}
