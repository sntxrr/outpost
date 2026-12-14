package drive

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// driveHybridVectorK bounds the workspace-partitioned vec0 k-NN candidate
	// fetch for Drive hybrid search.
	driveHybridVectorK = 256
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
	Tags          []string         `json:"tags,omitempty" nullable:"false" doc:"Merged deduplicated normalized tags (explicit and content-sourced) without a leading hash."`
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
	Tags               []string
	Type               string
	Ext                string
	Folder             string
	FolderID           string
	InTrash            bool
	IncludeHidden      bool
	ExcludeNoteFolders bool
	Sort               string
	Cursor             string
	Limit              int
	QueryVector        []float32
	QueryVectorIndexID int64
	QueryVectorModel   string
	SkipSemantic       bool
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

	parsed, err := parseSearchQuery(opts)
	if err != nil {
		return results, err
	}
	fingerprint := searchCursorFingerprint(workspaceID, opts, parsed.anyTags, sortBy)
	freeText := embeddings.ExtractPositiveFreeText(opts.Query)
	hybridEligible := sortBy == "relevance" &&
		!parsed.inTrash &&
		parsed.hasUserFilter &&
		len(parsed.positiveTerms) > 0 &&
		embeddings.HasMinSemanticQueryChars(freeText)

	var (
		after       *searchCursor
		hybridAfter *embeddings.HybridCursor
		hybridFP    string
		activeIdx   embeddings.Index
		embSvc      *embeddings.Service
		wantHybrid  bool
	)
	if hybridEligible {
		if svc := s.embeddings.Load(); svc != nil && svc.Enabled() {
			embSvc = svc
		}
	}

	if opts.Cursor != "" {
		if embeddings.IsHybridCursor(opts.Cursor) {
			if embSvc == nil {
				return results, pagination.ErrInvalidCursor
			}
			idx, ok, err := embSvc.ActiveIndex(ctx)
			if err != nil {
				s.logDriveSearchEmbeddingsWarning(ctx, "drive search active index lookup failed; rejecting hybrid cursor", err, "embeddings active index lookup failed")
				return results, pagination.ErrInvalidCursor
			}
			if !ok {
				return results, pagination.ErrInvalidCursor
			}
			activeIdx = idx
			hybridFP = driveHybridCursorFingerprint(workspaceID, opts, parsed.anyTags, sortBy, activeIdx.ID)
			decoded, err := embeddings.DecodeHybridCursor(opts.Cursor, hybridFP)
			if err != nil {
				return results, err
			}
			if _, err := id.Parse(id.PrefixItem, decoded.ItemID); err != nil {
				return results, pagination.ErrInvalidCursor
			}
			hybridAfter = &decoded
			wantHybrid = true
		} else {
			decoded, err := decodeSearchCursor(opts.Cursor, fingerprint, sortBy)
			if err != nil {
				return results, err
			}
			after = &decoded
		}
	} else if embSvc != nil && !opts.SkipSemantic {
		idx, ok, err := embSvc.ActiveIndex(ctx)
		if err != nil {
			s.logDriveSearchEmbeddingsWarning(ctx, "drive search active index lookup failed; falling back to FTS5", err, "embeddings active index lookup failed")
		} else if ok {
			activeIdx = idx
			hybridFP = driveHybridCursorFingerprint(workspaceID, opts, parsed.anyTags, sortBy, activeIdx.ID)
			wantHybrid = true
		}
	}

	if wantHybrid {
		hybridResults, usedHybrid, err := s.searchDriveHybrid(ctx, workspaceID, opts, parsed, sortBy, freeText, fingerprint, hybridFP, activeIdx, embSvc, hybridAfter, limit)
		if err != nil {
			return results, err
		}
		if usedHybrid {
			return hybridResults, nil
		}
		if hybridAfter != nil {
			return results, pagination.ErrInvalidCursor
		}
	}

	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		latestSeq, err := wsync.LatestSeqTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		if opts.FolderID != "" {
			folder, err := findDriveSearchScopeFolder(ctx, q, workspaceID, opts.FolderID, parsed.includeHidden, parsed.excludeNoteFolders)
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
		matchExpr := buildDriveFTSMatchForSchema(wsToken, parsed, s.driveFTSTagsEnabled)
		nowUnix := s.clock.Now().Unix()

		fromWhere, baseArgs := buildDriveSearchFromWhere(workspaceID, matchExpr, parsed, nowUnix, s.driveTagsEnabled)

		var total int
		if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) "+fromWhere, baseArgs...).Scan(&total); err != nil {
			return fmt.Errorf("drive search: count matches: %w", err)
		}
		results.TotalCount = total

		rows, err := queryDriveSearchRows(ctx, tx, fromWhere, baseArgs, parsed, sortBy, after, limit, s.driveFTSTagsEnabled)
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
		if err := s.attachDriveSearchHitTagsTx(ctx, q, workspaceID, hits); err != nil {
			return err
		}
		results.Items = hits
		results.NextCursor = page.NextCursor
		results.HasMore = page.HasMore
		results.LatestSeq = latestSeq
		return nil
	})
	return results, err
}

