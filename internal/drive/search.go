package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var ErrInvalidSearch = errors.New("drive: invalid search options")

type HighlightSpan = fts.HighlightSpan
type HighlightedText = fts.HighlightedText

// SearchHit represents a single Workspace-scoped Drive search match.
type SearchHit struct {
	ID            string           `json:"id"`
	ParentID      string           `json:"parent_id,omitempty"`
	Name          string           `json:"name"`
	Kind          string           `json:"kind" enum:"folder,file"`
	SizeBytes     int64            `json:"size_bytes"`
	ModifiedAt    *time.Time       `json:"modified_at,omitempty"`
	Path          string           `json:"path"`
	Extension     string           `json:"extension,omitempty"`
	MediaCategory string           `json:"media_category"`
	MediaType     string           `json:"media_type,omitempty"`
	Starred       bool             `json:"starred"`
	Hidden        bool             `json:"hidden"`
	InTrash       bool             `json:"in_trash"`
	ExpiresAt     *time.Time       `json:"expires_at,omitempty"`
	NameHighlight HighlightedText  `json:"name_highlight"`
	PathHighlight HighlightedText  `json:"path_highlight"`
	BodySnippet   *HighlightedText `json:"body_snippet,omitempty" doc:"Plain-text excerpt and code point highlights when the file body matches."`
}

// SearchResults is the paginated response envelope for Drive search.
type SearchResults struct {
	pagination.Page[SearchHit]
	TotalCount int   `json:"total_count" doc:"Total matching items in the authenticated Workspace for this search."`
	LatestSeq  int64 `json:"-"`
}

// SearchOptions configures a Workspace-scoped Drive search.
type SearchOptions struct {
	Query              string
	Type               string
	Ext                string
	Folder             string
	FolderID           string
	InTrash            bool
	IncludeHidden      bool
	Sort               string
	Cursor             string
	Limit              int
	QueryVector        []float32
	QueryVectorIndexID int64
	QueryVectorModel   string
}

type searchCursor struct {
	rank     float64
	modified int64
	size     int64
	name     string
	id       string
}

// Search executes a dual-scoped Drive FTS5 search against the authenticated
// Workspace: every query (including counts and highlights) enforces both an
// auth-derived ws_token inside FTS5 MATCH and a canonical Workspace table join.
func (s *Service) Search(ctx context.Context, workspaceID string, opts SearchOptions) (SearchResults, error) {
	var results SearchResults
	if err := s.workspaceStatus(workspaceID); err != nil {
		return results, err
	}
	limit, err := pagination.NormalizeLimit(opts.Limit)
	if err != nil {
		return results, err
	}
	sortBy := strings.ToLower(strings.TrimSpace(opts.Sort))
	if sortBy == "" {
		sortBy = "relevance"
	}
	switch sortBy {
	case "relevance", "newest", "oldest", "name", "size":
	default:
		return results, ErrInvalidSearch
	}

	parsed := parseSearchQuery(opts)
	fingerprint := searchCursorFingerprint(workspaceID, opts, sortBy)
	var after *searchCursor
	if opts.Cursor != "" {
		decoded, err := decodeSearchCursor(opts.Cursor, fingerprint, sortBy)
		if err != nil {
			return results, err
		}
		after = &decoded
	}

	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		latestSeq, err := wsync.LatestSeqTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		if opts.FolderID != "" {
			folder, err := findSearchScopeFolder(ctx, q, workspaceID, opts.FolderID, parsed.includeHidden)
			if err != nil {
				return err
			}
			parsed.includeExactFolders = appendUnique(parsed.includeExactFolders, folder.RelPath)
		}

		if !parsed.hasUserFilter {
			results = SearchResults{
				Page:       pagination.Page[SearchHit]{Items: make([]SearchHit, 0)},
				TotalCount: 0,
				LatestSeq:  latestSeq,
			}
			return nil
		}

		wsToken := fts.WorkspaceToken(workspaceID)
		matchExpr := buildDriveFTSMatch(wsToken, parsed)
		nowUnix := s.clock.Now().Unix()

		fromWhere, baseArgs := buildDriveSearchFromWhere(workspaceID, matchExpr, parsed, nowUnix)

		var total int
		if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) "+fromWhere, baseArgs...).Scan(&total); err != nil {
			return fmt.Errorf("drive search: count matches: %w", err)
		}
		results.TotalCount = total

		rows, err := queryDriveSearchRows(ctx, tx, fromWhere, baseArgs, parsed, sortBy, after, limit)
		if err != nil {
			return err
		}

		page, err := pagination.BuildPage(rows, limit, func(row driveSearchRow) pagination.Cursor {
			return encodeSearchCursor(fingerprint, sortBy, row)
		})
		if err != nil {
			return err
		}
		hits := make([]SearchHit, 0, len(page.Items))
		for _, row := range page.Items {
			hits = append(hits, row.hit)
		}
		results.Items = hits
		results.NextCursor = page.NextCursor
		results.HasMore = page.HasMore
		results.LatestSeq = latestSeq
		return nil
	})
	return results, err
}

