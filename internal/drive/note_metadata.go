package drive

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Limit indexing work independently of the 10 MiB editor buffer.
const maxIndexedNoteBytes = 2 << 20

type NoteTag struct {
	Path  string `json:"path" doc:"Normalized tag path without a leading hash."`
	Count int    `json:"count" doc:"Distinct Notes with this tag or one of its descendants."`
}

type NoteTagList struct {
	pagination.Page[NoteTag]
}

func detectNoteMetadata(ctx context.Context, store *db.Store) bool {
	var name string
	return store.Reader().QueryRowContext(ctx,
		`SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'indexed_note_metadata'`).Scan(&name) == nil
}

func detectNotePreview(ctx context.Context, store *db.Store) bool {
	var n int
	return store.Reader().QueryRowContext(ctx,
		`SELECT count(*) FROM pragma_table_info('note_metadata') WHERE name = 'preview_markdown'`).Scan(&n) == nil && n > 0
}

type NoteTagListOptions struct {
	Sort   string
	Cursor string
	Limit  int
}

func (s *Service) ListNoteTags(ctx context.Context, workspaceID string, opts NoteTagListOptions) (NoteTagList, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteTagList{}, err
	}
	limit, err := pagination.NormalizeLimit(opts.Limit)
	if err != nil {
		return NoteTagList{}, err
	}
	sortBy := opts.Sort
	if sortBy == "" {
		sortBy = "name"
	}
	var (
		rows    *sql.Rows
		keyFunc func(NoteTag) pagination.Cursor
	)
	switch sortBy {
	case "name":
		scope := workspaceID + ":note_tags"
		var after string
		if opts.Cursor != "" {
			key, err := pagination.DecodeCursor(opts.Cursor)
			if err != nil || key.Timestamp != scope || key.ID == "" {
				return NoteTagList{}, pagination.ErrInvalidCursor
			}
			after = key.ID
		}
		rows, err = s.store.Reader().QueryContext(ctx, `
			SELECT tag.path, count(*)
			FROM note_tag_paths AS tag
			JOIN indexed_note_metadata AS meta ON meta.workspace_id = tag.workspace_id AND meta.item_id = tag.item_id
			WHERE tag.workspace_id = ? AND tag.path > ?
			GROUP BY tag.path ORDER BY tag.path LIMIT ?`, workspaceID, after, limit+1)
		keyFunc = func(tag NoteTag) pagination.Cursor {
			return pagination.Cursor{Timestamp: scope, ID: tag.Path}
		}
	case "count":
		scopePrefix := workspaceID + ":note_tags:count:"
		var (
			hasCursor  int
			afterCount int
			afterPath  string
		)
		if opts.Cursor != "" {
			key, err := pagination.DecodeCursor(opts.Cursor)
			if err != nil || key.ID == "" {
				return NoteTagList{}, pagination.ErrInvalidCursor
			}
			countText, ok := strings.CutPrefix(key.Timestamp, scopePrefix)
			if !ok {
				return NoteTagList{}, pagination.ErrInvalidCursor
			}
			count, parseErr := strconv.Atoi(countText)
			if parseErr != nil || count <= 0 {
				return NoteTagList{}, pagination.ErrInvalidCursor
			}
			hasCursor = 1
			afterCount = count
			afterPath = key.ID
		}
		rows, err = s.store.Reader().QueryContext(ctx, `
			WITH tag_counts AS (
				SELECT tag.path AS path, count(*) AS cnt
				FROM note_tag_paths AS tag
				JOIN indexed_note_metadata AS meta ON meta.workspace_id = tag.workspace_id AND meta.item_id = tag.item_id
				WHERE tag.workspace_id = ?
				GROUP BY tag.path
			)
			SELECT path, cnt
			FROM tag_counts
			WHERE (? = 0 OR cnt < ? OR (cnt = ? AND path > ?))
			ORDER BY cnt DESC, path ASC
			LIMIT ?`, workspaceID, hasCursor, afterCount, afterCount, afterPath, limit+1)
		keyFunc = func(tag NoteTag) pagination.Cursor {
			return pagination.Cursor{Timestamp: scopePrefix + strconv.Itoa(tag.Count), ID: tag.Path}
		}
	default:
		return NoteTagList{}, ErrInvalidSearch
	}
	if err != nil {
		return NoteTagList{}, err
	}
	defer rows.Close()
	tags := make([]NoteTag, 0, limit+1)
	for rows.Next() {
		var tag NoteTag
		if err := rows.Scan(&tag.Path, &tag.Count); err != nil {
			return NoteTagList{}, err
		}
		tags = append(tags, tag)
	}
	if err := rows.Err(); err != nil {
		return NoteTagList{}, err
	}
	page, err := pagination.BuildPage(tags, limit, keyFunc)
	return NoteTagList{Page: page}, err
}

