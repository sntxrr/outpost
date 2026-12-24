// Package adminstream implements Outpost's dedicated Admin-only Server-Sent
// Events hub. It is intentionally separate from internal/sse (the per-User
// Workspace event stream) so Instance-wide Admin telemetry, log lines, and job
// updates can never reach a non-Admin client.
//
// # Publishing events from Admin features
//
// Callers publish typed payloads with Hub.Publish(eventName, eventID, payload):
//
//   - Log tail (#363): Hub.PublishLog(entry) emits EventLogEntry ("log.entry")
//     with the entry's sequence number as the SSE id.
//   - System overview (#364): Hub.Publish(EventSystemOverview, "", snapshot)
//   - Monitoring readings (#365): Hub.Publish(EventSystemReading, "", reading)
//   - Instance job updates (#366): Hub.Publish(EventJobUpdated, "", jobUpdate)
//   - AI status updates (#860): Hub.Publish(EventAIStatus, "", aiStatus)
//
// Publish is safe for concurrent use, never blocks on slow subscribers, and is
// a no-op when no Admin subscriber is connected or after Shutdown.
package adminstream

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	// EventLogEntry carries one already-redacted structured log record.
	EventLogEntry = "log.entry"
	// EventSystemOverview carries an updated System overview snapshot.
	EventSystemOverview = "system.overview"
	// EventSystemReading carries one monitoring sampler reading.
	EventSystemReading = "system.reading"
	// EventJobUpdated carries an Instance-wide background job state change.
	EventJobUpdated = "job.updated"
	// EventAIStatus carries a privacy-safe Admin AI runtime status update
	// (helper state, embeddings backfill progress, or model download progress).
	EventAIStatus = "ai.status"
	// EventMobilePushUpdated carries a privacy-safe Admin mobile push status
	// snapshot when enrollment, operator notices, or revocation state changes.
	EventMobilePushUpdated = "mobile_push.updated"
	// EventAuthExpired is sent before closing a stream whose credential expired.
	EventAuthExpired = "auth.expired"

	DefaultPingInterval = 25 * time.Second
	DefaultBufferSize   = 256
)

// AdminAuthExpiredEvent is emitted right before closing an Admin SSE stream
// whose session or OAuth access token has expired.
type AdminAuthExpiredEvent struct {
	Reason string `json:"reason" doc:"Reason the Admin stream closed due to credential expiration."`
}

// AIStatusEvent is emitted on EventAIStatus ("ai.status") over the dedicated
// Admin-only SSE stream. All fields are strictly privacy-safe (aggregate counts,
// model/index metadata, helper state, and opaque job IDs — never Workspace
// content, titles, paths, subjects, or per-Workspace cursors).
type AIStatusEvent struct {
	Reason        string            `json:"reason" doc:"Category of AI status update (helper, backfill, reconfigure, download)."`
	Mode          string            `json:"mode,omitempty" doc:"Configured semantic search embeddings mode (disabled, built_in, external)."`
	State         string            `json:"state,omitempty" doc:"Live embeddings runtime state (off, starting, running, external, unhealthy, backoff, missing_binary, error)."`
	Model         string            `json:"model,omitempty" doc:"Effective configured embedding model name."`
	Error         string            `json:"error,omitempty" doc:"Redacted runtime status error when embeddings are degraded."`
	ErrorCode     string            `json:"error_code,omitempty" doc:"Machine-readable status error code when embeddings are degraded."`
	ActiveIndex   *AIIndexSummary   `json:"active_index,omitempty" doc:"Currently active embedding index metadata, if any."`
	BuildingIndex *AIIndexSummary   `json:"building_index,omitempty" doc:"In-progress building embedding index metadata during model switches, if any."`
	Backfill      *AIBackfillStatus `json:"backfill,omitempty" doc:"Privacy-safe aggregate embeddings backfill progress, if active or just completed."`
	Download      *AIDownloadStatus `json:"download,omitempty" doc:"Curated model download progress, if a model download is active or finished."`
	UpdatedAt     time.Time         `json:"updated_at" doc:"Timestamp when this status snapshot was emitted."`
}

// AIIndexSummary describes aggregate metadata for one embedding index generation.
type AIIndexSummary struct {
	ID                int64  `json:"id" doc:"Embedding index generation ID."`
	Model             string `json:"model" doc:"Embedding model name."`
	Dimensions        int    `json:"dimensions" doc:"Vector dimensions (for example 768 or 384)."`
	Status            string `json:"status" doc:"Index lifecycle status (building, active, retiring)."`
	ChunkCount        int64  `json:"chunk_count" doc:"Total indexed chunks in this generation."`
	ItemCount         int64  `json:"item_count" doc:"Total indexed items referencing this generation."`
	ApproxVectorBytes int64  `json:"approx_vector_bytes" doc:"Approximate stored float32 vector payload size in bytes."`
}

