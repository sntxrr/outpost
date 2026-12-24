package drive

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// s3StorageBackend implements storageBackend over an S3-compatible bucket and
// encapsulates ADR-0021 conditional-write fallback, multipart condition
// probing, and per-key locking through its s3Client.
type s3StorageBackend struct {
	target s3WorkspaceTarget
	client *s3Client
}

func newS3StorageBackend(target s3WorkspaceTarget, client *s3Client) *s3StorageBackend {
	return &s3StorageBackend{target: target, client: client}
}

func (b *s3StorageBackend) Kind() string { return StorageBackendS3 }
func (b *s3StorageBackend) Close() error { return nil }

func (b *s3StorageBackend) Stat(ctx context.Context, relPath string, opts storageStatOptions) (storageEntry, error) {
	if !fs.ValidPath(relPath) || !filepath.IsLocal(relPath) {
		return storageEntry{}, ErrUnsafePath
	}
	if relPath == "." {
		if opts.Kind == "file" {
			return storageEntry{}, ErrNotFound
		}
		return storageEntry{
			RelPath:    ".",
			Name:       ".",
			Kind:       storageEntryFolder,
			ModifiedAt: time.Unix(0, opts.FallbackModifiedNs).UTC(),
		}, nil
	}

	name := path.Base(relPath)
	if opts.Kind == "folder" {
		if opts.VerifyFolderPresence {
			prefix := b.target.objectKey(relPath) + "/"
			page, err := b.client.ListObjectsV2(ctx, prefix, "", 1)
			if err != nil {
				return storageEntry{}, err
			}
			if len(page.Objects) == 0 || !strings.HasPrefix(page.Objects[0].Key, prefix) {
				return storageEntry{}, ErrNotFound
			}
		}
		return storageEntry{
			RelPath:    relPath,
			Name:       name,
			Kind:       storageEntryFolder,
			ModifiedAt: time.Unix(0, opts.FallbackModifiedNs).UTC(),
		}, nil
	}

	meta, err := b.client.HeadObject(ctx, b.target.objectKey(relPath))
	if err == nil {
		if opts.RequireETag && meta.ETag == "" {
			return storageEntry{}, ErrUnavailable
		}
		etag := s3ContentETag(meta)
		writeETag := ""
		if meta.ETag != "" {
			writeETag = etag
		}
		return storageEntry{
			RelPath:     relPath,
			Name:        name,
			Kind:        storageEntryFile,
			Size:        meta.Size,
			ModifiedAt:  meta.LastModified.UTC(),
			Version:     s3Version(meta.Size, meta.LastModified.UTC().UnixNano(), meta.ETag),
			ContentETag: etag,
			WriteETag:   writeETag,
			RawETag:     meta.ETag,
		}, nil
	}
	if opts.Kind == "" && errors.Is(err, ErrNotFound) {
		return b.Stat(ctx, relPath, storageStatOptions{
			Kind:                 "folder",
			FallbackModifiedNs:   opts.FallbackModifiedNs,
			VerifyFolderPresence: true,
		})
	}
	return storageEntry{}, err
}

type s3ImmediateReader struct {
	io.ReadCloser
}

func (s3ImmediateReader) Seek(int64, int) (int64, error) {
	return 0, errors.New("drive: immediate S3 stream is not seekable")
}

