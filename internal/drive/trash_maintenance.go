package drive

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// DeleteTrash permanently removes one item from Workspace Trash. Local
// Workspaces complete immediately; S3 Workspaces queue a durable job.
func (s *Service) DeleteTrash(ctx context.Context, workspaceID, itemID string) (MutationOutcome[struct{}], error) {
	jobID, err := s.queueS3Mutation(ctx, workspaceID, s3MutationRequest{
		Action: S3Purge, ItemIDs: []string{itemID},
	})
	if err != nil {
		return MutationOutcome[struct{}]{}, err
	}
	if jobID != "" {
		return MutationOutcome[struct{}]{JobID: jobID}, nil
	}
	return MutationOutcome[struct{}]{}, s.deleteTrashLocal(ctx, workspaceID, itemID)
}

func (s *Service) deleteTrashLocal(ctx context.Context, workspaceID, itemID string) error {
	_, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if m.s3 != nil {
			return ErrReadOnly
		}
		row, err := s.findRestorableTrash(ctx, m, itemID)
		if err != nil {
			return err
		}
		return s.purgeTrashItem(ctx, m.root, row)
	})
	return err
}

// EmptyTrash permanently removes every recoverable item in Workspace Trash.
// Local Workspaces complete immediately; S3 Workspaces queue a durable job.
func (s *Service) EmptyTrash(ctx context.Context, workspaceID string) (MutationOutcome[struct{}], error) {
	jobID, err := s.queueS3Mutation(ctx, workspaceID, s3MutationRequest{
		Action: S3Empty,
	})
	if err != nil {
		return MutationOutcome[struct{}]{}, err
	}
	if jobID != "" {
		return MutationOutcome[struct{}]{JobID: jobID}, nil
	}
	return MutationOutcome[struct{}]{}, s.emptyTrashLocal(ctx, workspaceID)
}

func (s *Service) emptyTrashLocal(ctx context.Context, workspaceID string) error {
	_, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if m.s3 != nil {
			return ErrReadOnly
		}
		rows, err := m.queries.ListDriveTrashForEmpty(ctx, workspaceID)
		if err != nil {
			return err
		}
		for i, row := range rows {
			if err := s.purgeTrashItem(ctx, m.root, row); err != nil {
				if i != 0 {
					return errors.Join(ErrPartialMutation, err)
				}
				return err
			}
		}
		return nil
	})
	return err
}

// Make a partly removed folder unrestorable, then finish the deletion on the
// next sweep if the process stops before removing the bytes or their index.
func (s *Service) purgeTrashItem(ctx context.Context, root *os.Root, row sqlcgen.DriveTrashItem) error {
	trash, err := openDirectory(root, trashDirectory)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if trash != nil {
		defer trash.Close()
	}
	if row.State != trashPurging {
		if err := setTrashState(ctx, s.store.WriteQueries(), row, trashPurging, ""); err != nil {
			return err
		}
	}
	ctx = context.WithoutCancel(ctx)
	if trash != nil {
		info, _, err := inspectTrashPath(trash, row.ItemID, row)
		if err != nil {
			return err
		}
		if info != nil {
			if err := trash.RemoveAll(row.ItemID); err != nil {
				return err
			}
		}
		if err := syncDirectory(trash); err != nil {
			return err
		}
	}
	return s.removeTrashedIndex(ctx, row)
}

func (s *Service) removeTrashedIndex(ctx context.Context, row sqlcgen.DriveTrashItem) error {
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		change, err = s.removeTrashedIndexTx(ctx, q, row)
		return err
	})
	if err == nil {
		s.sync.NotifyChange(change)
	}
	return err
}

func (s *Service) removeTrashedIndexTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveTrashItem) (wsync.Change, error) {
	rel := itemPath(trashDirectory, row.ItemID)
	ids, err := q.ListDriveTrashedSubtreeIDs(ctx, sqlcgen.ListDriveTrashedSubtreeIDsParams{
		Workspace: row.WorkspaceID, RootPath: rel, ChildStart: rel + "/", ChildEnd: rel + "0",
	})
	if err != nil {
		return wsync.Change{}, err
	}
	if err := s.deleteDriveFTSTx(ctx, q, row.WorkspaceID, row.ItemID); err != nil {
		return wsync.Change{}, err
	}
	for _, id := range ids {
		if id == row.ItemID {
			continue
		}
		if err := s.deleteDriveFTSTx(ctx, q, row.WorkspaceID, id); err != nil {
			return wsync.Change{}, err
		}
	}
	purgeIDs := make([]string, 0, len(ids)+1)
	purgeIDs = append(purgeIDs, row.ItemID)
	purgeIDs = append(purgeIDs, ids...)
	if err := s.purgeNoteEmbeddingsTx(ctx, q.DB(), row.WorkspaceID, purgeIDs); err != nil {
		return wsync.Change{}, err
	}
	if err := q.DeleteDriveTrashedSubtree(ctx, sqlcgen.DeleteDriveTrashedSubtreeParams{
		Workspace: row.WorkspaceID, RootPath: rel, ChildStart: rel + "/", ChildEnd: rel + "0",
	}); err != nil {
		return wsync.Change{}, err
	}
	return s.appendTrashChange(ctx, q, row, wsync.OpDelete)
}