func findSearchScopeFolder(ctx context.Context, q *sqlcgen.Queries, workspaceID, folderID string, includeHidden bool) (sqlcgen.DriveItem, error) {
	row, err := findBrowsableItem(ctx, q, workspaceID, folderID, includeHidden)
	if err != nil {
		return sqlcgen.DriveItem{}, err
	}
	if row.Kind != "folder" || row.Classification == externalTool {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	return row, nil
}

func buildDriveSearchFromWhere(workspaceID, matchExpr string, parsed parsedSearchQuery, nowUnix int64) (string, []any) {
	var b strings.Builder
	args := make([]any, 0, 16)

	var pathExpr string
	if parsed.inTrash {
		b.WriteString(`FROM drive_fts
CROSS JOIN drive_trash_items AS dt ON dt.workspace_id = ? AND dt.item_id = drive_fts.item_id
CROSS JOIN drive_items AS di ON di.workspace_id = dt.workspace_id AND di.id = dt.item_id
LEFT JOIN drive_stars AS ds ON ds.workspace_id = dt.workspace_id AND ds.item_id = dt.item_id
WHERE drive_fts MATCH ?
AND dt.workspace_id = ?
AND di.workspace_id = ?
AND dt.state = 'ready'
AND dt.expires_at > ?
AND di.classification <> 'external_tool'`)
		args = append(args, workspaceID, matchExpr, workspaceID, workspaceID, nowUnix)
		pathExpr = "dt.original_path"
		// Never surface external tool directories even if present in trash metadata.
		for _, tool := range []string{".git", ".obsidian", ".stfolder"} {
			b.WriteString(" AND lower(dt.original_path) <> ? AND substr(lower(dt.original_path), 1, ?) <> ? AND instr(lower(dt.original_path), ?) = 0 AND instr(lower(dt.original_path), ?) = 0")
			prefix := tool + "/"
			args = append(args, tool, len(prefix), prefix, "/"+tool+"/", "/"+tool)
		}
		if parsed.onlyHidden {
			b.WriteString(" AND (substr(dt.original_path, 1, 1) = '.' OR instr(dt.original_path, '/.') > 0)")
		} else if !parsed.includeHidden {
			b.WriteString(" AND substr(dt.original_path, 1, 1) <> '.' AND instr(dt.original_path, '/.') = 0")
		}
	} else {
		b.WriteString(`FROM drive_fts
CROSS JOIN drive_items AS di ON di.workspace_id = ? AND di.id = drive_fts.item_id
LEFT JOIN drive_stars AS ds ON ds.workspace_id = di.workspace_id AND ds.item_id = di.id
WHERE drive_fts MATCH ?
AND di.workspace_id = ?
AND di.missing_since = 0
AND (di.rel_path < '.trash/' OR di.rel_path >= '.trash0')
AND di.classification <> 'external_tool'`)
		args = append(args, workspaceID, matchExpr, workspaceID)
		pathExpr = "di.rel_path"
		if parsed.onlyHidden {
			b.WriteString(" AND di.classification = 'hidden'")
		} else if parsed.includeHidden {
			b.WriteString(" AND di.classification IN ('visible', 'hidden')")
		} else {
			b.WriteString(" AND di.classification = 'visible'")
		}
	}

	if parsed.onlyStarred {
		b.WriteString(" AND ds.item_id IS NOT NULL")
	}

	kindCol := "di.kind"
	if parsed.inTrash {
		kindCol = "dt.kind"
	}

	if len(parsed.includeTypes) > 0 {
		clauses := make([]string, 0, len(parsed.includeTypes))
		for _, t := range parsed.includeTypes {
			switch t {
			case "folder":
				clauses = append(clauses, kindCol+" = 'folder'")
			case "file":
				clauses = append(clauses, kindCol+" = 'file'")
			default:
				clauses = append(clauses, "instr(' ' || drive_fts.media_category || ' ', ' ' || ? || ' ') > 0")
				args = append(args, t)
			}
		}
		b.WriteString(" AND (" + strings.Join(clauses, " OR ") + ")")
	}
	for _, t := range parsed.excludeTypes {
		switch t {
		case "folder":
			b.WriteString(" AND " + kindCol + " <> 'folder'")
		case "file":
			b.WriteString(" AND " + kindCol + " <> 'file'")
		default:
			b.WriteString(" AND instr(' ' || drive_fts.media_category || ' ', ' ' || ? || ' ') = 0")
			args = append(args, t)
		}
	}

	if len(parsed.includeExts) > 0 {
		clauses := make([]string, 0, len(parsed.includeExts))
		for _, ext := range parsed.includeExts {
			clauses = append(clauses, "drive_fts.extension = ?")
			args = append(args, ext)
		}
		b.WriteString(" AND (" + strings.Join(clauses, " OR ") + ")")
	}
	for _, ext := range parsed.excludeExts {
		b.WriteString(" AND drive_fts.extension <> ?")
		args = append(args, ext)
	}

	for _, folder := range parsed.includeExactFolders {
		prefix := folder + "/"
		b.WriteString(" AND substr(" + pathExpr + ", 1, ?) = ?")
		args = append(args, utf8.RuneCountInString(prefix), prefix)
	}
	// Fold both operands with SQLite's ASCII lower() for typed path filters.
	for _, folder := range parsed.includeFolders {
		prefix := folder + "/"
		if strings.ContainsRune(folder, '/') {
			b.WriteString(" AND substr(lower(" + pathExpr + "), 1, ?) = lower(?)")
			args = append(args, utf8.RuneCountInString(prefix), prefix)
		} else {
			b.WriteString(" AND (substr(lower(" + pathExpr + "), 1, ?) = lower(?) OR instr(lower(" + pathExpr + "), lower(?)) > 0)")
			args = append(args, utf8.RuneCountInString(prefix), prefix, "/"+prefix)
		}
	}
	for _, folder := range parsed.excludeFolders {
		prefix := folder + "/"
		if strings.ContainsRune(folder, '/') {
			b.WriteString(" AND lower(" + pathExpr + ") <> lower(?) AND substr(lower(" + pathExpr + "), 1, ?) <> lower(?)")
			args = append(args, folder, utf8.RuneCountInString(prefix), prefix)
		} else {
			suffix := "/" + folder
			b.WriteString(" AND lower(" + pathExpr + ") <> lower(?) AND substr(lower(" + pathExpr + "), 1, ?) <> lower(?) AND instr(lower(" + pathExpr + "), lower(?)) = 0 AND substr(lower(" + pathExpr + "), -?) <> lower(?)")
			args = append(args, folder, utf8.RuneCountInString(prefix), prefix, "/"+prefix, utf8.RuneCountInString(suffix), suffix)
		}
	}

	return b.String(), args
}

type driveSearchRow struct {
	hit      SearchHit
	rank     float64
	modified int64
	size     int64
	sortName string
}

func buildDriveSearchPageQuery(fromWhere string, baseArgs []any, parsed parsedSearchQuery, sortBy string, after *searchCursor, limit int) (string, []any) {
	var selectCols string
	if parsed.inTrash {
		selectCols = `SELECT dt.item_id, '' AS parent_id, dt.original_path AS rel_path, dt.kind, dt.size_bytes,
	di.modified_ns, (ds.item_id IS NOT NULL) AS starred, dt.expires_at,
	CASE WHEN ? THEN bm25(drive_fts, 0.0, 0.0, 10.0, 4.0, 6.0, 3.0, 1.0) ELSE 0.0 END AS rank_score,
	highlight(drive_fts, 2, ?, ?) AS hl_name,
	highlight(drive_fts, 3, ?, ?) AS hl_path,
	CASE WHEN ? THEN COALESCE(snippet(drive_fts, 6, ?, ?, '…', 24), '') ELSE '' END AS hl_body `
	} else {
		selectCols = `SELECT di.id AS item_id, di.parent_id, di.rel_path, di.kind, di.size_bytes,
	di.modified_ns, (ds.item_id IS NOT NULL) AS starred, 0 AS expires_at,
	CASE WHEN ? THEN bm25(drive_fts, 0.0, 0.0, 10.0, 4.0, 6.0, 3.0, 1.0) ELSE 0.0 END AS rank_score,
	highlight(drive_fts, 2, ?, ?) AS hl_name,
	highlight(drive_fts, 3, ?, ?) AS hl_path,
	CASE WHEN ? THEN COALESCE(snippet(drive_fts, 6, ?, ?, '…', 24), '') ELSE '' END AS hl_body `
	}

	hasTextRank := len(parsed.positiveTerms) > 0
	args := make([]any, 0, len(baseArgs)+15)
	args = append(args, hasTextRank, fts.HighlightStart, fts.HighlightEnd, fts.HighlightStart, fts.HighlightEnd,
		hasTextRank, fts.HighlightStart, fts.HighlightEnd)
	args = append(args, baseArgs...)

	var q strings.Builder
	q.WriteString("WITH matched AS (")
	q.WriteString(selectCols)
	q.WriteString(fromWhere)
	q.WriteString(`)
SELECT item_id, parent_id, rel_path, kind, size_bytes, modified_ns, starred, expires_at, rank_score, hl_name, hl_path, hl_body,
	lower(CASE WHEN instr(rel_path, '/') > 0 THEN substr(rel_path, length(rtrim(rel_path, replace(rel_path, '/', ''))) + 1) ELSE rel_path END) AS sort_name
FROM matched `)

	if after != nil {
		switch sortBy {
		case "relevance":
			q.WriteString("WHERE (rank_score > ? OR (rank_score = ? AND (sort_name > ? OR (sort_name = ? AND item_id > ?)))) ")
			args = append(args, after.rank, after.rank, after.name, after.name, after.id)
		case "newest":
			q.WriteString("WHERE (modified_ns < ? OR (modified_ns = ? AND (sort_name > ? OR (sort_name = ? AND item_id > ?)))) ")
			args = append(args, after.modified, after.modified, after.name, after.name, after.id)
		case "oldest":
			q.WriteString("WHERE (modified_ns > ? OR (modified_ns = ? AND (sort_name > ? OR (sort_name = ? AND item_id > ?)))) ")
			args = append(args, after.modified, after.modified, after.name, after.name, after.id)
		case "name":
			q.WriteString("WHERE (sort_name > ? OR (sort_name = ? AND item_id > ?)) ")
			args = append(args, after.name, after.name, after.id)
		case "size":
			q.WriteString("WHERE (size_bytes < ? OR (size_bytes = ? AND (sort_name > ? OR (sort_name = ? AND item_id > ?)))) ")
			args = append(args, after.size, after.size, after.name, after.name, after.id)
		}
	}

	switch sortBy {
	case "relevance":
		q.WriteString("ORDER BY rank_score ASC, sort_name ASC, item_id ASC ")
	case "newest":
		q.WriteString("ORDER BY modified_ns DESC, sort_name ASC, item_id ASC ")
	case "oldest":
		q.WriteString("ORDER BY modified_ns ASC, sort_name ASC, item_id ASC ")
	case "name":
		q.WriteString("ORDER BY sort_name ASC, item_id ASC ")
	case "size":
		q.WriteString("ORDER BY size_bytes DESC, sort_name ASC, item_id ASC ")
	}
	q.WriteString("LIMIT ?")
	args = append(args, limit+1)
	return q.String(), args
}

func queryDriveSearchRows(ctx context.Context, tx *sql.Tx, fromWhere string, baseArgs []any, parsed parsedSearchQuery, sortBy string, after *searchCursor, limit int) ([]driveSearchRow, error) {
	query, args := buildDriveSearchPageQuery(fromWhere, baseArgs, parsed, sortBy, after, limit)
	sqlRows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("drive search: execute query: %w", err)
	}
	defer sqlRows.Close()

	rows := make([]driveSearchRow, 0, limit+1)
	for sqlRows.Next() {
		var (
			itemID, parentID, relPath, kind  string
			sizeBytes, modifiedNs            int64
			starredInt                       int64
			expiresAtUnix                    int64
			rankScore                        float64
			hlName, hlPath, hlBody, sortName string
		)
		if err := sqlRows.Scan(
			&itemID, &parentID, &relPath, &kind, &sizeBytes,
			&modifiedNs, &starredInt, &expiresAtUnix,
			&rankScore, &hlName, &hlPath, &hlBody, &sortName,
		); err != nil {
			return nil, fmt.Errorf("drive search: scan row: %w", err)
		}
		name := path.Base(relPath)
		ext := fileExtension(name, kind)
		cat, mediaType, _ := mediaClassification(name, kind)
		hit := SearchHit{
			ID:            itemID,
			ParentID:      parentID,
			Name:          name,
			Kind:          kind,
			SizeBytes:     sizeBytes,
			Path:          relPath,
			Extension:     ext,
			MediaCategory: cat,
			MediaType:     mediaType,
			Starred:       starredInt != 0,
			Hidden:        pathClassification(relPath, kind) == hidden,
			InTrash:       parsed.inTrash,
			NameHighlight: fts.Highlights(hlName, name),
			PathHighlight: fts.Highlights(hlPath, relPath),
			BodySnippet:   fts.Snippet(hlBody),
		}
		if kind == "file" && modifiedNs != 0 {
			mod := time.Unix(0, modifiedNs).UTC()
			hit.ModifiedAt = &mod
		}
		if parsed.inTrash && expiresAtUnix > 0 {
			exp := time.Unix(expiresAtUnix, 0).UTC()
			hit.ExpiresAt = &exp
		}
		rows = append(rows, driveSearchRow{
			hit:      hit,
			rank:     rankScore,
			modified: modifiedNs,
			size:     sizeBytes,
			sortName: sortName,
		})
	}
	if err := sqlRows.Err(); err != nil {
		return nil, fmt.Errorf("drive search: iterate rows: %w", err)
	}
	return rows, nil
}

