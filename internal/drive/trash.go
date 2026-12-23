package drive

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	trashDirectory = ".trash"
	trashMoving    = "moving"
	trashReady     = "ready"
	trashRestoring = "restoring"
	trashPurging   = "purging"
)

var (
	ErrTrashItemMissing   = errors.New("drive: trashed item is missing from storage")
	ErrInvalidTrashFolder = errors.New("drive: invalid Trash folder filter")
)

type TrashItem struct {
	ID           string    `json:"id"`
	OriginalPath string    `json:"original_path" doc:"Workspace-relative path before the item was trashed."`
	Kind         string    `json:"kind" enum:"folder,file"`
	SizeBytes    int64     `json:"size_bytes" doc:"Total regular file bytes, including descendants for a folder."`
	ExpiresAt    time.Time `json:"expires_at" doc:"Time when the item stops being recoverable."`
}

type TrashListing struct {
	pagination.Page[TrashItem]
	RetentionDays int   `json:"retention_days" doc:"Retention applied to newly trashed items."`
	LatestSeq     int64 `json:"-"`
}

type RestoreResult struct {
	Item Item   `json:"item"`
	Path string `json:"path" doc:"Actual Workspace-relative path, including any collision suffix."`
}

// ListTrash lists recoverable items, soonest to expire first. A non-empty
// under keeps only items that were inside that folder, such as "Notes".
func (s *Service) ListTrash(ctx context.Context, workspaceID, under, rawCursor string, limit int) (TrashListing, error) {
	var listing TrashListing
	if err := s.workspaceStatus(workspaceID); err != nil {
		return listing, err
	}
	size, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return listing, err
	}
	now := s.clock.Now().Unix()
	params := sqlcgen.ListDriveTrashParams{Workspace: workspaceID, Now: now, AfterExpiry: now, PageSize: int64(size + 1)}
	if under != "" {
		if under != path.Clean(under) || path.IsAbs(under) || under == "." || under == ".." || strings.HasPrefix(under, "../") {
			return listing, ErrInvalidTrashFolder
		}
		params.UnderStart, params.UnderEnd = under+"/", under+"0"
	}
	// A filtered cursor is bound to its folder by a fixed-length digest; the
	// unfiltered format is unchanged, so cursors already handed out still work.
	scope := workspaceID + ":trash:"
	if under != "" {
		digest := sha256.Sum256([]byte(under))
		scope += "under:" + hex.EncodeToString(digest[:8]) + ":"
	}
	if rawCursor != "" {
		cursor, err := pagination.DecodeCursor(rawCursor)
		if err != nil {
			return listing, err
		}
		expiry, ok := strings.CutPrefix(cursor.Timestamp, scope)
		at, parseErr := strconv.ParseInt(expiry, 10, 64)
		if _, err := id.Parse(id.PrefixItem, cursor.ID); !ok || parseErr != nil || err != nil {
			return listing, pagination.ErrInvalidCursor
		}
		params.AfterExpiry, params.AfterID = at, cursor.ID
	}
	var rows []sqlcgen.ListDriveTrashRow
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var rerr error
		rows, rerr = q.ListDriveTrash(ctx, params)
		if rerr != nil {
			return rerr
		}
		listing.LatestSeq, rerr = wsync.LatestSeqTx(ctx, q, workspaceID)
		return rerr
	})
	if err != nil {
		return listing, err
	}
	items := make([]TrashItem, 0, len(rows))
	for _, row := range rows {
		items = append(items, TrashItem{
			ID: row.ItemID, OriginalPath: row.OriginalPath, Kind: row.Kind, SizeBytes: row.SizeBytes,
			ExpiresAt: time.Unix(row.ExpiresAt, 0).UTC(),
		})
	}
	listing.RetentionDays = int(s.trashRetention / (24 * time.Hour))
	listing.Page, err = pagination.BuildPage(items, size, func(item TrashItem) pagination.Cursor {
		return pagination.Cursor{Timestamp: scope + strconv.FormatInt(item.ExpiresAt.Unix(), 10), ID: item.ID}
	})
	return listing, err
}

