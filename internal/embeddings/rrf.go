package embeddings

import (
	"cmp"
	"math"
	"slices"
)

const (
	// DefaultFTSWeight weights exact-word and title/subject FTS5 rankings higher
	// than semantic vector rankings so exact matches rank first.
	DefaultFTSWeight = 1.0

	// DefaultVecWeight weights semantic vector rankings in weighted RRF.
	DefaultVecWeight = 0.6

	// DefaultRRFK is the standard RRF rank smoothing constant.
	DefaultRRFK = 60.0
)

// CosineDistanceToSimilarity converts sqlite-vec's cosine distance (1 - cos)
// into cosine similarity in [-1, 1].
func CosineDistanceToSimilarity(distance float64) float64 {
	return 1.0 - distance
}

// CosineSimilarity computes the cosine similarity between two 32-bit float
// vectors, returning 0 when lengths mismatch, norms are zero, or values are
// non-finite.
func CosineSimilarity(a, b []float32) float64 {
	if len(a) == 0 || len(a) != len(b) {
		return 0
	}
	var dot, normA, normB float64
	for i := range a {
		av := float64(a[i])
		bv := float64(b[i])
		if math.IsNaN(av) || math.IsInf(av, 0) || math.IsNaN(bv) || math.IsInf(bv, 0) {
			return 0
		}
		dot += av * bv
		normA += av * av
		normB += bv * bv
	}
	if normA == 0 || normB == 0 {
		return 0
	}
	return dot / (math.Sqrt(normA) * math.Sqrt(normB))
}

// VectorChunkHit is one raw chunk match returned from a vector k-NN search.
type VectorChunkHit struct {
	ItemID      string
	ChunkIndex  int
	Similarity  float64
	ExcerptText string
}

// VectorItemHit is the highest-scoring surviving chunk for one canonical item.
type VectorItemHit struct {
	ItemID      string
	ChunkIndex  int
	Similarity  float64
	ExcerptText string
}

