package drive

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// LocalMissingGrace is how long a local Drive item may stay missing before
	// a scan deletes it, so an external move keeps the item's identity.
	LocalMissingGrace = 3 * time.Second
	missingRetry      = time.Second
)

// SetLocalMissingGrace replaces LocalMissingGrace for later local scans; a
// scan already running may use either value. Tests use it to hold an item
// missing for as long as a step needs, where the real window would race the
// clock. Zero or less restores LocalMissingGrace.
func (s *Service) SetLocalMissingGrace(grace time.Duration) {
	s.localMissingGrace.Store(int64(max(grace, 0)))
}

func (s *Service) missingGrace() time.Duration {
	if grace := time.Duration(s.localMissingGrace.Load()); grace > 0 {
		return grace
	}
	return LocalMissingGrace
}

type scanOutcome struct {
	retryAt      time.Time
	partial      bool
	unstable     bool
	deferred     bool
	s3NoteTarget *s3WorkspaceTarget
}

func (o *scanOutcome) retry(at time.Time) {
	if o.retryAt.IsZero() || at.Before(o.retryAt) {
		o.retryAt = at
	}
}

func (s *Service) scan(ctx context.Context, root *os.Root, workspaceID string, startup bool, observeDir func(*os.Root, string)) (scanOutcome, error) {
	_, _, notesErr := ensureLocalNotes(root)
	s.recordNotesAvailability(workspaceID, notesRoot+"/", notesErr)
	skipped, err := s.maintainTrash(ctx, root, workspaceID)
	if err != nil {
		return scanOutcome{}, fmt.Errorf("reconcile Drive Trash: %w", err)
	}
	outcome := scanOutcome{partial: len(skipped) > 0}
	started := time.Now()
	rows, err := s.store.Queries().ListDriveIndex(ctx, workspaceID)
	if err != nil {
		return outcome, err
	}
	var noteFolders []sqlcgen.DriveItem
	if s.driveTagsEnabled {
		noteFolders, err = s.store.Queries().ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return outcome, err
		}
	}
	prior := make(map[string]sqlcgen.DriveItem, len(rows))
	for _, row := range rows {
		prior[row.RelPath] = row
	}
	var seen []foundItem
	seenPaths := make(map[string]struct{}, len(rows))
	hashFn := s.hashFile
	if hashFn == nil {
		hashFn = hashObservation
	}
	walk := discovery{
		directory: observeDir,
		exclude:   skipped,
		visit: func(found foundItem) error {
			if !found.info.IsDir() {
				old := prior[found.relPath]
				if found.version() == old.LocalVersion && old.ContentHash != "" && !reusedLocalInode(old.LocalIdentity, found.localID) {
					found.contentHash = old.ContentHash
				} else {
					hash, err := hashFn(ctx, root, found)
					switch {
					case err == nil:
						found.contentHash = hash
						if s.driveTagsEnabled && isStandaloneDriveMarkdown(found.relPath, path.Base(found.relPath), found.class, noteFolders) {
							tags, tagErr := readLocalDriveContentTags(root, found.relPath, found.version())
							switch {
							case tagErr == nil:
								found.driveContentTags = &tags
							case errors.Is(tagErr, fs.ErrNotExist), errors.Is(tagErr, ErrNotFound), errors.Is(tagErr, ErrSourceChanged), errors.Is(tagErr, ErrContentChanged), errors.Is(tagErr, ErrUnsafePath):
								skipped[found.relPath] = struct{}{}
								outcome.unstable = true
								return nil
							case ctx.Err() != nil:
								return ctx.Err()
							default:
								skipped[found.relPath] = struct{}{}
								outcome.partial = true
								s.logger.WarnContext(ctx, "Drive scan could not read Markdown content tags", "workspace_id", workspaceID, scanErrorAttr(tagErr))
								return nil
							}
						}
					case errors.Is(err, fs.ErrNotExist), errors.Is(err, ErrSourceChanged), errors.Is(err, ErrUnsafePath):
						// Wait for stable bytes before publishing an observation.
						skipped[found.relPath] = struct{}{}
						outcome.unstable = true
						return nil
					case ctx.Err() != nil:
						return ctx.Err()
					default:
						outcome.partial = true
						s.logger.WarnContext(ctx, "Drive scan could not hash file", "workspace_id", workspaceID, scanErrorAttr(err))
					}
				}
			}
			seenPaths[found.relPath] = struct{}{}
			seen = append(seen, found)
			return nil
		},
		skip: func(rel string, cause error) error {
			if rel == "." {
				return cause
			}
			skipped[rel] = struct{}{}
			outcome.partial = true
			s.logger.WarnContext(ctx, "Drive scan could not inspect path", "workspace_id", workspaceID, scanErrorAttr(cause))
			return nil
		},
	}
	if startup {
		walk.reapTransient = s.reapLocalStage
	}
	if err := walk.discover(ctx, root, ".", visible); err != nil {
		return outcome, err
	}

	now := time.Now()
	reconciled, err := s.reconcileItems(ctx, workspaceID, rows, seen, skipped, started, now, s.missingGrace())
	if !reconciled.retryAt.IsZero() {
		outcome.retry(reconciled.retryAt)
	}
	if err != nil {
		return outcome, err
	}
	return outcome, s.refreshLocalNoteMetadata(ctx, root, workspaceID)
}

