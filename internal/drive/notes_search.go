package drive

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	// hybridNoteVecCandidateK caps the number of matching Note chunks fetched
	// from vec0 before deduplicating per Note and filtering against SQLite.
	hybridNoteVecCandidateK = 200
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
	SkipSemantic       bool
}

type NoteSearchHit struct {
	ID             string           `json:"id"`
	NoteFolderID   string           `json:"note_folder_id"`
	Title          string           `json:"title"`
	Path           string           `json:"path"`
	ModifiedAt     *time.Time       `json:"modified_at,omitempty"`
	Tags           []string         `json:"tags,omitempty" nullable:"false" doc:"Normalized inline and YAML tags without a leading hash."`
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
	baseParsed, err := parseSearchQuery(SearchOptions{
		Folder: opts.Folder, FolderID: opts.FolderID,
	})
	if err != nil {
		return parsedNoteSearch{}, err
	}
	parsed := parsedNoteSearch{parsedSearchQuery: baseParsed}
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
			if tag, shorthandNeg, ok := notemeta.ParseSearchTagShorthand(lex.Text, false); ok && !(lex.Negated && shorthandNeg) {
				if lex.Negated || shorthandNeg {
					parsed.excludeTags = appendUnique(parsed.excludeTags, tag)
				} else {
					parsed.includeTags = appendUnique(parsed.includeTags, tag)
				}
				continue
			}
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
	// Freeze the recency calculation for subsequent pages of this search.
	rankDay := s.clock.Now().Unix() / 86400
	if res, handled, err := s.trySearchNotesHybrid(ctx, workspaceID, opts, parsed, sortBy, limit, rankDay); handled || err != nil {
		return res, err
	}

	fpParts := make([]string, 0, 7+len(parsed.anyTags))
	fpParts = append(fpParts, "notes", workspaceID, opts.Query, opts.Folder, opts.FolderID, sortBy, strconv.Itoa(len(parsed.anyTags)))
	fpParts = append(fpParts, parsed.anyTags...)
	fingerprint := searchFingerprint(fpParts...)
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
	args = appendNoteFilterPredicates(&query, args, parsed)
	return query.String(), args
}

func appendNoteFilterPredicates(query *strings.Builder, args []any, parsed parsedNoteSearch) []any {
	for _, folder := range parsed.includeExactFolders {
		prefix := folder + "/"
		query.WriteString(" AND substr(note.rel_path, 1, ?) = ?")
		args = append(args, utf8.RuneCountInString(prefix), prefix)
	}
	for _, folder := range parsed.includeFolders {
		query.WriteString(" AND ")
		args = appendNoteFolderPredicate(query, args, folder)
	}
	for _, folder := range parsed.excludeFolders {
		query.WriteString(" AND NOT ")
		args = appendNoteFolderPredicate(query, args, folder)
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
	return args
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
	SELECT note.item_id, note.note_folder_id, note.title, note.rel_path, note.modified_ns, note.tags AS note_tags, lower(note.name) AS sort_name,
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
	SELECT item_id, note_folder_id, title, rel_path, modified_ns, note_tags, sort_name, rank_score, hl_title, hl_path, hl_body, hl_headings, hl_aliases, hl_tags, hl_properties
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
		var noteTagsJSON, title, path, body, headings, aliases, tags, properties string
		hit, pos := &row.hit, &row.position
		if err := rows.Scan(&hit.ID, &hit.NoteFolderID, &hit.Title, &hit.Path, &pos.modified, &noteTagsJSON, &pos.name, &pos.rank, &title, &path, &body, &headings, &aliases, &tags, &properties); err != nil {
			return nil, fmt.Errorf("Notes search: scan row: %w", err)
		}
		pos.id = hit.ID
		hit.Tags = unmarshalNoteTags(noteTagsJSON)
		populateNoteHitHighlights(hit, pos.modified, title, path, body, headings, aliases, tags, properties)
		hits = append(hits, row)
	}
	return hits, rows.Err()
}

func unmarshalNoteTags(raw string) []string {
	if raw == "" || raw == "[]" || raw == "null" {
		return nil
	}
	var tags []string
	if err := json.Unmarshal([]byte(raw), &tags); err != nil || len(tags) == 0 {
		return nil
	}
	return tags
}

