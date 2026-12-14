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

	"golang.org/x/text/unicode/norm"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// DriveTagSourceExplicit identifies explicit Drive tags stored in outpost.db.
	DriveTagSourceExplicit = "explicit"
	// DriveTagSourceContent identifies read-only tags extracted from standalone Drive Markdown files.
	DriveTagSourceContent = "content"
	// MaxDriveExplicitTags caps explicit tags per Drive item (matching Tasks).
	MaxDriveExplicitTags = 50
	// MaxDriveBulkTagItems caps the number of items in one bulk Drive tag request.
	MaxDriveBulkTagItems = 100
)

var (
	ErrInvalidTag         = errors.New("drive: invalid tag")
	ErrTooManyTags        = errors.New("drive: too many explicit tags")
	ErrNoteFolderMarkdown = errors.New("drive: markdown files in a Note Folder are tagged in Notes")
)

// DriveTag is one nested Drive tag entry with its active item count.
type DriveTag struct {
	Path  string `json:"path" doc:"Normalized tag path without a leading hash."`
	Count int    `json:"count" doc:"Distinct active Drive items with this tag or one of its descendants."`
}

// DriveTagList is the paginated payload of GET /api/v1/drive/tags.
type DriveTagList struct {
	pagination.Page[DriveTag]
}

// DriveTagListOptions configures GET /api/v1/drive/tags.
type DriveTagListOptions struct {
	Sort   string
	Cursor string
	Limit  int
}

// ItemTags is the tag breakdown returned by PUT /api/v1/drive/items/{id}/tags.
type ItemTags struct {
	Tags         []string `json:"tags" nullable:"false" doc:"Merged deduplicated normalized tags (explicit and content-sourced) without a leading hash."`
	ExplicitTags []string `json:"explicit_tags" nullable:"false" doc:"Explicit Drive tags stored in outpost.db without a leading hash."`
	ContentTags  []string `json:"content_tags" nullable:"false" doc:"Read-only tags parsed from standalone Markdown document content without a leading hash."`
	LatestSeq    int64    `json:"-"`
}

// BulkTagInput configures POST /api/v1/drive/items/tags.
type BulkTagInput struct {
	ItemIDs    []string
	Add        []string
	Remove     []string
	ShowHidden bool
}

// BulkTagResult is the payload of POST /api/v1/drive/items/tags.
type BulkTagResult struct {
	UpdatedCount   int      `json:"updated_count" doc:"Number of items whose explicit tags changed."`
	SkippedItemIDs []string `json:"skipped_item_ids,omitempty" doc:"Selected Note Folder Markdown item IDs skipped because they are owned by Notes."`
	Items          []Item   `json:"items" nullable:"false" doc:"Eligible Drive items with refreshed tags in request order."`
	LatestSeq      int64    `json:"-"`
}

func detectDriveTags(ctx context.Context, store *db.Store) bool {
	if store == nil || store.Reader() == nil {
		return false
	}
	var count int
	err := store.Reader().QueryRowContext(ctx, `
		SELECT count(*) FROM sqlite_master
		WHERE (type = 'table' AND name IN ('drive_item_tags', 'drive_item_tag_paths'))
		   OR (type = 'view' AND name = 'active_note_folders')`).Scan(&count)
	return err == nil && count == 3
}

func detectDriveFTSTags(ctx context.Context, store *db.Store) bool {
	if store == nil || store.Reader() == nil {
		return false
	}
	var count int
	err := store.Reader().QueryRowContext(ctx,
		`SELECT count(*) FROM pragma_table_info('drive_fts') WHERE name = 'tags'`).Scan(&count)
	return err == nil && count > 0
}

// normalizeDriveTags validates, case-folds, deduplicates, and sorts explicit Drive tags.
func normalizeDriveTags(raw []string, maxCount int) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		normTag := notemeta.NormalizeTag(item)
		if normTag == "" {
			return nil, fmt.Errorf("%w: invalid tag %q", ErrInvalidTag, item)
		}
		if _, dup := seen[normTag]; dup {
			continue
		}
		seen[normTag] = struct{}{}
		out = append(out, normTag)
	}
	if maxCount > 0 && len(out) > maxCount {
		return nil, fmt.Errorf("%w: at most %d explicit tags per item", ErrTooManyTags, maxCount)
	}
	slices.Sort(out)
	return out, nil
}

