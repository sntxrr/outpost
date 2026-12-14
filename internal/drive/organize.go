package drive

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path"
	"strings"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var (
	ErrInvalidSelection   = errors.New("drive: invalid selection")
	ErrInvalidDestination = errors.New("drive: invalid destination")
	ErrPartialMutation    = errors.New("drive: only part of the storage operation completed")
)

// TransferNameError points out the existing source entry that needs attention.
type TransferNameError struct {
	Path  string
	Cause error
}

func (e *TransferNameError) Error() string { return e.Cause.Error() }
func (e *TransferNameError) Unwrap() error { return e.Cause }

func (m *storageMutation) createFolder(ctx context.Context, parentID, rawName string, reuseExisting bool) (*foundItem, error) {
	name, err := normalizeName(rawName)
	if err != nil {
		return nil, err
	}
	parentPath, err := m.folderPath(ctx, parentID)
	if err != nil {
		return nil, err
	}
	if m.enforceShareLinkWall && m.svc != nil {
		if err := m.svc.checkShareLinkWriteWallTx(ctx, m.queries.DB(), m.workspaceID, "", itemPath(parentPath, name), false); err != nil {
			return nil, err
		}
	}
	res, err := m.backend.CreateFolder(ctx, parentPath, name, reuseExisting)
	if res.Created != nil {
		m.createdFolderToken = res.DeleteToken
		m.applied = append(m.applied, appliedMutation{entries: []foundItem{*res.Created}})
	}
	if err != nil {
		return nil, err
	}
	return res.Existing, nil
}

type RenameResult struct {
	Item
	LinkUpdates *LinkUpdateSummary `json:"link_updates,omitempty"`
}

// Rename renames a folder or file inside its current parent. Local Workspaces
// complete immediately; S3 Workspaces queue a durable background storage job.
func (s *Service) Rename(ctx context.Context, workspaceID, itemID, rawName string) (MutationOutcome[RenameResult], error) {
	updateLinks, err := s.shouldAutoUpdateNoteLinks(ctx, workspaceID)
	if err != nil {
		return MutationOutcome[RenameResult]{}, err
	}
	jobID, err := s.queueS3Mutation(ctx, workspaceID, s3MutationRequest{
		Action: S3Rename, ItemIDs: []string{itemID}, Name: rawName, UpdateLinks: updateLinks,
		EnforceShareLinkWall: HasShareLinkWriteWall(ctx),
	})
	if err != nil {
		return MutationOutcome[RenameResult]{}, err
	}
	if jobID != "" {
		return MutationOutcome[RenameResult]{JobID: jobID}, nil
	}
	res, err := s.renameLocal(ctx, workspaceID, itemID, rawName, updateLinks)
	return MutationOutcome[RenameResult]{Immediate: res}, err
}

func (s *Service) renameLocal(ctx context.Context, workspaceID, itemID, rawName string, updateLinks bool) (RenameResult, error) {
	name, err := normalizeName(rawName)
	if err != nil {
		return RenameResult{}, err
	}
	var unchanged Item
	var links moveLinkReport
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		row, err := findVisibleItem(ctx, m.queries, workspaceID, itemID)
		if err != nil {
			return err
		}
		if protectedNotes(row) {
			return ErrProtectedNotes
		}
		parentPath := path.Dir(row.RelPath)
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, row.ID, row.RelPath, row.Kind == "folder"); err != nil {
				return err
			}
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, "", itemPath(parentPath, name), false); err != nil {
				return err
			}
		}
		parent, err := m.openFolder(parentPath)
		if err != nil {
			return err
		}
		defer parent.Close()
		if row.Name == name {
			if _, err := liveItem(parent, row); err != nil {
				return err
			}
			item, err := itemWithStar(ctx, m.queries, row)
			if err != nil {
				return err
			}
			batch := []Item{item}
			if err := s.attachDriveItemTagsTx(ctx, m.queries, workspaceID, batch); err != nil {
				return err
			}
			unchanged = batch[0]
			return nil
		}
		if updateLinks {
			m.linkReport = &links
			if err := s.collectLinkUpdates(ctx, m, row, itemPath(parentPath, name)); err != nil {
				return err
			}
		}
		return m.moveItem(ctx, parent, parent, parentPath, row, name, true)
	})
	if unchanged.ID != "" {
		return RenameResult{Item: unchanged}, err
	}
	return RenameResult{Item: firstItem(items), LinkUpdates: links.result()}, err
}

const MaxTransferItems = 100

type TransferResult struct {
	Items          []Item             `json:"items" doc:"Transferred items in request order."`
	SkippedEntries int                `json:"skipped_entries,omitempty" doc:"Entries omitted while copying, including ignored subdirectories counted once each."`
	LinkUpdates    *LinkUpdateSummary `json:"link_updates,omitempty"`
}