// FilterAndDedupeVectorHits discards every chunk hit below similarityFloor (or
// with non-finite similarity), deduplicates multiple chunks of the same item to
// the highest-scoring chunk (breaking exact ties by lowest ChunkIndex), and
// returns surviving items sorted deterministically by Similarity DESC, ItemID ASC.
func FilterAndDedupeVectorHits(hits []VectorChunkHit, similarityFloor float64) []VectorItemHit {
	if math.IsNaN(similarityFloor) || math.IsInf(similarityFloor, 0) {
		similarityFloor = DefaultSimilarityFloor
	}
	bestByItem := make(map[string]VectorItemHit, len(hits))
	for _, h := range hits {
		if h.ItemID == "" || math.IsNaN(h.Similarity) || math.IsInf(h.Similarity, 0) {
			continue
		}
		if h.Similarity < similarityFloor {
			continue
		}
		prev, exists := bestByItem[h.ItemID]
		if !exists || h.Similarity > prev.Similarity || (h.Similarity == prev.Similarity && h.ChunkIndex < prev.ChunkIndex) {
			bestByItem[h.ItemID] = VectorItemHit{
				ItemID:      h.ItemID,
				ChunkIndex:  h.ChunkIndex,
				Similarity:  h.Similarity,
				ExcerptText: h.ExcerptText,
			}
		}
	}
	if len(bestByItem) == 0 {
		return nil
	}
	out := make([]VectorItemHit, 0, len(bestByItem))
	for _, h := range bestByItem {
		out = append(out, h)
	}
	slices.SortFunc(out, func(a, b VectorItemHit) int {
		if a.Similarity != b.Similarity {
			if a.Similarity > b.Similarity {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.ItemID, b.ItemID)
	})
	return out
}

// RRFOptions configures weighted Reciprocal Rank Fusion.
type RRFOptions struct {
	FTSWeight float64
	VecWeight float64
	K         float64
}

// DefaultRRFOptions returns the settled weighted RRF parameters (w_fts=1.0,
// w_vec=0.6, k=60).
func DefaultRRFOptions() RRFOptions {
	return RRFOptions{
		FTSWeight: DefaultFTSWeight,
		VecWeight: DefaultVecWeight,
		K:         DefaultRRFK,
	}
}

// FTSHit identifies one ranked full-text search hit. Rank is 1-based; when
// Rank <= 0, FuseRRF uses its 1-based slice position.
type FTSHit struct {
	ItemID string
	Rank   int
}

// FusedHit is one item in the merged FTS5 + semantic ranking.
type FusedHit struct {
	ItemID       string
	Score        float64
	FTSRank      int
	VecRank      int
	Similarity   float64
	ExcerptText  string
	SemanticOnly bool
}

// CompareFusedHits defines the canonical total order for fused hybrid results
// and hybrid cursor pagination: exact-word/FTS matches always rank ahead of
// purely semantic hits, ordered within each group by weighted RRF Score DESC,
// then FTSRank ASC, VecRank ASC, ItemID ASC.
func CompareFusedHits(a, b FusedHit) int {
	if a.SemanticOnly != b.SemanticOnly {
		if !a.SemanticOnly {
			return -1
		}
		return 1
	}
	if a.Score != b.Score {
		if a.Score > b.Score {
			return -1
		}
		return 1
	}
	if a.FTSRank != b.FTSRank {
		return cmp.Compare(a.FTSRank, b.FTSRank)
	}
	if a.VecRank != b.VecRank {
		return cmp.Compare(a.VecRank, b.VecRank)
	}
	return cmp.Compare(a.ItemID, b.ItemID)
}

// FuseRRF blends ranked FTS5 hits and filtered, deduplicated semantic hits via
// weighted Reciprocal Rank Fusion:
//
//	score = w_fts/(k + r_fts) + w_vec/(k + r_vec)
//
// The returned slice is sorted deterministically by CompareFusedHits.
func FuseRRF(ftsHits []FTSHit, vecHits []VectorItemHit, opts RRFOptions) []FusedHit {
	wFTS := opts.FTSWeight
	if wFTS <= 0 || math.IsNaN(wFTS) || math.IsInf(wFTS, 0) {
		wFTS = DefaultFTSWeight
	}
	wVec := opts.VecWeight
	if wVec <= 0 || math.IsNaN(wVec) || math.IsInf(wVec, 0) {
		wVec = DefaultVecWeight
	}
	k := opts.K
	if k <= 0 || math.IsNaN(k) || math.IsInf(k, 0) {
		k = DefaultRRFK
	}

	byID := make(map[string]*FusedHit, len(ftsHits)+len(vecHits))

	for i, hit := range ftsHits {
		if hit.ItemID == "" {
			continue
		}
		rank := hit.Rank
		if rank <= 0 {
			rank = i + 1
		}
		existing, ok := byID[hit.ItemID]
		if ok {
			// Keep the best (lowest) FTS rank if a caller supplied duplicates.
			if existing.FTSRank > 0 && existing.FTSRank <= rank {
				continue
			}
			if existing.FTSRank > 0 {
				existing.Score -= wFTS / (k + float64(existing.FTSRank))
			}
			existing.FTSRank = rank
			existing.SemanticOnly = false
			existing.Score += wFTS / (k + float64(rank))
			continue
		}
		byID[hit.ItemID] = &FusedHit{
			ItemID:  hit.ItemID,
			Score:   wFTS / (k + float64(rank)),
			FTSRank: rank,
		}
	}

	// Ensure vector hits are ranked consistently if callers passed them unsorted.
	sortedVec := make([]VectorItemHit, 0, len(vecHits))
	for _, vh := range vecHits {
		if vh.ItemID != "" {
			sortedVec = append(sortedVec, vh)
		}
	}
	slices.SortFunc(sortedVec, func(a, b VectorItemHit) int {
		if a.Similarity != b.Similarity {
			if a.Similarity > b.Similarity {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.ItemID, b.ItemID)
	})

	vecRank := 0
	seenVec := make(map[string]bool, len(sortedVec))
	for _, vh := range sortedVec {
		if seenVec[vh.ItemID] {
			continue
		}
		seenVec[vh.ItemID] = true
		vecRank++
		contrib := wVec / (k + float64(vecRank))
		if existing, ok := byID[vh.ItemID]; ok {
			existing.Score += contrib
			existing.VecRank = vecRank
			existing.Similarity = vh.Similarity
			existing.ExcerptText = vh.ExcerptText
			continue
		}
		byID[vh.ItemID] = &FusedHit{
			ItemID:       vh.ItemID,
			Score:        contrib,
			VecRank:      vecRank,
			Similarity:   vh.Similarity,
			ExcerptText:  vh.ExcerptText,
			SemanticOnly: true,
		}
	}

	if len(byID) == 0 {
		return nil
	}
	out := make([]FusedHit, 0, len(byID))
	for _, h := range byID {
		out = append(out, *h)
	}
	slices.SortFunc(out, CompareFusedHits)
	return out
}

// CountSemanticOnly returns the number of unique semantic-only hits (not
// matched by FTS5) in fused.
func CountSemanticOnly(fused []FusedHit) int {
	n := 0
	for _, h := range fused {
		if h.SemanticOnly {
			n++
		}
	}
	return n
}

// HybridTotalCount computes the hybrid TotalCount: the exact FTS match count
// plus the count of unique semantic-only hits surviving the similarity floor.
func HybridTotalCount(exactFTSCount int, fused []FusedHit) int {
	if exactFTSCount < 0 {
		exactFTSCount = 0
	}
	return exactFTSCount + CountSemanticOnly(fused)
}
