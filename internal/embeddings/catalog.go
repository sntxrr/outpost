package embeddings

import (
	"path/filepath"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/aihelper"
)

// CuratedModelTier classifies a curated built-in embedding model's target
// hardware and capability tier.
type CuratedModelTier string

const (
	TierRecommended CuratedModelTier = "recommended"
	TierBalanced    CuratedModelTier = "balanced"
	TierLightweight CuratedModelTier = "lightweight"
	TierUltraLight  CuratedModelTier = "ultra_light"
)

const (
	// Curated catalog model IDs.
	CatalogIDEmbeddingGemma300MQ8 = "embeddinggemma-300m-q8"
	CatalogIDNomicEmbedTextV15Q8  = "nomic-embed-text-v1.5-q8"
	CatalogIDBGESmallEnV15Q8      = "bge-small-en-v1.5-q8"
	CatalogIDAllMiniLML6V2Q8      = "all-minilm-l6-v2-q8"

	// Model-specific retrieval prompt prefixes.
	// EmbeddingGemmaQueryPrefix is defined in prompts.go.
	NomicQueryPrefix    = "search_query: "
	NomicDocumentPrefix = "search_document: "
	BGESmallQueryPrefix = "Represent this sentence for searching relevant passages: "

	// Per-model cosine-similarity floors (float32 vectors).
	// EmbeddingGemma's DefaultSimilarityFloor (0.30) was calibrated empirically
	// in Stage 1 (#806); the floors below are initial model-family defaults
	// reflecting each model's cosine similarity distribution (BGE's narrow
	// high-similarity cone, Nomic's mid-range retrieval scores, and all-MiniLM's
	// wider spread) and are stored per index in embedding_indexes.similarity_floor.
	NomicSimilarityFloor     = 0.45
	BGESmallSimilarityFloor  = 0.55
	AllMiniLMSimilarityFloor = 0.28

	// SmallContextMaxChunkChars caps chunk rune length for 512-token BERT
	// WordPiece models (such as BGE-small-en-v1.5 and all-MiniLM-L6-v2) at ~1
	// token/char worst-case so punctuation-heavy text (Markdown tables, URLs,
	// separator lines, code) stays inside the 512-token context/ubatch budget.
	SmallContextMaxChunkChars = 460
	// SmallContextMaxChunkBytes caps chunk UTF-8 byte length for 512-token
	// models so dense multi-byte scripts stay inside the 512-token budget.
	SmallContextMaxChunkBytes = 460
	// SmallContextOverlapChars preserves sentence context across adjacent
	// chunks for 512-token models.
	SmallContextOverlapChars = 60

	// SmallContextTokens is the native context window for 512-token models.
	SmallContextTokens = 512
	// StandardContextTokens is the native context window for 2048-token models.
	StandardContextTokens = 2048
)

// SmallContextChunkOptions returns conservative chunking bounds for 512-token
// embedding models.
func SmallContextChunkOptions() ChunkOptions {
	return ChunkOptions{
		MaxChars:     SmallContextMaxChunkChars,
		MaxBytes:     SmallContextMaxChunkBytes,
		OverlapChars: SmallContextOverlapChars,
	}
}

// ModelProfile defines the prompt formatting, chunking limits, hash-invalidation
// tag, calibrated cosine-similarity floor, and built-in llama-server context
// sizing for a known embedding model family (or generic defaults for unknown
// custom models).
type ModelProfile struct {
	// Name identifies the matched profile ("embeddinggemma", "nomic-embed-text",
	// "bge-small-en", "all-minilm", or "generic").
	Name string

	// QueryPrefix is prepended to search queries sent to /v1/embeddings.
	QueryPrefix string
	// DocumentPrefix is prepended ONLY to document chunk text sent to
	// /v1/embeddings — never to stored search excerpts.
	DocumentPrefix string

	// ChunkOptions bounds chunk length and overlap for this model's context window.
	ChunkOptions ChunkOptions

	// HashTag is mixed into ContentHash and ChunkHash for non-default profiles
	// so prompt or chunk-budget changes invalidate cached hashes safely. Empty
	// preserves EmbeddingGemma's existing Stage 1 hashes byte-for-byte.
	HashTag string

	// SimilarityFloor is the calibrated minimum cosine similarity required for
	// vector hits from this model to enter hybrid search results.
	SimilarityFloor float64

	// ContextTokens is the model's native token context window.
	ContextTokens int
	// HelperCtxSize, HelperBatchSize, and HelperUBatchSize configure built-in
	// llama-server (--ctx-size, --batch-size, --ubatch-size).
	HelperCtxSize    int
	HelperBatchSize  int
	HelperUBatchSize int
}

