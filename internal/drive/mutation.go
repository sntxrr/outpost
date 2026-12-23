package drive

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"sync"
	"time"

	"golang.org/x/text/unicode/norm"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// MutationOutcome is the discriminated result of a Drive storage mutation.
// Local storage operations complete synchronously with Immediate populated and
// JobID empty; S3 storage operations leave Immediate zero and set JobID
// (Queued() == true).
type MutationOutcome[T any] struct {
	Immediate T
	JobID     string
}

// Queued reports whether the mutation was accepted as a background storage job
// rather than completing synchronously.
func (o MutationOutcome[T]) Queued() bool {
	return o.JobID != ""
}

// Lock the Workspace from filesystem inspection through index commit so a
// scan cannot index the storage half of a write before the commit records it.
type workspaceMutationLock struct {
	sync.Mutex
	users int // Holders and waiters, guarded by mutationLocksMu.
}

func (s *Service) lockWorkspace(workspaceID string) func() {
	s.mutationLocksMu.Lock()
	lock := s.mutationLocks[workspaceID]
	if lock == nil {
		lock = &workspaceMutationLock{}
		s.mutationLocks[workspaceID] = lock
	}
	lock.users++
	s.mutationLocksMu.Unlock()
	lock.Lock()
	return func() {
		lock.Unlock()
		s.mutationLocksMu.Lock()
		lock.users--
		if lock.users == 0 {
			delete(s.mutationLocks, workspaceID)
		}
		s.mutationLocksMu.Unlock()
	}
}

type storageMutation struct {
	svc                  *Service
	backend              storageBackend
	root                 *os.Root
	s3                   *s3StorageBackend
	workspaceID          string
	attribution          WriteAttribution
	enforceShareLinkWall bool
	noteProjections      noteProjectionOptions
	driveTagsEnabled     bool
	queries              *sqlcgen.Queries
	applied              []appliedMutation
	createdFolderToken   string
	needsScan            bool
	linkUpdates          []incomingLinkUpdate
	linkResultItemID     string
	linkReport           *moveLinkReport
	finalize             func(context.Context, *sqlcgen.Queries, []Item) error
	afterLinks           func(context.Context, *sqlcgen.Queries, []Item) error
}

type appliedMutation struct {
	entries                     []foundItem // Parent before children.
	move                        *sqlcgen.DriveItem
	moveContentTags             map[string][]string // Keyed by item_id; present entries replace source='content' tags on relocate.
	copyExplicitTags            map[string][]string // Snapshotted source explicit tags keyed by NFC source rel_path (S3 Copy).
	copyExplicitTagsSnapshotted bool                // True when copyExplicitTags was captured durably at plan creation.
	trashTransition             string
	uploaded                    bool
}

