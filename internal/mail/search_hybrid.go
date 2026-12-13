package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	// hybridFTSCandidateLimit caps the top FTS5 candidates fused with semantic
	// hits in weighted RRF. Exact FTS5 matches beyond this cap are paged in
	// deterministic FTS5 order right after the fused top-K FTS5 section and
	// before semantic-only hits, so no exact match is ever dropped.
	hybridFTSCandidateLimit = 500

	// hybridVecCandidateK is the number of top Mail chunks requested from
	// vec0 before similarity-floor filtering, per-message deduplication, and
	// canonical SQL predicate filtering.
	hybridVecCandidateK = 200

	// hybridFilterBatchSize bounds SQLite IN (...) bind parameters when
	// content-hash deduplication fans one chunk out to many message IDs.
	hybridFilterBatchSize = 200
)

func (s *Service) embeddingsService() *embeddings.Service {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.embeddings
}

func mailHybridFingerprint(workspaceID, tz, raw string, indexID int64) string {
	return embeddings.HybridFingerprint(workspaceID, tz, raw, "mail", strconv.FormatInt(indexID, 10))
}

func (s *Service) resolveHybridQueryVector(
	ctx context.Context,
	embSvc *embeddings.Service,
	activeIdx embeddings.Index,
	freeText string,
	params SearchParams,
) (embeddings.Index, []float32, bool) {
	if params.SkipSemantic {
		return embeddings.Index{}, nil, false
	}
	if len(params.QueryVector) > 0 {
		if params.QueryVectorIndexID != 0 && params.QueryVectorIndexID != activeIdx.ID {
			return embeddings.Index{}, nil, false
		}
		if params.QueryVectorModel != "" && params.QueryVectorModel != activeIdx.Model {
			return embeddings.Index{}, nil, false
		}
		if _, err := embeddings.EncodeFloat32Vector(params.QueryVector, activeIdx.Dimensions); err != nil {
			return embeddings.Index{}, nil, false
		}
		return activeIdx, params.QueryVector, true
	}

	qe, ok := embSvc.EmbedQuery(ctx, freeText)
	if !ok {
		return embeddings.Index{}, nil, false
	}
	if qe.IndexID != activeIdx.ID {
		idx, err := embSvc.Store().GetIndex(ctx, qe.IndexID)
		if err != nil || idx.Status != embeddings.IndexStatusActive || idx.Model != qe.Model || idx.Dimensions != len(qe.Vector) {
			return embeddings.Index{}, nil, false
		}
		activeIdx = idx
	}
	return activeIdx, qe.Vector, true
}

func (s *Service) tryHybridSearch(
	ctx context.Context,
	workspaceID, raw, tz string,
	query mailSearchQuery,
	freeText string,
	params SearchParams,
	ref time.Time,
	limit, ftsCap int,
) (MailSearchResults, bool, error) {
	embSvc := s.embeddingsService()
	if embSvc == nil || !embSvc.Enabled() {
		return MailSearchResults{}, false, nil
	}

	activeIdx, hasActive, err := embSvc.ActiveIndex(ctx)
	if err != nil {
		if ctx.Err() == nil {
			s.logger.WarnContext(ctx, "mail search: embeddings active index lookup failed; falling back to FTS5",
				"error_summary", logging.SummarizeError(err.Error(), "embeddings index lookup failed"),
			)
		}
		return MailSearchResults{}, false, nil
	}
	if !hasActive {
		return MailSearchResults{}, false, nil
	}

	activeIdx, queryVec, ok := s.resolveHybridQueryVector(ctx, embSvc, activeIdx, freeText, params)
	if !ok {
		return MailSearchResults{}, false, nil
	}

	rawVecHits, err := embSvc.Store().SearchVectors(ctx, embeddings.VectorSearchOptions{
		IndexID:     activeIdx.ID,
		WorkspaceID: workspaceID,
		ItemKind:    embeddings.ItemKindMail,
		QueryVector: queryVec,
		K:           hybridVecCandidateK,
	})
	if err != nil {
		if ctx.Err() == nil {
			s.logger.WarnContext(ctx, "mail search: vector lookup failed; falling back to FTS5",
				"error_summary", logging.SummarizeError(err.Error(), "vector search failed"),
			)
		}
		return MailSearchResults{}, false, nil
	}

	dedupedVec := dedupeMailVectorHits(rawVecHits, activeIdx.SimilarityFloor)
	if len(dedupedVec) == 0 {
		// No vector hits survived the similarity floor: stay on the exact FTS5
		// path with standard FTS5 cursors and zero hybrid overhead on next pages.
		return MailSearchResults{}, false, nil
	}

	hybridFP := mailHybridFingerprint(workspaceID, tz, raw, activeIdx.ID)
	return s.executeHybridSearch(ctx, workspaceID, query, dedupedVec, hybridFP, ref, nil, limit, ftsCap)
}

