package httpapi_test

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

// nextAdminJobEvent reads the Admin stream up to its next job.updated event.
func nextAdminJobEvent(t *testing.T, br *bufio.Reader) httpapi.AdminJobUpdatedEvent {
	t.Helper()
	var event, data string
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read Admin stream: %v", err)
		}
		line = strings.TrimRight(line, "\r\n")
		switch {
		case strings.HasPrefix(line, "event:"):
			event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			data += strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		case line == "":
			if event == adminstream.EventJobUpdated {
				var out httpapi.AdminJobUpdatedEvent
				if err := json.Unmarshal([]byte(data), &out); err != nil {
					t.Fatalf("decode job.updated %q: %v", data, err)
				}
				return out
			}
			event, data = "", ""
		}
	}
}

// A notification can reach the Admin stream after a later one for the same
// job: the request that enqueues a job wakes the workers before it announces
// the job as queued. The event has to carry the job as it is stored, or the
// late "queued" removes a failed or cancelled job from an Admin's list.
func TestPublishAdminJobUpdatedSendsStoredStateForLateNotification(t *testing.T) {
	t.Parallel()

	clk := clock.NewFake(time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: filepath.Join(t.TempDir(), "data"),
		Clock:   clk,
	})
	mgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	hub := adminstream.NewHub(adminstream.HubOptions{Clock: clk})
	admin := &authctx.Principal{UserID: "usr_admin", WorkspaceID: "ws_admin", TokenID: "ses_admin", IsAdmin: true}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hub.ServeHTTP(w, r.WithContext(authctx.WithPrincipal(r.Context(), admin)))
	}))
	t.Cleanup(func() {
		hub.Shutdown()
		srv.Close()
	})
	resp, err := srv.Client().Get(srv.URL + "/api/v1/admin/events")
	if err != nil {
		t.Fatalf("GET Admin stream: %v", err)
	}
	defer resp.Body.Close()
	br := bufio.NewReader(resp.Body)

	ctx := context.Background()
	queued, err := mgr.Enqueue(ctx, jobs.EnqueueInput{Pool: jobs.PoolIO, Kind: "mail.sync"})
	if err != nil {
		t.Fatalf("Enqueue: %v", err)
	}
	if queued.Status != jobs.StatusQueued {
		t.Fatalf("enqueued status = %q, want queued", queued.Status)
	}
	// The job moves on before the enqueuer's notification is published.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, _, err := mgr.CancelJobTx(ctx, q, queued.ID)
		return err
	}); err != nil {
		t.Fatalf("CancelJobTx: %v", err)
	}

	httpapi.PublishAdminJobUpdated(hub, mgr, queued)
	got := nextAdminJobEvent(t, br)
	if got.Job.ID != queued.ID || got.Job.Status != string(jobs.StatusCancelled) {
		t.Fatalf("late notification published job %s as %q, want %s as cancelled", got.Job.ID, got.Job.Status, queued.ID)
	}
	var cancelled int64
	for _, q := range got.Queues {
		cancelled += q.Cancelled
	}
	if cancelled != 1 {
		t.Fatalf("event queue counts report %d cancelled jobs, want 1", cancelled)
	}

	// A job whose row no longer exists is not announced: the next event on the
	// stream is the one published after it.
	goneID, err := id.New(id.PrefixJob)
	if err != nil {
		t.Fatalf("id.New: %v", err)
	}
	gone := queued
	gone.ID = goneID
	gone.Status = jobs.StatusFailed
	httpapi.PublishAdminJobUpdated(hub, mgr, gone)
	httpapi.PublishAdminJobUpdated(hub, mgr, queued)
	got = nextAdminJobEvent(t, br)
	if got.Job.ID != queued.ID {
		t.Fatalf("event after a missing-row notification is for job %s, want %s: a deleted job was announced", got.Job.ID, queued.ID)
	}
}
