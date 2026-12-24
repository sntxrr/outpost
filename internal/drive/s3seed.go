package drive

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func (s *Service) enqueueS3SeedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, target s3WorkspaceTarget) error {
	if s.jobs == nil {
		return nil
	}
	payload, err := json.Marshal(target.bindingKey())
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID, Kind: s3SeedJobKind, DedupeKey: s3MutationJobKind, Payload: payload,
	})
	return err
}

func (s *Service) runS3Seed(ctx context.Context, rc jobs.RunContext) error {
	var binding string
	if err := json.Unmarshal(rc.Job.Payload, &binding); err != nil {
		return jobs.Permanent(errors.New("Could not load S3 provisioning"))
	}
	workspaceID := rc.Job.WorkspaceID
	// The active job reserves storage access but leaves SQLite and reads
	// available while the provisioning requests go to S3.
	unlock := s.lockWorkspace(workspaceID)
	target, remote, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	unlock()
	if err != nil {
		return err
	}
	if !remote || target.bindingKey() != binding || !s.s3Writable(ctx, target) {
		return nil
	}
	res, err := s.newS3WriteBackend(target).CreateFolder(ctx, ".", notesRoot, true)
	if errors.Is(err, ErrNameTaken) {
		return nil // Scanning reports the occupied path without blocking Drive.
	}
	if err != nil {
		return errors.New("Could not create the S3 Workspace Notes folder")
	}
	created := res.Created != nil
	existing := res.Existing
	if existing == nil {
		existing = res.Created
	}
	if existing.relPath != notesRoot {
		return nil
	}
	unlock = s.lockWorkspace(workspaceID)
	defer unlock()
	var changes []wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, indexed, err := s.indexItemTx(WithServerAttribution(ctx), q, workspaceID, 0, *existing, created)
		if err != nil {
			return err
		}
		change, err := s.appendStorageChange(ctx, q, workspaceID)
		changes = append(indexed, change)
		return err
	})
	if err == nil {
		s.notifyChanges(changes)
	}
	return err
}
