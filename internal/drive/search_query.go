package drive

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

const (
	driveFTSUserColumns       = "{name rel_path extension media_category body_text tags}"
	driveFTSUserColumnsLegacy = "{name rel_path extension media_category body_text}"
	maxDriveSearchTagFilters  = 20
)

type parsedSearchQuery struct {
	positiveTerms       []fts.Term
	excludedTerms       []fts.Term
	anyTags             []string
	includeTags         []string
	excludeTags         []string
	includeTypes        []string
	excludeTypes        []string
	includeExts         []string
	excludeExts         []string
	includeExactFolders []string
	includeFolders      []string
	excludeFolders      []string
	inTrash             bool
	includeHidden       bool
	onlyHidden          bool
	onlyStarred         bool
	hasUserFilter       bool
}

// extractDrivePositiveFreeText extracts positive free-text terms for Drive
// semantic query embedding by stripping valid unquoted #tag shorthand first
// and then delegating operator, negation, and property-equality stripping to
// embeddings.ExtractPositiveFreeText (until Unified Search migrates the shared
// helper).
func extractDrivePositiveFreeText(raw string) string {
	trimmed := strings.TrimSpace(embeddings.SanitizeUTF8(raw))
	if trimmed == "" {
		return ""
	}
	kept := make([]string, 0, 8)
	for _, lex := range fts.Lex(trimmed) {
		if lex.Negated {
			continue
		}
		if !lex.Quoted {
			if _, shorthandNeg, ok := notemeta.ParseSearchTagShorthand(lex.Text, false); ok && !shorthandNeg {
				continue
			}
			kept = append(kept, lex.Text)
			continue
		}
		kept = append(kept, `"`+lex.Text+`"`)
	}
	return embeddings.ExtractPositiveFreeText(strings.Join(kept, " "))
}

func parseDriveSearchTagFilters(values []string) ([]string, error) {
	if len(values) == 0 {
		return nil, nil
	}
	if len(values) > maxDriveSearchTagFilters {
		return nil, ErrInvalidSearch
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, raw := range values {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		tag := notemeta.NormalizeTag(raw)
		if tag == "" {
			return nil, fmt.Errorf("%w: invalid tag %q", ErrInvalidTag, raw)
		}
		if _, dup := seen[tag]; dup {
			continue
		}
		seen[tag] = struct{}{}
		out = append(out, tag)
	}
	slices.Sort(out)
	return out, nil
}

func parseSearchQuery(opts SearchOptions) (parsedSearchQuery, error) {
	var parsed parsedSearchQuery

	anyTags, err := parseDriveSearchTagFilters(opts.Tags)
	if err != nil {
		return parsed, err
	}
	if len(anyTags) > 0 {
		parsed.anyTags = anyTags
		parsed.hasUserFilter = true
	}

	if opts.InTrash {
		parsed.inTrash = true
		parsed.hasUserFilter = true
	}
	if opts.IncludeHidden {
		parsed.includeHidden = true
		parsed.hasUserFilter = true
	}
	if opts.Type != "" {
		for part := range strings.SplitSeq(opts.Type, ",") {
			if norm := normalizeTypeFilter(part); norm != "" {
				parsed.includeTypes = appendUnique(parsed.includeTypes, norm)
				parsed.hasUserFilter = true
			}
		}
	}
	if opts.Ext != "" {
		for part := range strings.SplitSeq(opts.Ext, ",") {
			if norm := normalizeExtFilter(part); norm != "" {
				parsed.includeExts = appendUnique(parsed.includeExts, norm)
				parsed.hasUserFilter = true
			}
		}
	}
	if folder := normalizeFolderFilter(opts.Folder); folder != "" {
		parsed.includeFolders = appendUnique(parsed.includeFolders, folder)
		parsed.hasUserFilter = true
	}
	if opts.FolderID != "" {
		parsed.hasUserFilter = true
	}

	for _, lex := range fts.Lex(opts.Query) {
		if lex.Quoted {
			addSearchTextTerm(&parsed, lex.Text, true, lex.Negated)
			continue
		}
		if tag, shorthandNeg, ok := notemeta.ParseSearchTagShorthand(lex.Text, false); ok && !(lex.Negated && shorthandNeg) {
			addDriveTagFilter(&parsed, tag, lex.Negated || shorthandNeg)
			continue
		}
		if key, val, ok := splitFilterOperator(lex.Text); ok {
			if applyFilterOperator(&parsed, key, val, lex.Negated) {
				continue
			}
		}
		addSearchTextTerm(&parsed, lex.Text, false, lex.Negated)
	}

	return parsed, nil
}

func addDriveTagFilter(parsed *parsedSearchQuery, tag string, negated bool) {
	if negated {
		parsed.excludeTags = appendUnique(parsed.excludeTags, tag)
	} else {
		parsed.includeTags = appendUnique(parsed.includeTags, tag)
	}
	parsed.hasUserFilter = true
}

func splitFilterOperator(token string) (key, val string, ok bool) {
	colon := strings.IndexByte(token, ':')
	if colon <= 0 {
		return "", "", false
	}
	key = strings.ToLower(token[:colon])
	val = token[colon+1:]
	if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
		val = val[1 : len(val)-1]
	} else {
		val = strings.TrimPrefix(val, "\"")
		val = strings.TrimSuffix(val, "\"")
	}
	switch key {
	case "type", "ext", "folder", "tag", "in", "is", "include":
		if strings.TrimSpace(val) == "" {
			return "", "", false
		}
		return key, val, true
	default:
		return "", "", false
	}
}

