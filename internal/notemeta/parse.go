// Package notemeta parses reusable Obsidian Markdown metadata without rewriting source.
package notemeta

import (
	"bytes"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
	"go.yaml.in/yaml/v3"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

// Heading identifies a heading by its one-based source line, including frontmatter.
type Heading struct {
	Text  string `json:"text"`
	Level int    `json:"level"`
	Line  int    `json:"line"`
}

type Metadata struct {
	Title    string    `json:"title" doc:"YAML title when provided, otherwise the current filename without its extension."`
	Headings []Heading `json:"headings"`
	Tags     []string  `json:"tags" doc:"Normalized explicit tags without a leading hash. Parent paths are derived separately."`
	Aliases  []string  `json:"aliases"`
}

// Property is a top-level string key and its directly searchable scalar values.
type Property struct {
	Name   string
	Values []string
}

// Document retains the Markdown tree and its byte offset in the original file.
// The tree's segments are relative to Body, which aliases the input.
type Document struct {
	Metadata
	Properties  []Property
	Body        []byte
	BodyOffset  int
	Markdown    ast.Node
	initialLine int
}

const maxTagBytes = 256

var markdown = goldmark.New(
	goldmark.WithExtensions(extension.GFM),
	goldmark.WithParserOptions(parser.WithInlineParsers(util.Prioritized(obsidianInline{}, 150))),
)

// NormalizeTag returns an Obsidian tag's canonical spelling, or "" for an invalid tag.
func NormalizeTag(value string) string {
	value = strings.TrimPrefix(strings.TrimSpace(value), "#")
	if len(value) > maxTagBytes {
		return ""
	}
	for segment := range strings.SplitSeq(value, "/") {
		if segment == "" || strings.IndexFunc(segment, func(r rune) bool { return !tagRune(r) }) >= 0 {
			return ""
		}
	}
	if strings.IndexFunc(value, func(r rune) bool { return r != '/' && !unicode.IsNumber(r) }) < 0 {
		return ""
	}
	return norm.NFC.String(cases.Fold().String(value))
}

// ParseSearchTagShorthand parses an unquoted #<token> or -#<token> search
// shorthand into its canonical normalized tag name and whether the token itself
// carried a leading '-' negation prefix. Quoted tokens (such as "#tag"),
// double-hash tokens ("##heading"), numeric tokens ("#828"), and invalid tag
// tokens ("#foo!") return ("", false, false) so search parsers fall back to
// plain text instead of rejecting the query.
func ParseSearchTagShorthand(token string, quoted bool) (tag string, negated bool, ok bool) {
	if quoted {
		return "", false, false
	}
	if rest, hasNeg := strings.CutPrefix(token, "-"); hasNeg {
		negated = true
		token = rest
	}
	body, hasHash := strings.CutPrefix(token, "#")
	if !hasHash || body == "" || strings.HasPrefix(body, "#") || strings.TrimSpace(body) != body {
		return "", false, false
	}
	normalized := NormalizeTag(body)
	if normalized == "" {
		return "", false, false
	}
	return normalized, negated, true
}

func tagRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsMark(r) || unicode.IsNumber(r) || r == '-' || r == '_'
}

// Parse extracts metadata and source positions from the same frontmatter and Markdown parse.
func Parse(source []byte) Document {
	yamlSource, bodyOffset := splitFrontmatter(source)
	doc := Document{
		Metadata: Metadata{Headings: []Heading{}, Tags: []string{}, Aliases: []string{}},
		Body:     source[bodyOffset:], BodyOffset: bodyOffset,
		initialLine: 1 + bytes.Count(source[:bodyOffset], []byte{'\n'}),
	}
	tags := make(map[string]struct{})
	addTag := func(raw string) {
		if tag := NormalizeTag(raw); tag != "" {
			tags[tag] = struct{}{}
		}
	}
	readFrontmatter(&doc, yamlSource, addTag)
	doc.Markdown = markdown.Parser().Parse(text.NewReader(doc.Body))

	line := doc.initialLine
	lineOffset := 0
	_ = ast.Walk(doc.Markdown, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch n := node.(type) {
		case *ast.Heading:
			if n.Lines().Len() == 0 {
				break
			}
			start := n.Lines().At(0).Start
			line += bytes.Count(doc.Body[lineOffset:start], []byte{'\n'})
			lineOffset = start
			var title strings.Builder
			_ = ast.Walk(n, func(child ast.Node, entering bool) (ast.WalkStatus, error) {
				if entering {
					switch value := child.(type) {
					case *ast.Text:
						title.Write(util.UnescapePunctuations(value.Value(doc.Body)))
						if value.SoftLineBreak() || value.HardLineBreak() {
							title.WriteByte(' ')
						}
					case *ast.String:
						title.Write(value.Value)
					case *tagNode:
						title.WriteByte('#')
						title.WriteString(value.value)
					}
				}
				return ast.WalkContinue, nil
			})
			doc.Headings = append(doc.Headings, Heading{Text: strings.TrimSpace(title.String()), Line: line, Level: n.Level})
		case *tagNode:
			addTag(n.value)
		}
		return ast.WalkContinue, nil
	})
	for tag := range tags {
		doc.Tags = append(doc.Tags, tag)
	}
	slices.Sort(doc.Tags)
	return doc
}