func (s *Service) reconcileItems(
	ctx context.Context,
	workspaceID string,
	rows []sqlcgen.DriveItem,
	seen []foundItem,
	skipped map[string]struct{},
	started, now time.Time,
	grace time.Duration,
) (scanOutcome, error) {
	var outcome scanOutcome
	prior := make(map[string]sqlcgen.DriveItem, len(rows))
	seenPaths := make(map[string]struct{}, len(seen))
	for _, row := range rows {
		prior[row.RelPath] = row
	}
	for _, found := range seen {
		seenPaths[found.relPath] = struct{}{}
	}

	missing := make(map[string]sqlcgen.DriveItem)
	for _, row := range rows {
		if underSkippedPath(row.RelPath, skipped) {
			continue
		}
		_, found := seenPaths[row.RelPath]
		if row.MissingSince == 0 && !found || row.MissingSince != 0 && started.Before(missingExpiresWith(row, grace)) {
			missing[row.RelPath] = row
		}
	}
	matches := matchDriveItems(seen, prior, missing, started, grace)
	used := make(map[string]struct{}, len(matches))
	for _, row := range matches {
		used[row.ID] = struct{}{}
	}

	// Folders precede their children in discovery order. Plan all identities
	// before opening the writer, and write only rows that actually changed.
	parents := make(map[string]string)
	var occupied []string
	var updates []reconciledItem
	for _, found := range seen {
		old := matches[found.relPath]
		atPath := prior[found.relPath]
		if _, relocating := used[atPath.ID]; relocating && atPath.ID != old.ID {
			occupied = append(occupied, atPath.ID)
			atPath = sqlcgen.DriveItem{}
		}
		update, err := planReconciledItem(found, old, atPath, parents[path.Dir(found.relPath)])
		if err != nil {
			return outcome, err
		}
		if update.kind == "folder" {
			parents[found.relPath] = update.id
		}
		if update.changed || update.observationChanged || update.clearContentTags {
			updates = append(updates, update)
		}
	}
	// A new item can reuse the source path of a matched move, including a
	// swap. Free those paths first. The rows are already hidden as missing;
	// if interrupted, their identities and grace deadlines remain durable.
	for batch := range slices.Chunk(occupied, indexBatchSize) {
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for _, itemID := range batch {
				n, err := q.FreeMissingDriveItemPath(ctx, sqlcgen.FreeMissingDriveItemPathParams{
					WorkspaceID: workspaceID, ID: itemID, RelPath: ".outpost/reconcile/" + itemID,
				})
				if err != nil {
					return err
				}
				if n != 1 {
					return sql.ErrNoRows
				}
			}
			return nil
		}); err != nil {
			return outcome, err
		}
	}
	for batch := range slices.Chunk(updates, indexBatchSize) {
		var changes []wsync.Change
		var embeddingsDirty bool
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var tagNowStr string
			getTagNow := func() string {
				if tagNowStr == "" {
					tagNowStr = db.FormatTime(s.clock.Now())
				}
				return tagNowStr
			}
			for _, update := range batch {
				if update.displaced.ID != "" {
					deleted, err := s.expireDriveItem(ctx, q, update.displaced)
					if err != nil {
						return err
					}
					changes = append(changes, deleted...)
				}
				change, err := s.reconcileItem(ctx, q, workspaceID, update)
				if err != nil {
					return err
				}
				var tagsChanged bool
				if s.driveTagsEnabled {
					if update.found.driveContentTags != nil {
						tagsChanged, err = s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, update.id, DriveTagSourceContent, *update.found.driveContentTags, getTagNow())
						if err != nil {
							return err
						}
					} else if update.clearContentTags {
						shouldClear := true
						name := path.Base(update.found.relPath)
						if update.kind == "file" && IsMarkdownName(name) && update.found.class == visible {
							inNoteFolder, nfErr := isNoteFolderMarkdownTx(ctx, q, sqlcgen.DriveItem{
								WorkspaceID: workspaceID, RelPath: update.found.relPath, Name: name, Kind: "file", Classification: visible,
							})
							if nfErr != nil {
								return nfErr
							}
							shouldClear = !inNoteFolder
						}
						if shouldClear {
							tagsChanged, err = s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, update.id, DriveTagSourceContent, nil, getTagNow())
							if err != nil {
								return err
							}
						}
					}
				}
				if update.changed {
					changes = append(changes, change)
				} else if tagsChanged {
					tagChange, err := s.appendChange(ctx, q, workspaceID, update.id, update.parentID, wsync.OpUpsert)
					if err != nil {
						return err
					}
					changes = append(changes, tagChange)
				}
			}
			driveDirty, err := s.syncDriveFTSBatchTx(ctx, q, workspaceID, batch)
			if err != nil {
				return err
			}
			dirty, err := s.syncReconciledNoteEmbeddingsTx(ctx, q.DB(), workspaceID, batch)
			if err != nil {
				return err
			}
			embeddingsDirty = dirty || driveDirty
			return nil
		})
		if err != nil {
			return outcome, err
		}
		s.notifyChanges(changes)
		if embeddingsDirty {
			s.wakeEmbeddingsDirtyWorker(ctx)
		}
	}
	var absent []sqlcgen.DriveItem
	for _, row := range rows {
		if _, found := seenPaths[row.RelPath]; found || underSkippedPath(row.RelPath, skipped) {
			continue
		}
		if _, matched := used[row.ID]; !matched {
			absent = append(absent, row)
		}
	}
	retryStep := missingRetry
	if grace > LocalMissingGrace || (grace > 0 && grace < retryStep) {
		retryStep = grace
	}
	for batch := range slices.Chunk(absent, indexBatchSize) {
		var changes []wsync.Change
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for _, row := range batch {
				if row.MissingSince != 0 {
					expires := missingExpiresWith(row, grace)
					if now.Before(expires) {
						outcome.retry(now.Add(min(retryStep, expires.Sub(now))))
						continue
					}
					deleted, err := s.expireDriveItem(ctx, q, row)
					if err != nil {
						return err
					}
					changes = append(changes, deleted...)
					continue
				}
				if err := q.MarkDriveItemMissing(ctx, sqlcgen.MarkDriveItemMissingParams{
					WorkspaceID: workspaceID, ID: row.ID, MissingSince: now.UnixNano(),
				}); err != nil {
					return err
				}
				change, err := s.appendChange(ctx, q, workspaceID, row.ID, row.ParentID, wsync.OpDelete)
				if err != nil {
					return err
				}
				changes = append(changes, change)
				outcome.retry(now.Add(retryStep))
			}
			return nil
		})
		if err != nil {
			return outcome, err
		}
		s.notifyChanges(changes)
	}
	return outcome, nil
}