func (s *Service) logDriveSearchEmbeddingsWarning(ctx context.Context, msg string, err error, fallback string) {
	if s.logger == nil || err == nil {
		return
	}
	s.logger.WarnContext(ctx, msg,
		"error_summary", logging.SummarizeError(err.Error(), fallback),
	)
}

func driveHybridCursorFingerprint(workspaceID string, opts SearchOptions, anyTags []string, sortBy string, indexID int64) string {
	extra := make([]string, 0, 11+len(anyTags))
	extra = append(extra,
		"drive",
		opts.Type,
		opts.Ext,
		opts.Folder,
		opts.FolderID,
		boolString(opts.InTrash),
		boolString(opts.IncludeHidden),
		boolString(opts.ExcludeNoteFolders),
		sortBy,
		strconv.FormatInt(indexID, 10),
		strconv.Itoa(len(anyTags)),
	)
	extra = append(extra, anyTags...)
	return embeddings.HybridFingerprint(workspaceID, "UTC", opts.Query, extra...)
}

func (s *Service) searchDriveHybrid(
	ctx context.Context,
	workspaceID string,
	opts SearchOptions,
	parsed parsedSearchQuery,
	sortBy string,
	freeText string,
	ftsFingerprint string,
	hybridFP string,
	activeIdx embeddings.Index,
	embSvc *embeddings.Service,
	hybridAfter *embeddings.HybridCursor,
	limit int,
) (SearchResults, bool, error) {
	var results SearchResults

	// Validate FolderID before making any outbound query-embedding call so a
	// missing folder returns ErrNotFound without contacting the embedding service.
	if opts.FolderID != "" {
		if err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
			_, err := findDriveSearchScopeFolder(ctx, sqlcgen.New(tx), workspaceID, opts.FolderID, parsed.includeHidden, parsed.excludeNoteFolders)
			return err
		}); err != nil {
			return results, false, err
		}
	}

	// Obtain the query vector either from unified search pass-through or by
	// embedding directly with the interactive timeout. Never mix vectors across
	// models or index generations.
	var queryVec []float32
	if len(opts.QueryVector) > 0 {
		if len(opts.QueryVector) != activeIdx.Dimensions {
			return results, false, nil
		}
		if opts.QueryVectorIndexID != 0 && opts.QueryVectorIndexID != activeIdx.ID {
			return results, false, nil
		}
		if opts.QueryVectorModel != "" && opts.QueryVectorModel != activeIdx.Model {
			return results, false, nil
		}
		queryVec = opts.QueryVector
	} else if opts.SkipSemantic {
		return results, false, nil
	} else {
		qe, ok := embSvc.EmbedQuery(ctx, freeText)
		if !ok {
			return results, false, nil
		}
		if qe.IndexID != activeIdx.ID {
			if hybridAfter != nil {
				return results, false, pagination.ErrInvalidCursor
			}
			reloaded, err := embSvc.Store().GetIndex(ctx, qe.IndexID)
			if err != nil {
				s.logDriveSearchEmbeddingsWarning(ctx, "drive search could not load embedded active index; falling back to FTS5", err, "embeddings index lookup failed")
				return results, false, nil
			}
			activeIdx = reloaded
			hybridFP = driveHybridCursorFingerprint(workspaceID, opts, parsed.anyTags, sortBy, activeIdx.ID)
		}
		queryVec = qe.Vector
	}

	rawVecHits, err := embSvc.Store().SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     activeIdx.ID,
		WorkspaceID: workspaceID,
		ItemKind:    embeddings.ItemKindDrive,
		QueryVector: queryVec,
		K:           driveHybridVectorK,
	})
	if err != nil {
		s.logDriveSearchEmbeddingsWarning(ctx, "drive search vector query failed; falling back to FTS5", err, "embeddings vector search failed")
		return results, false, nil
	}

	chunkHits := make([]embeddings.VectorChunkHit, len(rawVecHits))
	for i, h := range rawVecHits {
		chunkHits[i] = embeddings.VectorChunkHit{
			ItemID:      h.ItemID,
			ChunkIndex:  h.ChunkIndex,
			Similarity:  h.Similarity,
			ExcerptText: h.ExcerptText,
		}
	}
	vecItemHits := embeddings.FilterAndDedupeVectorHits(chunkHits, activeIdx.SimilarityFloor)
	if len(vecItemHits) == 0 && hybridAfter == nil {
		// No Drive vectors cleared the similarity floor; keep exact FTS5 path.
		return results, false, nil
	}

	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		latestSeq, err := wsync.LatestSeqTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		if opts.FolderID != "" {
			folder, err := findDriveSearchScopeFolder(ctx, q, workspaceID, opts.FolderID, parsed.includeHidden, parsed.excludeNoteFolders)
			if err != nil {
				return err
			}
			parsed.includeExactFolders = appendUnique(parsed.includeExactFolders, folder.RelPath)
		}

		wsToken := fts.WorkspaceToken(workspaceID)
		matchExpr := buildDriveFTSMatchForSchema(wsToken, parsed, s.driveFTSTagsEnabled)
		nowUnix := s.clock.Now().Unix()

		fromWhere, baseArgs := buildDriveSearchFromWhere(workspaceID, matchExpr, parsed, nowUnix, s.driveTagsEnabled)

		canonicalByID, err := loadFilteredDriveSemanticCandidatesTx(ctx, tx, workspaceID, wsToken, parsed, vecItemHits, s.noteMetadataEnabled, s.driveTagsEnabled, s.driveFTSTagsEnabled)
		if err != nil {
			return err
		}

		filteredVecHits := make([]embeddings.VectorItemHit, 0, len(canonicalByID))
		for _, vh := range vecItemHits {
			if _, ok := canonicalByID[vh.ItemID]; ok {
				filteredVecHits = append(filteredVecHits, vh)
			}
		}

		if len(filteredVecHits) == 0 && hybridAfter == nil {
			// Every vector candidate was excluded by Drive SQL filters; serve
			// the exact FTS5 page inside the same snapshot transaction.
			var exactFTSCount int
			if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) "+fromWhere, baseArgs...).Scan(&exactFTSCount); err != nil {
				return fmt.Errorf("drive search: count matches: %w", err)
			}
			rows, err := queryDriveSearchRows(ctx, tx, fromWhere, baseArgs, parsed, sortBy, nil, limit, s.driveFTSTagsEnabled)
			if err != nil {
				return err
			}
			page, err := pagination.BuildPage(rows, limit, func(row driveSearchRow) pagination.Cursor {
				return encodeSearchCursor(ftsFingerprint, sortBy, row)
			})
			if err != nil {
				return err
			}
			hits := make([]SearchHit, 0, len(page.Items))
			for _, row := range page.Items {
				hits = append(hits, row.hit)
			}
			if err := s.attachDriveSearchHitTagsTx(ctx, q, workspaceID, hits); err != nil {
				return err
			}
			results = SearchResults{
				Page: pagination.Page[SearchHit]{
					Items:      hits,
					NextCursor: page.NextCursor,
					HasMore:    page.HasMore,
				},
				TotalCount: exactFTSCount,
				LatestSeq:  latestSeq,
			}
			return nil
		}

		// Rank all exact FTS5 matches using a lightweight ID-only scan (deferring
		// highlight/snippet hydration until after pagination) so every exact match
		// remains reachable across pages and late FTS+vector overlaps fuse cleanly.
		ftsIDs, err := queryDriveSearchRankIDsTx(ctx, tx, fromWhere, baseArgs, s.driveFTSTagsEnabled)
		if err != nil {
			return err
		}
		exactFTSCount := len(ftsIDs)
		ftsHits := make([]embeddings.FTSHit, len(ftsIDs))
		for i, itemID := range ftsIDs {
			ftsHits[i] = embeddings.FTSHit{
				ItemID: itemID,
				Rank:   i + 1,
			}
		}

		fused := embeddings.FuseRRF(ftsHits, filteredVecHits, embeddings.DefaultRRFOptions())
		totalCount := embeddings.HybridTotalCount(exactFTSCount, fused)

		page, err := embeddings.PaginateFusedHits(fused, hybridFP, hybridAfter, limit, time.Time{})
		if err != nil {
			return err
		}

		pageFTSIDs := make([]string, 0, len(page.Items))
		for _, fh := range page.Items {
			if !fh.SemanticOnly {
				pageFTSIDs = append(pageFTSIDs, fh.ItemID)
			}
		}
		ftsByID, err := loadDriveFTSPageHitsByIDTx(ctx, tx, fromWhere, baseArgs, pageFTSIDs)
		if err != nil {
			return err
		}

		hits := make([]SearchHit, 0, len(page.Items))
		for _, fh := range page.Items {
			if !fh.SemanticOnly {
				if hit, ok := ftsByID[fh.ItemID]; ok {
					hits = append(hits, hit)
				}
				continue
			}
			hit, ok := canonicalByID[fh.ItemID]
			if !ok {
				continue
			}
			if excerpt := strings.TrimSpace(fh.ExcerptText); excerpt != "" {
				hit.BodySnippet = &HighlightedText{
					Text:  excerpt,
					Spans: make([]HighlightSpan, 0),
				}
			}
			hits = append(hits, hit)
		}
		if err := s.attachDriveSearchHitTagsTx(ctx, q, workspaceID, hits); err != nil {
			return err
		}

		results = SearchResults{
			Page: pagination.Page[SearchHit]{
				Items:      hits,
				NextCursor: page.NextCursor,
				HasMore:    page.HasMore,
			},
			TotalCount: totalCount,
			LatestSeq:  latestSeq,
		}
		return nil
	})
	if err != nil {
		return results, false, err
	}
	return results, true, nil
}