// expandDriveTagPaths expands normalized tags into every '/'-separated ancestor prefix,
// retaining the newest updated_at timestamp among all tags contributing to each prefix.
func expandDriveTagPaths(tagTimestamps map[string]string) map[string]string {
	paths := make(map[string]string, len(tagTimestamps)*2)
	for tag, ts := range tagTimestamps {
		parts := strings.Split(tag, "/")
		prefix := ""
		for i, seg := range parts {
			if i == 0 {
				prefix = seg
			} else {
				prefix += "/" + seg
			}
			if prev, ok := paths[prefix]; !ok || ts > prev {
				paths[prefix] = ts
			}
		}
	}
	return paths
}

// isNoteFolderMarkdownTx reports whether row is a visible Markdown file currently
// residing inside an active Note Folder (and therefore owned by Notes).
func isNoteFolderMarkdownTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveItem) (bool, error) {
	if row.Kind != "file" || row.Classification != visible || !IsMarkdownName(row.Name) {
		return false, nil
	}
	return q.IsDriveItemInActiveNoteFolder(ctx, sqlcgen.IsDriveItemInActiveNoteFolderParams{
		WorkspaceID: row.WorkspaceID,
		RelPath:     row.RelPath,
	})
}

// replaceDriveItemTagsBySourceTx is the single transactional write seam for all
// Drive tag mutations (explicit DB tags, standalone Markdown content tags, and
// cloned Copy tags). It diffs rows for the given source, preserves updated_at on
// unchanged tags, recomputes drive_item_tag_paths as the deduplicated ancestor-expanded
// union across all sources, and returns whether any tag row changed.
//
// Downstream drive_fts.tags synchronization hooks into this helper so every
// tag write stays consistent in one place.
func (s *Service) replaceDriveItemTagsBySourceTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, itemID, source string,
	tags []string,
	nowStr string,
) (bool, error) {
	if !s.driveTagsEnabled {
		return false, nil
	}
	if source != DriveTagSourceExplicit && source != DriveTagSourceContent {
		return false, fmt.Errorf("%w: unsupported tag source %q", ErrInvalidTag, source)
	}

	existingRows, err := q.ListDriveItemTagsByItem(ctx, sqlcgen.ListDriveItemTagsByItemParams{
		WorkspaceID: workspaceID,
		ItemID:      itemID,
	})
	if err != nil {
		return false, fmt.Errorf("drive: list existing item tags: %w", err)
	}

	existingSource := make(map[string]string)
	otherSource := make(map[string]string)
	for _, row := range existingRows {
		if row.Source == source {
			existingSource[row.Tag] = row.UpdatedAt
		} else {
			otherSource[row.Tag] = row.UpdatedAt
		}
	}

	targetSource := make(map[string]struct{}, len(tags))
	for _, tag := range tags {
		targetSource[tag] = struct{}{}
	}

	changed := false

	// Remove tags dropped from this source.
	for tag := range existingSource {
		if _, keep := targetSource[tag]; !keep {
			if err := q.DeleteDriveItemTag(ctx, sqlcgen.DeleteDriveItemTagParams{
				WorkspaceID: workspaceID,
				ItemID:      itemID,
				Tag:         tag,
				Source:      source,
			}); err != nil {
				return false, fmt.Errorf("drive: delete item tag %q: %w", tag, err)
			}
			changed = true
		}
	}

	// Build final (tag -> updated_at) for the mutated source and insert new tags.
	finalSource := make(map[string]string, len(tags))
	for _, tag := range tags {
		if prevTS, existed := existingSource[tag]; existed {
			finalSource[tag] = prevTS
			continue
		}
		if err := q.UpsertDriveItemTag(ctx, sqlcgen.UpsertDriveItemTagParams{
			WorkspaceID: workspaceID,
			ItemID:      itemID,
			Tag:         tag,
			Source:      source,
			UpdatedAt:   nowStr,
		}); err != nil {
			return false, fmt.Errorf("drive: upsert item tag %q: %w", tag, err)
		}
		finalSource[tag] = nowStr
		changed = true
	}

	// Merge explicit + content timestamps, taking the newest timestamp per tag.
	mergedTagTS := make(map[string]string, len(finalSource)+len(otherSource))
	for tag, ts := range otherSource {
		mergedTagTS[tag] = ts
	}
	for tag, ts := range finalSource {
		if prev, ok := mergedTagTS[tag]; !ok || ts > prev {
			mergedTagTS[tag] = ts
		}
	}

	targetPaths := expandDriveTagPaths(mergedTagTS)

	existingPathRows, err := q.ListDriveItemTagPathsByItem(ctx, sqlcgen.ListDriveItemTagPathsByItemParams{
		WorkspaceID: workspaceID,
		ItemID:      itemID,
	})
	if err != nil {
		return false, fmt.Errorf("drive: list existing item tag paths: %w", err)
	}
	existingPaths := make(map[string]string, len(existingPathRows))
	for _, row := range existingPathRows {
		existingPaths[row.Path] = row.UpdatedAt
	}

	for path := range existingPaths {
		if _, keep := targetPaths[path]; !keep {
			if err := q.DeleteDriveItemTagPath(ctx, sqlcgen.DeleteDriveItemTagPathParams{
				WorkspaceID: workspaceID,
				ItemID:      itemID,
				Path:        path,
			}); err != nil {
				return false, fmt.Errorf("drive: delete item tag path %q: %w", path, err)
			}
			changed = true
		}
	}

	sortedPaths := make([]string, 0, len(targetPaths))
	for path := range targetPaths {
		sortedPaths = append(sortedPaths, path)
	}
	slices.Sort(sortedPaths)

	for _, path := range sortedPaths {
		wantTS := targetPaths[path]
		if prevTS, existed := existingPaths[path]; existed && prevTS == wantTS {
			continue
		}
		if err := q.UpsertDriveItemTagPath(ctx, sqlcgen.UpsertDriveItemTagPathParams{
			WorkspaceID: workspaceID,
			ItemID:      itemID,
			Path:        path,
			UpdatedAt:   wantTS,
		}); err != nil {
			return false, fmt.Errorf("drive: upsert item tag path %q: %w", path, err)
		}
		changed = true
	}

	if changed && s.searchEnabled && s.driveFTSTagsEnabled {
		mergedTags := make([]string, 0, len(mergedTagTS))
		for tag := range mergedTagTS {
			mergedTags = append(mergedTags, tag)
		}
		slices.Sort(mergedTags)
		if err := s.syncDriveFTSTagsForItemTx(ctx, q, workspaceID, itemID, mergedTags); err != nil {
			return false, err
		}
	}
	return changed, nil
}