func missingExpiresWith(row sqlcgen.DriveItem, grace time.Duration) time.Time {
	return time.Unix(0, row.MissingSince).Add(grace)
}

func underSkippedPath(rel string, skipped map[string]struct{}) bool {
	for rel != "." {
		if _, ok := skipped[rel]; ok {
			return true
		}
		rel = path.Dir(rel)
	}
	return false
}

func matchDriveItems(seen []foundItem, prior, missing map[string]sqlcgen.DriveItem, now time.Time, grace time.Duration) map[string]sqlcgen.DriveItem {
	matches := make(map[string]sqlcgen.DriveItem)
	used := make(map[string]bool)
	for _, found := range seen {
		old := prior[found.relPath]
		if old.ID == "" || old.Kind != found.kind() {
			continue
		}
		sameIdentity := strings.Contains(old.LocalIdentity, "@") && found.localID == old.LocalIdentity
		sameETag := s3RowETag(old) != "" && found.etag != "" && found.etag == s3RowETag(old) && old.SizeBytes == found.size()
		// An active path retains its identity through external saves, including
		// atomic replacements. A missing path requires evidence of a return.
		if old.MissingSince == 0 || (sameIdentity || sameETag) && now.Before(missingExpiresWith(old, grace)) {
			matches[found.relPath] = old
			used[old.ID] = true
		}
	}

	// Matching is one-to-one. Shared inodes (hard links) or duplicate bytes/ETags
	// among candidates are ambiguous and cannot safely transfer an identity.
	for _, key := range []struct {
		old func(sqlcgen.DriveItem) string
		new func(foundItem) string
	}{
		{func(row sqlcgen.DriveItem) string { return identityKey(row.Kind, row.LocalIdentity) },
			func(found foundItem) string { return identityKey(found.kind(), found.localID) }},
		{func(row sqlcgen.DriveItem) string { return contentKey(row.SizeBytes, row.ContentHash) },
			func(found foundItem) string { return contentKey(found.size(), found.contentHash) }},
	} {
		candidates := make(map[string]sqlcgen.DriveItem)
		for _, old := range missing {
			if k := key.old(old); k != "" && !used[old.ID] {
				if _, duplicate := candidates[k]; duplicate {
					candidates[k] = sqlcgen.DriveItem{}
				} else {
					candidates[k] = old
				}
			}
		}
		incoming := make(map[string]*foundItem)
		for i := range seen {
			found := &seen[i]
			if k := key.new(*found); k != "" && matches[found.relPath].ID == "" {
				if _, duplicate := incoming[k]; duplicate {
					incoming[k] = nil
				} else {
					incoming[k] = found
				}
			}
		}
		for k, found := range incoming {
			if old := candidates[k]; found != nil && old.ID != "" && !reusedLocalInode(old.LocalIdentity, found.localID) {
				matches[found.relPath] = old
				used[old.ID] = true
			}
		}
	}

	// Match folders moved without a usable directory incarnation (such as S3)
	// when matched direct child files map unambiguously 1:1 from one missing
	// folder to one newly appeared folder.
	missingFolders := make(map[string]sqlcgen.DriveItem)
	for _, old := range missing {
		if old.Kind == "folder" && !used[old.ID] {
			missingFolders[old.RelPath] = old
		}
	}
	if len(missingFolders) > 0 {
		newFolders := make(map[string]string)
		for _, found := range seen {
			if found.kind() == "folder" && matches[found.relPath].ID == "" {
				newFolders[found.relPath] = found.localID
			}
		}
		oldToNew := make(map[string]string)
		newToOld := make(map[string]string)
		for newRel, old := range matches {
			if old.Kind != "file" || old.RelPath == newRel {
				continue
			}
			oldParent, newParent := path.Dir(old.RelPath), path.Dir(newRel)
			if oldParent == "." || newParent == "." {
				continue
			}
			if _, ok := missingFolders[oldParent]; !ok {
				continue
			}
			if _, ok := newFolders[newParent]; !ok {
				continue
			}
			if prev, exists := oldToNew[oldParent]; !exists {
				oldToNew[oldParent] = newParent
			} else if prev != newParent {
				oldToNew[oldParent] = ""
			}
			if prev, exists := newToOld[newParent]; !exists {
				newToOld[newParent] = oldParent
			} else if prev != oldParent {
				newToOld[newParent] = ""
			}
		}
		for oldParent, newParent := range oldToNew {
			old := missingFolders[oldParent]
			if newParent != "" && newToOld[newParent] == oldParent && !reusedLocalInode(old.LocalIdentity, newFolders[newParent]) {
				matches[newParent] = old
				used[old.ID] = true
			}
		}
	}
	return matches
}

