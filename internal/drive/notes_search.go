package drive

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type NoteSearchOptions struct {
	Query              string
	Tags               []string
	Folder             string
	FolderID           string
	Sort               string
	Cursor             string
	Limit              int
	QueryVector        []float32
	QueryVectorIndexID int64
	QueryVectorModel   string
}

type NoteSearchHit struct {
	ID             string           `json:"id"`
	NoteFolderID   string           `json:"note_folder_id"`
	Title          string           `json:"title"`
	Path           string           `json:"path"`
	ModifiedAt     *time.Time       `json:"modified_at,omitempty"`
	TitleHighlight HighlightedText  `json:"title_highlight"`
	PathHighlight  HighlightedText  `json:"path_highlight"`
	Snippet        *HighlightedText `json:"snippet,omitempty" doc:"Plain-text excerpt and Unicode code point highlights."`
}

type NoteSearchResults struct {
	pagination.Page[NoteSearchHit]
	TotalCount int `json:"total_count" doc:"Total matching Notes in the authenticated Workspace."`
}

type parsedNoteSearch struct {
	parsedSearchQuery
	anyTags       []string
	includeTags   []string
	excludeTags   []string
	propertyName  string
	propertyValue string
}

func parseNoteSearch(opts NoteSearchOptions) (parsedNoteSearch, error) {
	parsed := parsedNoteSearch{parsedSearchQuery: parseSearchQuery(SearchOptions{
		Folder: opts.Folder, FolderID: opts.FolderID,
	})}
	anyTags, err := noteTagFilters(opts.Tags)
	if err != nil {
		return parsed, err
	}
	parsed.anyTags = anyTags
	// An equality expression is a standalone filter. Normal text search,
	// including a quoted expression, continues to use the regular lexer.
	if name, value, ok := strings.Cut(opts.Query, " = "); ok {
		name, value = strings.TrimSpace(name), strings.TrimSpace(value)
		if name != "" && value != "" && !strings.ContainsRune(name, '"') {
			if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
				value = value[1 : len(value)-1]
			}
			parsed.propertyName, parsed.propertyValue = notePropertyKey(name), notePropertyKey(value)
			parsed.hasUserFilter = true
			return parsed, nil
		}
	}
	for _, lex := range fts.Lex(opts.Query) {
		if !lex.Quoted {
			key, value, filter := splitFilterOperator(lex.Text)
			if filter && key == "folder" && applyFilterOperator(&parsed.parsedSearchQuery, key, value, lex.Negated) {
				continue
			}
			if filter && key == "tag" {
				tag, err := noteTagFilter(value)
				if err != nil {
					return parsed, err
				}
				if lex.Negated {
					parsed.excludeTags = appendUnique(parsed.excludeTags, tag)
				} else {
					parsed.includeTags = appendUnique(parsed.includeTags, tag)
				}
				continue
			}
		}
		addSearchTextTerm(&parsed.parsedSearchQuery, lex.Text, lex.Quoted, lex.Negated)
	}
	parsed.hasUserFilter = parsed.hasUserFilter || len(parsed.anyTags) > 0 || len(parsed.includeTags) > 0 || len(parsed.excludeTags) > 0
	return parsed, nil
}

func (s *Service) SearchNotes(ctx context.Context, workspaceID string, opts NoteSearchOptions) (NoteSearchResults, error) {
	results := NoteSearchResults{Page: pagination.Page[NoteSearchHit]{Items: []NoteSearchHit{}}}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return results, err
	}
	limit, err := pagination.NormalizeLimit(opts.Limit)
	if err != nil {
		return results, err
	}
	sortBy := opts.Sort
	if sortBy == "" {
		sortBy = "relevance"
	}
	switch sortBy {
	case "relevance", "newest", "oldest", "name":
	default:
		return results, ErrInvalidSearch
	}
	parsed, err := parseNoteSearch(opts)
	if err != nil {
		return results, err
	}
	fpParts := make([]string, 0, 7+len(parsed.anyTags))
	fpParts = append(fpParts, "notes", workspaceID, opts.Query, opts.Folder, opts.FolderID, sortBy, strconv.Itoa(len(parsed.anyTags)))
	fpParts = append(fpParts, parsed.anyTags...)
	fingerprint := searchFingerprint(fpParts...)
	// Freeze the recency calculation for subsequent pages of this search.
	rankDay := s.clock.Now().Unix() / 86400
	var after *searchCursor
	if opts.Cursor != "" {
		key, err := pagination.DecodeCursor(opts.Cursor)
		if err != nil {
			return results, err
		}
		day, rest, ok := strings.Cut(key.Timestamp, "\x00")
		dayFromCursor, err := strconv.ParseInt(day, 10, 64)
		if !ok || err != nil || dayFromCursor > rankDay {
			return results, pagination.ErrInvalidCursor
		}
		rankDay = dayFromCursor
		key.Timestamp = rest
		position, err := decodeSearchPosition(key, searchFingerprint(fingerprint, day), sortBy)
		if err != nil {
			return results, err
		}
		after = &position
	}
	if !parsed.hasUserFilter {
		return results, nil
	}

	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if opts.FolderID != "" {
			folder, err := findSearchScopeFolder(ctx, sqlcgen.New(tx), workspaceID, opts.FolderID, false)
			if err != nil {
				return err
			}
			parsed.includeExactFolders = append(parsed.includeExactFolders, folder.RelPath)
		}
		fromWhere, args := buildNoteSearchFromWhere(workspaceID, parsed, s.notePropertiesEnabled)
		if err := tx.QueryRowContext(ctx, "SELECT count(*) "+fromWhere, args...).Scan(&results.TotalCount); err != nil {
			return fmt.Errorf("Notes search: count matches: %w", err)
		}
		rows, err := queryNoteSearchRows(ctx, tx, fromWhere, args, len(parsed.positiveTerms) > 0, sortBy, rankDay, after, limit, s.notePropertiesEnabled)
		if err != nil {
			return err
		}
		day := strconv.FormatInt(rankDay, 10)
		page, err := pagination.BuildPage(rows, limit, func(row noteSearchRow) pagination.Cursor {
			cursor := encodeSearchPosition(searchFingerprint(fingerprint, day), sortBy, row.position)
			cursor.Timestamp = day + "\x00" + cursor.Timestamp
			return cursor
		})
		if err != nil {
			return err
		}
		for _, row := range page.Items {
			results.Items = append(results.Items, row.hit)
		}
		results.HasMore, results.NextCursor = page.HasMore, page.NextCursor
		return nil
	})
	return results, err
}