func populateNoteHitHighlights(hit *NoteSearchHit, modifiedNs int64, title, path, body, headings, aliases, tags, properties string) {
	if modifiedNs != 0 {
		modified := time.Unix(0, modifiedNs).UTC()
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
}

func noteSearchHybridFingerprint(workspaceID string, opts NoteSearchOptions, parsed parsedNoteSearch, sortBy string, indexID int64) string {
	extras := make([]string, 0, 6+len(parsed.anyTags))
	extras = append(extras,
		"notes",
		sortBy,
		strconv.FormatInt(indexID, 10),
		opts.Folder,
		opts.FolderID,
		strconv.Itoa(len(parsed.anyTags)),
	)
	extras = append(extras, parsed.anyTags...)
	return embeddings.HybridFingerprint(workspaceID, "", opts.Query, extras...)
}

func (s *Service) trySearchNotesHybrid(
	ctx context.Context,
	workspaceID string,
	opts NoteSearchOptions,
	parsed parsedNoteSearch,
	sortBy string,
	limit int,
	rankDay int64,
) (NoteSearchResults, bool, error) {
	var empty NoteSearchResults
	if (opts.SkipSemantic && opts.Cursor == "") || !s.embeddingsTableEnabled || sortBy != "relevance" || !parsed.hasUserFilter || parsed.propertyName != "" || len(parsed.positiveTerms) == 0 {
		return empty, false, nil
	}
	embSvc := s.embeddings.Load()
	if embSvc == nil || !embSvc.Enabled() {
		return empty, false, nil
	}
	freeText := embeddings.ExtractPositiveFreeText(opts.Query)
	if !embeddings.HasMinSemanticQueryChars(freeText) {
		return empty, false, nil
	}
	// Non-hybrid cursors (for example an FTS5 fallback cursor from page 1 or a
	// malformed cursor) stay on the FTS5 path so malformed tokens return 422
	// without making any embedding network call.
	if opts.Cursor != "" && !embeddings.IsHybridCursor(opts.Cursor) {
		return empty, false, nil
	}

	activeIdx, hasActive, err := embSvc.ActiveIndex(ctx)
	if err != nil {
		if s.logger != nil {
			s.logger.WarnContext(ctx, "notes embeddings active index lookup failed; falling back to FTS5",
				"error_summary", logging.SummarizeError(err.Error(), "notes embeddings active index lookup failed"),
			)
		}
		return empty, false, nil
	}
	if !hasActive {
		return empty, false, nil
	}

	hybridFP := noteSearchHybridFingerprint(workspaceID, opts, parsed, sortBy, activeIdx.ID)
	var hybridAfter *embeddings.HybridCursor
	if opts.Cursor != "" {
		decoded, err := embeddings.DecodeHybridCursor(opts.Cursor, hybridFP)
		if err != nil {
			return empty, true, err
		}
		if decoded.RefTime.IsZero() {
			return empty, true, embeddings.ErrInvalidHybridCursor
		}
		dayFromCursor := decoded.RefTime.Unix() / 86400
		if dayFromCursor > rankDay {
			return empty, true, embeddings.ErrInvalidHybridCursor
		}
		rankDay = dayFromCursor
		hybridAfter = &decoded
	}

	var queryVec []float32
	if len(opts.QueryVector) > 0 {
		if (opts.QueryVectorIndexID != 0 && opts.QueryVectorIndexID != activeIdx.ID) ||
			(opts.QueryVectorModel != "" && opts.QueryVectorModel != activeIdx.Model) ||
			len(opts.QueryVector) != activeIdx.Dimensions {
			if s.logger != nil {
				s.logger.WarnContext(ctx, "notes search pre-embedded query vector mismatch; falling back to FTS5",
					"query_index_id", opts.QueryVectorIndexID,
					"active_index_id", activeIdx.ID,
					"query_dimensions", len(opts.QueryVector),
					"active_dimensions", activeIdx.Dimensions,
				)
			}
		} else {
			queryVec = opts.QueryVector
		}
	} else if !opts.SkipSemantic {
		if qe, ok := embSvc.EmbedQuery(ctx, freeText); ok {
			if qe.IndexID == activeIdx.ID && qe.Model == activeIdx.Model && len(qe.Vector) == activeIdx.Dimensions {
				queryVec = qe.Vector
			} else if hybridAfter == nil && qe.IndexID > 0 && qe.Model == activeIdx.Model && len(qe.Vector) > 0 {
				if newIdx, idxErr := embSvc.Store().GetIndex(ctx, qe.IndexID); idxErr == nil &&
					newIdx.Status == embeddings.IndexStatusActive &&
					newIdx.Model == qe.Model &&
					len(qe.Vector) == newIdx.Dimensions {
					activeIdx = newIdx
					hybridFP = noteSearchHybridFingerprint(workspaceID, opts, parsed, sortBy, activeIdx.ID)
					queryVec = qe.Vector
				}
			}
		}
	}

	var dedupedVecHits []embeddings.VectorItemHit
	if len(queryVec) > 0 {
		rawVecHits, vecErr := embSvc.Store().SearchVectors(ctx, embeddings.VectorSearchOptions{
			IndexID:     activeIdx.ID,
			WorkspaceID: workspaceID,
			ItemKind:    embeddings.ItemKindNote,
			QueryVector: queryVec,
			K:           hybridNoteVecCandidateK,
		})
		if vecErr != nil {
			if s.logger != nil {
				s.logger.WarnContext(ctx, "notes vector search failed; falling back to FTS5",
					"error_summary", logging.SummarizeError(vecErr.Error(), "notes vector search failed"),
				)
			}
			queryVec = nil
		} else if len(rawVecHits) > 0 {
			chunkHits := make([]embeddings.VectorChunkHit, len(rawVecHits))
			for i, vh := range rawVecHits {
				chunkHits[i] = embeddings.VectorChunkHit{
					ItemID:      vh.ItemID,
					ChunkIndex:  vh.ChunkIndex,
					Similarity:  vh.Similarity,
					ExcerptText: vh.ExcerptText,
				}
			}
			dedupedVecHits = embeddings.FilterAndDedupeVectorHits(chunkHits, activeIdx.SimilarityFloor)
		}
	}

	if len(queryVec) == 0 && hybridAfter == nil {
		// Silent fallback to the exact FTS5 path on query-embed or vector-search failure.
		return empty, false, nil
	}
	if len(queryVec) == 0 && hybridAfter != nil && !hybridAfter.SemanticOnly && hybridAfter.FTSRank > 0 {
		// Page 2+ fallback after an embed/vector failure: normalize the cursor
		// to its FTS-only RRF score so dual-matched items from earlier pages do
		// not drop below the cursor score and re-appear as duplicates.
		rrfOpts := embeddings.DefaultRRFOptions()
		adjusted := *hybridAfter
		adjusted.Score = rrfOpts.FTSWeight / (rrfOpts.K + float64(hybridAfter.FTSRank))
		adjusted.VecRank = 0
		hybridAfter = &adjusted
	}

	res, err := s.searchNotesHybridTx(ctx, workspaceID, opts, parsed, limit, rankDay, hybridFP, hybridAfter, dedupedVecHits)
	return res, true, err
}

func (s *Service) searchNotesHybridTx(
	ctx context.Context,
	workspaceID string,
	opts NoteSearchOptions,
	parsed parsedNoteSearch,
	limit int,
	rankDay int64,
	hybridFP string,
	hybridAfter *embeddings.HybridCursor,
	dedupedVecHits []embeddings.VectorItemHit,
) (NoteSearchResults, error) {
	results := NoteSearchResults{Page: pagination.Page[NoteSearchHit]{Items: []NoteSearchHit{}}}

	err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if opts.FolderID != "" {
			folder, err := findSearchScopeFolder(ctx, sqlcgen.New(tx), workspaceID, opts.FolderID, false)
			if err != nil {
				return err
			}
			parsed.includeExactFolders = append(parsed.includeExactFolders, folder.RelPath)
		}

		fromWhere, baseArgs := buildNoteSearchFromWhere(workspaceID, parsed, s.notePropertiesEnabled)

		ftsIDs, err := queryNoteFTSCandidateIDs(ctx, tx, fromWhere, baseArgs, rankDay)
		if err != nil {
			return err
		}
		exactFTSCount := len(ftsIDs)

		ftsHits := make([]embeddings.FTSHit, len(ftsIDs))
		for i, id := range ftsIDs {
			ftsHits[i] = embeddings.FTSHit{ItemID: id, Rank: i + 1}
		}

		var filteredVecHits []embeddings.VectorItemHit
		if len(dedupedVecHits) > 0 {
			candidateIDs := make([]string, len(dedupedVecHits))
			for i, h := range dedupedVecHits {
				candidateIDs[i] = h.ItemID
			}
			allowed, err := filterNoteVectorCandidates(ctx, tx, workspaceID, parsed, s.notePropertiesEnabled, candidateIDs)
			if err != nil {
				return err
			}
			filteredVecHits = make([]embeddings.VectorItemHit, 0, len(allowed))
			for _, h := range dedupedVecHits {
				if _, ok := allowed[h.ItemID]; ok {
					filteredVecHits = append(filteredVecHits, h)
				}
			}
		}

		fused := embeddings.FuseRRF(ftsHits, filteredVecHits, embeddings.DefaultRRFOptions())
		results.TotalCount = embeddings.HybridTotalCount(exactFTSCount, fused)

		refTime := time.Unix(rankDay*86400, 0).UTC()
		page, err := embeddings.PaginateFusedHits(fused, hybridFP, hybridAfter, limit, refTime)
		if err != nil {
			return err
		}

		var ftsPageIDs []string
		var semPageIDs []string
		semExcerptByID := make(map[string]string)
		for _, h := range page.Items {
			if h.SemanticOnly {
				semPageIDs = append(semPageIDs, h.ItemID)
				semExcerptByID[h.ItemID] = h.ExcerptText
			} else {
				ftsPageIDs = append(ftsPageIDs, h.ItemID)
			}
		}

		hitByID := make(map[string]NoteSearchHit, len(page.Items))
		if len(ftsPageIDs) > 0 {
			ftsHitMap, err := hydrateNoteFTSHits(ctx, tx, fromWhere, baseArgs, s.notePropertiesEnabled, ftsPageIDs)
			if err != nil {
				return err
			}
			for id, hit := range ftsHitMap {
				hitByID[id] = hit
			}
		}
		if len(semPageIDs) > 0 {
			semHitMap, err := hydrateNoteSemanticHits(ctx, tx, workspaceID, semPageIDs, semExcerptByID)
			if err != nil {
				return err
			}
			for id, hit := range semHitMap {
				hitByID[id] = hit
			}
		}

		for _, h := range page.Items {
			if hit, ok := hitByID[h.ItemID]; ok {
				results.Items = append(results.Items, hit)
			}
		}
		results.HasMore, results.NextCursor = page.HasMore, page.NextCursor
		return nil
	})
	return results, err
}