func identityKey(kind, identity string) string {
	if !strings.Contains(identity, "@") {
		return ""
	}
	return kind + ":" + identity
}

func contentKey(size int64, hash string) string {
	if hash == "" {
		return ""
	}
	return strconv.FormatInt(size, 10) + ":" + hash
}

type reconciledItem struct {
	found              foundItem
	old                sqlcgen.DriveItem
	displaced          sqlcgen.DriveItem
	id, parentID, kind string
	size, modified     int64
	created, changed   bool
	contentChanged     bool
	observationChanged bool
	clearContentTags   bool
}

func planReconciledItem(found foundItem, old, atPath sqlcgen.DriveItem, parentID string) (reconciledItem, error) {
	item := reconciledItem{
		found: found, old: old, id: old.ID, parentID: parentID, kind: found.kind(),
		size: found.size(), modified: found.modified(), created: old.ID == "",
	}
	if item.kind == "folder" {
		item.size, item.modified = 0, 0 // Child changes already have their own records.
	}
	if atPath.ID != old.ID {
		item.displaced = atPath
	}
	version := found.version()
	previousVersion := old.LocalVersion
	if old.SelfWrite != "" && old.LocalVersion == "" {
		previousVersion = old.SelfWrite
	}
	// A matching post-commit fingerprint is a watcher echo. A ctime-only
	// change (such as unlinking a staging hard link) can also leave the
	// committed bytes and visible metadata unchanged.
	contentChanged := item.kind == "file" && (s3RowETag(old) != found.etag || (previousVersion != "" && previousVersion != version &&
		(old.LocalVersion != previousVersion || old.ContentHash == "" || found.contentHash == "" || old.ContentHash != found.contentHash)))
	item.contentChanged = contentChanged
	if !item.created && item.kind == "file" {
		newName := path.Base(found.relPath)
		if IsMarkdownName(old.Name) && (!IsMarkdownName(newName) || (old.Classification != externalTool && found.class == externalTool)) {
			item.clearContentTags = true
		} else if IsMarkdownName(newName) && found.driveContentTags == nil && contentChanged && (item.size == 0 || item.size > maxIndexedNoteBytes) {
			item.clearContentTags = true
		}
	}
	item.changed = item.created || old.MissingSince != 0 || old.RelPath != found.relPath || old.ParentID != parentID ||
		old.SizeBytes != item.size || old.ModifiedNs != item.modified || old.Classification != found.class || contentChanged
	item.observationChanged = old.LocalIdentity != found.localID || old.LocalVersion != version || old.ContentHash != found.contentHash
	var err error
	if item.created {
		item.id, err = id.New(id.PrefixItem)
	}
	return item, err
}

