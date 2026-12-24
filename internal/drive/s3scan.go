package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const s3MissingGrace = 2 * time.Minute

func s3Version(size, modifiedNs int64, etag string) string {
	return fmt.Sprintf("s3:%d:%d:%s", size, modifiedNs, etag)
}

func s3ContentETag(meta s3ObjectMeta) string {
	return contentETag(s3Version(meta.Size, meta.LastModified.UTC().UnixNano(), meta.ETag))
}

func s3ETagHash(etag string) string {
	if etag == "" {
		return ""
	}
	return "etag:" + etag
}

func s3RowETag(row sqlcgen.DriveItem) string {
	if tag, ok := strings.CutPrefix(row.ContentHash, "etag:"); ok {
		return tag
	}
	return ""
}

func (s *Service) scanS3Workspace(ctx context.Context, workspace sqlcgen.ListDriveWorkspacesRow) (scanOutcome, error) {
	workspaceID := workspace.WorkspaceID
	unlock := s.lockWorkspace(workspaceID)
	target, ok := s.resolveS3Target(workspaceID, workspace.StorageSlug)
	if !ok {
		unlock()
		return scanOutcome{retryAt: s.clock.Now(), deferred: true}, nil
	}
	active, err := s.activeS3Job(ctx, s.store.Queries(), workspaceID)
	if err != nil || active {
		s.finishIndexing(workspaceID)
		unlock()
		return scanOutcome{retryAt: s.clock.Now().Add(time.Second), deferred: true}, err
	}
	seq, err := s.prepareS3Scan(ctx, workspaceID, target)
	if err == nil {
		s.unavailable.Delete(workspaceID)
	} else {
		s.finishIndexing(workspaceID)
	}
	unlock()
	if err != nil {
		return scanOutcome{}, err
	}
	started := s.clock.Now().UTC()
	previousPermissions := s.cachedS3Permissions(target)
	verifiedPermissions := s.s3VerifiedPermissions(ctx, target)
	seen, listErr := s.listS3Items(ctx, workspaceID, target)

	unlock = s.lockWorkspace(workspaceID)
	defer unlock()
	current, ok := s.resolveS3Target(workspaceID, workspace.StorageSlug)
	if !ok || current != target {
		return scanOutcome{retryAt: s.clock.Now(), deferred: true}, nil
	}
	// The other bits say how Outpost writes, which no client needs to hear.
	if (previousPermissions^verifiedPermissions)&(s3VerifiedWrite|s3VerifiedDelete) != 0 {
		defer s.signalS3Capabilities(ctx, workspaceID)
	}
	if listErr != nil {
		// Keep the previously indexed tree available for live HEAD and GET
		// even when listing is temporarily unavailable.
		s.finishIndexing(workspaceID)
		return scanOutcome{}, listErr
	}
	q := s.store.Queries()
	active, err = s.activeS3Job(ctx, q, workspaceID)
	if err != nil || active {
		s.finishIndexing(workspaceID)
		return scanOutcome{retryAt: s.clock.Now().Add(time.Second), deferred: true}, err
	}
	latest, err := q.GetWorkspaceLatestSeq(ctx, workspaceID)
	if err != nil {
		s.finishIndexing(workspaceID)
		return scanOutcome{}, err
	}
	if latest != seq {
		// A concurrent read-through or rebind may have observed newer
		// storage state than this listing. Discard the snapshot and retry.
		return scanOutcome{retryAt: s.clock.Now().Add(time.Second), deferred: true}, nil
	}
	seen = s.ensureS3Notes(ctx, workspaceID, target, seen, verifiedPermissions&s3VerifiedWrite != 0)
	seen, err = s.reconcileFailedS3Copies(ctx, workspaceID, target, seen)
	if err != nil {
		s.finishIndexing(workspaceID)
		return scanOutcome{}, err
	}
	rows, err := q.ListDriveIndex(ctx, workspaceID)
	if err != nil {
		s.finishIndexing(workspaceID)
		return scanOutcome{}, err
	}
	outcome, err := s.reconcileItems(ctx, workspaceID, rows, seen, nil, started, s.clock.Now().UTC(), s3MissingGrace)
	s.finishIndexing(workspaceID)
	if err == nil {
		if s.noteMetadataEnabled {
			outcome.s3NoteTarget = &target
		}
		err = s.queueS3Retention(ctx, workspaceID, target)
	}
	return outcome, err
}

