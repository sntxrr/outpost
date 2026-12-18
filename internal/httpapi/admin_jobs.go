package httpapi

import (
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/search"
)

const (
	adminJobsPath             = "/api/v1/admin/jobs"
	adminJobQueuesPath        = adminJobsPath + "/queues"
	adminJobClearFailedPath   = adminJobsPath + "/clear-failed"
	adminJobExportPath        = adminJobsPath + "/export"
	adminJobSearchReindexPath = adminJobsPath + "/search-reindex"
	adminJobsExportBatchSize  = 200
	auditJobRetried           = "admin.job_retried"
	auditJobCancelled         = "admin.job_cancelled"
	auditJobCleared           = "admin.job_cleared"
	auditJobsCleared          = "admin.jobs_cleared"
	auditSearchReindexQueued  = "admin.search_reindex_queued"
)

// AdminJobQueueCounts reports the number of background jobs in each lifecycle
// state for a single worker queue (pool).
type AdminJobQueueCounts struct {
	Queue     string `json:"queue" doc:"Worker queue (pool) name, such as io or maintenance."`
	Queued    int64  `json:"queued" doc:"Number of queued jobs waiting to run."`
	Running   int64  `json:"running" doc:"Number of currently running jobs."`
	Failed    int64  `json:"failed" doc:"Number of failed jobs."`
	Cancelled int64  `json:"cancelled" doc:"Number of cancelled jobs."`
	Succeeded int64  `json:"succeeded" doc:"Number of succeeded jobs."`
}

// AdminJob is the privacy-safe representation of a background job returned to
// Instance Admins. Job payloads, Workspace IDs, dedupe keys, and private
// Workspace contents are never included.
type AdminJob struct {
	ID                string     `json:"id" doc:"Type-prefixed UUIDv7 job identifier (job_...)."`
	Kind              string     `json:"kind" doc:"Background job kind (for example mail.sync or maintenance.prune_audit_logs)."`
	Queue             string     `json:"queue" doc:"Worker queue (pool) executing this job (io or maintenance)."`
	Status            string     `json:"status" enum:"queued,running,succeeded,failed,cancelled" doc:"Current lifecycle state of the job."`
	Attempts          int64      `json:"attempts" doc:"Number of execution attempts made so far."`
	MaxAttempts       int64      `json:"max_attempts" doc:"Maximum attempts allowed for this job."`
	CancelRequested   bool       `json:"cancel_requested" doc:"True when a running job has been marked to stop at its next checkpoint."`
	CancelRequestedAt *time.Time `json:"cancel_requested_at,omitempty" doc:"Timestamp when cancellation was requested for a running job (UTC RFC 3339)."`
	ClearedAt         *time.Time `json:"cleared_at,omitempty" doc:"Timestamp when an Admin cleared (acknowledged) this failed job (UTC RFC 3339)."`
	ErrorSummary      *string    `json:"error_summary,omitempty" doc:"Redacted error summary when retrying or failed. Never contains secrets or Workspace content."`
	RunAt             time.Time  `json:"run_at" doc:"Next scheduled execution time (UTC RFC 3339)."`
	CreatedAt         time.Time  `json:"created_at" doc:"Creation timestamp (UTC RFC 3339)."`
	UpdatedAt         time.Time  `json:"updated_at" doc:"Last state transition timestamp (UTC RFC 3339)."`
}

// AdminJobQueuesResponse is the payload of GET /api/v1/admin/jobs/queues.
type AdminJobQueuesResponse struct {
	Queues []AdminJobQueueCounts `json:"queues" nullable:"false" doc:"Per-queue background job counts broken down by state."`
}

// AdminJobsPage is the payload of GET /api/v1/admin/jobs.
type AdminJobsPage struct {
	Queues     []AdminJobQueueCounts `json:"queues" nullable:"false" doc:"Per-queue background job counts broken down by state."`
	Items      []AdminJob            `json:"items" nullable:"false" doc:"Background jobs matching the selected filters in this page, newest updated first."`
	NextCursor *string               `json:"next_cursor" doc:"Opaque keyset pagination cursor for the next page, or null when no more jobs exist."`
	HasMore    bool                  `json:"has_more" doc:"True when additional jobs exist beyond this page."`
}

// AdminJobUpdatedEvent is emitted on GET /api/v1/admin/events as event: job.updated
// whenever any Instance or Workspace background job changes lifecycle state,
// or when an Admin clears all failed jobs in bulk.
type AdminJobUpdatedEvent struct {
	Job              AdminJob              `json:"job" doc:"Updated privacy-safe job summary (for bulk clear, one of the newly cleared failed jobs)."`
	ClearedAllFailed bool                  `json:"cleared_all_failed,omitempty" doc:"True when an Admin cleared all failed jobs in bulk."`
	ClearedCount     int64                 `json:"cleared_count,omitempty" doc:"Number of failed jobs cleared when cleared_all_failed is true."`
	ClearedAt        *time.Time            `json:"cleared_at,omitempty" doc:"Timestamp when all failed jobs were cleared (UTC RFC 3339), set when cleared_all_failed is true."`
	Queues           []AdminJobQueueCounts `json:"queues,omitempty" doc:"Updated per-queue job counts across the Instance."`
}