func (s *Service) reconcileItem(ctx context.Context, q *sqlcgen.Queries, workspaceID string, item reconciledItem) (wsync.Change, error) {
	found := item.found
	var err error
	switch {
	case item.created:
		// Insert the observation with the new row to avoid preparing triggers
		// for an update of missing_since on an item that started active.
		obs := resolveDriveObservation(found, nil, ExternalWriteAttribution(), false)
		err = q.InsertDiscoveredDriveItem(ctx, sqlcgen.InsertDiscoveredDriveItemParams{
			ID: item.id, WorkspaceID: workspaceID, RelPath: found.relPath, ParentID: item.parentID,
			Name: path.Base(found.relPath), Kind: item.kind, SizeBytes: item.size, ModifiedNs: item.modified, Classification: found.class,
			LocalIdentity: found.localID, LocalVersion: found.version(), ContentHash: found.contentHash,
			ContentSha256: obs.contentSHA256, LastModifiedDeviceName: obs.lastModifiedDeviceName, LastModifiedSource: obs.lastModifiedSource,
		})
	case item.changed:
		var updated int64
		updated, err = q.RelocateDriveItem(ctx, sqlcgen.RelocateDriveItemParams{
			WorkspaceID: workspaceID, ID: item.id, RelPath: found.relPath, ParentID: item.parentID,
			Name: path.Base(found.relPath), SizeBytes: item.size, ModifiedNs: item.modified, Classification: found.class,
		})
		if err == nil && updated != 1 {
			err = sql.ErrNoRows
		}
	}
	if err != nil {
		return wsync.Change{}, err
	}
	if !item.created {
		existing := item.old
		externalEdit := item.contentChanged ||
			existing.RelPath != found.relPath ||
			existing.SizeBytes != item.size ||
			existing.ModifiedNs != item.modified
		if _, err := applyDriveObservation(ctx, q, workspaceID, item.id, found, &existing, ExternalWriteAttribution(), !externalEdit); err != nil {
			return wsync.Change{}, err
		}
	}
	if !item.changed {
		return wsync.Change{}, nil
	}
	return s.appendChange(ctx, q, workspaceID, item.id, item.parentID, wsync.OpUpsert)
}

