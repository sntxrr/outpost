package embeddings

import (
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

func TestNextChunkBatchEnd(t *testing.T) {
	t.Parallel()

	splitAll := func(texts []string, maxChunks, maxChars, prefixChars int) [][]int {
		var batches [][]int
		for start := 0; start < len(texts); {
			end := nextChunkBatchEnd(len(texts), func(i int) string { return texts[i] }, start, maxChunks, maxChars, prefixChars)
			if end <= start {
				t.Fatalf("nextChunkBatchEnd did not advance: start=%d end=%d", start, end)
			}
			var sizes []int
			for i := start; i < end; i++ {
				sizes = append(sizes, utf8.RuneCountInString(texts[i]))
			}
			batches = append(batches, sizes)
			start = end
		}
		return batches
	}

	t.Run("built-in short chunks cap at 4", func(t *testing.T) {
		t.Parallel()
		texts := make([]string, 10)
		for i := range texts {
			texts[i] = strings.Repeat("a", 200)
		}
		got := splitAll(texts, DefaultBuiltInMaxChunksPerRequest, DefaultBuiltInMaxCharsPerRequest, 0)
		want := [][]int{
			{200, 200, 200, 200},
			{200, 200, 200, 200},
			{200, 200},
		}
		if !slices.EqualFunc(got, want, slices.Equal) {
			t.Fatalf("batches = %v, want %v", got, want)
		}
	})

	t.Run("built-in dense chunks split on character budget", func(t *testing.T) {
		t.Parallel()
		texts := []string{
			strings.Repeat("x", 1800),
			strings.Repeat("x", 1800),
			strings.Repeat("x", 1800),
			strings.Repeat("x", 1800),
			strings.Repeat("x", 1800),
		}
		// 1800+1800=3600 <= 4800, adding a 3rd gives 5400 > 4800 -> splits 2, 2, 1.
		got := splitAll(texts, DefaultBuiltInMaxChunksPerRequest, DefaultBuiltInMaxCharsPerRequest, 0)
		want := [][]int{
			{1800, 1800},
			{1800, 1800},
			{1800},
		}
		if !slices.EqualFunc(got, want, slices.Equal) {
			t.Fatalf("batches = %v, want %v", got, want)
		}
	})

	t.Run("exact character budget boundary, rune counting, and document prefix", func(t *testing.T) {
		t.Parallel()
		exact := []string{
			strings.Repeat("語", 1600),
			strings.Repeat("語", 1600),
			strings.Repeat("語", 1600),
		}
		// 3 * 1600 runes = 4800 runes (exact fit when prefix is empty).
		gotExact := splitAll(exact, DefaultBuiltInMaxChunksPerRequest, DefaultBuiltInMaxCharsPerRequest, 0)
		wantExact := [][]int{{1600, 1600, 1600}}
		if !slices.EqualFunc(gotExact, wantExact, slices.Equal) {
			t.Fatalf("exact boundary batches = %v, want %v", gotExact, wantExact)
		}

		// With Nomic's document prefix (17 chars per chunk), 3 * (1600+17) = 4851 > 4800 -> splits 2 + 1.
		nomicPrefixLen := utf8.RuneCountInString(NomicDocumentPrefix)
		gotPrefixed := splitAll(exact, DefaultBuiltInMaxChunksPerRequest, DefaultBuiltInMaxCharsPerRequest, nomicPrefixLen)
		wantPrefixed := [][]int{{1600, 1600}, {1600}}
		if !slices.EqualFunc(gotPrefixed, wantPrefixed, slices.Equal) {
			t.Fatalf("prefixed boundary batches = %v, want %v", gotPrefixed, wantPrefixed)
		}

		overByOne := []string{
			strings.Repeat("語", 1600),
			strings.Repeat("語", 1600),
			strings.Repeat("語", 1601),
		}
		gotOver := splitAll(overByOne, DefaultBuiltInMaxChunksPerRequest, DefaultBuiltInMaxCharsPerRequest, 0)
		wantOver := [][]int{{1600, 1600}, {1601}}
		if !slices.EqualFunc(gotOver, wantOver, slices.Equal) {
			t.Fatalf("over-by-one batches = %v, want %v", gotOver, wantOver)
		}
	})

	t.Run("single oversized chunk is always allowed", func(t *testing.T) {
		t.Parallel()
		texts := []string{
			strings.Repeat("a", 6000),
			strings.Repeat("b", 100),
			strings.Repeat("c", 6000),
		}
		got := splitAll(texts, DefaultBuiltInMaxChunksPerRequest, DefaultBuiltInMaxCharsPerRequest, 0)
		want := [][]int{{6000}, {100}, {6000}}
		if !slices.EqualFunc(got, want, slices.Equal) {
			t.Fatalf("oversized batches = %v, want %v", got, want)
		}
	})

	t.Run("external mode uses 32-chunk cap with no character budget cap", func(t *testing.T) {
		t.Parallel()
		texts := make([]string, 35)
		for i := range texts {
			texts[i] = strings.Repeat("z", 1800)
		}
		got := splitAll(texts, DefaultMaxChunksPerRequest, 0, 0)
		if len(got) != 2 || len(got[0]) != 32 || len(got[1]) != 3 {
			t.Fatalf("external batches lengths = [%d, ...], want [32, 3] (total=%d)", len(got), len(got))
		}
	})
}

func TestServiceModeAwareExplicitOverrides(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{})
	overrideSvc, err := NewService(ServiceOptions{
		DB: store,
		Config: config.AIEmbeddingsSettings{
			URL:   "http://127.0.0.1:11434",
			Model: "text-embedding-3-small",
		},
		InteractiveTimeout:  750 * time.Millisecond,
		ProbeTimeout:        7 * time.Second,
		BatchTimeout:        45 * time.Second,
		MaxChunksPerRequest: 6,
		MaxCharsPerRequest:  2400,
	})
	if err != nil {
		t.Fatalf("NewService(overrides): %v", err)
	}
	t.Cleanup(func() { _ = overrideSvc.Close(t.Context()) })

	for _, mode := range []config.AIEmbeddingsMode{config.AIEmbeddingsExternal, config.AIEmbeddingsBuiltIn} {
		if got := overrideSvc.batchTimeoutForMode(mode); got != 45*time.Second {
			t.Fatalf("override batchTimeoutForMode(%s) = %v, want 45s", mode, got)
		}
		if chunks, chars := overrideSvc.requestBatchLimits(mode); chunks != 6 || chars != 2400 {
			t.Fatalf("override requestBatchLimits(%s) = (%d, %d), want (6, 2400)", mode, chunks, chars)
		}
	}

	ovClient, err := overrideSvc.currentClientForSnapshot(overrideSvc.snapshot())
	if err != nil {
		t.Fatalf("override currentClientForSnapshot: %v", err)
	}
	if ovClient.interactiveTimeout != 750*time.Millisecond ||
		ovClient.probeTimeout != 7*time.Second ||
		ovClient.batchTimeout != 45*time.Second {
		t.Fatalf("override client timeouts = (interactive=%v, probe=%v, batch=%v), want (750ms, 7s, 45s)",
			ovClient.interactiveTimeout, ovClient.probeTimeout, ovClient.batchTimeout)
	}
}
