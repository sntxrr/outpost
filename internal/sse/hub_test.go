package sse_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type sseFrame struct {
	ID      string
	Event   string
	Data    string
	Comment string
}

func readNextFrame(t *testing.T, r *bufio.Reader) (sseFrame, error) {
	t.Helper()
	var frame sseFrame
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return frame, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			if frame.ID != "" || frame.Event != "" || frame.Data != "" || frame.Comment != "" {
				if frame.ID == "" && frame.Event == "" && frame.Data == "" && frame.Comment == "connected" {
					frame = sseFrame{}
					continue
				}
				return frame, nil
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			frame.Comment = strings.TrimSpace(strings.TrimPrefix(line, ":"))
		} else if strings.HasPrefix(line, "id:") {
			frame.ID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		} else if strings.HasPrefix(line, "event:") {
			frame.Event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		} else if strings.HasPrefix(line, "data:") {
			frame.Data = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		}
	}
}

func newTestSSEServer(t *testing.T, opts sse.HubOptions, principalFn func(*http.Request) *authctx.Principal) (*sse.Hub, *httptest.Server) {
	t.Helper()
	hub := sse.NewHub(opts)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := principalFn(r)
		if p != nil {
			r = r.WithContext(authctx.WithPrincipal(r.Context(), p))
		}
		hub.ServeHTTP(w, r)
	}))
	t.Cleanup(func() {
		hub.Shutdown()
		srv.Close()
	})
	return hub, srv
}

func waitUntil(t *testing.T, fn func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		runtime.Gosched()
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestSSEHeadersPingThinEventsAndPillarFiltering(t *testing.T) {
	t.Parallel()

	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	hub, srv := newTestSSEServer(t, sse.HubOptions{Clock: fc}, func(r *http.Request) *authctx.Principal {
		ws := r.Header.Get("X-Workspace")
		return &authctx.Principal{
			UserID:      "usr_" + ws,
			WorkspaceID: ws,
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_" + ws,
		}
	})

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"?pillars=notes", nil)
	req.Header.Set("X-Workspace", "ws_a")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET SSE: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/event-stream" {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("Cache-Control = %q, want no-cache", cc)
	}
	if xab := resp.Header.Get("X-Accel-Buffering"); xab != "no" {
		t.Fatalf("X-Accel-Buffering = %q, want no", xab)
	}

	reader := bufio.NewReader(resp.Body)

	// Wait until the 25s ping ticker is registered, then advance FakeClock by 25s.
	waitUntil(t, func() bool { return fc.ActiveTimers() >= 1 }, "ping ticker registration")
	fc.Advance(25 * time.Second)

	pingFrame, err := readNextFrame(t, reader)
	if err != nil {
		t.Fatalf("read ping frame: %v", err)
	}
	if pingFrame.Comment != "ping" {
		t.Fatalf("expected ': ping' comment, got %+v", pingFrame)
	}

	// Publish changes: mail (filtered out), ws_b notes (wrong workspace), ws_a notes (delivered).
	hub.PublishChange(wsync.Change{Seq: 1, WorkspaceID: "ws_a", Pillar: "mail", ResourceType: "message", ResourceID: "msg_1", Op: wsync.OpUpsert})
	hub.PublishChange(wsync.Change{Seq: 2, WorkspaceID: "ws_b", Pillar: "notes", ResourceType: "note", ResourceID: "itm_b", Op: wsync.OpUpsert})
	etag := "v1"
	hub.PublishChange(wsync.Change{Seq: 3, WorkspaceID: "ws_a", Pillar: "notes", ResourceType: "note", ResourceID: "itm_a", Op: wsync.OpUpsert, ETag: &etag})

	evFrame, err := readNextFrame(t, reader)
	if err != nil {
		t.Fatalf("read item.changed frame: %v", err)
	}
	if evFrame.ID != "3" || evFrame.Event != sse.EventItemChanged {
		t.Fatalf("unexpected item.changed frame: %+v", evFrame)
	}
	var payload sse.ItemChangedEvent
	if err := json.Unmarshal([]byte(evFrame.Data), &payload); err != nil {
		t.Fatalf("unmarshal item.changed: %v", err)
	}
	if payload.Seq != 3 || payload.Pillar != "notes" || payload.ResourceID != "itm_a" || payload.ETag == nil || *payload.ETag != "v1" {
		t.Fatalf("unexpected item.changed payload: %+v", payload)
	}

	// Operational events (job.updated & sync.status) are delivered regardless of pillar filter.
	hub.PublishJobUpdated(jobs.Job{ID: "job_1", WorkspaceID: "ws_a", Kind: "drive.move", Status: jobs.StatusRunning})
	jobFrame, err := readNextFrame(t, reader)
	if err != nil {
		t.Fatalf("read job.updated: %v", err)
	}
	if jobFrame.Event != sse.EventJobUpdated {
		t.Fatalf("expected job.updated, got %+v", jobFrame)
	}
}