// AIBackfillStatus carries privacy-safe aggregate progress for embeddings.backfill.
type AIBackfillStatus struct {
	JobID          string   `json:"job_id,omitempty" doc:"Opaque background job ID for embeddings.backfill."`
	Status         string   `json:"status" doc:"Backfill lifecycle status (queued, running, completed, cancelled)."`
	IndexID        int64    `json:"index_id,omitempty" doc:"Target embedding index generation ID."`
	CurrentKind    string   `json:"current_kind,omitempty" doc:"Item kind currently being scanned (note, drive, mail)."`
	CompletedKinds []string `json:"completed_kinds,omitempty" doc:"Item kinds finished in the current backfill run."`
	Processed      int64    `json:"processed" doc:"Total items inspected so far."`
	Embedded       int64    `json:"embedded" doc:"Total items newly embedded so far."`
	Skipped        int64    `json:"skipped" doc:"Total items skipped via content-hash reuse or ineligibility."`
	Failed         int64    `json:"failed" doc:"Total items that failed and were requeued."`
	TotalEligible  int64    `json:"total_eligible,omitempty" doc:"Total eligible items across Notes, Drive, and Mail when known."`
}

// AIDownloadStatus carries privacy-safe progress for curated GGUF model downloads.
type AIDownloadStatus struct {
	JobID           string `json:"job_id,omitempty" doc:"Opaque background job ID for maintenance.download_ai_model."`
	ModelID         string `json:"model_id" doc:"Curated catalog model identifier."`
	Stage           string `json:"stage" doc:"Download stage (queued, downloading, verifying, ready, failed, cancelled)."`
	BytesDownloaded int64  `json:"bytes_downloaded" doc:"Bytes downloaded so far."`
	TotalBytes      int64  `json:"total_bytes" doc:"Expected total file size in bytes."`
	Error           string `json:"error,omitempty" doc:"Redacted error summary when stage is failed."`
}

// HubOptions configures the dedicated Admin-only SSE Hub.
type HubOptions struct {
	Clock              clock.Clock
	PingInterval       time.Duration
	BufferSize         int
	SessionStillActive func(context.Context, *authctx.Principal) bool
}

type subscriber struct {
	workspaceID string
	tokenID     string
	send        chan []byte
	done        <-chan struct{}
	cancel      context.CancelFunc
}

func (s *subscriber) disconnect() {
	s.cancel()
}

// Hub fans out Instance-wide Admin events over dedicated Admin-only SSE streams
// with bounded send buffers, clock-driven keepalives and token expiry, targeted
// session/workspace revocation, and clean shutdown.
type Hub struct {
	clock              clock.Clock
	pingInterval       time.Duration
	bufferSize         int
	sessionStillActive func(context.Context, *authctx.Principal) bool

	mu          sync.RWMutex
	closed      bool
	subscribers map[*subscriber]struct{}
	byWorkspace map[string]map[*subscriber]struct{}
	byToken     map[string]map[*subscriber]struct{}

	activeWG sync.WaitGroup
}

// NewHub constructs a dedicated Admin-only SSE Hub.
func NewHub(opts HubOptions) *Hub {
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	pingInterval := opts.PingInterval
	if pingInterval <= 0 {
		pingInterval = DefaultPingInterval
	}
	bufSize := opts.BufferSize
	if bufSize <= 0 {
		bufSize = DefaultBufferSize
	}
	return &Hub{
		clock:              clk,
		pingInterval:       pingInterval,
		bufferSize:         bufSize,
		sessionStillActive: opts.SessionStillActive,
		subscribers:        make(map[*subscriber]struct{}),
		byWorkspace:        make(map[string]map[*subscriber]struct{}),
		byToken:            make(map[string]map[*subscriber]struct{}),
	}
}

