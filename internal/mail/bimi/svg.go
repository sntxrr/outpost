package bimi

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// MaxSVGBytes is the maximum permitted uncompressed SVG logo size (32 KiB)
	// per the SVG Tiny P/S specification (draft-svg-tiny-ps).
	MaxSVGBytes = 32 * 1024

	// SVGContentType is the strict Content-Type used when serving verified
	// BIMI logos.
	SVGContentType = "image/svg+xml"

	svgNamespace   = "http://www.w3.org/2000/svg"
	xlinkNamespace = "http://www.w3.org/1999/xlink"
	xmlNamespace   = "http://www.w3.org/XML/1998/namespace"

	maxSVGDepth       = 64
	maxSVGElements    = 10000
	maxSVGAttributes  = 128
	maxSVGUseElements = 64
)

// ErrInvalidSVG means the logo failed SVG Tiny P/S structural or safety checks.
var ErrInvalidSVG = errors.New("bimi: logo failed SVG Tiny P/S validation")

// allowedSVGElements is the strict static vector subset allowed by the BIMI
// SVG Tiny Portable/Secure (tiny-ps) profile. Dynamic, scripting, animation,
// raster image, style, clipping, filter, link, and foreignObject elements are
// all excluded.
var allowedSVGElements = map[string]bool{
	"svg":            true,
	"g":              true,
	"defs":           true,
	"title":          true,
	"desc":           true,
	"use":            true,
	"path":           true,
	"rect":           true,
	"circle":         true,
	"ellipse":        true,
	"line":           true,
	"polyline":       true,
	"polygon":        true,
	"linearGradient": true,
	"radialGradient": true,
	"stop":           true,
	"solidColor":     true,
	"text":           true,
	"tspan":          true,
	"textArea":       true,
	"tbreak":         true,
}

var allowedNamespaces = map[string]bool{
	svgNamespace:   true,
	xlinkNamespace: true,
	xmlNamespace:   true,
}

var allowedAlignValues = map[string]bool{
	"xMinYMin": true, "xMidYMin": true, "xMaxYMin": true,
	"xMinYMid": true, "xMidYMid": true, "xMaxYMid": true,
	"xMinYMax": true, "xMidYMax": true, "xMaxYMax": true,
}

