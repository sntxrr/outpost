package embeddings_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
)

func TestFormatQueryForModel(t *testing.T) {
	t.Parallel()

	cases := []struct {
		model string
		query string
		want  string
	}{
		{
			model: "embeddinggemma-300M-Q8_0",
			query: "the tool Steve recommended",
			want:  "task: search result | query: the tool Steve recommended",
		},
		{
			model: "embeddinggemma-300m-q8",
			query: "the tool Steve recommended",
			want:  "task: search result | query: the tool Steve recommended",
		},
		{
			model: "Google/EmbeddingGemma-300m",
			query: "  quarterly tax receipt  ",
			want:  "task: search result | query: quarterly tax receipt",
		},
		{
			model: "embeddinggemma-300M-Q8_0",
			query: "task: search result | query: already prefixed",
			want:  "task: search result | query: already prefixed",
		},
		{
			model: "embeddinggemma-300M-Q8_0",
			query: "Task: Search Result | Query: mixed case prefix",
			want:  "task: search result | query: mixed case prefix",
		},
		{
			model: "nomic-embed-text",
			query: "the tool Steve recommended",
			want:  "search_query: the tool Steve recommended",
		},
		{
			model: "nomic-embed-text-v1.5.Q8_0.gguf",
			query: "Search_Query: already prefixed",
			want:  "search_query: already prefixed",
		},
		{
			model: "bge-small-en-v1.5-q8",
			query: "quarterly tax receipt",
			want:  "Represent this sentence for searching relevant passages: quarterly tax receipt",
		},
		{
			model: "BAAI/bge-small-en-v1.5",
			query: "represent this sentence for searching relevant passages: already prefixed",
			want:  "Represent this sentence for searching relevant passages: already prefixed",
		},
		{
			model: "all-minilm-l6-v2-q8",
			query: "quarterly tax receipt",
			want:  "quarterly tax receipt",
		},
		{
			model: "all-minilm:l6-v2",
			query: "  quarterly tax receipt  ",
			want:  "quarterly tax receipt",
		},
		{
			model: "text-embedding-3-small",
			query: "invalid \xff\xfe utf8",
			want:  "invalid  utf8",
		},
		{
			model: "embeddinggemma-300M-Q8_0",
			query: "  \xff\xfe  ",
			want:  "",
		},
	}

	for _, tc := range cases {
		if got := embeddings.FormatQueryForModel(tc.model, tc.query); got != tc.want {
			t.Errorf("FormatQueryForModel(%q, %q) = %q, want %q", tc.model, tc.query, got, tc.want)
		}
	}
}

func TestFormatDocumentForModel(t *testing.T) {
	t.Parallel()

	cases := []struct {
		model string
		text  string
		want  string
	}{
		{
			model: "embeddinggemma-300M-Q8_0.gguf",
			text:  "Project status note \xff",
			want:  "Project status note ",
		},
		{
			model: "nomic-embed-text-v1.5.Q8_0.gguf",
			text:  "Project status note \xff",
			want:  "search_document: Project status note ",
		},
		{
			model: "nomic-embed-text:latest",
			text:  "Search_Document: already prefixed",
			want:  "search_document: already prefixed",
		},
		{
			model: "nomic-embed-text",
			text:  "  \xff\xfe  ",
			want:  "",
		},
		{
			model: "bge-small-en-v1.5-q8_0.gguf",
			text:  "Project status note",
			want:  "Project status note",
		},
		{
			model: "all-MiniLM-L6-v2-Q8_0.gguf",
			text:  "Project status note",
			want:  "Project status note",
		},
		{
			model: "custom-model.gguf",
			text:  "Project status note",
			want:  "Project status note",
		},
	}

	for _, tc := range cases {
		if got := embeddings.FormatDocumentForModel(tc.model, tc.text); got != tc.want {
			t.Errorf("FormatDocumentForModel(%q, %q) = %q, want %q", tc.model, tc.text, got, tc.want)
		}
	}
}
