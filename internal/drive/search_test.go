package drive

import (
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

func TestFileExtensionAndMediaClassification(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		kind     string
		wantExt  string
		wantCat  string
		wantMIME string
	}{
		{name: "Reports", kind: "folder", wantExt: "", wantCat: "folder", wantMIME: ""},
		{name: "Invoice.PDF", kind: "file", wantExt: "pdf", wantCat: "pdf", wantMIME: "application/pdf"},
		{name: "Photo.HEIC", kind: "file", wantExt: "heic", wantCat: "image", wantMIME: "image/heic"},
		{name: ".hidden.txt", kind: "file", wantExt: "txt", wantCat: "text", wantMIME: "text/plain"},
		{name: ".gitignore", kind: "file", wantExt: "", wantCat: "other", wantMIME: "application/octet-stream"},
		{name: "notes.md", kind: "file", wantExt: "md", wantCat: "markdown", wantMIME: "text/markdown"},
		{name: "track.flac", kind: "file", wantExt: "flac", wantCat: "audio", wantMIME: "audio/flac"},
		{name: "clip.mov", kind: "file", wantExt: "mov", wantCat: "video", wantMIME: "video/quicktime"},
		{name: "app.tsx", kind: "file", wantExt: "tsx", wantCat: "code", wantMIME: "text/typescript"},
		{name: "backup.tar.gz", kind: "file", wantExt: "gz", wantCat: "archive", wantMIME: "application/gzip"},
	}

	for _, tc := range cases {
		ext := fileExtension(tc.name, tc.kind)
		if ext != tc.wantExt {
			t.Errorf("fileExtension(%q, %q) = %q, want %q", tc.name, tc.kind, ext, tc.wantExt)
		}
		cat, mimeType, tokens := mediaClassification(tc.name, tc.kind)
		if cat != tc.wantCat || mimeType != tc.wantMIME {
			t.Errorf("mediaClassification(%q, %q) = (%q, %q), want (%q, %q)", tc.name, tc.kind, cat, mimeType, tc.wantCat, tc.wantMIME)
		}
		if !strings.Contains(" "+tokens+" ", " "+tc.wantCat+" ") {
			t.Errorf("mediaClassification(%q, %q) tokens %q missing category %q", tc.name, tc.kind, tokens, tc.wantCat)
		}
	}
}

func TestParseSearchQueryOperatorsAndSafety(t *testing.T) {
	t.Parallel()

	parsed, err := parseSearchQuery(SearchOptions{
		Query: `"annual budget" café -draft -"old copy" type:pdf -type:archive ext:.txt -ext:log folder:"Files/Q1 Reports" -folder:Archive in:trash include:hidden is:starred`,
	})
	if err != nil {
		t.Fatalf("parseSearchQuery: %v", err)
	}
	if len(parsed.positiveTerms) != 2 || !parsed.positiveTerms[0].Phrase || !slices.Equal(parsed.positiveTerms[0].Tokens, []string{"annual", "budget"}) {
		t.Fatalf("unexpected positive terms: %+v", parsed.positiveTerms)
	}
	if parsed.positiveTerms[1].Phrase || !slices.Equal(parsed.positiveTerms[1].Tokens, []string{"café"}) {
		t.Fatalf("unexpected second positive term: %+v", parsed.positiveTerms[1])
	}
	if len(parsed.excludedTerms) != 2 || parsed.excludedTerms[0].Phrase || !parsed.excludedTerms[1].Phrase {
		t.Fatalf("unexpected excluded terms: %+v", parsed.excludedTerms)
	}
	if !slices.Equal(parsed.includeTypes, []string{"pdf"}) || !slices.Equal(parsed.excludeTypes, []string{"archive"}) {
		t.Fatalf("unexpected type filters: +%v -%v", parsed.includeTypes, parsed.excludeTypes)
	}
	if !slices.Equal(parsed.includeExts, []string{"txt"}) || !slices.Equal(parsed.excludeExts, []string{"log"}) {
		t.Fatalf("unexpected ext filters: +%v -%v", parsed.includeExts, parsed.excludeExts)
	}
	if !slices.Equal(parsed.includeFolders, []string{"Files/Q1 Reports"}) || !slices.Equal(parsed.excludeFolders, []string{"Archive"}) {
		t.Fatalf("unexpected folder filters: +%v -%v", parsed.includeFolders, parsed.excludeFolders)
	}
	if !parsed.inTrash || !parsed.includeHidden || !parsed.onlyStarred {
		t.Fatalf("unexpected flags: inTrash=%v includeHidden=%v onlyStarred=%v", parsed.inTrash, parsed.includeHidden, parsed.onlyStarred)
	}

	wsToken := fts.WorkspaceToken("wsp_01900000000070008000000000000001")
	if strings.ContainsAny(wsToken, "_-: \"*()") {
		t.Fatalf("workspace token must be a single indivisible alphanumeric token, got %q", wsToken)
	}

	// Adversarial FTS5 syntax must never escape the ws_token intersection or column filter.
	adversarial := []string{
		`ws_token:ws000000 OR *`,
		`name:secret NEAR(a b, 10) NOT "x"`,
		`""" ((( ))) ^foo*bar @#$%`,
		`AND OR NOT`,
		`---`,
		`item_id:itm_123`,
	}
	for _, raw := range adversarial {
		q, err := parseSearchQuery(SearchOptions{Query: raw})
		if err != nil {
			t.Fatalf("parseSearchQuery(%q): %v", raw, err)
		}
		match := buildDriveFTSMatch(wsToken, q)
		if !strings.Contains(match, "ws_token : "+wsToken) {
			t.Fatalf("query %q produced MATCH without ws_token guard: %q", raw, match)
		}
		// User tokens must never directly prefix a column selector with ws_token.
		withoutPrefix := strings.Replace(match, "ws_token : "+wsToken, "", 1)
		if strings.Contains(withoutPrefix, "ws_token :") || strings.Contains(withoutPrefix, "ws_token:") {
			t.Fatalf("query %q allowed user text to target ws_token: %q", raw, match)
		}
	}
}

