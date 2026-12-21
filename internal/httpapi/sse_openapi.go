package httpapi

import (
	"reflect"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	authenticatedSecurity = httpx.AuthenticatedSecurity()
	sessionSecurity       = httpx.SessionSecurity()
	bearerSecurity        = httpx.BearerSecurity()
)

func registerSecuritySchemes(oas *huma.OpenAPI) {
	httpx.RegisterSecuritySchemes(oas)
}

func registerNamedSchema[T any](reg huma.Registry, name string) *huma.Schema {
	return httpx.RegisterNamedSchema[T](reg, name)
}

// registerSSEOpenAPISchemas documents GET /api/v1/events and all SSE event
// envelope schemas in the Huma OpenAPI 3.1 contract so `outpost openapi dump`
// exports typed schemas for web and native clients.
func registerSSEOpenAPISchemas(api huma.API) {
	oas := api.OpenAPI()
	if oas.Components == nil {
		oas.Components = &huma.Components{}
	}
	reg := oas.Components.Schemas

	itemChangedRef := registerNamedSchema[sse.ItemChangedEvent](reg, "SSEItemChangedEvent")
	jobUpdatedRef := registerNamedSchema[sse.JobUpdatedEvent](reg, "SSEJobUpdatedEvent")
	syncStatusRef := registerNamedSchema[sse.SyncStatusEvent](reg, "SSESyncStatusEvent")
	previewReadyRef := registerNamedSchema[sse.PreviewReadyEvent](reg, "SSEPreviewReadyEvent")
	authExpiredRef := registerNamedSchema[sse.AuthExpiredEvent](reg, "SSEAuthExpiredEvent")
	resyncRequiredRef := registerNamedSchema[sse.ResyncRequiredEvent](reg, "SSEResyncRequiredEvent")
	mailCountsRef := registerNamedSchema[sse.MailCountsUpdatedEvent](reg, "SSEMailCountsUpdatedEvent")
	problemRef := reg.Schema(reflect.TypeFor[Problem](), true, "Problem")

	// Document 410 Gone (code: sync_cursor_expired) extensions on GET /api/v1/sync/changes.
	type syncCursorExpiredProblem struct {
		Problem
		PrunedBeforeSeq int64 `json:"pruned_before_seq" doc:"Highest workspace_changes sequence number pruned for this Workspace (inclusive). Any since < pruned_before_seq requires a full resync."`
		LatestSeq       int64 `json:"latest_seq" doc:"Latest known workspace_changes sequence number for this Workspace."`
	}
	cursorExpiredRef := registerNamedSchema[syncCursorExpiredProblem](reg, "SyncCursorExpiredProblem")
	if syncPath := oas.Paths["/api/v1/sync/changes"]; syncPath != nil && syncPath.Get != nil {
		if syncPath.Get.Responses == nil {
			syncPath.Get.Responses = make(map[string]*huma.Response)
		}
		syncPath.Get.Responses["410"] = &huma.Response{
			Description: "Sync cursor predates the retained workspace_changes horizon (code: sync_cursor_expired); client must perform a full resync.",
			Content: map[string]*huma.MediaType{
				ProblemContentType: {Schema: cursorExpiredRef},
			},
		}
	}

	// Register a top-level union schema describing all SSE event data payloads.
	// auth.revoked carries the same {"reason": string} payload shape as
	// SSEAuthExpiredEvent; appending a duplicate branch to response oneOf is
	// rejected by oasdiff (response-body-one-of-added) against v1.0.0.
	reg.Map()["SSEEventEnvelope"] = &huma.Schema{
		Title:       "SSEEventEnvelope",
		Description: "Union of JSON event data payloads emitted on GET /api/v1/events (event: item.changed, job.updated, sync.status, preview.ready, auth.expired, auth.revoked, resync.required, mail.counts_updated).",
		OneOf: []*huma.Schema{
			itemChangedRef,
			jobUpdatedRef,
			syncStatusRef,
			previewReadyRef,
			authExpiredRef,
			resyncRequiredRef,
			mailCountsRef,
		},
	}

	if oas.Paths == nil {
		oas.Paths = make(map[string]*huma.PathItem)
	}
	oas.Paths["/api/v1/events"] = &huma.PathItem{
		Get: &huma.Operation{
			OperationID: "streamEvents",
			Summary:     "Stream live Workspace events via Server-Sent Events",
			Description: "Authenticated per-User thin-signal SSE stream emitting item.changed (with monotonic seq as SSE id), job.updated, sync.status, preview.ready, auth.expired, auth.revoked, resync.required, and mail.counts_updated events plus ': ping' keepalives every 25s.",
			Tags:        []string{"Events"},
			Security:    authenticatedSecurity,
			Parameters: []*huma.Param{
				{
					Name:        "pillars",
					In:          "query",
					Description: "Optional comma-separated list of pillars to filter pillar-scoped events (e.g. mail,notes).",
					Schema:      &huma.Schema{Type: huma.TypeString},
				},
				{
					Name:        "Last-Event-ID",
					In:          "header",
					Description: "Last received workspace_changes sequence number for short-gap replay (<=200 events) or resync.required signaling.",
					Schema:      &huma.Schema{Type: huma.TypeString},
				},
			},
			Responses: map[string]*huma.Response{
				"200": {
					Description: "Server-Sent Events stream (text/event-stream).",
					Headers: map[string]*huma.Header{
						"Cache-Control":       {Description: "Always no-cache.", Schema: &huma.Schema{Type: huma.TypeString}},
						"X-Accel-Buffering":   {Description: "Always no to disable reverse-proxy buffering.", Schema: &huma.Schema{Type: huma.TypeString}},
						wsync.HeaderLatestSeq: {Description: "Latest workspace_changes sequence number for the authenticated Workspace observed right after this SSE stream registered.", Schema: &huma.Schema{Type: huma.TypeString}},
					},
					Content: map[string]*huma.MediaType{
						"text/event-stream": {
							Schema: &huma.Schema{Ref: "#/components/schemas/SSEEventEnvelope"},
						},
					},
				},
				"401": {
					Description: "Authentication required (RFC 9457 Problem Details).",
					Content: map[string]*huma.MediaType{
						ProblemContentType: {Schema: problemRef},
					},
				},
			},
		},
	}
}