func TestSSELastEventIDReplayAndResyncRequired(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	_, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:     fc,
		Replayer:  syncSvc,
		MaxReplay: 3, // small cap to test >maxReplay cleanly
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{UserID: "usr_1", WorkspaceID: "ws_1", AuthKind: authctx.AuthKindSession, TokenID: "ses_1"}
	})

	// Seed 5 changes.
	var seqs []int64
	for i := 0; i < 5; i++ {
		ch, err := syncSvc.AppendChange(ctx, wsync.AppendInput{
			WorkspaceID:  "ws_1",
			Pillar:       "notes",
			ResourceType: "note",
			ResourceID:   "itm_" + strconv.Itoa(i),
			Op:           wsync.OpUpsert,
		})
		if err != nil {
			t.Fatalf("AppendChange(%d): %v", i, err)
		}
		seqs = append(seqs, ch.Seq)
	}

	// 1. Short gap (Last-Event-ID = seqs[2], 2 events missing <= MaxReplay 3) -> replays seqs[3], seqs[4].
	reqShort, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	reqShort.Header.Set("Last-Event-ID", strconv.FormatInt(seqs[2], 10))
	respShort, err := srv.Client().Do(reqShort)
	if err != nil {
		t.Fatalf("GET short replay: %v", err)
	}
	rShort := bufio.NewReader(respShort.Body)
	f1, err := readNextFrame(t, rShort)
	if err != nil || f1.ID != strconv.FormatInt(seqs[3], 10) || f1.Event != sse.EventItemChanged {
		t.Fatalf("replay frame 1 = (%+v, %v), want id=%d", f1, err, seqs[3])
	}
	f2, err := readNextFrame(t, rShort)
	if err != nil || f2.ID != strconv.FormatInt(seqs[4], 10) || f2.Event != sse.EventItemChanged {
		t.Fatalf("replay frame 2 = (%+v, %v), want id=%d", f2, err, seqs[4])
	}
	_ = respShort.Body.Close()

	// 2. Large gap (Last-Event-ID = 0, 5 events > MaxReplay 3) -> emits resync.required (gap_too_large).
	reqLarge, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	reqLarge.Header.Set("Last-Event-ID", "0")
	respLarge, err := srv.Client().Do(reqLarge)
	if err != nil {
		t.Fatalf("GET large replay: %v", err)
	}
	fLarge, err := readNextFrame(t, bufio.NewReader(respLarge.Body))
	_ = respLarge.Body.Close()
	if err != nil || fLarge.Event != sse.EventResyncRequired {
		t.Fatalf("large gap frame = (%+v, %v), want resync.required", fLarge, err)
	}
	var resyncLarge sse.ResyncRequiredEvent
	if err := json.Unmarshal([]byte(fLarge.Data), &resyncLarge); err != nil || resyncLarge.Reason != "gap_too_large" {
		t.Fatalf("unexpected resyncLarge: %+v (%v)", resyncLarge, err)
	}

	// 3. Expired cursor after pruning -> emits resync.required (cursor_expired).
	fc.Advance(31 * 24 * time.Hour)
	if _, err := syncSvc.PruneBefore(ctx, fc.Now().Add(-30*24*time.Hour)); err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	reqExp, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	reqExp.Header.Set("Last-Event-ID", strconv.FormatInt(seqs[0], 10))
	respExp, err := srv.Client().Do(reqExp)
	if err != nil {
		t.Fatalf("GET expired replay: %v", err)
	}
	fExp, err := readNextFrame(t, bufio.NewReader(respExp.Body))
	_ = respExp.Body.Close()
	if err != nil || fExp.Event != sse.EventResyncRequired {
		t.Fatalf("expired frame = (%+v, %v), want resync.required", fExp, err)
	}
	var resyncExp sse.ResyncRequiredEvent
	if err := json.Unmarshal([]byte(fExp.Data), &resyncExp); err != nil || resyncExp.Reason != "cursor_expired" {
		t.Fatalf("unexpected resyncExp: %+v (%v)", resyncExp, err)
	}

	// 4. Invalid Last-Event-ID reports resync.required with real latest_seq (N4).
	reqBad, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	reqBad.Header.Set("Last-Event-ID", "not-a-number")
	respBad, err := srv.Client().Do(reqBad)
	if err != nil {
		t.Fatalf("GET invalid Last-Event-ID: %v", err)
	}
	fBad, err := readNextFrame(t, bufio.NewReader(respBad.Body))
	_ = respBad.Body.Close()
	if err != nil || fBad.Event != sse.EventResyncRequired {
		t.Fatalf("invalid Last-Event-ID frame = (%+v, %v), want resync.required", fBad, err)
	}
	var resyncBad sse.ResyncRequiredEvent
	if err := json.Unmarshal([]byte(fBad.Data), &resyncBad); err != nil || resyncBad.Reason != "invalid_last_event_id" || resyncBad.LatestSeq != seqs[len(seqs)-1] {
		t.Fatalf("unexpected resyncBad: %+v (want latest_seq=%d, err=%v)", resyncBad, seqs[len(seqs)-1], err)
	}
}