// The caller holds the Workspace lock and has validated the scan snapshot.
// Provisioning holds that lock through the conditional write so an assignment
// change or a user mutation cannot race publication of the new folder.
func (s *Service) ensureS3Notes(ctx context.Context, workspaceID string, target s3WorkspaceTarget, seen []foundItem, writable bool) []foundItem {
	location := "s3://" + target.cfg.Bucket + "/" + target.objectKey(notesRoot+"/")
	for _, item := range seen {
		if item.relPath == notesRoot {
			var err error
			if !item.isDir {
				err = ErrNameTaken
			}
			s.recordNotesAvailability(workspaceID, location, err)
			return seen
		}
	}
	if !writable {
		s.recordNotesAvailability(workspaceID, location, ErrReadOnly)
		return seen
	}
	res, err := s.newS3WriteBackend(target).CreateFolder(ctx, ".", notesRoot, false)
	s.recordNotesAvailability(workspaceID, location, err)
	if err != nil {
		return seen
	}
	created := *res.Created
	serverAttr := ServerWriteAttribution()
	created.attribution = &serverAttr
	return append(seen, created)
}

// prepareS3Scan validates the binding and captures the index sequence under the
// Workspace lock before fetching the listing.
func (s *Service) prepareS3Scan(ctx context.Context, workspaceID string, target s3WorkspaceTarget) (int64, error) {
	binding := target.binding()
	indexed, err := s.store.Queries().GetDriveStorageBinding(ctx, workspaceID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, err
	}
	if err != nil || !sameStorageDirectory(indexed, binding) {
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.GetDriveStorageSlug(ctx, workspaceID); err != nil {
				return err
			}
			if err := s.invalidateReboundIndexTx(ctx, q, workspaceID); err != nil {
				return err
			}
			return rememberStorageBinding(ctx, q, workspaceID, binding)
		})
		if err != nil {
			return 0, err
		}
	}
	return s.store.Queries().GetWorkspaceLatestSeq(ctx, workspaceID)
}

func (s *Service) listS3Items(ctx context.Context, workspaceID string, target s3WorkspaceTarget) ([]foundItem, error) {
	client := s.newS3Client(target.cfg)
	listPrefix := target.listPrefix()
	var objects []s3Object
	var token string
	tokens := make(map[string]struct{})
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		page, err := client.ListObjectsV2(ctx, listPrefix, token, 1000)
		if err != nil {
			return nil, err
		}
		objects = append(objects, page.Objects...)
		if !page.IsTruncated {
			break
		}
		token = page.NextContinuationToken
		_, repeated := tokens[token]
		if token == "" || repeated {
			return nil, fmt.Errorf("%w: invalid S3 continuation token", ErrUnavailable)
		}
		tokens[token] = struct{}{}
	}

	return s.buildS3Discovery(ctx, workspaceID, listPrefix, objects), nil
}