// AdminClearFailedJobsResponse is the payload of POST /api/v1/admin/jobs/clear-failed.
type AdminClearFailedJobsResponse struct {
	ClearedCount int64                 `json:"cleared_count" doc:"Number of failed jobs cleared by this request."`
	ClearedAt    *time.Time            `json:"cleared_at,omitempty" doc:"Timestamp when the failed jobs were cleared (UTC RFC 3339), omitted when cleared_count is 0."`
	Queues       []AdminJobQueueCounts `json:"queues" nullable:"false" doc:"Updated per-queue background job counts across the Instance."`
}

type adminJobQueuesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminJobQueuesResponse
}

type adminJobsListInput struct {
	Status string `query:"status" required:"false" enum:"queued,running,failed,cancelled,succeeded" doc:"Optional job state filter (for example failed or queued). Omit to include all states."`
	Queue  string `query:"queue" required:"false" enum:"io,maintenance" doc:"Optional worker queue (pool) filter."`
	Cursor string `query:"cursor" required:"false" doc:"Opaque keyset pagination cursor from a previous response."`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200" doc:"Maximum number of jobs to return (default 50, max 200)."`
}

type adminJobsListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminJobsPage
}

type adminJobRetryInput struct {
	ID             string `path:"id" doc:"Background job ID (job_...)."`
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional retry key in UUID format, retained for 24 hours."`
}

type adminJobCancelInput struct {
	ID string `path:"id" doc:"Background job ID (job_...)."`
}

type adminJobClearInput struct {
	ID string `path:"id" doc:"Background job ID (job_...)."`
}

type adminClearFailedJobsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminClearFailedJobsResponse
}

// AdminSearchReindexRequest selects which search pillar(s) to rebuild.
type AdminSearchReindexRequest struct {
	Pillar string `json:"pillar,omitempty" required:"false" enum:"all,drive,notes,calendar,contacts,mail,tasks" doc:"Search pillar to rebuild (all, drive, notes, calendar, contacts, mail, or tasks). Omit or pass all to rebuild every pillar."`
}

type adminSearchReindexInput struct {
	IdempotencyKey string `header:"Idempotency-Key" required:"false" doc:"Optional retry key in UUID format, retained for 24 hours."`
	Body           AdminSearchReindexRequest
}

type adminJobOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminJob
}

// adminJobPublishMu orders Admin job events. Each publish reads the stored job
// and the queue counts and sends them while holding it, so an event never
// carries older state than one already sent.
var adminJobPublishMu sync.Mutex

// adminJobPublishReadTimeout bounds the reads made while holding
// adminJobPublishMu.
const adminJobPublishReadTimeout = 5 * time.Second

// PublishAdminJobUpdated publishes a redacted Instance-wide job update onto the
// dedicated Admin SSE stream when at least one Admin client is connected.
//
// job is the state its caller saw when the job changed. Callers run on
// different goroutines after their own commits, so a later change can be
// published first: the enqueuing request wakes the workers before it gets
// here, and a job that fails fast is announced as failed before the request
// announces it as queued. Sending that stale queued state last would take the
// job out of an Admin's Failed list. The event therefore carries the job as it
// is stored now. When the row is gone or cannot be read nothing is sent: a
// deleted job has no place in a list, and a guess could be the stale state.
// job is sent as given only when there is no manager to read from.
func PublishAdminJobUpdated(hub *adminstream.Hub, mgr *jobs.Manager, job jobs.Job) {
	if hub == nil || hub.ActiveConnections() == 0 {
		return
	}
	adminJobPublishMu.Lock()
	defer adminJobPublishMu.Unlock()
	var queues []AdminJobQueueCounts
	if mgr != nil {
		// Workers and requests wait here for their turn, so a stuck read
		// must not hold them.
		ctx, cancel := context.WithTimeout(context.Background(), adminJobPublishReadTimeout)
		defer cancel()
		current, err := mgr.GetJob(ctx, job.ID)
		if err != nil {
			if !errors.Is(err, jobs.ErrJobNotFound) {
				slog.Default().Warn("admin job update not published: reading the job failed", "job_id", job.ID, "error", err)
			}
			return
		}
		job = current
		if counts, err := mgr.QueueCounts(ctx); err == nil {
			queues = adminQueueCountsFromJobs(counts)
		}
	}
	hub.Publish(adminstream.EventJobUpdated, "", AdminJobUpdatedEvent{
		Job:    adminJobFromSummary(jobs.AdminSummaryFromJob(job)),
		Queues: queues,
	})
}

