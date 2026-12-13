package embeddings_test

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
)

func TestCuratedCatalogInvariants(t *testing.T) {
	t.Parallel()

	catalog := embeddings.CuratedCatalog()
	if len(catalog) != 4 {
		t.Fatalf("CuratedCatalog() len = %d, want 4", len(catalog))
	}

	commitRe := regexp.MustCompile(`^[0-9a-f]{40}$`)
	sha256Re := regexp.MustCompile(`^[0-9a-f]{64}$`)

	type expectedEntry struct {
		id         string
		tier       embeddings.CuratedModelTier
		filename   string
		repo       string
		sizeBytes  int64
		sha256     string
		dims       int
		ctxTokens  int
		floor      float64
		reqLicense bool
	}
	want := []expectedEntry{
		{
			id:         embeddings.CatalogIDEmbeddingGemma300MQ8,
			tier:       embeddings.TierRecommended,
			filename:   "embeddinggemma-300M-Q8_0.gguf",
			repo:       "ggml-org/embeddinggemma-300M-GGUF",
			sizeBytes:  333590944,
			sha256:     "b5ce9d77a3fc4b3b39ccb5643c36777911cc4eb46a66962eadfa3f5f60490d63",
			dims:       768,
			ctxTokens:  2048,
			floor:      embeddings.DefaultSimilarityFloor,
			reqLicense: true,
		},
		{
			id:         embeddings.CatalogIDNomicEmbedTextV15Q8,
			tier:       embeddings.TierBalanced,
			filename:   "nomic-embed-text-v1.5.Q8_0.gguf",
			repo:       "nomic-ai/nomic-embed-text-v1.5-GGUF",
			sizeBytes:  146146432,
			sha256:     "3e24342164b3d94991ba9692fdc0dd08e3fd7362e0aacc396a9a5c54a544c3b7",
			dims:       768,
			ctxTokens:  2048,
			floor:      embeddings.NomicSimilarityFloor,
			reqLicense: false,
		},
		{
			id:         embeddings.CatalogIDBGESmallEnV15Q8,
			tier:       embeddings.TierLightweight,
			filename:   "bge-small-en-v1.5-q8_0.gguf",
			repo:       "CompendiumLabs/bge-small-en-v1.5-gguf",
			sizeBytes:  36806944,
			sha256:     "ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514",
			dims:       384,
			ctxTokens:  512,
			floor:      embeddings.BGESmallSimilarityFloor,
			reqLicense: false,
		},
		{
			id:         embeddings.CatalogIDAllMiniLML6V2Q8,
			tier:       embeddings.TierUltraLight,
			filename:   "all-MiniLM-L6-v2-Q8_0.gguf",
			repo:       "second-state/All-MiniLM-L6-v2-Embedding-GGUF",
			sizeBytes:  25008064,
			sha256:     "263215c3cadd6e16740741a7624ab4cbb6c8e777688bd5331ecfbf5681c2f8ed",
			dims:       384,
			ctxTokens:  512,
			floor:      embeddings.AllMiniLMSimilarityFloor,
			reqLicense: false,
		},
	}

	for i, w := range want {
		got := catalog[i]
		if got.ID != w.id {
			t.Errorf("[%d] ID = %q, want %q", i, got.ID, w.id)
		}
		if got.Tier != w.tier || got.TierLabel == "" || got.DisplayName == "" || got.Quantization != "Q8_0" {
			t.Errorf("[%d] metadata incomplete: %+v", i, got)
		}
		if got.Filename != w.filename || got.Repo != w.repo {
			t.Errorf("[%d] filename/repo = (%q, %q), want (%q, %q)", i, got.Filename, got.Repo, w.filename, w.repo)
		}
		if !commitRe.MatchString(got.CommitSHA) {
			t.Errorf("[%d] CommitSHA = %q, want 40-hex commit", i, got.CommitSHA)
		}
		wantURL := fmt.Sprintf("https://huggingface.co/%s/resolve/%s/%s", got.Repo, got.CommitSHA, got.Filename)
		if got.DownloadURL != wantURL {
			t.Errorf("[%d] DownloadURL = %q, want %q", i, got.DownloadURL, wantURL)
		}
		if parsed, err := url.Parse(got.DownloadURL); err != nil || parsed.Scheme != "https" || parsed.Host != "huggingface.co" {
			t.Errorf("[%d] invalid DownloadURL %q: %v", i, got.DownloadURL, err)
		}
		if got.SizeBytes != w.sizeBytes {
			t.Errorf("[%d] SizeBytes = %d, want %d", i, got.SizeBytes, w.sizeBytes)
		}
		if got.SHA256 != w.sha256 || !sha256Re.MatchString(got.SHA256) {
			t.Errorf("[%d] SHA256 = %q, want %q", i, got.SHA256, w.sha256)
		}
		if got.Dimensions != w.dims {
			t.Errorf("[%d] Dimensions = %d, want %d", i, got.Dimensions, w.dims)
		}
		if got.ContextTokens != w.ctxTokens || got.Profile.ContextTokens != w.ctxTokens {
			t.Errorf("[%d] ContextTokens = (%d, profile %d), want %d", i, got.ContextTokens, got.Profile.ContextTokens, w.ctxTokens)
		}
		if got.Profile.HelperCtxSize != w.ctxTokens || got.Profile.HelperBatchSize != w.ctxTokens || got.Profile.HelperUBatchSize != w.ctxTokens {
			t.Errorf("[%d] helper sizes = (%d, %d, %d), want %d", i, got.Profile.HelperCtxSize, got.Profile.HelperBatchSize, got.Profile.HelperUBatchSize, w.ctxTokens)
		}
		if got.SimilarityFloor != w.floor || got.Profile.SimilarityFloor != w.floor {
			t.Errorf("[%d] SimilarityFloor = (%v, profile %v), want %v", i, got.SimilarityFloor, got.Profile.SimilarityFloor, w.floor)
		}
		if got.RequiresLicenseAcceptance != w.reqLicense {
			t.Errorf("[%d] RequiresLicenseAcceptance = %v, want %v", i, got.RequiresLicenseAcceptance, w.reqLicense)
		}
		if got.LicenseName == "" || !strings.HasPrefix(got.LicenseURL, "https://") {
			t.Errorf("[%d] license metadata incomplete: name=%q url=%q", i, got.LicenseName, got.LicenseURL)
		}
		if w.reqLicense && !strings.HasPrefix(got.ProhibitedUseURL, "https://") {
			t.Errorf("[%d] ProhibitedUseURL missing for Gemma model: %q", i, got.ProhibitedUseURL)
		}
	}

	// Mutating the returned slice must not mutate the package catalog.
	catalog[0].ID = "mutated"
	if fresh := embeddings.CuratedCatalog(); fresh[0].ID != embeddings.CatalogIDEmbeddingGemma300MQ8 {
		t.Fatalf("CuratedCatalog returned shared backing array; got %q", fresh[0].ID)
	}
}