func driveBM25Expr(ftsTagsEnabled bool) string {
	if ftsTagsEnabled {
		// Column order: ws_token, item_id, name, rel_path, extension, media_category, body_text, tags.
		return "bm25(drive_fts, 0.0, 0.0, 10.0, 4.0, 6.0, 3.0, 1.0, 8.0)"
	}
	return "bm25(drive_fts, 0.0, 0.0, 10.0, 4.0, 6.0, 3.0, 1.0)"
}

func queryDriveSearchRankIDsTx(ctx context.Context, tx *sql.Tx, fromWhere string, baseArgs []any, ftsTagsEnabled bool) ([]string, error) {
	query := `SELECT di.id AS item_id,
	` + driveBM25Expr(ftsTagsEnabled) + ` AS rank_score,
	lower(CASE WHEN instr(di.rel_path, '/') > 0 THEN substr(di.rel_path, length(rtrim(di.rel_path, replace(di.rel_path, '/', ''))) + 1) ELSE di.rel_path END) AS sort_name
` + fromWhere + ` ORDER BY rank_score ASC, sort_name ASC, item_id ASC`
	rows, err := tx.QueryContext(ctx, query, baseArgs...)
	if err != nil {
		return nil, fmt.Errorf("drive search: rank FTS matches: %w", err)
	}
	defer rows.Close()

	ids := make([]string, 0)
	for rows.Next() {
		var (
			itemID    string
			rankScore float64
			sortName  string
		)
		if err := rows.Scan(&itemID, &rankScore, &sortName); err != nil {
			return nil, fmt.Errorf("drive search: scan ranked FTS id: %w", err)
		}
		ids = append(ids, itemID)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("drive search: iterate ranked FTS ids: %w", err)
	}
	return ids, nil
}