// syncDriveFTSTagsForItemTx updates drive_fts.tags for an existing FTS entry in
// place, preserving rowid, body_text, and all other columns while enforcing the
// active_note_folders .md boundary.
func (s *Service) syncDriveFTSTagsForItemTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, itemID string,
	mergedTags []string,
) error {
	if !s.searchEnabled || !s.driveFTSTagsEnabled {
		return nil
	}
	rowID, err := q.GetDriveFTSEntryRowID(ctx, sqlcgen.GetDriveFTSEntryRowIDParams{
		WorkspaceID: workspaceID,
		ItemID:      itemID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("drive search: lookup FTS entry for tag sync: %w", err)
	}
	tagsText := ""
	if len(mergedTags) > 0 {
		live, err := q.GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{
			WorkspaceID: workspaceID,
			ID:          itemID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("drive search: read item for tag sync: %w", err)
		}
		inNoteFolder, err := isNoteFolderMarkdownTx(ctx, q, live)
		if err != nil {
			return fmt.Errorf("drive search: check note folder boundary for tag sync: %w", err)
		}
		if !inNoteFolder {
			tagsText = strings.Join(mergedTags, " ")
		}
	}
	if _, err := q.DB().ExecContext(ctx, `UPDATE drive_fts SET tags = ? WHERE rowid = ?`, tagsText, rowID); err != nil {
		return fmt.Errorf("drive search: update FTS tags: %w", err)
	}
	return nil
}

// loadDriveFTSTagsTextTx returns the space-joined deduplicated normalized tags
// for drive_fts.tags, returning "" for visible Markdown files currently inside
// an active Note Folder. Checking the live drive_items row keeps active items
// and trashed items (.trash/...) consistent with ListDriveItemTagsByItemIDs
// and Drive search tag predicates.
func (s *Service) loadDriveFTSTagsTextTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, itemID, name, relPath, kind, classification string,
) (string, error) {
	if !s.driveTagsEnabled || !s.driveFTSTagsEnabled {
		return "", nil
	}
	if kind == "file" && IsMarkdownName(name) {
		live, err := q.GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{
			WorkspaceID: workspaceID,
			ID:          itemID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", fmt.Errorf("drive search: read item for FTS tags: %w", err)
		}
		if err == nil {
			inNoteFolder, nfErr := isNoteFolderMarkdownTx(ctx, q, live)
			if nfErr != nil {
				return "", fmt.Errorf("drive search: check note folder boundary: %w", nfErr)
			}
			if inNoteFolder {
				return "", nil
			}
		} else if classification == visible {
			inNoteFolder, nfErr := q.IsDriveItemInActiveNoteFolder(ctx, sqlcgen.IsDriveItemInActiveNoteFolderParams{
				WorkspaceID: workspaceID,
				RelPath:     relPath,
			})
			if nfErr != nil {
				return "", fmt.Errorf("drive search: check note folder boundary: %w", nfErr)
			}
			if inNoteFolder {
				return "", nil
			}
		}
	}
	rows, err := q.ListDriveItemTagsByItem(ctx, sqlcgen.ListDriveItemTagsByItemParams{
		WorkspaceID: workspaceID,
		ItemID:      itemID,
	})
	if err != nil {
		return "", fmt.Errorf("drive search: load item tags for FTS: %w", err)
	}
	if len(rows) == 0 {
		return "", nil
	}
	tags := make([]string, 0, len(rows))
	var lastTag string
	for _, row := range rows {
		if row.Tag != lastTag {
			tags = append(tags, row.Tag)
			lastTag = row.Tag
		}
	}
	return strings.Join(tags, " "), nil
}