func (s *Service) expireDriveItem(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveItem) ([]wsync.Change, error) {
	var changes []wsync.Change
	if s.onItemsInvalidated != nil {
		extra, err := s.onItemsInvalidated(ctx, q, row.WorkspaceID, []string{row.ID}, "target_deleted")
		if err != nil {
			return nil, err
		}
		changes = append(changes, extra...)
	}
	if row.Kind == "file" {
		if err := s.purgeNoteEmbeddingsTx(ctx, q.DB(), row.WorkspaceID, []string{row.ID}); err != nil {
			return nil, err
		}
	}
	if err := s.deleteDriveFTSTx(ctx, q, row.WorkspaceID, row.ID); err != nil {
		return nil, err
	}
	if err := q.DeleteDriveItem(ctx, sqlcgen.DeleteDriveItemParams{WorkspaceID: row.WorkspaceID, ID: row.ID}); err != nil {
		return nil, err
	}
	if row.Kind == "folder" && row.RelPath == notesRoot {
		if err := s.purgeIneligibleNoteEmbeddingsTx(ctx, q.DB(), row.WorkspaceID); err != nil {
			return nil, err
		}
	}
	if row.MissingSince != 0 {
		return changes, nil // Clients already saw the disappearance.
	}
	change, err := s.appendChange(ctx, q, row.WorkspaceID, row.ID, row.ParentID, wsync.OpDelete)
	if err != nil {
		return nil, err
	}
	return append(changes, change), nil
}

func (found foundItem) kind() string {
	if found.info != nil {
		if found.info.IsDir() {
			return "folder"
		}
		return "file"
	}
	if found.isDir {
		return "folder"
	}
	return "file"
}

func (found foundItem) size() int64 {
	if found.info != nil {
		return found.info.Size()
	}
	return found.sizeBytes
}

func (found foundItem) modified() int64 {
	if found.info != nil {
		return found.info.ModTime().UnixNano()
	}
	return found.modifiedNs
}

func (found foundItem) version() string {
	if found.info != nil {
		if found.info.IsDir() {
			return ""
		}
		return selfWriteFingerprint(found.info)
	}
	if found.isDir {
		return ""
	}
	return found.remoteVersion
}

func hashObservation(ctx context.Context, root *os.Root, found foundItem) (string, error) {
	parent, err := openRelativeDirectory(root, path.Dir(found.relPath))
	if err != nil {
		return "", err
	}
	defer parent.Close()
	name := path.Base(found.relPath)
	file, err := parent.OpenFile(name, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if errors.Is(err, unix.ELOOP) {
		return "", ErrSourceChanged
	}
	if err != nil {
		return "", err
	}
	defer file.Close()
	before, err := file.Stat()
	if err != nil {
		return "", err
	}
	want := found.version()
	if !before.Mode().IsRegular() || want != selfWriteFingerprint(before) {
		return "", ErrSourceChanged
	}
	digest := sha256.New()
	if _, err := io.CopyN(digest, cancelableCopy{ctx: ctx, input: file}, before.Size()); err != nil {
		if errors.Is(err, io.EOF) {
			return "", ErrSourceChanged
		}
		return "", err
	}
	after, err := parent.Lstat(name)
	if err != nil {
		return "", err
	}
	if want != selfWriteFingerprint(after) {
		return "", ErrSourceChanged
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}
