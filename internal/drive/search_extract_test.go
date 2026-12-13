package drive

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

func TestDriveSearchExtractionDefersWhileIndexing(t *testing.T) {
	t.Parallel()
	service := newWatchTestService(t)

	t.Run("releases maintenance worker and resumes without retry once indexing finishes", func(t *testing.T) {
		ctx := t.Context()
		workspace := provisionWatchTestWorkspace(t, service, "extract-defer")
		now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)

		clk := clock.NewFake(now)
		mgr, err := jobs.NewManager(jobs.Options{
			Store:                  service.store,
			Clock:                  clk,
			Logger:                 slog.Default(),
			MaintenanceConcurrency: 1,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := service.RegisterSearchJobs(mgr); err != nil {
			t.Fatal(err)
		}
		otherDone := make(chan struct{}, 1)
		if err := mgr.Register("test.other_maintenance", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
			select {
			case otherDone <- struct{}{}:
			default:
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = mgr.Shutdown(shutdownCtx)
			service.jobs = nil
		})
		t.Cleanup(func() { service.finishIndexing(workspace.WorkspaceID) })

		root := filepath.Join(service.users.Name(), workspace.StorageSlug)
		if err := os.WriteFile(filepath.Join(root, "report.txt"), []byte("indexingwaitterm"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := service.ScanExisting(ctx); err != nil {
			t.Fatal(err)
		}

		// Simulate an in-progress startup or storage-rebind scan before workers start.
		if !service.markIndexing(workspace.WorkspaceID) {
			t.Fatal("expected workspace not to be indexing yet")
		}

		deferredCh := make(chan jobs.Job, 1)
		succeededCh := make(chan jobs.Job, 1)
		failedRetryCh := make(chan jobs.Job, 1)
		mgr.SetOnJobUpdated(func(job jobs.Job) {
			if job.Kind != driveBodyExtractionJob || job.WorkspaceID != workspace.WorkspaceID {
				return
			}
			switch job.Status {
			case jobs.StatusQueued:
				if job.Attempts > 0 || job.LastError != nil {
					select {
					case failedRetryCh <- job:
					default:
					}
					return
				}
				if job.RunAt.After(now) {
					select {
					case deferredCh <- job:
					default:
					}
				}
			case jobs.StatusSucceeded:
				select {
				case succeededCh <- job:
				default:
				}
			}
		})

		if err := mgr.Start(ctx); err != nil {
			t.Fatal(err)
		}

		select {
		case deferred := <-deferredCh:
			if deferred.Attempts != 0 || deferred.LastError != nil {
				t.Fatalf("unexpected deferred job state: %+v", deferred)
			}
		case retried := <-failedRetryCh:
			t.Fatalf("extraction job failed into retry backoff instead of deferring: %+v", retried)
		case <-ctx.Done():
			t.Fatalf("timed out waiting for extraction job to defer: %v", ctx.Err())
		}

		// The single PoolMaintenance worker slot must be free while indexing continues.
		if _, err := mgr.Enqueue(ctx, jobs.EnqueueInput{
			WorkspaceID: workspace.WorkspaceID,
			Pool:        jobs.PoolMaintenance,
			Kind:        "test.other_maintenance",
		}); err != nil {
			t.Fatal(err)
		}
		select {
		case <-otherDone:
		case <-ctx.Done():
			t.Fatalf("other maintenance job was blocked while Workspace was indexing: %v", ctx.Err())
		}

		// Clearing indexing wakes the deferred extraction job on a frozen FakeClock.
		service.finishIndexing(workspace.WorkspaceID)

		var completed jobs.Job
		select {
		case completed = <-succeededCh:
		case retried := <-failedRetryCh:
			t.Fatalf("extraction job retried after indexing finished: %+v", retried)
		case <-ctx.Done():
			t.Fatalf("timed out waiting for extraction job to succeed: %v", ctx.Err())
		}
		if completed.Attempts != 1 {
			t.Fatalf("extraction attempts = %d, want 1", completed.Attempts)
		}

		results, err := service.Search(ctx, workspace.WorkspaceID, SearchOptions{Query: "indexingwaitterm"})
		if err != nil {
			t.Fatal(err)
		}
		if results.TotalCount != 1 || len(results.Items) != 1 || results.Items[0].Name != "report.txt" {
			t.Fatalf("unexpected search results after indexing finished: %+v", results)
		}
	})

	t.Run("readDriveSearchBody preserves ErrIndexing", func(t *testing.T) {
		ctx := t.Context()
		workspace := provisionWatchTestWorkspace(t, service, "extract-err")
		t.Cleanup(func() { service.finishIndexing(workspace.WorkspaceID) })

		root := filepath.Join(service.users.Name(), workspace.StorageSlug)
		if err := os.WriteFile(filepath.Join(root, "midflight.txt"), []byte("midflightterm"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := service.ScanExisting(ctx); err != nil {
			t.Fatal(err)
		}
		row, err := service.store.Queries().GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
			WorkspaceID: workspace.WorkspaceID,
			RelPath:     "midflight.txt",
		})
		if err != nil {
			t.Fatal(err)
		}

		service.markIndexing(workspace.WorkspaceID)
		_, _, err = service.readDriveSearchBody(ctx, workspace.WorkspaceID, row, bodyText)
		if !errors.Is(err, ErrIndexing) {
			t.Fatalf("readDriveSearchBody error = %v, want ErrIndexing", err)
		}
	})
}