// PublishAdminJobsCleared publishes a bulk clear update onto the dedicated
// Admin SSE stream as event: job.updated when at least one Admin client is
// connected.
func PublishAdminJobsCleared(hub *adminstream.Hub, mgr *jobs.Manager, sample jobs.Job, clearedCount int64, clearedAt time.Time) {
	if hub == nil || hub.ActiveConnections() == 0 || clearedCount <= 0 {
		return
	}
	adminJobPublishMu.Lock()
	defer adminJobPublishMu.Unlock()
	var queues []AdminJobQueueCounts
	if mgr != nil {
		ctx, cancel := context.WithTimeout(context.Background(), adminJobPublishReadTimeout)
		defer cancel()
		if counts, err := mgr.QueueCounts(ctx); err == nil {
			queues = adminQueueCountsFromJobs(counts)
		}
	}
	utc := clearedAt.UTC()
	hub.Publish(adminstream.EventJobUpdated, "", AdminJobUpdatedEvent{
		Job:              adminJobFromSummary(jobs.AdminSummaryFromJob(sample)),
		ClearedAllFailed: true,
		ClearedCount:     clearedCount,
		ClearedAt:        &utc,
		Queues:           queues,
	})
}

// registerAdminJobs mounts Admin Jobs routes (queue counts, failed/queued lists,
// retry, cancel, clear, clear-failed, export, and search reindex).
//
// Mount JSON routes on adminAPI (or adminStepUpAPI when Step-up Re-authentication
// is required). Raw chi routes can use adminRoot (already wrapped with Admin auth
// middleware) with OpenAPI schemas documented on api.
func registerAdminJobs(adminRoot chi.Router, api, adminAPI, _ huma.API, deps Dependencies) {
	problemContent := map[string]*huma.MediaType{
		ProblemContentType: {Schema: registerNamedSchema[Problem](adminAPI.OpenAPI().Components.Schemas, "Problem")},
	}

	// Document AdminJobUpdatedEvent in the Admin SSE union schema so generated
	// OpenAPI and TypeScript types cover event: job.updated.
	if oas := api.OpenAPI(); oas != nil && oas.Components != nil && oas.Components.Schemas != nil {
		reg := oas.Components.Schemas
		jobEventRef := registerNamedSchema[AdminJobUpdatedEvent](reg, "AdminJobUpdatedEvent")
		if env, ok := reg.Map()["AdminEventEnvelope"]; ok && env != nil {
			env.OneOf = append(env.OneOf, jobEventRef)
		}
	}

	queuesOp := accountOperation("getAdminJobQueues", http.MethodGet, adminJobQueuesPath, "Get per-queue background job counts", adminTag)
	queuesOp.Description = "Returns per-queue background job counts grouped by lifecycle state (queued, running, failed, cancelled, succeeded)."
	queuesOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden}
	huma.Register(adminAPI, queuesOp, func(ctx context.Context, _ *struct{}) (*adminJobQueuesOutput, error) {
		mgr, _, err := availableAdminJobs(ctx, deps)
		if err != nil {
			return nil, err
		}
		counts, err := mgr.QueueCounts(ctx)
		if err != nil {
			return nil, internalAdminJobsError(ctx, deps.Logger, "failed to load job queue counts", err)
		}
		return &adminJobQueuesOutput{
			CacheControl: "no-store",
			Body: AdminJobQueuesResponse{
				Queues: adminQueueCountsFromJobs(counts),
			},
		}, nil
	})

	listOp := accountOperation("listAdminJobs", http.MethodGet, adminJobsPath, "List background jobs and per-queue counts", adminTag)
	listOp.Description = "Returns per-queue job counts by state and a keyset-paginated list of background jobs (newest updated first) with redacted error summaries and no payload or Workspace content."
	listOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity}
	huma.Register(adminAPI, listOp, func(ctx context.Context, input *adminJobsListInput) (*adminJobsListOutput, error) {
		mgr, store, err := availableAdminJobs(ctx, deps)
		if err != nil {
			return nil, err
		}
		cursor, limit, err := parseAdminCursor(ctx, input.Cursor, input.Limit, id.PrefixJob)
		if err != nil {
			return nil, err
		}
		statusFilter := strings.TrimSpace(input.Status)
		if statusFilter != "" && !jobs.ValidStatus(statusFilter) {
			p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "status must be queued, running, failed, cancelled, or succeeded")
			p.Errors = []FieldError{{Location: "query.status", Message: "invalid job status", Code: "invalid_status"}}
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		queueFilter := strings.TrimSpace(input.Queue)
		if queueFilter != "" && !jobs.ValidPool(queueFilter) {
			p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "queue must be io or maintenance")
			p.Errors = []FieldError{{Location: "query.queue", Message: "invalid job queue", Code: "invalid_queue"}}
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}

		var (
			counts []jobs.QueueCounts
			rows   []jobs.AdminJobSummary
		)
		if err := store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var qerr error
			counts, qerr = mgr.QueueCountsTx(ctx, q)
			if qerr != nil {
				return qerr
			}
			rows, qerr = mgr.ListAdminJobsTx(ctx, q, jobs.AdminListFilter{
				Status:     jobs.Status(statusFilter),
				Pool:       jobs.Pool(queueFilter),
				BeforeTime: cursor.Timestamp,
				BeforeID:   cursor.ID,
				Limit:      int64(limit + 1),
			})
			return qerr
		}); err != nil {
			return nil, internalAdminJobsError(ctx, deps.Logger, "failed to list background jobs", err)
		}

		page, err := pagination.BuildPage(rows, limit, func(r jobs.AdminJobSummary) pagination.Cursor {
			return pagination.Cursor{Timestamp: r.UpdatedAtRaw, ID: r.ID}
		})
		if err != nil {
			return nil, internalAdminJobsError(ctx, deps.Logger, "failed to encode job pagination cursor", err)
		}

		items := make([]AdminJob, 0, len(page.Items))
		for _, r := range page.Items {
			items = append(items, adminJobFromSummary(r))
		}
		return &adminJobsListOutput{
			CacheControl: "no-store",
			Body: AdminJobsPage{
				Queues:     adminQueueCountsFromJobs(counts),
				Items:      items,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
		}, nil
	})

	retryOp := accountOperation("retryAdminJob", http.MethodPost, adminJobsPath+"/{id}/retry", "Retry a failed background job", adminTag)
	retryOp.Description = "Re-queues a failed background job for immediate execution, accepts an Idempotency-Key header, and writes an audit entry."
	retryOp.Responses = map[string]*huma.Response{
		"default": {Description: "Error", Content: problemContent},
		"404":     {Description: "Job not found", Content: problemContent},
		"409":     {Description: "Job cannot be retried in its current state or has an active duplicate", Content: problemContent},
		"422":     {Description: "Invalid or conflicting Idempotency-Key", Content: problemContent},
	}
	retryOp.Middlewares = huma.Middlewares{transactionalCreation(deps, true, false)}
	huma.Register(adminAPI, retryOp, func(ctx context.Context, input *adminJobRetryInput) (*adminJobOutput, error) {
		mgr, _, err := availableAdminJobs(ctx, deps)
		if err != nil {
			return nil, err
		}
		principal, ok := authctx.FromContext(ctx)
		if !ok || principal == nil {
			return nil, NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}

		retried, err := mgr.RetryJobTx(ctx, q, input.ID)
		if err != nil {
			return nil, mapAdminJobMutationError(ctx, deps.Logger, err)
		}
		if err := recordAdminJobAuditTx(ctx, q, deps, principal, auditJobRetried, retried, "", nil); err != nil {
			return nil, internalAdminJobsError(ctx, deps.Logger, "failed to record job retry audit entry", err)
		}
		return &adminJobOutput{
			CacheControl: "no-store",
			Body:         adminJobFromSummary(jobs.AdminSummaryFromJob(retried)),
		}, nil
	})

	cancelOp := accountOperation("cancelAdminJob", http.MethodPost, adminJobsPath+"/{id}/cancel", "Cancel a queued or running background job", adminTag)
	cancelOp.Description = "Cancels a queued job immediately or marks a running job to stop at its next cooperative checkpoint, and writes an audit entry."
	cancelOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusConflict}
	huma.Register(adminAPI, cancelOp, func(ctx context.Context, input *adminJobCancelInput) (*adminJobOutput, error) {
		mgr, store, err := availableAdminJobs(ctx, deps)
		if err != nil {
			return nil, err
		}
		principal, ok := authctx.FromContext(ctx)
		if !ok || principal == nil {
			return nil, NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
		}

		var updated jobs.Job
		err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var (
				prevStatus jobs.Status
				cerr       error
			)
			updated, prevStatus, cerr = mgr.CancelJobTx(ctx, q, input.ID)
			if cerr != nil {
				return cerr
			}
			return recordAdminJobAuditTx(ctx, q, deps, principal, auditJobCancelled, updated, prevStatus, nil)
		})
		if err != nil {
			return nil, mapAdminJobMutationError(ctx, deps.Logger, err)
		}
		return &adminJobOutput{
			CacheControl: "no-store",
			Body:         adminJobFromSummary(jobs.AdminSummaryFromJob(updated)),
		}, nil
	})

	clearOp := accountOperation("clearAdminJob", http.MethodPost, adminJobsPath+"/{id}/clear", "Clear a failed background job", adminTag)
	clearOp.Description = "Clears (acknowledges) a failed background job so it leaves the Failed view and count and can no longer be retried, broadcasts the update on the Admin stream, and writes an audit entry."
	clearOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusConflict}
	huma.Register(adminAPI, clearOp, func(ctx context.Context, input *adminJobClearInput) (*adminJobOutput, error) {
		mgr, store, err := availableAdminJobs(ctx, deps)
		if err != nil {
			return nil, err
		}
		principal, ok := authctx.FromContext(ctx)
		if !ok || principal == nil {
			return nil, NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
		}

		var cleared jobs.Job
		err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var cerr error
			cleared, cerr = mgr.ClearJobTx(ctx, q, input.ID)
			if cerr != nil {
				return cerr
			}
			return recordAdminJobAuditTx(ctx, q, deps, principal, auditJobCleared, cleared, "", nil)
		})
		if err != nil {
			return nil, mapAdminJobMutationError(ctx, deps.Logger, err)
		}
		return &adminJobOutput{
			CacheControl: "no-store",
			Body:         adminJobFromSummary(jobs.AdminSummaryFromJob(cleared)),
		}, nil
	})

	clearAllOp := accountOperation("clearFailedAdminJobs", http.MethodPost, adminJobClearFailedPath, "Clear all failed background jobs", adminTag)
	clearAllOp.Description = "Clears (acknowledges) every uncleared failed background job across all queues so they leave the Failed view and count and can no longer be retried, broadcasts the update on the Admin stream, and writes an audit entry."
	clearAllOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden}
	huma.Register(adminAPI, clearAllOp, func(ctx context.Context, _ *struct{}) (*adminClearFailedJobsOutput, error) {
		mgr, store, err := availableAdminJobs(ctx, deps)
		if err != nil {
			return nil, err
		}
		principal, ok := authctx.FromContext(ctx)
		if !ok || principal == nil {
			return nil, NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
		}

		var (
			clearedCount int64
			clearedAt    time.Time
			counts       []jobs.QueueCounts
		)
		err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var cerr error
			clearedCount, clearedAt, cerr = mgr.ClearAllFailedJobsTx(ctx, q)
			if cerr != nil {
				return cerr
			}
			counts, cerr = mgr.QueueCountsTx(ctx, q)
			if cerr != nil {
				return cerr
			}
			if clearedCount > 0 {
				return recordAdminJobsBulkClearAuditTx(ctx, q, deps, principal, clearedCount)
			}
			return nil
		})
		if err != nil {
			return nil, internalAdminJobsError(ctx, deps.Logger, "failed to clear failed background jobs", err)
		}
		var clearedAtPtr *time.Time
		if clearedCount > 0 {
			utc := clearedAt.UTC()
			clearedAtPtr = &utc
		}
		return &adminClearFailedJobsOutput{
			CacheControl: "no-store",
			Body: AdminClearFailedJobsResponse{
				ClearedCount: clearedCount,
				ClearedAt:    clearedAtPtr,
				Queues:       adminQueueCountsFromJobs(counts),
			},
		}, nil
	})

	reindexOp := accountOperation("reindexAdminSearch", http.MethodPost, adminJobSearchReindexPath, "Queue a search index rebuild", adminTag)
	reindexOp.Description = "Enqueues a maintenance job to rebuild search indexes for one pillar or all pillars from canonical source rows, accepts an Idempotency-Key header, and writes an audit entry."
	reindexOp.DefaultStatus = http.StatusAccepted
	reindexOp.Responses = map[string]*huma.Response{
		"default": {Description: "Error", Content: problemContent},
		"409":     {Description: "A search index rebuild job is already queued or running", Content: problemContent},
		"422":     {Description: "Invalid pillar or invalid/conflicting Idempotency-Key", Content: problemContent},
	}
	reindexOp.Middlewares = huma.Middlewares{transactionalCreation(deps, true, false)}
	huma.Register(adminAPI, reindexOp, func(ctx context.Context, input *adminSearchReindexInput) (*adminJobOutput, error) {
		mgr, _, err := availableAdminJobs(ctx, deps)
		if err != nil {
			return nil, err
		}
		principal, ok := authctx.FromContext(ctx)
		if !ok || principal == nil {
			return nil, NewProblem(http.StatusUnauthorized, "unauthenticated", "authentication required")
		}
		q, err := httpx.CreationTx(ctx, deps.Logger)
		if err != nil {
			return nil, err
		}

		queued, pillar, err := search.EnqueueReindexTx(ctx, mgr, q, input.Body.Pillar)
		if err != nil {
			if errors.Is(err, search.ErrInvalidPillar) {
				p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
				p.Errors = []FieldError{{Location: "body.pillar", Message: err.Error(), Code: "invalid_pillar"}}
				p.RequestID = logging.RequestIDFromContext(ctx)
				return nil, p
			}
			if errors.Is(err, jobs.ErrJobBusy) {
				return nil, mapAdminJobMutationError(ctx, deps.Logger, err)
			}
			return nil, internalAdminJobsError(ctx, deps.Logger, "failed to enqueue search index rebuild", err)
		}
		if err := recordAdminJobAuditTx(ctx, q, deps, principal, auditSearchReindexQueued, queued, "", map[string]string{"pillar": string(pillar)}); err != nil {
			return nil, internalAdminJobsError(ctx, deps.Logger, "failed to record search reindex audit entry", err)
		}
		return &adminJobOutput{
			CacheControl: "no-store",
			Body:         adminJobFromSummary(jobs.AdminSummaryFromJob(queued)),
		}, nil
	})

	// Raw Admin-only download route streaming every uncleared failed job across
	// all queues in the same redacted shape as GET /api/v1/admin/jobs.
	adminRoot.Get(adminJobExportPath, func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		query := r.URL.Query()
		if len(query["format"]) > 1 {
			p := NewProblem(http.StatusBadRequest, "invalid_format", "format must be json or csv")
			p.Errors = []FieldError{{Location: "query.format", Message: "format must be json or csv", Code: "invalid_format"}}
			WriteProblem(w, r, p)
			return
		}
		format := strings.ToLower(strings.TrimSpace(query.Get("format")))
		if format == "" {
			format = "json"
		}
		if format != "json" && format != "csv" {
			p := NewProblem(http.StatusBadRequest, "invalid_format", "format must be json or csv")
			p.Errors = []FieldError{{Location: "query.format", Message: "format must be json or csv", Code: "invalid_format"}}
			WriteProblem(w, r, p)
			return
		}

		mgr, store, err := availableAdminJobs(ctx, deps)
		if err != nil {
			var prob *Problem
			if errors.As(err, &prob) {
				WriteProblem(w, r, prob)
				return
			}
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "job runner unavailable"))
			return
		}

		if query.Get("check") == "true" {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.WriteHeader(http.StatusNoContent)
			return
		}

		started := false
		err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return streamAdminFailedJobsExport(ctx, mgr, q, w, format, &started)
		})
		switch {
		case err == nil:
			return
		case started:
			if ctx.Err() == nil {
				if deps.Logger != nil {
					logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "failed jobs export failed mid-stream", "format", format, "error", err)
				}
				panic(http.ErrAbortHandler)
			}
		default:
			if deps.Logger != nil {
				logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "failed to export failed jobs", "format", format, "error", err)
			}
			WriteProblem(w, r, NewProblem(http.StatusInternalServerError, "internal_error", "failed to export failed jobs"))
		}
	})
	registerAdminJobsExportOpenAPI(api)
}