func (s *Service) mutate(ctx context.Context, workspaceID string, apply func(*storageMutation) error) ([]Item, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return nil, err
	}
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	m, err := s.openMutation(ctx, s.store.Queries(), workspaceID)
	if err != nil {
		return nil, err
	}
	defer m.close()
	applyErr := apply(m)
	if len(m.applied) == 0 {
		if m.needsScan {
			return nil, errors.Join(ErrPartialMutation, applyErr, s.recoverMutation(ctx, m))
		}
		return nil, applyErr
	}

	// Finish indexing changes that reached disk, even after disconnection or
	// a failure later in a batch. No SQLite writer is held during file IO.
	indexCtx := context.WithoutCancel(ctx)
	items, err := s.commitMutation(indexCtx, m)
	if err != nil {
		var clean bool
		var rollbackErr error
		if errors.Is(err, ErrActiveShareLinkBlocked) {
			clean, rollbackErr = s.rollbackBlockedMutation(indexCtx, m)
		} else if m.s3 == nil {
			clean, rollbackErr = s.rollbackMoves(indexCtx, m)
		}
		if s.logger != nil {
			if errors.Is(err, ErrActiveShareLinkBlocked) && clean {
				s.logger.DebugContext(indexCtx, "rolled back Drive mutation blocked by active Share Link", "workspace_id", workspaceID)
			} else {
				s.logger.ErrorContext(indexCtx, "could not index committed Drive mutation", "workspace_id", workspaceID, "error", err)
			}
		}
		if !clean {
			return nil, errors.Join(ErrPartialMutation, applyErr, err, rollbackErr, s.recoverMutation(indexCtx, m))
		}
		return nil, errors.Join(applyErr, err)
	}
	if m.linkReport != nil && len(m.linkUpdates) > 0 {
		summary, rewritten, err := s.rewriteIncomingLinks(indexCtx, m)
		m.linkReport.summary, m.linkReport.rewritten = summary, rewritten
		if err != nil && s.logger != nil {
			s.logger.WarnContext(indexCtx, "could not resolve incoming links after a Drive move", "workspace_id", workspaceID, "error", err)
		}
		if applyErr == nil && m.afterLinks != nil && m.linkReport.result() != nil {
			if updateErr := s.store.WriteTx(indexCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return m.afterLinks(ctx, q, items)
			}); updateErr != nil && s.logger != nil {
				s.logger.WarnContext(indexCtx, "could not update Drive idempotency response with link updates", "workspace_id", workspaceID, "error", updateErr)
			}
		}
	}
	if applyErr != nil {
		if m.needsScan {
			applyErr = errors.Join(applyErr, s.recoverMutation(indexCtx, m))
		}
		return items, errors.Join(ErrPartialMutation, applyErr)
	}
	return items, nil
}

func (s *Service) commitMutation(ctx context.Context, m *storageMutation) ([]Item, error) {
	// Capture hashes from the committed version before entering SQLite's
	// writer. Staged creates/copies reuse their streaming digest only when
	// the post-rename stat still matches the staged file's size and mtime;
	// otherwise (and for moves) hashObservation re-hashes and checks the
	// fingerprint before and after reading so an external in-place edit race
	// can never pair a stale SHA-256 with a newer version.
	var folders []sqlcgen.DriveItem
	if s.noteMetadataEnabled || s.driveTagsEnabled {
		var err error
		folders, err = m.queries.ListRegisteredNoteFolders(ctx, m.workspaceID)
		if err != nil {
			return nil, err
		}
	}
	refreshNotes := false
	for idx := range m.applied {
		op := &m.applied[idx]
		refreshNotes = refreshNotes || op.move != nil
		for i := range op.entries {
			found := &op.entries[i]
			if found.info != nil && !found.info.IsDir() {
				if op.move == nil && NormalizeContentSHA256(found.contentSHA256).Valid {
					found.contentHash = NormalizeContentSHA256(found.contentSHA256).String
					found.contentSHA256 = found.contentHash
				} else {
					found.contentHash, _ = hashObservation(ctx, m.root, *found)
					if sha := NormalizeContentSHA256(found.contentHash); sha.Valid {
						found.contentSHA256 = sha.String
					}
				}
				if op.move == nil {
					s.prepareNoteMetadata(m.root, found, folders)
					s.prepareLocalDriveContentTags(m.root, found, folders)
				}
			}
		}
		if op.move != nil {
			s.prepareLocalMoveDriveContentTags(ctx, m, op, folders)
		}
	}
	var items []Item
	var changes []wsync.Change
	var embeddingsDirty bool
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if m.enforceShareLinkWall {
			if err := s.checkAppliedMutationShareLinkWallTx(ctx, q.DB(), m); err != nil {
				return err
			}
		}
		var err error
		items, changes, embeddingsDirty, err = s.indexMutation(ctx, q, m)
		if err != nil || m.finalize == nil {
			return err
		}
		return m.finalize(ctx, q, items)
	})
	if err == nil {
		s.notifyChanges(changes)
		if embeddingsDirty {
			s.wakeEmbeddingsDirtyWorker(ctx)
		}
		for i, op := range m.applied {
			if op.uploaded {
				s.queueUploadedThumbnail(m.workspaceID, items[i])
			}
		}
		if refreshNotes {
			if m.root != nil {
				if refreshErr := s.refreshLocalNoteMetadata(ctx, m.root, m.workspaceID); refreshErr != nil {
					s.logger.WarnContext(ctx, "could not refresh Notes after Drive move", "error", refreshErr)
				}
			} else if m.s3 != nil && s.noteMetadataEnabled {
				s.queueS3Scan(m.workspaceID)
			}
		}
	}
	return items, err
}