func applyFilterOperator(parsed *parsedSearchQuery, key, val string, negated bool) bool {
	switch key {
	case "type":
		norm := normalizeTypeFilter(val)
		if norm == "" {
			return false
		}
		if negated {
			parsed.excludeTypes = appendUnique(parsed.excludeTypes, norm)
		} else {
			parsed.includeTypes = appendUnique(parsed.includeTypes, norm)
		}
		parsed.hasUserFilter = true
		return true
	case "ext":
		norm := normalizeExtFilter(val)
		if norm == "" {
			return false
		}
		if negated {
			parsed.excludeExts = appendUnique(parsed.excludeExts, norm)
		} else {
			parsed.includeExts = appendUnique(parsed.includeExts, norm)
		}
		parsed.hasUserFilter = true
		return true
	case "folder":
		norm := normalizeFolderFilter(val)
		if norm == "" {
			return false
		}
		if negated {
			parsed.excludeFolders = appendUnique(parsed.excludeFolders, norm)
		} else {
			parsed.includeFolders = appendUnique(parsed.includeFolders, norm)
		}
		parsed.hasUserFilter = true
		return true
	case "tag":
		norm := notemeta.NormalizeTag(val)
		if norm == "" {
			return false
		}
		addDriveTagFilter(parsed, norm, negated)
		return true
	case "in":
		switch strings.ToLower(strings.TrimSpace(val)) {
		case "trash":
			if !negated {
				parsed.inTrash = true
				parsed.hasUserFilter = true
			}
			return true
		case "hidden":
			if !negated {
				parsed.includeHidden = true
				parsed.hasUserFilter = true
			}
			return true
		}
		return false
	case "is":
		switch strings.ToLower(strings.TrimSpace(val)) {
		case "hidden":
			if !negated {
				parsed.includeHidden = true
				parsed.onlyHidden = true
				parsed.hasUserFilter = true
			}
			return true
		case "starred":
			if !negated {
				parsed.onlyStarred = true
				parsed.hasUserFilter = true
			}
			return true
		case "trash":
			if !negated {
				parsed.inTrash = true
				parsed.hasUserFilter = true
			}
			return true
		}
		return false
	case "include":
		switch strings.ToLower(strings.TrimSpace(val)) {
		case "hidden":
			if !negated {
				parsed.includeHidden = true
				parsed.hasUserFilter = true
			}
			return true
		case "trash":
			if !negated {
				parsed.inTrash = true
				parsed.hasUserFilter = true
			}
			return true
		}
		return false
	default:
		return false
	}
}

func addSearchTextTerm(parsed *parsedSearchQuery, raw string, phrase, negated bool) {
	tokens := fts.Tokenize(raw)
	if len(tokens) == 0 {
		return
	}
	term := fts.Term{Tokens: tokens, Phrase: phrase}
	if negated {
		parsed.excludedTerms = append(parsed.excludedTerms, term)
	} else {
		parsed.positiveTerms = append(parsed.positiveTerms, term)
	}
	parsed.hasUserFilter = true
}

func normalizeFolderFilter(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.ReplaceAll(trimmed, "\\", "/")
	trimmed = strings.Trim(trimmed, "/")
	if trimmed == "" || trimmed == "." {
		return ""
	}
	parts := strings.Split(trimmed, "/")
	clean := make([]string, 0, len(parts))
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			continue
		}
		clean = append(clean, p)
	}
	return strings.Join(clean, "/")
}

func appendUnique(items []string, value string) []string {
	if slices.Contains(items, value) {
		return items
	}
	return append(items, value)
}

// buildDriveFTSMatch builds a sanitized SQLite FTS5 MATCH expression that
// unconditionally intersects with the auth-derived ws_token and scopes all user
// terms strictly to metadata/content/tag columns (never ws_token).
func buildDriveFTSMatch(wsToken string, parsed parsedSearchQuery) string {
	return buildDriveFTSMatchForSchema(wsToken, parsed, true)
}

func driveFTSColumns(ftsTagsEnabled bool) string {
	if ftsTagsEnabled {
		return driveFTSUserColumns
	}
	return driveFTSUserColumnsLegacy
}

func buildDriveFTSMatchForSchema(wsToken string, parsed parsedSearchQuery, ftsTagsEnabled bool) string {
	return fts.Match(wsToken, driveFTSColumns(ftsTagsEnabled), parsed.positiveTerms, parsed.excludedTerms)
}

func searchCursorFingerprint(workspaceID string, opts SearchOptions, anyTags []string, sort string) string {
	parts := make([]string, 0, 10+len(anyTags))
	parts = append(parts,
		workspaceID,
		opts.Query,
		opts.Type,
		opts.Ext,
		opts.Folder,
		opts.FolderID,
		boolString(opts.InTrash),
		boolString(opts.IncludeHidden),
		sort,
		strconv.Itoa(len(anyTags)),
	)
	parts = append(parts, anyTags...)
	return searchFingerprint(parts...)
}

func searchFingerprint(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)[:12])
}

func boolString(v bool) string {
	if v {
		return "1"
	}
	return "0"
}
