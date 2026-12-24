package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const indexBatchSize = 128

type foundItem struct {
	relPath             string
	sourceRelPath       string // Set on Copy entries so explicit tags clone cleanly.
	info                fs.FileInfo
	localID             string
	isDir               bool
	explicitFolder      bool // S3 stores a physical placeholder for this folder.
	sizeBytes           int64
	modifiedNs          int64
	etag                string
	remoteVersion       string
	class               string
	contentHash         string
	contentSHA256       string
	attribution         *WriteAttribution
	noteMetadata        *noteProjection
	driveContentTags    *[]string // Non-nil when standalone Markdown content tags were parsed for this write.
	preserveIdentity    bool      // A conditional write to an existing indexed file.
	preserveAttribution bool      // Preserve existing attribution on an unchanged observed parent folder.
}

type discovery struct {
	exclude       map[string]struct{}
	visit         func(foundItem) error
	directory     func(*os.Root, string)
	skip          func(string, error) error
	reapTransient func(*os.Root, string, fs.FileInfo) error
}

func (d discovery) discover(ctx context.Context, root *os.Root, rel, inherited string) error {
	dir, err := root.Open(".")
	if err != nil {
		return d.skip(rel, err)
	}
	defer dir.Close()
	if d.directory != nil {
		d.directory(root, rel)
	}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		names, readErr := dir.Readdirnames(indexBatchSize)
		for _, name := range names {
			if !utf8.ValidString(name) || !filepath.IsLocal(name) {
				continue
			}
			childPath := itemPath(rel, name)
			if _, skip := d.exclude[childPath]; skip {
				continue
			}
			info, err := root.Lstat(name)
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				if err := d.skip(childPath, err); err != nil {
					return err
				}
				continue
			}
			if !info.IsDir() && !info.Mode().IsRegular() {
				continue
			}
			class := classify(name, info.IsDir(), inherited)
			if class == transient && d.reapTransient != nil {
				if err := d.reapTransient(root, name, info); err != nil {
					if err := d.skip(childPath, err); err != nil {
						return err
					}
				}
			}
			if class == protected || class == transient {
				continue
			}
			found := foundItem{relPath: childPath, info: info, class: class, localID: localIdentityAt(dir, name, info)}
			if info.IsDir() {
				err = d.discoverChild(ctx, root, found)
			} else {
				err = d.visit(found)
			}
			if err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return d.skip(rel, readErr)
		}
	}
}

func (d discovery) discoverChild(ctx context.Context, parent *os.Root, found foundItem) error {
	child, err := openDirectory(parent, path.Base(found.relPath))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return d.skip(found.relPath, err)
	}
	defer child.Close()
	info, err := child.Stat(".")
	if err != nil {
		return d.skip(found.relPath, err)
	}
	if !os.SameFile(found.info, info) {
		return d.skip(found.relPath, ErrUnsafePath)
	}
	if err := d.visit(found); err != nil {
		return err
	}
	return d.discover(ctx, child, found.relPath, found.class)
}

func (s *Service) indexItemTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, generation int64, found foundItem, selfWrite bool) (sqlcgen.DriveItem, []wsync.Change, error) {
	parentID, err := parentItemID(ctx, q, workspaceID, found.relPath)
	if err != nil {
		return sqlcgen.DriveItem{}, nil, err
	}
	row, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: found.relPath})
	created := errors.Is(err, sql.ErrNoRows)
	if err != nil && !created {
		return row, nil, err
	}
	kind := found.kind()
	size, modified := found.size(), found.modified()
	if kind == "folder" {
		// Adding a child changes a directory mtime. The child's change record
		// already represents that operation.
		size, modified = 0, 0
	}
	var changes []wsync.Change
	if !created && (selfWrite && !found.preserveIdentity || row.Kind != kind) {
		// A successful create-only commit proves the old path was vacant.
		// A different kind likewise cannot represent the old item.
		deleted, err := s.expireDriveItem(ctx, q, row)
		if err != nil {
			return row, nil, err
		}
		changes = append(changes, deleted...)
		row = sqlcgen.DriveItem{}
		created = true
	}
	fingerprint := selfWriteFingerprint(found.info)
	externalEdit := kind == "file" && strings.HasPrefix(row.SelfWrite, "v1:") && row.SelfWrite != fingerprint
	contentChanged := selfWrite || externalEdit || row.SizeBytes != size || row.ModifiedNs != modified
	revived := !created && row.MissingSince != 0
	changed := created || revived || contentChanged || row.Classification != found.class || row.ParentID != parentID
	if created {
		row.ID, err = id.New(id.PrefixItem)
		if err != nil {
			return row, nil, err
		}
	}
	if generation == 0 {
		generation = row.ScanGeneration
	}
	row.WorkspaceID, row.RelPath, row.ParentID = workspaceID, found.relPath, parentID
	row.Name, row.Kind, row.SizeBytes, row.ModifiedNs = path.Base(found.relPath), kind, size, modified
	row.Classification, row.ScanGeneration = found.class, generation
	if selfWrite {
		row.SelfWrite = fingerprint
	} else if changed {
		row.SelfWrite = ""
	}
	var existingRow *sqlcgen.DriveItem
	if !created {
		existingCopy := row
		existingRow = &existingCopy
	}
	if err := q.UpsertDriveItem(ctx, sqlcgen.UpsertDriveItemParams{
		ID: row.ID, WorkspaceID: workspaceID, RelPath: row.RelPath, ParentID: parentID,
		Name: row.Name, Kind: kind, SizeBytes: size, ModifiedNs: modified, Classification: row.Classification,
		ScanGeneration: generation, SelfWrite: row.SelfWrite,
	}); err != nil {
		return row, nil, err
	}
	attr := ExternalWriteAttribution()
	preserveMeta := false
	if selfWrite {
		attr = WriteAttributionFromContext(ctx)
		if found.preserveAttribution && existingRow != nil {
			preserveMeta = true
		}
	} else if !created && !changed {
		preserveMeta = true
	}
	obs, err := applyDriveObservation(ctx, q, workspaceID, row.ID, found, existingRow, attr, preserveMeta)
	if err != nil {
		return row, nil, err
	}
	row.LocalIdentity = found.localID
	row.LocalVersion = found.version()
	row.ContentHash = found.contentHash
	row.ContentSha256 = obs.contentSHA256
	row.LastModifiedDeviceName = obs.lastModifiedDeviceName
	row.LastModifiedSource = obs.lastModifiedSource
	if !changed {
		return row, nil, nil
	}
	if err := s.syncDriveFTSTx(ctx, q, workspaceID, row.ID, row.Name, row.RelPath, kind, row.Classification, created, !contentChanged); err != nil {
		return row, nil, err
	}
	change, err := s.appendChange(ctx, q, workspaceID, row.ID, parentID, wsync.OpUpsert)
	return row, append(changes, change), err
}

// selfWriteFingerprint describes the observed post-write state at the indexed
// path. A watcher can compare it under the mutation lock before suppressing
// an echo, instead of suppressing every event for a path or a time window.
func selfWriteFingerprint(info fs.FileInfo) string {
	if info == nil {
		return ""
	}
	return fmt.Sprintf("v1:%s:%d:%d:%s", info.Mode().Type(), info.Size(), info.ModTime().UnixNano(), localIdentity(info))
}

func (s *Service) appendChange(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, parentID string, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID: workspaceID, Pillar: "drive", ResourceType: "item", ResourceID: itemID, ParentID: parentID, Op: op,
	})
}