// ValidateSVG checks that raw conforms to BIMI's SVG Tiny Portable/Secure
// (SVG Tiny P/S) safety and structure requirements:
//   - Non-empty, valid UTF-8, <= 32 KiB, no NUL bytes.
//   - Well-formed strict XML with no DOCTYPE/ENTITY directives and no
//     non-xml processing instructions (such as xml-stylesheet).
//   - Root <svg> in the SVG namespace with version="1.2",
//     baseProfile="tiny-ps", valid positive viewBox, no x/y attributes, and a
//     non-empty direct-child <title>.
//   - Only static SVG Tiny P/S elements and allowed namespaces.
//   - No scripts, event handlers (on*), inline style attributes, animations,
//     external href/xlink:href references, external url(...) values, raster
//     <image> elements, or <foreignObject>.
func ValidateSVG(raw []byte) error {
	if len(raw) == 0 {
		return fmt.Errorf("%w: empty SVG", ErrInvalidSVG)
	}
	if len(raw) > MaxSVGBytes {
		return fmt.Errorf("%w: SVG exceeds %d bytes", ErrInvalidSVG, MaxSVGBytes)
	}
	if bytes.IndexByte(raw, 0) >= 0 {
		return fmt.Errorf("%w: NUL byte not permitted", ErrInvalidSVG)
	}

	parsed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	hasLeadingXMLDecl := bytes.HasPrefix(parsed, []byte("<?xml"))
	declaredLatin1 := false

	dec := xml.NewDecoder(bytes.NewReader(parsed))
	dec.Strict = true
	dec.AutoClose = nil
	dec.Entity = nil
	dec.CharsetReader = func(charset string, input io.Reader) (io.Reader, error) {
		if !hasLeadingXMLDecl {
			return nil, fmt.Errorf("XML encoding declaration must appear at start of document")
		}
		switch strings.ToLower(strings.TrimSpace(charset)) {
		case "utf-8", "utf8":
			return input, nil
		case "us-ascii", "ascii":
			return &asciiCheckingReader{r: input}, nil
		case "iso-8859-1", "iso_8859-1", "iso8859-1", "latin1", "latin-1":
			declaredLatin1 = true
			return &iso88591Reader{r: input}, nil
		default:
			return nil, fmt.Errorf("unsupported XML encoding %q", charset)
		}
	}

	var (
		seenAnyToken bool
		seenRoot     bool
		rootClosed   bool
		depth       int
		elemCount   int
		useCount    int
		hasTitle    bool
		inRootTitle bool
		titleText   strings.Builder
		idStack     []string
		idHasUse    = make(map[string]bool)
		useTargets  []string
	)

	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("%w: XML parse error: %v", ErrInvalidSVG, err)
		}

		switch t := tok.(type) {
		case xml.Directive:
			// Reject <!DOCTYPE ...>, <!ENTITY ...>, etc. (defeats XXE & entity expansion).
			return fmt.Errorf("%w: XML directives are forbidden", ErrInvalidSVG)

		case xml.ProcInst:
			if strings.ToLower(t.Target) != "xml" {
				return fmt.Errorf("%w: processing instruction <?%s?> is forbidden", ErrInvalidSVG, t.Target)
			}
			if seenAnyToken || !hasLeadingXMLDecl {
				return fmt.Errorf("%w: <?xml?> declaration must appear at start of document", ErrInvalidSVG)
			}
			seenAnyToken = true

		case xml.Comment:
			// Comments are benign static XML comments; ignore, but record that
			// a token preceded any subsequent <?xml?> declaration.
			seenAnyToken = true

		case xml.CharData:
			if len(t) > 0 {
				seenAnyToken = true
			}
			if !seenRoot || rootClosed {
				if len(bytes.TrimSpace(t)) > 0 {
					return fmt.Errorf("%w: unexpected text outside root <svg>", ErrInvalidSVG)
				}
				continue
			}
			if inRootTitle {
				titleText.Write(t)
			}

		case xml.StartElement:
			seenAnyToken = true
			if rootClosed {
				return fmt.Errorf("%w: trailing element after </svg>", ErrInvalidSVG)
			}
			elemCount++
			if elemCount > maxSVGElements {
				return fmt.Errorf("%w: exceeds maximum element count", ErrInvalidSVG)
			}
			depth++
			if depth > maxSVGDepth {
				return fmt.Errorf("%w: exceeds maximum nesting depth", ErrInvalidSVG)
			}

			if t.Name.Space != svgNamespace {
				return fmt.Errorf("%w: disallowed element namespace %q on <%s>", ErrInvalidSVG, t.Name.Space, t.Name.Local)
			}
			if !allowedSVGElements[t.Name.Local] {
				return fmt.Errorf("%w: disallowed element <%s>", ErrInvalidSVG, t.Name.Local)
			}

			if !seenRoot {
				if t.Name.Local != "svg" {
					return fmt.Errorf("%w: root element must be <svg>, got <%s>", ErrInvalidSVG, t.Name.Local)
				}
				seenRoot = true
				if err := validateRootSVGAttrs(t.Attr); err != nil {
					return err
				}
			} else if t.Name.Local == "svg" {
				return fmt.Errorf("%w: nested <svg> elements are forbidden", ErrInvalidSVG)
			}

			if err := validateElementAttrs(t.Name.Local, t.Attr); err != nil {
				return err
			}

			elemID := extractElemID(t.Attr)
			idStack = append(idStack, elemID)
			if t.Name.Local == "use" {
				useCount++
				if useCount > maxSVGUseElements {
					return fmt.Errorf("%w: exceeds maximum <use> element count", ErrInvalidSVG)
				}
				for _, ancID := range idStack {
					if ancID != "" {
						idHasUse[ancID] = true
					}
				}
				if target := extractUseTarget(t.Attr); target != "" {
					useTargets = append(useTargets, target)
				}
			}

			if depth == 2 && t.Name.Local == "title" {
				inRootTitle = true
				titleText.Reset()
			}

		case xml.EndElement:
			if inRootTitle && depth == 2 && t.Name.Local == "title" {
				if strings.TrimSpace(titleText.String()) != "" {
					hasTitle = true
				}
				inRootTitle = false
			}
			if len(idStack) > 0 {
				idStack = idStack[:len(idStack)-1]
			}
			depth--
			if depth == 0 && seenRoot {
				rootClosed = true
			}
		}
	}

	if !declaredLatin1 && !utf8.Valid(parsed) {
		return fmt.Errorf("%w: invalid UTF-8", ErrInvalidSVG)
	}
	if !seenRoot || !rootClosed {
		return fmt.Errorf("%w: missing or unclosed root <svg>", ErrInvalidSVG)
	}
	if !hasTitle {
		return fmt.Errorf("%w: root <svg> must contain a non-empty <title> child", ErrInvalidSVG)
	}
	for _, target := range useTargets {
		if idHasUse[target] {
			return fmt.Errorf("%w: nested or cyclic <use> reference #%s is forbidden", ErrInvalidSVG, target)
		}
	}
	return nil
}