func (s *Service) searchHybridWithCursor(
	ctx context.Context,
	workspaceID, raw, tz string,
	query mailSearchQuery,
	freeText string,
	params SearchParams,
	limit, ftsCap int,
) (MailSearchResults, error) {
	empty := MailSearchResults{Page: pagination.Page[MailSearchHit]{Items: []MailSearchHit{}}}
	embSvc := s.embeddingsService()
	if embSvc == nil || !embSvc.Enabled() {
		return empty, ErrInvalidSearchCursor
	}

	activeIdx, hasActive, err := embSvc.ActiveIndex(ctx)
	if err != nil {
		if ctx.Err() == nil {
			s.logger.WarnContext(ctx, "mail search: embeddings active index lookup failed",
				"error_summary", logging.SummarizeError(err.Error(), "embeddings index lookup failed"),
			)
		}
		return empty, fmt.Errorf("mail search: embeddings active index lookup: %w", err)
	}
	if !hasActive {
		return empty, ErrInvalidSearchCursor
	}

	hybridFP := mailHybridFingerprint(workspaceID, tz, raw, activeIdx.ID)
	hc, err := embeddings.DecodeHybridCursor(params.Cursor, hybridFP)
	if err != nil || (!id.IsValid(id.PrefixMessage, hc.ItemID) && !id.IsValid(id.PrefixMailDraft, hc.ItemID)) {
		return empty, ErrInvalidSearchCursor
	}

	ref := s.clock.Now().UTC()
	if !hc.RefTime.IsZero() {
		ref = hc.RefTime
	}

	var dedupedVec []embeddings.VectorItemHit
	if resolvedIdx, queryVec, ok := s.resolveHybridQueryVector(ctx, embSvc, activeIdx, freeText, params); ok && resolvedIdx.ID == activeIdx.ID {
		rawVecHits, vecErr := embSvc.Store().SearchVectors(ctx, embeddings.VectorSearchOptions{
			IndexID:     activeIdx.ID,
			WorkspaceID: workspaceID,
			ItemKind:    embeddings.ItemKindMail,
			QueryVector: queryVec,
			K:           hybridVecCandidateK,
		})
		if vecErr != nil {
			if ctx.Err() == nil {
				s.logger.WarnContext(ctx, "mail search: vector lookup failed; falling back to FTS5",
					"error_summary", logging.SummarizeError(vecErr.Error(), "vector search failed"),
				)
			}
		} else {
			dedupedVec = dedupeMailVectorHits(rawVecHits, activeIdx.SimilarityFloor)
		}
	}

	res, _, err := s.executeHybridSearch(ctx, workspaceID, query, dedupedVec, hybridFP, ref, &hc, limit, ftsCap)
	return res, err
}

func dedupeMailVectorHits(rawVecHits []embeddings.VectorHit, similarityFloor float64) []embeddings.VectorItemHit {
	if len(rawVecHits) == 0 {
		return nil
	}
	chunkHits := make([]embeddings.VectorChunkHit, 0, len(rawVecHits))
	for _, vh := range rawVecHits {
		chunkHits = append(chunkHits, embeddings.VectorChunkHit{
			ItemID:      vh.ItemID,
			ChunkIndex:  vh.ChunkIndex,
			Similarity:  vh.Similarity,
			ExcerptText: vh.ExcerptText,
		})
	}
	return embeddings.FilterAndDedupeVectorHits(chunkHits, similarityFloor)
}

type hybridFTSCandidate struct {
	id         string
	ftsRowID   int64
	folderName string
	folderRole string
}

type hybridVecCandidateMeta struct {
	folderName string
	folderRole string
	ftsRowID   int64
}

