package sse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	EventItemChanged    = "item.changed"
	EventJobUpdated     = "job.updated"
	EventSyncStatus     = "sync.status"
	EventPreviewReady   = "preview.ready"
	EventAuthExpired    = "auth.expired"
	EventAuthRevoked    = "auth.revoked"
	EventResyncRequired = "resync.required"
	// EventMailCountsUpdated carries a Mail Account's folder counts, never message content.
	EventMailCountsUpdated = "mail.counts_updated"

	DefaultPingInterval = 25 * time.Second
	DefaultBufferSize   = 64
	DefaultMaxReplay    = 200
)

// ItemChangedEvent is the thin-signal SSE payload for event: item.changed.
type ItemChangedEvent struct {
	Seq          int64   `json:"seq" doc:"Monotonic workspace_changes sequence number matching SSE id."`
	Pillar       string  `json:"pillar" doc:"Pillar owning the changed resource."`
	ResourceType string  `json:"resource_type" doc:"Resource kind within the pillar."`
	ResourceID   string  `json:"resource_id" doc:"Type-prefixed UUIDv7 resource identifier."`
	ParentID     *string `json:"parent_id,omitempty" doc:"Optional parent resource identifier."`
	ETag         *string `json:"etag,omitempty" doc:"Opaque resource ETag after the change."`
	Op           string  `json:"op" enum:"upsert,delete" doc:"Change operation (upsert or delete)."`
}

// JobUpdatedEvent is the operational SSE payload for event: job.updated.
type JobUpdatedEvent struct {
	JobID     string          `json:"job_id" doc:"Type-prefixed job identifier (job_...)."`
	Kind      string          `json:"kind" doc:"Job kind."`
	Status    string          `json:"status" enum:"queued,running,succeeded,failed,cancelled" doc:"Current job lifecycle status."`
	Progress  json.RawMessage `json:"progress,omitempty" doc:"Optional JSON progress payload."`
	LastError *string         `json:"last_error,omitempty" doc:"Optional error summary when retrying or failed."`
}

// SyncStatusEvent is the operational SSE payload for event: sync.status.
type SyncStatusEvent struct {
	Pillar       string `json:"pillar" doc:"Pillar reporting sync status."`
	ConnectionID string `json:"connection_id,omitempty" doc:"Optional Mail Account or Sync Connection ID."`
	State        string `json:"state" doc:"Sync status state (syncing, idle, ready, empty_guard, auth_error, error). Calendar subscriptions report ready, empty_guard or error when a refresh finishes."`
	Detail       string `json:"detail,omitempty" doc:"Optional short human-readable status message."`
}

// MailFollowUpCounts summarizes active Follow-up Reminders across a Workspace.
type MailFollowUpCounts struct {
	DueCount     int64 `json:"due_count" doc:"Follow-up Reminders currently due for action."`
	WaitingCount int64 `json:"waiting_count" doc:"Follow-up Reminders scheduled and waiting for a reply."`
}

// MailViewCounts summarizes live unread counts for one Mail View across a Workspace.
type MailViewCounts struct {
	ViewID              string `json:"view_id" doc:"Mail View identifier (e.g. vip, invites, notifications, newsletters, purchases, or backing rule ID)."`
	UnreadMessages      int64  `json:"unread_messages" doc:"Unread active messages in this Mail View."`
	UnreadConversations int64  `json:"unread_conversations" doc:"Distinct unread active conversations in this Mail View."`
}

// MailCountsUpdatedEvent is the SSE payload for event: mail.counts_updated.
// It carries only folder IDs and counts (plus optional Follow-up and Mail View counts),
// never message bodies or headers.
type MailCountsUpdatedEvent struct {
	Pillar    string              `json:"pillar" enum:"mail" doc:"Always mail."`
	AccountID string              `json:"account_id" doc:"Mail Account identifier (mac_...)."`
	Folders   []MailFolderCounts  `json:"folders" doc:"Folders whose counts changed."`
	FollowUps *MailFollowUpCounts `json:"follow_ups,omitempty" doc:"Optional Workspace-wide Follow-up Reminder counts when follow-up state changed."`
	Views     []MailViewCounts    `json:"views,omitempty" doc:"Optional Workspace-wide Mail View unread counts when view memberships or read states changed."`
}