// CatalogModel describes one commit-pinned, SHA-256-verified GGUF model in
// Outpost's curated built-in embedding catalog.
type CatalogModel struct {
	ID                        string           `json:"id"`
	DisplayName               string           `json:"display_name"`
	Quantization              string           `json:"quantization"`
	Tier                      CuratedModelTier `json:"tier"`
	TierLabel                 string           `json:"tier_label"`
	Filename                  string           `json:"filename"`
	Repo                      string           `json:"repo"`
	CommitSHA                 string           `json:"commit_sha"`
	DownloadURL               string           `json:"download_url"`
	SizeBytes                 int64            `json:"size_bytes"`
	SHA256                    string           `json:"sha256"`
	Dimensions                int              `json:"dimensions"`
	ContextTokens             int              `json:"context_tokens"`
	SimilarityFloor           float64          `json:"similarity_floor"`
	LicenseName               string           `json:"license_name"`
	LicenseURL                string           `json:"license_url"`
	ProhibitedUseURL          string           `json:"prohibited_use_url,omitempty"`
	RequiresLicenseAcceptance bool             `json:"requires_license_acceptance"`
	Profile                   ModelProfile     `json:"-"`
}

var (
	embeddingGemmaProfile = ModelProfile{
		Name:             "embeddinggemma",
		QueryPrefix:      EmbeddingGemmaQueryPrefix,
		DocumentPrefix:   "",
		ChunkOptions:     DefaultChunkOptions(),
		HashTag:          "", // Keep Stage 1 ContentHash/ChunkHash byte-identical on upgrade.
		SimilarityFloor:  DefaultSimilarityFloor,
		ContextTokens:    StandardContextTokens,
		HelperCtxSize:    StandardContextTokens,
		HelperBatchSize:  StandardContextTokens,
		HelperUBatchSize: StandardContextTokens,
	}

	nomicEmbedTextProfile = ModelProfile{
		Name:             "nomic-embed-text",
		QueryPrefix:      NomicQueryPrefix,
		DocumentPrefix:   NomicDocumentPrefix,
		ChunkOptions:     DefaultChunkOptions(),
		HashTag:          "nomic-doc-v1",
		SimilarityFloor:  NomicSimilarityFloor,
		ContextTokens:    StandardContextTokens,
		HelperCtxSize:    StandardContextTokens,
		HelperBatchSize:  StandardContextTokens,
		HelperUBatchSize: StandardContextTokens,
	}

	bgeSmallEnProfile = ModelProfile{
		Name:             "bge-small-en",
		QueryPrefix:      BGESmallQueryPrefix,
		DocumentPrefix:   "",
		ChunkOptions:     SmallContextChunkOptions(),
		HashTag:          "bge-small-ctx512-v1",
		SimilarityFloor:  BGESmallSimilarityFloor,
		ContextTokens:    SmallContextTokens,
		HelperCtxSize:    SmallContextTokens,
		HelperBatchSize:  SmallContextTokens,
		HelperUBatchSize: SmallContextTokens,
	}

	allMiniLMProfile = ModelProfile{
		Name:             "all-minilm",
		QueryPrefix:      "",
		DocumentPrefix:   "",
		ChunkOptions:     SmallContextChunkOptions(),
		HashTag:          "minilm-ctx512-v1",
		SimilarityFloor:  AllMiniLMSimilarityFloor,
		ContextTokens:    SmallContextTokens,
		HelperCtxSize:    SmallContextTokens,
		HelperBatchSize:  SmallContextTokens,
		HelperUBatchSize: SmallContextTokens,
	}

	genericModelProfile = ModelProfile{
		Name:             "generic",
		QueryPrefix:      "",
		DocumentPrefix:   "",
		ChunkOptions:     DefaultChunkOptions(),
		HashTag:          "",
		SimilarityFloor:  DefaultSimilarityFloor,
		ContextTokens:    aihelper.DefaultCtxSize,
		HelperCtxSize:    aihelper.DefaultCtxSize,
		HelperBatchSize:  aihelper.DefaultBatchSize,
		HelperUBatchSize: aihelper.DefaultUBatchSize,
	}

	curatedCatalog = []CatalogModel{
		{
			ID:                        CatalogIDEmbeddingGemma300MQ8,
			DisplayName:               "EmbeddingGemma 300M",
			Quantization:              "Q8_0",
			Tier:                      TierRecommended,
			TierLabel:                 "Recommended (100+ languages)",
			Filename:                  "embeddinggemma-300M-Q8_0.gguf",
			Repo:                      "ggml-org/embeddinggemma-300M-GGUF",
			CommitSHA:                 "0f741b5a6585bd53aeb15cd1372c56f2a0f65e12",
			DownloadURL:               "https://huggingface.co/ggml-org/embeddinggemma-300M-GGUF/resolve/0f741b5a6585bd53aeb15cd1372c56f2a0f65e12/embeddinggemma-300M-Q8_0.gguf",
			SizeBytes:                 333590944,
			SHA256:                    "b5ce9d77a3fc4b3b39ccb5643c36777911cc4eb46a66962eadfa3f5f60490d63",
			Dimensions:                768,
			ContextTokens:             StandardContextTokens,
			SimilarityFloor:           embeddingGemmaProfile.SimilarityFloor,
			LicenseName:               "Gemma Terms of Use",
			LicenseURL:                "https://ai.google.dev/gemma/terms",
			ProhibitedUseURL:          "https://ai.google.dev/gemma/prohibited_use_policy",
			RequiresLicenseAcceptance: true,
			Profile:                   embeddingGemmaProfile,
		},
		{
			ID:                        CatalogIDNomicEmbedTextV15Q8,
			DisplayName:               "Nomic Embed Text v1.5",
			Quantization:              "Q8_0",
			Tier:                      TierBalanced,
			TierLabel:                 "Balanced (Open-Source)",
			Filename:                  "nomic-embed-text-v1.5.Q8_0.gguf",
			Repo:                      "nomic-ai/nomic-embed-text-v1.5-GGUF",
			CommitSHA:                 "0188c9bf409793f810680a5a431e7b899c46104c",
			DownloadURL:               "https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/0188c9bf409793f810680a5a431e7b899c46104c/nomic-embed-text-v1.5.Q8_0.gguf",
			SizeBytes:                 146146432,
			SHA256:                    "3e24342164b3d94991ba9692fdc0dd08e3fd7362e0aacc396a9a5c54a544c3b7",
			Dimensions:                768,
			ContextTokens:             StandardContextTokens,
			SimilarityFloor:           nomicEmbedTextProfile.SimilarityFloor,
			LicenseName:               "Apache-2.0",
			LicenseURL:                "https://www.apache.org/licenses/LICENSE-2.0",
			RequiresLicenseAcceptance: false,
			Profile:                   nomicEmbedTextProfile,
		},
		{
			ID:                        CatalogIDBGESmallEnV15Q8,
			DisplayName:               "BGE-small-en-v1.5",
			Quantization:              "Q8_0",
			Tier:                      TierLightweight,
			TierLabel:                 "Lightweight (English)",
			Filename:                  "bge-small-en-v1.5-q8_0.gguf",
			Repo:                      "CompendiumLabs/bge-small-en-v1.5-gguf",
			CommitSHA:                 "d32f8c040ea3b516330eeb75b72bcc2d3a780ab7",
			DownloadURL:               "https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/d32f8c040ea3b516330eeb75b72bcc2d3a780ab7/bge-small-en-v1.5-q8_0.gguf",
			SizeBytes:                 36806944,
			SHA256:                    "ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514",
			Dimensions:                384,
			ContextTokens:             SmallContextTokens,
			SimilarityFloor:           bgeSmallEnProfile.SimilarityFloor,
			LicenseName:               "MIT",
			LicenseURL:                "https://opensource.org/license/mit",
			RequiresLicenseAcceptance: false,
			Profile:                   bgeSmallEnProfile,
		},
		{
			ID:                        CatalogIDAllMiniLML6V2Q8,
			DisplayName:               "all-MiniLM-L6-v2",
			Quantization:              "Q8_0",
			Tier:                      TierUltraLight,
			TierLabel:                 "Ultra-light (Low RAM)",
			Filename:                  "all-MiniLM-L6-v2-Q8_0.gguf",
			Repo:                      "second-state/All-MiniLM-L6-v2-Embedding-GGUF",
			CommitSHA:                 "544f204f2eaa2d71361ffc74d6df7170285b286a",
			DownloadURL:               "https://huggingface.co/second-state/All-MiniLM-L6-v2-Embedding-GGUF/resolve/544f204f2eaa2d71361ffc74d6df7170285b286a/all-MiniLM-L6-v2-Q8_0.gguf",
			SizeBytes:                 25008064,
			SHA256:                    "263215c3cadd6e16740741a7624ab4cbb6c8e777688bd5331ecfbf5681c2f8ed",
			Dimensions:                384,
			ContextTokens:             SmallContextTokens,
			SimilarityFloor:           allMiniLMProfile.SimilarityFloor,
			LicenseName:               "Apache-2.0",
			LicenseURL:                "https://www.apache.org/licenses/LICENSE-2.0",
			RequiresLicenseAcceptance: false,
			Profile:                   allMiniLMProfile,
		},
	}
)

