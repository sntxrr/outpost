package search

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	// Register SQLite FTS scalar functions and projections required by Calendar,
	// Contacts, and Tasks reindexing whenever internal/search is linked.
	_ "github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	_ "github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	_ "github.com/tumbleweedlabs/outpost/internal/tasks"
)

// Pillar identifies a single searchable pillar or "all" for every pillar.
type Pillar string

const (
	PillarAll      Pillar = "all"
	PillarDrive    Pillar = "drive"
	PillarNotes    Pillar = "notes"
	PillarCalendar Pillar = "calendar"
	PillarContacts Pillar = "contacts"
	PillarMail     Pillar = "mail"
	PillarTasks    Pillar = "tasks"

	// ReindexJobKind is the durable background job kind for rebuilding search indexes.
	ReindexJobKind = "search.reindex"
)

// ErrInvalidPillar is returned when a caller specifies an unknown search pillar.
var ErrInvalidPillar = errors.New("pillar must be all, drive, notes, calendar, contacts, mail, or tasks")

var allPillars = []Pillar{
	PillarDrive,
	PillarNotes,
	PillarCalendar,
	PillarContacts,
	PillarMail,
	PillarTasks,
}

// ParsePillar normalizes and validates a pillar name. Empty string maps to PillarAll.
func ParsePillar(raw string) (Pillar, error) {
	switch Pillar(strings.ToLower(strings.TrimSpace(raw))) {
	case "", PillarAll:
		return PillarAll, nil
	case PillarDrive:
		return PillarDrive, nil
	case PillarNotes:
		return PillarNotes, nil
	case PillarCalendar:
		return PillarCalendar, nil
	case PillarContacts:
		return PillarContacts, nil
	case PillarMail:
		return PillarMail, nil
	case PillarTasks:
		return PillarTasks, nil
	default:
		return "", ErrInvalidPillar
	}
}

// PillarsToRun expands a validated Pillar into the concrete ordered list of pillars to rebuild.
func PillarsToRun(p Pillar) ([]Pillar, error) {
	parsed, err := ParsePillar(string(p))
	if err != nil {
		return nil, err
	}
	if parsed == PillarAll {
		return slices.Clone(allPillars), nil
	}
	return []Pillar{parsed}, nil
}

// NeedsDrive reports whether rebuilding p requires an open drive.Service.
func NeedsDrive(p Pillar) bool {
	return p == "" || p == PillarAll || p == PillarDrive || p == PillarNotes
}

// semanticKindForPillar maps a search pillar to its semantic embeddings
// ItemKind, or ("", false) for pillars without vector indexes.
func semanticKindForPillar(p Pillar) (embeddings.ItemKind, bool) {
	switch p {
	case PillarDrive:
		return embeddings.ItemKindDrive, true
	case PillarNotes:
		return embeddings.ItemKindNote, true
	case PillarMail:
		return embeddings.ItemKindMail, true
	default:
		return "", false
	}
}

// PillarResult reports the rebuilt count for a single pillar.
type PillarResult struct {
	Pillar                 Pillar `json:"pillar"`
	Items                  int64  `json:"items"`
	SkippedWorkspaces      int64  `json:"skipped_workspaces,omitempty"`
	SemanticVectorsCleared int64  `json:"semantic_vectors_cleared,omitempty"`
}

// ReindexResult summarizes a completed search index rebuild.
type ReindexResult struct {
	Pillar                     Pillar         `json:"pillar"`
	Pillars                    []PillarResult `json:"pillars"`
	Total                      int64          `json:"total"`
	SemanticBackfillEnqueued   bool           `json:"semantic_backfill_enqueued,omitempty"`
	SemanticResetSkippedReason string         `json:"semantic_reset_skipped_reason,omitempty"`
}

// ReindexProgress is persisted as privacy-safe job progress JSON while a
// search.reindex job runs.
type ReindexProgress struct {
	Pillar                     Pillar         `json:"pillar"`
	CurrentPillar              Pillar         `json:"current_pillar,omitempty"`
	CompletedPillars           []PillarResult `json:"completed_pillars"`
	TotalItems                 int64          `json:"total_items"`
	SemanticBackfillEnqueued   bool           `json:"semantic_backfill_enqueued,omitempty"`
	SemanticResetSkippedReason string         `json:"semantic_reset_skipped_reason,omitempty"`
}

// ReindexOptions configures a single search index rebuild run.
type ReindexOptions struct {
	Store             *db.Store
	Drive             *drive.Service
	Embeddings        *embeddings.Service
	EmbeddingsEnabled bool
	Jobs              *jobs.Manager
	Clock             clock.Clock
	Pillar            Pillar
	ShouldStop        func() bool
	OnProgress        func(ctx context.Context, progress ReindexProgress) error
}