func (s *Service) GetNoteMetadata(ctx context.Context, workspaceID, itemID string) (notemeta.Metadata, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return notemeta.Metadata{}, err
	}
	var meta notemeta.Metadata
	var headings, tags, aliases []byte
	err := s.store.Reader().QueryRowContext(ctx, `
		SELECT title, headings, tags, aliases FROM indexed_note_metadata
		WHERE workspace_id = ? AND item_id = ?`, workspaceID, itemID).Scan(&meta.Title, &headings, &tags, &aliases)
	if errors.Is(err, sql.ErrNoRows) {
		return notemeta.Metadata{}, ErrNotFound
	}
	if err != nil {
		return notemeta.Metadata{}, err
	}
	err = errors.Join(json.Unmarshal(headings, &meta.Headings), json.Unmarshal(tags, &meta.Tags), json.Unmarshal(aliases, &meta.Aliases))
	return meta, err
}

// writeNoteMetadataTx is the write seam for projections of parsed Notes.
// A read can publish only while the observed content version is still current.
func (s *Service) writeNoteMetadataTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, version string, projection noteProjection) (bool, bool, error) {
	return s.writeNoteMetadataTxWithForce(ctx, q, workspaceID, itemID, version, projection, false)
}

func (s *Service) writeNoteMetadataTxWithForce(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, version string, projection noteProjection, forceSearch bool) (bool, bool, error) {
	headings, err := json.Marshal(projection.Headings)
	if err != nil {
		return false, false, err
	}
	tags, err := json.Marshal(projection.Tags)
	if err != nil {
		return false, false, err
	}
	aliases, err := json.Marshal(projection.Aliases)
	if err != nil {
		return false, false, err
	}
	var result sql.Result
	if s.notePreviewEnabled {
		result, err = q.DB().ExecContext(ctx, `
			INSERT INTO note_metadata (workspace_id, item_id, content_version, title, headings, tags, aliases, preview_markdown)
			SELECT workspace_id, item_id, content_version, ?, ?, ?, ?, ?
			FROM eligible_notes WHERE workspace_id = ? AND item_id = ? AND content_version = ?
			ON CONFLICT (workspace_id, item_id) DO UPDATE SET
			  content_version = excluded.content_version, title = excluded.title, headings = excluded.headings,
			  tags = excluded.tags, aliases = excluded.aliases, preview_markdown = excluded.preview_markdown
			WHERE note_metadata.content_version <> excluded.content_version OR note_metadata.preview_markdown IS NULL`,
			projection.Title, string(headings), string(tags), string(aliases), projection.previewMarkdown, workspaceID, itemID, version)
	} else {
		result, err = q.DB().ExecContext(ctx, `
			INSERT INTO note_metadata (workspace_id, item_id, content_version, title, headings, tags, aliases)
			SELECT workspace_id, item_id, content_version, ?, ?, ?, ?
			FROM eligible_notes WHERE workspace_id = ? AND item_id = ? AND content_version = ?
			ON CONFLICT (workspace_id, item_id) DO UPDATE SET
			  content_version = excluded.content_version, title = excluded.title, headings = excluded.headings,
			  tags = excluded.tags, aliases = excluded.aliases
			WHERE note_metadata.content_version <> excluded.content_version`,
			projection.Title, string(headings), string(tags), string(aliases), workspaceID, itemID, version)
	}
	if err != nil {
		return false, false, err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return false, false, err
	}
	var searchWritten, linksWritten, embeddingDirty bool
	if s.noteSearchEnabled {
		searchWritten, err = writeNoteSearchTx(ctx, q, workspaceID, itemID, version, projection, n > 0 || forceSearch, s.notePropertiesEnabled)
		if err != nil {
			return false, false, err
		}
		if searchWritten {
			embeddingDirty, err = s.markNoteEmbeddingDirtyTx(ctx, q.DB(), workspaceID, itemID)
			if err != nil {
				return false, false, err
			}
		}
	}
	if s.noteLinksEnabled {
		linksWritten, err = writeNoteReferencesTx(ctx, q, workspaceID, itemID, version, projection.references)
		if err != nil {
			return false, false, err
		}
	}
	if n == 0 {
		return searchWritten || linksWritten, embeddingDirty, nil
	}
	if err := q.DeleteNoteTagPaths(ctx, sqlcgen.DeleteNoteTagPathsParams{WorkspaceID: workspaceID, ItemID: itemID}); err != nil {
		return false, false, err
	}
	// Generate each ancestor once per note, even when several tags share it.
	_, err = q.DB().ExecContext(ctx, `
		WITH RECURSIVE prefixes(tag, next, prefix) AS (
		  SELECT value, value || '/', '' FROM json_each(?)
		  UNION ALL
		  SELECT tag, substr(next, instr(next, '/') + 1),
		         prefix || substr(next, 1, instr(next, '/') - 1) || '/'
		  FROM prefixes WHERE next <> ''
		)
		INSERT INTO note_tag_paths (workspace_id, item_id, path)
		SELECT DISTINCT ?, ?, rtrim(prefix, '/') FROM prefixes WHERE prefix <> ''`,
		string(tags), workspaceID, itemID)
	return err == nil, err == nil && embeddingDirty, err
}