func registerAdminJobsExportOpenAPI(api huma.API) {
	oas := api.OpenAPI()
	if oas == nil {
		return
	}
	if oas.Components == nil {
		oas.Components = &huma.Components{}
	}
	reg := oas.Components.Schemas
	jobRef := reg.Schema(reflect.TypeFor[AdminJob](), true, "AdminJob")
	problemRef := reg.Schema(reflect.TypeFor[Problem](), true, "Problem")
	problemContent := map[string]*huma.MediaType{
		ProblemContentType: {Schema: problemRef},
	}
	stringType := &huma.Schema{Type: huma.TypeString}

	if oas.Paths == nil {
		oas.Paths = make(map[string]*huma.PathItem)
	}
	oas.Paths[adminJobExportPath] = &huma.PathItem{
		Get: &huma.Operation{
			OperationID: "exportAdminFailedJobs",
			Summary:     "Export every uncleared failed background job as JSON or CSV",
			Description: "Streams every uncleared failed background job across all queues (newest updated first) in the redacted AdminJob shape as a JSON array or CSV attachment.",
			Tags:        []string{adminTag},
			Security:    authenticatedSecurity,
			Parameters: []*huma.Param{
				{
					Name:        "format",
					In:          "query",
					Required:    false,
					Description: "Export file format (json or csv). Defaults to json.",
					Schema: &huma.Schema{
						Type:    huma.TypeString,
						Default: "json",
						Enum:    []any{"json", "csv"},
					},
				},
				{
					Name:        "check",
					In:          "query",
					Required:    false,
					Description: "Validate authorization, availability, and format, returning 204 without streaming the export.",
					Schema:      &huma.Schema{Type: huma.TypeBoolean},
				},
			},
			Responses: map[string]*huma.Response{
				"200": {
					Description: "Streamed JSON or CSV export of all uncleared failed background jobs.",
					Headers: map[string]*huma.Header{
						"Cache-Control":          {Description: "Always no-store.", Schema: stringType},
						"Content-Disposition":    {Description: "Attachment filename for the requested format.", Schema: stringType},
						"X-Content-Type-Options": {Description: "Always nosniff.", Schema: stringType},
					},
					Content: map[string]*huma.MediaType{
						"application/json": {Schema: &huma.Schema{Type: huma.TypeArray, Items: jobRef}},
						"text/csv":         {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}},
					},
				},
				"204": {
					Description: "Export pre-flight check succeeded (when check=true). No export body was streamed.",
					Headers: map[string]*huma.Header{
						"Cache-Control":          {Description: "Always no-store.", Schema: stringType},
						"X-Content-Type-Options": {Description: "Always nosniff.", Schema: stringType},
					},
				},
				"400": {
					Description: "Invalid export format (RFC 9457 Problem Details).",
					Content:     problemContent,
				},
				"401": {
					Description: "Authentication required (RFC 9457 Problem Details).",
					Content:     problemContent,
				},
				"403": {
					Description: "Admin role required (RFC 9457 Problem Details).",
					Content:     problemContent,
				},
				"503": {
					Description: "Job runner unavailable (RFC 9457 Problem Details).",
					Content:     problemContent,
				},
			},
		},
	}
}