func (s *Service) buildS3Discovery(ctx context.Context, workspaceID, listPrefix string, objects []s3Object) []foundItem {
	folders := make(map[string]foundItem)
	files := make(map[string]foundItem)

	for _, obj := range objects {
		rel, ok := strings.CutPrefix(obj.Key, listPrefix)
		if !ok || rel == "" {
			continue
		}
		trailingSlash := strings.HasSuffix(rel, "/")
		if trailingSlash {
			if obj.Size != 0 {
				// Non-zero-byte trailing-slash keys are not standard folder placeholders.
				continue
			}
			rel = strings.TrimSuffix(rel, "/")
			if rel == "" {
				continue
			}
		}
		if !utf8.ValidString(rel) {
			continue
		}
		parts := strings.Split(rel, "/")
		valid := true
		for _, part := range parts {
			if part == "" || part == "." || part == ".." || strings.ContainsRune(part, 0) {
				valid = false
				break
			}
		}
		if !valid {
			continue
		}

		// Classify incrementally from root so external_tool / hidden inherit properly
		// and protected / transient subtrees are excluded completely.
		inherited := visible
		excluded := false
		for i := 0; i < len(parts)-1; i++ {
			segClass := classify(parts[i], true, inherited)
			if segClass == protected || segClass == transient {
				excluded = true
				break
			}
			inherited = segClass
		}
		if excluded {
			continue
		}
		leafClass := classify(parts[len(parts)-1], trailingSlash, inherited)
		if leafClass == protected || leafClass == transient {
			continue
		}

		// Infer ancestor folders.
		curClass := visible
		curPath := ""
		for i := 0; i < len(parts)-1; i++ {
			if curPath == "" {
				curPath = parts[i]
			} else {
				curPath = curPath + "/" + parts[i]
			}
			curClass = classify(parts[i], true, curClass)
			if _, exists := folders[curPath]; !exists {
				folders[curPath] = foundItem{
					relPath: curPath,
					isDir:   true,
					class:   curClass,
				}
			}
		}

		if trailingSlash {
			folders[rel] = foundItem{
				relPath:        rel,
				isDir:          true,
				explicitFolder: true,
				class:          leafClass,
			}
		} else {
			// Listings may carry fractional seconds. HeadObject's HTTP
			// Last-Modified header only represents whole seconds.
			modNs := obj.LastModified.Truncate(time.Second).UnixNano()
			files[rel] = foundItem{
				relPath:       rel,
				isDir:         false,
				sizeBytes:     obj.Size,
				modifiedNs:    modNs,
				etag:          obj.ETag,
				contentHash:   s3ETagHash(obj.ETag),
				remoteVersion: s3Version(obj.Size, modNs, obj.ETag),
				class:         leafClass,
			}
		}
	}

	seen := make([]foundItem, 0, len(folders)+len(files))
	for _, folder := range folders {
		seen = append(seen, folder)
	}
	for rel, file := range files {
		if _, isFolder := folders[rel]; isFolder {
			if s.logger != nil {
				s.logger.WarnContext(ctx, "S3 object collides with folder prefix; skipping file key",
					"workspace_id", workspaceID)
			}
			continue
		}
		seen = append(seen, file)
	}

	// Sort parent folders before their children, folders before files, then lexicographically.
	slices.SortFunc(seen, func(a, b foundItem) int {
		da, db := strings.Count(a.relPath, "/"), strings.Count(b.relPath, "/")
		if da != db {
			return da - db
		}
		if a.isDir != b.isDir {
			if a.isDir {
				return -1
			}
			return 1
		}
		return strings.Compare(a.relPath, b.relPath)
	})
	return seen
}

func (s *Service) resolveS3WorkspaceForRead(ctx context.Context, workspaceID string) (s3WorkspaceTarget, bool, error) {
	wsRow, err := s.store.Queries().GetWorkspaceStorage(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return s3WorkspaceTarget{}, false, ErrNotFound
	}
	if err != nil {
		return s3WorkspaceTarget{}, false, err
	}
	slug := wsRow.StorageSlug
	if target, isS3, decided := s.resolveS3TargetCached(workspaceID, slug); decided {
		return target, isS3, nil
	}
	if wsRow.LocalRootOverride != "" {
		return s3WorkspaceTarget{}, false, nil
	}
	if target, ok, err := s.loadWorkspaceS3OverrideFromDB(ctx, workspaceID); err != nil || ok {
		return target, ok, err
	}
	if s.defaultBackend == StorageBackendS3 {
		return s3WorkspaceTarget{
			cfg:    s.defaultS3,
			prefix: config.S3WorkspacePrefix(s.defaultS3.Prefix, slug),
			source: config.SourceDefault,
		}, true, nil
	}
	return s3WorkspaceTarget{}, false, nil
}

func (s *Service) reconcileS3ReadStat(ctx context.Context, workspaceID string, row sqlcgen.DriveItem, entry storageEntry, err error) sqlcgen.DriveItem {
	if errors.Is(err, ErrNotFound) {
		s.recordReadThroughMissing(ctx, workspaceID, row)
		return row
	}
	if err != nil {
		return row
	}
	return s.reconcileS3ReadMeta(ctx, workspaceID, row, s3ObjectMeta{
		Size: entry.Size, LastModified: entry.ModifiedAt, ETag: entry.RawETag,
	})
}

