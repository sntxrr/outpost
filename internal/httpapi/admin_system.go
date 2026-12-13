package httpapi

import (
	"context"
	"net/http"
	"reflect"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/system"
)

// SystemOverview is the OpenAPI-named response body of GET /api/v1/admin/system/overview.
type SystemOverview system.Overview

// SystemReading is the OpenAPI-named monitoring reading returned in
// GET /api/v1/admin/system/readings and emitted as "system.reading" on
// GET /api/v1/admin/events.
type SystemReading system.Reading

// SystemTotals is the OpenAPI-named running totals summary since Instance start-up.
type SystemTotals system.Totals

type getAdminSystemOverviewOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         SystemOverview
}

// AdminSystemReadingsResponseBody is the payload of GET /api/v1/admin/system/readings.
type AdminSystemReadingsResponseBody struct {
	Readings        []SystemReading `json:"readings" nullable:"false" doc:"In-memory monitoring readings in chronological order (oldest to newest). History starts fresh after every restart."`
	Capacity        int             `json:"capacity" minimum:"1" doc:"Maximum number of readings retained in the 24-hour in-memory ring buffer (1,440)."`
	IntervalSeconds int             `json:"interval_seconds" minimum:"1" doc:"Sampling cadence in seconds (60)."`
	StartedAt       time.Time       `json:"started_at" doc:"Timestamp when the monitoring sampler started (UTC RFC 3339)."`
	LatestSeq       int64           `json:"latest_seq" minimum:"0" doc:"Sequence number of the newest recorded reading, or 0 when the buffer is empty."`
	Totals          SystemTotals    `json:"totals" doc:"Monotonic running totals accumulated since start-up."`
}

type getAdminSystemReadingsInput struct {
	SinceSeq int64 `query:"since_seq" required:"false" minimum:"0" doc:"Return only readings strictly after this sequence number."`
}

type getAdminSystemReadingsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminSystemReadingsResponseBody
}

// AdminSystemLogsResponseBody is the payload of GET /api/v1/admin/system/logs.
type AdminSystemLogsResponseBody struct {
	Entries       []logging.LogEntry `json:"entries" nullable:"false" doc:"Redacted log entries matching the filter in chronological order (oldest to newest)."`
	Subsystems    []string           `json:"subsystems" nullable:"false" doc:"Sorted list of subsystems currently present in the in-memory log tail buffer."`
	Capacity      int                `json:"capacity" doc:"Maximum number of entries retained in the in-memory log tail buffer."`
	TotalBuffered int                `json:"total_buffered" doc:"Total number of entries currently held in the in-memory log tail buffer."`
	LatestSeq     int64              `json:"latest_seq" doc:"Sequence number of the newest recorded log entry, or 0 when empty."`
}

type getAdminSystemLogsInput struct {
	Level     string `query:"level" required:"false" enum:"debug,info,warn,error" doc:"Optional exact log level filter."`
	Subsystem string `query:"subsystem" required:"false" doc:"Optional case-insensitive subsystem filter (e.g. http, auth, drive, mail, sync)."`
	SinceSeq  int64  `query:"since_seq" required:"false" minimum:"0" doc:"Return only entries strictly after this sequence number."`
	Limit     int    `query:"limit" default:"1000" minimum:"1" maximum:"1000" doc:"Maximum number of newest matching entries to return (default 1000, max 1000)."`
}

type getAdminSystemLogsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminSystemLogsResponseBody
}