// MailFolderCounts is one folder's unread and total message counts.
type MailFolderCounts struct {
	FolderID    string `json:"folder_id" doc:"Mail Folder identifier (mfl_...)."`
	UnreadCount int64  `json:"unread_count" doc:"Unread messages in the folder."`
	TotalCount  int64  `json:"total_count" doc:"Messages in the folder."`
}

// PreviewReadyEvent tells a Workspace client which derived representation is ready.
type PreviewReadyEvent struct {
	ItemID         string `json:"item_id" doc:"Stable Drive item ID."`
	Variant        string `json:"variant" enum:"thumb" doc:"Legacy preview variant discriminator."`
	DisplayPreview bool   `json:"display_preview,omitempty" doc:"True when the 1920 px display preview is ready. Otherwise the grid thumbnail is ready."`
}

// AuthExpiredEvent is emitted right before closing an SSE stream whose Bearer
// access token has expired so clients can refresh cleanly instead of blind-retrying 401.
type AuthExpiredEvent struct {
	Reason string `json:"reason" doc:"Reason the stream closed due to credential expiration."`
}

// AuthRevokedEvent is emitted right before closing an SSE stream whose backing
// session or OAuth token family was revoked so clients stop reconnecting cleanly.
type AuthRevokedEvent struct {
	Reason string `json:"reason" doc:"Reason the stream closed due to credential revocation."`
}

// ResyncRequiredEvent is emitted on reconnect when Last-Event-ID cannot be
// replayed incrementally (expired past retention horizon or gap exceeds replay cap).
type ResyncRequiredEvent struct {
	Reason    string `json:"reason" doc:"Why incremental replay could not be performed (cursor_expired, gap_too_large, invalid_last_event_id)."`
	LatestSeq int64  `json:"latest_seq" doc:"Latest known workspace_changes sequence number."`
}

// Replayer reads historical workspace_changes entries for SSE Last-Event-ID catch-up.
type Replayer interface {
	ReplayChanges(ctx context.Context, workspaceID string, since int64, pillars []string, maxReplay int) (wsync.ReplayResult, error)
}

type latestSeqProvider interface {
	LatestSeq(ctx context.Context, workspaceID string) (int64, error)
}

// HubOptions configures the per-User thin-signal SSE Hub.
type HubOptions struct {
	Clock              clock.Clock
	Logger             *slog.Logger
	Replayer           Replayer
	PingInterval       time.Duration
	BufferSize         int
	MaxReplay          int
	SessionStillActive func(context.Context, *authctx.Principal) bool
}

type outboundMessage struct {
	seq   int64 // >0 for item.changed events (used to deduplicate replay overlap)
	frame []byte
}

type subscriber struct {
	workspaceID  string
	tokenID      string
	pillars      map[string]struct{} // empty => all pillars
	driveOnly    bool
	send         chan outboundMessage
	done         <-chan struct{}
	cancel       context.CancelFunc
	revoked      atomic.Bool
	revokeReason atomic.Pointer[string]
}

func (s *subscriber) disconnect() {
	s.cancel()
}

func (s *subscriber) revoke(reason string) {
	if reason == "" {
		reason = "token_revoked"
	}
	s.revokeReason.Store(&reason)
	s.revoked.Store(true)
	s.cancel()
}

func (s *subscriber) matchesPillar(pillar string) bool {
	if len(s.pillars) == 0 {
		return true
	}
	_, ok := s.pillars[pillar]
	return ok
}