func TestSSEAuthExpiredAndStalledConsumerAndTargetedDisconnect(t *testing.T) {
	t.Parallel()

	start := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	fc := clock.NewFake(start)
	exp := start.Add(15 * time.Minute)

	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:      fc,
		BufferSize: 2, // tiny bounded buffer to deterministically trigger stalled-consumer disconnect
	}, func(r *http.Request) *authctx.Principal {
		mode := r.URL.Query().Get("mode")
		p := &authctx.Principal{
			UserID:      "usr_1",
			WorkspaceID: "ws_1",
			AuthKind:    authctx.AuthKindOAuthBearer,
			TokenID:     "tok_" + mode,
		}
		if mode == "expiring" {
			p.ExpiresAt = &exp
		}
		return p
	})

	// 1. Bearer token expiry emits auth.expired and closes stream.
	respExp, err := srv.Client().Get(srv.URL + "?mode=expiring")
	if err != nil {
		t.Fatalf("GET expiring: %v", err)
	}
	waitUntil(t, func() bool { return fc.ActiveTimers() >= 2 }, "expiry timer + ping ticker")
	fc.Advance(15 * time.Minute)

	rExp := bufio.NewReader(respExp.Body)
	var sawAuthExpired bool
	for {
		f, err := readNextFrame(t, rExp)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("read expiring stream: %v", err)
		}
		if f.Event == sse.EventAuthExpired {
			sawAuthExpired = true
		}
	}
	_ = respExp.Body.Close()
	if !sawAuthExpired {
		t.Fatal("expected auth.expired event before stream closed")
	}

	// 2. Targeted DisconnectToken disconnects only the matching stream.
	respTokA, err := srv.Client().Get(srv.URL + "?mode=tokA")
	if err != nil {
		t.Fatalf("GET tokA: %v", err)
	}
	defer respTokA.Body.Close()
	respTokB, err := srv.Client().Get(srv.URL + "?mode=tokB")
	if err != nil {
		t.Fatalf("GET tokB: %v", err)
	}
	defer respTokB.Body.Close()

	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_1") == 2 }, "2 active connections")
	hub.DisconnectToken("tok_tokA", "session_revoked")
	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_1") == 1 }, "tokA disconnected while tokB stays")

	rTokA := bufio.NewReader(respTokA.Body)
	revFrame, err := readNextFrame(t, rTokA)
	if err != nil {
		t.Fatalf("read revoked frame on tokA: %v", err)
	}
	if revFrame.Event != sse.EventAuthRevoked {
		t.Fatalf("tokA terminal event = %q, want %q", revFrame.Event, sse.EventAuthRevoked)
	}
	var revPayload sse.AuthRevokedEvent
	if err := json.Unmarshal([]byte(revFrame.Data), &revPayload); err != nil || revPayload.Reason != "session_revoked" {
		t.Fatalf("tokA auth.revoked payload = (%+v, %v), want reason=session_revoked", revPayload, err)
	}
	if _, err := readNextFrame(t, rTokA); err != io.EOF {
		t.Fatalf("expected EOF after auth.revoked on tokA, got %v", err)
	}

	// 3. Stalled consumer whose bounded send buffer fills is disconnected cleanly.
	// Use a blocking ResponseWriter directly via hub.ServeHTTP so the write blocks deterministically.
	blockWrite := make(chan struct{})
	releaseWrite := sync.OnceFunc(func() { close(blockWrite) })
	stalledCtx, cancelStalled := context.WithCancel(context.Background())
	defer func() {
		cancelStalled()
		releaseWrite()
	}()
	// Keep the notification if the writer arrives before the test starts waiting.
	inWrite := make(chan struct{}, 1)
	bw := &blockingResponseWriter{
		header: make(http.Header),
		onWrite: func() {
			select {
			case inWrite <- struct{}{}:
			default:
			}
			<-blockWrite
		},
	}

	handlerDone := make(chan struct{})
	go func() {
		defer close(handlerDone)
		req := httptest.NewRequestWithContext(stalledCtx, http.MethodGet, "/api/v1/events", nil)
		req = req.WithContext(authctx.WithPrincipal(req.Context(), &authctx.Principal{
			UserID:      "usr_stalled",
			WorkspaceID: "ws_stalled",
			AuthKind:    authctx.AuthKindSession,
			TokenID:     "ses_stalled",
		}))
		hub.ServeHTTP(bw, req)
	}()

	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_stalled") == 1 }, "stalled subscriber connected")

	// First publish enters write and blocks; next 2 fill buffer (size 2); 4th overflows and disconnects.
	for i := int64(1); i <= 5; i++ {
		hub.PublishChange(wsync.Change{
			Seq:          i,
			WorkspaceID:  "ws_stalled",
			Pillar:       "notes",
			ResourceType: "note",
			ResourceID:   "itm_" + strconv.FormatInt(i, 10),
			Op:           wsync.OpUpsert,
		})
		if i == 1 {
			select {
			case <-inWrite:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for the stalled subscriber to enter a write")
			}
		}
	}

	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_stalled") == 0 }, "stalled subscriber evicted on buffer overflow")
	releaseWrite()
	select {
	case <-handlerDone:
	case <-time.After(5 * time.Second):
		t.Fatal("stalled subscriber handler did not exit after eviction and write release")
	}
}

