package mail

import (
	"bytes"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// The composer's HTML is cleaned against its own small allowlist before it is
// sent: only the elements the editor makes, only http(s) and mailto links, and
// no attributes except a link's href. Everything else is unwrapped (its text
// kept) or, for scripts, styles, embeds and forms, dropped with its content.
// Mail clients ignore <style>, so the look of each element is written into a
// style attribute instead.

const composeMaxDepth = 128

var composeLinkPattern = regexp.MustCompile(`(?i)^(https?://|mailto:)`)

// composeElements maps each kept element to the one we emit (b becomes
// strong, h4 becomes h3, and so on).
var composeElements = map[atom.Atom]atom.Atom{
	atom.P: atom.P, atom.Div: atom.P,
	atom.Br: atom.Br, atom.Hr: atom.Hr,
	atom.H1: atom.H1, atom.H2: atom.H2, atom.H3: atom.H3, atom.H4: atom.H3, atom.H5: atom.H3, atom.H6: atom.H3,
	atom.Strong: atom.Strong, atom.B: atom.Strong,
	atom.Em: atom.Em, atom.I: atom.Em,
	atom.U: atom.U,
	atom.S: atom.S, atom.Strike: atom.S, atom.Del: atom.S,
	atom.Code: atom.Code, atom.Pre: atom.Pre,
	atom.Blockquote: atom.Blockquote,
	atom.Ul:         atom.Ul, atom.Ol: atom.Ol, atom.Li: atom.Li,
	atom.A: atom.A,
}

// composeDropped elements are removed with everything inside them.
var composeDropped = map[atom.Atom]bool{
	atom.Script: true, atom.Style: true, atom.Head: true, atom.Title: true, atom.Template: true,
	atom.Iframe: true, atom.Frame: true, atom.Frameset: true, atom.Object: true, atom.Embed: true,
	atom.Applet: true, atom.Noscript: true, atom.Noembed: true, atom.Noframes: true,
	atom.Form: true, atom.Input: true, atom.Textarea: true, atom.Select: true, atom.Button: true,
	atom.Img: true, atom.Picture: true, atom.Video: true, atom.Audio: true, atom.Source: true,
	atom.Track: true, atom.Canvas: true, atom.Link: true, atom.Meta: true, atom.Base: true,
}

const composeMono = `ui-monospace,SFMono-Regular,Menlo,Consolas,monospace`

// composeStyles is the inlined stylesheet, one rule per element.
var composeStyles = map[atom.Atom]string{
	atom.P:          "margin:0 0 12px",
	atom.H1:         "margin:0 0 12px;font-size:1.6em;line-height:1.25",
	atom.H2:         "margin:0 0 12px;font-size:1.3em;line-height:1.3",
	atom.H3:         "margin:0 0 12px;font-size:1.1em;line-height:1.35",
	atom.Ul:         "margin:0 0 12px;padding-left:24px",
	atom.Ol:         "margin:0 0 12px;padding-left:24px",
	atom.Blockquote: "margin:0 0 12px;padding-left:12px;border-left:3px solid #c8c8c8;color:#555555",
	atom.Pre:        "margin:0 0 12px;padding:12px;background:#f4f4f4;border-radius:6px;white-space:pre-wrap;font-family:" + composeMono + ";font-size:0.9em",
	atom.Code:       "padding:0 3px;background:#f4f4f4;border-radius:3px;font-family:" + composeMono + ";font-size:0.9em",
	atom.Hr:         "border:0;border-top:1px solid #d0d0d0;margin:12px 0",
}

const composeBodyStyle = `font-family:system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1f1f1f`

// composeBody cleans the editor's HTML and returns the HTML part's document
// and the text/plain alternative derived from the same cleaned tree.
func composeBody(raw string) (htmlDoc, text string) {
	return composeBodyWithImages(raw, nil)
}

// composeImageStyle keeps an inline image inside the reader's window.
const composeImageStyle = "display:block;max-width:100%;height:auto;margin:0 0 12px"

// composeBodyWithImages is composeBody for a message that carries inline
// images. image maps an <img> src in the editor's HTML to the Content-ID of
// the part that holds it; an image it does not know is dropped, so a sent
// message never points at an outside address or at the draft's own URL.
func composeBodyWithImages(raw string, image func(src string) (cid string, ok bool)) (htmlDoc, text string) {
	root := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	context := &html.Node{Type: html.ElementNode, Data: "body", DataAtom: atom.Body}
	nodes, err := html.ParseFragment(strings.NewReader(raw), context)
	if err == nil {
		for _, n := range nodes {
			copyComposeNodeStyled(n, root, 0, true, image)
		}
	}
	text = strings.TrimSpace(composeText(root))

	var buf bytes.Buffer
	buf.WriteString(`<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>`)
	buf.WriteString(`<div style="` + composeBodyStyle + `">`)
	for c := root.FirstChild; c != nil; c = c.NextSibling {
		_ = html.Render(&buf, c)
	}
	buf.WriteString("</div></body></html>")
	return buf.String(), text
}

// composeDescriptionWithoutSignature cleans the composer's HTML with any
// Outpost signature block (<div data-signature>) removed and returns the
// derived plain text for a Calendar VEVENT DESCRIPTION.
func composeDescriptionWithoutSignature(raw string) string {
	root := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	context := &html.Node{Type: html.ElementNode, Data: "body", DataAtom: atom.Body}
	nodes, err := html.ParseFragment(strings.NewReader(raw), context)
	if err == nil {
		for _, n := range nodes {
			copyComposeNode(n, root, 0, false, nil, true)
		}
	}
	return strings.TrimSpace(composeText(root))
}

// stripPlainTextSignature removes an Outpost plain-text signature block
// (starting at a "-- " separator line through the end of the body, including
// any quoted reply text below it) so VEVENT DESCRIPTION carries only the
// message text, matching HTML drafts where QuoteHtml is excluded.
func stripPlainTextSignature(raw string) string {
	text := strings.ReplaceAll(strings.ReplaceAll(raw, "\r\n", "\n"), "\r", "\n")
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		if line == "-- " {
			return strings.TrimSpace(strings.Join(lines[:i], "\n"))
		}
	}
	return strings.TrimSpace(text)
}