func buildMailHybridFTSCandidateSQL(built mailSearchSQL, ref time.Time, limit int) (string, []any) {
	return buildMailHybridFTSSliceSQL(built, ref, limit, 0)
}

func buildMailHybridFTSSliceSQL(built mailSearchSQL, ref time.Time, limit, offset int) (string, []any) {
	ageMsg := "(julianday(?) - julianday(m.received_at))"
	ageDraft := "(julianday(?) - julianday(d.updated_at))"
	msgSelect := "m.id, mail_fts.rowid, f.display_name, f.role, bm25(mail_fts, 0, 0, 10, 5, 3, 4, 1) * (1 + 0.25 / (1 + max(0, " + ageMsg + ") / 30.0)) AS score"
	draftSelect := "d.id, mail_fts.rowid, coalesce(df.display_name, 'Drafts'), 'drafts', bm25(mail_fts, 0, 0, 10, 5, 3, 4, 1) * (1 + 0.25 / (1 + max(0, " + ageDraft + ") / 30.0)) AS score"

	sqlText := "WITH matched (id, fts_rowid, folder_name, folder_role, score) AS (\nSELECT " +
		msgSelect + built.msgFrom + "\nUNION ALL\nSELECT " + draftSelect + built.draftFrom +
		"\n)\nSELECT id, fts_rowid, folder_name, folder_role FROM matched ORDER BY score, id LIMIT ?"

	refText := db.FormatTime(ref)
	args := make([]any, 0, 2+len(built.msgWhereArgs)+len(built.draftWhereArgs)+2)
	args = append(args, refText)
	args = append(args, built.msgWhereArgs...)
	args = append(args, refText)
	args = append(args, built.draftWhereArgs...)
	args = append(args, limit)
	if offset > 0 {
		sqlText += " OFFSET ?"
		args = append(args, offset)
	}
	return sqlText, args
}