func (s *Service) retireMissingTrashItem(ctx context.Context, row sqlcgen.DriveTrashItem) error {
	if err := s.removeTrashedIndex(ctx, row); err != nil {
		return err
	}
	return ErrTrashItemMissing
}

func resetTrashMove(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, transition string) error {
	if transition == trashMoving {
		return q.DeleteDriveTrashItem(ctx, sqlcgen.DeleteDriveTrashItemParams{WorkspaceID: workspaceID, ItemID: itemID})
	}
	return setTrashState(ctx, q, sqlcgen.DriveTrashItem{WorkspaceID: workspaceID, ItemID: itemID}, trashReady, "")
}

// Reconcile durable rename intents before the live scanner assigns IDs to
// restored files. Leave just the affected subtree alone if recovery fails.
func (s *Service) maintainTrash(ctx context.Context, root *os.Root, workspaceID string) (map[string]struct{}, error) {
	q := s.store.Queries()
	rows, err := q.ListDriveTrashMaintenance(ctx, sqlcgen.ListDriveTrashMaintenanceParams{
		WorkspaceID: workspaceID, ExpiresAt: s.clock.Now().Unix(),
	})
	if err != nil {
		return nil, err
	}
	skipped := make(map[string]struct{})
	for _, row := range rows {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		switch row.State {
		case trashMoving, trashRestoring:
			m := &storageMutation{root: root, workspaceID: workspaceID, queries: q}
			if err := s.recoverTrashMove(ctx, m, row); err != nil {
				rel := row.OriginalPath
				if row.State == trashRestoring {
					rel = row.RestorePath
				}
				skipped[rel] = struct{}{}
				s.logger.WarnContext(ctx, "could not reconcile Drive Trash move", "workspace_id", workspaceID, "item_id", row.ItemID, scanErrorAttr(err))
			}
		case trashReady, trashPurging:
			if err := s.purgeTrashItem(ctx, root, row); err != nil {
				s.logger.WarnContext(ctx, "could not purge Drive Trash item", "workspace_id", workspaceID, "item_id", row.ItemID, scanErrorAttr(err))
			}
		}
	}
	return skipped, nil
}

func (s *Service) recoverTrashMove(ctx context.Context, m *storageMutation, row sqlcgen.DriveTrashItem) error {
	target := itemPath(trashDirectory, row.ItemID)
	if row.State == trashRestoring {
		target = row.RestorePath
	}
	info, identity, err := inspectTrashAt(m.root, target, row)
	if err != nil {
		return err
	}
	if info != nil {
		old, err := trashIndexRow(ctx, m, row)
		if err != nil {
			return err
		}
		if row.State == trashRestoring {
			if err := m.recordRestoredParents(ctx, path.Dir(target)); err != nil {
				return err
			}
		}
		m.recordMove(old, target, info, identity, row.State)
		_, err = s.commitMutation(ctx, m)
		return err
	}
	if row.State == trashMoving {
		return resetTrashMove(ctx, s.store.WriteQueries(), row.WorkspaceID, row.ItemID, row.State)
	}
	stashed, _, err := inspectTrashAt(m.root, itemPath(trashDirectory, row.ItemID), row)
	if err != nil {
		return err
	}
	if stashed == nil {
		return s.removeTrashedIndex(ctx, row)
	}
	return resetTrashMove(ctx, s.store.WriteQueries(), row.WorkspaceID, row.ItemID, row.State)
}

func inspectTrashAt(root *os.Root, rel string, row sqlcgen.DriveTrashItem) (fs.FileInfo, string, error) {
	parent, err := openRelativeDirectory(root, path.Dir(rel))
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, ErrUnsafePath) {
		return nil, "", nil
	}
	if err != nil {
		return nil, "", err
	}
	defer parent.Close()
	return inspectTrashPath(parent, path.Base(rel), row)
}

func (m *storageMutation) recordRestoredParents(ctx context.Context, parent string) error {
	if parent == "." {
		return nil
	}
	rel := "."
	for component := range strings.SplitSeq(parent, "/") {
		rel = itemPath(rel, component)
		dir, err := m.openFolder(rel)
		if err != nil {
			return err
		}
		err = m.recordRestoreParent(ctx, dir, rel, false)
		dir.Close()
		if err != nil {
			return err
		}
	}
	return nil
}