// Trash moves a selection to Workspace Trash. Local Workspaces complete
// immediately; S3 Workspaces queue a durable background storage job.
func (s *Service) Trash(ctx context.Context, workspaceID string, ids []string) (MutationOutcome[struct{}], error) {
	return s.TrashWithOptions(ctx, workspaceID, ids, MutationOptions[struct{}]{})
}

// TrashWithOptions moves a selection to Workspace Trash with optional per-item
// expected_write_etag preconditions and transactional Idempotency-Key hooks.
func (s *Service) TrashWithOptions(ctx context.Context, workspaceID string, ids []string, opts MutationOptions[struct{}]) (MutationOutcome[struct{}], error) {
	outcome, handled, err := queueS3MutationWithOptions(ctx, s, workspaceID, s3MutationRequest{
		Action: S3Trash, ItemIDs: ids,
		ExpectedWriteETags: opts.ExpectedWriteETags,
	}, opts)
	if err != nil || handled {
		return outcome, err
	}
	return s.trashLocal(ctx, workspaceID, ids, opts)
}

func (s *Service) trashLocal(ctx context.Context, workspaceID string, ids []string, opts MutationOptions[struct{}]) (MutationOutcome[struct{}], error) {
	if len(ids) == 0 || len(ids) > MaxTransferItems {
		return MutationOutcome[struct{}]{}, ErrInvalidSelection
	}
	if opts.Before != nil {
		replayed, err := opts.Before(ctx)
		if err != nil {
			return MutationOutcome[struct{}]{}, err
		}
		if replayed != nil {
			return *replayed, nil
		}
	}
	var replay *MutationOutcome[struct{}]
	_, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if opts.Before != nil {
			replayed, err := opts.Before(ctx)
			replay = replayed
			if err != nil || replay != nil {
				return err
			}
		}
		selection, err := m.planTrash(ctx, ids, opts.ExpectedWriteETags)
		if err != nil {
			return err
		}
		defer closeTransferSources(selection)
		if err := m.root.Mkdir(trashDirectory, 0o700); err == nil {
			if err := syncDirectory(m.root); err != nil {
				return err
			}
		} else if !errors.Is(err, fs.ErrExist) {
			return err
		}
		dest, err := openDirectory(m.root, trashDirectory)
		if err != nil {
			return err
		}
		defer dest.Close()
		expiresAt := s.clock.Now().Add(s.trashRetention).Unix()
		for _, item := range selection {
			if err := s.trashItem(ctx, m, dest, item, expiresAt, opts.ExpectedWriteETags[item.row.ID]); err != nil {
				return err
			}
		}
		if opts.Remember != nil {
			m.finalize = func(ctx context.Context, q *sqlcgen.Queries, _ []Item) error {
				return opts.Remember(ctx, q, MutationOutcome[struct{}]{})
			}
		}
		return nil
	})
	if replay != nil {
		return *replay, err
	}
	return MutationOutcome[struct{}]{}, err
}