func readLocalNoteMetadata(root *os.Root, row sqlcgen.DriveItem, options noteProjectionOptions) (noteProjection, error) {
	file, info, err := openIndexedFile(root, row)
	if err != nil {
		return noteProjection{}, err
	}
	defer file.Close()
	version := selfWriteFingerprint(info)
	if version != row.LocalVersion {
		return noteProjection{}, ErrSourceChanged
	}
	return readNoteMetadata(&contentReader{
		section: io.NewSectionReader(file, 0, info.Size()), file: file, version: version,
	}, info.Size(), options)
}

func readNoteMetadata(reader io.Reader, size int64, options noteProjectionOptions) (noteProjection, error) {
	if size > maxIndexedNoteBytes {
		projection := parseNoteProjection(nil, options)
		if options.preview {
			raw, err := io.ReadAll(io.LimitReader(reader, notePreviewBytes))
			if err != nil {
				return noteProjection{}, err
			}
			projection.previewMarkdown = validUTF8Prefix(raw)
		}
		return projection, nil
	}
	source, err := io.ReadAll(io.LimitReader(reader, maxIndexedNoteBytes+1))
	if err != nil {
		return noteProjection{}, err
	}
	if int64(len(source)) != size {
		return noteProjection{}, ErrSourceChanged
	}
	if !utf8.Valid(source) {
		source = nil
	}
	return parseNoteProjection(source, options), nil
}

func (s *Service) refreshLocalNoteMetadata(ctx context.Context, root *os.Root, workspaceID string) error {
	return s.refreshNoteMetadata(ctx, workspaceID, nil, func(row sqlcgen.DriveItem) (noteProjection, error) {
		return readLocalNoteMetadata(root, row, s.noteProjectionOptions())
	})
}