// Transfer moves or copies a selection into one destination. Validate the
// entire selection before changing paths, including collisions between items.
// Local Workspaces complete immediately; S3 Workspaces queue a durable job.
func (s *Service) Transfer(ctx context.Context, workspaceID, folderID string, ids []string, copyItems bool) (MutationOutcome[TransferResult], error) {
	action := S3Move
	var updateLinks bool
	if copyItems {
		action = S3Copy
	} else {
		var err error
		updateLinks, err = s.shouldAutoUpdateNoteLinks(ctx, workspaceID)
		if err != nil {
			return MutationOutcome[TransferResult]{}, err
		}
	}
	jobID, err := s.queueS3Mutation(ctx, workspaceID, s3MutationRequest{
		Action: action, ItemIDs: ids, DestinationID: folderID, UpdateLinks: updateLinks,
		EnforceShareLinkWall: HasShareLinkWriteWall(ctx),
	})
	if err != nil {
		return MutationOutcome[TransferResult]{}, err
	}
	if jobID != "" {
		return MutationOutcome[TransferResult]{JobID: jobID}, nil
	}
	res, err := s.transferLocal(ctx, workspaceID, folderID, ids, copyItems, updateLinks)
	return MutationOutcome[TransferResult]{Immediate: res}, err
}

func (s *Service) transferLocal(ctx context.Context, workspaceID, folderID string, ids []string, copyItems, updateLinks bool) (TransferResult, error) {
	if len(ids) == 0 || len(ids) > MaxTransferItems {
		return TransferResult{}, ErrInvalidSelection
	}
	if copyItems {
		return s.copySelection(ctx, workspaceID, folderID, ids)
	}
	var links moveLinkReport
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		destPath, err := m.folderPath(ctx, folderID)
		if err != nil {
			return err
		}
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, folderID, destPath, false); err != nil {
				return err
			}
		}
		dest, err := m.openFolder(destPath)
		if err != nil {
			return err
		}
		defer dest.Close()
		plans, err := m.planTransfer(ctx, dest, destPath, ids, false)
		if err != nil {
			return err
		}
		defer closeTransferSources(plans)
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, folderID, destPath, false); err != nil {
				return err
			}
			for _, plan := range plans {
				if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, plan.row.ID, plan.row.RelPath, plan.row.Kind == "folder"); err != nil {
					return err
				}
				if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, "", itemPath(destPath, plan.name), false); err != nil {
					return err
				}
			}
		}
		if updateLinks {
			m.linkReport = &links
			for _, plan := range plans {
				if err := s.collectLinkUpdates(ctx, m, plan.row, itemPath(destPath, plan.name)); err != nil {
					return err
				}
			}
		}
		for _, plan := range plans {
			if err := m.moveItem(ctx, plan.source, dest, destPath, plan.row, plan.name, false); err != nil {
				return err
			}
		}
		return nil
	})
	return TransferResult{Items: items, LinkUpdates: links.result()}, err
}

type transferItem struct {
	row    sqlcgen.DriveItem
	name   string
	source *os.Root
	info   fs.FileInfo
}

func closeTransferSources(items []transferItem) {
	for _, item := range items {
		if item.source != nil {
			_ = item.source.Close()
		}
	}
}

func (m *storageMutation) planTransfer(ctx context.Context, dest *os.Root, destPath string, ids []string, copyItems bool) ([]transferItem, error) {
	items := make([]transferItem, 0, len(ids))
	paths := make(map[string]bool, len(ids))
	names := make(map[string]bool, len(ids))
	for _, itemID := range ids {
		row, err := findVisibleItem(ctx, m.queries, m.workspaceID, itemID)
		if err != nil {
			return nil, err
		}
		if !copyItems && protectedNotes(row) {
			return nil, ErrProtectedNotes
		}
		if paths[row.RelPath] {
			return nil, ErrInvalidSelection
		}
		paths[row.RelPath] = true
		if row.Kind == "folder" && (destPath == row.RelPath || strings.HasPrefix(destPath, row.RelPath+"/")) {
			return nil, ErrInvalidDestination
		}
		if !copyItems && path.Dir(row.RelPath) == destPath {
			return nil, ErrInvalidDestination
		}
		name, err := normalizeName(row.Name)
		if err != nil {
			return nil, &TransferNameError{Path: row.RelPath, Cause: err}
		}
		key := equivalentName(name)
		if names[key] {
			return nil, ErrNameTaken
		}
		names[key] = true
		if err := requireAvailableName(dest, name); err != nil {
			return nil, err
		}
		items = append(items, transferItem{row: row, name: name})
	}
	for _, item := range items {
		for parent := path.Dir(item.row.RelPath); parent != "."; parent = path.Dir(parent) {
			if paths[parent] {
				return nil, ErrInvalidSelection
			}
		}
	}
	for i := range items {
		item := &items[i]
		var err error
		item.source, err = m.openFolder(path.Dir(item.row.RelPath))
		if err == nil {
			item.info, err = liveItem(item.source, item.row)
		}
		if err != nil {
			closeTransferSources(items[:i+1])
			return nil, err
		}
	}
	return items, nil
}