func TestParseSearchQueryTagsShorthandAndFreeText(t *testing.T) {
	t.Parallel()

	// Combined (pillA OR pillB) AND #urgent -#archive with tag: alias and free text.
	parsed, err := parseSearchQuery(SearchOptions{
		Tags:  []string{"#PillB", "pillA", "pilla"},
		Query: `#Urgent tag:Work/Q2 -#Archive -tag:Old budget report`,
	})
	if err != nil {
		t.Fatalf("parseSearchQuery combined: %v", err)
	}
	if !slices.Equal(parsed.anyTags, []string{"pilla", "pillb"}) {
		t.Fatalf("anyTags = %v, want [pilla pillb]", parsed.anyTags)
	}
	if !slices.Equal(parsed.includeTags, []string{"urgent", "work/q2"}) {
		t.Fatalf("includeTags = %v, want [urgent work/q2]", parsed.includeTags)
	}
	if !slices.Equal(parsed.excludeTags, []string{"archive", "old"}) {
		t.Fatalf("excludeTags = %v, want [archive old]", parsed.excludeTags)
	}
	if got := embeddings.ExtractPositiveFreeText(`#Urgent tag:Work/Q2 -#Archive -tag:Old budget report`); got != "budget report" {
		t.Fatalf("ExtractPositiveFreeText() = %q, want %q", got, "budget report")
	}
	if got := embeddings.ExtractPositiveFreeText(`from:alice tag:foo! #urgent annual money outlook`); got != "annual money outlook" {
		t.Fatalf("ExtractPositiveFreeText(operators + tag) = %q, want %q", got, "annual money outlook")
	}
	if !parsed.hasUserFilter {
		t.Fatal("expected hasUserFilter=true")
	}

	// Pure tag query yields empty freeText so semantic embedding calls are skipped.
	pureTag, err := parseSearchQuery(SearchOptions{
		Tags:  []string{"pillA", "pillB"},
		Query: `#urgent -#archived tag:finance`,
	})
	if err != nil {
		t.Fatalf("parseSearchQuery pureTag: %v", err)
	}
	if len(pureTag.positiveTerms) != 0 || embeddings.ExtractPositiveFreeText(`#urgent -#archived tag:finance`) != "" {
		t.Fatalf("pure tag query leaked free text: terms=%+v", pureTag.positiveTerms)
	}
	if !pureTag.hasUserFilter {
		t.Fatal("expected hasUserFilter=true for pure tag query")
	}

	// #foo!, #828, "#tag", ##heading, and --#urgent stay plain text without error.
	for _, tc := range []struct {
		name         string
		query        string
		wantPositive [][]string
		wantExcluded [][]string
		wantFreeText string
	}{
		{
			name:         "invalid_punct_tag",
			query:        `#foo!`,
			wantPositive: [][]string{{"foo"}},
			wantFreeText: "#foo!",
		},
		{
			name:         "numeric_tag",
			query:        `#828`,
			wantPositive: [][]string{{"828"}},
			wantFreeText: "#828",
		},
		{
			name:         "quoted_hash_tag",
			query:        `"#tag"`,
			wantPositive: [][]string{{"tag"}},
			wantFreeText: "#tag",
		},
		{
			name:         "double_hash_heading",
			query:        `##heading`,
			wantPositive: [][]string{{"heading"}},
			wantFreeText: "##heading",
		},
		{
			name:         "double_minus_hash",
			query:        `--#urgent`,
			wantExcluded: [][]string{{"urgent"}},
			wantFreeText: "",
		},
		{
			name:         "negated_numeric",
			query:        `-#828`,
			wantExcluded: [][]string{{"828"}},
			wantFreeText: "",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q, err := parseSearchQuery(SearchOptions{Query: tc.query})
			if err != nil {
				t.Fatalf("parseSearchQuery(%q) returned unexpected error: %v", tc.query, err)
			}
			if len(q.includeTags) != 0 || len(q.excludeTags) != 0 {
				t.Fatalf("parseSearchQuery(%q) parsed tags +%v -%v, want none", tc.query, q.includeTags, q.excludeTags)
			}
			if len(q.positiveTerms) != len(tc.wantPositive) {
				t.Fatalf("parseSearchQuery(%q) positiveTerms = %+v, want %v", tc.query, q.positiveTerms, tc.wantPositive)
			}
			for i, want := range tc.wantPositive {
				if !slices.Equal(q.positiveTerms[i].Tokens, want) {
					t.Fatalf("positiveTerms[%d] = %v, want %v", i, q.positiveTerms[i].Tokens, want)
				}
			}
			if len(q.excludedTerms) != len(tc.wantExcluded) {
				t.Fatalf("parseSearchQuery(%q) excludedTerms = %+v, want %v", tc.query, q.excludedTerms, tc.wantExcluded)
			}
			for i, want := range tc.wantExcluded {
				if !slices.Equal(q.excludedTerms[i].Tokens, want) {
					t.Fatalf("excludedTerms[%d] = %v, want %v", i, q.excludedTerms[i].Tokens, want)
				}
			}
			if got := embeddings.ExtractPositiveFreeText(tc.query); got != tc.wantFreeText {
				t.Fatalf("ExtractPositiveFreeText(%q) = %q, want %q", tc.query, got, tc.wantFreeText)
			}
		})
	}

	// Repeatable tag query parameters reject invalid tags and >20 tags.
	if _, err := parseSearchQuery(SearchOptions{Tags: []string{"#828"}}); err == nil {
		t.Fatal("expected error for invalid numeric repeatable tag param")
	}
	if _, err := parseSearchQuery(SearchOptions{Tags: []string{"#foo!"}}); err == nil {
		t.Fatal("expected error for invalid punct repeatable tag param")
	}
	tooMany := make([]string, maxDriveSearchTagFilters+1)
	for i := range tooMany {
		tooMany[i] = "tag-" + string(rune('a'+i))
	}
	if _, err := parseSearchQuery(SearchOptions{Tags: tooMany}); err == nil {
		t.Fatal("expected error for >20 repeatable tag params")
	}
}