func (s *Service) reconcileS3ReadContent(ctx context.Context, workspaceID string, row sqlcgen.DriveItem, content *Content, err error) sqlcgen.DriveItem {
	if errors.Is(err, ErrNotFound) {
		s.recordReadThroughMissing(ctx, workspaceID, row)
		return row
	}
	if err != nil || content == nil {
		return row
	}
	return s.reconcileS3ReadMeta(ctx, workspaceID, row, s3ObjectMeta{
		Size: content.Size, LastModified: content.ModifiedAt, ETag: content.thumbnailS3Tag,
	})
}

func (s *Service) reconcileS3ReadMeta(ctx context.Context, workspaceID string, row sqlcgen.DriveItem, meta s3ObjectMeta) sqlcgen.DriveItem {
	modNs := meta.LastModified.UTC().UnixNano()
	version := s3Version(meta.Size, modNs, meta.ETag)
	if row.SizeBytes != meta.Size || row.ModifiedNs != modNs || s3RowETag(row) != meta.ETag || row.LocalVersion != version {
		return s.recordReadThroughUpdated(ctx, workspaceID, row, meta, modNs, version)
	}
	return row
}

func (s *Service) recordReadThroughMissing(ctx context.Context, workspaceID string, row sqlcgen.DriveItem) {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	if active, err := s.activeS3Job(ctx, s.store.Queries(), workspaceID); err != nil || active {
		return
	}
	now := s.clock.Now().UTC().UnixNano()
	var change wsync.Change
	var changed bool
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cur, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: row.RelPath})
		if err != nil || cur.ID != row.ID || cur.LocalVersion != row.LocalVersion || cur.MissingSince != 0 {
			return nil
		}
		if err := q.MarkDriveItemMissing(ctx, sqlcgen.MarkDriveItemMissingParams{
			WorkspaceID: workspaceID, ID: row.ID, MissingSince: now,
		}); err != nil {
			return err
		}
		change, err = s.appendChange(ctx, q, workspaceID, row.ID, row.ParentID, wsync.OpDelete)
		if err == nil {
			changed = true
		}
		return err
	})
	if err == nil && changed {
		s.sync.NotifyChange(change)
	}
}

func (s *Service) recordReadThroughUpdated(ctx context.Context, workspaceID string, row sqlcgen.DriveItem, meta s3ObjectMeta, modNs int64, version string) sqlcgen.DriveItem {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	var change wsync.Change
	var changed bool
	updatedRow := row
	updatedRow.SizeBytes = meta.Size
	updatedRow.ModifiedNs = modNs
	updatedRow.ContentHash = s3ETagHash(meta.ETag)
	updatedRow.LocalVersion = version
	updatedRow.ContentSha256 = sql.NullString{}
	updatedRow.LastModifiedDeviceName = sql.NullString{}
	updatedRow.LastModifiedSource = sql.NullString{String: ModifiedSourceExternal, Valid: true}
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cur, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: row.RelPath})
		if err != nil || cur.ID != row.ID || cur.LocalVersion != row.LocalVersion || cur.MissingSince != 0 {
			return nil
		}
		if _, err := q.RelocateDriveItem(ctx, sqlcgen.RelocateDriveItemParams{
			RelPath: cur.RelPath, ParentID: cur.ParentID, Name: cur.Name,
			SizeBytes: meta.Size, ModifiedNs: modNs, Classification: cur.Classification,
			WorkspaceID: workspaceID, ID: cur.ID,
		}); err != nil {
			return err
		}
		found := s3FileObservation(cur.RelPath, cur.Classification, meta)
		found.localID = cur.LocalIdentity
		found.modifiedNs = modNs
		found.remoteVersion = version
		found.contentHash = s3ETagHash(meta.ETag)
		obs, err := applyDriveObservation(ctx, q, workspaceID, cur.ID, found, &cur, ExternalWriteAttribution(), false)
		if err != nil {
			return err
		}
		updatedRow.ContentSha256 = obs.contentSHA256
		updatedRow.LastModifiedDeviceName = obs.lastModifiedDeviceName
		updatedRow.LastModifiedSource = obs.lastModifiedSource
		if s3RowETag(cur) != meta.ETag {
			if err := s.syncDriveFTSTx(ctx, q, workspaceID, cur.ID, cur.Name, cur.RelPath, cur.Kind, cur.Classification, false, false); err != nil {
				return err
			}
			if s.driveTagsEnabled && cur.Kind == "file" && IsMarkdownName(cur.Name) && (meta.Size == 0 || meta.Size > maxIndexedNoteBytes) {
				standalone, checkErr := isStandaloneDriveMarkdownRowTx(ctx, q, cur)
				if checkErr != nil {
					return checkErr
				}
				if standalone {
					if _, err := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, cur.ID, DriveTagSourceContent, nil, db.FormatTime(s.clock.Now())); err != nil {
						return err
					}
				}
			}
		}
		change, err = s.appendChange(ctx, q, workspaceID, cur.ID, cur.ParentID, wsync.OpUpsert)
		if err == nil {
			changed = true
		}
		return err
	})
	if err == nil && changed {
		s.sync.NotifyChange(change)
	}
	return updatedRow
}