func (b *s3StorageBackend) OpenRead(ctx context.Context, relPath string, opts storageReadOptions) (storageReadResult, error) {
	if relPath == "." || !fs.ValidPath(relPath) || !filepath.IsLocal(relPath) {
		return storageReadResult{}, ErrUnsafePath
	}
	name := opts.Name
	if name == "" {
		name = path.Base(relPath)
	}
	key := b.target.objectKey(relPath)
	if opts.Immediate {
		resp, err := b.client.GetObject(ctx, key, s3GetOptions{
			IfMatch: opts.ExpectedRawETag,
		})
		if errors.Is(err, ErrNotFound) {
			return storageReadResult{}, ErrContentChanged
		}
		if err != nil {
			return storageReadResult{}, err
		}
		if opts.ExpectedRawETag != "" && resp.ETag != "" && resp.ETag != opts.ExpectedRawETag {
			_ = resp.Body.Close()
			return storageReadResult{}, ErrContentChanged
		}
		if opts.CheckExpectedSize && resp.ContentLength >= 0 && resp.ContentLength != opts.ExpectedSize {
			_ = resp.Body.Close()
			return storageReadResult{}, ErrContentChanged
		}
		return storageReadResult{
			Content: &Content{
				ID:     opts.ItemID,
				Name:   name,
				Path:   relPath,
				Size:   resp.ContentLength,
				Reader: s3ImmediateReader{ReadCloser: resp.Body},
			},
		}, nil
	}

	meta, err := b.client.HeadObject(ctx, key)
	if err != nil {
		return storageReadResult{}, err
	}
	if opts.RequireETag && meta.ETag == "" {
		return storageReadResult{}, ErrUnavailable
	}
	if opts.ExpectedVersion != "" && s3Version(meta.Size, meta.LastModified.UTC().UnixNano(), meta.ETag) != opts.ExpectedVersion {
		return storageReadResult{}, ErrContentChanged
	}
	if opts.ExpectedRawETag != "" && meta.ETag != opts.ExpectedRawETag {
		return storageReadResult{}, ErrContentChanged
	}
	if opts.CheckExpectedSize && meta.Size != opts.ExpectedSize {
		return storageReadResult{}, ErrContentChanged
	}
	row := sqlcgen.DriveItem{ID: opts.ItemID, Name: name, RelPath: relPath}
	content := makeS3Content(ctx, b.client, b.target, row, meta)
	return storageReadResult{
		Content:   content,
		WriteETag: content.WriteETag,
	}, nil
}

func (b *s3StorageBackend) RequireFolder(ctx context.Context, relPath string) error {
	if relPath == "." {
		return nil
	}
	if !fs.ValidPath(relPath) || !filepath.IsLocal(relPath) {
		return ErrUnsafePath
	}
	page, err := b.client.ListObjectsV2(ctx, b.target.objectKey(relPath+"/"), "", 1)
	if err != nil {
		return err
	}
	if len(page.Objects) == 0 {
		return ErrNotFound
	}
	return nil
}

type s3Child struct {
	name   string
	folder bool
}

// List sibling names to enforce the same case-folded collision rule as local
// storage. The eventual PUT still checks the exact key atomically.
func (b *s3StorageBackend) children(ctx context.Context, parent string, visit func(s3Child) bool) (bool, error) {
	prefix := b.target.listPrefix()
	if parent != "." {
		prefix = b.target.objectKey(parent + "/")
	}
	var found bool
	err := b.client.walkObjects(ctx, prefix, "/", func(page s3ListPage) bool {
		for _, obj := range page.Objects {
			name, ok := strings.CutPrefix(obj.Key, prefix)
			if ok && name != "" && !strings.Contains(name, "/") && visit(s3Child{name: name}) {
				found = true
				return true
			}
		}
		for _, common := range page.CommonPrefixes {
			name, ok := strings.CutPrefix(common, prefix)
			name = strings.TrimSuffix(name, "/")
			if ok && name != "" && !strings.Contains(name, "/") && visit(s3Child{name: name, folder: true}) {
				found = true
				return true
			}
		}
		return false
	})
	return found, err
}

func (b *s3StorageBackend) equivalentChild(ctx context.Context, parent, name, except string) (s3Child, error) {
	var candidates []s3Child
	_, err := b.children(ctx, parent, func(child s3Child) bool {
		if equivalentName(child.name) != equivalentName(name) || child.name == except {
			return false
		}
		candidates = append(candidates, child)
		return false
	})
	if err != nil {
		return s3Child{}, err
	}
	var match s3Child
	for _, child := range candidates {
		if child.folder {
			// Versioned S3-compatible stores (such as iDrive e2) can still
			// return CommonPrefixes for deleted folders that only have delete
			// markers left. Confirm at least one live object exists under it.
			if err := b.RequireFolder(ctx, itemPath(parent, child.name)); errors.Is(err, ErrNotFound) {
				continue
			} else if err != nil {
				return s3Child{}, err
			}
		}
		// Prefer an exact match. Otherwise a different spelling also collides.
		if match.name == "" || child.name == name || (match.name != name && child.name < match.name) {
			match = child
		}
	}
	return match, nil
}