func TestCatalogLookupsAndProfilePrecedence(t *testing.T) {
	t.Parallel()

	// Exact ID, filename, full path, and stem lookups.
	for _, m := range embeddings.CuratedCatalog() {
		if got, ok := embeddings.CatalogModelByID(strings.ToUpper(m.ID)); !ok || got.ID != m.ID {
			t.Errorf("CatalogModelByID(%q) = (%q, %v), want %q", m.ID, got.ID, ok, m.ID)
		}
		if got, ok := embeddings.CatalogModelByFilename("/var/lib/outpost/models/" + m.Filename); !ok || got.ID != m.ID {
			t.Errorf("CatalogModelByFilename(%q) = (%q, %v), want %q", m.Filename, got.ID, ok, m.ID)
		}
		stem := strings.TrimSuffix(m.Filename, ".gguf")
		if got, ok := embeddings.LookupCatalogModel(stem); !ok || got.ID != m.ID {
			t.Errorf("LookupCatalogModel(stem=%q) = (%q, %v), want %q", stem, got.ID, ok, m.ID)
		}
	}

	if _, ok := embeddings.CatalogModelByID("unknown-model"); ok {
		t.Error("CatalogModelByID(unknown-model) = true, want false")
	}
	if _, ok := embeddings.CatalogModelByFilename("custom.gguf"); ok {
		t.Error("CatalogModelByFilename(custom.gguf) = true, want false")
	}

	cases := []struct {
		name        string
		identifiers []string
		wantProfile string
		wantFloor   float64
		wantCtx     int
		wantQuery   string
		wantDoc     string
		wantTag     string
	}{
		{
			name:        "catalog filename wins over custom model alias",
			identifiers: []string{"/data/models/bge-small-en-v1.5-q8_0.gguf", "my-custom-alias"},
			wantProfile: "bge-small-en",
			wantFloor:   embeddings.BGESmallSimilarityFloor,
			wantCtx:     512,
			wantQuery:   embeddings.BGESmallQueryPrefix,
			wantDoc:     "",
			wantTag:     "bge-small-ctx512-v1",
		},
		{
			name:        "catalog ID matches directly",
			identifiers: []string{embeddings.CatalogIDNomicEmbedTextV15Q8},
			wantProfile: "nomic-embed-text",
			wantFloor:   embeddings.NomicSimilarityFloor,
			wantCtx:     2048,
			wantQuery:   embeddings.NomicQueryPrefix,
			wantDoc:     embeddings.NomicDocumentPrefix,
			wantTag:     "nomic-doc-v1",
		},
		{
			name:        "catalog filename wins over conflicting substring in custom alias",
			identifiers: []string{"all-MiniLM-L6-v2-Q8_0.gguf", "nomic-embed-text-alias"},
			wantProfile: "all-minilm",
			wantFloor:   embeddings.AllMiniLMSimilarityFloor,
			wantCtx:     512,
			wantQuery:   "",
			wantDoc:     "",
			wantTag:     "minilm-ctx512-v1",
		},
		{
			name:        "ollama external nomic substring fallback",
			identifiers: []string{"nomic-embed-text:latest"},
			wantProfile: "nomic-embed-text",
			wantFloor:   embeddings.NomicSimilarityFloor,
			wantCtx:     2048,
			wantQuery:   embeddings.NomicQueryPrefix,
			wantDoc:     embeddings.NomicDocumentPrefix,
			wantTag:     "nomic-doc-v1",
		},
		{
			name:        "external BGE-small-en substring fallback",
			identifiers: []string{"BAAI/bge-small-en-v1.5"},
			wantProfile: "bge-small-en",
			wantFloor:   embeddings.BGESmallSimilarityFloor,
			wantCtx:     512,
			wantQuery:   embeddings.BGESmallQueryPrefix,
			wantDoc:     "",
			wantTag:     "bge-small-ctx512-v1",
		},
		{
			name:        "ollama external all-minilm substring fallback",
			identifiers: []string{"all-minilm:l6-v2"},
			wantProfile: "all-minilm",
			wantFloor:   embeddings.AllMiniLMSimilarityFloor,
			wantCtx:     512,
			wantQuery:   "",
			wantDoc:     "",
			wantTag:     "minilm-ctx512-v1",
		},
		{
			name:        "alternate quantization gguf falls back to substring profile",
			identifiers: []string{"/data/models/nomic-embed-text-v1.5.Q4_K_M.gguf", "nomic-embed-text-v1.5.Q4_K_M"},
			wantProfile: "nomic-embed-text",
			wantFloor:   embeddings.NomicSimilarityFloor,
			wantCtx:     2048,
			wantQuery:   embeddings.NomicQueryPrefix,
			wantDoc:     embeddings.NomicDocumentPrefix,
			wantTag:     "nomic-doc-v1",
		},
		{
			name:        "parent directory name never hijacks substring profile match",
			identifiers: []string{"/data/embeddinggemma-old/bge-small-en-v1.5-q4_k_m.gguf", "bge-small-en-v1.5-q4_k_m"},
			wantProfile: "bge-small-en",
			wantFloor:   embeddings.BGESmallSimilarityFloor,
			wantCtx:     512,
			wantQuery:   embeddings.BGESmallQueryPrefix,
			wantDoc:     "",
			wantTag:     "bge-small-ctx512-v1",
		},
		{
			name:        "custom dropped gguf falls back to safe generic defaults",
			identifiers: []string{"/data/models/my-custom-embedder-q8.gguf", "my-custom-embedder-q8"},
			wantProfile: "generic",
			wantFloor:   embeddings.DefaultSimilarityFloor,
			wantCtx:     2048,
			wantQuery:   "",
			wantDoc:     "",
			wantTag:     "",
		},
		{
			name:        "non-english BGE variant does not get English BGE-small prefix",
			identifiers: []string{"BAAI/bge-small-zh-v1.5"},
			wantProfile: "generic",
			wantFloor:   embeddings.DefaultSimilarityFloor,
			wantCtx:     2048,
			wantQuery:   "",
			wantDoc:     "",
			wantTag:     "",
		},
		{
			name:        "unknown external API model uses generic defaults",
			identifiers: []string{"text-embedding-3-small"},
			wantProfile: "generic",
			wantFloor:   embeddings.DefaultSimilarityFloor,
			wantCtx:     2048,
			wantQuery:   "",
			wantDoc:     "",
			wantTag:     "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := embeddings.ResolveModelProfile(tc.identifiers...)
			if got.Name != tc.wantProfile {
				t.Errorf("Name = %q, want %q", got.Name, tc.wantProfile)
			}
			if got.SimilarityFloor != tc.wantFloor {
				t.Errorf("SimilarityFloor = %v, want %v", got.SimilarityFloor, tc.wantFloor)
			}
			if got.ContextTokens != tc.wantCtx || got.HelperCtxSize != tc.wantCtx || got.HelperBatchSize != tc.wantCtx || got.HelperUBatchSize != tc.wantCtx {
				t.Errorf("context/helper sizes = (%d, %d, %d, %d), want %d", got.ContextTokens, got.HelperCtxSize, got.HelperBatchSize, got.HelperUBatchSize, tc.wantCtx)
			}
			if got.QueryPrefix != tc.wantQuery {
				t.Errorf("QueryPrefix = %q, want %q", got.QueryPrefix, tc.wantQuery)
			}
			if got.DocumentPrefix != tc.wantDoc {
				t.Errorf("DocumentPrefix = %q, want %q", got.DocumentPrefix, tc.wantDoc)
			}
			if got.HashTag != tc.wantTag {
				t.Errorf("HashTag = %q, want %q", got.HashTag, tc.wantTag)
			}
			if floor := embeddings.SimilarityFloorForModel(tc.identifiers...); floor != tc.wantFloor {
				t.Errorf("SimilarityFloorForModel = %v, want %v", floor, tc.wantFloor)
			}
		})
	}
}