// Hub fans out thin Workspace signals and operational events over per-User SSE
// streams with bounded send buffers, clock-driven pings and token expiry,
// Last-Event-ID replay, targeted disconnect, and clean shutdown.
type Hub struct {
	clock              clock.Clock
	logger             *slog.Logger
	replayer           Replayer
	pingInterval       time.Duration
	bufferSize         int
	maxReplay          int
	sessionStillActive func(context.Context, *authctx.Principal) bool

	mu               sync.RWMutex
	closed           bool
	byWorkspace      map[string]map[*subscriber]struct{}
	byToken          map[string]map[*subscriber]struct{}
	lastDisconnected map[string]time.Time
	totalConns       int

	presenceMu        sync.RWMutex
	presenceListeners []func(workspaceID string)

	activeWG sync.WaitGroup
}

// NewHub constructs an SSE Hub.
func NewHub(opts HubOptions) *Hub {
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	pingInterval := opts.PingInterval
	if pingInterval <= 0 {
		pingInterval = DefaultPingInterval
	}
	bufSize := opts.BufferSize
	if bufSize <= 0 {
		bufSize = DefaultBufferSize
	}
	maxReplay := opts.MaxReplay
	if maxReplay <= 0 {
		maxReplay = DefaultMaxReplay
	}
	return &Hub{
		clock:              clk,
		logger:             logger,
		replayer:           opts.Replayer,
		pingInterval:       pingInterval,
		bufferSize:         bufSize,
		maxReplay:          maxReplay,
		sessionStillActive: opts.SessionStillActive,
		byWorkspace:        make(map[string]map[*subscriber]struct{}),
		byToken:            make(map[string]map[*subscriber]struct{}),
		lastDisconnected:   make(map[string]time.Time),
	}
}