type driveItemTagBucket struct {
	tags     []string
	explicit []string
	content  []string
	lastTag  string
}

func (s *Service) loadDriveTagBucketsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, ids []string) (map[string]*driveItemTagBucket, error) {
	if !s.driveTagsEnabled || len(ids) == 0 {
		return nil, nil
	}
	deduped := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, itemID := range ids {
		if itemID == "" {
			continue
		}
		if _, dup := seen[itemID]; dup {
			continue
		}
		seen[itemID] = struct{}{}
		deduped = append(deduped, itemID)
	}
	if len(deduped) == 0 {
		return nil, nil
	}
	idsJSON, err := json.Marshal(deduped)
	if err != nil {
		return nil, fmt.Errorf("drive: marshal tag item ids: %w", err)
	}
	rows, err := q.ListDriveItemTagsByItemIDs(ctx, sqlcgen.ListDriveItemTagsByItemIDsParams{
		WorkspaceID: workspaceID,
		IdsJson:     string(idsJSON),
	})
	if err != nil {
		return nil, fmt.Errorf("drive: batch load item tags: %w", err)
	}
	byItem := make(map[string]*driveItemTagBucket, len(deduped))
	for _, row := range rows {
		bucket := byItem[row.ItemID]
		if bucket == nil {
			bucket = &driveItemTagBucket{}
			byItem[row.ItemID] = bucket
		}
		if bucket.lastTag != row.Tag {
			bucket.tags = append(bucket.tags, row.Tag)
			bucket.lastTag = row.Tag
		}
		switch row.Source {
		case DriveTagSourceExplicit:
			bucket.explicit = append(bucket.explicit, row.Tag)
		case DriveTagSourceContent:
			bucket.content = append(bucket.content, row.Tag)
		}
	}
	return byItem, nil
}

// attachDriveItemTagsTx batch-loads tags, explicit_tags, and content_tags onto
// items in one SQL query (zero N+1), enforcing the active_note_folders .md
// boundary at query time.
func (s *Service) attachDriveItemTagsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, items []Item) error {
	if !s.driveTagsEnabled || len(items) == 0 {
		return nil
	}
	ids := make([]string, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.ID)
	}
	byItem, err := s.loadDriveTagBucketsTx(ctx, q, workspaceID, ids)
	if err != nil {
		return err
	}
	for i := range items {
		bucket := byItem[items[i].ID]
		if bucket == nil {
			items[i].Tags = nil
			items[i].ExplicitTags = nil
			items[i].ContentTags = nil
			continue
		}
		items[i].Tags = bucket.tags
		items[i].ExplicitTags = bucket.explicit
		items[i].ContentTags = bucket.content
	}
	return nil
}

// attachDriveSearchHitTagsTx batch-loads merged normalized tags onto Drive
// search hits in one SQL query (zero N+1), enforcing the active_note_folders
// .md boundary at query time.
func (s *Service) attachDriveSearchHitTagsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, hits []SearchHit) error {
	if !s.driveTagsEnabled || len(hits) == 0 {
		return nil
	}
	ids := make([]string, 0, len(hits))
	for _, hit := range hits {
		ids = append(ids, hit.ID)
	}
	byItem, err := s.loadDriveTagBucketsTx(ctx, q, workspaceID, ids)
	if err != nil {
		return err
	}
	for i := range hits {
		bucket := byItem[hits[i].ID]
		if bucket == nil {
			hits[i].Tags = nil
			continue
		}
		hits[i].Tags = bucket.tags
	}
	return nil
}

func loadItemTagsSummaryTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string) (ItemTags, error) {
	rows, err := q.ListDriveItemTagsByItem(ctx, sqlcgen.ListDriveItemTagsByItemParams{
		WorkspaceID: workspaceID,
		ItemID:      itemID,
	})
	if err != nil {
		return ItemTags{}, fmt.Errorf("drive: load item tags: %w", err)
	}
	out := ItemTags{
		Tags:         []string{},
		ExplicitTags: []string{},
		ContentTags:  []string{},
	}
	var lastTag string
	for _, row := range rows {
		if row.Tag != lastTag {
			out.Tags = append(out.Tags, row.Tag)
			lastTag = row.Tag
		}
		switch row.Source {
		case DriveTagSourceExplicit:
			out.ExplicitTags = append(out.ExplicitTags, row.Tag)
		case DriveTagSourceContent:
			out.ContentTags = append(out.ContentTags, row.Tag)
		}
	}
	return out, nil
}

// ListDriveTags returns paginated active Drive tag counts (excluding trashed,
// hidden, external-tool, and Note Folder .md items), matching GET /api/v1/notes/tags.
func (s *Service) ListDriveTags(ctx context.Context, workspaceID string, opts DriveTagListOptions) (DriveTagList, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return DriveTagList{}, err
	}
	limit, err := pagination.NormalizeLimit(opts.Limit)
	if err != nil {
		return DriveTagList{}, err
	}
	sortBy := opts.Sort
	if sortBy == "" {
		sortBy = "name"
	}
	if !s.driveTagsEnabled {
		if sortBy != "name" && sortBy != "count" {
			return DriveTagList{}, ErrInvalidSearch
		}
		return DriveTagList{Page: pagination.Page[DriveTag]{Items: []DriveTag{}}}, nil
	}

	var (
		tags    []DriveTag
		keyFunc func(DriveTag) pagination.Cursor
	)
	switch sortBy {
	case "name":
		scope := workspaceID + ":drive_tags"
		var after string
		if opts.Cursor != "" {
			key, err := pagination.DecodeCursor(opts.Cursor)
			if err != nil || key.Timestamp != scope || key.ID == "" {
				return DriveTagList{}, pagination.ErrInvalidCursor
			}
			after = key.ID
		}
		rows, err := s.store.Queries().ListDriveTagsByName(ctx, sqlcgen.ListDriveTagsByNameParams{
			WorkspaceID: workspaceID,
			AfterPath:   after,
			PageSize:    int64(limit + 1),
		})
		if err != nil {
			return DriveTagList{}, err
		}
		tags = make([]DriveTag, 0, len(rows))
		for _, row := range rows {
			tags = append(tags, DriveTag{Path: row.Path, Count: int(row.ItemCount)})
		}
		keyFunc = func(tag DriveTag) pagination.Cursor {
			return pagination.Cursor{Timestamp: scope, ID: tag.Path}
		}
	case "count":
		scopePrefix := workspaceID + ":drive_tags:count:"
		var (
			hasCursor  int64
			afterCount int64
			afterPath  string
		)
		if opts.Cursor != "" {
			key, err := pagination.DecodeCursor(opts.Cursor)
			if err != nil || key.ID == "" {
				return DriveTagList{}, pagination.ErrInvalidCursor
			}
			countText, ok := strings.CutPrefix(key.Timestamp, scopePrefix)
			if !ok {
				return DriveTagList{}, pagination.ErrInvalidCursor
			}
			count, parseErr := strconv.ParseInt(countText, 10, 64)
			if parseErr != nil || count <= 0 {
				return DriveTagList{}, pagination.ErrInvalidCursor
			}
			hasCursor = 1
			afterCount = count
			afterPath = key.ID
		}
		rows, err := s.store.Queries().ListDriveTagsByCount(ctx, sqlcgen.ListDriveTagsByCountParams{
			WorkspaceID: workspaceID,
			HasCursor:   hasCursor,
			AfterCount:  afterCount,
			AfterPath:   afterPath,
			PageSize:    int64(limit + 1),
		})
		if err != nil {
			return DriveTagList{}, err
		}
		tags = make([]DriveTag, 0, len(rows))
		for _, row := range rows {
			tags = append(tags, DriveTag{Path: row.Path, Count: int(row.ItemCount)})
		}
		keyFunc = func(tag DriveTag) pagination.Cursor {
			return pagination.Cursor{Timestamp: scopePrefix + strconv.Itoa(tag.Count), ID: tag.Path}
		}
	default:
		return DriveTagList{}, ErrInvalidSearch
	}

	page, err := pagination.BuildPage(tags, limit, keyFunc)
	return DriveTagList{Page: page}, err
}