// copyComposeNodeStyled copies src's allowed elements into dst. Without
// styled, the copies carry no inlined style, as a quote kept in a draft does.
// image, when set, keeps the inline images it knows (composeBodyWithImages).
func copyComposeNodeStyled(src, dst *html.Node, depth int, styled bool, image func(string) (string, bool)) {
	copyComposeNode(src, dst, depth, styled, image, false)
}

func copyComposeNode(src, dst *html.Node, depth int, styled bool, image func(string) (string, bool), dropSignature bool) {
	switch src.Type {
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
	if src.DataAtom == atom.Img && src.Namespace == "" && image != nil {
		if cid, ok := image(strings.TrimSpace(htmlAttr(src, "src"))); ok {
			attrs := []html.Attribute{
				{Key: "src", Val: "cid:" + cid},
				{Key: "alt", Val: cleanHeaderText(htmlAttr(src, "alt"))},
			}
			width, hasWidth := parseInlineImageWidth(src)
			if hasWidth {
				attrs = append(attrs, html.Attribute{Key: "width", Val: strconv.Itoa(width)})
			}
			if styled {
				attrs = append(attrs, html.Attribute{Key: "style", Val: inlineImageStyleForWidth(width)})
			}
			el := &html.Node{Type: html.ElementNode, Data: "img", DataAtom: atom.Img, Attr: attrs}
			dst.AppendChild(el)
		}
		return
	}
	if composeDropped[src.DataAtom] {
		return
	}
	target, kept := composeElements[src.DataAtom]
	if src.DataAtom == atom.Div && htmlHasAttr(src, "data-signature") {
		if dropSignature {
			return
		}
		// A Sending Identity's signature block: its paragraphs are kept as
		// they are, not wrapped in another one.
		kept = false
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
			copyComposeNode(c, dst, depth+1, styled, image, dropSignature)
		}
		return
	}
	el := &html.Node{Type: html.ElementNode, Data: target.String(), DataAtom: target}
	if href != "" {
		el.Attr = append(el.Attr, html.Attribute{Key: "href", Val: href})
	}
	if style := composeStyles[target]; styled && style != "" {
		el.Attr = append(el.Attr, html.Attribute{Key: "style", Val: style})
	}
	dst.AppendChild(el)
	for c := src.FirstChild; c != nil; c = c.NextSibling {
		copyComposeNode(c, el, depth+1, styled, image, dropSignature)
	}
}