// CuratedCatalog returns a copy of the static 4-model curated built-in
// embedding catalog in canonical tier order.
func CuratedCatalog() []CatalogModel {
	out := make([]CatalogModel, len(curatedCatalog))
	copy(out, curatedCatalog)
	return out
}

// GenericModelProfile returns generic prompt, chunking, similarity-floor, and
// helper defaults (no prefixes, 0.30 floor, 2048-token chunking/helper bounds)
// for unknown custom .gguf files and unrecognized external embedding models.
// Note: unknown custom .gguf files are not binary-inspected for GGUF
// context_length headers and therefore assume a 2048-token context window.
func GenericModelProfile() ModelProfile {
	return genericModelProfile
}

// CatalogModelByID looks up a curated catalog model by its canonical ID
// (case-insensitive).
func CatalogModelByID(id string) (CatalogModel, bool) {
	clean := strings.TrimSpace(id)
	if clean == "" {
		return CatalogModel{}, false
	}
	for _, m := range curatedCatalog {
		if strings.EqualFold(m.ID, clean) {
			return m, true
		}
	}
	return CatalogModel{}, false
}

// CatalogModelByFilename looks up a curated catalog model by its GGUF filename
// or path basename (case-insensitive).
func CatalogModelByFilename(filename string) (CatalogModel, bool) {
	base := cleanBaseName(filename)
	if base == "" {
		return CatalogModel{}, false
	}
	for _, m := range curatedCatalog {
		if strings.EqualFold(m.Filename, base) {
			return m, true
		}
	}
	return CatalogModel{}, false
}