func encodeSearchCursor(fingerprint, sortBy string, row driveSearchRow) pagination.Cursor {
	return encodeSearchPosition(fingerprint, sortBy, searchCursor{
		rank: row.rank, modified: row.modified, size: row.size,
		name: row.sortName, id: row.hit.ID,
	})
}

func encodeSearchPosition(fingerprint, sortBy string, row searchCursor) pagination.Cursor {
	var primary string
	switch sortBy {
	case "relevance":
		primary = strconv.FormatFloat(row.rank, 'g', 17, 64)
	case "newest", "oldest":
		primary = strconv.FormatInt(row.modified, 10)
	case "size":
		primary = strconv.FormatInt(row.size, 10)
	case "name":
		primary = ""
	}
	return pagination.Cursor{
		Timestamp: fingerprint + "\x00" + primary + "\x00" + row.name,
		ID:        row.id,
	}
}

func decodeSearchCursor(raw, fingerprint, sortBy string) (searchCursor, error) {
	c, err := pagination.DecodeCursor(raw)
	if err != nil {
		return searchCursor{}, err
	}
	return decodeSearchPosition(c, fingerprint, sortBy)
}

func decodeSearchPosition(c pagination.Cursor, fingerprint, sortBy string) (searchCursor, error) {
	if _, err := id.Parse(id.PrefixItem, c.ID); err != nil {
		return searchCursor{}, pagination.ErrInvalidCursor
	}
	rest, ok := strings.CutPrefix(c.Timestamp, fingerprint+"\x00")
	if !ok {
		return searchCursor{}, pagination.ErrInvalidCursor
	}
	primary, sortName, ok := strings.Cut(rest, "\x00")
	if !ok {
		return searchCursor{}, pagination.ErrInvalidCursor
	}
	out := searchCursor{name: sortName, id: c.ID}
	switch sortBy {
	case "relevance":
		v, err := strconv.ParseFloat(primary, 64)
		if err != nil {
			return searchCursor{}, pagination.ErrInvalidCursor
		}
		out.rank = v
	case "newest", "oldest":
		v, err := strconv.ParseInt(primary, 10, 64)
		if err != nil {
			return searchCursor{}, pagination.ErrInvalidCursor
		}
		out.modified = v
	case "size":
		v, err := strconv.ParseInt(primary, 10, 64)
		if err != nil {
			return searchCursor{}, pagination.ErrInvalidCursor
		}
		out.size = v
	case "name":
		if primary != "" {
			return searchCursor{}, pagination.ErrInvalidCursor
		}
	}
	return out, nil
}