func (s *Service) executeHybridSearch(
	ctx context.Context,
	workspaceID string,
	query mailSearchQuery,
	dedupedVec []embeddings.VectorItemHit,
	hybridFP string,
	ref time.Time,
	after *embeddings.HybridCursor,
	limit, ftsCap int,
) (MailSearchResults, bool, error) {
	result := MailSearchResults{Page: pagination.Page[MailSearchHit]{Items: []MailSearchHit{}}}
	if ftsCap <= 0 {
		ftsCap = hybridFTSCandidateLimit
	}
	wsToken := fts.WorkspaceToken(workspaceID)
	built := buildMailSearchSQL(workspaceID, query, ref, nil, ftsCap)
	ftsCandSQL, ftsCandArgs := buildMailHybridFTSCandidateSQL(built, ref, ftsCap)
	fullMatchExpr := fts.MatchColumns(wsToken, query.positive, query.excluded)
	rrfOpts := embeddings.DefaultRRFOptions()

	used := true
	err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		// 1. Layer-2 canonical SQL filtering on surviving vector candidates:
		// enforce workspace_id, draft-shadowing rules, default Trash/Spam
		// exclusion, all relational operators, and FTS-backed from:/to:/-exclude.
		survivingVec, vecMetaByID, err := filterMailVectorCandidatesTx(ctx, tx, workspaceID, wsToken, query, dedupedVec)
		if err != nil {
			return err
		}
		if after == nil && len(survivingVec) == 0 {
			// All vector candidates were eliminated by canonical filters: fall
			// back to the exact FTS5 path so no hybrid cursor is issued.
			used = false
			return nil
		}

		var exactFTSCount int
		if err := tx.QueryRowContext(ctx, built.countSQL, built.countArgs...).Scan(&exactFTSCount); err != nil {
			return fmt.Errorf("count mail hybrid search: %w", err)
		}

		// 2. Collect ranked top-K FTS5 candidates (lightweight: no highlight/snippet yet).
		ftsRows, err := tx.QueryContext(ctx, ftsCandSQL, ftsCandArgs...)
		if err != nil {
			return fmt.Errorf("mail hybrid fts search: %w", err)
		}
		var ftsHits []embeddings.FTSHit
		ftsMetaByID := make(map[string]hybridFTSCandidate)
		for ftsRows.Next() {
			var c hybridFTSCandidate
			if err := ftsRows.Scan(&c.id, &c.ftsRowID, &c.folderName, &c.folderRole); err != nil {
				_ = ftsRows.Close()
				return fmt.Errorf("scan mail hybrid fts hit: %w", err)
			}
			ftsHits = append(ftsHits, embeddings.FTSHit{
				ItemID: c.id,
				Rank:   len(ftsHits) + 1,
			})
			ftsMetaByID[c.id] = c
		}
		if err := ftsRows.Close(); err != nil {
			return err
		}
		if err := ftsRows.Err(); err != nil {
			return err
		}

		// 3. When exactFTSCount exceeds the fused top-K cap, drop any vector
		// candidate that already matches FTS5 beyond the cap from survivingVec
		// so it is paged in its true FTS5 tail position with FTS5 highlights
		// (never mislabeled as semantic-only or double-counted in TotalCount).
		if exactFTSCount > len(ftsHits) && len(survivingVec) > 0 {
			filtered := survivingVec[:0]
			for _, vh := range survivingVec {
				if _, inTopFTS := ftsMetaByID[vh.ItemID]; inTopFTS {
					filtered = append(filtered, vh)
					continue
				}
				meta, ok := vecMetaByID[vh.ItemID]
				if ok && meta.ftsRowID != 0 {
					matchedFTS, err := mailFTSRowMatchesTx(ctx, tx, fullMatchExpr, meta.ftsRowID)
					if err != nil {
						return err
					}
					if matchedFTS {
						continue
					}
				}
				filtered = append(filtered, vh)
			}
			survivingVec = filtered
			if after == nil && len(survivingVec) == 0 {
				used = false
				return nil
			}
		}

		// 4. Fuse top-K FTS5 + surviving semantic candidates via weighted RRF.
		fused := embeddings.FuseRRF(ftsHits, survivingVec, rrfOpts)
		result.TotalCount = embeddings.HybridTotalCount(exactFTSCount, fused)

		// 5. If exactFTSCount exceeds the top-K FTS cap and this page reaches
		// past the fused top-K FTS section, splice in the needed slice of FTS5
		// tail rows (FTSRank > len(ftsHits), SemanticOnly=false) so every exact
		// FTS5 match remains reachable with full highlights before semantic-only hits.
		if exactFTSCount > len(ftsHits) && (after == nil || !after.SemanticOnly) {
			var afterHit embeddings.FusedHit
			if after != nil {
				afterHit = embeddings.FusedHit{
					ItemID:       after.ItemID,
					Score:        after.Score,
					FTSRank:      after.FTSRank,
					VecRank:      after.VecRank,
					SemanticOnly: after.SemanticOnly,
				}
			}
			topFTSEnd := 0
			remainingTopFTS := 0
			for i, h := range fused {
				if h.SemanticOnly {
					break
				}
				topFTSEnd = i + 1
				if after == nil || embeddings.CompareFusedHits(h, afterHit) > 0 {
					remainingTopFTS++
				}
			}
			if remainingTopFTS < limit+1 {
				tailOffset := len(ftsHits)
				if after != nil && after.FTSRank >= len(ftsHits) {
					tailOffset = after.FTSRank
				}
				tailNeeded := (limit + 1) - remainingTopFTS
				if tailOffset < exactFTSCount && tailNeeded > 0 {
					tailSQL, tailArgs := buildMailHybridFTSSliceSQL(built, ref, tailNeeded, tailOffset)
					tailRows, err := tx.QueryContext(ctx, tailSQL, tailArgs...)
					if err != nil {
						return fmt.Errorf("mail hybrid fts tail search: %w", err)
					}
					var tailHits []embeddings.FusedHit
					for tailRows.Next() {
						var c hybridFTSCandidate
						if err := tailRows.Scan(&c.id, &c.ftsRowID, &c.folderName, &c.folderRole); err != nil {
							_ = tailRows.Close()
							return fmt.Errorf("scan mail hybrid fts tail hit: %w", err)
						}
						rank := tailOffset + len(tailHits) + 1
						ftsMetaByID[c.id] = c
						tailHits = append(tailHits, embeddings.FusedHit{
							ItemID:       c.id,
							Score:        rrfOpts.FTSWeight / (rrfOpts.K + float64(rank)),
							FTSRank:      rank,
							VecRank:      0,
							SemanticOnly: false,
						})
					}
					if err := tailRows.Close(); err != nil {
						return err
					}
					if err := tailRows.Err(); err != nil {
						return err
					}
					if len(tailHits) > 0 {
						merged := make([]embeddings.FusedHit, 0, len(fused)+len(tailHits))
						merged = append(merged, fused[:topFTSEnd]...)
						merged = append(merged, tailHits...)
						merged = append(merged, fused[topFTSEnd:]...)
						fused = merged
					}
				}
			}
		}

		// 6. Deterministically paginate fused results with HybridCursor.
		page, err := embeddings.PaginateFusedHits(fused, hybridFP, after, limit, ref)
		if err != nil {
			return fmt.Errorf("paginate mail hybrid search: %w", err)
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor

		// 7. Hydrate summaries, folder metadata, highlights, and excerpts only
		// for the winning items on this page.
		for _, h := range page.Items {
			hit, err := hydrateMailHybridHitTx(ctx, tx, workspaceID, fullMatchExpr, h, ftsMetaByID, vecMetaByID)
			if err != nil {
				return err
			}
			result.Items = append(result.Items, hit)
		}
		return nil
	})
	return result, used, err
}

