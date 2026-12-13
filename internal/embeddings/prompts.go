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
	return ResolveModelProfile(model).QueryPrefix == EmbeddingGemmaQueryPrefix
}

// FormatQueryForModel sanitizes query and applies model-specific search query
// formatting when required (for example EmbeddingGemma, Nomic, or BGE-small
// retrieval query prefixes).
func FormatQueryForModel(model, query string) string {
	return FormatQueryForProfile(ResolveModelProfile(model), query)
}

// FormatQueryForProfile sanitizes query and applies profile.QueryPrefix when
// configured, normalizing an existing prefix idempotently.
func FormatQueryForProfile(profile ModelProfile, query string) string {
	clean := strings.TrimSpace(SanitizeUTF8(query))
	if clean == "" {
		return ""
	}
	return applyPromptPrefix(clean, profile.QueryPrefix)
}

// FormatDocumentForModel sanitizes document text and applies model-specific
// document formatting when required (for example Nomic's "search_document: "
// prefix). Document prefixes must only be applied to text sent to
// /v1/embeddings — never to stored search excerpts.
func FormatDocumentForModel(model, text string) string {
	return FormatDocumentForProfile(ResolveModelProfile(model), text)
}

// FormatDocumentForProfile sanitizes document text and applies
// profile.DocumentPrefix when configured. Document prefixes must only be
// applied to text sent to /v1/embeddings — never to stored search excerpts.
func FormatDocumentForProfile(profile ModelProfile, text string) string {
	clean := SanitizeUTF8(text)
	if profile.DocumentPrefix == "" {
		return clean
	}
	if strings.TrimSpace(clean) == "" {
		return ""
	}
	return applyPromptPrefix(clean, profile.DocumentPrefix)
}

func applyPromptPrefix(text, prefix string) string {
	if prefix == "" {
		return text
	}
	if len(text) >= len(prefix) && strings.EqualFold(text[:len(prefix)], prefix) {
		return prefix + text[len(prefix):]
	}
	return prefix + text
}