// Recover changed storage before releasing the mutation lock. A successful
// scan leaves the Workspace available. Persistent storage/index errors can
// still be retried by the next reconciliation or restart.
func (s *Service) recoverMutation(ctx context.Context, m *storageMutation) error {
	if m.s3 != nil {
		s.queueS3Scan(m.workspaceID)
		return nil
	}
	s.unavailable.Store(m.workspaceID, struct{}{})
	ctx = context.WithoutCancel(ctx)
	if _, err := s.scan(ctx, m.root, m.workspaceID, false, nil); err != nil {
		s.logger.ErrorContext(ctx, "could not recover Drive index after mutation", "workspace_id", m.workspaceID, scanErrorAttr(err))
		return err
	}
	s.unavailable.Delete(m.workspaceID)
	return nil
}

func (s *Service) openMutation(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (*storageMutation, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	slug, err := q.GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if target, ok := s.resolveS3Target(workspaceID, slug); ok {
		if !s.s3Writable(ctx, target) {
			return nil, ErrReadOnly
		}
		if err := s.RequireIdleS3StorageTx(ctx, q, workspaceID); err != nil {
			return nil, err
		}
		m := s.newS3Mutation(workspaceID, target, q)
		m.attribution = WriteAttributionFromContext(ctx)
		m.enforceShareLinkWall = HasShareLinkWriteWall(ctx)
		return m, nil
	}
	root, err := s.openWorkspace(workspaceID, slug)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	return &storageMutation{
		svc:                  s,
		backend:              newLocalStorageBackend(root, workspaceID, true),
		root:                 root,
		workspaceID:          workspaceID,
		attribution:          WriteAttributionFromContext(ctx),
		enforceShareLinkWall: HasShareLinkWriteWall(ctx),
		driveTagsEnabled:     s.driveTagsEnabled,
		queries:              q,
	}, nil
}

func (s *Service) newS3Mutation(workspaceID string, target s3WorkspaceTarget, q *sqlcgen.Queries) *storageMutation {
	remote := s.newS3WriteBackend(target)
	return &storageMutation{
		svc:              s,
		backend:          remote,
		s3:               remote,
		workspaceID:      workspaceID,
		noteProjections:  s.noteProjectionOptions(),
		driveTagsEnabled: s.driveTagsEnabled,
		queries:          q,
	}
}

func (m *storageMutation) close() {
	if m.backend != nil {
		_ = m.backend.Close()
		return
	}
	if m.root != nil {
		_ = m.root.Close()
	}
}

func (s *Service) checkAppliedMutationShareLinkWallTx(ctx context.Context, dbtx sqlcgen.DBTX, m *storageMutation) error {
	for _, op := range m.applied {
		if op.trashTransition == trashMoving {
			continue
		}
		if op.move != nil {
			if err := s.checkShareLinkWriteWallTx(ctx, dbtx, m.workspaceID, op.move.ID, op.move.RelPath, op.move.Kind == "folder"); err != nil {
				return err
			}
		}
		if len(op.entries) > 0 {
			if err := s.checkShareLinkWriteWallTx(ctx, dbtx, m.workspaceID, "", op.entries[0].relPath, false); err != nil {
				return err
			}
		}
	}
	return nil
}

// rollbackBlockedMutation undoes local moves and newly created single files
// (local or S3) when commitMutation's WriteTx rejects an applied mutation under
// the MCP active Share Link write wall. In-place overwrites (preserveIdentity),
// multi-entry directory copies, and already-completed S3 moves cannot be
// restored without keeping full prior-byte snapshots, so they report
// clean=false and trigger a recovery scan while still returning
// ErrActiveShareLinkBlocked.
func (s *Service) rollbackBlockedMutation(ctx context.Context, m *storageMutation) (bool, error) {
	clean := !m.needsScan
	var rollbackErr error
	for i := len(m.applied) - 1; i >= 0; i-- {
		op := m.applied[i]
		if op.move != nil {
			if m.s3 != nil {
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
			continue
		}
		if len(op.entries) != 1 || op.entries[0].preserveIdentity {
			clean = false
			continue
		}
		entry := op.entries[0]
		if m.s3 != nil {
			if entry.isDir || entry.etag == "" || !s.s3Deletable(ctx, m.s3.target) {
				clean = false
				continue
			}
			if err := m.s3.client.deleteObject(ctx, m.s3.target.objectKey(entry.relPath), entry.etag); err != nil && !errors.Is(err, ErrNotFound) {
				clean = false
				rollbackErr = errors.Join(rollbackErr, err)
			}
			continue
		}
		if entry.info == nil || entry.info.IsDir() {
			clean = false
			continue
		}
		parent, err := m.openFolder(path.Dir(entry.relPath))
		if err != nil {
			clean = false
			rollbackErr = errors.Join(rollbackErr, err)
			continue
		}
		name := path.Base(entry.relPath)
		live, statErr := parent.Lstat(name)
		if statErr != nil || !os.SameFile(entry.info, live) {
			_ = parent.Close()
			clean = false
			rollbackErr = errors.Join(rollbackErr, ErrUnsafePath, statErr)
			continue
		}
		rmErr := errors.Join(parent.Remove(name), syncDirectory(parent))
		_ = parent.Close()
		if rmErr != nil {
			clean = false
			rollbackErr = errors.Join(rollbackErr, rmErr)
		}
	}
	return clean, rollbackErr
}

func (m *storageMutation) commitStagedAt(ctx context.Context, staging *os.Root, stage, sibling, parentPath, name string, options FileCommitOptions) (string, error) {
	if m.enforceShareLinkWall && m.svc != nil {
		checkPath := itemPath(parentPath, name)
		if options.KeepBoth && options.IfMatch == "" {
			checkPath = parentPath
		}
		if err := m.svc.checkShareLinkWriteWallTx(ctx, m.queries.DB(), m.workspaceID, "", checkPath, false); err != nil {
			return "", err
		}
	}
	var projection *noteProjection
	var driveContentTags *[]string
	if m.backend.Kind() == StorageBackendS3 {
		var err error
		projection, driveContentTags, err = m.prepareStagedMarkdownMetadata(ctx, staging, stage, parentPath, name)
		if err != nil {
			return "", err
		}
	}
	res, err := m.backend.WriteStaged(ctx, storageStagedWrite{
		Staging:          staging,
		Stage:            stage,
		Sibling:          sibling,
		ParentPath:       parentPath,
		Name:             name,
		KeepBoth:         options.KeepBoth,
		IfMatch:          options.IfMatch,
		ExactName:        options.exactName,
		PreserveMode:     options.preserveMode,
		ContentSHA256:    options.contentSHA256,
		NoteProjection:   projection,
		DriveContentTags: driveContentTags,
	})
	if res.Partial {
		m.needsScan = true
	}
	if res.WriteETag == "" {
		return "", err
	}
	if options.IfMatch != "" {
		row, rowErr := m.queries.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{
			WorkspaceID: m.workspaceID, RelPath: res.Found.relPath,
		})
		if rowErr != nil && !errors.Is(rowErr, sql.ErrNoRows) {
			m.needsScan = true
			return "", rowErr
		}
		res.Found.preserveIdentity = row.Kind == "file"
	}
	m.applied = append(m.applied, appliedMutation{entries: []foundItem{res.Found}, uploaded: !options.skipThumbnail})
	return res.WriteETag, err
}

func (m *storageMutation) prepareStagedMarkdownMetadata(ctx context.Context, staging *os.Root, stage, parent, name string) (*noteProjection, *[]string, error) {
	if !IsMarkdownName(name) || (!m.noteProjections.metadata && !m.driveTagsEnabled) {
		return nil, nil, nil
	}
	rel := itemPath(parent, name)
	class := s3Class(rel, false)
	if class != visible && class != hidden {
		return nil, nil, nil
	}
	folders, err := m.queries.ListRegisteredNoteFolders(ctx, m.workspaceID)
	if err != nil {
		return nil, nil, err
	}
	if class == visible {
		if _, ok := owningNoteFolder(rel, folders); ok {
			if !m.noteProjections.metadata {
				return nil, nil, nil
			}
			file, err := staging.Open(stage)
			if err != nil {
				return nil, nil, err
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				return nil, nil, err
			}
			parsed, err := readNoteMetadata(io.NewSectionReader(file, 0, info.Size()), info.Size(), m.noteProjections)
			if err != nil {
				return nil, nil, err
			}
			return &parsed, nil, nil
		}
	}
	if !m.driveTagsEnabled || !isStandaloneDriveMarkdown(rel, name, class, folders) {
		return nil, nil, nil
	}
	tags, err := readStagedDriveContentTags(staging, stage)
	if err != nil {
		return nil, nil, err
	}
	return nil, &tags, nil
}

func (m *storageMutation) rollbackCreatedFolder(ctx context.Context) error {
	if len(m.applied) == 0 {
		return nil
	}
	created := m.applied[0].entries[0]
	rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	err := m.backend.DeleteEntry(rollbackCtx, created.relPath, storageDeleteOptions{
		IsDir:         true,
		ExpectedInfo:  created.info,
		MutationToken: m.createdFolderToken,
	})
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	return err
}

func (m *storageMutation) folderPath(ctx context.Context, folderID string) (string, error) {
	if folderID == "" {
		return ".", nil
	}
	parent, err := findVisibleItem(ctx, m.queries, m.workspaceID, folderID)
	if err != nil {
		return "", err
	}
	if parent.Kind != "folder" {
		return "", ErrNotFound
	}
	return parent.RelPath, nil
}

func (m *storageMutation) openFolder(rel string) (*os.Root, error) {
	if m.s3 != nil {
		return nil, ErrReadOnly
	}
	folder, err := openRelativeDirectory(m.root, rel)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNotFound
	}
	return folder, err
}