func (m *storageMutation) planTrash(ctx context.Context, ids []string, expectedWriteETags map[string]string) ([]transferItem, error) {
	items := make([]transferItem, 0, len(ids))
	paths := make(map[string]struct{}, len(ids))
	for _, itemID := range ids {
		row, err := findActiveItem(ctx, m.queries, m.workspaceID, itemID)
		if err != nil {
			return nil, err
		}
		if protectedNotes(row) {
			return nil, ErrProtectedNotes
		}
		if _, duplicate := paths[row.RelPath]; duplicate {
			return nil, ErrInvalidSelection
		}
		paths[row.RelPath] = struct{}{}
		items = append(items, transferItem{row: row})
	}
	// Collapse selected descendants into their selected ancestor folders first,
	// retaining only descendants that carry an explicit expected_write_etag so
	// we still verify them without opening unnecessary handles or failing on
	// already-missing children when no precondition was requested.
	var collapsedChecks []expectedDescendantCheck
	items = slices.DeleteFunc(items, func(item transferItem) bool {
		if !underSkippedPath(path.Dir(item.row.RelPath), paths) {
			return false
		}
		if expected := expectedWriteETags[item.row.ID]; expected != "" {
			collapsedChecks = append(collapsedChecks, expectedDescendantCheck{
				row:      item.row,
				expected: expected,
			})
		}
		return true
	})
	for _, check := range collapsedChecks {
		if err := m.checkLocalItemWriteETag(check.row, check.expected); err != nil {
			return nil, err
		}
		for i := range items {
			if items[i].row.Kind == "folder" && strings.HasPrefix(check.row.RelPath, items[i].row.RelPath+"/") {
				items[i].expectedDescendants = append(items[i].expectedDescendants, check)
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
		if expected := expectedWriteETags[item.row.ID]; expected != "" {
			if err := checkLocalWriteETag(m.workspaceID, item.row, item.info, expected); err != nil {
				closeTransferSources(items[:i+1])
				return nil, err
			}
		}
	}
	return items, nil
}

func (m *storageMutation) checkLocalItemWriteETag(row sqlcgen.DriveItem, expected string) error {
	if expected == "" {
		return nil
	}
	parent, err := m.openFolder(path.Dir(row.RelPath))
	if err != nil {
		return err
	}
	defer parent.Close()
	info, err := liveItem(parent, row)
	if err != nil {
		return err
	}
	return checkLocalWriteETag(m.workspaceID, row, info, expected)
}

func (s *Service) trashItem(ctx context.Context, m *storageMutation, dest *os.Root, item transferItem, expiresAt int64, expectedWriteETag string) error {
	size, err := trashSize(ctx, item)
	if err != nil {
		return err
	}
	row := item.row
	live, err := liveItem(item.source, row)
	if err != nil {
		return err
	}
	if expectedWriteETag != "" {
		if err := checkLocalWriteETag(m.workspaceID, row, live, expectedWriteETag); err != nil {
			return err
		}
	}
	for _, check := range item.expectedDescendants {
		if err := m.checkLocalItemWriteETag(check.row, check.expected); err != nil {
			return err
		}
	}
	identity := localIdentityIn(item.source, row.Name, live)
	if identity == "" || !os.SameFile(item.info, live) || row.LocalIdentity != "" && !matchesLocalInode(row.LocalIdentity, identity) {
		return ErrSourceChanged
	}
	if err := requireAvailableName(dest, row.ID); err != nil {
		return err
	}
	// Keep the journal's device/inode encoding readable by older Outpost builds.
	if err := s.store.WriteQueries().InsertDriveTrashItem(ctx, sqlcgen.InsertDriveTrashItemParams{
		WorkspaceID: m.workspaceID, ItemID: row.ID, OriginalPath: row.RelPath, Kind: row.Kind,
		SizeBytes: size, ExpiresAt: expiresAt, StorageIdentity: inodePart(identity),
	}); err != nil {
		return err
	}
	before := len(m.applied)
	err = m.moveObservedItem(ctx, item.source, dest, trashDirectory, row, row.ID, false, live, trashMoving)
	if err != nil && !m.needsScan && len(m.applied) == before {
		cleanup := resetTrashMove(context.WithoutCancel(ctx), s.store.WriteQueries(), m.workspaceID, row.ID, trashMoving)
		err = errors.Join(err, cleanup)
	}
	return err
}

func trashSize(ctx context.Context, item transferItem) (int64, error) {
	if !item.info.IsDir() {
		return item.info.Size(), nil
	}
	folder, err := openDirectory(item.source, item.row.Name)
	if err != nil {
		return 0, err
	}
	defer folder.Close()
	var size int64
	err = fs.WalkDir(folder.FS(), ".", func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.Type().IsRegular() {
			info, err := entry.Info()
			if err != nil {
				return err
			}
			size += info.Size()
		}
		return nil
	})
	return size, err
}

// Restore recovers a trashed item to its original path (or a collision-suffixed
// sibling). Local Workspaces complete immediately; S3 Workspaces queue a durable job.
func (s *Service) Restore(ctx context.Context, workspaceID, itemID string) (MutationOutcome[RestoreResult], error) {
	jobID, err := s.queueS3Mutation(ctx, workspaceID, s3MutationRequest{
		Action: S3Restore, ItemIDs: []string{itemID},
		EnforceShareLinkWall: HasShareLinkWriteWall(ctx),
	})
	if err != nil {
		return MutationOutcome[RestoreResult]{}, err
	}
	if jobID != "" {
		return MutationOutcome[RestoreResult]{JobID: jobID}, nil
	}
	res, err := s.restoreLocal(ctx, workspaceID, itemID)
	return MutationOutcome[RestoreResult]{Immediate: res}, err
}

func (s *Service) restoreLocal(ctx context.Context, workspaceID, itemID string) (RestoreResult, error) {
	var restoredPath string
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		trash, err := s.findRestorableTrash(ctx, m, itemID)
		if err != nil {
			return err
		}
		source, err := openDirectory(m.root, trashDirectory)
		if errors.Is(err, fs.ErrNotExist) {
			return s.retireMissingTrashItem(ctx, trash)
		}
		if err != nil {
			return err
		}
		defer source.Close()
		info, _, err := inspectTrashPath(source, itemID, trash)
		if err != nil {
			return err
		}
		if info == nil {
			return s.retireMissingTrashItem(ctx, trash)
		}
		row, err := trashIndexRow(ctx, m, trash)
		if err != nil {
			return err
		}
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, "", path.Dir(trash.OriginalPath), false); err != nil {
				return err
			}
		}
		dest, destPath, err := m.restoreParent(ctx, path.Dir(trash.OriginalPath))
		if err != nil {
			return err
		}
		defer dest.Close()
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, "", destPath, false); err != nil {
				return err
			}
		}
		for n := 0; ; n++ {
			if err := ctx.Err(); err != nil {
				return err
			}
			name := restoreName(path.Base(trash.OriginalPath), n, !info.IsDir())
			if err := requireAvailableName(dest, name); errors.Is(err, ErrNameTaken) {
				continue
			} else if err != nil {
				return err
			}
			restoredPath = itemPath(destPath, name)
			if err := setTrashState(ctx, s.store.WriteQueries(), trash, trashRestoring, restoredPath); err != nil {
				return err
			}
			before := len(m.applied)
			err := m.moveObservedItem(ctx, source, dest, destPath, row, name, false, info, trashRestoring)
			if err != nil && !m.needsScan && len(m.applied) == before {
				if cleanup := resetTrashMove(context.WithoutCancel(ctx), s.store.WriteQueries(), m.workspaceID, itemID, trashRestoring); cleanup != nil {
					return errors.Join(err, cleanup)
				}
			}
			if !errors.Is(err, ErrNameTaken) {
				return err
			}
		}
	})
	var item Item
	if len(items) != 0 {
		item = items[len(items)-1] // Recreated parents are indexed first.
	}
	return RestoreResult{Item: item, Path: restoredPath}, err
}