// refreshNoteMetadata backfills old instances and refreshes externally edited
// or newly eligible notes in bounded transactions. Local callers already
// hold the Workspace lock. S3 acquires it only to publish a parsed batch.
func (s *Service) refreshNoteMetadata(ctx context.Context, workspaceID string, target *s3WorkspaceTarget, read func(sqlcgen.DriveItem) (noteProjection, error)) error {
	if !s.noteMetadataEnabled {
		return nil
	}
	var afterID, bindingPath string
	if target != nil {
		bindingPath = target.binding().LocalRootPath
	}
	for {
		rows, err := s.listUnindexedNoteProjections(ctx, sqlcgen.ListUnindexedNoteMetadataParams{
			WorkspaceID: workspaceID, AfterID: afterID, S3BindingPath: bindingPath, PageSize: indexBatchSize,
		})
		if err != nil || len(rows) == 0 {
			return err
		}
		// Keep only the small parsed payloads for a batch, not the source bytes.
		updates := make([]noteMetadataUpdate, 0, len(rows))
		refCount := 0
		for _, row := range rows {
			afterID = row.DriveItem.ID
			if err := ctx.Err(); err != nil {
				return err
			}
			meta, err := read(row.DriveItem)
			if err != nil {
				if !errors.Is(err, ErrSourceChanged) && !errors.Is(err, ErrNotFound) &&
					!errors.Is(err, ErrNoteTooLarge) && !errors.Is(err, ErrInvalidUTF8) {
					s.logger.WarnContext(ctx, "could not read Note metadata", "workspace_id", workspaceID, "item_id", row.DriveItem.ID, scanErrorAttr(err))
				}
				continue // Retry this version on the next scan.
			}
			updates = append(updates, noteMetadataUpdate{id: row.DriveItem.ID, version: row.ContentVersion, meta: meta})
			refCount += len(meta.references)
			if refCount >= 4096 {
				break
			}
		}
		if len(updates) > 0 {
			current, err := s.commitNoteMetadataBatch(ctx, workspaceID, target, updates)
			if err != nil || !current {
				return err
			}
		}
	}
}

// The link migration follows the search migration. Select the backfill query
// for the installed schema so an existing index never prevents the other
// projection from being populated.
func (s *Service) listUnindexedNoteProjections(ctx context.Context, params sqlcgen.ListUnindexedNoteMetadataParams) ([]sqlcgen.ListUnindexedNoteMetadataRow, error) {
	q := s.store.Queries()
	if s.notePreviewEnabled {
		rows, err := q.ListUnindexedNoteProjectionsWithPreview(ctx, sqlcgen.ListUnindexedNoteProjectionsWithPreviewParams(params))
		if err != nil {
			return nil, err
		}
		out := make([]sqlcgen.ListUnindexedNoteMetadataRow, len(rows))
		for i, row := range rows {
			out[i] = sqlcgen.ListUnindexedNoteMetadataRow(row)
		}
		return out, nil
	}
	if s.noteLinksEnabled {
		rows, err := q.ListUnindexedNoteProjections(ctx, sqlcgen.ListUnindexedNoteProjectionsParams(params))
		if err != nil {
			return nil, err
		}
		out := make([]sqlcgen.ListUnindexedNoteMetadataRow, len(rows))
		for i, row := range rows {
			out[i] = sqlcgen.ListUnindexedNoteMetadataRow(row)
		}
		return out, nil
	}
	if !s.noteSearchEnabled {
		return q.ListUnindexedNoteMetadata(ctx, params)
	}
	rows, err := q.ListUnindexedNoteSearch(ctx, sqlcgen.ListUnindexedNoteSearchParams(params))
	if err != nil {
		return nil, err
	}
	out := make([]sqlcgen.ListUnindexedNoteMetadataRow, len(rows))
	for i, row := range rows {
		out[i] = sqlcgen.ListUnindexedNoteMetadataRow(row)
	}
	return out, nil
}

type noteMetadataUpdate struct {
	id      string
	version string
	meta    noteProjection
}

func (s *Service) commitNoteMetadataBatch(ctx context.Context, workspaceID string, target *s3WorkspaceTarget, updates []noteMetadataUpdate) (bool, error) {
	if target != nil {
		unlock := s.lockWorkspace(workspaceID)
		defer unlock()
		current, isS3, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
		if errors.Is(err, ErrNotFound) || (err == nil && (!isS3 || current != *target)) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
	}
	var changes []wsync.Change
	var current, embeddingsDirty bool
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		current, err = noteMetadataStorageCurrent(ctx, q, workspaceID, target)
		if err != nil || !current {
			return err
		}
		for _, update := range updates {
			changed, dirty, err := s.writeNoteMetadataTx(ctx, q, workspaceID, update.id, update.version, update.meta)
			if err != nil {
				return err
			}
			if dirty {
				embeddingsDirty = true
			}
			if changed {
				change, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
					WorkspaceID: workspaceID, Pillar: "notes", ResourceType: "note_metadata", ResourceID: update.id, Op: wsync.OpUpsert,
				})
				if err != nil {
					return err
				}
				changes = append(changes, change)
			}
		}
		return nil
	}); err != nil {
		return false, fmt.Errorf("index Note metadata: %w", err)
	}
	s.notifyChanges(changes)
	if embeddingsDirty {
		s.wakeEmbeddingsDirtyWorker(ctx)
	}
	return current, nil
}

