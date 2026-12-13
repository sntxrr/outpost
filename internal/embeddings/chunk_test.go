package embeddings_test

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
)

func TestChunkTextShortAndEmptyInputs(t *testing.T) {
	t.Parallel()

	if got := embeddings.ChunkText("   \r\n\t \xff\xfe ", embeddings.ChunkOptions{}); len(got) != 0 {
		t.Fatalf("whitespace/invalid-only input returned %d chunks, want 0", len(got))
	}

	short := "Steve suggested trying Ripgrep for fast code search."
	chunks := embeddings.ChunkText(short, embeddings.ChunkOptions{})
	if len(chunks) != 1 {
		t.Fatalf("short text returned %d chunks, want 1", len(chunks))
	}
	if chunks[0].Index != 0 || chunks[0].Text != short {
		t.Fatalf("chunk[0] = %+v, want index=0 text=%q", chunks[0], short)
	}
	if chunks[0].Hash != embeddings.ContentHash(short) {
		t.Fatalf("chunk[0].Hash = %q, want %q", chunks[0].Hash, embeddings.ContentHash(short))
	}

	// Verify hash includes ChunkVersion prefix for future invalidation.
	rawSum := sha256.Sum256([]byte(short))
	if chunks[0].Hash == hex.EncodeToString(rawSum[:]) {
		t.Fatalf("ContentHash must include chunking version prefix, got unversioned SHA-256")
	}
}

func TestChunkTextSanitizesInvalidUTF8AndPreservesMultibyteRunes(t *testing.T) {
	t.Parallel()

	// Mix invalid UTF-8 bytes (seen in real Mail DB) with multi-byte emojis and CJK.
	raw := "Hello \xff\xfe world\r\n\r\n" + strings.Repeat("日本語🚀 ", 40) + "\x80\x81 tail"
	chunks := embeddings.ChunkText(raw, embeddings.ChunkOptions{MaxChars: 80, OverlapChars: 16})
	if len(chunks) < 2 {
		t.Fatalf("expected multiple chunks, got %d", len(chunks))
	}
	for i, ch := range chunks {
		if ch.Index != i {
			t.Errorf("chunk %d has Index=%d", i, ch.Index)
		}
		if !utf8.ValidString(ch.Text) {
			t.Errorf("chunk %d contains invalid UTF-8: %q", i, ch.Text)
		}
		if len([]rune(ch.Text)) > 80 {
			t.Errorf("chunk %d length = %d runes, exceeds MaxChars=80", i, len([]rune(ch.Text)))
		}
		if ch.Hash != embeddings.ContentHash(ch.Text) {
			t.Errorf("chunk %d hash mismatch", i)
		}
	}

	// Deterministic across repeated calls and CRLF vs LF normalization.
	again := embeddings.ChunkText(strings.ReplaceAll(raw, "\r\n", "\n"), embeddings.ChunkOptions{MaxChars: 80, OverlapChars: 16})
	if len(again) != len(chunks) {
		t.Fatalf("determinism check: len %d != %d", len(again), len(chunks))
	}
	for i := range chunks {
		if chunks[i] != again[i] {
			t.Fatalf("chunk %d differs across calls: %+v vs %+v", i, chunks[i], again[i])
		}
	}
}

func TestChunkTextParagraphAwareWithOverlapAndUnbrokenLines(t *testing.T) {
	t.Parallel()

	p1 := strings.Repeat("alpha ", 120) // 720 chars
	p2 := strings.Repeat("beta ", 140)  // 700 chars
	p3 := strings.Repeat("gamma ", 140) // 840 chars
	doc := strings.TrimSpace(p1) + "\n\n" + strings.TrimSpace(p2) + "\n\n" + strings.TrimSpace(p3)

	chunks := embeddings.ChunkText(doc, embeddings.DefaultChunkOptions())
	if len(chunks) != 2 {
		t.Fatalf("3-paragraph 2260-char doc produced %d chunks, want 2", len(chunks))
	}
	// Chunk 0 should break cleanly at the paragraph boundary before p3 (ending in beta, not gamma).
	if strings.Contains(chunks[0].Text, "gamma") {
		t.Errorf("chunk 0 crossed paragraph boundary into p3")
	}
	// Chunk 1 should include overlap from the end of p2 plus all of p3.
	if !strings.Contains(chunks[1].Text, "beta") || !strings.Contains(chunks[1].Text, "gamma") {
		t.Errorf("chunk 1 missing overlap or final paragraph: %q", chunks[1].Text[:min(len(chunks[1].Text), 120)])
	}

	// Unbroken 4000-char string (like base64 or a long URL) must split cleanly without hanging.
	unbroken := strings.Repeat("x", 4000)
	unbrokenChunks := embeddings.ChunkText(unbroken, embeddings.DefaultChunkOptions())
	if len(unbrokenChunks) != 3 {
		t.Fatalf("4000-char unbroken string produced %d chunks, want 3", len(unbrokenChunks))
	}
	for i, ch := range unbrokenChunks {
		if n := len([]rune(ch.Text)); n == 0 || n > embeddings.DefaultMaxChunkChars {
			t.Errorf("unbroken chunk %d len = %d, want (0, %d]", i, n, embeddings.DefaultMaxChunkChars)
		}
	}

	// Dense CJK text without spaces must be bounded by DefaultMaxChunkBytes so
	// it stays safely inside EmbeddingGemma's token budget.
	cjk := strings.Repeat("日本語テスト", 300) // 1800 runes, 5400 UTF-8 bytes
	cjkChunks := embeddings.ChunkText(cjk, embeddings.DefaultChunkOptions())
	if len(cjkChunks) < 3 {
		t.Fatalf("5400-byte CJK text produced only %d chunks, want >= 3", len(cjkChunks))
	}
	for i, ch := range cjkChunks {
		if !utf8.ValidString(ch.Text) {
			t.Errorf("cjk chunk %d contains invalid UTF-8", i)
		}
		if len(ch.Text) > embeddings.DefaultMaxChunkBytes {
			t.Errorf("cjk chunk %d byte len = %d, exceeds DefaultMaxChunkBytes=%d", i, len(ch.Text), embeddings.DefaultMaxChunkBytes)
		}
	}

	// Oversized custom overlap (OverlapChars close to MaxChars) is clamped to
	// at most MaxChars/2 so unbroken runs never advance one character at a time.
	clamped := embeddings.ChunkText(strings.Repeat("a", 50), embeddings.ChunkOptions{MaxChars: 10, OverlapChars: 9})
	if len(clamped) > 10 {
		t.Fatalf("50-char text with MaxChars=10, OverlapChars=9 produced %d chunks, want <= 10", len(clamped))
	}
}

func TestExcerptNormalizesWhitespaceAndRespectsRuneBudget(t *testing.T) {
	t.Parallel()

	got := embeddings.Excerpt("  first\n\nsecond\t\tthird \xff fourth  ", 18)
	if !utf8.ValidString(got) {
		t.Fatalf("Excerpt produced invalid UTF-8: %q", got)
	}
	if len([]rune(got)) > 18 {
		t.Fatalf("Excerpt len = %d runes, want <= 18 (%q)", len([]rune(got)), got)
	}
	if !strings.HasSuffix(got, "…") {
		t.Fatalf("truncated Excerpt %q missing ellipsis", got)
	}

	short := embeddings.Excerpt("  compact   text  ", 50)
	if short != "compact text" {
		t.Fatalf("short Excerpt = %q, want %q", short, "compact text")
	}
}