func restoreName(original string, attempt int, file bool) string {
	name, err := normalizeName(original)
	if err != nil {
		name = "Restored folder"
		if file {
			name = "Restored file"
		}
	}
	if attempt == 0 {
		return name
	}
	suffix := " (restored)"
	if attempt > 1 {
		suffix = " (restored " + strconv.Itoa(attempt) + ")"
	}
	return suffixedName(name, suffix, file)
}

func (m *storageMutation) restoreParent(ctx context.Context, desired string) (*os.Root, string, error) {
	dir, err := m.root.OpenRoot(".")
	if err != nil {
		return nil, "", err
	}
	actual := "."
	if desired == "." {
		return dir, actual, nil
	}
	for part := range strings.SplitSeq(desired, "/") {
		name, child, created, err := restoreDirectory(ctx, dir, part)
		dir.Close()
		if err != nil {
			return nil, "", err
		}
		dir = child
		actual = itemPath(actual, name)
		if err := m.recordRestoreParent(ctx, dir, actual, created); err != nil {
			dir.Close()
			return nil, "", err
		}
	}
	return dir, actual, nil
}

func restoreDirectory(ctx context.Context, parent *os.Root, original string) (string, *os.Root, bool, error) {
	for n := 0; ; n++ {
		if err := ctx.Err(); err != nil {
			return "", nil, false, err
		}
		name := restoreName(original, n, false)
		existing, err := findEquivalentName(parent, name)
		if err != nil {
			return "", nil, false, err
		}
		if existing != "" {
			dir, err := openDirectory(parent, existing)
			if errors.Is(err, ErrUnsafePath) || errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return existing, dir, false, err
		}
		if err := parent.Mkdir(name, 0o750); errors.Is(err, fs.ErrExist) {
			continue
		} else if err != nil {
			return "", nil, false, err
		}
		if err := syncDirectory(parent); err != nil {
			return "", nil, false, err
		}
		dir, err := openDirectory(parent, name)
		return name, dir, true, err
	}
}