func queryNoteFTSCandidateIDs(ctx context.Context, tx *sql.Tx, fromWhere string, baseArgs []any, rankDay int64) ([]string, error) {
	query := `SELECT note.item_id ` + fromWhere + `
	ORDER BY bm25(notes_fts, 0, 0, 12, 6, 5, 4, 6, 2, 1) *
		(1.0 + 0.1 / (1.0 + max(0.0, ? - note.modified_ns / 86400000000000.0) / 30.0)) ASC,
		lower(note.name) ASC,
		note.item_id ASC`
	args := make([]any, 0, len(baseArgs)+1)
	args = append(args, baseArgs...)
	args = append(args, rankDay)

	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("Notes hybrid search: query FTS candidates: %w", err)
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var itemID string
		if err := rows.Scan(&itemID); err != nil {
			return nil, fmt.Errorf("Notes hybrid search: scan FTS candidate id: %w", err)
		}
		ids = append(ids, itemID)
	}
	return ids, rows.Err()
}

func filterNoteVectorCandidates(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID string,
	parsed parsedNoteSearch,
	propertiesEnabled bool,
	candidateIDs []string,
) (map[string]struct{}, error) {
	rawIDs, err := json.Marshal(candidateIDs)
	if err != nil {
		return nil, err
	}

	var (
		query string
		args  []any
	)
	if len(parsed.excludedTerms) > 0 {
		filterParsed := parsed
		filterParsed.positiveTerms = nil
		filterParsed.propertyName = ""
		filterFromWhere, filterArgs := buildNoteSearchFromWhere(workspaceID, filterParsed, propertiesEnabled)
		query = "SELECT note.item_id " + filterFromWhere + " AND note.item_id IN (SELECT value FROM json_each(?))"
		args = append(slices.Clone(filterArgs), string(rawIDs))
	} else {
		var b strings.Builder
		b.WriteString(`SELECT note.item_id
FROM json_each(?) AS cand
JOIN indexed_note_metadata AS note
  ON note.workspace_id = ? AND note.item_id = cand.value
JOIN notes_fts_entries AS entry
  ON entry.workspace_id = note.workspace_id AND entry.item_id = note.item_id
JOIN notes_fts
  ON notes_fts.rowid = entry.fts_rowid
 AND notes_fts.item_id = entry.item_id
 AND notes_fts.ws_token = ?
WHERE 1 = 1`)
		args = []any{string(rawIDs), workspaceID, fts.WorkspaceToken(workspaceID)}
		args = appendNoteFilterPredicates(&b, args, parsed)
		query = b.String()
	}

	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("Notes hybrid search: filter vector candidates: %w", err)
	}
	defer rows.Close()

	allowed := make(map[string]struct{}, len(candidateIDs))
	for rows.Next() {
		var itemID string
		if err := rows.Scan(&itemID); err != nil {
			return nil, fmt.Errorf("Notes hybrid search: scan filtered vector id: %w", err)
		}
		allowed[itemID] = struct{}{}
	}
	return allowed, rows.Err()
}