func extractElemID(attrs []xml.Attr) string {
	for _, a := range attrs {
		if (a.Name.Space == "" || a.Name.Space == xmlNamespace) && a.Name.Local == "id" {
			return strings.TrimSpace(a.Value)
		}
	}
	return ""
}

func extractUseTarget(attrs []xml.Attr) string {
	for _, a := range attrs {
		if strings.EqualFold(a.Name.Local, "href") {
			v := strings.TrimSpace(a.Value)
			if strings.HasPrefix(v, "#") {
				return v[1:]
			}
		}
	}
	return ""
}

func validateRootSVGAttrs(attrs []xml.Attr) error {
	var (
		version             string
		baseProfile         string
		viewBox             string
		preserveAspectRatio string
		hasViewBox          bool
		hasPreserve         bool
	)
	for _, a := range attrs {
		if a.Name.Space != "" && a.Name.Space != svgNamespace {
			continue
		}
		switch a.Name.Local {
		case "version":
			version = strings.TrimSpace(a.Value)
		case "baseProfile":
			baseProfile = strings.TrimSpace(a.Value)
		case "viewBox":
			viewBox = strings.TrimSpace(a.Value)
			hasViewBox = true
		case "x", "y":
			return fmt.Errorf("%w: root <svg> must not specify %q attribute", ErrInvalidSVG, a.Name.Local)
		case "preserveAspectRatio":
			preserveAspectRatio = strings.TrimSpace(a.Value)
			hasPreserve = true
		}
	}
	if version != "1.2" {
		return fmt.Errorf("%w: root <svg> must have version=\"1.2\" (got %q)", ErrInvalidSVG, version)
	}
	if baseProfile != "tiny-ps" {
		return fmt.Errorf("%w: root <svg> must have baseProfile=\"tiny-ps\" (got %q)", ErrInvalidSVG, baseProfile)
	}
	if !hasViewBox {
		return fmt.Errorf("%w: root <svg> must specify a viewBox", ErrInvalidSVG)
	}
	if err := validateViewBox(viewBox); err != nil {
		return err
	}
	if hasPreserve {
		if err := validatePreserveAspectRatio(preserveAspectRatio); err != nil {
			return err
		}
	}
	return nil
}

func validateViewBox(raw string) error {
	// SVG viewBox accepts 4 numbers separated by whitespace and/or single commas.
	replaced := strings.ReplaceAll(raw, ",", " ")
	fields := strings.Fields(replaced)
	if len(fields) != 4 {
		return fmt.Errorf("%w: invalid viewBox %q", ErrInvalidSVG, raw)
	}
	var nums [4]float64
	for i, f := range fields {
		v, err := strconv.ParseFloat(f, 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
			return fmt.Errorf("%w: invalid viewBox number %q", ErrInvalidSVG, f)
		}
		nums[i] = v
	}
	if nums[2] <= 0 || nums[3] <= 0 {
		return fmt.Errorf("%w: viewBox width and height must be positive", ErrInvalidSVG)
	}
	return nil
}