// ServeHTTP streams Server-Sent Events for the authenticated Principal in r.Context().
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	principal, ok := authctx.FromContext(r.Context())
	if !ok || principal == nil || principal.WorkspaceID == "" {
		writeSSEProblem(w, http.StatusUnauthorized, "unauthenticated", "authentication required")
		return
	}

	driveOnly := principal.IsDriveScoped()
	pillarsList, pillarSet := parsePillarsQuery(r.URL.Query().Get("pillars"))
	if driveOnly {
		pillarsList = wsync.EnforceDrivePillars(pillarsList, true)
		pillarSet = map[string]struct{}{wsync.PillarDrive: {}}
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
		pillars:     pillarSet,
		driveOnly:   driveOnly,
		send:        make(chan outboundMessage, h.bufferSize),
		done:        streamCtx.Done(),
		cancel:      cancel,
	}

	if !h.register(sub) {
		writeSSEProblem(w, http.StatusServiceUnavailable, "service_unavailable", "server shutting down")
		return
	}
	defer func() {
		h.unregister(sub)
		h.activeWG.Done()
	}()

	if h.sessionStillActive != nil && !h.sessionStillActive(r.Context(), principal) {
		writeSSEProblem(w, http.StatusUnauthorized, "unauthenticated", "authentication required")
		return
	}

	// Register token expiry timer and keepalive ping ticker BEFORE flushing 200 OK
	// so clients (and FakeClock tests) observing HTTP 200 are guaranteed both timers
	// are already armed.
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

	// Read the Workspace's latest sequence AFTER registering sub so any commit
	// producing a higher sequence is guaranteed to fan out to sub.send.
	var latestSeqHeader string
	if lsp, ok := h.replayer.(latestSeqProvider); ok {
		seq, err := lsp.LatestSeq(streamCtx, principal.WorkspaceID)
		if err != nil {
			if streamCtx.Err() != nil {
				return
			}
			h.logger.ErrorContext(r.Context(), "sse latest seq failed", "workspace_id", principal.WorkspaceID, "error", err)
		} else {
			latestSeqHeader = strconv.FormatInt(seq, 10)
		}
	}
	if streamCtx.Err() != nil {
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if latestSeqHeader != "" {
		w.Header().Set(wsync.HeaderLatestSeq, latestSeqHeader)
	}
	w.WriteHeader(http.StatusOK)

	rc := http.NewResponseController(w)
	writeTerminalEvent := func(data []byte) error {
		if err := r.Context().Err(); err != nil {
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
	writeEvent := func(data []byte) error {
		// A write in progress has a bounded lifetime even when the client
		// stops reading. Check revocation before every live and replay frame.
		if err := streamCtx.Err(); err != nil {
			return err
		}
		return writeTerminalEvent(data)
	}
	emitRevokedIfNeeded := func() {
		if sub.revoked.Load() {
			reason := "token_revoked"
			if ptr := sub.revokeReason.Load(); ptr != nil && *ptr != "" {
				reason = *ptr
			}
			_ = writeTerminalEvent(formatEvent("", EventAuthRevoked, AuthRevokedEvent{Reason: reason}))
		}
	}
	wroteAnyFrame := false
	if err := writeEvent(nil); err != nil {
		if errors.Is(err, context.Canceled) {
			emitRevokedIfNeeded()
		}
		return
	}

	if alreadyExpired {
		if err := writeEvent(formatEvent("", EventAuthExpired, AuthExpiredEvent{Reason: "token_expired"})); errors.Is(err, context.Canceled) {
			emitRevokedIfNeeded()
		}
		return
	}

	// Replay Last-Event-ID gap (if supplied) after registering so live events are buffered.
	var replayedUpToSeq int64
	if rawLastID := strings.TrimSpace(r.Header.Get("Last-Event-ID")); rawLastID != "" {
		since, err := strconv.ParseInt(rawLastID, 10, 64)
		if err != nil || since < 0 {
			var latestSeq int64
			if lsp, ok := h.replayer.(latestSeqProvider); ok {
				if seq, lerr := lsp.LatestSeq(streamCtx, principal.WorkspaceID); lerr == nil {
					latestSeq = seq
				}
			}
			if err := writeEvent(formatEvent("", EventResyncRequired, ResyncRequiredEvent{
				Reason:    "invalid_last_event_id",
				LatestSeq: latestSeq,
			})); err != nil {
				if errors.Is(err, context.Canceled) {
					emitRevokedIfNeeded()
				}
				return
			}
		} else if h.replayer != nil {
			replay, err := h.replayer.ReplayChanges(streamCtx, principal.WorkspaceID, since, pillarsList, h.maxReplay)
			if err != nil {
				if streamCtx.Err() == nil {
					h.logger.ErrorContext(r.Context(), "sse replay failed", "workspace_id", principal.WorkspaceID, "error", err)
				} else {
					emitRevokedIfNeeded()
				}
				return
			}
			if replay.ResyncRequired {
				if err := writeEvent(formatEvent("", EventResyncRequired, ResyncRequiredEvent{
					Reason:    replay.ResyncReason,
					LatestSeq: replay.LatestSeq,
				})); err != nil {
					if errors.Is(err, context.Canceled) {
						emitRevokedIfNeeded()
					}
					return
				}
				wroteAnyFrame = true
			} else {
				for _, ch := range replay.Items {
					if err := writeEvent(formatItemChanged(ch)); err != nil {
						if errors.Is(err, context.Canceled) {
							emitRevokedIfNeeded()
						}
						return
					}
					wroteAnyFrame = true
					if ch.Seq > replayedUpToSeq {
						replayedUpToSeq = ch.Seq
					}
				}
			}
		}
	}

	if !wroteAnyFrame {
		// Check revocation before emitting the initial comment so streams revoked
		// during replay close cleanly without extra frames.
		select {
		case <-sub.done:
			emitRevokedIfNeeded()
			return
		case <-r.Context().Done():
			return
		default:
		}
		// Write an initial SSE comment frame immediately so HTTP/2 clients such as
		// iOS URLSession (expo/fetch) and buffering proxies deliver response headers
		// right away instead of waiting 25s for the first keepalive ping.
		if err := writeEvent([]byte(": connected\n\n")); err != nil {
			if errors.Is(err, context.Canceled) {
				emitRevokedIfNeeded()
			}
			return
		}
	}

	for {
		// Prioritize forced disconnect / shutdown / client cancel over buffered events.
		select {
		case <-sub.done:
			emitRevokedIfNeeded()
			return
		case <-r.Context().Done():
			return
		default:
		}

		select {
		case <-sub.done:
			emitRevokedIfNeeded()
			return
		case <-r.Context().Done():
			return
		case <-expiryCh:
			_ = writeEvent(formatEvent("", EventAuthExpired, AuthExpiredEvent{Reason: "token_expired"}))
			return
		case <-pingTicker.C():
			if err := writeEvent([]byte(": ping\n\n")); err != nil {
				if errors.Is(err, context.Canceled) {
					emitRevokedIfNeeded()
				}
				return
			}
		case msg := <-sub.send:
			if msg.seq > 0 && msg.seq <= replayedUpToSeq {
				continue
			}
			if err := writeEvent(msg.frame); err != nil {
				if errors.Is(err, context.Canceled) {
					emitRevokedIfNeeded()
				}
				return
			}
		}
	}
}

// PublishChange fans out a committed workspace_changes entry as a thin item.changed event.
func (h *Hub) PublishChange(ch wsync.Change) {
	if ch.WorkspaceID == "" {
		return
	}
	msg := outboundMessage{
		seq:   ch.Seq,
		frame: formatItemChanged(ch),
	}
	h.deliver(ch.WorkspaceID, ch.Pillar, ch.Pillar == wsync.PillarDrive, msg)
}

// PublishJobUpdated fans out a job status/progress change to the owning Workspace.
func (h *Hub) PublishJobUpdated(job jobs.Job) {
	if job.WorkspaceID == "" {
		return
	}
	ev := JobUpdatedEvent{
		JobID:     job.ID,
		Kind:      job.Kind,
		Status:    string(job.Status),
		Progress:  job.Progress,
		LastError: job.LastError,
	}
	h.deliver(job.WorkspaceID, "", jobs.IsDriveJobKind(job.Kind), outboundMessage{
		frame: formatEvent("", EventJobUpdated, ev),
	})
}

// PublishSyncStatus fans out an operational sync.status event to a Workspace.
func (h *Hub) PublishSyncStatus(workspaceID string, ev SyncStatusEvent) {
	if workspaceID == "" {
		return
	}
	h.deliver(workspaceID, "", ev.Pillar == wsync.PillarDrive, outboundMessage{
		frame: formatEvent("", EventSyncStatus, ev),
	})
}

// PublishMailCountsUpdated sends folder, follow-up, and/or Mail View counts
// for one Mail Account to the owning Workspace's mail subscribers.
func (h *Hub) PublishMailCountsUpdated(workspaceID string, ev MailCountsUpdatedEvent) {
	if workspaceID == "" || (len(ev.Folders) == 0 && ev.FollowUps == nil && len(ev.Views) == 0) {
		return
	}
	if ev.Folders == nil {
		ev.Folders = []MailFolderCounts{}
	}
	ev.Pillar = "mail"
	h.deliver(workspaceID, "mail", false, outboundMessage{
		frame: formatEvent("", EventMailCountsUpdated, ev),
	})
}

// PublishPreviewReady sends a transient notification to the owning Workspace.
func (h *Hub) PublishPreviewReady(workspaceID, itemID, variant string) {
	if workspaceID == "" {
		return
	}
	h.deliver(workspaceID, wsync.PillarDrive, true, outboundMessage{
		frame: formatEvent("", EventPreviewReady, PreviewReadyEvent{ItemID: itemID, Variant: "thumb", DisplayPreview: variant == "preview"}),
	})
}

// DisconnectWorkspace immediately terminates all active SSE streams for workspaceID.
func (h *Hub) DisconnectWorkspace(workspaceID string) {
	h.mu.Lock()
	subs := h.byWorkspace[workspaceID]
	var toDisconnect []*subscriber
	for sub := range subs {
		toDisconnect = append(toDisconnect, sub)
	}
	var emptied []string
	for _, sub := range toDisconnect {
		if h.removeLocked(sub) {
			emptied = append(emptied, sub.workspaceID)
		}
	}
	// A revoked workspace leaves no active-session tail behind.
	delete(h.lastDisconnected, workspaceID)
	h.mu.Unlock()

	for _, sub := range toDisconnect {
		sub.disconnect()
	}
	h.notifyPresence(emptied...)
}

// DisconnectToken immediately terminates all active SSE streams authenticated
// with tokenID (session ID or OAuth family ID), emitting a terminal auth.revoked
// frame carrying reason (defaulting to "token_revoked" when empty) before closing.
func (h *Hub) DisconnectToken(tokenID, reason string) {
	if tokenID == "" {
		return
	}
	h.mu.Lock()
	subs := h.byToken[tokenID]
	var toDisconnect []*subscriber
	for sub := range subs {
		toDisconnect = append(toDisconnect, sub)
	}
	var emptied []string
	for _, sub := range toDisconnect {
		if h.removeLocked(sub) {
			emptied = append(emptied, sub.workspaceID)
		}
	}
	h.mu.Unlock()

	for _, sub := range toDisconnect {
		sub.revoke(reason)
	}
	h.notifyPresence(emptied...)
}

// Shutdown rejects new SSE streams, disconnects all active streams cleanly,
// and waits for all handler goroutines to exit.
func (h *Hub) Shutdown() {
	h.mu.Lock()
	h.closed = true
	var toDisconnect []*subscriber
	for _, subs := range h.byWorkspace {
		for sub := range subs {
			toDisconnect = append(toDisconnect, sub)
		}
	}
	var emptied []string
	for _, sub := range toDisconnect {
		if h.removeLocked(sub) {
			emptied = append(emptied, sub.workspaceID)
		}
	}
	clear(h.lastDisconnected)
	h.mu.Unlock()

	for _, sub := range toDisconnect {
		sub.disconnect()
	}
	h.notifyPresence(emptied...)
	h.activeWG.Wait()
}

// ActiveConnections returns the total number of currently connected SSE streams.
func (h *Hub) ActiveConnections() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.totalConns
}

// OnWorkspacePresence registers fn to run when a Workspace's first SSE
// stream opens or its last one closes. fn gets only the Workspace ID and
// reads the current state with WorkspaceConnected, so calls that race each
// other still end on the right answer. fn runs on the goroutine that changed
// presence, outside the Hub's locks, and must return quickly.
func (h *Hub) OnWorkspacePresence(fn func(workspaceID string)) {
	h.presenceMu.Lock()
	defer h.presenceMu.Unlock()
	h.presenceListeners = append(h.presenceListeners, fn)
}

func (h *Hub) notifyPresence(workspaceIDs ...string) {
	if len(workspaceIDs) == 0 {
		return
	}
	h.presenceMu.RLock()
	listeners := h.presenceListeners
	h.presenceMu.RUnlock()
	for _, workspaceID := range workspaceIDs {
		for _, fn := range listeners {
			fn(workspaceID)
		}
	}
}

// WorkspaceConnections returns the number of currently connected SSE streams for workspaceID.
func (h *Hub) WorkspaceConnections(workspaceID string) int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.byWorkspace[workspaceID])
}

