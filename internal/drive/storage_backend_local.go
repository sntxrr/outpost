package drive

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"

	"golang.org/x/sys/unix"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

type localStorageBackend struct {
	root        *os.Root
	workspaceID string
	ownsRoot    bool
}

func newLocalStorageBackend(root *os.Root, workspaceID string, ownsRoot bool) *localStorageBackend {
	return &localStorageBackend{
		root:        root,
		workspaceID: workspaceID,
		ownsRoot:    ownsRoot,
	}
}

func (b *localStorageBackend) Kind() string { return StorageBackendLocal }

func (b *localStorageBackend) Close() error {
	if b != nil && b.ownsRoot && b.root != nil {
		return b.root.Close()
	}
	return nil
}

func (b *localStorageBackend) Stat(_ context.Context, relPath string, opts storageStatOptions) (storageEntry, error) {
	if !fs.ValidPath(relPath) || !filepath.IsLocal(relPath) {
		return storageEntry{}, ErrUnsafePath
	}
	if relPath == "." {
		if opts.Kind == "file" {
			return storageEntry{}, ErrNotFound
		}
		info, err := b.root.Stat(".")
		if err != nil {
			return storageEntry{}, readPathError(err)
		}
		return storageEntry{
			RelPath:    ".",
			Name:       ".",
			Kind:       storageEntryFolder,
			ModifiedAt: info.ModTime().UTC(),
			Version:    selfWriteFingerprint(info),
			LocalInfo:  info,
		}, nil
	}

	name := path.Base(relPath)
	switch opts.Kind {
	case "file":
		var info fs.FileInfo
		var err error
		if opts.MetadataOnly {
			parent, openErr := openIndexedParent(b.root, sqlcgen.DriveItem{RelPath: relPath, Name: name, Kind: "file"})
			if openErr != nil {
				return storageEntry{}, openErr
			}
			defer parent.Close()
			info, err = liveItem(parent, sqlcgen.DriveItem{Name: name, Kind: "file"})
		} else {
			var file *os.File
			file, info, err = openIndexedFile(b.root, sqlcgen.DriveItem{RelPath: relPath, Name: name, Kind: "file"})
			if err == nil {
				_ = file.Close()
			}
		}
		if err != nil {
			return storageEntry{}, err
		}
		version := selfWriteFingerprint(info)
		return storageEntry{
			RelPath:     relPath,
			Name:        name,
			Kind:        storageEntryFile,
			Size:        info.Size(),
			ModifiedAt:  info.ModTime().UTC(),
			Version:     version,
			ContentETag: contentETag(version),
			WriteETag:   uploadETag(b.workspaceID, relPath, info),
			LocalInfo:   info,
		}, nil

	case "folder":
		if opts.LocalIdentity != "" {
			folder, info, err := openSharedLocalFolderRoot(b.root, relPath, opts.LocalIdentity)
			if err != nil {
				return storageEntry{}, err
			}
			_ = folder.Close()
			return storageEntry{
				RelPath:    relPath,
				Name:       name,
				Kind:       storageEntryFolder,
				ModifiedAt: info.ModTime().UTC(),
				Version:    selfWriteFingerprint(info),
				LocalInfo:  info,
			}, nil
		}
		parent, err := openIndexedParent(b.root, sqlcgen.DriveItem{RelPath: relPath, Name: name, Kind: "folder"})
		if err != nil {
			return storageEntry{}, err
		}
		defer parent.Close()
		info, err := liveItem(parent, sqlcgen.DriveItem{Name: name, Kind: "folder"})
		if err != nil {
			return storageEntry{}, err
		}
		return storageEntry{
			RelPath:    relPath,
			Name:       name,
			Kind:       storageEntryFolder,
			ModifiedAt: info.ModTime().UTC(),
			Version:    selfWriteFingerprint(info),
			LocalInfo:  info,
		}, nil

	default:
		parent, err := openIndexedParent(b.root, sqlcgen.DriveItem{RelPath: relPath, Name: name})
		if err != nil {
			return storageEntry{}, err
		}
		defer parent.Close()
		info, err := parent.Lstat(name)
		if err != nil {
			return storageEntry{}, readPathError(err)
		}
		if info.IsDir() {
			return storageEntry{
				RelPath:    relPath,
				Name:       name,
				Kind:       storageEntryFolder,
				ModifiedAt: info.ModTime().UTC(),
				Version:    selfWriteFingerprint(info),
				LocalInfo:  info,
			}, nil
		}
		if info.Mode().IsRegular() {
			return b.Stat(context.Background(), relPath, storageStatOptions{Kind: "file"})
		}
		return storageEntry{}, ErrUnsafePath
	}
}