func streamAdminFailedJobsExport(
	ctx context.Context,
	mgr *jobs.Manager,
	q *sqlcgen.Queries,
	w http.ResponseWriter,
	format string,
	started *bool,
) error {
	cursor := pagination.Cursor{Timestamp: "~", ID: "~"}
	fetchBatch := func(cur pagination.Cursor) ([]jobs.AdminJobSummary, error) {
		return mgr.ListAdminJobsTx(ctx, q, jobs.AdminListFilter{
			Status:     jobs.StatusFailed,
			BeforeTime: cur.Timestamp,
			BeforeID:   cur.ID,
			Limit:      adminJobsExportBatchSize,
		})
	}

	rows, err := fetchBatch(cursor)
	if err != nil {
		return err
	}

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if format == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="outpost-failed-jobs.csv"`)
	} else {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="outpost-failed-jobs.json"`)
	}
	w.WriteHeader(http.StatusOK)
	*started = true

	flusher, _ := w.(http.Flusher)

	if format == "csv" {
		cw := csv.NewWriter(w)
		if err := cw.Write([]string{
			"id", "kind", "queue", "status", "attempts", "max_attempts",
			"error_summary", "run_at", "created_at", "updated_at",
		}); err != nil {
			return err
		}
		for {
			for _, row := range rows {
				job := adminJobFromSummary(row)
				if err := cw.Write([]string{
					csvSafeCell(job.ID),
					csvSafeCell(job.Kind),
					csvSafeCell(job.Queue),
					csvSafeCell(job.Status),
					strconv.FormatInt(job.Attempts, 10),
					strconv.FormatInt(job.MaxAttempts, 10),
					csvSafeCell(ptrStringValue(job.ErrorSummary)),
					csvSafeCell(job.RunAt.UTC().Format(time.RFC3339Nano)),
					csvSafeCell(job.CreatedAt.UTC().Format(time.RFC3339Nano)),
					csvSafeCell(job.UpdatedAt.UTC().Format(time.RFC3339Nano)),
				}); err != nil {
					return err
				}
			}
			cw.Flush()
			if err := cw.Error(); err != nil {
				return err
			}
			if flusher != nil {
				flusher.Flush()
			}
			if len(rows) < adminJobsExportBatchSize {
				return nil
			}
			last := rows[len(rows)-1]
			cursor = pagination.Cursor{Timestamp: last.UpdatedAtRaw, ID: last.ID}
			rows, err = fetchBatch(cursor)
			if err != nil {
				return err
			}
		}
	}

	if _, err := io.WriteString(w, "["); err != nil {
		return err
	}
	first := true
	for {
		for _, row := range rows {
			job := adminJobFromSummary(row)
			encoded, err := json.Marshal(job)
			if err != nil {
				return err
			}
			if !first {
				if _, err := io.WriteString(w, ",\n"); err != nil {
					return err
				}
			} else {
				if _, err := io.WriteString(w, "\n"); err != nil {
					return err
				}
				first = false
			}
			if _, err := w.Write(encoded); err != nil {
				return err
			}
		}
		if flusher != nil {
			flusher.Flush()
		}
		if len(rows) < adminJobsExportBatchSize {
			break
		}
		last := rows[len(rows)-1]
		cursor = pagination.Cursor{Timestamp: last.UpdatedAtRaw, ID: last.ID}
		rows, err = fetchBatch(cursor)
		if err != nil {
			return err
		}
	}
	if !first {
		if _, err := io.WriteString(w, "\n"); err != nil {
			return err
		}
	}
	_, err = io.WriteString(w, "]\n")
	return err
}