func TestSSERejectsEmptyWorkspaceWithRFC9457AndConcurrentShutdownIsRaceFree(t *testing.T) {
	t.Parallel()

	hub := sse.NewHub(sse.HubOptions{Clock: clock.NewFake(time.Now().UTC())})

	// L7: Direct ServeHTTP with empty WorkspaceID returns RFC 9457 Problem JSON.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/events", nil)
	req = req.WithContext(authctx.WithPrincipal(req.Context(), &authctx.Principal{
		UserID:      "usr_no_ws",
		WorkspaceID: "",
	}))
	hub.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/problem+json") {
		t.Fatalf("Content-Type = %q, want application/problem+json", ct)
	}

	// L1: Racing concurrent ServeHTTP registrations against Shutdown must not trigger WaitGroup race.
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r := httptest.NewRequest(http.MethodGet, "/api/v1/events", nil)
			r = r.WithContext(authctx.WithPrincipal(r.Context(), &authctx.Principal{
				UserID:      "usr_race",
				WorkspaceID: "ws_race",
				TokenID:     "tok_" + strconv.Itoa(idx),
			}))
			hub.ServeHTTP(httptest.NewRecorder(), r)
		}(i)
	}
	hub.Shutdown()
	wg.Wait()
}

type blockingResponseWriter struct {
	header  http.Header
	status  int
	onWrite func()
}

func (b *blockingResponseWriter) Header() http.Header         { return b.header }
func (b *blockingResponseWriter) WriteHeader(statusCode int)  { b.status = statusCode }
func (b *blockingResponseWriter) Flush()                      {}
func (b *blockingResponseWriter) Write(p []byte) (int, error) { b.onWrite(); return len(p), nil }

type disconnectReplay struct {
	started chan struct{}
}

func (r disconnectReplay) ReplayChanges(ctx context.Context, _ string, _ int64, _ []string, _ int) (wsync.ReplayResult, error) {
	close(r.started)
	<-ctx.Done()
	// Simulate a result that becomes available just as the stream is revoked.
	return wsync.ReplayResult{Items: []wsync.Change{{Seq: 1, ResourceID: "itm_replay"}}}, nil
}