func (b *localStorageBackend) OpenRead(_ context.Context, relPath string, opts storageReadOptions) (storageReadResult, error) {
	openRoot := b.root
	openPath := relPath
	if opts.SharedRoot != nil {
		folder, _, err := openSharedLocalFolderRoot(b.root, opts.SharedRoot.RelPath, opts.SharedRoot.LocalIdentity)
		if err != nil {
			return storageReadResult{}, err
		}
		defer folder.Close()
		openRoot = folder
		openPath = opts.SharedRelative
	}
	name := opts.Name
	if name == "" {
		name = path.Base(openPath)
	}
	row := sqlcgen.DriveItem{
		ID:           opts.ItemID,
		WorkspaceID:  b.workspaceID,
		RelPath:      openPath,
		Name:         name,
		Kind:         "file",
		LocalVersion: opts.LocalVersion,
		ContentHash:  opts.ContentHash,
	}
	file, info, err := openIndexedFile(openRoot, row)
	if err != nil {
		return storageReadResult{}, err
	}
	version := selfWriteFingerprint(info)
	if opts.ExpectedVersion != "" && version != opts.ExpectedVersion {
		_ = file.Close()
		return storageReadResult{}, ErrContentChanged
	}
	var hash string
	if opts.LocalVersion != "" && opts.LocalVersion == version {
		hash = opts.ContentHash
	}
	writeETag := uploadETag(b.workspaceID, relPath, info)
	content := &Content{
		ID:          opts.ItemID,
		Name:        name,
		Path:        openPath,
		Size:        info.Size(),
		ModifiedAt:  info.ModTime().UTC(),
		ETag:        contentETag(version),
		WriteETag:   writeETag,
		contentHash: hash,
		Reader:      &contentReader{section: io.NewSectionReader(file, 0, info.Size()), file: file, version: version},
	}
	return storageReadResult{
		Content:   content,
		WriteETag: writeETag,
	}, nil
}

func (b *localStorageBackend) RequireFolder(_ context.Context, relPath string) error {
	folder, err := openRelativeDirectory(b.root, relPath)
	if errors.Is(err, fs.ErrNotExist) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	return folder.Close()
}

func (b *localStorageBackend) LookupEquivalentChild(_ context.Context, parentPath, name, except string) (storageChild, error) {
	parent, err := openRelativeDirectory(b.root, parentPath)
	if errors.Is(err, fs.ErrNotExist) {
		return storageChild{}, ErrNotFound
	}
	if err != nil {
		return storageChild{}, err
	}
	defer parent.Close()

	existing, err := findEquivalentNameExcept(parent, name, except)
	if err != nil || existing == "" {
		return storageChild{}, err
	}
	info, err := parent.Lstat(existing)
	if errors.Is(err, fs.ErrNotExist) {
		return storageChild{}, nil
	}
	if err != nil {
		return storageChild{}, readPathError(err)
	}
	kind := storageEntryOther
	switch {
	case info.IsDir():
		kind = storageEntryFolder
	case info.Mode().IsRegular():
		kind = storageEntryFile
	}
	return storageChild{Name: existing, Kind: kind}, nil
}

func (b *localStorageBackend) CreateFolder(ctx context.Context, parentPath, name string, reuseExisting bool) (storageFolderResult, error) {
	parent, err := openRelativeDirectory(b.root, parentPath)
	if errors.Is(err, fs.ErrNotExist) {
		return storageFolderResult{}, ErrNotFound
	}
	if err != nil {
		return storageFolderResult{}, err
	}
	defer parent.Close()

	existing, err := findEquivalentName(parent, name)
	if err != nil {
		return storageFolderResult{}, err
	}
	if existing != "" {
		if !reuseExisting {
			return storageFolderResult{}, ErrNameTaken
		}
		info, err := parent.Lstat(existing)
		if err != nil {
			return storageFolderResult{}, err
		}
		if !info.IsDir() {
			return storageFolderResult{}, ErrNameTaken
		}
		rel := itemPath(parentPath, existing)
		return storageFolderResult{
			Existing: &foundItem{
				relPath: rel,
				info:    info,
				class:   classifyPath(rel, true),
				localID: localIdentityIn(parent, existing, info),
			},
		}, nil
	}
	if err := ctx.Err(); err != nil {
		return storageFolderResult{}, err
	}
	if err := parent.Mkdir(name, 0o750); errors.Is(err, fs.ErrExist) {
		return storageFolderResult{}, ErrNameTaken
	} else if err != nil {
		return storageFolderResult{}, err
	}
	info, err := parent.Lstat(name)
	if err != nil {
		return storageFolderResult{}, err
	}
	if !info.IsDir() {
		return storageFolderResult{}, ErrUnsafePath
	}
	rel := itemPath(parentPath, name)
	created := &foundItem{
		relPath: rel,
		info:    info,
		class:   classifyPath(rel, true),
		localID: localIdentityIn(parent, name, info),
	}
	return storageFolderResult{Created: created}, syncDirectory(parent)
}