func hydrateNoteFTSHits(
	ctx context.Context,
	tx *sql.Tx,
	fromWhere string,
	baseArgs []any,
	propertiesEnabled bool,
	itemIDs []string,
) (map[string]NoteSearchHit, error) {
	rawIDs, err := json.Marshal(itemIDs)
	if err != nil {
		return nil, err
	}
	var b strings.Builder
	b.WriteString(`SELECT note.item_id, note.note_folder_id, note.title, note.rel_path, note.modified_ns, note.tags,
	highlight(notes_fts, 2, ?, ?) AS hl_title,
	highlight(notes_fts, 7, ?, ?) AS hl_path,
	snippet(notes_fts, 8, ?, ?, '…', 24) AS hl_body,
	snippet(notes_fts, 4, ?, ?, '…', 24) AS hl_headings,
	snippet(notes_fts, 6, ?, ?, '…', 24) AS hl_aliases,
	snippet(notes_fts, 5, ?, ?, '…', 24) AS hl_tags,`)
	args := make([]any, 0, 14+len(baseArgs)+1)
	for range 6 {
		args = append(args, fts.HighlightStart, fts.HighlightEnd)
	}
	if propertiesEnabled {
		b.WriteString(" snippet(notes_fts, 9, ?, ?, '…', 24) AS hl_properties ")
		args = append(args, fts.HighlightStart, fts.HighlightEnd)
	} else {
		b.WriteString(" '' AS hl_properties ")
	}
	b.WriteString(fromWhere)
	b.WriteString(" AND note.item_id IN (SELECT value FROM json_each(?))")
	args = append(args, baseArgs...)
	args = append(args, string(rawIDs))

	rows, err := tx.QueryContext(ctx, b.String(), args...)
	if err != nil {
		return nil, fmt.Errorf("Notes hybrid search: hydrate FTS hits: %w", err)
	}
	defer rows.Close()

	out := make(map[string]NoteSearchHit, len(itemIDs))
	for rows.Next() {
		var (
			hit                                                                  NoteSearchHit
			modifiedNs                                                           int64
			noteTagsJSON, title, path, body, headings, aliases, tags, properties string
		)
		if err := rows.Scan(
			&hit.ID, &hit.NoteFolderID, &hit.Title, &hit.Path, &modifiedNs, &noteTagsJSON,
			&title, &path, &body, &headings, &aliases, &tags, &properties,
		); err != nil {
			return nil, fmt.Errorf("Notes hybrid search: scan hydrated FTS hit: %w", err)
		}
		hit.Tags = unmarshalNoteTags(noteTagsJSON)
		populateNoteHitHighlights(&hit, modifiedNs, title, path, body, headings, aliases, tags, properties)
		out[hit.ID] = hit
	}
	return out, rows.Err()
}