func loadDriveFTSPageHitsByIDTx(ctx context.Context, tx *sql.Tx, fromWhere string, baseArgs []any, itemIDs []string) (map[string]SearchHit, error) {
	out := make(map[string]SearchHit, len(itemIDs))
	if len(itemIDs) == 0 {
		return out, nil
	}
	rawIDs, err := json.Marshal(itemIDs)
	if err != nil {
		return nil, fmt.Errorf("drive search: marshal FTS page ids: %w", err)
	}
	query := `SELECT di.id AS item_id, di.parent_id, di.rel_path, di.kind, di.size_bytes,
	di.modified_ns, (ds.item_id IS NOT NULL) AS starred,
	highlight(drive_fts, 2, ?, ?) AS hl_name,
	highlight(drive_fts, 3, ?, ?) AS hl_path,
	COALESCE(snippet(drive_fts, 6, ?, ?, '…', 24), '') AS hl_body
` + fromWhere + ` AND di.id IN (SELECT value FROM json_each(?))`

	args := make([]any, 0, len(baseArgs)+7)
	args = append(args, fts.HighlightStart, fts.HighlightEnd, fts.HighlightStart, fts.HighlightEnd, fts.HighlightStart, fts.HighlightEnd)
	args = append(args, baseArgs...)
	args = append(args, string(rawIDs))

	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("drive search: hydrate FTS page hits: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var (
			itemID, parentID, relPath, kind string
			sizeBytes, modifiedNs           int64
			starredInt                      int64
			hlName, hlPath, hlBody          string
		)
		if err := rows.Scan(&itemID, &parentID, &relPath, &kind, &sizeBytes, &modifiedNs, &starredInt, &hlName, &hlPath, &hlBody); err != nil {
			return nil, fmt.Errorf("drive search: scan hydrated FTS hit: %w", err)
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
			InTrash:       false,
			NameHighlight: fts.Highlights(hlName, name),
			PathHighlight: fts.Highlights(hlPath, relPath),
			BodySnippet:   fts.Snippet(hlBody),
		}
		if kind == "file" && modifiedNs != 0 {
			mod := time.Unix(0, modifiedNs).UTC()
			hit.ModifiedAt = &mod
		}
		out[itemID] = hit
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("drive search: iterate hydrated FTS hits: %w", err)
	}
	return out, nil
}