func (b *localStorageBackend) WriteStaged(ctx context.Context, req storageStagedWrite) (storageWriteResult, error) {
	parent, err := openRelativeDirectory(b.root, req.ParentPath)
	if errors.Is(err, fs.ErrNotExist) {
		return storageWriteResult{}, ErrNotFound
	}
	if err != nil {
		return storageWriteResult{}, err
	}
	defer parent.Close()

	sibling := req.Sibling
	if sibling == "" {
		sibling = req.Stage
	}
	target := req.Name
	var validateReplace func() error
	if req.IfMatch != "" {
		if req.ExactName {
			rel := itemPath(req.ParentPath, req.Name)
			row := sqlcgen.DriveItem{Name: req.Name, Kind: "file"}
			var observed fs.FileInfo
			validateLive := func() error {
				info, err := liveItem(parent, row)
				if err != nil {
					return err
				}
				currentETag := uploadETag(b.workspaceID, rel, info)
				if currentETag != req.IfMatch {
					return &UploadConflict{
						Stale:      true,
						Name:       req.Name,
						ETag:       currentETag,
						ModifiedAt: info.ModTime().UTC(),
					}
				}
				observed = info
				return nil
			}
			if err := validateLive(); err != nil {
				return storageWriteResult{}, err
			}
			if req.PreserveMode {
				if mode := observed.Mode().Perm(); mode != 0 {
					if err := setStagedFileMode(req.Staging, req.Stage, mode); err != nil {
						return storageWriteResult{}, err
					}
				}
			}
			validateReplace = validateLive
		} else {
			current, err := liveUploadConflict(parent, b.workspaceID, req.ParentPath, req.Name, true)
			if err != nil {
				return storageWriteResult{}, err
			}
			if current.ETag != req.IfMatch {
				return storageWriteResult{}, current
			}
			target = current.Name
			// Run again immediately before rename, including after a cross-device
			// copy. This always validates storage, even with a stale index.
			validateReplace = func() error {
				current, err := liveUploadConflict(parent, b.workspaceID, req.ParentPath, req.Name, true)
				if err != nil {
					return err
				}
				if current.ETag != req.IfMatch {
					return current
				}
				return nil
			}
		}
	}

	for n := 1; ; n++ {
		info, matchedStaged, err := commitStagedFile(ctx, req.Staging, parent, req.Stage, target, sibling, validateReplace)
		if info != nil {
			rel := itemPath(req.ParentPath, target)
			stagedSHA := ""
			if matchedStaged {
				stagedSHA = req.ContentSHA256
			}
			found := foundItem{
				relPath:       rel,
				info:          info,
				class:         classifyPath(rel, false),
				localID:       localIdentityIn(parent, target, info),
				contentSHA256: stagedSHA,
			}
			return storageWriteResult{
				Found:     found,
				WriteETag: uploadETag(b.workspaceID, rel, info),
			}, err
		}
		if errors.Is(err, ErrPartialMutation) {
			return storageWriteResult{Partial: true}, err
		}
		if !errors.Is(err, ErrNameTaken) || validateReplace != nil {
			return storageWriteResult{}, err
		}
		if !req.KeepBoth {
			conflict, err := liveUploadConflict(parent, b.workspaceID, req.ParentPath, req.Name, false)
			if err != nil {
				return storageWriteResult{}, err
			}
			return storageWriteResult{}, conflict
		}
		target = numberedUploadName(req.Name, n)
	}
}

func (b *localStorageBackend) DeleteEntry(_ context.Context, relPath string, opts storageDeleteOptions) error {
	if relPath == "." || !fs.ValidPath(relPath) || !filepath.IsLocal(relPath) {
		return ErrUnsafePath
	}
	parent, err := openRelativeDirectory(b.root, path.Dir(relPath))
	if errors.Is(err, fs.ErrNotExist) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	defer parent.Close()

	name := path.Base(relPath)
	info, err := parent.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if opts.IsDir && !info.IsDir() || !opts.IsDir && !info.Mode().IsRegular() {
		return ErrUnsafePath
	}
	if opts.ExpectedInfo != nil && !os.SameFile(info, opts.ExpectedInfo) {
		return ErrDestinationChanged
	}
	if opts.IfMatch != "" && !opts.IsDir {
		if uploadETag(b.workspaceID, relPath, info) != opts.IfMatch {
			return ErrDestinationChanged
		}
	}
	if err := parent.Remove(name); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return ErrNotFound
		}
		if errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST) {
			return errors.Join(ErrDestinationChanged, err)
		}
		return err
	}
	return syncDirectory(parent)
}

func openSharedLocalFolderRoot(root *os.Root, relPath, localIdentity string) (*os.Root, fs.FileInfo, error) {
	folder, err := openRelativeDirectory(root, relPath)
	if err != nil {
		return nil, nil, readPathError(err)
	}
	info, err := folder.Stat(".")
	if err != nil {
		_ = folder.Close()
		return nil, nil, readPathError(err)
	}
	if localIdentity != "" && !matchesLocalInode(localIdentity, localIdentityIn(folder, ".", info)) {
		_ = folder.Close()
		return nil, nil, ErrNotFound
	}
	return folder, info, nil
}