func hydrateNoteSemanticHits(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID string,
	itemIDs []string,
	excerptByID map[string]string,
) (map[string]NoteSearchHit, error) {
	rawIDs, err := json.Marshal(itemIDs)
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, `
		SELECT note.item_id, note.note_folder_id, note.title, note.rel_path, note.modified_ns, note.tags
		FROM json_each(?) AS req
		JOIN indexed_note_metadata AS note
		  ON note.workspace_id = ? AND note.item_id = req.value
	`, string(rawIDs), workspaceID)
	if err != nil {
		return nil, fmt.Errorf("Notes hybrid search: hydrate semantic hits: %w", err)
	}
	defer rows.Close()

	out := make(map[string]NoteSearchHit, len(itemIDs))
	for rows.Next() {
		var (
			hit          NoteSearchHit
			modifiedNs   int64
			noteTagsJSON string
		)
		if err := rows.Scan(&hit.ID, &hit.NoteFolderID, &hit.Title, &hit.Path, &modifiedNs, &noteTagsJSON); err != nil {
			return nil, fmt.Errorf("Notes hybrid search: scan hydrated semantic hit: %w", err)
		}
		hit.Tags = unmarshalNoteTags(noteTagsJSON)
		if modifiedNs != 0 {
			modified := time.Unix(0, modifiedNs).UTC()
			hit.ModifiedAt = &modified
		}
		hit.TitleHighlight = HighlightedText{Text: hit.Title, Spans: make([]HighlightSpan, 0)}
		hit.PathHighlight = HighlightedText{Text: hit.Path, Spans: make([]HighlightSpan, 0)}
		if excerpt := embeddings.Excerpt(excerptByID[hit.ID], 0); excerpt != "" {
			hit.Snippet = &HighlightedText{
				Text:  excerpt,
				Spans: make([]HighlightSpan, 0),
			}
		}
		out[hit.ID] = hit
	}
	return out, rows.Err()
}
