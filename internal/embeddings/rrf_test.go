package embeddings_test

import (
	"math"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
)

func TestFilterAndDedupeVectorHitsNonsenseCutoff(t *testing.T) {
	t.Parallel()

	// Nonsense queries calibrated in Stage 1 spike scored 0.199-0.236 against float[768]
	// and must return zero semantic hits under the 0.30 default cosine similarity floor.
	nonsense := []embeddings.VectorChunkHit{
		{ItemID: "note_1", ChunkIndex: 0, Similarity: 0.236, ExcerptText: "unrelated"},
		{ItemID: "note_2", ChunkIndex: 0, Similarity: 0.199, ExcerptText: "noise"},
		{ItemID: "note_3", ChunkIndex: 0, Similarity: math.NaN(), ExcerptText: "nan"},
	}
	if got := embeddings.FilterAndDedupeVectorHits(nonsense, embeddings.DefaultSimilarityFloor); len(got) != 0 {
		t.Fatalf("nonsense hits below floor returned %+v, want empty", got)
	}

	// Positive hits (0.354-0.562) survive and multi-chunk hits deduplicate to the
	// highest-scoring chunk per item (tie-breaking by lowest chunk index).
	mixed := []embeddings.VectorChunkHit{
		{ItemID: "note_a", ChunkIndex: 0, Similarity: 0.38, ExcerptText: "first chunk"},
		{ItemID: "note_a", ChunkIndex: 1, Similarity: 0.562, ExcerptText: "best chunk"},
		{ItemID: "note_b", ChunkIndex: 2, Similarity: 0.41, ExcerptText: "chunk two"},
		{ItemID: "note_b", ChunkIndex: 0, Similarity: 0.41, ExcerptText: "chunk zero tie"},
		{ItemID: "note_noise", ChunkIndex: 0, Similarity: 0.299, ExcerptText: "just below floor"},
	}
	got := embeddings.FilterAndDedupeVectorHits(mixed, embeddings.DefaultSimilarityFloor)
	if len(got) != 2 {
		t.Fatalf("FilterAndDedupeVectorHits len = %d, want 2 (%+v)", len(got), got)
	}
	if got[0].ItemID != "note_a" || got[0].ChunkIndex != 1 || got[0].ExcerptText != "best chunk" {
		t.Errorf("got[0] = %+v, want note_a chunk 1", got[0])
	}
	if got[1].ItemID != "note_b" || got[1].ChunkIndex != 0 || got[1].ExcerptText != "chunk zero tie" {
		t.Errorf("got[1] = %+v, want note_b chunk 0", got[1])
	}
}

func TestFuseRRFExactPrecedenceDualBoostAndSemanticOnly(t *testing.T) {
	t.Parallel()

	ftsHits := []embeddings.FTSHit{
		{ItemID: "note_exact_only", Rank: 1},
		{ItemID: "note_dual", Rank: 2},
	}
	vecHits := []embeddings.VectorItemHit{
		{ItemID: "note_semantic_only", Similarity: 0.56, ExcerptText: "Steve suggested trying Ripgrep"},
		{ItemID: "note_dual", Similarity: 0.51, ExcerptText: "matching both FTS and vector"},
	}

	fused := embeddings.FuseRRF(ftsHits, vecHits, embeddings.DefaultRRFOptions())
	if len(fused) != 3 {
		t.Fatalf("FuseRRF len = %d, want 3", len(fused))
	}

	// Dual match (FTS #2 + Vec #2) boosts above single-signal hits:
	//   dual:  1.0/62 + 0.6/62 = 0.025806
	//   exact: 1.0/61          = 0.016393
	//   sem:   0.6/61          = 0.009836
	if fused[0].ItemID != "note_dual" || fused[0].SemanticOnly {
		t.Errorf("rank 0 = %+v, want note_dual (non-semantic-only)", fused[0])
	}
	if fused[1].ItemID != "note_exact_only" || fused[1].SemanticOnly {
		t.Errorf("rank 1 = %+v, want note_exact_only ahead of semantic-only", fused[1])
	}
	if fused[2].ItemID != "note_semantic_only" || !fused[2].SemanticOnly || fused[2].ExcerptText != "Steve suggested trying Ripgrep" {
		t.Errorf("rank 2 = %+v, want note_semantic_only with chunk excerpt", fused[2])
	}

	if got := embeddings.CountSemanticOnly(fused); got != 1 {
		t.Errorf("CountSemanticOnly = %d, want 1", got)
	}
	if got := embeddings.HybridTotalCount(14, fused); got != 15 {
		t.Errorf("HybridTotalCount(14, fused) = %d, want 15", got)
	}

	// Even with a large FTS pool (50 exact hits), every exact-word FTS hit must
	// still rank ahead of purely semantic hits.
	manyFTS := make([]embeddings.FTSHit, 50)
	for i := range manyFTS {
		manyFTS[i] = embeddings.FTSHit{ItemID: "fts_" + string(rune('a'+i/26)) + string(rune('a'+i%26)), Rank: i + 1}
	}
	manyFused := embeddings.FuseRRF(manyFTS, []embeddings.VectorItemHit{
		{ItemID: "sem_top", Similarity: 0.95, ExcerptText: "strong semantic-only match"},
	}, embeddings.DefaultRRFOptions())
	if len(manyFused) != 51 || manyFused[50].ItemID != "sem_top" || !manyFused[50].SemanticOnly {
		t.Fatalf("with 50 FTS hits, semantic-only hit ranked at index %d instead of 50", indexOfFused(manyFused, "sem_top"))
	}
}