func (b *s3StorageBackend) LookupEquivalentChild(ctx context.Context, parentPath, name, except string) (storageChild, error) {
	child, err := b.equivalentChild(ctx, parentPath, name, except)
	if err != nil || child.name == "" {
		return storageChild{}, err
	}
	kind := storageEntryFile
	if child.folder {
		kind = storageEntryFolder
	}
	return storageChild{Name: child.name, Kind: kind}, nil
}

func (b *s3StorageBackend) CreateFolder(ctx context.Context, parentPath, name string, reuseExisting bool) (storageFolderResult, error) {
	if err := b.RequireFolder(ctx, parentPath); err != nil {
		return storageFolderResult{}, err
	}
	existing, err := b.equivalentChild(ctx, parentPath, name, "")
	if err != nil {
		return storageFolderResult{}, err
	}
	if existing.name != "" {
		if reuseExisting && existing.folder {
			rel := itemPath(parentPath, existing.name)
			// Ensure an explicit 0-byte folder placeholder exists so S3 discovery
			// does not prune the folder if its prefix only contains excluded or
			// transient keys.
			markerKey := b.target.objectKey(rel + "/")
			if _, headErr := b.client.HeadObject(ctx, markerKey); errors.Is(headErr, ErrNotFound) {
				token := uuid.NewString()
				if err := b.client.putObject(ctx, markerKey, nil, 0, "", token, ""); err != nil && !errors.Is(err, errS3Condition) {
					return storageFolderResult{}, err
				}
			} else if headErr != nil {
				return storageFolderResult{}, headErr
			}
			return storageFolderResult{
				Existing: &foundItem{relPath: rel, isDir: true, class: s3Class(rel, true)},
			}, nil
		}
		return storageFolderResult{}, ErrNameTaken
	}
	rel := itemPath(parentPath, name)
	token := uuid.NewString()
	if err := b.client.putObject(ctx, b.target.objectKey(rel+"/"), nil, 0, "", token, ""); err != nil {
		if errors.Is(err, errS3Condition) {
			return storageFolderResult{}, ErrNameTaken
		}
		return storageFolderResult{}, err
	}
	created := s3FolderObservation(rel)
	return storageFolderResult{
		Created:     &created,
		DeleteToken: token,
	}, nil
}

func (b *s3StorageBackend) uploadConflict(ctx context.Context, parent, name string, stale bool) (*UploadConflict, s3ObjectMeta, error) {
	conflict := &UploadConflict{Stale: stale}
	existing, err := b.equivalentChild(ctx, parent, name, "")
	if err != nil || existing.name == "" {
		return conflict, s3ObjectMeta{}, err
	}
	conflict.Name = existing.name
	if existing.folder {
		return conflict, s3ObjectMeta{}, nil
	}
	meta, err := b.client.HeadObject(ctx, b.target.objectKey(itemPath(parent, existing.name)))
	if errors.Is(err, ErrNotFound) {
		return &UploadConflict{Stale: stale}, s3ObjectMeta{}, nil
	}
	if err != nil {
		return conflict, s3ObjectMeta{}, err
	}
	conflict.ETag = s3ContentETag(meta)
	conflict.ModifiedAt = meta.LastModified
	return conflict, meta, nil
}

func (b *s3StorageBackend) exactFileConflict(ctx context.Context, parent, name string, stale bool) (*UploadConflict, s3ObjectMeta, error) {
	meta, err := b.liveFile(ctx, sqlcgen.DriveItem{RelPath: itemPath(parent, name)})
	if err != nil {
		return nil, s3ObjectMeta{}, err
	}
	return &UploadConflict{Stale: stale, Name: name, ETag: s3ContentETag(meta), ModifiedAt: meta.LastModified}, meta, nil
}

