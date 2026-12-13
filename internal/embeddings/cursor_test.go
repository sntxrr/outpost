package embeddings_test

import (
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

func TestHybridCursorPaginationDeterministicAcrossScoreTies(t *testing.T) {
	t.Parallel()

	// Include an exact score tie between FTS rank 100 and Vec rank 36, plus
	// distinct ranks, to verify paginating page-by-page visits every item
	// exactly once in identical order with zero skips or duplicates.
	ftsHits := []embeddings.FTSHit{
		{ItemID: "note_1", Rank: 1},
		{ItemID: "note_2", Rank: 2},
		{ItemID: "note_tie_fts", Rank: 100},
	}
	vecHits := []embeddings.VectorItemHit{
		{ItemID: "note_2", Similarity: 0.55, ExcerptText: "dual"},
		{ItemID: "note_sem_1", Similarity: 0.50, ExcerptText: "sem 1"},
		{ItemID: "note_sem_2", Similarity: 0.45, ExcerptText: "sem 2"},
		{ItemID: "note_sem_3", Similarity: 0.40, ExcerptText: "sem 3"},
	}

	fused := embeddings.FuseRRF(ftsHits, vecHits, embeddings.DefaultRRFOptions())
	// Inject a synthetic exact score tie right next to note_tie_fts to exercise tie pagination.
	fused = append(fused, embeddings.FusedHit{
		ItemID:       "note_a_tie_sem",
		Score:        1.0 / 160.0,
		VecRank:      36,
		Similarity:   0.35,
		SemanticOnly: true,
	})
	slices.SortFunc(fused, embeddings.CompareFusedHits)

	fp := embeddings.HybridFingerprint("ws_123", "America/Los_Angeles", "tool Steve recommended", "notes", "relevance")
	refTime := time.Date(2026, 12, 12, 18, 0, 0, 123456000, time.UTC)

	var collected []string
	var cursor *embeddings.HybridCursor
	pages := 0
	for {
		pages++
		if pages > len(fused)+1 {
			t.Fatal("pagination loop did not terminate")
		}
		page, err := embeddings.PaginateFusedHits(fused, fp, cursor, 2, refTime)
		if err != nil {
			t.Fatalf("page %d error = %v", pages, err)
		}
		for _, item := range page.Items {
			collected = append(collected, item.ItemID)
		}
		if !page.HasMore {
			if page.NextCursor != nil {
				t.Fatalf("last page has non-nil NextCursor")
			}
			break
		}
		if page.NextCursor == nil {
			t.Fatalf("page %d HasMore=true but NextCursor is nil", pages)
		}
		if !embeddings.IsHybridCursor(*page.NextCursor) {
			t.Fatalf("IsHybridCursor(%q) = false, want true", *page.NextCursor)
		}
		decoded, err := embeddings.DecodeHybridCursor(*page.NextCursor, fp)
		if err != nil {
			t.Fatalf("DecodeHybridCursor(page %d) error = %v", pages, err)
		}
		if !decoded.RefTime.Equal(refTime) {
			t.Fatalf("decoded RefTime = %v, want %v", decoded.RefTime, refTime)
		}
		cursor = &decoded
	}

	want := make([]string, len(fused))
	for i, h := range fused {
		want[i] = h.ItemID
	}
	if !slices.Equal(collected, want) {
		t.Fatalf("paginated order = %v, want %v", collected, want)
	}
}

func TestHybridCursorRejectsCrossScopeAndTamperedTokens(t *testing.T) {
	t.Parallel()

	fpA := embeddings.HybridFingerprint("ws_alpha", "UTC", "quarterly report", "mail")
	fpOtherWorkspace := embeddings.HybridFingerprint("ws_beta", "UTC", "quarterly report", "mail")
	fpOtherTZ := embeddings.HybridFingerprint("ws_alpha", "America/New_York", "quarterly report", "mail")
	fpOtherQuery := embeddings.HybridFingerprint("ws_alpha", "UTC", "annual report", "mail")
	fpDefaultTZ := embeddings.HybridFingerprint("ws_alpha", "", "  quarterly report ", "mail")

	if fpA != fpDefaultTZ {
		t.Fatalf("empty timezone and surrounding query whitespace should normalize identically")
	}

	token, err := embeddings.EncodeHybridCursor(fpA, embeddings.HybridCursor{
		Score:   0.016393,
		FTSRank: 1,
		ItemID:  "msg_01",
	})
	if err != nil {
		t.Fatalf("EncodeHybridCursor() error = %v", err)
	}

	for name, wrongFP := range map[string]string{
		"other workspace": fpOtherWorkspace,
		"other timezone":  fpOtherTZ,
		"other query":     fpOtherQuery,
		"empty":           "",
	} {
		if _, err := embeddings.DecodeHybridCursor(token, wrongFP); !errors.Is(err, embeddings.ErrInvalidHybridCursor) || !errors.Is(err, pagination.ErrInvalidCursor) {
			t.Errorf("DecodeHybridCursor(%s) error = %v, want ErrInvalidHybridCursor wrapping pagination.ErrInvalidCursor", name, err)
		}
	}

	// Standard non-hybrid pagination cursor must not decode as a hybrid cursor.
	ftsToken, err := pagination.EncodeCursor(pagination.Cursor{Timestamp: "2026-12-12T00:00:00Z", ID: "msg_01"})
	if err != nil {
		t.Fatal(err)
	}
	if embeddings.IsHybridCursor(ftsToken) {
		t.Fatal("standard pagination cursor falsely detected as hybrid cursor")
	}
	if _, err := embeddings.DecodeHybridCursor(ftsToken, fpA); !errors.Is(err, embeddings.ErrInvalidHybridCursor) {
		t.Fatalf("DecodeHybridCursor(ftsToken) error = %v, want ErrInvalidHybridCursor", err)
	}
}