func loadFilteredDriveSemanticCandidatesTx(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID string,
	wsToken string,
	parsed parsedSearchQuery,
	candidates []embeddings.VectorItemHit,
	noteMetadataEnabled bool,
	driveTagsEnabled bool,
	ftsTagsEnabled bool,
) (map[string]SearchHit, error) {
	out := make(map[string]SearchHit)
	if len(candidates) == 0 {
		return out, nil
	}

	ids := make([]string, 0, len(candidates))
	for _, c := range candidates {
		if c.ItemID != "" {
			ids = append(ids, c.ItemID)
		}
	}
	if len(ids) == 0 {
		return out, nil
	}
	rawIDs, err := json.Marshal(ids)
	if err != nil {
		return nil, fmt.Errorf("drive search: marshal semantic candidate ids: %w", err)
	}

	var b strings.Builder
	args := make([]any, 0, 16)
	b.WriteString(`SELECT di.id AS item_id, di.parent_id, di.rel_path, di.kind, di.size_bytes,
	di.modified_ns, (ds.item_id IS NOT NULL) AS starred
FROM json_each(?) AS cand
JOIN drive_items AS di ON di.workspace_id = ? AND di.id = cand.value
JOIN drive_fts_entries AS fe ON fe.workspace_id = di.workspace_id AND fe.item_id = di.id
JOIN drive_fts ON drive_fts.rowid = fe.fts_rowid
LEFT JOIN drive_stars AS ds ON ds.workspace_id = di.workspace_id AND ds.item_id = di.id
WHERE di.workspace_id = ?
AND di.kind = 'file'
AND di.missing_since = 0
AND (di.rel_path < '.trash/' OR di.rel_path >= '.trash0')
AND di.classification <> 'external_tool'
AND drive_fts.body_text IS NOT NULL
AND trim(drive_fts.body_text, ' ' || char(9) || char(10) || char(13)) <> ''`)
	args = append(args, string(rawIDs), workspaceID, workspaceID)

	if noteMetadataEnabled {
		b.WriteString(` AND NOT EXISTS (
			SELECT 1 FROM eligible_notes AS en
			WHERE en.workspace_id = di.workspace_id AND en.item_id = di.id
		)`)
	}
	if parsed.onlyHidden {
		b.WriteString(" AND di.classification = 'hidden'")
	} else if parsed.includeHidden {
		b.WriteString(" AND di.classification IN ('visible', 'hidden')")
	} else {
		b.WriteString(" AND di.classification = 'visible'")
	}

	args = appendDriveSearchFilterClauses(&b, args, parsed, "di.rel_path", "di.kind", driveTagsEnabled)

	if len(parsed.excludedTerms) > 0 {
		exclMatch := fts.Match(wsToken, driveFTSColumns(ftsTagsEnabled), nil, parsed.excludedTerms)
		b.WriteString(` AND EXISTS (
			SELECT 1 FROM drive_fts
			WHERE drive_fts.rowid = fe.fts_rowid
			  AND drive_fts MATCH ?
		)`)
		args = append(args, exclMatch)
	}

	sqlRows, err := tx.QueryContext(ctx, b.String(), args...)
	if err != nil {
		return nil, fmt.Errorf("drive search: filter semantic candidates: %w", err)
	}
	defer sqlRows.Close()

	for sqlRows.Next() {
		var (
			itemID, parentID, relPath, kind string
			sizeBytes, modifiedNs           int64
			starredInt                      int64
		)
		if err := sqlRows.Scan(&itemID, &parentID, &relPath, &kind, &sizeBytes, &modifiedNs, &starredInt); err != nil {
			return nil, fmt.Errorf("drive search: scan semantic candidate: %w", err)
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
			InTrash:       false,
			NameHighlight: HighlightedText{Text: name, Spans: make([]HighlightSpan, 0)},
			PathHighlight: HighlightedText{Text: relPath, Spans: make([]HighlightSpan, 0)},
		}
		if kind == "file" && modifiedNs != 0 {
			mod := time.Unix(0, modifiedNs).UTC()
			hit.ModifiedAt = &mod
		}
		out[itemID] = hit
	}
	if err := sqlRows.Err(); err != nil {
		return nil, fmt.Errorf("drive search: iterate semantic candidates: %w", err)
	}
	return out, nil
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

func findDriveSearchScopeFolder(ctx context.Context, q *sqlcgen.Queries, workspaceID, folderID string, includeHidden, excludeNoteFolders bool) (sqlcgen.DriveItem, error) {
	row, err := findSearchScopeFolder(ctx, q, workspaceID, folderID, includeHidden)
	if err != nil {
		return sqlcgen.DriveItem{}, err
	}
	if excludeNoteFolders && IsNoteFolderPath(row.RelPath) {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	return row, nil
}

func buildDriveSearchFromWhere(workspaceID, matchExpr string, parsed parsedSearchQuery, nowUnix int64, driveTagsEnabled bool) (string, []any) {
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

	kindCol := "di.kind"
	if parsed.inTrash {
		kindCol = "dt.kind"
	}

	args = appendDriveSearchFilterClauses(&b, args, parsed, pathExpr, kindCol, driveTagsEnabled)
	return b.String(), args
}

const driveNoteFolderMarkdownSQL = `(
	di.kind = 'file'
	AND di.classification = 'visible'
	AND length(di.name) > 3
	AND lower(di.name) LIKE '%.md'
	AND EXISTS (
		SELECT 1 FROM active_note_folders AS nf
		WHERE nf.workspace_id = di.workspace_id
		  AND di.rel_path >= nf.rel_path || '/'
		  AND di.rel_path < nf.rel_path || '0'
	)
)`

func appendDriveSearchFilterClauses(b *strings.Builder, args []any, parsed parsedSearchQuery, pathExpr, kindCol string, driveTagsEnabled bool) []any {
	if parsed.excludeNoteFolders {
		b.WriteString(" AND " + pathExpr + " <> 'Notes' AND (" + pathExpr + " < 'Notes/' OR " + pathExpr + " >= 'Notes0')")
	}
	if parsed.onlyStarred {
		b.WriteString(" AND ds.item_id IS NOT NULL")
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

	if len(parsed.anyTags) > 0 || len(parsed.includeTags) > 0 || len(parsed.excludeTags) > 0 {
		if !driveTagsEnabled {
			if len(parsed.anyTags) > 0 || len(parsed.includeTags) > 0 {
				b.WriteString(" AND 0")
			}
		} else {
			if !parsed.inTrash {
				b.WriteString(" AND NOT " + driveNoteFolderMarkdownSQL)
			}
			if len(parsed.anyTags) > 0 {
				b.WriteString(` AND EXISTS (
					SELECT 1 FROM drive_item_tag_paths AS tp
					WHERE tp.workspace_id = di.workspace_id
					  AND tp.item_id = di.id
					  AND tp.path IN (`)
				for i, tag := range parsed.anyTags {
					if i > 0 {
						b.WriteString(", ")
					}
					b.WriteByte('?')
					args = append(args, tag)
				}
				b.WriteString("))")
			}
			const driveTagPredicate = `EXISTS (
				SELECT 1 FROM drive_item_tag_paths AS tp
				WHERE tp.workspace_id = di.workspace_id
				  AND tp.item_id = di.id
				  AND tp.path = ?)`
			for _, tag := range parsed.includeTags {
				b.WriteString(" AND " + driveTagPredicate)
				args = append(args, tag)
			}
			for _, tag := range parsed.excludeTags {
				b.WriteString(" AND NOT " + driveTagPredicate)
				args = append(args, tag)
			}
		}
	}

	return args
}

type driveSearchRow struct {
	hit      SearchHit
	rank     float64
	modified int64
	size     int64
	sortName string
}

func buildDriveSearchPageQuery(fromWhere string, baseArgs []any, parsed parsedSearchQuery, sortBy string, after *searchCursor, limit int, ftsTagsEnabled bool) (string, []any) {
	bm25Expr := driveBM25Expr(ftsTagsEnabled)
	var selectCols string
	if parsed.inTrash {
		selectCols = `SELECT dt.item_id, '' AS parent_id, dt.original_path AS rel_path, dt.kind, dt.size_bytes,
	di.modified_ns, (ds.item_id IS NOT NULL) AS starred, dt.expires_at,
	CASE WHEN ? THEN ` + bm25Expr + ` ELSE 0.0 END AS rank_score,
	highlight(drive_fts, 2, ?, ?) AS hl_name,
	highlight(drive_fts, 3, ?, ?) AS hl_path,
	CASE WHEN ? THEN COALESCE(snippet(drive_fts, 6, ?, ?, '…', 24), '') ELSE '' END AS hl_body `
	} else {
		selectCols = `SELECT di.id AS item_id, di.parent_id, di.rel_path, di.kind, di.size_bytes,
	di.modified_ns, (ds.item_id IS NOT NULL) AS starred, 0 AS expires_at,
	CASE WHEN ? THEN ` + bm25Expr + ` ELSE 0.0 END AS rank_score,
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

func queryDriveSearchRows(ctx context.Context, tx *sql.Tx, fromWhere string, baseArgs []any, parsed parsedSearchQuery, sortBy string, after *searchCursor, limit int, ftsTagsEnabled bool) ([]driveSearchRow, error) {
	query, args := buildDriveSearchPageQuery(fromWhere, baseArgs, parsed, sortBy, after, limit, ftsTagsEnabled)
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
