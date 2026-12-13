package app

import (
	"context"
	"fmt"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// startJobsManager constructs the durable job manager, wires SSE/Admin job
// callbacks, and registers maintenance, backup, storage warning, Drive, search,
// and pruning jobs. Must run after wireStreamCallbacks so sseHub.PublishChange
// is subscribed on syncSvc before settingsSvc.OnWorkspaceChange.
func (i *Instance) startJobsManager(
	ctx context.Context,
	store *db.Store,
	cryptoSvc *crypto.Service,
	mailerSvc *mailer.Sender,
	syncSvc *wsync.Service,
	driveSvc *drive.Service,
	settingsSvc *settings.Service,
	authSvc *auth.Service,
	sseHub *sse.Hub,
	adminStream *adminstream.Hub,
) (*jobs.Manager, error) {
	jobsMgr, err := jobs.NewManager(jobs.Options{
		Store:         store,
		Clock:         i.clock,
		Logger:        logging.WithSubsystem(i.logger, "jobs"),
		LeaseDuration: i.opts.JobLeaseDuration,
		BaseBackoff:   i.opts.JobBaseBackoff,
	})
	if err != nil {
		return nil, fmt.Errorf("app: init jobs manager: %w", err)
	}
	jobsMgr.SetOnJobUpdated(func(job jobs.Job) {
		sseHub.PublishJobUpdated(job)
		driveSvc.OnS3JobUpdated(job)
	})
	jobsMgr.SetOnAdminJobUpdated(func(job jobs.Job) {
		httpapi.PublishAdminJobUpdated(adminStream, jobsMgr, job)
	})
	jobsMgr.SetOnAdminJobsCleared(func(sample jobs.Job, clearedCount int64, clearedAt time.Time) {
		httpapi.PublishAdminJobsCleared(adminStream, jobsMgr, sample, clearedCount, clearedAt)
	})

	if err := jobs.RegisterMaintenanceJobs(jobsMgr, store, syncSvc, i.clock, i.Config, i.logger); err != nil {
		return nil, fmt.Errorf("app: register maintenance jobs: %w", err)
	}
	if err := backup.RegisterJobs(ctx, backup.SchedulerOptions{
		Store:  store,
		Jobs:   jobsMgr,
		Clock:  i.clock,
		Config: i.Config,
		Logger: logging.WithSubsystem(i.logger, "backup"),
		OnChange: func(ev backup.ChangeEvent) {
			adminStream.Publish(backup.AdminStreamEventBackupUpdated, ev.RunID, ev)
		},
	}); err != nil {
		return nil, fmt.Errorf("app: register backup jobs: %w", err)
	}
	if err := settingsSvc.RegisterStorageWarningJobs(jobsMgr); err != nil {
		return nil, fmt.Errorf("app: register storage warning jobs: %w", err)
	}
	acctMailer := newAccountMailer(
		store,
		cryptoSvc,
		mailerSvc,
		jobsMgr,
		i.clock,
		i.Config,
		logging.WithSubsystem(i.logger, "account_mailer"),
	)
	if err := acctMailer.registerJobs(); err != nil {
		return nil, fmt.Errorf("app: register account email jobs: %w", err)
	}
	authSvc.SetAccountEmailQueue(acctMailer)
	// Subscribed after sseHub.PublishChange so SSE fan-out always runs before
	// storage quota warning checks.
	syncSvc.Subscribe(settingsSvc.OnWorkspaceChange)
	if err := driveSvc.RegisterS3Jobs(jobsMgr); err != nil {
		return nil, fmt.Errorf("app: register S3 Drive jobs: %w", err)
	}
	if err := driveSvc.RegisterSearchJobs(jobsMgr); err != nil {
		return nil, fmt.Errorf("app: register Drive search jobs: %w", err)
	}
	if err := jobsMgr.Register("maintenance.prune_auth_state", jobs.PoolMaintenance, func(jctx context.Context, _ jobs.RunContext) error {
		pruned, perr := authSvc.PruneExpiredAuthState(jctx)
		if perr != nil {
			return fmt.Errorf("prune expired auth state: %w", perr)
		}
		if pruned > 0 {
			i.logger.InfoContext(jctx, "pruned expired auth state", "deleted", pruned)
		}
		return nil
	}); err != nil {
		return nil, fmt.Errorf("app: register auth pruning job: %w", err)
	}
	if err := jobsMgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        "maintenance.prune_auth_state",
		Pool:        jobs.PoolMaintenance,
		Interval:    jobs.DailyPruningInterval,
		DedupeKey:   "daily:maintenance.prune_auth_state",
		MaxAttempts: 3,
	}); err != nil {
		return nil, fmt.Errorf("app: schedule auth pruning job: %w", err)
	}
	if err := jobsMgr.Register("maintenance.prune_abandoned_uploads", jobs.PoolMaintenance, func(jctx context.Context, _ jobs.RunContext) error {
		pruned, perr := driveSvc.PruneExpiredUploads(jctx)
		if perr != nil {
			return fmt.Errorf("prune abandoned uploads: %w", perr)
		}
		if pruned > 0 {
			i.logger.InfoContext(jctx, "pruned abandoned tus uploads", "deleted", pruned)
		}
		return nil
	}); err != nil {
		return nil, fmt.Errorf("app: register upload pruning job: %w", err)
	}
	if err := jobsMgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        "maintenance.prune_abandoned_uploads",
		Pool:        jobs.PoolMaintenance,
		Interval:    time.Hour,
		DedupeKey:   "hourly:maintenance.prune_abandoned_uploads",
		MaxAttempts: 3,
	}); err != nil {
		return nil, fmt.Errorf("app: schedule upload pruning job: %w", err)
	}
	return jobsMgr, nil
}