// ServeHTTP streams Server-Sent Events for an authenticated Admin Principal.
// Non-Admin and unauthenticated callers are rejected with RFC 9457 Problem
// Details even if called without surrounding middleware.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	principal, ok := authctx.FromContext(r.Context())
	if !ok || principal == nil {
		writeProblem(w, http.StatusUnauthorized, "unauthenticated", "authentication required")
		return
	}
	if !principal.IsAdmin {
		writeProblem(w, http.StatusForbidden, "admin_required", "Admin access required")
		return
	}

	streamCtx, cancel := context.WithCancel(r.Context())
	defer cancel()

	revocationID := principal.TokenID
	if principal.OAuthFamilyID != "" {
		revocationID = principal.OAuthFamilyID
	}
	sub := &subscriber{
		workspaceID: principal.WorkspaceID,
		tokenID:     revocationID,
		send:        make(chan []byte, h.bufferSize),
		done:        streamCtx.Done(),
		cancel:      cancel,
	}

	if !h.register(sub) {
		writeProblem(w, http.StatusServiceUnavailable, "service_unavailable", "server shutting down")
		return
	}
	defer func() {
		h.unregister(sub)
		h.activeWG.Done()
	}()

	if h.sessionStillActive != nil && !h.sessionStillActive(r.Context(), principal) {
		writeProblem(w, http.StatusUnauthorized, "unauthenticated", "authentication required")
		return
	}

	// Arm expiry timer and keepalive ticker before flushing HTTP 200 so tests
	// advancing a FakeClock after seeing 200 OK observe deterministic ticks.
	var expiryTimer clock.Timer
	var expiryCh <-chan time.Time
	alreadyExpired := false
	if principal.ExpiresAt != nil {
		exp := principal.ExpiresAt.UTC()
		remaining := exp.Sub(h.clock.Now().UTC())
		if remaining <= 0 {
			alreadyExpired = true
		} else {
			expiryTimer = h.clock.NewTimer(remaining)
			defer expiryTimer.Stop()
			if !h.clock.Now().UTC().Before(exp) {
				alreadyExpired = true
			} else {
				expiryCh = expiryTimer.C()
			}
		}
	}

	pingTicker := h.clock.NewTicker(h.pingInterval)
	defer pingTicker.Stop()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)

	rc := http.NewResponseController(w)
	writeFrame := func(data []byte) error {
		if err := streamCtx.Err(); err != nil {
			return err
		}
		_ = rc.SetWriteDeadline(time.Now().Add(5 * time.Second))
		defer rc.SetWriteDeadline(time.Time{})
		if len(data) != 0 {
			if _, err := w.Write(data); err != nil {
				return err
			}
		}
		return rc.Flush()
	}
	if err := writeFrame(nil); err != nil {
		return
	}

	if alreadyExpired {
		if frame, ok := formatEvent("", EventAuthExpired, AdminAuthExpiredEvent{Reason: "token_expired"}); ok {
			_ = writeFrame(frame)
		}
		return
	}

	for {
		select {
		case <-sub.done:
			return
		case <-r.Context().Done():
			return
		default:
		}

		select {
		case <-sub.done:
			return
		case <-r.Context().Done():
			return
		case <-expiryCh:
			if frame, ok := formatEvent("", EventAuthExpired, AdminAuthExpiredEvent{Reason: "token_expired"}); ok {
				_ = writeFrame(frame)
			}
			return
		case <-pingTicker.C():
			if h.sessionStillActive != nil && !h.sessionStillActive(streamCtx, principal) {
				if frame, ok := formatEvent("", EventAuthExpired, AdminAuthExpiredEvent{Reason: "session_revoked"}); ok {
					_ = writeFrame(frame)
				}
				return
			}
			if err := writeFrame([]byte(": ping\n\n")); err != nil {
				return
			}
		case frame := <-sub.send:
			if err := writeFrame(frame); err != nil {
				return
			}
		}
	}
}

// Publish fans out an Admin SSE event to every connected Admin subscriber.
// eventName must be non-empty; eventID is optional. payload is marshaled as
// JSON into the SSE data line. Publish never blocks on slow subscribers: any
// subscriber whose bounded send buffer is full is disconnected.
func (h *Hub) Publish(eventName, eventID string, payload any) {
	if h == nil || strings.TrimSpace(eventName) == "" {
		return
	}
	h.mu.RLock()
	empty := h.closed || len(h.subscribers) == 0
	h.mu.RUnlock()
	if empty {
		return
	}

	frame, ok := formatEvent(eventID, eventName, payload)
	if !ok {
		return
	}

	h.mu.Lock()
	if h.closed || len(h.subscribers) == 0 {
		h.mu.Unlock()
		return
	}
	var stalled []*subscriber
	for sub := range h.subscribers {
		select {
		case sub.send <- frame:
		default:
			stalled = append(stalled, sub)
		}
	}
	for _, sub := range stalled {
		h.removeLocked(sub)
	}
	h.mu.Unlock()

	for _, sub := range stalled {
		sub.disconnect()
	}
}

// PublishLog fans out one already-redacted log record as an EventLogEntry event
// using the entry's monotonic sequence number as the SSE id.
func (h *Hub) PublishLog(entry logging.LogEntry) {
	if h == nil {
		return
	}
	eventID := ""
	if entry.Seq > 0 {
		eventID = strconv.FormatInt(entry.Seq, 10)
	}
	h.Publish(EventLogEntry, eventID, entry)
}

