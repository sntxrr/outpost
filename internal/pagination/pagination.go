package pagination

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const (
	// DefaultLimit is the default page size for all paginated /api/v1 collections.
	DefaultLimit = 50
	// MaxLimit is the maximum page size accepted by paginated /api/v1 collections.
	MaxLimit = 200

	cursorVersion = 1
)

var (
	// ErrInvalidCursor indicates a malformed, corrupted, or unsupported opaque cursor.
	ErrInvalidCursor = errors.New("pagination: invalid cursor")
	// ErrInvalidLimit indicates a requested limit outside [1, MaxLimit].
	ErrInvalidLimit = errors.New("pagination: limit out of range")
)

// Cursor represents a keyset position (timestamp + tie-breaker ID) encoded into
// an opaque base64url token for stable pagination under concurrent inserts.
type Cursor struct {
	Timestamp string
	ID        string
}

type wireCursor struct {
	V  int    `json:"v"`
	TS string `json:"ts"`
	ID string `json:"id"`
}

// Page is the canonical ADR-0013 paginated collection response envelope.
type Page[T any] struct {
	Items      []T     `json:"items" doc:"Items in this page."`
	NextCursor *string `json:"next_cursor" doc:"Opaque cursor for fetching the next page, or null when no more items exist."`
	HasMore    bool    `json:"has_more" doc:"True when additional items exist beyond this page."`
}

// NormalizeLimit returns DefaultLimit when limit == 0, or validates 1 <= limit <= MaxLimit.
func NormalizeLimit(limit int) (int, error) {
	return NormalizeLimitBounds(limit, DefaultLimit, MaxLimit)
}

// NormalizeLimitBounds returns defaultLimit when limit == 0, or validates
// 1 <= limit <= maxLimit.
func NormalizeLimitBounds(limit, defaultLimit, maxLimit int) (int, error) {
	if limit == 0 {
		return defaultLimit, nil
	}
	if limit < 0 || limit > maxLimit {
		return 0, fmt.Errorf("%w: must be between 1 and %d", ErrInvalidLimit, maxLimit)
	}
	return limit, nil
}

// EncodeCursor serializes c as an opaque unpadded base64url JSON string.
func EncodeCursor(c Cursor) (string, error) {
	if strings.TrimSpace(c.Timestamp) == "" || strings.TrimSpace(c.ID) == "" {
		return "", fmt.Errorf("%w: timestamp and id are required", ErrInvalidCursor)
	}
	raw, err := json.Marshal(wireCursor{
		V:  cursorVersion,
		TS: c.Timestamp,
		ID: c.ID,
	})
	if err != nil {
		return "", fmt.Errorf("pagination: encode cursor: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// DecodeCursor decodes and validates an opaque base64url keyset cursor.
func DecodeCursor(encoded string) (Cursor, error) {
	encoded = strings.TrimSpace(encoded)
	if encoded == "" {
		return Cursor{}, fmt.Errorf("%w: empty cursor", ErrInvalidCursor)
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return Cursor{}, fmt.Errorf("%w: base64 decode failed", ErrInvalidCursor)
	}
	var wc wireCursor
	if err := json.Unmarshal(raw, &wc); err != nil {
		return Cursor{}, fmt.Errorf("%w: malformed json", ErrInvalidCursor)
	}
	if wc.V != cursorVersion || strings.TrimSpace(wc.TS) == "" || strings.TrimSpace(wc.ID) == "" {
		return Cursor{}, fmt.Errorf("%w: unsupported version or missing fields", ErrInvalidCursor)
	}
	return Cursor{
		Timestamp: wc.TS,
		ID:        wc.ID,
	}, nil
}

// BuildPage converts a slice fetched with SQL LIMIT (limit + 1) into a Page[T].
// It trims the extra lookahead row when present, sets has_more and next_cursor,
// and guarantees Items is always a non-nil slice.
func BuildPage[T any](rows []T, limit int, keyFn func(T) Cursor) (Page[T], error) {
	return BuildPageWithLimit(rows, limit, DefaultLimit, MaxLimit, keyFn)
}

// BuildPageWithLimit converts a slice fetched with SQL LIMIT (limit + 1) into a
// Page[T] using custom default and maximum page-size bounds.
func BuildPageWithLimit[T any](rows []T, limit, defaultLimit, maxLimit int, keyFn func(T) Cursor) (Page[T], error) {
	normLimit, err := NormalizeLimitBounds(limit, defaultLimit, maxLimit)
	if err != nil {
		return Page[T]{}, err
	}

	hasMore := len(rows) > normLimit
	if hasMore {
		rows = rows[:normLimit]
	}

	items := make([]T, len(rows))
	copy(items, rows)

	var nextCursor *string
	if hasMore && len(items) > 0 {
		enc, err := EncodeCursor(keyFn(items[len(items)-1]))
		if err != nil {
			return Page[T]{}, err
		}
		nextCursor = &enc
	}

	return Page[T]{
		Items:      items,
		NextCursor: nextCursor,
		HasMore:    hasMore,
	}, nil
}