func filterMailVectorCandidatesTx(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID, wsToken string,
	query mailSearchQuery,
	candidates []embeddings.VectorItemHit,
) ([]embeddings.VectorItemHit, map[string]hybridVecCandidateMeta, error) {
	if len(candidates) == 0 {
		return nil, nil, nil
	}

	conds := query.conditions(wsToken)
	allowed := make(map[string]hybridVecCandidateMeta, len(candidates))

	for start := 0; start < len(candidates); start += hybridFilterBatchSize {
		batch := candidates[start:min(start+hybridFilterBatchSize, len(candidates))]
		placeholders := strings.Repeat("?,", len(batch)-1) + "?"
		var sb strings.Builder
		sb.WriteString(`
SELECT m.id, f.display_name, f.role, COALESCE(e.fts_rowid, 0)
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
JOIN mail_accounts a ON a.id = m.mail_account_id AND a.workspace_id = m.workspace_id
LEFT JOIN mail_fts_entries e ON e.message_id = m.id
WHERE m.workspace_id = ?
  AND m.id IN (`)
		sb.WriteString(placeholders)
		sb.WriteString(")\n  AND ")
		sb.WriteString(mailDraftShadowExclusionSQL)

		args := make([]any, 0, 1+len(batch)+len(conds)*3)
		args = append(args, workspaceID)
		for _, c := range batch {
			args = append(args, c.ItemID)
		}
		for _, p := range conds {
			sb.WriteString(" AND ")
			sb.WriteString(p.sql)
			args = append(args, p.args...)
		}

		rows, err := tx.QueryContext(ctx, sb.String(), args...)
		if err != nil {
			return nil, nil, fmt.Errorf("filter mail hybrid vector candidates: %w", err)
		}
		for rows.Next() {
			var (
				msgID string
				meta  hybridVecCandidateMeta
			)
			if err := rows.Scan(&msgID, &meta.folderName, &meta.folderRole, &meta.ftsRowID); err != nil {
				_ = rows.Close()
				return nil, nil, fmt.Errorf("scan mail hybrid vector candidate: %w", err)
			}
			allowed[msgID] = meta
		}
		if err := rows.Close(); err != nil {
			return nil, nil, err
		}
		if err := rows.Err(); err != nil {
			return nil, nil, err
		}
	}
	if len(allowed) == 0 {
		return nil, nil, nil
	}

	reqPos, reqExcl := query.operatorFTSConstraints()
	var opMatchExpr string
	if len(reqPos) > 0 || len(reqExcl) > 0 {
		opMatchExpr = fts.MatchColumns(wsToken, reqPos, reqExcl)
	}

	surviving := make([]embeddings.VectorItemHit, 0, len(allowed))
	metaByID := make(map[string]hybridVecCandidateMeta, len(allowed))
	for _, cand := range candidates {
		meta, ok := allowed[cand.ItemID]
		if !ok {
			continue
		}
		if opMatchExpr != "" {
			if meta.ftsRowID == 0 {
				continue
			}
			matched, err := mailFTSRowMatchesTx(ctx, tx, opMatchExpr, meta.ftsRowID)
			if err != nil {
				return nil, nil, err
			}
			if !matched {
				continue
			}
		}
		surviving = append(surviving, cand)
		metaByID[cand.ItemID] = meta
	}
	return surviving, metaByID, nil
}

