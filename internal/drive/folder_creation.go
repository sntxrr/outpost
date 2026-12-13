package drive

import (
	"context"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type folderCreationKey struct{}

type folderCreation struct {
	mutation *storageMutation
	changes  []wsync.Change
}

// WriteFolderCreation lets the HTTP creation retry record share the index
// transaction. This small metadata operation acquires the storage lock first,
// matching the ordering used by scans and streaming mutations.
func (s *Service) WriteFolderCreation(ctx context.Context, workspaceID string, write func(context.Context, *sqlcgen.Queries) error) error {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	creation := &folderCreation{}
	err := s.store.WriteTx(context.WithValue(ctx, folderCreationKey{}, creation), write)
	m := creation.mutation
	if m == nil {
		return err // A replay or request rejected before reaching storage.
	}
	defer m.close()
	if err == nil {
		s.notifyChanges(creation.changes)
		return nil
	}
	if len(m.applied) != 0 {
		if rollbackErr := m.rollbackCreatedFolder(ctx); rollbackErr != nil {
			if s.logger != nil {
				s.logger.ErrorContext(ctx, "could not roll back Drive folder creation", "workspace_id", m.workspaceID, "error", rollbackErr)
			}
			return errors.Join(err, rollbackErr, s.recoverMutation(ctx, m))
		}
	}
	return err
}

func (s *Service) CreateFolderTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, parentID, name string, reuseExisting bool) (item Item, reused bool, err error) {
	creation, _ := ctx.Value(folderCreationKey{}).(*folderCreation)
	if creation == nil || creation.mutation != nil {
		return Item{}, false, errors.New("drive: missing folder creation transaction")
	}
	m, err := s.openMutation(ctx, q, workspaceID)
	if err != nil {
		return Item{}, false, err
	}
	creation.mutation = m
	existing, err := m.createFolder(ctx, parentID, name, reuseExisting)
	if err != nil {
		return Item{}, false, err
	}
	if existing != nil {
		// Observe an external directory that may have arrived before the scan.
		// Keep it out of the rollback list because this request didn't create it.
		row, changes, err := s.indexItemTx(ctx, q, workspaceID, 0, *existing, false)
		creation.changes = changes
		if err != nil {
			return Item{}, false, err
		}
		item, err := itemWithStar(ctx, q, row)
		return item, true, err
	}
	items, changes, _, err := s.indexMutation(ctx, q, m)
	creation.changes = changes
	return firstItem(items), false, err
}