func (s *Service) indexMutation(ctx context.Context, q *sqlcgen.Queries, m *storageMutation) ([]Item, []wsync.Change, bool, error) {
	if m.attribution.Source != "" {
		ctx = WithWriteAttribution(ctx, m.attribution)
	}
	items := make([]Item, 0, len(m.applied))
	var changes []wsync.Change
	var embeddingsDirty bool
	var tagNowStr string
	getTagNow := func() string {
		if tagNowStr == "" {
			tagNowStr = db.FormatTime(s.clock.Now())
		}
		return tagNowStr
	}
	for _, op := range m.applied {
		var sourceExplicitTags map[string][]string
		if op.move == nil && len(op.entries) > 0 && op.entries[0].sourceRelPath != "" {
			if op.copyExplicitTagsSnapshotted {
				sourceExplicitTags = op.copyExplicitTags
			} else {
				var err error
				sourceExplicitTags, err = s.loadSourceExplicitTagsForCopyTx(ctx, q, m.workspaceID, op.entries[0].sourceRelPath)
				if err != nil {
					return nil, nil, false, err
				}
			}
		}
		target := op.entries[0].relPath
		if !op.entries[0].preserveIdentity && op.trashTransition != trashMoving {
			removed, err := s.removeStaleSubtree(ctx, q, m.workspaceID, target)
			if err != nil {
				return nil, nil, false, err
			}
			changes = append(changes, removed...)
		}
		if op.move != nil {
			row, moved, dirty, err := s.relocateSubtree(ctx, q, m.workspaceID, *op.move, op.entries, op.trashTransition == trashMoving, op.moveContentTags)
			if err != nil {
				return nil, nil, false, err
			}
			if dirty {
				embeddingsDirty = true
			}
			changes = append(changes, moved...)
			if op.trashTransition != "" {
				change, err := s.finishTrashMove(ctx, q, row, op.trashTransition)
				if err != nil {
					return nil, nil, false, err
				}
				changes = append(changes, change)
			}
			item, err := itemWithStar(ctx, q, row)
			if err != nil {
				return nil, nil, false, err
			}
			items = append(items, item)
			continue
		}
		for i, found := range op.entries {
			row, indexed, err := s.indexItemTx(ctx, q, m.workspaceID, 0, found, true)
			if err != nil {
				return nil, nil, false, err
			}
			if srcTags := sourceExplicitTags[norm.NFC.String(found.sourceRelPath)]; len(srcTags) > 0 {
				if _, err := s.replaceDriveItemTagsBySourceTx(ctx, q, m.workspaceID, row.ID, DriveTagSourceExplicit, srcTags, getTagNow()); err != nil {
					return nil, nil, false, err
				}
			}
			if found.driveContentTags != nil {
				if _, err := s.replaceDriveItemTagsBySourceTx(ctx, q, m.workspaceID, row.ID, DriveTagSourceContent, *found.driveContentTags, getTagNow()); err != nil {
					return nil, nil, false, err
				}
			}
			if found.noteMetadata != nil {
				_, dirty, err := s.writeNoteMetadataTx(ctx, q, m.workspaceID, row.ID, noteMetadataContentVersion(found), *found.noteMetadata)
				if err != nil {
					return nil, nil, false, err
				}
				if dirty {
					embeddingsDirty = true
				}
			}
			changes = append(changes, indexed...)
			if i == 0 {
				items = append(items, itemView(row))
			}
		}
	}
	if err := s.attachDriveItemTagsTx(ctx, q, m.workspaceID, items); err != nil {
		return nil, nil, false, err
	}
	return items, changes, embeddingsDirty, nil
}