// Reindex rebuilds the selected search indexes from canonical source rows.
// When semantic embeddings are enabled, reindexing drive, notes, mail, or all
// also resets stored semantic vectors for the reindexed scope(s) and queues
// the resumable embeddings backfill job.
func Reindex(ctx context.Context, opts ReindexOptions) (ReindexResult, error) {
	if opts.Store == nil {
		return ReindexResult{}, errors.New("search reindex: store is required")
	}
	pillar, err := ParsePillar(string(opts.Pillar))
	if err != nil {
		return ReindexResult{}, err
	}
	targets, err := PillarsToRun(pillar)
	if err != nil {
		return ReindexResult{}, err
	}
	if NeedsDrive(pillar) && opts.Drive == nil {
		return ReindexResult{}, errors.New("search reindex: drive service is required for drive and notes pillars")
	}

	embeddingsActive := (opts.Embeddings != nil && opts.Embeddings.IsOperational()) ||
		(opts.Embeddings == nil && opts.EmbeddingsEnabled)
	var skippedSemanticReason string
	if opts.Embeddings != nil && opts.Embeddings.Enabled() && !opts.Embeddings.IsOperational() {
		for _, target := range targets {
			if _, ok := semanticKindForPillar(target); ok {
				skippedSemanticReason = "ai_helper_unavailable"
				break
			}
		}
	}
	var embStore *embeddings.Store
	if embeddingsActive {
		if opts.Embeddings != nil {
			embStore = opts.Embeddings.Store()
		} else {
			embStore = embeddings.NewStore(opts.Store, opts.Clock)
		}
	}

	enqueueBackfill := func(enqueueCtx context.Context) (bool, error) {
		if opts.Embeddings != nil {
			return opts.Embeddings.EnqueueBackfillIfActive(enqueueCtx)
		}
		if opts.Jobs != nil {
			_, err := opts.Jobs.Enqueue(enqueueCtx, jobs.EnqueueInput{
				Pool:        jobs.PoolMaintenance,
				Kind:        embeddings.JobKindBackfill,
				DedupeKey:   embeddings.JobKindBackfill,
				MaxAttempts: jobs.DefaultMaxAttempts,
			})
			if err != nil {
				return false, err
			}
			return true, nil
		}
		return false, nil
	}

	res := ReindexResult{
		Pillar:                     pillar,
		Pillars:                    make([]PillarResult, 0, len(targets)),
		SemanticResetSkippedReason: skippedSemanticReason,
	}
	var semanticNeedBackfill bool
	var anySkippedWorkspaces bool

	enqueueIfReset := func() {
		if semanticNeedBackfill && ctx.Err() == nil {
			if enqueued, err := enqueueBackfill(ctx); err == nil && enqueued {
				res.SemanticBackfillEnqueued = true
			}
		}
	}

	for _, target := range targets {
		if opts.ShouldStop != nil && opts.ShouldStop() {
			enqueueIfReset()
			return res, jobs.ErrJobCancelled
		}
		if err := ctx.Err(); err != nil {
			return res, err
		}
		if opts.OnProgress != nil {
			if err := opts.OnProgress(ctx, ReindexProgress{
				Pillar:                     pillar,
				CurrentPillar:              target,
				CompletedPillars:           slices.Clone(res.Pillars),
				TotalItems:                 res.Total,
				SemanticResetSkippedReason: skippedSemanticReason,
			}); err != nil {
				enqueueIfReset()
				return res, err
			}
		}

		var count int64
		var skipped int64
		var skippedWorkspaceIDs []string
		switch target {
		case PillarDrive:
			var stats drive.ReindexStats
			stats, err = opts.Drive.ReindexDriveSearch(ctx, opts.ShouldStop)
			count, skipped, skippedWorkspaceIDs = stats.Items, stats.SkippedWorkspaces, stats.SkippedWorkspaceIDs
		case PillarNotes:
			var stats drive.ReindexStats
			stats, err = opts.Drive.ReindexNotesSearch(ctx, opts.ShouldStop)
			count, skipped, skippedWorkspaceIDs = stats.Items, stats.SkippedWorkspaces, stats.SkippedWorkspaceIDs
		case PillarCalendar:
			count, err = db.ReindexCalendarSearch(ctx, opts.Store, opts.ShouldStop)
		case PillarContacts:
			count, err = db.ReindexContactsSearch(ctx, opts.Store, opts.ShouldStop)
		case PillarMail:
			count, err = mail.ReindexSearch(ctx, opts.Store, opts.ShouldStop)
		case PillarTasks:
			count, err = db.ReindexTasksSearch(ctx, opts.Store, opts.ShouldStop)
		}
		if err != nil {
			enqueueIfReset()
			if errors.Is(err, db.ErrSearchReindexCancelled) {
				return res, jobs.ErrJobCancelled
			}
			return res, fmt.Errorf("reindex %s: %w", target, err)
		}
		if skipped > 0 {
			anySkippedWorkspaces = true
		}

		var semanticCleared int64
		if embeddingsActive {
			if kind, ok := semanticKindForPillar(target); ok {
				if opts.ShouldStop != nil && opts.ShouldStop() {
					enqueueIfReset()
					return res, jobs.ErrJobCancelled
				}
				if err := ctx.Err(); err != nil {
					return res, err
				}
				cleared, rerr := embStore.ResetKindEmbeddings(ctx, kind, skippedWorkspaceIDs, opts.ShouldStop)
				semanticCleared = cleared
				if cleared > 0 {
					semanticNeedBackfill = true
				}
				if rerr != nil {
					enqueueIfReset()
					if errors.Is(rerr, db.ErrSearchReindexCancelled) {
						return res, jobs.ErrJobCancelled
					}
					return res, fmt.Errorf("reindex %s semantic embeddings: %w", target, rerr)
				}
				if skipped == 0 || count > 0 {
					semanticNeedBackfill = true
				}
			}
		}

		res.Pillars = append(res.Pillars, PillarResult{
			Pillar:                 target,
			Items:                  count,
			SkippedWorkspaces:      skipped,
			SemanticVectorsCleared: semanticCleared,
		})
		res.Total += count

		if opts.OnProgress != nil {
			if err := opts.OnProgress(ctx, ReindexProgress{
				Pillar:                     pillar,
				CompletedPillars:           slices.Clone(res.Pillars),
				TotalItems:                 res.Total,
				SemanticResetSkippedReason: skippedSemanticReason,
			}); err != nil {
				enqueueIfReset()
				return res, err
			}
		}
	}

	if embeddingsActive && semanticNeedBackfill {
		if opts.ShouldStop != nil && opts.ShouldStop() {
			enqueueIfReset()
			return res, jobs.ErrJobCancelled
		}
		if err := ctx.Err(); err != nil {
			return res, err
		}
		if pillar == PillarAll && !anySkippedWorkspaces {
			if _, err := embStore.SweepOrphans(ctx); err != nil {
				enqueueIfReset()
				return res, fmt.Errorf("reindex sweep embedding orphans: %w", err)
			}
		}
		enqueued, err := enqueueBackfill(ctx)
		if err != nil {
			return res, fmt.Errorf("reindex enqueue semantic backfill: %w", err)
		}
		res.SemanticBackfillEnqueued = enqueued
		if opts.OnProgress != nil && res.SemanticBackfillEnqueued {
			if err := opts.OnProgress(ctx, ReindexProgress{
				Pillar:                     pillar,
				CompletedPillars:           slices.Clone(res.Pillars),
				TotalItems:                 res.Total,
				SemanticBackfillEnqueued:   true,
				SemanticResetSkippedReason: skippedSemanticReason,
			}); err != nil {
				return res, err
			}
		}
	}

	return res, nil
}