// LookupCatalogModel matches a curated catalog model by canonical ID, GGUF
// filename (or path basename), or GGUF filename stem (such as EffectiveModel).
func LookupCatalogModel(idOrFile string) (CatalogModel, bool) {
	clean := strings.TrimSpace(idOrFile)
	if clean == "" {
		return CatalogModel{}, false
	}
	if m, ok := CatalogModelByID(clean); ok {
		return m, true
	}
	base := cleanBaseName(clean)
	if base == "" {
		return CatalogModel{}, false
	}
	for _, m := range curatedCatalog {
		if strings.EqualFold(m.Filename, base) {
			return m, true
		}
		stem := strings.TrimSuffix(m.Filename, filepath.Ext(m.Filename))
		if strings.EqualFold(stem, base) {
			return m, true
		}
	}
	return CatalogModel{}, false
}

// ResolveModelProfile resolves the prompt, chunking, similarity-floor, and
// helper context profile for the supplied model identifiers (for example
// model_file followed by effective model name).
//
// Precedence:
//  1. Exact curated catalog match by ID, filename, or filename stem.
//  2. Model-name substring match (supporting external endpoints such as Ollama
//     and alternate quantizations of curated model families).
//  3. Safe generic defaults for custom .gguf files and unrecognized models.
func ResolveModelProfile(identifiers ...string) ModelProfile {
	for _, raw := range identifiers {
		if m, ok := LookupCatalogModel(raw); ok {
			return m.Profile
		}
	}
	for _, raw := range identifiers {
		if p, ok := matchProfileBySubstring(raw); ok {
			return p
		}
	}
	return genericModelProfile
}

// SimilarityFloorForModel returns the calibrated cosine-similarity floor for
// the given model identifier(s), falling back to DefaultSimilarityFloor.
func SimilarityFloorForModel(identifiers ...string) float64 {
	return ResolveModelProfile(identifiers...).SimilarityFloor
}

func matchProfileBySubstring(identifier string) (ModelProfile, bool) {
	// Match against the basename so parent directory names in a model_file path
	// (e.g. /data/embeddinggemma-old/bge-small-en-v1.5-q4_k_m.gguf) never hijack
	// profile selection while preserving Hugging Face "org/model" and Ollama
	// "model:tag" names.
	base := cleanBaseName(identifier)
	if base == "" {
		return ModelProfile{}, false
	}
	lower := strings.ToLower(base)
	switch {
	case strings.Contains(lower, "embeddinggemma"):
		return embeddingGemmaProfile, true
	case strings.Contains(lower, "nomic-embed-text"):
		return nomicEmbedTextProfile, true
	case strings.Contains(lower, "bge-small-en"):
		return bgeSmallEnProfile, true
	case strings.Contains(lower, "all-minilm"), strings.Contains(lower, "all_minilm"):
		return allMiniLMProfile, true
	default:
		return ModelProfile{}, false
	}
}

func cleanBaseName(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	// Normalize Windows separators defensively so callers passing mixed paths
	// still extract the filename cleanly.
	trimmed = strings.ReplaceAll(trimmed, "\\", "/")
	base := filepath.Base(trimmed)
	if base == "" || base == "." || base == "/" || base == ".." {
		return ""
	}
	return base
}
