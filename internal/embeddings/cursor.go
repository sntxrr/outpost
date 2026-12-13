package embeddings

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const hybridCursorPrefix = "hyb:"

// ErrInvalidHybridCursor reports a corrupted, mismatched, or cross-scope
// hybrid search cursor. It wraps pagination.ErrInvalidCursor.
var ErrInvalidHybridCursor = fmt.Errorf("embeddings: invalid hybrid cursor: %w", pagination.ErrInvalidCursor)

// HybridCursor represents a deterministic keyset position inside a fused hybrid
// search result list, bound to a query/workspace/timezone fingerprint.
type HybridCursor struct {
	Score        float64
	SemanticOnly bool
	FTSRank      int
	VecRank      int
	ItemID       string
	// RefTime optionally preserves the reference timestamp of page 1 (for
	// example Mail search recency ranking) across subsequent pages.
	RefTime time.Time
}

// HybridFingerprint builds a collision-resistant lowercase hex SHA-256 scope
// digest binding a hybrid cursor to its workspace, timezone, query, and any
// additional caller-defined scope discriminators (such as search app, sort, or
// active index ID).
func HybridFingerprint(workspaceID, timezone, query string, extras ...string) string {
	tz := strings.TrimSpace(timezone)
	if tz == "" {
		tz = "UTC"
	}
	h := sha256.New()
	writePart := func(s string) {
		_, _ = fmt.Fprintf(h, "%d:%s\x00", len(s), s)
	}
	writePart(workspaceID)
	writePart(tz)
	writePart(strings.TrimSpace(query))
	for _, extra := range extras {
		writePart(extra)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// IsHybridCursor reports whether raw decodes as a hybrid search cursor (as
// opposed to a standard FTS-only cursor).
func IsHybridCursor(raw string) bool {
	c, err := pagination.DecodeCursor(raw)
	return err == nil && strings.HasPrefix(c.Timestamp, hybridCursorPrefix)
}

// ToPaginationCursor converts a HybridCursor into an ADR-0013 pagination.Cursor
// bound to fingerprint.
func ToPaginationCursor(fingerprint string, c HybridCursor) (pagination.Cursor, error) {
	if strings.TrimSpace(fingerprint) == "" || strings.TrimSpace(c.ItemID) == "" {
		return pagination.Cursor{}, ErrInvalidHybridCursor
	}
	if math.IsNaN(c.Score) || math.IsInf(c.Score, 0) || c.FTSRank < 0 || c.VecRank < 0 {
		return pagination.Cursor{}, ErrInvalidHybridCursor
	}
	refText := ""
	if !c.RefTime.IsZero() {
		refText = c.RefTime.UTC().Format(time.RFC3339Nano)
	}
	semFlag := "0"
	if c.SemanticOnly {
		semFlag = "1"
	}
	ts := fmt.Sprintf("%s%s|%s|%s|%s|%d|%d",
		hybridCursorPrefix,
		fingerprint,
		refText,
		strconv.FormatFloat(c.Score, 'g', 17, 64),
		semFlag,
		c.FTSRank,
		c.VecRank,
	)
	return pagination.Cursor{
		Timestamp: ts,
		ID:        c.ItemID,
	}, nil
}

// EncodeHybridCursor encodes c into an opaque base64url pagination token bound
// to fingerprint.
func EncodeHybridCursor(fingerprint string, c HybridCursor) (string, error) {
	pc, err := ToPaginationCursor(fingerprint, c)
	if err != nil {
		return "", err
	}
	enc, err := pagination.EncodeCursor(pc)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidHybridCursor, err)
	}
	return enc, nil
}

// DecodeHybridCursor decodes raw and verifies that its fingerprint matches
// expectedFingerprint.
func DecodeHybridCursor(raw, expectedFingerprint string) (HybridCursor, error) {
	if strings.TrimSpace(expectedFingerprint) == "" {
		return HybridCursor{}, ErrInvalidHybridCursor
	}
	pc, err := pagination.DecodeCursor(raw)
	if err != nil {
		return HybridCursor{}, ErrInvalidHybridCursor
	}
	rest, ok := strings.CutPrefix(pc.Timestamp, hybridCursorPrefix+expectedFingerprint+"|")
	if !ok {
		return HybridCursor{}, ErrInvalidHybridCursor
	}
	parts := strings.Split(rest, "|")
	if len(parts) != 5 {
		return HybridCursor{}, ErrInvalidHybridCursor
	}

	var refTime time.Time
	if parts[0] != "" {
		parsed, err := time.Parse(time.RFC3339Nano, parts[0])
		if err != nil {
			return HybridCursor{}, ErrInvalidHybridCursor
		}
		refTime = parsed.UTC()
	}

	score, err := strconv.ParseFloat(parts[1], 64)
	if err != nil || math.IsNaN(score) || math.IsInf(score, 0) {
		return HybridCursor{}, ErrInvalidHybridCursor
	}

	var semOnly bool
	switch parts[2] {
	case "0":
		semOnly = false
	case "1":
		semOnly = true
	default:
		return HybridCursor{}, ErrInvalidHybridCursor
	}

	ftsRank, err := strconv.Atoi(parts[3])
	if err != nil || ftsRank < 0 {
		return HybridCursor{}, ErrInvalidHybridCursor
	}
	vecRank, err := strconv.Atoi(parts[4])
	if err != nil || vecRank < 0 {
		return HybridCursor{}, ErrInvalidHybridCursor
	}

	return HybridCursor{
		Score:        score,
		SemanticOnly: semOnly,
		FTSRank:      ftsRank,
		VecRank:      vecRank,
		ItemID:       pc.ID,
		RefTime:      refTime,
	}, nil
}

// PaginateFusedHits slices a deterministically sorted fused result list after
// cursor (when non-nil) and produces an ADR-0013 Page[FusedHit] whose
// NextCursor is bound to fingerprint.
func PaginateFusedHits(hits []FusedHit, fingerprint string, after *HybridCursor, limit int, refTime time.Time) (pagination.Page[FusedHit], error) {
	if strings.TrimSpace(fingerprint) == "" {
		return pagination.Page[FusedHit]{}, ErrInvalidHybridCursor
	}
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[FusedHit]{}, err
	}

	var afterHit FusedHit
	if after != nil {
		afterHit = FusedHit{
			ItemID:       after.ItemID,
			Score:        after.Score,
			FTSRank:      after.FTSRank,
			VecRank:      after.VecRank,
			SemanticOnly: after.SemanticOnly,
		}
	}

	remaining := make([]FusedHit, 0, min(len(hits), normLimit+1))
	for _, h := range hits {
		if after != nil && CompareFusedHits(h, afterHit) <= 0 {
			continue
		}
		remaining = append(remaining, h)
		if len(remaining) > normLimit {
			break
		}
	}

	return pagination.BuildPage(remaining, normLimit, func(h FusedHit) pagination.Cursor {
		pc, _ := ToPaginationCursor(fingerprint, HybridCursor{
			Score:        h.Score,
			SemanticOnly: h.SemanticOnly,
			FTSRank:      h.FTSRank,
			VecRank:      h.VecRank,
			ItemID:       h.ItemID,
			RefTime:      refTime,
		})
		return pc
	})
}