// DisconnectToken immediately terminates all active Admin SSE streams bound to
// tokenID (web session ID or OAuth token family ID).
func (h *Hub) DisconnectToken(tokenID, _ string) {
	if h == nil || tokenID == "" {
		return
	}
	h.mu.Lock()
	subs := h.byToken[tokenID]
	var toDisconnect []*subscriber
	for sub := range subs {
		toDisconnect = append(toDisconnect, sub)
	}
	for _, sub := range toDisconnect {
		h.removeLocked(sub)
	}
	h.mu.Unlock()

	for _, sub := range toDisconnect {
		sub.disconnect()
	}
}

// DisconnectWorkspace immediately terminates all active Admin SSE streams for
// workspaceID (for example when an Admin User is suspended, deleted, or loses
// Admin privileges).
func (h *Hub) DisconnectWorkspace(workspaceID string) {
	if h == nil || workspaceID == "" {
		return
	}
	h.mu.Lock()
	subs := h.byWorkspace[workspaceID]
	var toDisconnect []*subscriber
	for sub := range subs {
		toDisconnect = append(toDisconnect, sub)
	}
	for _, sub := range toDisconnect {
		h.removeLocked(sub)
	}
	h.mu.Unlock()

	for _, sub := range toDisconnect {
		sub.disconnect()
	}
}

// Shutdown rejects new Admin SSE streams, disconnects all active streams, and
// waits for every ServeHTTP handler goroutine to exit.
func (h *Hub) Shutdown() {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.closed = true
	toDisconnect := make([]*subscriber, 0, len(h.subscribers))
	for sub := range h.subscribers {
		toDisconnect = append(toDisconnect, sub)
	}
	for _, sub := range toDisconnect {
		h.removeLocked(sub)
	}
	h.mu.Unlock()

	for _, sub := range toDisconnect {
		sub.disconnect()
	}
	h.activeWG.Wait()
}

// ActiveConnections returns the number of currently connected Admin SSE streams.
func (h *Hub) ActiveConnections() int {
	if h == nil {
		return 0
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.subscribers)
}

func (h *Hub) register(sub *subscriber) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	h.subscribers[sub] = struct{}{}
	if sub.workspaceID != "" {
		wsSet := h.byWorkspace[sub.workspaceID]
		if wsSet == nil {
			wsSet = make(map[*subscriber]struct{})
			h.byWorkspace[sub.workspaceID] = wsSet
		}
		wsSet[sub] = struct{}{}
	}
	if sub.tokenID != "" {
		tokSet := h.byToken[sub.tokenID]
		if tokSet == nil {
			tokSet = make(map[*subscriber]struct{})
			h.byToken[sub.tokenID] = tokSet
		}
		tokSet[sub] = struct{}{}
	}
	h.activeWG.Add(1)
	return true
}

func (h *Hub) unregister(sub *subscriber) {
	h.mu.Lock()
	h.removeLocked(sub)
	h.mu.Unlock()
	sub.disconnect()
}

func (h *Hub) removeLocked(sub *subscriber) {
	delete(h.subscribers, sub)
	if sub.workspaceID != "" {
		if wsSet := h.byWorkspace[sub.workspaceID]; wsSet != nil {
			delete(wsSet, sub)
			if len(wsSet) == 0 {
				delete(h.byWorkspace, sub.workspaceID)
			}
		}
	}
	if sub.tokenID != "" {
		if tokSet := h.byToken[sub.tokenID]; tokSet != nil {
			delete(tokSet, sub)
			if len(tokSet) == 0 {
				delete(h.byToken, sub.tokenID)
			}
		}
	}
}

func formatEvent(eventID, eventName string, payload any) ([]byte, bool) {
	data, err := json.Marshal(payload)
	if err != nil {
		return nil, false
	}
	var b strings.Builder
	if eventID != "" {
		cleanID := strings.NewReplacer("\r", "", "\n", "").Replace(eventID)
		fmt.Fprintf(&b, "id: %s\n", cleanID)
	}
	cleanName := strings.NewReplacer("\r", "", "\n", "").Replace(eventName)
	fmt.Fprintf(&b, "event: %s\n", cleanName)
	fmt.Fprintf(&b, "data: %s\n\n", data)
	return []byte(b.String()), true
}

func writeProblem(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type":   "https://outpost.dev/problems/" + code,
		"title":  http.StatusText(status),
		"status": status,
		"detail": detail,
		"code":   code,
	})
}
