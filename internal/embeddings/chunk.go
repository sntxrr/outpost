package embeddings

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// ChunkVersion is mixed into every chunk and content hash so future changes
	// to chunking boundaries automatically invalidate cached chunk hashes.
	ChunkVersion = "v1"

	// DefaultMaxChunkChars targets ~500-token chunks for EmbeddingGemma while
	// staying safely inside the 2048-token context window.
	DefaultMaxChunkChars = 1800

	// DefaultMaxChunkBytes caps each chunk's UTF-8 byte length so dense
	// multi-byte scripts (such as CJK text without spaces) stay well inside the
	// model's context window instead of blowing the token budget.
	DefaultMaxChunkBytes = 1800

	// DefaultOverlapChars preserves sentence/paragraph context across adjacent
	// chunks.
	DefaultOverlapChars = 200

	// DefaultExcerptChars caps plain-text semantic search excerpts.
	DefaultExcerptChars = 240
)

// ChunkOptions configures text splitting in ChunkText.
type ChunkOptions struct {
	MaxChars     int
	MaxBytes     int
	OverlapChars int
}

// DefaultChunkOptions returns the settled Stage 1 chunker defaults.
func DefaultChunkOptions() ChunkOptions {
	return ChunkOptions{
		MaxChars:     DefaultMaxChunkChars,
		MaxBytes:     DefaultMaxChunkBytes,
		OverlapChars: DefaultOverlapChars,
	}
}

// Chunk is one deterministic, UTF-8-safe slice of document text.
type Chunk struct {
	Index int
	Text  string
	Hash  string
}

// ContentHash computes a stable, version-prefixed SHA-256 hex digest over
// UTF-8-sanitized text.
func ContentHash(text string) string {
	return contentHashWithTag("", text)
}

// ContentHashForProfile computes a stable, version-prefixed SHA-256 hex digest
// over UTF-8-sanitized text, mixing profile.HashTag when non-empty so prompt or
// chunk-budget changes for non-default profiles invalidate cached hashes cleanly.
// When profile.HashTag is empty (EmbeddingGemma and generic defaults), the
// digest is byte-identical to ContentHash(text) so existing indexes do not
// re-embed on upgrade.
func ContentHashForProfile(profile ModelProfile, text string) string {
	return contentHashWithTag(profile.HashTag, text)
}

// ContentHashForModel resolves the profile for model and computes its
// profile-tagged content hash.
func ContentHashForModel(model, text string) string {
	return ContentHashForProfile(ResolveModelProfile(model), text)
}

func contentHashWithTag(hashTag, text string) string {
	clean := SanitizeUTF8(text)
	h := sha256.New()
	_, _ = h.Write([]byte(ChunkVersion))
	_, _ = h.Write([]byte{0})
	if hashTag != "" {
		_, _ = h.Write([]byte(hashTag))
		_, _ = h.Write([]byte{0})
	}
	_, _ = h.Write([]byte(clean))
	return hex.EncodeToString(h.Sum(nil))
}

// ChunkText sanitizes invalid UTF-8, normalizes line endings, and splits text
// into deterministic, paragraph- and line-aware chunks with overlap. Short
// inputs stay a single chunk; empty or whitespace-only inputs return nil.
func ChunkText(text string, opts ChunkOptions) []Chunk {
	return chunkTextWithTag(text, opts, "")
}

// ChunkTextForProfile chunks text using profile.ChunkOptions and computes each
// chunk's hash using profile.HashTag. Returned Chunk.Text values are always
// raw (never prefixed with profile.DocumentPrefix) so stored search excerpts
// stay clean.
func ChunkTextForProfile(profile ModelProfile, text string) []Chunk {
	return chunkTextWithTag(text, profile.ChunkOptions, profile.HashTag)
}

// ChunkTextForModel resolves the profile for model and chunks text accordingly.
func ChunkTextForModel(model, text string) []Chunk {
	return ChunkTextForProfile(ResolveModelProfile(model), text)
}