// SetItemTags replaces all explicit Drive tags on one item in a single transaction,
// rejecting Markdown files inside active Note Folders with ErrNoteFolderMarkdown.
// Like SetStars and SetFolderLayout, tag writes mutate SQLite metadata only and
// intentionally rely on WriteTx serialization rather than taking lockWorkspace so
// tagging never stalls behind filesystem scans or copies.
func (s *Service) SetItemTags(
	ctx context.Context,
	workspaceID, itemID string,
	rawTags []string,
	showHidden bool,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (ItemTags, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return ItemTags{}, err
	}
	if !s.driveTagsEnabled {
		return ItemTags{}, ErrUnavailable
	}
	normalized, err := normalizeDriveTags(rawTags, MaxDriveExplicitTags)
	if err != nil {
		return ItemTags{}, err
	}

	nowStr := db.FormatTime(s.clock.Now())
	var (
		out     ItemTags
		changes []wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = nil
		out = ItemTags{}
		if authorize != nil {
			if err := authorize(ctx, q); err != nil {
				return err
			}
		}
		row, err := findBrowsableItem(ctx, q, workspaceID, itemID, showHidden)
		if err != nil {
			return err
		}
		inNoteFolder, err := isNoteFolderMarkdownTx(ctx, q, row)
		if err != nil {
			return err
		}
		if inNoteFolder {
			return ErrNoteFolderMarkdown
		}
		if HasShareLinkWriteWall(ctx) {
			if err := s.checkShareLinkWriteWallTx(ctx, q.DB(), workspaceID, row.ID, row.RelPath, false); err != nil {
				return err
			}
		}
		changed, err := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, row.ID, DriveTagSourceExplicit, normalized, nowStr)
		if err != nil {
			return err
		}
		if changed {
			change, err := s.appendChange(ctx, q, workspaceID, row.ID, row.ParentID, wsync.OpUpsert)
			if err != nil {
				return err
			}
			changes = append(changes, change)
		}
		out, err = loadItemTagsSummaryTx(ctx, q, workspaceID, row.ID)
		if err != nil {
			return err
		}
		out.LatestSeq, err = wsync.LatestSeqTx(ctx, q, workspaceID)
		return err
	})
	if err == nil && len(changes) > 0 {
		s.notifyChanges(changes)
	}
	return out, err
}

// BulkUpdateItemTags atomically adds and/or removes explicit Drive tags across
// 1–100 selected items. If any item is missing/foreign/trashed, the whole
// request fails with ErrNotFound. Note Folder Markdown files are skipped cleanly
// in mixed selections (reported in SkippedItemIDs) and rejected with
// ErrNoteFolderMarkdown when every selected item is a Note Folder Markdown file.
// Like SetStars, tag writes rely on WriteTx serialization without lockWorkspace.
func (s *Service) BulkUpdateItemTags(
	ctx context.Context,
	workspaceID string,
	input BulkTagInput,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (BulkTagResult, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return BulkTagResult{}, err
	}
	if !s.driveTagsEnabled {
		return BulkTagResult{}, ErrUnavailable
	}
	if len(input.ItemIDs) == 0 || len(input.ItemIDs) > MaxDriveBulkTagItems {
		return BulkTagResult{}, ErrInvalidSelection
	}
	addTags, err := normalizeDriveTags(input.Add, MaxDriveExplicitTags)
	if err != nil {
		return BulkTagResult{}, err
	}
	removeTags, err := normalizeDriveTags(input.Remove, MaxDriveExplicitTags)
	if err != nil {
		return BulkTagResult{}, err
	}
	if len(addTags) == 0 && len(removeTags) == 0 {
		return BulkTagResult{}, fmt.Errorf("%w: add or remove tags must be provided", ErrInvalidTag)
	}
	removeSet := make(map[string]struct{}, len(removeTags))
	for _, tag := range removeTags {
		removeSet[tag] = struct{}{}
	}
	for _, tag := range addTags {
		if _, overlap := removeSet[tag]; overlap {
			return BulkTagResult{}, fmt.Errorf("%w: tag %q cannot appear in both add and remove", ErrInvalidTag, tag)
		}
	}

	nowStr := db.FormatTime(s.clock.Now())
	out := BulkTagResult{Items: []Item{}}
	var changes []wsync.Change

	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = nil
		out = BulkTagResult{Items: []Item{}}
		if authorize != nil {
			if err := authorize(ctx, q); err != nil {
				return err
			}
		}

		// Resolve and authorize every item before mutating any row.
		seen := make(map[string]struct{}, len(input.ItemIDs))
		eligible := make([]sqlcgen.DriveItem, 0, len(input.ItemIDs))
		var skipped []string
		for _, rawID := range input.ItemIDs {
			itemID := strings.TrimSpace(rawID)
			if _, dup := seen[itemID]; dup {
				continue
			}
			seen[itemID] = struct{}{}
			row, err := findBrowsableItem(ctx, q, workspaceID, itemID, input.ShowHidden)
			if err != nil {
				return err
			}
			inNoteFolder, err := isNoteFolderMarkdownTx(ctx, q, row)
			if err != nil {
				return err
			}
			if inNoteFolder {
				skipped = append(skipped, row.ID)
				continue
			}
			if HasShareLinkWriteWall(ctx) {
				if err := s.checkShareLinkWriteWallTx(ctx, q.DB(), workspaceID, row.ID, row.RelPath, false); err != nil {
					return err
				}
			}
			eligible = append(eligible, row)
		}
		if len(eligible) == 0 {
			return ErrNoteFolderMarkdown
		}

		out.SkippedItemIDs = skipped
		out.Items = make([]Item, 0, len(eligible))

		for _, row := range eligible {
			current, err := q.ListDriveExplicitTagsByItem(ctx, sqlcgen.ListDriveExplicitTagsByItemParams{
				WorkspaceID: workspaceID,
				ItemID:      row.ID,
			})
			if err != nil {
				return fmt.Errorf("drive: load explicit tags for %s: %w", row.ID, err)
			}
			nextSet := make(map[string]struct{}, len(current)+len(addTags))
			for _, tag := range current {
				if _, drop := removeSet[tag]; !drop {
					nextSet[tag] = struct{}{}
				}
			}
			for _, tag := range addTags {
				nextSet[tag] = struct{}{}
			}
			if len(nextSet) > MaxDriveExplicitTags {
				return fmt.Errorf("%w: at most %d explicit tags per item", ErrTooManyTags, MaxDriveExplicitTags)
			}
			next := make([]string, 0, len(nextSet))
			for tag := range nextSet {
				next = append(next, tag)
			}
			slices.Sort(next)

			changed, err := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, row.ID, DriveTagSourceExplicit, next, nowStr)
			if err != nil {
				return err
			}
			if changed {
				change, err := s.appendChange(ctx, q, workspaceID, row.ID, row.ParentID, wsync.OpUpsert)
				if err != nil {
					return err
				}
				changes = append(changes, change)
				out.UpdatedCount++
			}
			item, err := itemWithStar(ctx, q, row)
			if err != nil {
				return err
			}
			out.Items = append(out.Items, item)
		}

		if err := s.attachDriveItemTagsTx(ctx, q, workspaceID, out.Items); err != nil {
			return err
		}
		out.LatestSeq, err = wsync.LatestSeqTx(ctx, q, workspaceID)
		return err
	})
	if err == nil && len(changes) > 0 {
		s.notifyChanges(changes)
	}
	return out, err
}

