package bimi

import (
	"errors"
	"strings"
	"testing"
)

func TestValidateSVG(t *testing.T) {
	t.Parallel()

	t.Run("valid SVG Tiny P/S examples", func(t *testing.T) {
		t.Parallel()
		valid := []string{
			validSampleSVG,
			`<?xml version="1.0" encoding="UTF-8"?>
<!-- Brand logo -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.2" baseProfile="tiny-ps" viewBox="0 0 120 120" preserveAspectRatio="xMidYMid meet">
  <title>Acme Corp</title>
  <desc>Acme vector mark</desc>
  <defs>
    <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#112233"/>
      <stop offset="100%" stop-color="#445566"/>
    </linearGradient>
    <circle id="dot" cx="60" cy="60" r="20"/>
  </defs>
  <g fill="url(#g1)">
    <path d="M10 10 L110 10 L110 110 Z"/>
    <use xlink:href="#dot" fill="#ffffff"/>
    <use href="#dot" opacity="0.5"/>
  </g>
</svg>`,
			`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0,0,64,64" preserveAspectRatio="none"><title>Square</title><rect width="64" height="64" fill="#000"/></svg>`,
			// Real-world Adobe Illustrator BIMI export (e.g. apple.com) declares iso-8859-1.
			`<?xml version="1.0" encoding="iso-8859-1"?>
<svg version="1.2" baseProfile="tiny-ps" id="bimi" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800" xml:space="preserve"><title>Apple</title><rect fill="#ffffff" width="800" height="800"/></svg>`,
			// ISO-8859-1 SVG containing a valid Latin-1 byte (© = 0xa9) inside <title>.
			"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 100 100\"><title>Brand \xa9 2026</title><rect width=\"100\" height=\"100\" fill=\"#000\"/></svg>",
			// US-ASCII XML declaration.
			`<?xml version="1.0" encoding="us-ascii"?><svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 64 64"><title>ASCII Brand</title><rect width="64" height="64" fill="#000"/></svg>`,
			// UTF-8 BOM prefix before <?xml declaration.
			"\xef\xbb\xbf<?xml version=\"1.0\" encoding=\"UTF-8\"?><svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 64 64\"><title>BOM Brand</title><rect width=\"64\" height=\"64\" fill=\"#000\"/></svg>",
		}
		for i, raw := range valid {
			if err := ValidateSVG([]byte(raw)); err != nil {
				t.Errorf("valid case %d failed: %v", i, err)
			}
		}
	})

	t.Run("rejects unsafe and non-conformant SVGs", func(t *testing.T) {
		t.Parallel()
		cases := map[string][]byte{
			"empty":              nil,
			"exceeds 32 KiB":     []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>Big</title><desc>` + strings.Repeat("a", MaxSVGBytes) + `</desc></svg>`),
			"invalid utf8":          []byte("<svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 10 10\"><title>\xff</title></svg>"),
			"late xml pi invalid":   []byte("<!-- \xff\xfe --><?xml version=\"1.0\" encoding=\"iso-8859-1\"?><svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 10 10\"><title>X</title></svg>"),
			"late xml pi comment":   []byte("<!-- comment --><?xml version=\"1.0\" encoding=\"iso-8859-1\"?><svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 10 10\"><title>X</title></svg>"),
			"late xml pi space":     []byte(" <?xml version=\"1.0\" encoding=\"iso-8859-1\"?><svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 10 10\"><title>X</title></svg>"),
			"ascii high byte":       []byte("<?xml version=\"1.0\" encoding=\"us-ascii\"?><svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 10 10\"><title>\xa9</title></svg>"),
			"unsupported enc":    []byte("<?xml version=\"1.0\" encoding=\"shift_jis\"?><svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 10 10\"><title>X</title></svg>"),
			"nul byte":           []byte("<svg xmlns=\"http://www.w3.org/2000/svg\" version=\"1.2\" baseProfile=\"tiny-ps\" viewBox=\"0 0 10 10\"><title>A\x00B</title></svg>"),
			"doctype entity":     []byte(`<!DOCTYPE svg [<!ENTITY x "boom">]><svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title></svg>`),
			"xml-stylesheet PI":  []byte(`<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title></svg>`),
			"xml PI after root":  []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><?xml version="1.0"?><title>X</title></svg>`),
			"wrong version":      []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.1" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title></svg>`),
			"wrong baseProfile":  []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny" viewBox="0 0 10 10"><title>X</title></svg>`),
			"missing viewBox":    []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps"><title>X</title></svg>`),
			"zero viewBox width": []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 0 10"><title>X</title></svg>`),
			"root x attribute":   []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10" x="0"><title>X</title></svg>`),
			"root y attribute":   []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10" y="0"><title>X</title></svg>`),
			"preserve slice":     []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10" preserveAspectRatio="xMidYMid slice"><title>X</title></svg>`),
			"missing title":      []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`),
			"empty title":        []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>   </title></svg>`),
			"title only in g":    []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><g><title>Nested</title></g></svg>`),
			"script element":     []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><script>alert(1)</script></svg>`),
			"style element":      []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><style>rect{fill:red}</style></svg>`),
			"style attribute":    []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><rect style="fill:red" width="10" height="10"/></svg>`),
			"foreignObject":      []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><foreignObject/></svg>`),
			"raster image":       []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><image href="#x"/></svg>`),
			"animate element":    []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><animate attributeName="x" from="0" to="10"/></svg>`),
			"anchor link":        []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><a href="#x"><rect width="10" height="10"/></a></svg>`),
			"filter element":     []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><defs><filter id="f"/></defs></svg>`),
			"clipPath element":   []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><defs><clipPath id="c"/></defs></svg>`),
			"nested svg":         []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><svg/></svg>`),
			"onload handler":     []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10" onload="alert(1)"><title>X</title></svg>`),
			"ONCLICK handler":    []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><rect ONCLICK="alert(1)" width="10" height="10"/></svg>`),
			"external href":      []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><use href="https://evil.example/x.svg#a"/></svg>`),
			"javascript xlink":   []byte(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><use xlink:href="javascript:alert(1)"/></svg>`),
			"external url()":     []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><rect fill="url(https://evil.example/g.svg#g1)" width="10" height="10"/></svg>`),
			"quoted data url()":  []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><rect fill="url('data:image/svg+xml,...')" width="10" height="10"/></svg>`),
			"obfuscated scheme":  []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><rect fill="java&#9;script:alert(1)" width="10" height="10"/></svg>`),
			"css escaped url":    []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><rect fill="\75rl(\2f\2f evil.example/t.svg#a)" width="10" height="10"/></svg>`),
			"nested use fanout":  []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><defs><rect id="r" width="1" height="1"/><g id="a"><use href="#r"/><use href="#r"/></g></defs><use href="#a"/></svg>`),
			"cyclic use ref":     []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><g id="loop"><use href="#loop"/></g></svg>`),
			"too many use elems": []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title><defs><rect id="r" width="1" height="1"/></defs>` + strings.Repeat(`<use href="#r"/>`, maxSVGUseElements+1) + `</svg>`),
			"disallowed xmlns":   []byte(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title></svg>`),
			"xml base relative":  []byte(`<svg xmlns="http://www.w3.org/2000/svg" xml:base="/evil/" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title></svg>`),
			"trailing element":   []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title></svg><svg/>`),
			"wrong root element": []byte(`<g xmlns="http://www.w3.org/2000/svg"><title>X</title></g>`),
			"missing xmlns":      []byte(`<svg version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title></svg>`),
			"excessive depth":    []byte(`<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>X</title>` + strings.Repeat("<g>", maxSVGDepth+2) + strings.Repeat("</g>", maxSVGDepth+2) + `</svg>`),
		}
		for name, raw := range cases {
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				if err := ValidateSVG(raw); !errors.Is(err, ErrInvalidSVG) {
					t.Errorf("ValidateSVG(%s) err = %v, want ErrInvalidSVG", name, err)
				}
			})
		}
	})
}