func chunkTextWithTag(text string, opts ChunkOptions, hashTag string) []Chunk {
	clean := SanitizeUTF8(text)
	clean = strings.ReplaceAll(clean, "\r\n", "\n")
	clean = strings.ReplaceAll(clean, "\r", "\n")
	clean = strings.TrimSpace(clean)
	if clean == "" {
		return nil
	}

	if opts == (ChunkOptions{}) {
		opts = DefaultChunkOptions()
	}
	maxChars := opts.MaxChars
	if maxChars <= 0 {
		maxChars = DefaultMaxChunkChars
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = maxChars
	}
	overlap := opts.OverlapChars
	if overlap < 0 {
		overlap = 0
	}
	if overlap > maxChars/2 {
		overlap = maxChars / 2
	}

	runes := []rune(clean)
	n := len(runes)
	if n <= maxChars && len(clean) <= maxBytes {
		return []Chunk{{
			Index: 0,
			Text:  clean,
			Hash:  contentHashWithTag(hashTag, clean),
		}}
	}

	var chunks []Chunk
	start := 0
	for start < n {
		for start < n && unicode.IsSpace(runes[start]) {
			start++
		}
		if start >= n {
			break
		}

		end := chunkWindowEnd(runes, start, maxChars, maxBytes)
		cut := end
		if end < n {
			cut = findChunkBreak(runes, start, end)
		}

		part := strings.TrimSpace(string(runes[start:cut]))
		if part != "" {
			chunks = append(chunks, Chunk{
				Index: len(chunks),
				Text:  part,
				Hash:  contentHashWithTag(hashTag, part),
			})
		}

		if cut >= n || !hasNonSpace(runes[cut:]) {
			break
		}

		stepOverlap := min(overlap, (cut-start)/2)
		if stepOverlap <= 0 {
			start = cut
			continue
		}

		nextStart := max(start+1, cut-stepOverlap)
		nextStart = snapOverlapStart(runes, nextStart, cut)
		if nextStart <= start {
			nextStart = cut
		}
		start = nextStart
	}

	return chunks
}

func chunkWindowEnd(runes []rune, start, maxChars, maxBytes int) int {
	limit := min(start+maxChars, len(runes))
	bytesUsed := 0
	for i := start; i < limit; i++ {
		rLen := utf8.RuneLen(runes[i])
		if rLen < 0 {
			rLen = 1
		}
		if bytesUsed+rLen > maxBytes && i > start {
			return i
		}
		bytesUsed += rLen
	}
	return limit
}

func findChunkBreak(runes []rune, start, end int) int {
	minBreak := start + (end-start)/3
	if minBreak <= start {
		minBreak = start + 1
	}

	// 1. Prefer a paragraph boundary (\n\n).
	for i := end - 1; i >= minBreak; i-- {
		if runes[i] == '\n' && i > start && runes[i-1] == '\n' {
			return i - 1
		}
	}

	// 2. Fall back to a line boundary (\n).
	for i := end - 1; i >= minBreak; i-- {
		if runes[i] == '\n' {
			return i
		}
	}

	// 3. Fall back to any whitespace boundary.
	for i := end - 1; i >= minBreak; i-- {
		if unicode.IsSpace(runes[i]) {
			return i
		}
	}

	// 4. Unbroken span (e.g. URL or base64): cut cleanly at the rune limit.
	return end
}

func snapOverlapStart(runes []rune, candidate, cut int) int {
	// If candidate already lands at a word/line start, skip any leading spaces.
	if candidate > 0 && unicode.IsSpace(runes[candidate-1]) {
		pos := candidate
		for pos < cut && unicode.IsSpace(runes[pos]) {
			pos++
		}
		if pos < cut {
			return pos
		}
		return candidate
	}

	// Otherwise advance forward to the next word start within [candidate, cut)
	// so overlap does not begin mid-word.
	pos := candidate
	for pos < cut && !unicode.IsSpace(runes[pos]) {
		pos++
	}
	for pos < cut && unicode.IsSpace(runes[pos]) {
		pos++
	}
	if pos < cut {
		return pos
	}
	return candidate
}

func hasNonSpace(runes []rune) bool {
	for _, r := range runes {
		if !unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

// Excerpt collapses whitespace in chunkText and caps the result to maxRunes
// (default DefaultExcerptChars) on a UTF-8 rune boundary.
func Excerpt(chunkText string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = DefaultExcerptChars
	}
	clean := strings.Join(strings.Fields(SanitizeUTF8(chunkText)), " ")
	runes := []rune(clean)
	if len(runes) <= maxRunes {
		return clean
	}
	if maxRunes <= 1 {
		return "…"
	}
	limit := maxRunes - 1
	cut := limit
	minWordCut := limit / 2
	for i := limit; i >= minWordCut; i-- {
		if runes[i] == ' ' {
			cut = i
			break
		}
	}
	return strings.TrimRight(string(runes[:cut]), " ") + "…"
}