func (s *Service) loadSourceExplicitTagsForCopyTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, sourceRootPath string) (map[string][]string, error) {
	if !s.driveTagsEnabled || sourceRootPath == "" {
		return nil, nil
	}
	rows, err := q.ListDriveExplicitTagsBySubtree(ctx, sqlcgen.ListDriveExplicitTagsBySubtreeParams{
		Workspace:  workspaceID,
		RootPath:   sourceRootPath,
		ChildStart: sourceRootPath + "/",
		ChildEnd:   sourceRootPath + "0",
	})
	if err != nil {
		return nil, fmt.Errorf("drive: load source explicit tags for copy: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}
	byPath := make(map[string][]string)
	for _, row := range rows {
		// Normalize keys to NFC so on-disk NFD child names match NFC DB paths (and vice versa).
		key := norm.NFC.String(row.RelPath)
		byPath[key] = append(byPath[key], row.Tag)
	}
	return byPath, nil
}

// parseDriveMarkdownContentTags extracts normalized inline #tags and YAML tags:
// from a standalone Drive Markdown document without mutating file bytes.
func parseDriveMarkdownContentTags(raw []byte) []string {
	if len(raw) == 0 || len(raw) > maxIndexedNoteBytes || !utf8.Valid(raw) {
		return nil
	}
	return notemeta.Parse(raw).Tags
}

// isStandaloneDriveMarkdown reports whether a non-trashed Markdown file at
// relPath belongs to Drive rather than an active Note Folder or ignored tree.
func isStandaloneDriveMarkdown(relPath, name, class string, noteFolders []sqlcgen.DriveItem) bool {
	if !IsMarkdownName(name) {
		return false
	}
	if class != visible && class != hidden {
		return false
	}
	if strings.HasPrefix(relPath, trashDirectory+"/") {
		return false
	}
	if class == visible {
		if strings.HasPrefix(relPath, notesRoot+"/") {
			return false
		}
		if _, inNoteFolder := owningNoteFolder(relPath, noteFolders); inNoteFolder {
			return false
		}
	}
	return true
}

func isStandaloneDriveMarkdownRowTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.DriveItem) (bool, error) {
	if row.Kind != "file" || !IsMarkdownName(row.Name) {
		return false, nil
	}
	if row.Classification != visible && row.Classification != hidden {
		return false, nil
	}
	if strings.HasPrefix(row.RelPath, trashDirectory+"/") {
		return false, nil
	}
	inNoteFolder, err := isNoteFolderMarkdownTx(ctx, q, row)
	if err != nil {
		return false, err
	}
	return !inNoteFolder, nil
}

func readLocalDriveContentTags(root *os.Root, relPath, expectedVersion string) ([]string, error) {
	file, info, err := openIndexedFile(root, sqlcgen.DriveItem{
		RelPath: relPath,
		Name:    path.Base(relPath),
		Kind:    "file",
	})
	if err != nil {
		return nil, err
	}
	defer file.Close()
	version := selfWriteFingerprint(info)
	if expectedVersion != "" && version != expectedVersion {
		return nil, ErrSourceChanged
	}
	if info.Size() == 0 || info.Size() > maxIndexedNoteBytes {
		return nil, nil
	}
	reader := &contentReader{
		section: io.NewSectionReader(file, 0, info.Size()),
		file:    file,
		version: version,
	}
	raw, err := io.ReadAll(io.LimitReader(reader, maxIndexedNoteBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) != info.Size() {
		return nil, ErrSourceChanged
	}
	return parseDriveMarkdownContentTags(raw), nil
}

func readStagedDriveContentTags(staging *os.Root, stage string) ([]string, error) {
	file, err := staging.Open(stage)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if info.Size() == 0 || info.Size() > maxIndexedNoteBytes {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxIndexedNoteBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) != info.Size() {
		return nil, ErrSourceChanged
	}
	return parseDriveMarkdownContentTags(raw), nil
}

func (s *Service) prepareLocalDriveContentTags(root *os.Root, found *foundItem, folders []sqlcgen.DriveItem) {
	if !s.driveTagsEnabled || root == nil || found.info == nil || found.info.IsDir() {
		return
	}
	if !isStandaloneDriveMarkdown(found.relPath, path.Base(found.relPath), found.class, folders) {
		return
	}
	tags, err := readLocalDriveContentTags(root, found.relPath, found.version())
	if err == nil {
		found.driveContentTags = &tags
	}
}

func (s *Service) prepareLocalMoveDriveContentTags(ctx context.Context, m *storageMutation, op *appliedMutation, folders []sqlcgen.DriveItem) {
	if !s.driveTagsEnabled || m.root == nil || op.move == nil || op.trashTransition == trashMoving || len(op.entries) == 0 {
		return
	}
	rows, err := driveSubtree(ctx, m.queries, m.workspaceID, op.move.RelPath)
	if err != nil || len(rows) == 0 || rows[0].ID != op.move.ID {
		return
	}
	target := op.entries[0]
	classes := make(map[string]string, len(rows))
	for i, row := range rows {
		newRel := target.relPath + strings.TrimPrefix(row.RelPath, op.move.RelPath)
		newName := path.Base(newRel)
		var newClass string
		if i == 0 {
			newClass = target.class
		} else {
			newClass = classify(newName, row.Kind == "folder", classes[row.ParentID])
		}
		classes[row.ID] = newClass
		if row.Kind != "file" {
			continue
		}
		wasStandalone := isStandaloneDriveMarkdown(row.RelPath, row.Name, row.Classification, folders)
		nowStandalone := isStandaloneDriveMarkdown(newRel, newName, newClass, folders)
		if nowStandalone {
			contentChanged := i == 0 && (row.SizeBytes != target.size() || row.ModifiedNs != target.modified())
			if i == 0 && row.ContentHash != "" && target.contentHash != "" {
				contentChanged = row.ContentHash != target.contentHash
			}
			if !wasStandalone || contentChanged {
				tags, readErr := readLocalDriveContentTags(m.root, newRel, "")
				if readErr == nil {
					if op.moveContentTags == nil {
						op.moveContentTags = make(map[string][]string)
					}
					op.moveContentTags[row.ID] = tags
				}
			}
			continue
		}
		// Moving into an active Note Folder relies on query-time active_note_folders
		// exclusion (preserving explicit tags without mutating DB tag rows).
		// Renaming away from .md or moving into an ignored tool tree clears
		// content-sourced tags while leaving explicit tags intact.
		if wasStandalone && (!IsMarkdownName(newName) || newClass == externalTool) {
			if op.moveContentTags == nil {
				op.moveContentTags = make(map[string][]string)
			}
			op.moveContentTags[row.ID] = nil
		}
	}
}