func (b *s3StorageBackend) WriteStaged(ctx context.Context, req storageStagedWrite) (storageWriteResult, error) {
	if err := b.RequireFolder(ctx, req.ParentPath); err != nil {
		return storageWriteResult{}, err
	}
	file, err := req.Staging.Open(req.Stage)
	if err != nil {
		return storageWriteResult{}, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return storageWriteResult{}, err
	}

	target := req.Name
	token := uuid.NewString()
	lookup := b.uploadConflict
	if req.ExactName {
		lookup = b.exactFileConflict
	}
	for n := 2; ; n++ {
		replacing := req.IfMatch != ""
		conflict, current, err := lookup(ctx, req.ParentPath, target, replacing)
		if err != nil {
			return storageWriteResult{}, err
		}
		if replacing {
			if current.ETag == "" || conflict.ETag != req.IfMatch {
				return storageWriteResult{}, conflict
			}
			target = conflict.Name
		} else if conflict.Name != "" {
			if !req.KeepBoth {
				return storageWriteResult{}, conflict
			}
			target = numberedUploadName(req.Name, n)
			continue
		}

		rel := itemPath(req.ParentPath, target)
		key := b.target.objectKey(rel)
		err = b.putFile(ctx, key, file, info.Size(), current.ETag, token, "")
		if errors.Is(err, errS3Condition) {
			if req.KeepBoth && !replacing {
				target = numberedUploadName(req.Name, n)
				continue
			}
			latest, _, lookupErr := lookup(ctx, req.ParentPath, target, replacing)
			if lookupErr != nil {
				return storageWriteResult{}, lookupErr
			}
			return storageWriteResult{}, latest
		}
		meta, err := b.verifyWrite(ctx, key, token, info.Size(), err)
		if err != nil {
			return storageWriteResult{Partial: errors.Is(err, ErrPartialMutation)}, err
		}
		found := s3FileObservation(rel, s3Class(rel, false), meta)
		found.contentSHA256 = req.ContentSHA256
		found.noteMetadata = req.NoteProjection
		found.driveContentTags = req.DriveContentTags
		return storageWriteResult{
			Found:     found,
			WriteETag: s3ContentETag(meta),
		}, nil
	}
}

func (b *s3StorageBackend) DeleteEntry(ctx context.Context, relPath string, opts storageDeleteOptions) error {
	if relPath == "." || !fs.ValidPath(relPath) || !filepath.IsLocal(relPath) {
		return ErrUnsafePath
	}
	if opts.IsDir {
		prefix := b.target.objectKey(relPath + "/")
		page, err := b.client.ListObjectsV2(ctx, prefix, "", 2)
		if err != nil {
			return err
		}
		for _, obj := range page.Objects {
			if obj.Key != prefix {
				return ErrDestinationChanged
			}
		}
		if len(page.Objects) == 0 {
			return ErrNotFound
		}
		meta, err := b.client.HeadObject(ctx, prefix)
		if err != nil {
			return err
		}
		if meta.ETag == "" {
			return ErrDestinationChanged
		}
		if opts.MutationToken != "" && meta.Mutation != opts.MutationToken {
			return ErrDestinationChanged
		}
		if opts.IfMatch != "" && s3ContentETag(meta) != opts.IfMatch {
			return ErrDestinationChanged
		}
		if err := b.client.deleteObject(ctx, prefix, meta.ETag); err != nil {
			if errors.Is(err, errS3Condition) {
				return ErrDestinationChanged
			}
			return err
		}
		return nil
	}

	key := b.target.objectKey(relPath)
	meta, err := b.client.HeadObject(ctx, key)
	if err != nil {
		return err
	}
	if meta.ETag == "" {
		return ErrUnavailable
	}
	if opts.MutationToken != "" && meta.Mutation != opts.MutationToken {
		return ErrDestinationChanged
	}
	if opts.IfMatch != "" && s3ContentETag(meta) != opts.IfMatch {
		return ErrDestinationChanged
	}
	if err := b.client.deleteObject(ctx, key, meta.ETag); err != nil {
		if errors.Is(err, errS3Condition) {
			return ErrDestinationChanged
		}
		return err
	}
	return nil
}

