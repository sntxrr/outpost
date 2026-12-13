package embeddings

import (
	"strings"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

// MinSemanticQueryRunes is the minimum number of positive non-whitespace
// free-text characters required before a search query triggers query embedding.
const MinSemanticQueryRunes = 3

// QueryEmbedding holds a pre-embedded query vector bound to the exact active
// index generation (ID, model, dimensions) that produced it.
type QueryEmbedding struct {
	IndexID    int64
	Model      string
	Dimensions int
	Vector     []float32
}

// ExtractPositiveFreeText strips standalone Note property equality filters
// (such as `status = done`), negated terms (`-exclude`), valid unquoted bare
// `#tag` shorthand tokens (while keeping numeric `#828`, invalid `#foo!`, and
// quoted `"#tag"` intact), and known Notes, Drive, and Mail filter operators
// (`tag:`, `folder:`, `is:`, `from:`, `to:`, `with:`, `has:`, `account:`,
// `in:`, `before:`, `after:`, `type:`, `ext:`, `include:`), returning the
// remaining positive free-text terms joined by a single space.
func ExtractPositiveFreeText(raw string) string {
	trimmed := strings.TrimSpace(SanitizeUTF8(raw))
	if trimmed == "" {
		return ""
	}

	// Standalone Note property equality (`key = value`, matching drive.parseNoteSearch)
	// is purely relational and never triggers semantic query embedding.
	if name, value, ok := strings.Cut(trimmed, " = "); ok {
		name, value = strings.TrimSpace(name), strings.TrimSpace(value)
		if name != "" && value != "" && !strings.ContainsRune(name, '"') {
			return ""
		}
	}

	var parts []string
	for _, lex := range fts.Lex(trimmed) {
		if lex.Negated {
			continue
		}
		if !lex.Quoted {
			if _, shorthandNeg, ok := notemeta.ParseSearchTagShorthand(lex.Text, false); ok && !shorthandNeg {
				continue
			}
			if key, _, _, ok := fts.SplitOperator(lex.Text); ok && isSearchFilterOperator(key) {
				continue
			}
		}
		text := strings.TrimSpace(lex.Text)
		if text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, " ")
}

// HasMinSemanticQueryChars reports whether freeText contains at least
// MinSemanticQueryRunes (3) non-whitespace Unicode characters.
func HasMinSemanticQueryChars(freeText string) bool {
	count := 0
	for _, r := range freeText {
		if !unicode.IsSpace(r) {
			count++
			if count >= MinSemanticQueryRunes {
				return true
			}
		}
	}
	return false
}

func isSearchFilterOperator(key string) bool {
	switch key {
	case "type", "ext", "folder", "tag", "in", "is", "include",
		"from", "to", "with", "has", "account", "before", "after":
		return true
	default:
		return false
	}
}