// WorkspaceDisconnectedAt returns the clock time when workspaceID's last open
// SSE stream closed, captured atomically when the stream was removed.
func (h *Hub) WorkspaceDisconnectedAt(workspaceID string) (time.Time, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	t, ok := h.lastDisconnected[workspaceID]
	return t, ok
}

// ClearWorkspaceDisconnectedAt removes a stored disconnect timestamp for
// workspaceID once its active-session tail has expired or been revoked.
func (h *Hub) ClearWorkspaceDisconnectedAt(workspaceID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.lastDisconnected, workspaceID)
}

func (h *Hub) register(sub *subscriber) bool {
	first, ok := h.registerLocked(sub)
	if first {
		h.notifyPresence(sub.workspaceID)
	}
	return ok
}

// registerLocked adds sub and reports whether it is its Workspace's first
// open stream.
func (h *Hub) registerLocked(sub *subscriber) (first, ok bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false, false
	}
	wsSet := h.byWorkspace[sub.workspaceID]
	if wsSet == nil {
		wsSet = make(map[*subscriber]struct{})
		h.byWorkspace[sub.workspaceID] = wsSet
		first = true
	}
	delete(h.lastDisconnected, sub.workspaceID)
	wsSet[sub] = struct{}{}

	if sub.tokenID != "" {
		tokSet := h.byToken[sub.tokenID]
		if tokSet == nil {
			tokSet = make(map[*subscriber]struct{})
			h.byToken[sub.tokenID] = tokSet
		}
		tokSet[sub] = struct{}{}
	}
	h.totalConns++
	// Increment activeWG while holding h.mu so Shutdown cannot call activeWG.Wait()
	// concurrently with an accepted registration's Add(1).
	h.activeWG.Add(1)
	return first, true
}