func (b *s3StorageBackend) putFile(ctx context.Context, key string, src io.ReaderAt, size int64, match, mutation, contentType string) error {
	client := b.client
	if size > s3MaxPutSize {
		var err error
		if client, err = b.largeUploadClient(ctx); err != nil {
			return err
		}
	}
	return client.putObject(ctx, key, src, size, match, mutation, contentType)
}

// largeUploadClient returns the client for an upload too large for one PUT.
// The write check covers PutObject and DeleteObject, and a provider can honor
// conditions there and ignore them on CompleteMultipartUpload (iDrive e2).
// So the first such upload tests multipart completion, and finding a condition
// ignored puts the assignment's writes on the locked compare.
//
// An upload that starts on the locked compare stays on it: the client returned
// for it no longer follows the assignment's write check, which could otherwise
// send this upload's completion with a condition nothing has tested.
func (b *s3StorageBackend) largeUploadClient(ctx context.Context) (*s3Client, error) {
	if !b.client.fallbackWrites() {
		cleanupEnabled := b.target.permissions != s3Write
		probe := b.target.objectKey(".outpost/multipart-write")
		if cleanupEnabled {
			probe = b.target.objectKey(".outpost/multipart-" + uuid.NewString())
		}
		err := b.client.verifyMultipartConditions(ctx, probe, cleanupEnabled)
		if err == nil {
			return b.client, nil
		}
		if !errors.Is(err, errS3ConditionIgnored) || b.client.mode == nil {
			return nil, err
		}
		b.client.mode.Or(s3NoMultipartConditions)
		if b.client.logger != nil {
			b.client.logger.InfoContext(ctx, "S3 provider ignores conditions on multipart completion; using locked compare-and-write",
				"endpoint", b.target.cfg.Endpoint, "bucket", b.target.cfg.Bucket, "prefix", b.target.prefix,
				"condition_step", "complete_multipart", "condition_problem", "ignored", "condition_status", http.StatusOK)
		}
	}
	locked := *b.client
	locked.mode = new(atomic.Uint32)
	locked.mode.Store(s3NoMultipartConditions)
	return &locked, nil
}

// A transport failure can arrive after S3 committed the body. Our write token
// lets us finish indexing that exact publication without replaying an overwrite.
func (b *s3StorageBackend) verifyWrite(ctx context.Context, key, token string, size int64, writeErr error) (s3ObjectMeta, error) {
	if writeErr != nil || ctx.Err() != nil {
		check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		ctx = check
	}
	meta, err := b.client.HeadObject(ctx, key)
	if err == nil && meta.Mutation == token && meta.ETag != "" && meta.Size == size {
		return meta, nil
	}
	if writeErr != nil {
		return s3ObjectMeta{}, writeErr
	}
	return s3ObjectMeta{}, errors.Join(ErrPartialMutation, err)
}

func (b *s3StorageBackend) liveFile(ctx context.Context, row sqlcgen.DriveItem) (s3ObjectMeta, error) {
	meta, err := b.client.HeadObject(ctx, b.target.objectKey(row.RelPath))
	if err == nil && meta.ETag == "" {
		return s3ObjectMeta{}, ErrUnavailable
	}
	return meta, err
}

func (s *Service) newS3ReadBackend(target s3WorkspaceTarget) *s3StorageBackend {
	return newS3StorageBackend(target, s.newS3Client(target.cfg))
}

func (s *Service) newS3WriteBackend(target s3WorkspaceTarget) *s3StorageBackend {
	return newS3StorageBackend(target, s.s3WriteClient(target))
}
