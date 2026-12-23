package pagination_test

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type sampleRow struct {
	ID        string `json:"id"`
	CreatedAt string `json:"created_at"`
}

func TestNormalizeLimit(t *testing.T) {
	t.Parallel()

	if got, err := pagination.NormalizeLimit(0); err != nil || got != 50 {
		t.Fatalf("NormalizeLimit(0) = (%d, %v), want (50, nil)", got, err)
	}
	if got, err := pagination.NormalizeLimit(200); err != nil || got != 200 {
		t.Fatalf("NormalizeLimit(200) = (%d, %v), want (200, nil)", got, err)
	}
	if _, err := pagination.NormalizeLimit(-1); !errors.Is(err, pagination.ErrInvalidLimit) {
		t.Fatalf("NormalizeLimit(-1) err = %v, want ErrInvalidLimit", err)
	}
	if _, err := pagination.NormalizeLimit(201); !errors.Is(err, pagination.ErrInvalidLimit) {
		t.Fatalf("NormalizeLimit(201) err = %v, want ErrInvalidLimit", err)
	}
}

func TestNormalizeLimitBoundsAndBuildPageWithLimit(t *testing.T) {
	t.Parallel()

	if got, err := pagination.NormalizeLimitBounds(0, 500, 1000); err != nil || got != 500 {
		t.Fatalf("NormalizeLimitBounds(0, 500, 1000) = (%d, %v), want (500, nil)", got, err)
	}
	if got, err := pagination.NormalizeLimitBounds(1000, 500, 1000); err != nil || got != 1000 {
		t.Fatalf("NormalizeLimitBounds(1000, 500, 1000) = (%d, %v), want (1000, nil)", got, err)
	}
	if _, err := pagination.NormalizeLimitBounds(-1, 500, 1000); !errors.Is(err, pagination.ErrInvalidLimit) {
		t.Fatalf("NormalizeLimitBounds(-1, 500, 1000) err = %v, want ErrInvalidLimit", err)
	}
	if _, err := pagination.NormalizeLimitBounds(1001, 500, 1000); !errors.Is(err, pagination.ErrInvalidLimit) {
		t.Fatalf("NormalizeLimitBounds(1001, 500, 1000) err = %v, want ErrInvalidLimit", err)
	}

	rows := make([]sampleRow, 501)
	for i := range rows {
		rows[i] = sampleRow{ID: "itm_" + string(rune('a'+i%26)), CreatedAt: "scope"}
	}
	page, err := pagination.BuildPageWithLimit(rows, 500, 500, 1000, func(r sampleRow) pagination.Cursor {
		return pagination.Cursor{Timestamp: r.CreatedAt, ID: r.ID}
	})
	if err != nil {
		t.Fatalf("BuildPageWithLimit(500): %v", err)
	}
	if len(page.Items) != 500 || !page.HasMore || page.NextCursor == nil {
		t.Fatalf("BuildPageWithLimit(500) = len=%d hasMore=%v cursor=%v, want 500/true/non-nil", len(page.Items), page.HasMore, page.NextCursor)
	}
}

func TestCursorRoundTripAndRejection(t *testing.T) {
	t.Parallel()

	orig := pagination.Cursor{
		Timestamp: "2026-11-26T12:00:00.000000Z",
		ID:        "aud_01936800-0000-7000-8000-000000000001",
	}
	encoded, err := pagination.EncodeCursor(orig)
	if err != nil {
		t.Fatalf("EncodeCursor: %v", err)
	}
	if encoded == "" {
		t.Fatal("expected non-empty encoded cursor")
	}

	decoded, err := pagination.DecodeCursor(encoded)
	if err != nil {
		t.Fatalf("DecodeCursor: %v", err)
	}
	if decoded != orig {
		t.Fatalf("DecodeCursor = %+v, want %+v", decoded, orig)
	}

	for _, bad := range []string{"", "not-base64!!!", "e30", "eyJ2IjoyLCJ0cyI6ImEiLCJpZCI6ImIifQ"} {
		if _, err := pagination.DecodeCursor(bad); !errors.Is(err, pagination.ErrInvalidCursor) {
			t.Fatalf("DecodeCursor(%q) err = %v, want ErrInvalidCursor", bad, err)
		}
	}
}

func TestBuildPageAndJSONEnvelope(t *testing.T) {
	t.Parallel()

	rows := []sampleRow{
		{ID: "aud_3", CreatedAt: "2026-11-26T12:00:03.000000Z"},
		{ID: "aud_2", CreatedAt: "2026-11-26T12:00:02.000000Z"},
		{ID: "aud_1", CreatedAt: "2026-11-26T12:00:01.000000Z"},
	}

	// limit=2 with 3 rows (limit+1) -> has_more=true, next_cursor points to aud_2.
	page1, err := pagination.BuildPage(rows, 2, func(r sampleRow) pagination.Cursor {
		return pagination.Cursor{Timestamp: r.CreatedAt, ID: r.ID}
	})
	if err != nil {
		t.Fatalf("BuildPage(has_more): %v", err)
	}
	if len(page1.Items) != 2 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("unexpected page1: %+v", page1)
	}
	cur, err := pagination.DecodeCursor(*page1.NextCursor)
	if err != nil || cur.ID != "aud_2" {
		t.Fatalf("page1 next_cursor decoded = (%+v, %v), want ID=aud_2", cur, err)
	}

	// Empty slice marshals as {"items":[],"next_cursor":null,"has_more":false}.
	emptyPage, err := pagination.BuildPage([]sampleRow(nil), 50, func(r sampleRow) pagination.Cursor {
		return pagination.Cursor{Timestamp: r.CreatedAt, ID: r.ID}
	})
	if err != nil {
		t.Fatalf("BuildPage(empty): %v", err)
	}
	raw, err := json.Marshal(emptyPage)
	if err != nil {
		t.Fatalf("marshal emptyPage: %v", err)
	}
	if string(raw) != `{"items":[],"next_cursor":null,"has_more":false}` {
		t.Fatalf("emptyPage JSON = %s, want exact null next_cursor and empty items array", string(raw))
	}
}