func validatePreserveAspectRatio(raw string) error {
	fields := strings.Fields(raw)
	if len(fields) == 0 || len(fields) > 2 {
		return fmt.Errorf("%w: invalid preserveAspectRatio %q", ErrInvalidSVG, raw)
	}
	if fields[0] == "none" {
		if len(fields) != 1 {
			return fmt.Errorf("%w: invalid preserveAspectRatio %q", ErrInvalidSVG, raw)
		}
		return nil
	}
	if !allowedAlignValues[fields[0]] {
		return fmt.Errorf("%w: disallowed preserveAspectRatio alignment %q", ErrInvalidSVG, fields[0])
	}
	if len(fields) == 2 && fields[1] != "meet" {
		return fmt.Errorf("%w: disallowed preserveAspectRatio meetOrSlice %q", ErrInvalidSVG, fields[1])
	}
	return nil
}

func validateElementAttrs(elem string, attrs []xml.Attr) error {
	if len(attrs) > maxSVGAttributes {
		return fmt.Errorf("%w: <%s> exceeds maximum attribute count", ErrInvalidSVG, elem)
	}
	for _, a := range attrs {
		// Handle XML namespace declarations (xmlns="..." or xmlns:prefix="...").
		if a.Name.Space == "" && a.Name.Local == "xmlns" {
			if a.Value != svgNamespace {
				return fmt.Errorf("%w: disallowed default xmlns %q", ErrInvalidSVG, a.Value)
			}
			continue
		}
		if a.Name.Space == "xmlns" {
			if !allowedNamespaces[a.Value] {
				return fmt.Errorf("%w: disallowed xmlns:%s=%q", ErrInvalidSVG, a.Name.Local, a.Value)
			}
			continue
		}

		// Attribute namespace must be unprefixed or in allowedNamespaces.
		if a.Name.Space != "" && !allowedNamespaces[a.Name.Space] {
			return fmt.Errorf("%w: disallowed attribute namespace %q on %q", ErrInvalidSVG, a.Name.Space, a.Name.Local)
		}

		lowerName := strings.ToLower(a.Name.Local)

		// Reject all event handlers (onload, onclick, onerror, onbegin, etc.).
		if strings.HasPrefix(lowerName, "on") {
			return fmt.Errorf("%w: event handler attribute %q is forbidden", ErrInvalidSVG, a.Name.Local)
		}

		// Reject xml:base (could redirect relative references).
		if a.Name.Space == xmlNamespace && lowerName == "base" {
			return fmt.Errorf("%w: xml:base attribute is forbidden", ErrInvalidSVG)
		}

		// SVG Tiny P/S forbids inline CSS style attributes.
		if lowerName == "style" {
			return fmt.Errorf("%w: inline style attribute is forbidden in SVG Tiny P/S", ErrInvalidSVG)
		}

		// Reject href / xlink:href unless it is a safe local fragment (#id).
		if lowerName == "href" {
			if !isLocalFragmentRef(a.Value) {
				return fmt.Errorf("%w: external or invalid href %q is forbidden", ErrInvalidSVG, a.Value)
			}
			continue
		}

		// Inspect attribute value for disallowed schemes or external url(...).
		if err := validateAttrValue(a.Name.Local, a.Value); err != nil {
			return err
		}
	}
	return nil
}

func isLocalFragmentRef(val string) bool {
	s := strings.TrimSpace(val)
	if len(s) < 2 || s[0] != '#' {
		return false
	}
	id := s[1:]
	for _, r := range id {
		if unicode.IsSpace(r) || unicode.IsControl(r) || r == ':' || r == '/' || r == '\\' || r == '"' || r == '\'' || r == '(' || r == ')' {
			return false
		}
	}
	return true
}