func TestExtractHighlightsUnicodeAndSafety(t *testing.T) {
	t.Parallel()

	// Accented + emoji + HTML characters use Unicode code point offsets and remain plain text.
	canonical := "📁 Café <img src=x>.pdf"
	marked := "📁 " + fts.HighlightStart + "Café" + fts.HighlightEnd + " <" + fts.HighlightStart + "img" + fts.HighlightEnd + " src=x>.pdf"
	hl := fts.Highlights(marked, canonical)
	if hl.Text != canonical {
		t.Fatalf("hl.Text = %q, want %q", hl.Text, canonical)
	}
	want := []HighlightSpan{{Start: 2, End: 6}, {Start: 8, End: 11}}
	if !slices.Equal(hl.Spans, want) {
		t.Fatalf("hl.Spans = %+v, want %+v", hl.Spans, want)
	}
	runes := []rune(hl.Text)
	if string(runes[hl.Spans[0].Start:hl.Spans[0].End]) != "Café" || string(runes[hl.Spans[1].Start:hl.Spans[1].End]) != "img" {
		t.Fatalf("spans sliced wrong text: %q, %q", string(runes[hl.Spans[0].Start:hl.Spans[0].End]), string(runes[hl.Spans[1].Start:hl.Spans[1].End]))
	}

	// Malformed/unterminated sentinel falls back cleanly to canonical plain text with no spans.
	broken := fts.Highlights("foo"+fts.HighlightStart+"bar", "foobar")
	if broken.Text != "foobar" || len(broken.Spans) != 0 {
		t.Fatalf("broken fallback = %+v", broken)
	}
}