func buildNoteSearchFromWhere(workspaceID string, parsed parsedNoteSearch, propertiesEnabled bool) (string, []any) {
	var query strings.Builder
	query.WriteString(`FROM notes_fts
CROSS JOIN notes_fts_entries AS entry ON entry.fts_rowid = notes_fts.rowid AND entry.item_id = notes_fts.item_id
CROSS JOIN indexed_note_metadata AS note ON note.workspace_id = entry.workspace_id AND note.item_id = entry.item_id
WHERE notes_fts MATCH ? AND note.workspace_id = ?`)
	columns := "{title name headings tags aliases rel_path body_text"
	if propertiesEnabled {
		columns += " properties"
	}
	args := []any{fts.Match(fts.WorkspaceToken(workspaceID), columns+"}", parsed.positiveTerms, parsed.excludedTerms), workspaceID}
	if parsed.propertyName != "" {
		if propertiesEnabled {
			query.WriteString(` AND EXISTS (
				SELECT 1 FROM note_search_properties AS property, json_each(property.values_json) AS scalar
				WHERE property.fts_rowid = entry.fts_rowid AND property.name_key = ? AND scalar.value = ?
			)`)
			args = append(args, parsed.propertyName, parsed.propertyValue)
		} else {
			query.WriteString(" AND 0")
		}
	}
	for _, folder := range parsed.includeExactFolders {
		prefix := folder + "/"
		query.WriteString(" AND substr(note.rel_path, 1, ?) = ?")
		args = append(args, utf8.RuneCountInString(prefix), prefix)
	}
	for _, folder := range parsed.includeFolders {
		query.WriteString(" AND ")
		args = appendNoteFolderPredicate(&query, args, folder)
	}
	for _, folder := range parsed.excludeFolders {
		query.WriteString(" AND NOT ")
		args = appendNoteFolderPredicate(&query, args, folder)
	}
	if len(parsed.anyTags) > 0 {
		query.WriteString(` AND EXISTS (SELECT 1 FROM note_tag_paths AS tag
		WHERE tag.workspace_id = note.workspace_id AND tag.item_id = note.item_id AND tag.path IN (`)
		for i, tag := range parsed.anyTags {
			if i > 0 {
				query.WriteString(", ")
			}
			query.WriteByte('?')
			args = append(args, tag)
		}
		query.WriteString("))")
	}
	const tagPredicate = `EXISTS (SELECT 1 FROM note_tag_paths AS tag
		WHERE tag.workspace_id = note.workspace_id AND tag.item_id = note.item_id AND tag.path = ?)`
	for _, tag := range parsed.includeTags {
		query.WriteString(" AND " + tagPredicate)
		args = append(args, tag)
	}
	for _, tag := range parsed.excludeTags {
		query.WriteString(" AND NOT " + tagPredicate)
		args = append(args, tag)
	}
	return query.String(), args
}

func appendNoteFolderPredicate(query *strings.Builder, args []any, folder string) []any {
	prefix := folder + "/"
	query.WriteString("(substr(lower(note.rel_path), 1, ?) = lower(?)")
	args = append(args, utf8.RuneCountInString(prefix), prefix)
	if !strings.ContainsRune(folder, '/') {
		query.WriteString(" OR instr(lower(note.rel_path), lower(?)) > 0")
		args = append(args, "/"+prefix)
	}
	query.WriteByte(')')
	return args
}