func validateAttrValue(attrName, val string) error {
	// Reject backslashes to defeat CSS escape sequences such as \75rl(\2f\2f...).
	if strings.ContainsRune(val, '\\') {
		return fmt.Errorf("%w: backslash escape not permitted in attribute %q", ErrInvalidSVG, attrName)
	}

	// Strip ASCII whitespace and control chars for scheme-obfuscation checks
	// (e.g. "java\tscript:").
	compact := stripASCIIControlAndSpace(strings.ToLower(val))
	for _, forbidden := range []string{"javascript:", "vbscript:", "data:", "http://", "https://", "file://", "//"} {
		if strings.Contains(compact, forbidden) {
			return fmt.Errorf("%w: forbidden reference %q in attribute %q", ErrInvalidSVG, forbidden, attrName)
		}
	}

	// Check every url(...) reference (allowing whitespace between url and '(').
	lower := strings.ToLower(val)
	searchFrom := 0
	for {
		idx := strings.Index(lower[searchFrom:], "url")
		if idx < 0 {
			break
		}
		pos := searchFrom + idx + 3
		// Skip whitespace between "url" and "(".
		for pos < len(lower) && (lower[pos] == ' ' || lower[pos] == '\t' || lower[pos] == '\n' || lower[pos] == '\r') {
			pos++
		}
		if pos >= len(lower) || lower[pos] != '(' {
			searchFrom += idx + 3
			continue
		}
		// Ensure "url" was not the suffix of an identifier like "curl(" (still
		// safe to check, and checking word boundary avoids false positives on
		// arbitrary words while never missing real CSS url()).
		if searchFrom+idx > 0 {
			prev := lower[searchFrom+idx-1]
			if (prev >= 'a' && prev <= 'z') || (prev >= '0' && prev <= '9') || prev == '_' || prev == '-' {
				searchFrom += idx + 3
				continue
			}
		}
		end := strings.IndexByte(val[pos+1:], ')')
		if end < 0 {
			return fmt.Errorf("%w: unterminated url( in attribute %q", ErrInvalidSVG, attrName)
		}
		inner := strings.TrimSpace(val[pos+1 : pos+1+end])
		if len(inner) >= 2 && ((inner[0] == '\'' && inner[len(inner)-1] == '\'') || (inner[0] == '"' && inner[len(inner)-1] == '"')) {
			inner = strings.TrimSpace(inner[1 : len(inner)-1])
		}
		if !isLocalFragmentRef(inner) {
			return fmt.Errorf("%w: non-local url(%s) in attribute %q is forbidden", ErrInvalidSVG, inner, attrName)
		}
		searchFrom = pos + 1 + end + 1
	}
	return nil
}

func stripASCIIControlAndSpace(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c == 0x7f {
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}

type asciiCheckingReader struct {
	r io.Reader
}

func (a *asciiCheckingReader) Read(p []byte) (int, error) {
	n, err := a.r.Read(p)
	for i := 0; i < n; i++ {
		if p[i] >= 0x80 {
			return 0, fmt.Errorf("non-ASCII byte 0x%02x in US-ASCII XML", p[i])
		}
	}
	return n, err
}

// iso88591Reader transcodes ISO-8859-1 bytes (0x00..0xFF) to UTF-8 code points
// U+0000..U+00FF so Go's strict encoding/xml parser can validate real-world
// BIMI SVG Tiny P/S assets exported with <?xml version="1.0" encoding="iso-8859-1"?>.
type iso88591Reader struct {
	r   io.Reader
	buf [256]byte
	out []byte
}

func (l *iso88591Reader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if len(l.out) == 0 {
		n, err := l.r.Read(l.buf[:])
		if n > 0 {
			encoded := make([]byte, 0, n*2)
			for i := 0; i < n; i++ {
				b := l.buf[i]
				if b < 0x80 {
					encoded = append(encoded, b)
				} else {
					encoded = append(encoded, 0xC0|(b>>6), 0x80|(b&0x3F))
				}
			}
			l.out = encoded
		}
		if len(l.out) == 0 {
			return 0, err
		}
		copied := copy(p, l.out)
		l.out = l.out[copied:]
		if len(l.out) == 0 {
			return copied, err
		}
		return copied, nil
	}
	copied := copy(p, l.out)
	l.out = l.out[copied:]
	return copied, nil
}