func liveItem(parent *os.Root, row sqlcgen.DriveItem) (fs.FileInfo, error) {
	info, err := parent.Lstat(row.Name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if row.Kind == "file" && info.Mode().IsRegular() || row.Kind == "folder" && info.IsDir() {
		return info, nil
	}
	return nil, ErrUnsafePath
}

func (m *storageMutation) moveItem(ctx context.Context, source, dest *os.Root, destPath string, row sqlcgen.DriveItem, name string, sameParent bool) error {
	info, err := liveItem(source, row)
	if err != nil {
		return err
	}
	return m.moveObservedItem(ctx, source, dest, destPath, row, name, sameParent, info, "")
}

func (m *storageMutation) moveObservedItem(ctx context.Context, source, dest *os.Root, destPath string, row sqlcgen.DriveItem, name string, sameParent bool, info fs.FileInfo, trashTransition string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := moveExclusive(source, row.Name, dest, name, info, sameParent); err != nil {
		if errors.Is(err, errMoveRecovery) {
			m.needsScan = true
		}
		return err
	}
	committed, err := dest.Lstat(name)
	if err != nil || !os.SameFile(info, committed) {
		m.needsScan = true
		return errors.Join(ErrUnsafePath, err)
	}
	m.recordMove(row, itemPath(destPath, name), committed, localIdentityIn(dest, name, committed), trashTransition)
	if sameParent {
		return syncDirectory(dest)
	}
	return errors.Join(syncDirectory(dest), syncDirectory(source))
}

func (m *storageMutation) recordMove(row sqlcgen.DriveItem, target string, info fs.FileInfo, localID, trashTransition string) {
	class := classify(path.Base(target), info.IsDir(), visible)
	if trashTransition == trashMoving {
		class = hidden
	}
	m.applied = append(m.applied, appliedMutation{
		move: &row, trashTransition: trashTransition,
		entries: []foundItem{{relPath: target, info: info, class: class, localID: localID}},
	})
}

// If index commit fails, restore moves while their original locations are
// free. Preserve the moved bytes for reconciliation if an external writer
// has occupied the old path, and leave creates/copies in place.
func (s *Service) rollbackMoves(ctx context.Context, m *storageMutation) (bool, error) {
	clean := !m.needsScan
	var rollbackErr error
	for i := len(m.applied) - 1; i >= 0; i-- {
		op := m.applied[i]
		if op.move == nil {
			clean = false
			continue
		}
		err := m.rollbackMove(*op.move, op.entries[0])
		if err == nil && op.trashTransition != "" {
			err = resetTrashMove(ctx, s.store.WriteQueries(), m.workspaceID, op.move.ID, op.trashTransition)
		}
		if err != nil {
			clean = false
			rollbackErr = errors.Join(rollbackErr, err)
		}
	}
	return clean, rollbackErr
}

func (m *storageMutation) rollbackMove(old sqlcgen.DriveItem, committed foundItem) error {
	oldParent, newParent := path.Dir(old.RelPath), path.Dir(committed.relPath)
	from, err := m.openFolder(newParent)
	if err != nil {
		return err
	}
	defer from.Close()
	name := path.Base(committed.relPath)
	info, err := from.Lstat(name)
	if err != nil || !os.SameFile(committed.info, info) {
		return ErrUnsafePath
	}
	to, err := m.openFolder(oldParent)
	if err != nil {
		return err
	}
	defer to.Close()
	if err := moveExclusive(from, name, to, old.Name, info, oldParent == newParent); err != nil {
		return err
	}
	return errors.Join(syncDirectory(from), syncDirectory(to))
}

var errMoveRecovery = errors.New("drive: incomplete rename recovery")

func moveExclusive(source *os.Root, old string, dest *os.Root, name string, info fs.FileInfo, sameParent bool) error {
	var except string
	if sameParent {
		except = old
	}
	occupied, err := findEquivalentNameExcept(dest, name, except)
	if err != nil {
		return err
	}
	if occupied != "" {
		return ErrNameTaken
	}
	err = renameExclusive(source, old, dest, name)
	if err == nil || !sameParent || !errors.Is(err, ErrNameTaken) || equivalentName(old) != equivalentName(name) {
		return err
	}

	// On a case-insensitive volume both spellings can resolve to the
	// same entry. A temporary hop gives the final rename a vacant target
	// while both steps remain exclusive.
	atTarget, statErr := dest.Lstat(name)
	if statErr != nil || !os.SameFile(info, atTarget) {
		return err
	}
	stage := temporaryName()
	if err := renameExclusive(source, old, source, stage); err != nil {
		return err
	}
	if err := renameExclusive(source, stage, dest, name); err != nil {
		if undoErr := renameExclusive(source, stage, source, old); undoErr != nil {
			return errors.Join(errMoveRecovery, err, undoErr)
		}
		return err
	}
	return nil
}

func temporaryName() string {
	return ".outpost." + uuid.NewString() + ".tmp"
}

func syncDirectory(root *os.Root) error {
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func renameExclusive(source *os.Root, old string, dest *os.Root, name string) error {
	from, err := source.Open(".")
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := dest.Open(".")
	if err != nil {
		return err
	}
	defer to.Close()
	err = renameNoReplace(int(from.Fd()), old, int(to.Fd()), name)
	if errors.Is(err, fs.ErrExist) {
		return ErrNameTaken
	}
	return err
}