// Restore can encounter unindexed parents created by an external writer or
// an interrupted restore. Index those folders before moving the subtree.
func (m *storageMutation) recordRestoreParent(ctx context.Context, dir *os.Root, rel string, created bool) error {
	info, err := dir.Stat(".")
	if err != nil {
		return err
	}
	row, err := m.queries.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: m.workspaceID, RelPath: rel})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	found := foundItem{relPath: rel, info: info, class: classifyPath(rel, true), localID: localIdentityIn(dir, ".", info)}
	found.preserveIdentity = !created && row.Kind == "folder" && matchesLocalInode(row.LocalIdentity, found.localID)
	found.preserveAttribution = found.preserveIdentity && row.ID != ""
	if found.preserveIdentity && row.MissingSince == 0 && len(m.applied) == 0 {
		return nil
	}
	m.applied = append(m.applied, appliedMutation{entries: []foundItem{found}})
	return nil
}

func (s *Service) findRestorableTrash(ctx context.Context, m *storageMutation, itemID string) (sqlcgen.DriveTrashItem, error) {
	if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
		return sqlcgen.DriveTrashItem{}, ErrNotFound
	}
	trash, err := m.queries.GetDriveTrashItem(ctx, sqlcgen.GetDriveTrashItemParams{WorkspaceID: m.workspaceID, ItemID: itemID})
	if errors.Is(err, sql.ErrNoRows) || err == nil && (trash.State != trashReady || trash.ExpiresAt <= s.clock.Now().Unix()) {
		return trash, ErrNotFound
	}
	return trash, err
}

func trashIndexRow(ctx context.Context, m *storageMutation, trash sqlcgen.DriveTrashItem) (sqlcgen.DriveItem, error) {
	rel := itemPath(trashDirectory, trash.ItemID)
	if trash.State == trashMoving {
		rel = trash.OriginalPath
	}
	row, err := m.queries.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: m.workspaceID, RelPath: rel})
	if err == nil && row.ID != trash.ItemID {
		return row, ErrNotFound
	}
	return row, err
}

// Match the directory entry without following symlinks or adopting bytes
// placed at the same name by an external tool.
func inspectTrashPath(parent *os.Root, name string, row sqlcgen.DriveTrashItem) (fs.FileInfo, string, error) {
	info, err := parent.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, "", nil
	}
	if err != nil {
		return nil, "", err
	}
	if row.Kind == "folder" && info.IsDir() || row.Kind == "file" && info.Mode().IsRegular() {
		identity := localIdentityIn(parent, name, info)
		if matchesLocalInode(row.StorageIdentity, identity) {
			return info, identity, nil
		}
	}
	return nil, "", nil
}

func setTrashState(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveTrashItem, state, restorePath string) error {
	return q.SetDriveTrashState(ctx, sqlcgen.SetDriveTrashStateParams{
		WorkspaceID: row.WorkspaceID, ItemID: row.ItemID, State: state, RestorePath: restorePath,
	})
}

func (s *Service) finishTrashMove(ctx context.Context, q *sqlcgen.Queries, item sqlcgen.DriveItem, transition string) (wsync.Change, error) {
	row := sqlcgen.DriveTrashItem{WorkspaceID: item.WorkspaceID, ItemID: item.ID}
	if transition == trashMoving {
		if err := setTrashState(ctx, q, row, trashReady, ""); err != nil {
			return wsync.Change{}, err
		}
		return s.appendTrashChange(ctx, q, row, wsync.OpUpsert)
	}
	if err := q.DeleteDriveTrashItem(ctx, sqlcgen.DeleteDriveTrashItemParams{WorkspaceID: item.WorkspaceID, ItemID: item.ID}); err != nil {
		return wsync.Change{}, err
	}
	return s.appendTrashChange(ctx, q, row, wsync.OpDelete)
}

func (s *Service) appendTrashChange(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveTrashItem, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID: row.WorkspaceID, Pillar: "drive", ResourceType: "trash_item", ResourceID: row.ItemID, Op: op,
	})
}