func TestWorkspaceDisconnectStopsSSEReplay(t *testing.T) {
	replay := disconnectReplay{started: make(chan struct{})}
	hub, srv := newTestSSEServer(t, sse.HubOptions{Replayer: replay}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{WorkspaceID: "ws_1", TokenID: "ses_1"}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Last-Event-ID", "0")
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	select {
	case <-replay.started:
	case <-ctx.Done():
		t.Fatal("replay did not start")
	}
	hub.DisconnectWorkspace("ws_1")
	raw, err := io.ReadAll(res.Body)
	if err != nil || len(raw) != 0 {
		t.Fatalf("revoked stream did not close without replaying data: bytes=%d, err=%v", len(raw), err)
	}
}

func TestWorkspacePresenceNotifications(t *testing.T) {
	t.Parallel()

	hub, srv := newTestSSEServer(t, sse.HubOptions{}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{WorkspaceID: "ws_presence", TokenID: "ses_1"}
	})

	events := make(chan string, 8)
	hub.OnWorkspacePresence(func(workspaceID string) {
		events <- workspaceID
	})

	open := func() (*http.Response, context.CancelFunc) {
		ctx, cancel := context.WithCancel(t.Context())
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res, cancel
	}

	// Opening the first stream fires presence once.
	res1, cancel1 := open()
	defer res1.Body.Close()
	defer cancel1()
	select {
	case ws := <-events:
		if ws != "ws_presence" {
			t.Fatalf("presence workspace = %q, want ws_presence", ws)
		}
	case <-t.Context().Done():
		t.Fatal("did not receive presence event on first stream")
	}

	// Opening a second stream for the same workspace must not fire presence again.
	res2, cancel2 := open()
	defer res2.Body.Close()
	defer cancel2()
	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_presence") == 2 }, "two connections")
	select {
	case ws := <-events:
		t.Fatalf("unexpected presence event %q on second stream", ws)
	default:
	}

	// Closing one of two streams must not fire presence.
	cancel1()
	_ = res1.Body.Close()
	waitUntil(t, func() bool { return hub.WorkspaceConnections("ws_presence") == 1 }, "one connection remaining")
	select {
	case ws := <-events:
		t.Fatalf("unexpected presence event %q while another stream is open", ws)
	default:
	}

	// Closing the last stream fires presence once.
	cancel2()
	_ = res2.Body.Close()
	select {
	case ws := <-events:
		if ws != "ws_presence" {
			t.Fatalf("presence workspace = %q, want ws_presence", ws)
		}
	case <-t.Context().Done():
		t.Fatal("did not receive presence event when last stream closed")
	}
	if hub.WorkspaceConnected("ws_presence") {
		t.Fatal("WorkspaceConnected = true after last stream closed")
	}
}

type hookLatestSeqReplayer struct {
	onLatestSeq func(ctx context.Context, workspaceID string) (int64, error)
}

func (r hookLatestSeqReplayer) ReplayChanges(_ context.Context, _ string, _ int64, _ []string, _ int) (wsync.ReplayResult, error) {
	return wsync.ReplayResult{}, nil
}

func (r hookLatestSeqReplayer) LatestSeq(ctx context.Context, workspaceID string) (int64, error) {
	return r.onLatestSeq(ctx, workspaceID)
}