func availableAdminJobs(ctx context.Context, deps Dependencies) (*jobs.Manager, *db.Store, error) {
	var mgr *jobs.Manager
	if deps.Jobs != nil {
		mgr = deps.Jobs()
	}
	var store *db.Store
	if deps.Store != nil {
		store = deps.Store()
	}
	if mgr == nil || store == nil {
		p := NewProblem(http.StatusServiceUnavailable, "service_unavailable", "job runner unavailable")
		p.RequestID = logging.RequestIDFromContext(ctx)
		return nil, nil, p
	}
	return mgr, store, nil
}

func adminQueueCountsFromJobs(counts []jobs.QueueCounts) []AdminJobQueueCounts {
	out := make([]AdminJobQueueCounts, 0, len(counts))
	for _, c := range counts {
		out = append(out, AdminJobQueueCounts{
			Queue:     string(c.Queue),
			Queued:    c.Queued,
			Running:   c.Running,
			Failed:    c.Failed,
			Cancelled: c.Cancelled,
			Succeeded: c.Succeeded,
		})
	}
	return out
}

func adminJobFromSummary(s jobs.AdminJobSummary) AdminJob {
	return AdminJob{
		ID:                s.ID,
		Kind:              s.Kind,
		Queue:             string(s.Pool),
		Status:            string(s.Status),
		Attempts:          s.Attempts,
		MaxAttempts:       s.MaxAttempts,
		CancelRequested:   s.CancelRequestedAt != nil,
		CancelRequestedAt: s.CancelRequestedAt,
		ClearedAt:         s.ClearedAt,
		ErrorSummary:      s.ErrorSummary,
		RunAt:             s.RunAt.UTC(),
		CreatedAt:         s.CreatedAt.UTC(),
		UpdatedAt:         s.UpdatedAt.UTC(),
	}
}

func recordAdminJobAuditTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	deps Dependencies,
	principal *authctx.Principal,
	action string,
	job jobs.Job,
	previousStatus jobs.Status,
	extra map[string]string,
) error {
	audID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	meta := map[string]string{
		"kind":  job.Kind,
		"queue": string(job.Pool),
	}
	if previousStatus != "" {
		meta["previous_status"] = string(previousStatus)
	}
	for k, v := range extra {
		meta[k] = v
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	if deps.Clock != nil {
		now = deps.Clock.Now().UTC()
	}
	clientIP := strings.TrimSpace(ClientInfoFromContext(ctx).IP)
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           audID,
		WorkspaceID:  sql.NullString{},
		ActorType:    "user",
		ActorID:      principal.UserID,
		Action:       action,
		TargetType:   sql.NullString{String: "job", Valid: true},
		TargetID:     sql.NullString{String: job.ID, Valid: true},
		ClientIp:     sql.NullString{String: clientIP, Valid: clientIP != ""},
		MetadataJson: string(metaBytes),
		CreatedAt:    db.FormatTime(now),
	})
}

func recordAdminJobsBulkClearAuditTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	deps Dependencies,
	principal *authctx.Principal,
	clearedCount int64,
) error {
	audID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	metaBytes, err := json.Marshal(map[string]any{
		"cleared_count": clearedCount,
	})
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	if deps.Clock != nil {
		now = deps.Clock.Now().UTC()
	}
	clientIP := strings.TrimSpace(ClientInfoFromContext(ctx).IP)
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           audID,
		WorkspaceID:  sql.NullString{},
		ActorType:    "user",
		ActorID:      principal.UserID,
		Action:       auditJobsCleared,
		TargetType:   sql.NullString{String: "job", Valid: true},
		TargetID:     sql.NullString{},
		ClientIp:     sql.NullString{String: clientIP, Valid: clientIP != ""},
		MetadataJson: string(metaBytes),
		CreatedAt:    db.FormatTime(now),
	})
}