// registerAdminSystem mounts Admin System routes (overview, monitoring readings,
// log tail, and the Admin event stream).
//
// Mount JSON routes on adminAPI (or adminStepUpAPI when Step-up Re-authentication
// is required). Mount raw streaming routes on adminRoot (already wrapped with
// Admin auth middleware) and document their OpenAPI schemas on api if needed.
func registerAdminSystem(adminRoot chi.Router, api, adminAPI, _ huma.API, deps Dependencies) {
	overviewOp := accountOperation("getAdminSystemOverview", http.MethodGet, "/api/v1/admin/system/overview", "Read live Instance health, storage, media tools, and Storage Backends", adminTag)
	overviewOp.Description = "Returns Instance health, version, uptime, database and backup-folder sizes, free local disk space, detected optional media tools, live Storage Backend reachability, the most recent scheduled backup status when enabled, and per-User storage totals by category without exposing any private Workspace names or content."
	overviewOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(adminAPI, overviewOp, func(ctx context.Context, _ *struct{}) (*getAdminSystemOverviewOutput, error) {
		var svc *system.Service
		if deps.System != nil {
			svc = deps.System()
		}
		if svc == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "system overview unavailable")
		}
		overview, err := svc.Overview(ctx)
		if err != nil {
			if deps.Logger != nil {
				logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "failed to gather system overview", "error", err)
			}
			p := NewProblem(http.StatusInternalServerError, "internal_error", "failed to gather system overview")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		return &getAdminSystemOverviewOutput{
			CacheControl: "no-store",
			Body:         SystemOverview(overview),
		}, nil
	})

	readingsOp := accountOperation("getAdminSystemReadings", http.MethodGet, "/api/v1/admin/system/readings", "Read 24-hour in-memory Instance monitoring readings", adminTag)
	readingsOp.Description = "Returns the 24-hour in-memory ring buffer of 1-minute monitoring readings (processor, resident and Go heap memory, goroutines, uptime, database and backup-folder size, free local space, HTTP request status classes, ingress/egress bytes, and background sync throughput) plus monotonic running totals. Totals only — never client addresses, paths with IDs, or per-User records."
	readingsOp.Errors = []int{http.StatusServiceUnavailable}
	huma.Register(adminAPI, readingsOp, func(_ context.Context, input *getAdminSystemReadingsInput) (*getAdminSystemReadingsOutput, error) {
		var svc *system.Service
		if deps.System != nil {
			svc = deps.System()
		}
		var sampler *system.Sampler
		if svc != nil {
			sampler = svc.Sampler()
		}
		if sampler == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "system monitoring sampler unavailable")
		}
		snap := sampler.Snapshot(input.SinceSeq)
		readings := make([]SystemReading, len(snap.Readings))
		for i, r := range snap.Readings {
			readings[i] = SystemReading(r)
		}
		return &getAdminSystemReadingsOutput{
			CacheControl: "no-store",
			Body: AdminSystemReadingsResponseBody{
				Readings:        readings,
				Capacity:        snap.Capacity,
				IntervalSeconds: snap.IntervalSeconds,
				StartedAt:       snap.StartedAt,
				LatestSeq:       snap.LatestSeq,
				Totals:          SystemTotals(snap.Totals),
			},
		}, nil
	})

	logsOp := accountOperation("getAdminSystemLogs", http.MethodGet, "/api/v1/admin/system/logs", "Read recent redacted Instance log tail", adminTag)
	logsOp.Description = "Returns redacted log entries held in the 1,000-entry in-memory tail buffer, optionally filtered by level, subsystem, and sequence cursor."
	huma.Register(adminAPI, logsOp, func(_ context.Context, input *getAdminSystemLogsInput) (*getAdminSystemLogsOutput, error) {
		buf := logging.TailBufferFromLogger(deps.Logger)
		if buf == nil {
			return nil, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "log tail unavailable")
		}
		snap := buf.Snapshot(logging.TailFilter{
			Level:     input.Level,
			Subsystem: input.Subsystem,
			SinceSeq:  input.SinceSeq,
			Limit:     input.Limit,
		})
		return &getAdminSystemLogsOutput{
			CacheControl: "no-store",
			Body: AdminSystemLogsResponseBody{
				Entries:       snap.Entries,
				Subsystems:    snap.Subsystems,
				Capacity:      snap.Capacity,
				TotalBuffered: snap.TotalBuffered,
				LatestSeq:     snap.LatestSeq,
			},
		}, nil
	})

	// Dedicated Admin-only SSE stream (separate from the per-User /api/v1/events stream).
	adminRoot.Get("/api/v1/admin/events", func(w http.ResponseWriter, r *http.Request) {
		var hub *adminstream.Hub
		if deps.AdminStream != nil {
			hub = deps.AdminStream()
		}
		if hub == nil {
			WriteProblem(w, r, NewProblem(http.StatusServiceUnavailable, "service_unavailable", "admin event stream unavailable"))
			return
		}
		hub.ServeHTTP(w, r)
	})
	registerAdminStreamOpenAPISchemas(api)
}