type noteSearchRow struct {
	hit      NoteSearchHit
	position searchCursor
}

func buildNoteSearchPageQuery(fromWhere string, baseArgs []any, hasText bool, sortBy string, rankDay int64, after *searchCursor, limit int, propertiesEnabled bool) (string, []any) {
	// Recency can increase the magnitude of the negative BM25 score by at
	// most 10%, with half the extra weight at a month old.
	var query strings.Builder
	query.WriteString(`WITH matched AS (
	SELECT note.item_id, note.note_folder_id, note.title, note.rel_path, note.modified_ns, lower(note.name) AS sort_name,
		CASE WHEN ?1 THEN bm25(notes_fts, 0, 0, 12, 6, 5, 4, 6, 2, 1) *
			(1.0 + 0.1 / (1.0 + max(0.0, ?2 - note.modified_ns / 86400000000000.0) / 30.0))
		ELSE 0.0 END AS rank_score,
		highlight(notes_fts, 2, ?3, ?4) AS hl_title,
		highlight(notes_fts, 7, ?3, ?4) AS hl_path,
		CASE WHEN ?1 THEN snippet(notes_fts, 8, ?3, ?4, '…', 24) ELSE '' END AS hl_body,
		CASE WHEN ?1 THEN snippet(notes_fts, 4, ?3, ?4, '…', 24) ELSE '' END AS hl_headings,
		CASE WHEN ?1 THEN snippet(notes_fts, 6, ?3, ?4, '…', 24) ELSE '' END AS hl_aliases,
		CASE WHEN ?1 THEN snippet(notes_fts, 5, ?3, ?4, '…', 24) ELSE '' END AS hl_tags,`)
	if propertiesEnabled {
		query.WriteString(" CASE WHEN ?1 THEN snippet(notes_fts, 9, ?3, ?4, '…', 24) ELSE '' END AS hl_properties ")
	} else {
		query.WriteString(" '' AS hl_properties ")
	}
	query.WriteString(fromWhere)
	query.WriteString(`)
	SELECT item_id, note_folder_id, title, rel_path, modified_ns, sort_name, rank_score, hl_title, hl_path, hl_body, hl_headings, hl_aliases, hl_tags, hl_properties
	FROM matched `)
	args := []any{hasText, rankDay, fts.HighlightStart, fts.HighlightEnd}
	args = append(args, baseArgs...)

	order := "sort_name, item_id"
	var primary any
	var column, comparison, direction string
	switch sortBy {
	case "relevance":
		column, comparison, direction = "rank_score", ">", " ASC"
	case "oldest":
		column, comparison, direction = "modified_ns", ">", " ASC"
	case "newest":
		column, comparison, direction = "modified_ns", "<", " DESC"
	}
	if column != "" {
		order = column + direction + ", " + order
	}
	if after != nil {
		if column == "" {
			query.WriteString("WHERE (sort_name, item_id) > (?, ?) ")
		} else {
			primary = after.modified
			if sortBy == "relevance" {
				primary = after.rank
			}
			query.WriteString("WHERE (" + column + " " + comparison + " ? OR (" + column + " = ? AND (sort_name, item_id) > (?, ?))) ")
			args = append(args, primary, primary)
		}
		args = append(args, after.name, after.id)
	}
	query.WriteString("ORDER BY " + order + " LIMIT ?")
	args = append(args, limit+1)
	return query.String(), args
}

func queryNoteSearchRows(ctx context.Context, tx *sql.Tx, fromWhere string, baseArgs []any, hasText bool, sortBy string, rankDay int64, after *searchCursor, limit int, propertiesEnabled bool) ([]noteSearchRow, error) {
	query, args := buildNoteSearchPageQuery(fromWhere, baseArgs, hasText, sortBy, rankDay, after, limit, propertiesEnabled)
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("Notes search: execute query: %w", err)
	}
	defer rows.Close()
	hits := make([]noteSearchRow, 0, limit+1)
	for rows.Next() {
		var row noteSearchRow
		var title, path, body, headings, aliases, tags, properties string
		hit, pos := &row.hit, &row.position
		if err := rows.Scan(&hit.ID, &hit.NoteFolderID, &hit.Title, &hit.Path, &pos.modified, &pos.name, &pos.rank, &title, &path, &body, &headings, &aliases, &tags, &properties); err != nil {
			return nil, fmt.Errorf("Notes search: scan row: %w", err)
		}
		pos.id = hit.ID
		if pos.modified != 0 {
			modified := time.Unix(0, pos.modified).UTC()
			hit.ModifiedAt = &modified
		}
		hit.TitleHighlight = fts.Highlights(title, hit.Title)
		hit.PathHighlight = fts.Highlights(path, hit.Path)
		for _, snippet := range []string{body, headings, aliases, tags, properties} {
			if excerpt := fts.Snippet(snippet); excerpt != nil {
				hit.Snippet = excerpt
				break
			}
		}
		hits = append(hits, row)
	}
	return hits, rows.Err()
}