func mapAdminJobMutationError(ctx context.Context, logger interface {
	ErrorContext(context.Context, string, ...any)
}, err error) error {
	var p *Problem
	switch {
	case errors.Is(err, jobs.ErrJobNotFound):
		p = NewProblem(http.StatusNotFound, "not_found", "job not found")
	case errors.Is(err, jobs.ErrJobCleared):
		p = NewProblem(http.StatusConflict, "job_not_retryable", "cleared jobs cannot be retried")
	case errors.Is(err, jobs.ErrJobNotRetryable):
		p = NewProblem(http.StatusConflict, "job_not_retryable", "only failed jobs can be retried")
	case errors.Is(err, jobs.ErrJobNotClearable):
		p = NewProblem(http.StatusConflict, "job_not_clearable", "only uncleared failed jobs can be cleared")
	case errors.Is(err, jobs.ErrJobBusy):
		p = NewProblem(http.StatusConflict, "job_already_active", "a job with the same work is already queued or running")
	case errors.Is(err, jobs.ErrJobNotCancellable):
		p = NewProblem(http.StatusConflict, "job_not_cancellable", "only queued or running jobs can be cancelled")
	default:
		if logger != nil {
			logger.ErrorContext(ctx, "admin job action failed", "error", err)
		}
		p = NewProblem(http.StatusInternalServerError, "internal_error", "failed to update background job")
	}
	p.RequestID = logging.RequestIDFromContext(ctx)
	return p
}

func internalAdminJobsError(ctx context.Context, logger interface {
	ErrorContext(context.Context, string, ...any)
}, msg string, err error) error {
	if logger != nil {
		logger.ErrorContext(ctx, msg, "error", err)
	}
	p := NewProblem(http.StatusInternalServerError, "internal_error", msg)
	p.RequestID = logging.RequestIDFromContext(ctx)
	return p
}
