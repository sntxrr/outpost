package drive

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"

	"golang.org/x/sys/unix"
)

type stagedCopy struct {
	name    string
	target  string
	entries []foundItem
	skipped int
}

// Stage outside the shared mutation lock. Re-resolve the selected IDs and
// check the pinned destination before committing under that lock.
func (s *Service) copySelection(ctx context.Context, workspaceID, folderID string, ids []string, opts MutationOptions[TransferResult]) (MutationOutcome[TransferResult], error) {
	if opts.Before != nil {
		replayed, err := opts.Before(ctx)
		if err != nil {
			return MutationOutcome[TransferResult]{}, err
		}
		if replayed != nil {
			return *replayed, nil
		}
	}
	// If a concurrent request with the same Idempotency-Key commits while we
	// are staging outside lockWorkspace, recheck replay under lockWorkspace
	// before surfacing a collision or source error to the client.
	fallbackReplay := func(origErr error) (MutationOutcome[TransferResult], error) {
		if opts.Before == nil {
			return MutationOutcome[TransferResult]{}, origErr
		}
		unlock := s.lockWorkspace(workspaceID)
		replayed, replayErr := opts.Before(ctx)
		unlock()
		if replayErr != nil {
			return MutationOutcome[TransferResult]{}, replayErr
		}
		if replayed != nil {
			return *replayed, nil
		}
		return MutationOutcome[TransferResult]{}, origErr
	}
	m, err := s.openMutation(ctx, s.store.Queries(), workspaceID)
	if err != nil {
		return fallbackReplay(err)
	}
	defer m.close()
	destPath, err := m.folderPath(ctx, folderID)
	if err != nil {
		return fallbackReplay(err)
	}
	if m.enforceShareLinkWall {
		if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, folderID, destPath, false); err != nil {
			return fallbackReplay(err)
		}
	}
	dest, err := m.openFolder(destPath)
	if err != nil {
		return fallbackReplay(err)
	}
	defer dest.Close()
	destinationInfo, err := dest.Stat(".")
	if err != nil {
		return fallbackReplay(err)
	}
	plans, err := m.planTransfer(ctx, dest, destPath, ids, true, opts.ExpectedWriteETags)
	if err != nil {
		return fallbackReplay(err)
	}
	defer closeTransferSources(plans)
	if m.enforceShareLinkWall {
		if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, folderID, destPath, false); err != nil {
			return fallbackReplay(err)
		}
		for _, plan := range plans {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, "", itemPath(destPath, plan.name), false); err != nil {
				return fallbackReplay(err)
			}
		}
	}

	stageName := s.copyStagePrefix() + uuid.NewString() + ".tmp"
	if err := dest.Mkdir(stageName, 0o700); err != nil {
		return fallbackReplay(err)
	}
	defer dest.RemoveAll(stageName)
	staging, err := openDirectory(dest, stageName)
	if err != nil {
		return fallbackReplay(err)
	}
	defer staging.Close()

	copies := make([]stagedCopy, 0, len(plans))
	skipped := 0
	destClass := classifyPath(destPath, true)
	for _, plan := range plans {
		copy := stagedCopy{name: temporaryName(), target: plan.name}
		if err := copy.copyEntry(ctx, plan.source, plan.row.Name, plan.info, staging, copy.name, plan.row.RelPath, itemPath(destPath, plan.name), destClass); err != nil {
			return fallbackReplay(err)
		}
		copies = append(copies, copy)
		skipped += copy.skipped
	}

	var replay *MutationOutcome[TransferResult]
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if opts.Before != nil {
			replayed, err := opts.Before(ctx)
			replay = replayed
			if err != nil || replay != nil {
				return err
			}
		}
		currentPath, err := m.folderPath(ctx, folderID)
		if err != nil {
			return err
		}
		if currentPath != destPath {
			return ErrDestinationChanged
		}
		current, err := m.openFolder(currentPath)
		if err != nil {
			return err
		}
		defer current.Close()
		info, err := current.Stat(".")
		if err != nil {
			return err
		}
		if !os.SameFile(info, destinationInfo) {
			return ErrDestinationChanged
		}
		latest, err := m.planTransfer(ctx, current, currentPath, ids, true, opts.ExpectedWriteETags)
		if err != nil {
			return err
		}
		defer closeTransferSources(latest)
		for i, item := range latest {
			before := plans[i]
			if item.row.RelPath != before.row.RelPath || !os.SameFile(item.info, before.info) {
				return ErrSourceChanged
			}
		}
		if m.enforceShareLinkWall {
			if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, folderID, currentPath, false); err != nil {
				return err
			}
			for _, plan := range latest {
				if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, "", itemPath(currentPath, plan.name), false); err != nil {
					return err
				}
			}
		}
		if err := m.publishCopies(ctx, staging, current, copies); err != nil {
			return err
		}
		if opts.Remember != nil {
			m.finalize = func(ctx context.Context, q *sqlcgen.Queries, items []Item) error {
				return opts.Remember(ctx, q, MutationOutcome[TransferResult]{
					Immediate: TransferResult{Items: items, SkippedEntries: skipped},
				})
			}
		}
		return nil
	})
	if replay != nil {
		return *replay, err
	}
	return MutationOutcome[TransferResult]{Immediate: TransferResult{Items: items, SkippedEntries: skipped}}, err
}