func indexOfFused(hits []embeddings.FusedHit, id string) int {
	for i, h := range hits {
		if h.ItemID == id {
			return i
		}
	}
	return -1
}

func TestFuseRRFExactScoreTiePrefersFTSOverSemanticOnly(t *testing.T) {
	t.Parallel()

	// Exact IEEE 754 dyadic tie:
	//   FTS rank 68 -> 1.0/(60+68) = 1/128 = 0.0078125
	//   Vec rank 4  -> 0.5/(60+4)  = 0.5/64 = 0.0078125
	// Even though semantic item ID sorts earlier alphabetically ("item_a" < "item_z"),
	// the exact FTS match must win the tie.
	ftsHits := []embeddings.FTSHit{{ItemID: "item_z", Rank: 68}}
	vecHits := []embeddings.VectorItemHit{
		{ItemID: "filler_1", Similarity: 0.90},
		{ItemID: "filler_2", Similarity: 0.80},
		{ItemID: "filler_3", Similarity: 0.70},
		{ItemID: "item_a", Similarity: 0.35},
	}

	fused := embeddings.FuseRRF(ftsHits, vecHits, embeddings.RRFOptions{
		FTSWeight: 1.0,
		VecWeight: 0.5,
		K:         60.0,
	})
	var idxFTS, idxSem int
	for i, h := range fused {
		switch h.ItemID {
		case "item_z":
			idxFTS = i
		case "item_a":
			idxSem = i
		}
	}
	if fused[idxFTS].Score != fused[idxSem].Score {
		t.Fatalf("expected exact score tie, got %g vs %g", fused[idxFTS].Score, fused[idxSem].Score)
	}
	if idxFTS >= idxSem {
		t.Fatalf("FTS hit (idx=%d) should rank ahead of semantic-only hit (idx=%d) on exact score tie", idxFTS, idxSem)
	}
}

func TestCosineHelpers(t *testing.T) {
	t.Parallel()

	if got := embeddings.CosineDistanceToSimilarity(0.45); math.Abs(got-0.55) > 1e-9 {
		t.Fatalf("CosineDistanceToSimilarity(0.45) = %g, want 0.55", got)
	}
	if got := embeddings.CosineSimilarity([]float32{1, 0}, []float32{1, 0}); math.Abs(got-1.0) > 1e-9 {
		t.Fatalf("identical vectors cosine = %g, want 1", got)
	}
	if got := embeddings.CosineSimilarity([]float32{1, 0}, []float32{0, 1}); math.Abs(got) > 1e-9 {
		t.Fatalf("orthogonal vectors cosine = %g, want 0", got)
	}
	if got := embeddings.CosineSimilarity([]float32{0, 0}, []float32{1, 0}); got != 0 {
		t.Fatalf("zero vector cosine = %g, want 0", got)
	}
	if got := embeddings.CosineSimilarity([]float32{1}, []float32{1, 2}); got != 0 {
		t.Fatalf("mismatched length cosine = %g, want 0", got)
	}
}