func TestSSELatestSeqHeaderOnOpenAndOrdering(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	_, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: syncSvc,
	}, func(r *http.Request) *authctx.Principal {
		ws := r.Header.Get("X-Workspace")
		return &authctx.Principal{UserID: "usr_" + ws, WorkspaceID: ws, AuthKind: authctx.AuthKindSession, TokenID: "ses_" + ws}
	})

	getLatestSeqHeader := func(ws string) string {
		t.Helper()
		reqCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL, nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("X-Workspace", ws)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET SSE(%s): %v", ws, err)
		}
		got := resp.Header.Get(wsync.HeaderLatestSeq)
		cancel()
		_ = resp.Body.Close()
		return got
	}

	// Empty workspace emits "0".
	if got := getLatestSeqHeader("ws_a"); got != "0" {
		t.Fatalf("empty workspace %s = %q, want %q", wsync.HeaderLatestSeq, got, "0")
	}

	// Changes are strictly scoped per workspace.
	chA, err := syncSvc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID: "ws_a", Pillar: "drive", ResourceType: "item", ResourceID: "itm_a1", Op: wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(ws_a): %v", err)
	}
	chB, err := syncSvc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID: "ws_b", Pillar: "drive", ResourceType: "item", ResourceID: "itm_b1", Op: wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(ws_b): %v", err)
	}
	if chB.Seq <= chA.Seq {
		t.Fatalf("expected chB.Seq (%d) > chA.Seq (%d)", chB.Seq, chA.Seq)
	}
	if got := getLatestSeqHeader("ws_a"); got != strconv.FormatInt(chA.Seq, 10) {
		t.Fatalf("ws_a %s = %q, want %d", wsync.HeaderLatestSeq, got, chA.Seq)
	}
	if got := getLatestSeqHeader("ws_b"); got != strconv.FormatInt(chB.Seq, 10) {
		t.Fatalf("ws_b %s = %q, want %d", wsync.HeaderLatestSeq, got, chB.Seq)
	}

	// LatestSeq remains monotonic after pruning all historical rows.
	fc.Advance(31 * 24 * time.Hour)
	if _, err := syncSvc.PruneBefore(ctx, fc.Now().Add(-30*24*time.Hour)); err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	if got := getLatestSeqHeader("ws_a"); got != strconv.FormatInt(chA.Seq, 10) {
		t.Fatalf("ws_a after prune %s = %q, want %d", wsync.HeaderLatestSeq, got, chA.Seq)
	}

	// LatestSeq must run AFTER subscriber registration so any change published
	// concurrently with or after LatestSeq is delivered on the newly opened stream.
	var hub *sse.Hub
	var regChecked bool
	replayer := hookLatestSeqReplayer{
		onLatestSeq: func(_ context.Context, workspaceID string) (int64, error) {
			if hub.WorkspaceConnections(workspaceID) != 1 {
				t.Errorf("subscriber not registered before LatestSeq: active=%d", hub.WorkspaceConnections(workspaceID))
			}
			regChecked = true
			hub.PublishChange(wsync.Change{
				Seq:          11,
				WorkspaceID:  workspaceID,
				Pillar:       "drive",
				ResourceType: "item",
				ResourceID:   "itm_after_seq",
				Op:           wsync.OpUpsert,
			})
			return 10, nil
		},
	}
	hub, orderedSrv := newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: replayer,
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{UserID: "usr_ord", WorkspaceID: "ws_ord", AuthKind: authctx.AuthKindSession, TokenID: "ses_ord"}
	})

	reqCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, orderedSrv.URL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	resp, err := orderedSrv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET ordered SSE: %v", err)
	}
	defer resp.Body.Close()
	if !regChecked {
		t.Fatal("LatestSeq hook was not invoked")
	}
	if got := resp.Header.Get(wsync.HeaderLatestSeq); got != "10" {
		t.Fatalf("ordered SSE %s = %q, want 10", wsync.HeaderLatestSeq, got)
	}
	frame, err := readNextFrame(t, bufio.NewReader(resp.Body))
	if err != nil || frame.Event != sse.EventItemChanged || frame.ID != "11" {
		t.Fatalf("expected live item.changed seq=11 after registration, got (%+v, %v)", frame, err)
	}
}