func mailFTSRowMatchesTx(ctx context.Context, tx *sql.Tx, matchExpr string, ftsRowID int64) (bool, error) {
	var found int
	err := tx.QueryRowContext(ctx,
		`SELECT 1 FROM mail_fts WHERE mail_fts MATCH ? AND rowid = ? LIMIT 1`,
		matchExpr, ftsRowID,
	).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("check mail fts predicate for candidate: %w", err)
	}
	return true, nil
}

func hydrateMailHybridHitTx(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID, fullMatchExpr string,
	h embeddings.FusedHit,
	ftsMetaByID map[string]hybridFTSCandidate,
	vecMetaByID map[string]hybridVecCandidateMeta,
) (MailSearchHit, error) {
	if !h.SemanticOnly {
		meta := ftsMetaByID[h.ItemID]
		var (
			subjectMarked string
			excerpts      [4]string
		)
		err := tx.QueryRowContext(ctx, `
SELECT highlight(mail_fts, 2, ?, ?),
       snippet(mail_fts, 6, ?, ?, '…', 16),
       snippet(mail_fts, 3, ?, ?, '…', 16),
       snippet(mail_fts, 4, ?, ?, '…', 16),
       snippet(mail_fts, 5, ?, ?, '…', 16)
FROM mail_fts
WHERE mail_fts MATCH ? AND rowid = ?`,
			fts.HighlightStart, fts.HighlightEnd,
			fts.HighlightStart, fts.HighlightEnd,
			fts.HighlightStart, fts.HighlightEnd,
			fts.HighlightStart, fts.HighlightEnd,
			fts.HighlightStart, fts.HighlightEnd,
			fullMatchExpr, meta.ftsRowID,
		).Scan(&subjectMarked, &excerpts[0], &excerpts[1], &excerpts[2], &excerpts[3])
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return MailSearchHit{}, fmt.Errorf("load mail hybrid fts highlights: %w", err)
		}

		hit := MailSearchHit{
			FolderName: meta.folderName,
			FolderRole: meta.folderRole,
		}
		for _, marked := range excerpts {
			if hit.Excerpt = fts.Snippet(marked); hit.Excerpt != nil {
				break
			}
		}

		if id.IsValid(id.PrefixMailDraft, h.ItemID) {
			summary, err := loadSearchDraftSummaryRow(ctx, tx, workspaceID, h.ItemID)
			if err != nil {
				return MailSearchHit{}, fmt.Errorf("load mail draft search hit: %w", err)
			}
			hit.MailMessageSummary = summary
			hit.SubjectHighlight = fts.Highlights(subjectMarked, summary.Subject)
			return hit, nil
		}
		msg, err := loadSearchSummaryRow(ctx, tx, workspaceID, h.ItemID)
		if err != nil {
			return MailSearchHit{}, fmt.Errorf("load mail search hit: %w", err)
		}
		hit.MailMessageSummary = messageSummaryFromRow(msg)
		hit.SubjectHighlight = fts.Highlights(subjectMarked, msg.Subject)
		return hit, nil
	}

	// Semantic-only hit: plain-text excerpt from best-matching chunk with empty spans.
	meta := vecMetaByID[h.ItemID]
	msg, err := loadSearchSummaryRow(ctx, tx, workspaceID, h.ItemID)
	if err != nil {
		return MailSearchHit{}, fmt.Errorf("load mail semantic search hit: %w", err)
	}
	hit := MailSearchHit{
		MailMessageSummary: messageSummaryFromRow(msg),
		FolderName:         meta.folderName,
		FolderRole:         meta.folderRole,
		SubjectHighlight:   fts.HighlightedText{Text: msg.Subject, Spans: make([]fts.HighlightSpan, 0)},
	}
	if excerptText := embeddings.Excerpt(h.ExcerptText, embeddings.DefaultExcerptChars); excerptText != "" {
		hit.Excerpt = &fts.HighlightedText{
			Text:  excerptText,
			Spans: make([]fts.HighlightSpan, 0),
		}
	}
	return hit, nil
}