func registerAdminStreamOpenAPISchemas(api huma.API) {
	oas := api.OpenAPI()
	if oas.Components == nil {
		oas.Components = &huma.Components{}
	}
	reg := oas.Components.Schemas

	logEntryRef := reg.Schema(reflect.TypeFor[logging.LogEntry](), true, "LogEntry")
	overviewRef := reg.Schema(reflect.TypeFor[SystemOverview](), true, "SystemOverview")
	readingRef := reg.Schema(reflect.TypeFor[SystemReading](), true, "SystemReading")
	authExpiredRef := registerNamedSchema[adminstream.AdminAuthExpiredEvent](reg, "AdminAuthExpiredEvent")
	problemRef := reg.Schema(reflect.TypeFor[Problem](), true, "Problem")

	// Keep ai.status and backup.updated documented in the description without
	// expanding the v1.0.0 AdminEventEnvelope oneOf so oasdiff stays
	// backward-compatible for strict OpenAPI 1.x clients.
	reg.Map()["AdminEventEnvelope"] = &huma.Schema{
		Title:       "AdminEventEnvelope",
		Description: "Union of JSON event data payloads emitted on GET /api/v1/admin/events (event: log.entry, system.overview, system.reading, job.updated, backup.updated, ai.status, auth.expired).",
		OneOf: []*huma.Schema{
			logEntryRef,
			overviewRef,
			readingRef,
			authExpiredRef,
		},
	}

	if oas.Paths == nil {
		oas.Paths = make(map[string]*huma.PathItem)
	}
	oas.Paths["/api/v1/admin/events"] = &huma.PathItem{
		Get: &huma.Operation{
			OperationID: "streamAdminEvents",
			Summary:     "Stream live Admin telemetry and log events via Server-Sent Events",
			Description: "Dedicated Admin-only SSE stream separate from the per-User Workspace stream. Emits redacted log.entry records, 1-minute system.reading and system.overview snapshots, Instance job events, backup.updated events, and ai.status events plus ': ping' keepalives every 25s.",
			Tags:        []string{adminTag},
			Security:    authenticatedSecurity,
			Responses: map[string]*huma.Response{
				"200": {
					Description: "Admin Server-Sent Events stream (text/event-stream).",
					Headers: map[string]*huma.Header{
						"Cache-Control":     {Description: "Always no-cache.", Schema: &huma.Schema{Type: huma.TypeString}},
						"X-Accel-Buffering": {Description: "Always no to disable reverse-proxy buffering.", Schema: &huma.Schema{Type: huma.TypeString}},
					},
					Content: map[string]*huma.MediaType{
						"text/event-stream": {
							Schema: &huma.Schema{Ref: "#/components/schemas/AdminEventEnvelope"},
						},
					},
				},
				"401": {
					Description: "Authentication required (RFC 9457 Problem Details).",
					Content: map[string]*huma.MediaType{
						ProblemContentType: {Schema: problemRef},
					},
				},
				"403": {
					Description: "Admin role required (RFC 9457 Problem Details).",
					Content: map[string]*huma.MediaType{
						ProblemContentType: {Schema: problemRef},
					},
				},
			},
		},
	}
}