func TestSSEDisconnectOAuthFamilyEmitsAuthRevokedWhileShutdownClosesQuietly(t *testing.T) {
	t.Parallel()

	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock: clock.NewFake(time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)),
	}, func(r *http.Request) *authctx.Principal {
		fam := r.URL.Query().Get("family")
		return &authctx.Principal{
			UserID:        "usr_1",
			WorkspaceID:   "ws_1",
			AuthKind:      authctx.AuthKindOAuthBearer,
			TokenID:       "tok_" + fam,
			OAuthFamilyID: fam,
		}
	})

	respA, err := srv.Client().Get(srv.URL + "?family=oaf_mobile_a")
	if err != nil {
		t.Fatalf("GET family A: %v", err)
	}
	defer respA.Body.Close()

	respB, err := srv.Client().Get(srv.URL + "?family=oaf_mobile_b")
	if err != nil {
		t.Fatalf("GET family B: %v", err)
	}
	defer respB.Body.Close()

	// Both GET responses only return after register(sub) and flushing 200 OK.
	if got := hub.WorkspaceConnections("ws_1"); got != 2 {
		t.Fatalf("WorkspaceConnections = %d, want 2", got)
	}

	// Revoking family A synchronously unregisters A, emits auth.revoked with the real reason, and closes only A.
	hub.DisconnectToken("oaf_mobile_a", "device_revoked")
	if got := hub.WorkspaceConnections("ws_1"); got != 1 {
		t.Fatalf("WorkspaceConnections after DisconnectToken = %d, want 1", got)
	}

	rA := bufio.NewReader(respA.Body)
	fA, err := readNextFrame(t, rA)
	if err != nil || fA.Event != sse.EventAuthRevoked {
		t.Fatalf("family A frame = (%+v, %v), want event=%q", fA, err, sse.EventAuthRevoked)
	}
	var payload sse.AuthRevokedEvent
	if err := json.Unmarshal([]byte(fA.Data), &payload); err != nil || payload.Reason != "device_revoked" {
		t.Fatalf("family A payload = (%+v, %v), want reason=device_revoked", payload, err)
	}
	if _, err := readNextFrame(t, rA); err != io.EOF {
		t.Fatalf("family A expected EOF after auth.revoked, got %v", err)
	}

	// Graceful Shutdown closes family B cleanly WITHOUT emitting auth.revoked.
	hub.Shutdown()
	bodyB, err := io.ReadAll(respB.Body)
	if err != nil {
		t.Fatalf("read family B after shutdown: %v", err)
	}
	if strings.Contains(string(bodyB), sse.EventAuthRevoked) {
		t.Fatalf("Shutdown emitted unexpected auth.revoked on family B: %q", string(bodyB))
	}
}

func TestSSEDisconnectTokenDuringReplayAbortsReplayAndEmitsAuthRevoked(t *testing.T) {
	t.Parallel()

	replay := disconnectReplay{started: make(chan struct{})}
	hub, srv := newTestSSEServer(t, sse.HubOptions{Replayer: replay}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{
			WorkspaceID:   "ws_1",
			TokenID:       "tok_1",
			OAuthFamilyID: "oaf_replay_revoke",
		}
	})
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Last-Event-ID", "0")
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()

	select {
	case <-replay.started:
	case <-t.Context().Done():
		t.Fatal("replay did not start")
	}

	hub.DisconnectToken("oaf_replay_revoke", "password_changed")

	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read body after DisconnectToken during replay: %v", err)
	}
	body := string(raw)
	if strings.Contains(body, "itm_replay") {
		t.Fatalf("revoked stream leaked replayed item: %q", body)
	}
	want := "event: " + sse.EventAuthRevoked + "\ndata: {\"reason\":\"password_changed\"}\n\n"
	if body != want {
		t.Fatalf("body = %q, want %q", body, want)
	}
}