func htmlHasAttr(n *html.Node, key string) bool {
	for _, a := range n.Attr {
		if a.Namespace == "" && strings.EqualFold(a.Key, key) {
			return true
		}
	}
	return false
}

func htmlAttr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Namespace == "" && strings.EqualFold(a.Key, key) {
			return a.Val
		}
	}
	return ""
}

var composeBlocks = map[atom.Atom]bool{
	atom.P: true, atom.H1: true, atom.H2: true, atom.H3: true, atom.Pre: true, atom.Hr: true,
	atom.Ul: true, atom.Ol: true, atom.Blockquote: true, atom.Li: true,
}

// composeText renders the children of n as readable plain text: blocks are
// separated by a blank line, list items get "- " or "1. ", quotes get "> ",
// and a link whose text is not its address is written "text <address>".
func composeText(n *html.Node) string {
	var blocks []string
	var inline strings.Builder
	flush := func() {
		if s := strings.TrimSpace(inline.String()); s != "" {
			blocks = append(blocks, s)
		}
		inline.Reset()
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.ElementNode && composeBlocks[c.DataAtom] {
			flush()
			if s := composeBlockText(c); s != "" {
				blocks = append(blocks, s)
			}
			continue
		}
		composeInlineText(c, &inline)
	}
	flush()
	return strings.Join(blocks, "\n\n")
}

func composeBlockText(n *html.Node) string {
	switch n.DataAtom {
	case atom.Hr:
		return "----"
	case atom.Pre:
		return strings.TrimRight(composeRawText(n), "\n")
	case atom.Ul, atom.Ol:
		var items []string
		number := 0
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			if c.Type != html.ElementNode || c.DataAtom != atom.Li {
				continue
			}
			number++
			marker := "- "
			if n.DataAtom == atom.Ol {
				marker = strconv.Itoa(number) + ". "
			}
			body := composeText(c)
			body = strings.ReplaceAll(body, "\n\n", "\n")
			items = append(items, marker+indentLines(body, strings.Repeat(" ", len(marker))))
		}
		return strings.Join(items, "\n")
	case atom.Blockquote:
		inner := composeText(n)
		if inner == "" {
			return ""
		}
		lines := strings.Split(inner, "\n")
		for i, line := range lines {
			if line == "" {
				lines[i] = ">"
			} else {
				lines[i] = "> " + line
			}
		}
		return strings.Join(lines, "\n")
	case atom.Li:
		return "- " + composeText(n)
	default: // p, headings
		var b strings.Builder
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			composeInlineText(c, &b)
		}
		return strings.TrimSpace(trimLineEdges(b.String()))
	}
}

var composeSpaceRun = regexp.MustCompile(`[ \t\r\n\f]+`)

func composeInlineText(n *html.Node, b *strings.Builder) {
	switch n.Type {
	case html.TextNode:
		b.WriteString(composeSpaceRun.ReplaceAllString(n.Data, " "))
		return
	case html.ElementNode:
	default:
		return
	}
	switch n.DataAtom {
	case atom.Br:
		b.WriteString("\n")
		return
	case atom.A:
		var inner strings.Builder
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			composeInlineText(c, &inner)
		}
		label := strings.TrimSpace(inner.String())
		href := htmlAttr(n, "href")
		switch {
		case label == "" || label == href || "mailto:"+label == href:
			if label == "" {
				label = strings.TrimPrefix(href, "mailto:")
			}
			b.WriteString(label)
		default:
			b.WriteString(label + " <" + href + ">")
		}
		return
	}
	if composeBlocks[n.DataAtom] {
		b.WriteString("\n" + composeBlockText(n) + "\n")
		return
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		composeInlineText(c, b)
	}
}

func composeRawText(n *html.Node) string {
	var b strings.Builder
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		switch {
		case n.Type == html.TextNode:
			b.WriteString(n.Data)
		case n.Type == html.ElementNode && n.DataAtom == atom.Br:
			b.WriteString("\n")
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(n)
	return b.String()
}

func indentLines(s, prefix string) string {
	return strings.ReplaceAll(s, "\n", "\n"+prefix)
}

// trimLineEdges removes the spaces a <br> leaves at the start or end of a line.
func trimLineEdges(s string) string {
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		lines[i] = strings.TrimSpace(line)
	}
	return strings.Join(lines, "\n")
}
