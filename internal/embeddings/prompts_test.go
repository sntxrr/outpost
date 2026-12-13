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
			want:  "the tool Steve recommended",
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