func TestSSEDriveScopedEnforcesDrivePillarAndFiltersOperationalEvents(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir(), Clock: fc})
	syncSvc := wsync.NewService(store, fc)

	// Seed pre-connect changes across pillars to verify Last-Event-ID replay filtering.
	if _, err := syncSvc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: "mail", ResourceType: "message", ResourceID: "msg_old", Op: wsync.OpUpsert}); err != nil {
		t.Fatalf("AppendChange(mail): %v", err)
	}
	driveOld, err := syncSvc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: "drive", ResourceType: "item", ResourceID: "itm_old", Op: wsync.OpUpsert})
	if err != nil {
		t.Fatalf("AppendChange(drive): %v", err)
	}
	if _, err := syncSvc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: "calendar", ResourceType: "event", ResourceID: "evt_old", Op: wsync.OpUpsert}); err != nil {
		t.Fatalf("AppendChange(calendar): %v", err)
	}

	hub, srv := newTestSSEServer(t, sse.HubOptions{
		Clock:    fc,
		Replayer: syncSvc,
	}, func(_ *http.Request) *authctx.Principal {
		return &authctx.Principal{
			UserID:        "usr_1",
			WorkspaceID:   "ws_1",
			AuthKind:      authctx.AuthKindOAuthBearer,
			TokenID:       "tok_drive",
			OAuthFamilyID: "oaf_drive",
			OAuthClientID: "outpost-drive",
			Scopes:        []string{"drive:read"},
		}
	})

	// Test both explicit non-Drive ?pillars= and omitted ?pillars= (both must enforce pillars=drive).
	for _, query := range []string{"?pillars=mail,calendar,notes", ""} {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+query, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Last-Event-ID", "0")
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("GET SSE (%q): %v", query, err)
		}

		reader := bufio.NewReader(resp.Body)

		// 1. Replay delivers ONLY the Drive change, never mail or calendar.
		replayFrame, err := readNextFrame(t, reader)
		if err != nil {
			_ = resp.Body.Close()
			t.Fatalf("read replay frame (%q): %v", query, err)
		}
		if replayFrame.Event != sse.EventItemChanged || replayFrame.ID != strconv.FormatInt(driveOld.Seq, 10) {
			_ = resp.Body.Close()
			t.Fatalf("replayFrame (%q) = %+v, want drive item.changed seq=%d", query, replayFrame, driveOld.Seq)
		}

		// 2. Publish a mix of suppressed non-Drive events followed by allowed Drive events.
		hub.PublishChange(wsync.Change{Seq: 100, WorkspaceID: "ws_1", Pillar: "mail", ResourceType: "message", ResourceID: "msg_live", Op: wsync.OpUpsert})
		hub.PublishChange(wsync.Change{Seq: 101, WorkspaceID: "ws_1", Pillar: "notes", ResourceType: "note", ResourceID: "itm_note", Op: wsync.OpUpsert})
		hub.PublishJobUpdated(jobs.Job{ID: "job_mail", WorkspaceID: "ws_1", Kind: "mail.send_message", Status: jobs.StatusRunning})
		hub.PublishJobUpdated(jobs.Job{ID: "job_cal", WorkspaceID: "ws_1", Kind: "calendar.import", Status: jobs.StatusRunning})
		hub.PublishSyncStatus("ws_1", sse.SyncStatusEvent{Pillar: "mail", State: "syncing"})
		hub.PublishSyncStatus("ws_1", sse.SyncStatusEvent{Pillar: "calendar", State: "ready"})
		hub.PublishSyncStatus("ws_1", sse.SyncStatusEvent{Pillar: "", State: "syncing"})
		hub.PublishMailCountsUpdated("ws_1", sse.MailCountsUpdatedEvent{
			AccountID: "mac_1",
			Folders:   []sse.MailFolderCounts{{FolderID: "mfl_1", UnreadCount: 3, TotalCount: 10}},
		})

		// Allowed Drive events:
		hub.PublishChange(wsync.Change{Seq: 102, WorkspaceID: "ws_1", Pillar: "drive", ResourceType: "item", ResourceID: "itm_live", Op: wsync.OpUpsert})
		hub.PublishJobUpdated(jobs.Job{ID: "job_drive", WorkspaceID: "ws_1", Kind: "drive.s3_mutation", Status: jobs.StatusRunning})
		hub.PublishSyncStatus("ws_1", sse.SyncStatusEvent{Pillar: "drive", State: "idle"})
		hub.PublishPreviewReady("ws_1", "itm_live", "thumb")

		f1, err := readNextFrame(t, reader)
		if err != nil || f1.Event != sse.EventItemChanged || f1.ID != "102" {
			_ = resp.Body.Close()
			t.Fatalf("frame 1 (%q) = (%+v, %v), want drive item.changed id=102", query, f1, err)
		}
		f2, err := readNextFrame(t, reader)
		if err != nil || f2.Event != sse.EventJobUpdated || !strings.Contains(f2.Data, `"job_drive"`) {
			_ = resp.Body.Close()
			t.Fatalf("frame 2 (%q) = (%+v, %v), want drive job.updated job_drive", query, f2, err)
		}
		f3, err := readNextFrame(t, reader)
		if err != nil || f3.Event != sse.EventSyncStatus || !strings.Contains(f3.Data, `"pillar":"drive"`) {
			_ = resp.Body.Close()
			t.Fatalf("frame 3 (%q) = (%+v, %v), want drive sync.status", query, f3, err)
		}
		f4, err := readNextFrame(t, reader)
		if err != nil || f4.Event != sse.EventPreviewReady || !strings.Contains(f4.Data, `"itm_live"`) {
			_ = resp.Body.Close()
			t.Fatalf("frame 4 (%q) = (%+v, %v), want preview.ready itm_live", query, f4, err)
		}
		_ = resp.Body.Close()
	}
}