func (m *storageMutation) publishCopies(ctx context.Context, staging, dest *os.Root, copies []stagedCopy) error {
	for _, copy := range copies {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := requireAvailableName(dest, copy.target); err != nil {
			return err
		}
		if err := renameExclusive(staging, copy.name, dest, copy.target); err != nil {
			return err
		}
		info, err := dest.Lstat(copy.target)
		if err != nil || !os.SameFile(copy.entries[0].info, info) {
			m.needsScan = true
			return errors.Join(ErrUnsafePath, err)
		}
		if !info.IsDir() && (info.Size() != copy.entries[0].info.Size() || !info.ModTime().Equal(copy.entries[0].info.ModTime())) {
			copy.entries[0].contentSHA256 = ""
		}
		copy.entries[0].info = info
		m.applied = append(m.applied, appliedMutation{entries: copy.entries})
	}
	return syncDirectory(dest)
}

func (s *Service) copyStagePrefix() string {
	return ".outpost.copy." + s.stageID + "."
}

// Only startup reaps private copy staging directories, before this Workspace
// accepts requests. The reserved format includes the bound storage root ID.
func (s *Service) reapCopyStage(parent *os.Root, name string, info fs.FileInfo) error {
	if !info.IsDir() || info.Mode().Perm() != 0o700 {
		return nil
	}
	token, ok := strings.CutPrefix(name, s.copyStagePrefix())
	if !ok {
		return nil
	}
	token, ok = strings.CutSuffix(token, ".tmp")
	if !ok {
		return nil
	}
	parsed, err := uuid.Parse(token)
	if err != nil || parsed.String() != token {
		return nil
	}
	return parent.RemoveAll(name)
}

func (c *stagedCopy) copyEntry(ctx context.Context, source *os.Root, old string, original fs.FileInfo, dest *os.Root, name, sourcePath, rel, inherited string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	class := classify(original.Name(), original.IsDir(), inherited)
	if original.IsDir() {
		src, err := openDirectory(source, old)
		if err != nil {
			return err
		}
		defer src.Close()
		pinned, err := src.Stat(".")
		if err != nil || !os.SameFile(original, pinned) {
			return ErrUnsafePath
		}
		if err := dest.Mkdir(name, 0o750); err != nil {
			return err
		}
		target, err := openDirectory(dest, name)
		if err != nil {
			return err
		}
		defer target.Close()
		index := len(c.entries)
		c.entries = append(c.entries, foundItem{relPath: rel, sourceRelPath: sourcePath, class: class})
		if err := c.copyChildren(ctx, src, target, sourcePath, rel, class); err != nil {
			return err
		}
		info, err := target.Stat(".")
		if err != nil {
			return err
		}
		c.entries[index].info = info
		c.entries[index].localID = localIdentityIn(target, ".", info)
		return syncDirectory(target)
	}

	info, contentSHA256, err := copyRegular(ctx, source, old, original, dest, name)
	if err != nil {
		return err
	}
	c.entries = append(c.entries, foundItem{
		relPath: rel, sourceRelPath: sourcePath, class: class, info: info,
		localID: localIdentityIn(dest, name, info), contentSHA256: contentSHA256,
	})
	return nil
}

func (c *stagedCopy) copyChildren(ctx context.Context, source, dest *os.Root, sourcePath, rel, inherited string) error {
	dir, err := source.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	names := make(map[string]bool)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		children, readErr := dir.Readdirnames(indexBatchSize)
		for _, old := range children {
			info, err := source.Lstat(old)
			if err != nil {
				return err
			}
			class := classify(old, info.IsDir(), inherited)
			if !info.IsDir() && !info.Mode().IsRegular() || class == protected || class == transient || class == externalTool {
				c.skipped++
				continue
			}
			childSource := path.Join(sourcePath, old)
			name, err := normalizeName(old)
			if err != nil {
				return &TransferNameError{Path: childSource, Cause: err}
			}
			key := equivalentName(name)
			if names[key] {
				return &TransferNameError{Path: childSource, Cause: ErrNameTaken}
			}
			names[key] = true
			if err := c.copyEntry(ctx, source, old, info, dest, name, childSource, itemPath(rel, name), inherited); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func copyRegular(ctx context.Context, source *os.Root, old string, original fs.FileInfo, dest *os.Root, name string) (fs.FileInfo, string, error) {
	// No-follow protects even an in-Workspace symlink swap. Non-blocking
	// open avoids hanging on a regular file concurrently replaced by a FIFO.
	input, err := source.OpenFile(old, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, "", err
	}
	defer input.Close()
	before, err := input.Stat()
	if err != nil || !before.Mode().IsRegular() || !os.SameFile(original, before) {
		return nil, "", ErrUnsafePath
	}
	output, err := dest.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640|before.Mode().Perm()&0o110)
	if err != nil {
		return nil, "", err
	}
	digest := sha256.New()
	_, copyErr := io.Copy(io.MultiWriter(output, digest), cancelableCopy{ctx: ctx, input: input})
	var syncErr error
	if copyErr == nil {
		syncErr = output.Sync()
	}
	if err := errors.Join(copyErr, syncErr, output.Close()); err != nil {
		return nil, "", err
	}
	after, err := input.Stat()
	if err != nil {
		return nil, "", err
	}
	if selfWriteFingerprint(before) != selfWriteFingerprint(after) {
		return nil, "", ErrSourceChanged
	}
	info, err := dest.Lstat(name)
	return info, hex.EncodeToString(digest.Sum(nil)), err
}

var (
	ErrSourceChanged      = errors.New("drive: source changed while being copied")
	ErrDestinationChanged = errors.New("drive: destination changed while staging a copy")
)

type cancelableCopy struct {
	ctx   context.Context
	input io.Reader
}

func (r cancelableCopy) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.input.Read(p)
}
