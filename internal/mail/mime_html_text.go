package mail

import (
	"regexp"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

const (
	// maxSearchTextBodyBytes caps HTML-extracted plain text at the same 256 KiB
	// limit enforced by mail_fts (substr(text_body, 1, 262144)) and Mail
	// embeddings (maxMailEmbeddingBodyBytes).
	maxSearchTextBodyBytes = 256 << 10
)

var (
	// htmlHorizontalSpaceRunRe collapses runs of spaces, tabs, form-feeds,
	// vertical tabs, and non-breaking spaces inside one line.
	htmlHorizontalSpaceRunRe = regexp.MustCompile("[ \t\f\v\u00a0]+")
)

// htmlTextBlockElements are block-level HTML elements common in HTML emails
// (table rows and HTML5 semantic containers) that act as paragraph boundaries
// when converting HTML to plain text, beyond the composer allowlist in
// composeElements.
var htmlTextBlockElements = map[atom.Atom]bool{
	atom.Address:    true,
	atom.Article:    true,
	atom.Aside:      true,
	atom.Caption:    true,
	atom.Center:     true,
	atom.Dd:         true,
	atom.Details:    true,
	atom.Dl:         true,
	atom.Dt:         true,
	atom.Figcaption: true,
	atom.Figure:     true,
	atom.Footer:     true,
	atom.Header:     true,
	atom.Main:       true,
	atom.Nav:        true,
	atom.Section:    true,
	atom.Summary:    true,
	atom.Tr:         true,
}

// extractHTMLTextBody converts an HTML document or fragment into normalized,
// paragraph-aware plain text using the shared composeText formatter, collapsing
// whitespace runs and capping output at maxSearchTextBodyBytes (256 KiB).
func extractHTMLTextBody(rawHTML string) string {
	if strings.TrimSpace(rawHTML) == "" {
		return ""
	}
	doc, err := html.Parse(strings.NewReader(rawHTML))
	if err != nil {
		return ""
	}
	root := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	copyHTMLTextNode(doc, root, 0)
	return normalizeExtractedHTMLText(composeText(root))
}

// copyHTMLTextNode copies readable text and block structure from src into dst
// for composeText. It mirrors copyComposeNode's dropped elements and depth
// bound while preserving table row/cell and HTML5 semantic block boundaries so
// newsletters and receipts do not glue adjacent cells or sections together.
func copyHTMLTextNode(src, dst *html.Node, depth int) {
	switch src.Type {
	case html.DocumentNode:
		for c := src.FirstChild; c != nil; c = c.NextSibling {
			copyHTMLTextNode(c, dst, depth)
		}
		return
	case html.TextNode:
		dst.AppendChild(&html.Node{Type: html.TextNode, Data: src.Data})
		return
	case html.ElementNode:
	default:
		return // comments, doctypes
	}
	if depth >= composeMaxDepth || src.Namespace != "" {
		return
	}
	if composeDropped[src.DataAtom] {
		return
	}
	if src.DataAtom == atom.Td || src.DataAtom == atom.Th {
		if dst.LastChild != nil {
			dst.AppendChild(&html.Node{Type: html.TextNode, Data: " "})
		}
		for c := src.FirstChild; c != nil; c = c.NextSibling {
			copyHTMLTextNode(c, dst, depth+1)
		}
		return
	}
	target, kept := composeElements[src.DataAtom]
	if !kept && htmlTextBlockElements[src.DataAtom] {
		target, kept = atom.P, true
	}
	var href string
	if kept && target == atom.A {
		href = strings.TrimSpace(htmlAttr(src, "href"))
		if !composeLinkPattern.MatchString(href) || strings.ContainsAny(href, "\x00\r\n") {
			kept = false
		}
	}
	if !kept {
		for c := src.FirstChild; c != nil; c = c.NextSibling {
			copyHTMLTextNode(c, dst, depth+1)
		}
		return
	}
	el := &html.Node{Type: html.ElementNode, Data: target.String(), DataAtom: target}
	if href != "" {
		el.Attr = append(el.Attr, html.Attribute{Key: "href", Val: href})
	}
	dst.AppendChild(el)
	for c := src.FirstChild; c != nil; c = c.NextSibling {
		copyHTMLTextNode(c, el, depth+1)
	}
}

// normalizeExtractedHTMLText sanitizes invalid UTF-8, normalizes line endings,
// collapses horizontal whitespace runs and repeated blank lines (keeping
// single line breaks and double-newline paragraph breaks), and enforces
// maxSearchTextBodyBytes on a valid UTF-8 boundary.
func normalizeExtractedHTMLText(s string) string {
	if s == "" {
		return ""
	}
	s = strings.ToValidUTF8(s, "")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")

	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	prevBlank := false
	for _, line := range lines {
		cleaned := strings.TrimSpace(htmlHorizontalSpaceRunRe.ReplaceAllString(line, " "))
		if cleaned == "" {
			if len(out) == 0 || prevBlank {
				continue
			}
			prevBlank = true
			out = append(out, "")
			continue
		}
		prevBlank = false
		out = append(out, cleaned)
	}
	for len(out) > 0 && out[len(out)-1] == "" {
		out = out[:len(out)-1]
	}
	res := strings.Join(out, "\n")
	if len(res) > maxSearchTextBodyBytes {
		res = strings.TrimSpace(truncateUTF8Bytes(res, maxSearchTextBodyBytes))
	}
	return res
}
