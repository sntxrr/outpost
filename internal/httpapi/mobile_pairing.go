package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

type mobilePairingRequestCtxKey struct{}

// MobilePairingResponse is the concrete versioned QR payload returned when a
// signed-in User creates a single-use Mobile Pairing code under step-up auth.
type MobilePairingResponse struct {
	Version     int       `json:"version" doc:"Schema version of the Mobile Pairing QR payload (currently 1)."`
	InstanceURL string    `json:"instance_url" doc:"Canonical Instance URL the mobile app connects to."`
	Code        string    `json:"code" doc:"Single-use pairing code redeemed at POST /api/v1/auth/mobile-pairing/exchange."`
	ExpiresAt   time.Time `json:"expires_at" doc:"UTC RFC 3339 timestamp when this pairing code expires."`
}

type mobilePairingCreateOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MobilePairingResponse
}

type mobilePairingExchangeRequestBody struct {
	Code                   string `json:"code" minLength:"1" maxLength:"256" doc:"Single-use pairing code from the Mobile Pairing QR payload."`
	DeviceName             string `json:"device_name,omitempty" maxLength:"256" doc:"Human-readable device label shown in Signed-in devices."`
	DevicePlatform         string `json:"device_platform,omitempty" maxLength:"64" doc:"Mobile OS platform identifier (e.g. ios, android)."`
	AppVersion             string `json:"app_version,omitempty" maxLength:"128" doc:"Mobile application version string."`
	MobileProtocolRevision *int   `json:"mobile_protocol_revision,omitempty" doc:"Whole-number mobile protocol revision (may alternatively be sent via the X-Outpost-Mobile-Protocol header)."`
}

type mobilePairingExchangeInput struct {
	MobileProtocol string `header:"X-Outpost-Mobile-Protocol" doc:"Whole-number mobile protocol revision header (alternative to mobile_protocol_revision in the JSON body)."`
	Body           mobilePairingExchangeRequestBody
}

type mobilePairingExchangeOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         auth.OAuthTokens
}

func mobilePairingExchangeRequestMiddleware(api huma.API) func(ctx huma.Context, next func(huma.Context)) {
	return func(ctx huma.Context, next func(huma.Context)) {
		r, _ := humachi.Unwrap(ctx)
		if prob := checkDualProtocolHeadersProblem(r); prob != nil {
			writeHumaProblem(api, ctx, prob)
			return
		}
		// Reject stale or malformed X-Outpost-Mobile-Protocol header before
		// body decoding or pairing code consumption.
		if prob := checkOptionalMobileProtocolHeaderProblem(r); prob != nil {
			writeHumaProblem(api, ctx, prob)
			return
		}
		if prob := checkOptionalDriveProtocolHeaderProblem(r); prob != nil {
			writeHumaProblem(api, ctx, prob)
			return
		}
		next(huma.WithContext(ctx, context.WithValue(ctx.Context(), mobilePairingRequestCtxKey{}, r)))
	}
}

func noStoreAuthError(ctx context.Context, logger *slog.Logger, err error) *Problem {
	return mapAuthError(ctx, logger, err).WithHeader("Cache-Control", "no-store")
}

func registerMobilePairingRoutes(api huma.API, stepUpAPI huma.API, deps Dependencies) {
	resolveAuth := func(ctx context.Context) (*auth.Service, error) {
		if deps.Auth != nil {
			if svc := deps.Auth(); svc != nil {
				return svc, nil
			}
		}
		p := NewProblem(http.StatusServiceUnavailable, "service_unavailable", "authentication service unavailable").
			WithHeader("Cache-Control", "no-store")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return nil, p
	}

	huma.Register(stepUpAPI, huma.Operation{
		OperationID:   "createMobilePairingCode",
		Method:        http.MethodPost,
		Path:          "/api/v1/me/security/mobile-pairing",
		DefaultStatus: http.StatusCreated,
		Summary:       "Create a single-use Mobile Pairing QR payload",
		Description:   "Generates a single-use, 2-minute Mobile Pairing code bound to the caller's active browser session and invalidates any prior unused code for the User. Requires step-up re-authentication within the last 15 minutes (403 step_up_required otherwise).",
		Tags:          []string{"Security"},
		Security:      sessionSecurity,
		Errors: []int{
			http.StatusUnauthorized,
			http.StatusForbidden,
			http.StatusUnprocessableEntity,
			http.StatusServiceUnavailable,
		},
	}, func(ctx context.Context, _ *struct{}) (*mobilePairingCreateOutput, error) {
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		principal, err := requirePrincipal(ctx)
		if err != nil {
			if prob, ok := err.(*Problem); ok {
				prob.WithHeader("Cache-Control", "no-store")
			}
			return nil, err
		}
		ci := ClientInfoFromContext(ctx)
		created, err := svc.CreateMobilePairingCode(ctx, principal, ci.IP)
		if err != nil {
			return nil, noStoreAuthError(ctx, deps.Logger, err)
		}
		return &mobilePairingCreateOutput{
			CacheControl: "no-store",
			Body: MobilePairingResponse{
				Version:     created.Version,
				InstanceURL: created.InstanceURL,
				Code:        created.Code,
				ExpiresAt:   created.ExpiresAt,
			},
		}, nil
	})

	exchangeAPI := newHTTPSEnforcedGroup(api, deps.Config)
	exchangeAPI.UseMiddleware(mobilePairingExchangeRequestMiddleware(api))

	huma.Register(exchangeAPI, huma.Operation{
		OperationID:   "exchangeMobilePairingCode",
		Method:        http.MethodPost,
		Path:          "/api/v1/auth/mobile-pairing/exchange",
		DefaultStatus: http.StatusOK,
		Summary:       "Exchange a Mobile Pairing code for outpost-mobile OAuth tokens",
		Description:   "Rate-limited public endpoint that validates the caller's mobile protocol revision before consuming a single-use Mobile Pairing code, verifies the creator browser session and User auth generation, and issues standard outpost-mobile OAuth tokens including family_id.",
		Tags:          []string{"Auth"},
		Errors: []int{
			http.StatusBadRequest,
			http.StatusUnauthorized,
			http.StatusForbidden,
			http.StatusUnprocessableEntity,
			http.StatusUpgradeRequired,
			http.StatusTooManyRequests,
			http.StatusServiceUnavailable,
		},
	}, func(ctx context.Context, input *mobilePairingExchangeInput) (*mobilePairingExchangeOutput, error) {
		r, _ := ctx.Value(mobilePairingRequestCtxKey{}).(*http.Request)
		if prob := CheckMobileProtocolProblemInt(r, input.Body.MobileProtocolRevision, true, deps); prob != nil {
			return nil, prob
		}
		svc, err := resolveAuth(ctx)
		if err != nil {
			return nil, err
		}
		ci := ClientInfoFromContext(ctx)
		tokens, err := svc.ExchangeMobilePairingCode(ctx, auth.ExchangeMobilePairingInput{
			Code:           input.Body.Code,
			DeviceName:     input.Body.DeviceName,
			DevicePlatform: input.Body.DevicePlatform,
			AppVersion:     input.Body.AppVersion,
			ClientIP:       ci.IP,
			CallerUserID:   svc.ResolveOptionalCallerUserID(ctx, r),
		})
		if err != nil {
			return nil, noStoreAuthError(ctx, deps.Logger, err)
		}
		return &mobilePairingExchangeOutput{
			CacheControl: "no-store",
			Body:         tokens,
		}, nil
	})
}