func noteMetadataStorageCurrent(ctx context.Context, q *sqlcgen.Queries, workspaceID string, target *s3WorkspaceTarget) (bool, error) {
	if target == nil {
		return true, nil
	}
	binding, err := q.GetDriveStorageBinding(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil && sameStorageDirectory(binding, target.binding()), err
}

func (s *Service) refreshS3NoteMetadata(ctx context.Context, workspaceID string, target s3WorkspaceTarget) error {
	client := s.newS3Client(target.cfg)
	return s.refreshNoteMetadata(ctx, workspaceID, &target, func(row sqlcgen.DriveItem) (noteProjection, error) {
		etag := s3RowETag(row)
		if etag == "" {
			return noteProjection{}, ErrSourceChanged
		}
		reader := newS3ContentReader(ctx, client, target.objectKey(row.RelPath), s3ObjectMeta{ETag: etag, Size: row.SizeBytes})
		defer reader.Close()
		return readNoteMetadata(reader, row.SizeBytes, s.noteProjectionOptions())
	})
}

// Keep the last recognizable links if the current bytes cannot be parsed
// safely. The move will report those occurrences as skipped.
func (s *Service) refreshS3NoteMetadataForMove(ctx context.Context, workspaceID string, remote *s3StorageBackend) error {
	return s.refreshNoteMetadata(ctx, workspaceID, &remote.target, func(row sqlcgen.DriveItem) (noteProjection, error) {
		if row.SizeBytes > maxIndexedNoteBytes {
			return noteProjection{}, ErrNoteTooLarge
		}
		doc, err := readNoteFromBackend(ctx, remote, row, nil)
		if err != nil {
			return noteProjection{}, err
		}
		if doc.ETag != contentETag(row.LocalVersion) || int64(len(doc.Content)) != row.SizeBytes {
			return noteProjection{}, ErrSourceChanged
		}
		return parseNoteProjection([]byte(doc.Content), s.noteProjectionOptions()), nil
	})
}

func noteMetadataContentVersion(found foundItem) string {
	if found.contentHash != "" {
		return found.contentHash + ":" + strconv.FormatInt(found.size(), 10)
	}
	return found.version()
}

func (s *Service) prepareNoteMetadata(root *os.Root, found *foundItem, folders []sqlcgen.DriveItem) {
	if found.info.IsDir() || found.class != visible || !IsMarkdownName(path.Base(found.relPath)) {
		return
	}
	if _, ok := owningNoteFolder(found.relPath, folders); !ok {
		return
	}
	meta, err := readLocalNoteMetadata(root, sqlcgen.DriveItem{
		RelPath: found.relPath, Name: path.Base(found.relPath), Kind: "file", LocalVersion: found.version(),
	}, s.noteProjectionOptions())
	if err == nil {
		found.noteMetadata = &meta
	}
}

var ErrInvalidNoteTag = errors.New("drive: invalid Note tag")

func noteTagFilter(value string) (string, error) {
	if strings.TrimSpace(value) == "" {
		return "", nil
	}
	tag := notemeta.NormalizeTag(value)
	if tag == "" {
		return "", ErrInvalidNoteTag
	}
	return tag, nil
}

// noteTagFilters normalizes, deduplicates, and canonically sorts repeatable tag
// query parameters. Empty entries are ignored; any invalid tag returns
// ErrInvalidNoteTag.
func noteTagFilters(values []string) ([]string, error) {
	if len(values) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, raw := range values {
		tag, err := noteTagFilter(raw)
		if err != nil {
			return nil, err
		}
		if tag == "" {
			continue
		}
		if _, dup := seen[tag]; dup {
			continue
		}
		seen[tag] = struct{}{}
		out = append(out, tag)
	}
	slices.Sort(out)
	return out, nil
}