func makeS3Content(ctx context.Context, client *s3Client, target s3WorkspaceTarget, row sqlcgen.DriveItem, meta s3ObjectMeta) *Content {
	etag := s3ContentETag(meta)
	writeETag := ""
	if meta.ETag != "" {
		writeETag = etag
	}
	return &Content{
		ID: row.ID, Name: row.Name, Path: row.RelPath, Size: meta.Size,
		ModifiedAt: meta.LastModified, ETag: etag, WriteETag: writeETag,
		thumbnailOrigin: target.bindingKey(), thumbnailS3Tag: meta.ETag,
		Reader: newS3ContentReader(ctx, client, target.objectKey(row.RelPath), meta),
	}
}

// s3ContentReader streams S3 object bytes on demand via GetObject with Range
// passthrough and If-Match version pinning.
type s3ContentReader struct {
	ctx       context.Context
	client    *s3Client
	key       string
	size      int64
	rawETag   string
	offset    int64
	body      io.ReadCloser
	bodyEnd   int64 // Exclusive end offset of the current body stream (-1 if open-ended).
	hintValid bool
	hintStart int64
	hintEnd   int64
	verified  bool
}

func newS3ContentReader(ctx context.Context, client *s3Client, key string, meta s3ObjectMeta) *s3ContentReader {
	return &s3ContentReader{
		ctx:     ctx,
		client:  client,
		key:     key,
		size:    meta.Size,
		rawETag: meta.ETag,
		bodyEnd: -1,
	}
}

// SetRangeHint passes a known single-range interval so S3 receives an exact
// bounded Range header instead of an open-ended suffix stream.
func (r *s3ContentReader) SetRangeHint(start, end int64) {
	if start >= 0 && end >= start && end < r.size {
		r.hintValid = true
		r.hintStart = start
		r.hintEnd = end
	}
}

func (r *s3ContentReader) Read(p []byte) (int, error) {
	if r.size == 0 {
		if !r.verified {
			r.verified = true
			meta, err := r.client.HeadObject(r.ctx, r.key)
			if errors.Is(err, ErrNotFound) || (err == nil && (meta.Size != 0 || (r.rawETag != "" && meta.ETag != r.rawETag))) {
				return 0, ErrContentChanged
			}
			if err != nil {
				return 0, err
			}
		}
		return 0, io.EOF
	}
	if r.offset >= r.size {
		return 0, io.EOF
	}
	if r.body == nil {
		if err := r.openStream(); err != nil {
			return 0, err
		}
	}
	n, err := r.body.Read(p)
	r.offset += int64(n)
	if err == io.EOF {
		r.closeBody()
		if r.bodyEnd >= 0 && r.offset < r.bodyEnd {
			return n, io.ErrUnexpectedEOF
		}
	}
	return n, err
}