func driveSubtree(ctx context.Context, q *sqlcgen.Queries, workspaceID, rel string) ([]sqlcgen.DriveItem, error) {
	return q.ListDriveSubtree(ctx, sqlcgen.ListDriveSubtreeParams{
		Workspace: workspaceID, RootPath: rel, ChildStart: rel + "/", ChildEnd: rel + "0",
	})
}

// A successful exclusive filesystem commit proved the destination was vacant.
// Old rows at that path must not donate their identities to the new contents.
func (s *Service) removeStaleSubtree(ctx context.Context, q *sqlcgen.Queries, workspaceID, rel string) ([]wsync.Change, error) {
	rows, err := q.ListDriveVacantSubtree(ctx, sqlcgen.ListDriveVacantSubtreeParams{
		Workspace: workspaceID, RootPath: rel, ChildStart: rel + "/", ChildEnd: rel + "0",
	})
	if err != nil {
		return nil, err
	}
	var changes []wsync.Change
	for i := len(rows) - 1; i >= 0; i-- {
		row := rows[i]
		deleted, err := s.expireDriveItem(ctx, q, row)
		if err != nil {
			return nil, err
		}
		changes = append(changes, deleted...)
	}
	return changes, nil
}

func (s *Service) relocateSubtree(ctx context.Context, q *sqlcgen.Queries, workspaceID string, old sqlcgen.DriveItem, entries []foundItem, toTrash bool, moveContentTags map[string][]string) (sqlcgen.DriveItem, []wsync.Change, bool, error) {
	target := entries[0]
	rows, err := driveSubtree(ctx, q, workspaceID, old.RelPath)
	if err != nil {
		return old, nil, false, err
	}
	if len(rows) == 0 || rows[0].ID != old.ID {
		return old, nil, false, sql.ErrNoRows
	}
	var parentID string
	if !toTrash {
		parentID, err = parentItemID(ctx, q, workspaceID, target.relPath)
		if err != nil {
			return old, nil, false, err
		}
	}
	classes := make(map[string]string, len(rows))
	var changes []wsync.Change
	var remote map[string]foundItem
	if target.info == nil {
		remote = make(map[string]foundItem, len(entries))
		for _, found := range entries {
			remote[found.relPath] = found
		}
		for i := len(rows) - 1; i > 0; i-- {
			row := rows[i]
			rel := target.relPath + strings.TrimPrefix(row.RelPath, old.RelPath)
			found, exists := remote[rel]
			if !exists || row.Kind != found.kind() {
				extra, err := s.expireDriveItem(ctx, q, row)
				if err != nil {
					return old, nil, false, err
				}
				changes = append(changes, extra...)
				rows[i].ID = ""
			}
		}
	}
	var driveEmbeddingsDirty bool
	for i, row := range rows {
		if row.ID == "" {
			continue
		}
		previousParent := row.ParentID
		originalName, originalPath, originalClass := row.Name, row.RelPath, row.Classification
		preserveBody := true
		row.RelPath = target.relPath + strings.TrimPrefix(row.RelPath, old.RelPath)
		row.Name = path.Base(row.RelPath)
		if i == 0 {
			row.ParentID, row.Classification = parentID, target.class
			if row.Kind == "file" {
				size, modified := target.size(), target.modified()
				preserveBody = row.SizeBytes == size && row.ModifiedNs == modified
				if row.ContentHash != "" && target.contentHash != "" {
					preserveBody = row.ContentHash == target.contentHash
				}
				row.SizeBytes, row.ModifiedNs = size, modified
			}
			row.SelfWrite = selfWriteFingerprint(target.info)
		} else {
			row.Classification = classify(row.Name, row.Kind == "folder", classes[row.ParentID])
		}
		found, remoteEntry := remote[row.RelPath]
		if remoteEntry {
			delete(remote, row.RelPath)
			preserveBody = row.ContentHash == found.contentHash
			row.SizeBytes, row.ModifiedNs = found.size(), found.modified()
			row.SelfWrite = ""
		}
		classes[row.ID] = row.Classification
		updated, err := q.RelocateDriveItem(ctx, sqlcgen.RelocateDriveItemParams{
			RelPath: row.RelPath, ParentID: row.ParentID, Name: row.Name, SizeBytes: row.SizeBytes,
			ModifiedNs: row.ModifiedNs, Classification: row.Classification, SelfWrite: row.SelfWrite,
			WorkspaceID: workspaceID, ID: row.ID,
		})
		if err != nil {
			return old, nil, false, err
		}
		if updated != 1 {
			return old, nil, false, sql.ErrNoRows
		}
		if remoteEntry || i == 0 {
			if !remoteEntry {
				found = target
			}
			existingRow := row
			obs, err := applyDriveObservation(ctx, q, workspaceID, row.ID, found, &existingRow, WriteAttributionFromContext(ctx), i > 0)
			if err != nil {
				return old, nil, false, err
			}
			row.LocalIdentity = found.localID
			row.LocalVersion = found.version()
			row.ContentHash = found.contentHash
			row.ContentSha256 = obs.contentSHA256
			row.LastModifiedDeviceName = obs.lastModifiedDeviceName
			row.LastModifiedSource = obs.lastModifiedSource
		}
		if toTrash {
			if i == 0 {
				if err := s.syncDriveFTSTx(ctx, q, workspaceID, row.ID, originalName, originalPath, row.Kind, originalClass, false, preserveBody); err != nil {
					return old, nil, false, err
				}
			} else {
				if err := s.deleteDriveFTSTx(ctx, q, workspaceID, row.ID); err != nil {
					return old, nil, false, err
				}
			}
		} else {
			dirty, err := s.syncDriveFTSWithDirtyTx(ctx, q, workspaceID, row.ID, row.Name, row.RelPath, row.Kind, row.Classification, false, preserveBody)
			if err != nil {
				return old, nil, false, err
			}
			driveEmbeddingsDirty = driveEmbeddingsDirty || dirty
			if s.driveTagsEnabled && row.Kind == "file" {
				if tags, ok := moveContentTags[row.ID]; ok {
					if _, err := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, row.ID, DriveTagSourceContent, tags, db.FormatTime(s.clock.Now())); err != nil {
						return old, nil, false, err
					}
				} else if (IsMarkdownName(originalName) && !IsMarkdownName(row.Name)) || (originalClass != externalTool && row.Classification == externalTool) {
					if _, err := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, row.ID, DriveTagSourceContent, nil, db.FormatTime(s.clock.Now())); err != nil {
						return old, nil, false, err
					}
				} else if IsMarkdownName(row.Name) && (row.SizeBytes == 0 || row.SizeBytes > maxIndexedNoteBytes) {
					standalone, err := isStandaloneDriveMarkdownRowTx(ctx, q, row)
					if err != nil {
						return old, nil, false, err
					}
					if standalone {
						if _, err := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, row.ID, DriveTagSourceContent, nil, db.FormatTime(s.clock.Now())); err != nil {
							return old, nil, false, err
						}
					}
				}
			}
		}
		rows[i] = row
		op, eventParent := wsync.OpUpsert, row.ParentID
		if toTrash {
			op, eventParent = wsync.OpDelete, previousParent
		}
		change, err := s.appendChange(ctx, q, workspaceID, row.ID, eventParent, op)
		if err != nil {
			return old, nil, false, err
		}
		changes = append(changes, change)
	}
	if !toTrash {
		for _, found := range entries[1:] {
			if _, needsIndex := remote[found.relPath]; needsIndex {
				_, extra, err := s.indexItemTx(ctx, q, workspaceID, 0, found, true)
				if err != nil {
					return old, nil, false, err
				}
				changes = append(changes, extra...)
			}
		}
	}
	var embeddingsDirty bool
	if toTrash {
		itemIDs := make([]string, 0, len(rows))
		for _, row := range rows {
			if row.ID != "" {
				itemIDs = append(itemIDs, row.ID)
			}
		}
		if err := s.purgeNoteEmbeddingsTx(ctx, q.DB(), workspaceID, itemIDs); err != nil {
			return old, nil, false, err
		}
		if s.onItemsInvalidated != nil {
			extra, err := s.onItemsInvalidated(ctx, q, workspaceID, itemIDs, "trashed")
			if err != nil {
				return old, nil, false, err
			}
			changes = append(changes, extra...)
		}
	} else {
		fileIDs := make([]string, 0, len(rows))
		for _, row := range rows {
			if row.ID != "" && row.Kind == "file" {
				fileIDs = append(fileIDs, row.ID)
			}
		}
		dirty, err := s.syncRelocatedNoteEmbeddingsTx(ctx, q.DB(), workspaceID, fileIDs)
		if err != nil {
			return old, nil, false, err
		}
		embeddingsDirty = dirty || driveEmbeddingsDirty
	}
	return rows[0], changes, embeddingsDirty, nil
}

func (s *Service) notifyChanges(changes []wsync.Change) {
	for _, change := range changes {
		s.sync.NotifyChange(change)
	}
}

func firstItem(items []Item) Item {
	if len(items) == 0 {
		return Item{}
	}
	return items[0]
}