func splitFrontmatter(source []byte) ([]byte, int) {
	bom := len(source) - len(bytes.TrimPrefix(source, []byte{0xef, 0xbb, 0xbf}))
	first, _, _ := bytes.Cut(source[bom:], []byte{'\n'})
	if !bytes.Equal(bytes.TrimSuffix(first, []byte{'\r'}), []byte("---")) {
		return nil, bom
	}
	start := bom + len(first) + 1
	for offset := start; offset < len(source); {
		line, _, terminated := bytes.Cut(source[offset:], []byte{'\n'})
		end := offset + len(line)
		if terminated {
			end++
		}
		switch string(bytes.TrimSuffix(line, []byte{'\r'})) {
		case "---", "...":
			return source[start:offset], end
		}
		offset = end
	}
	return nil, bom
}

func readFrontmatter(out *Document, source []byte, addTag func(string)) {
	if len(source) == 0 {
		return
	}
	var root yaml.Node
	if yaml.Unmarshal(source, &root) != nil || len(root.Content) != 1 || root.Content[0].Kind != yaml.MappingNode {
		return
	}
	fields := root.Content[0].Content
	seen := make(map[string]bool, len(fields)/2)
	for i := 0; i < len(fields); i += 2 {
		key := fields[i].Value
		if seen[key] {
			return // Ambiguous YAML is left for raw editing.
		}
		seen[key] = true
	}
	for i := 0; i < len(fields); i += 2 {
		key, value := fields[i].Value, fields[i+1]
		if fields[i].Kind == yaml.ScalarNode && fields[i].Tag == "!!str" && strings.TrimSpace(key) != "" {
			property := Property{Name: key, Values: []string{}}
			nodes := []*yaml.Node{value}
			if value.Kind == yaml.SequenceNode {
				nodes = value.Content
			}
			for _, node := range nodes {
				if node.Kind == yaml.ScalarNode {
					property.Values = append(property.Values, node.Value)
				}
			}
			out.Properties = append(out.Properties, property)
		}
		switch key {
		case "title":
			if value.Kind == yaml.ScalarNode && value.Tag == "!!str" {
				out.Title = strings.TrimSpace(value.Value)
			}
		case "tags":
			for _, entry := range yamlStrings(value) {
				addTag(entry)
			}
		case "aliases":
			out.Aliases = append(out.Aliases, yamlStrings(value)...)
		}
	}
}

func yamlStrings(node *yaml.Node) []string {
	nodes := []*yaml.Node{node}
	if node.Kind == yaml.SequenceNode {
		nodes = node.Content
	}
	var values []string
	seen := make(map[string]bool)
	for _, entry := range nodes {
		if entry.Kind == yaml.ScalarNode && entry.Tag == "!!str" {
			if value := strings.TrimSpace(entry.Value); value != "" && !seen[value] {
				values = append(values, value)
				seen[value] = true
			}
		}
	}
	return values
}

var kindTag = ast.NewNodeKind("ObsidianTag")

type tagNode struct {
	ast.BaseInline
	value string
}

func (*tagNode) Kind() ast.NodeKind { return kindTag }
func (n *tagNode) Dump(source []byte, level int) {
	ast.DumpHelper(n, source, level, map[string]string{"Value": n.value}, nil)
}

type obsidianInline struct{}

func (obsidianInline) Trigger() []byte { return []byte{'#', '[', '!', '%'} }

func (obsidianInline) Parse(_ ast.Node, reader text.Reader, _ parser.Context) ast.Node {
	line, segment := reader.PeekLine()
	switch line[0] {
	case '#':
		if previous := reader.PrecendingCharacter(); tagRune(previous) || strings.ContainsRune("#/\\", previous) {
			return nil
		}
		end := 1
		for end < len(line) && end <= maxTagBytes+1 {
			r, size := utf8.DecodeRune(line[end:])
			if r != '/' && !tagRune(r) {
				break
			}
			end += size
		}
		value := string(line[1:end])
		if NormalizeTag(value) != "" {
			reader.Advance(end)
			return &tagNode{value: value}
		}
	case '[', '!':
		opener := 2
		if line[0] == '!' {
			opener = 3
		}
		if len(line) < opener || !bytes.HasPrefix(line[opener-2:], []byte("[[")) {
			break
		}
		if end := bytes.Index(line[opener:], []byte("]]")); end > 0 {
			stop := opener + end
			if !bytes.ContainsAny(line[opener:stop], "[]\r\n") {
				reader.Advance(stop + 2)
				node := ast.NewRawTextSegment(segment.WithStop(segment.Start + stop + 2))
				node.SetAttributeString(wikiReferenceAttribute, opener)
				return node
			}
		}
	case '%':
		if bytes.HasPrefix(line, []byte("%%")) {
			lineNumber, position := reader.Position()
			reader.Advance(2)
			for next, _ := reader.PeekLine(); next != nil; next, _ = reader.PeekLine() {
				if end := bytes.Index(next, []byte("%%")); end >= 0 {
					reader.Advance(end + 2)
					return ast.NewString(nil)
				}
				reader.AdvanceLine()
			}
			reader.SetPosition(lineNumber, position)
		}
	}
	return nil
}