func (h *Hub) unregister(sub *subscriber) {
	h.mu.Lock()
	emptied := h.removeLocked(sub)
	h.mu.Unlock()
	sub.disconnect()
	if emptied {
		h.notifyPresence(sub.workspaceID)
	}
}

// removeLocked removes sub and reports whether it was its Workspace's last
// open stream.
func (h *Hub) removeLocked(sub *subscriber) (emptied bool) {
	wsSet := h.byWorkspace[sub.workspaceID]
	if wsSet != nil {
		if _, exists := wsSet[sub]; exists {
			delete(wsSet, sub)
			h.totalConns--
			if len(wsSet) == 0 {
				delete(h.byWorkspace, sub.workspaceID)
				h.lastDisconnected[sub.workspaceID] = h.clock.Now()
				emptied = true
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
	return emptied
}

func (h *Hub) deliver(workspaceID, pillar string, driveAllowed bool, msg outboundMessage) {
	h.mu.Lock()
	wsSet := h.byWorkspace[workspaceID]
	if len(wsSet) == 0 {
		h.mu.Unlock()
		return
	}

	var stalled []*subscriber
	for sub := range wsSet {
		if sub.driveOnly && !driveAllowed {
			continue
		}
		if pillar != "" && !sub.matchesPillar(pillar) {
			continue
		}
		select {
		case sub.send <- msg:
		default:
			stalled = append(stalled, sub)
		}
	}
	var emptied []string
	for _, sub := range stalled {
		if h.removeLocked(sub) {
			emptied = append(emptied, sub.workspaceID)
		}
	}
	h.mu.Unlock()

	for _, sub := range stalled {
		sub.disconnect()
	}
	h.notifyPresence(emptied...)
}

func formatItemChanged(ch wsync.Change) []byte {
	payload := ItemChangedEvent{
		Seq:          ch.Seq,
		Pillar:       ch.Pillar,
		ResourceType: ch.ResourceType,
		ResourceID:   ch.ResourceID,
		ParentID:     ch.ParentID,
		ETag:         ch.ETag,
		Op:           string(ch.Op),
	}
	return formatEvent(strconv.FormatInt(ch.Seq, 10), EventItemChanged, payload)
}

func formatEvent(eventID, eventName string, payload any) []byte {
	data, _ := json.Marshal(payload)
	var b strings.Builder
	if eventID != "" {
		fmt.Fprintf(&b, "id: %s\n", eventID)
	}
	fmt.Fprintf(&b, "event: %s\n", eventName)
	fmt.Fprintf(&b, "data: %s\n\n", data)
	return []byte(b.String())
}

func writeSSEProblem(w http.ResponseWriter, status int, code, detail string) {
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

func parsePillarsQuery(raw string) ([]string, map[string]struct{}) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	parts := strings.Split(raw, ",")
	list := make([]string, 0, len(parts))
	set := make(map[string]struct{}, len(parts))
	for _, p := range parts {
		p = strings.ToLower(strings.TrimSpace(p))
		if p == "" {
			continue
		}
		if _, dup := set[p]; dup {
			continue
		}
		set[p] = struct{}{}
		list = append(list, p)
	}
	if len(list) == 0 {
		return nil, nil
	}
	return list, set
}

// WorkspaceConnected reports whether the Workspace has an open stream, which
// means its User has Outpost open in a browser.
func (h *Hub) WorkspaceConnected(workspaceID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.byWorkspace[workspaceID]) > 0
}
