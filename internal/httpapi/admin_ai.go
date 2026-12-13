package httpapi

import (
	"context"
	"net/http"
	"sync"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const adminAIEmbeddingsPath = "/api/v1/admin/ai/embeddings"

type adminAIEmbeddingsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.AIEmbeddingsResource
}

type patchAdminAIEmbeddingsInput struct {
	Body settings.AIEmbeddingsPatch
}

type testAdminAIEmbeddingsInput struct {
	Body settings.AIEmbeddingsTestRequest
}

type testAdminAIEmbeddingsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.AIEmbeddingsTestResult
}

// registerAdminAI mounts Admin AI semantic search embeddings settings and
// connection-test routes.
//
// Mount read routes on adminAPI and mutating/probe routes on adminStepUpAPI
// (Step-up Re-authentication required).
func registerAdminAI(_ chi.Router, _, adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	var testInFlight sync.Map

	getOp := accountOperation("getAdminAIEmbeddings", http.MethodGet, adminAIEmbeddingsPath, "Get AI embeddings settings, runtime status, and model catalog", adminTag)
	getOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(adminAPI, getOp, func(ctx context.Context, _ *struct{}) (*adminAIEmbeddingsOutput, error) {
		svc, _, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.GetAIEmbeddings(ctx)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &adminAIEmbeddingsOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})

	patchOp := accountOperation("patchAdminAIEmbeddings", http.MethodPatch, adminAIEmbeddingsPath, "Update AI embeddings settings", adminTag)
	patchOp.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, patchOp, func(ctx context.Context, in *patchAdminAIEmbeddingsInput) (*adminAIEmbeddingsOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.UpdateAIEmbeddings(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &adminAIEmbeddingsOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})

	testOp := accountOperation("testAdminAIEmbeddings", http.MethodPost, adminAIEmbeddingsPath+"/test", "Test AI embeddings connection or built-in readiness", adminTag)
	testOp.Errors = []int{http.StatusUnprocessableEntity, http.StatusTooManyRequests, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, testOp, func(ctx context.Context, in *testAdminAIEmbeddingsInput) (*testAdminAIEmbeddingsOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if _, busy := testInFlight.LoadOrStore(p.UserID, struct{}{}); busy {
			return nil, NewProblem(http.StatusTooManyRequests, "ai_embeddings_test_busy", "Another embeddings connection test is already running. Wait for it to finish.")
		}
		defer testInFlight.Delete(p.UserID)

		res, err := svc.TestAIEmbeddings(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &testAdminAIEmbeddingsOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})
}
