package mail

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const mailProvidersPath = "/api/v1/mail/providers"

// ProviderPresetsResponse lists the Mail Account provider presets supported by
// Outpost's onboarding picker.
type ProviderPresetsResponse struct {
	Items []ProviderPreset `json:"items"`
}

type listMailProvidersOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         ProviderPresetsResponse
}

type testSavedMailAccountInput struct {
	ID string `path:"id" doc:"Mail Account identifier (mac_...)."`
}

type resetMailAccountAuthFilterInput struct {
	ID string `path:"id" doc:"Mail Account identifier (mac_...)."`
}

type resetMailAccountAuthFilterOutput struct {
	CacheControl string `header:"Cache-Control"`
	ETag         string `header:"ETag"`
	Body         MailAccountResource
}

// MailAccountOrderResponse lists the Workspace's Mail Accounts in their newly
// saved display order.
type MailAccountOrderResponse struct {
	Items []MailAccountResource `json:"items" nullable:"false" doc:"Connected Mail Accounts in their saved display order."`
}

type reorderMailAccountsInput struct {
	Body struct {
		AccountIDs []string `json:"account_ids" minItems:"1" maxItems:"500" doc:"Complete ordered list of Mail Account IDs in the Workspace."`
	}
}

type reorderMailAccountsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailAccountOrderResponse
}

func registerAccountExtraRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"reorderMailAccounts",
		http.MethodPut,
		mailAccountsPath+"/order",
		"Set the display order of Mail Accounts in the authenticated Workspace",
	), func(ctx context.Context, in *reorderMailAccountsInput) (*reorderMailAccountsOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ReorderAccounts(ctx, principal.WorkspaceID, principal.UserID, in.Body.AccountIDs)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &reorderMailAccountsOutput{
			CacheControl: privateNoStore,
			Body:         MailAccountOrderResponse{Items: items},
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"listMailProviders",
		http.MethodGet,
		mailProvidersPath,
		"List provider presets for connecting a Mail Account",
	), func(ctx context.Context, _ *struct{}) (*listMailProvidersOutput, error) {
		if _, _, err := requireMailService(ctx, deps); err != nil {
			return nil, err
		}
		return &listMailProvidersOutput{
			CacheControl: privateNoStore,
			Body: ProviderPresetsResponse{
				Items: ProviderPresets(),
			},
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"testSavedMailAccountConnection",
		http.MethodPost,
		mailAccountsPath+"/{id}/test",
		"Test a saved Mail Account's live IMAP connection",
	), func(ctx context.Context, in *testSavedMailAccountInput) (*mailAccountTestOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if _, busy := svc.testInFlight.LoadOrStore(principal.UserID, struct{}{}); busy {
			return nil, newProblem(ctx, http.StatusTooManyRequests, "mail_test_busy", "Another mail connection test is already running. Try again when it finishes.")
		}
		defer svc.testInFlight.Delete(principal.UserID)

		res, err := svc.TestSavedAccountConnection(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &mailAccountTestOutput{
			CacheControl: privateNoStore,
			Body:         res,
		}, nil
	})

	huma.Register(deps.AuthedAPI, mailOperation(
		"resetMailAccountAuthFilter",
		http.MethodPost,
		mailAccountsPath+"/{id}/auth-filter/reset",
		"Reset a Mail Account's learned inbound authentication filter",
	), func(ctx context.Context, in *resetMailAccountAuthFilterInput) (*resetMailAccountAuthFilterOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.ResetAccountAuthFilter(ctx, principal.WorkspaceID, principal.UserID, in.ID)
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &resetMailAccountAuthFilterOutput{
			CacheControl: privateNoStore,
			ETag:         res.ETag,
			Body:         res,
		}, nil
	})
}