type reindexJobPayload struct {
	Pillar Pillar `json:"pillar"`
}

// EnqueueReindexTx enqueues an Instance-wide search.reindex job inside an
// existing Store.WriteTx. Only one search.reindex job may be active at a time
// across the Instance; attempting to enqueue a second while one is queued or
// running returns jobs.ErrJobBusy.
func EnqueueReindexTx(ctx context.Context, mgr *jobs.Manager, q *sqlcgen.Queries, rawPillar string) (jobs.Job, Pillar, error) {
	pillar, err := ParsePillar(rawPillar)
	if err != nil {
		return jobs.Job{}, "", err
	}
	if _, err := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
		Column1:   "",
		DedupeKey: sql.NullString{String: ReindexJobKind, Valid: true},
	}); err == nil {
		return jobs.Job{}, "", jobs.ErrJobBusy
	} else if !errors.Is(err, sql.ErrNoRows) {
		return jobs.Job{}, "", fmt.Errorf("search reindex: check active job: %w", err)
	}
	payload, err := json.Marshal(reindexJobPayload{Pillar: pillar})
	if err != nil {
		return jobs.Job{}, "", err
	}
	job, err := mgr.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        ReindexJobKind,
		DedupeKey:   ReindexJobKind,
		Payload:     payload,
		MaxAttempts: 3,
	})
	if err != nil {
		return jobs.Job{}, "", err
	}
	return job, pillar, nil
}

// RegisterReindexJob registers the Instance-wide search.reindex handler on
// mgr's maintenance pool, honouring cooperative CancelRequested checkpoints.
func RegisterReindexJob(mgr *jobs.Manager, store *db.Store, driveSvc *drive.Service, embeddingsSvc *embeddings.Service) error {
	if mgr == nil {
		return nil
	}
	return mgr.Register(ReindexJobKind, jobs.PoolMaintenance, func(ctx context.Context, rc jobs.RunContext) error {
		var payload reindexJobPayload
		if len(rc.Job.Payload) > 0 {
			if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil {
				return jobs.Permanent(fmt.Errorf("invalid search reindex payload: %w", err))
			}
		}
		pillar, err := ParsePillar(string(payload.Pillar))
		if err != nil {
			return jobs.Permanent(err)
		}
		_, err = Reindex(ctx, ReindexOptions{
			Store:      store,
			Drive:      driveSvc,
			Embeddings: embeddingsSvc,
			Pillar:     pillar,
			ShouldStop: rc.CancelRequested,
			OnProgress: func(ctx context.Context, progress ReindexProgress) error {
				raw, merr := json.Marshal(progress)
				if merr != nil {
					return merr
				}
				return rc.UpdateProgress(ctx, raw)
			},
		})
		return err
	})
}
