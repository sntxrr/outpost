package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const driveJobsPath = "/api/v1/drive/jobs"

type driveAcceptedJob struct {
	JobID string `json:"job_id" doc:"Workspace job ID. Poll the Location URL for progress."`
}

type driveMutationOutput struct {
	Status       int
	Location     string `header:"Location"`
	CacheControl string `header:"Cache-Control"`
	Body         any
}

func driveMutationResponses[T any](api huma.API, success int, schemaName string) map[string]*huma.Response {
	schemas := api.OpenAPI().Components.Schemas
	headers := map[string]*huma.Param{"Cache-Control": {Schema: &huma.Schema{Type: huma.TypeString}}}
	responses := map[string]*huma.Response{
		"202": {
			Description: "Accepted as a durable S3 storage job",
			Content:     map[string]*huma.MediaType{"application/json": {Schema: registerNamedSchema[driveAcceptedJob](schemas, "DriveAcceptedJob")}},
			Headers: map[string]*huma.Param{
				"Location":      {Schema: &huma.Schema{Type: huma.TypeString}},
				"Cache-Control": headers["Cache-Control"],
			},
		},
		strconv.Itoa(success): {Description: http.StatusText(success), Headers: headers},
	}
	if success != http.StatusNoContent {
		responses[strconv.Itoa(success)].Content = map[string]*huma.MediaType{
			"application/json": {Schema: registerNamedSchema[T](schemas, schemaName)},
		}
	}
	return responses
}

func acceptedDriveJob(jobID string) *driveMutationOutput {
	return &driveMutationOutput{
		Status: http.StatusAccepted, Location: "/api/v1/jobs/" + jobID,
		CacheControl: "private, no-store", Body: driveAcceptedJob{JobID: jobID},
	}
}

func driveMutationResult[T any](ctx context.Context, deps Dependencies, outcome drive.MutationOutcome[T], err error, success int) (*driveMutationOutput, error) {
	if err != nil {
		return nil, mapDriveError(ctx, deps, err)
	}
	if outcome.Queued() {
		return acceptedDriveJob(outcome.JobID), nil
	}
	var body any
	if success != http.StatusNoContent {
		body = outcome.Immediate
	}
	return &driveMutationOutput{Status: success, CacheControl: "private, no-store", Body: body}, nil
}

type driveS3ActivityOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Jobs []drive.S3JobActivity `json:"jobs" maxItems:"25"`
	}
}

func registerDriveJobs(api huma.API, deps Dependencies) {
	list := accountOperation("listDriveJobs", http.MethodGet, driveJobsPath, "List recent S3 operations in the authenticated Workspace", "Drive")
	huma.Register(api, list, func(ctx context.Context, _ *struct{}) (*driveS3ActivityOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.ListS3Jobs(ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		output := &driveS3ActivityOutput{CacheControl: "private, no-store"}
		output.Body.Jobs = items
		return output, nil
	})
	retry := driveWriteOperation("retryDriveJob", http.MethodPost, driveJobsPath+"/{id}/retry", "Retry a failed S3 operation from its checkpoint")
	retry.DefaultStatus = http.StatusAccepted
	retry.Responses = driveMutationResponses[struct{}](api, http.StatusNoContent, "")
	delete(retry.Responses, "204")
	huma.Register(api, retry, func(ctx context.Context, input *getJobInput) (*driveMutationOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.RetryS3Job(ctx, principal.WorkspaceID, input.ID, !principal.IsDriveScoped()); err != nil {
			if errors.Is(err, drive.ErrPurgeScopeDenied) {
				p := NewProblem(http.StatusForbidden, "insufficient_scope", "this OAuth token is not permitted to retry permanent Trash purge jobs").
					WithHeader("WWW-Authenticate", `Bearer error="insufficient_scope"`)
				p.RequestID = logging.RequestIDFromContext(ctx)
				return nil, p
			}
			return nil, mapDriveError(ctx, deps, err)
		}
		return acceptedDriveJob(input.ID), nil
	})
	dismiss := driveWriteOperation("dismissDriveJob", http.MethodPost, driveJobsPath+"/{id}/dismiss", "Dismiss a failed S3 operation from Activity & Uploads")
	dismiss.DefaultStatus = http.StatusNoContent
	huma.Register(api, dismiss, func(ctx context.Context, input *getJobInput) (*struct{}, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DismissS3Job(ctx, principal.WorkspaceID, input.ID); err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return nil, nil
	})
}