func (r *s3ContentReader) openStream() error {
	var rangeHeader string
	expectedEnd := r.size
	if r.hintValid && r.offset == r.hintStart {
		rangeHeader = fmt.Sprintf("bytes=%d-%d", r.hintStart, r.hintEnd)
		expectedEnd = r.hintEnd + 1
	} else if r.offset > 0 {
		rangeHeader = fmt.Sprintf("bytes=%d-", r.offset)
	}
	resp, err := r.client.GetObject(r.ctx, r.key, s3GetOptions{
		Range:   rangeHeader,
		IfMatch: r.rawETag,
	})
	if errors.Is(err, ErrNotFound) {
		return ErrContentChanged
	}
	if err != nil {
		return err
	}
	if r.rawETag != "" && resp.ETag != "" && resp.ETag != r.rawETag {
		resp.Body.Close()
		return ErrContentChanged
	}
	if rangeHeader != "" && resp.StatusCode == http.StatusOK && r.offset > 0 {
		// Graceful fallback if an S3 endpoint ignored Range and returned the full object.
		if _, err := io.CopyN(io.Discard, resp.Body, r.offset); err != nil {
			resp.Body.Close()
			return err
		}
	}
	r.body = resp.Body
	r.bodyEnd = expectedEnd
	r.verified = true
	return nil
}

func (r *s3ContentReader) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		return 0, errors.New("drive: negative ReadAt offset")
	}
	if len(p) == 0 {
		return 0, nil
	}
	if off >= r.size {
		return 0, io.EOF
	}
	end := min(off+int64(len(p))-1, r.size-1)
	resp, err := r.client.GetObject(r.ctx, r.key, s3GetOptions{
		Range:   fmt.Sprintf("bytes=%d-%d", off, end),
		IfMatch: r.rawETag,
	})
	if errors.Is(err, ErrNotFound) {
		return 0, ErrContentChanged
	}
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if r.rawETag != "" && resp.ETag != "" && resp.ETag != r.rawETag {
		return 0, ErrContentChanged
	}
	if resp.StatusCode == http.StatusOK && off > 0 {
		if _, err := io.CopyN(io.Discard, resp.Body, off); err != nil {
			return 0, err
		}
	}
	want := int(end - off + 1)
	n, err := io.ReadFull(resp.Body, p[:want])
	if err != nil {
		return n, err
	}
	if want < len(p) {
		return n, io.EOF
	}
	return n, nil
}

func (r *s3ContentReader) Seek(offset int64, whence int) (int64, error) {
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = r.offset + offset
	case io.SeekEnd:
		next = r.size + offset
	default:
		return 0, errors.New("drive: invalid seek whence")
	}
	if next < 0 {
		return 0, errors.New("drive: negative seek offset")
	}
	if next != r.offset {
		r.closeBody()
		r.offset = next
	}
	return r.offset, nil
}

func (r *s3ContentReader) Close() error {
	return r.closeBody()
}

func (r *s3ContentReader) closeBody() error {
	if r.body == nil {
		return nil
	}
	err := r.body.Close()
	r.body = nil
	r.bodyEnd = -1
	return err
}

// ParseSingleByteRange parses a single HTTP Range header of the form "bytes=..."
// against totalSize so S3 streaming can request exact bounded byte ranges.
func ParseSingleByteRange(header string, totalSize int64) (start, end int64, ok bool) {
	if totalSize <= 0 {
		return 0, 0, false
	}
	spec, found := strings.CutPrefix(strings.TrimSpace(header), "bytes=")
	if !found || strings.Contains(spec, ",") {
		return 0, 0, false
	}
	left, right, found := strings.Cut(strings.TrimSpace(spec), "-")
	if !found {
		return 0, 0, false
	}
	left, right = strings.TrimSpace(left), strings.TrimSpace(right)
	if left == "" {
		suffix, err := strconv.ParseInt(right, 10, 64)
		if err != nil || suffix <= 0 {
			return 0, 0, false
		}
		if suffix >= totalSize {
			return 0, totalSize - 1, true
		}
		return totalSize - suffix, totalSize - 1, true
	}
	s, err := strconv.ParseInt(left, 10, 64)
	if err != nil || s < 0 || s >= totalSize {
		return 0, 0, false
	}
	if right == "" {
		return s, totalSize - 1, true
	}
	e, err := strconv.ParseInt(right, 10, 64)
	if err != nil || e < s {
		return 0, 0, false
	}
	if e >= totalSize {
		e = totalSize - 1
	}
	return s, e, true
}

// Ensure compile-time check that *s3ContentReader satisfies io.ReadSeekCloser.
var _ io.ReadSeekCloser = (*s3ContentReader)(nil)
