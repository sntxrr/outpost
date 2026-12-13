package httpapi

import (
	"context"
	"net/http"
	"sync"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const (
	adminAIEmbeddingsPath     = "/api/v1/admin/ai/embeddings"
	adminAIModelsDownloadPath = "/api/v1/admin/ai/models/download"
	adminAIModelsItemPath     = "/api/v1/admin/ai/models/{filename}"
)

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

type downloadAdminAIModelInput struct {
	Body settings.AIModelDownloadRequest
}

type downloadAdminAIModelOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.AIModelDownloadResponse
}

type deleteAdminAIModelInput struct {
	Filename string `path:"filename" doc:"GGUF model filename directly inside <data.dir>/models."`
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

	downloadOp := accountOperation("downloadAdminAIModel", http.MethodPost, adminAIModelsDownloadPath, "Download a curated AI embedding model", adminTag)
	downloadOp.Description = "Enqueues a single-concurrency background maintenance job (maintenance.download_ai_model) to download and SHA-256-verify a commit-pinned curated GGUF model into <data.dir>/models. Returns 202 Accepted with the active job_id (deduplicating repeated requests for the same model and returning 409 Conflict when a different model download is already active)."
	downloadOp.DefaultStatus = http.StatusAccepted
	downloadOp.Errors = []int{http.StatusBadRequest, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, downloadOp, func(ctx context.Context, in *downloadAdminAIModelInput) (*downloadAdminAIModelOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.StartAIModelDownload(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &downloadAdminAIModelOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})

	deleteModelOp := accountOperation("deleteAdminAIModel", http.MethodDelete, adminAIModelsItemPath, "Delete an unused local AI GGUF model file", adminTag)
	deleteModelOp.Description = "Deletes an unused regular .gguf file directly inside <data.dir>/models after validating basename-only safety and symlink containment. Rejects active configured models and actively downloading models with 409 Conflict."
	deleteModelOp.DefaultStatus = http.StatusNoContent
	deleteModelOp.Errors = []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, deleteModelOp, func(ctx context.Context, in *deleteAdminAIModelInput) (*struct{}, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteAIModel(ctx, p, in.Filename, ClientInfoFromContext(ctx).IP); err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}
