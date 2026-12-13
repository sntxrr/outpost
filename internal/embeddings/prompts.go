// Package embeddings provides the shared text chunking, content hashing,
// OpenAI-compatible /v1/embeddings HTTP client, model-aware query formatting,
// weighted Reciprocal Rank Fusion, cosine similarity filtering, and
// deterministic hybrid cursor pagination helpers.
package embeddings

import "strings"

const (
	// DefaultSimilarityFloor is the calibrated minimum cosine similarity required
	// for a vector hit to enter hybrid search results (float32 vectors).
	DefaultSimilarityFloor = 0.30

	// EmbeddingGemmaQueryPrefix is the retrieval query prompt required by
	// EmbeddingGemma models to separate relevant passages from unrelated queries.
	EmbeddingGemmaQueryPrefix = "task: search result | query: "
)

// SanitizeUTF8 strips any invalid UTF-8 byte sequences so text can be hashed
// deterministically and encoded cleanly as JSON.
func SanitizeUTF8(s string) string {
	return strings.ToValidUTF8(s, "")
}

// RequiresEmbeddingGemmaQueryPrefix reports whether model needs the
// EmbeddingGemma search query prefix.
func RequiresEmbeddingGemmaQueryPrefix(model string) bool {
	return strings.Contains(strings.ToLower(model), "embeddinggemma")
}

// FormatQueryForModel sanitizes query and applies model-specific search query
// formatting when required (such as EmbeddingGemma's search query prefix).
func FormatQueryForModel(model, query string) string {
	clean := strings.TrimSpace(SanitizeUTF8(query))
	if clean == "" {
		return ""
	}
	if RequiresEmbeddingGemmaQueryPrefix(model) {
		if len(clean) >= len(EmbeddingGemmaQueryPrefix) && strings.EqualFold(clean[:len(EmbeddingGemmaQueryPrefix)], EmbeddingGemmaQueryPrefix) {
			return EmbeddingGemmaQueryPrefix + clean[len(EmbeddingGemmaQueryPrefix):]
		}
		return EmbeddingGemmaQueryPrefix + clean
	}
	return clean
}
