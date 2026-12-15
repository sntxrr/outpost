package mail

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"math"
	"path"
	"strconv"
	"strings"

	"golang.org/x/image/draw"
	"golang.org/x/image/webp"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

const (
	// minInlineImageWidth and maxInlineImageWidth bound sanitized inline image
	// display widths (in CSS pixels) across Compose HTML, outbound IMAP drafts,
	// outgoing email HTML, and remote IMAP draft import.
	minInlineImageWidth = 1
	maxInlineImageWidth = 4096

	// maxInlineImagePixels caps full-frame decoding during send-time downscaling
	// (50 MP covers 12–48 MP phone cameras while bounding peak decode memory on
	// small self-hosted servers). Images above this cap are sent untouched.
	maxInlineImagePixels = 50_000_000

	// maxInlineImageEXIFBytes bounds EXIF metadata reads while inspecting headers.
	maxInlineImageEXIFBytes = 64 * 1024

	// inlineImageJPEGQuality is the JPEG encoding quality used when downscaling
	// inline images or converting opaque WebP images in mail.send.
	inlineImageJPEGQuality = 85

	// maxConcurrentInlineDownscales limits simultaneous full-image decodes across
	// parallel mail.send workers to bound peak memory on small hosts.
	maxConcurrentInlineDownscales = 2
)

var inlineDownscaleSem = make(chan struct{}, maxConcurrentInlineDownscales)

// inlineImageMeta describes an inline image's natural displayed dimensions
// (after EXIF orientation) and whether it contains animation frames.
type inlineImageMeta struct {
	Width    int
	Height   int
	Animated bool
}

// inspectDraftImage decodes image headers (never full pixel buffers) to report
// natural displayed dimensions (adjusted for EXIF orientation) and animation
// status for PNG, JPEG, GIF, and WebP images.
func inspectDraftImage(data []byte, contentType string) inlineImageMeta {
	var cfg image.Config
	var err error
	var animated bool

	switch contentType {
	case "image/png":
		cfg, err = png.DecodeConfig(bytes.NewReader(data))
		animated = isAnimatedPNG(data)
	case "image/jpeg":
		cfg, err = jpeg.DecodeConfig(bytes.NewReader(data))
	case "image/gif":
		cfg, err = gif.DecodeConfig(bytes.NewReader(data))
		animated = isAnimatedGIF(data)
	case "image/webp":
		animated = isAnimatedWebP(data)
		if w, h, ok := parseWebPHeaderDimensions(data); ok {
			cfg.Width, cfg.Height = w, h
		} else {
			cfg, err = webp.DecodeConfig(bytes.NewReader(data))
		}
	default:
		return inlineImageMeta{}
	}
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return inlineImageMeta{Animated: animated}
	}
	w, h := cfg.Width, cfg.Height
	if inlineImageOrientation(data, contentType) >= 5 {
		w, h = h, w
	}
	return inlineImageMeta{Width: w, Height: h, Animated: animated}
}

// isAnimatedPNG reports whether a PNG contains an acTL chunk before IDAT with
// more than one frame (APNG).
func isAnimatedPNG(data []byte) bool {
	if !bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")) {
		return false
	}
	offset := 8
	for count := 0; count < 128 && offset+12 <= len(data); count++ {
		length := int(binary.BigEndian.Uint32(data[offset : offset+4]))
		chunkType := string(data[offset+4 : offset+8])
		dataStart := offset + 8
		if length < 0 || dataStart+length+4 > len(data) {
			return false
		}
		switch chunkType {
		case "acTL":
			if length >= 4 {
				numFrames := binary.BigEndian.Uint32(data[dataStart : dataStart+4])
				return numFrames > 1
			}
			return false
		case "IDAT", "IEND":
			return false
		}
		offset = dataStart + length + 4
	}
	return false
}

// isAnimatedGIF scans GIF block framing (without decoding LZW pixel streams)
// and returns true as soon as it encounters a second image descriptor.
func isAnimatedGIF(data []byte) bool {
	if len(data) < 13 || (!bytes.HasPrefix(data, []byte("GIF87a")) && !bytes.HasPrefix(data, []byte("GIF89a"))) {
		return false
	}
	pos := 13
	packed := data[10]
	if packed&0x80 != 0 {
		gctSize := 3 * (1 << ((packed & 0x07) + 1))
		pos += gctSize
	}
	skipSubBlocks := func() bool {
		for pos < len(data) {
			sz := int(data[pos])
			pos++
			if sz == 0 {
				return true
			}
			if pos+sz > len(data) {
				return false
			}
			pos += sz
		}
		return false
	}
	frames := 0
	for pos < len(data) {
		switch data[pos] {
		case 0x3b: // trailer
			return false
		case 0x21: // extension introducer
			if pos+2 >= len(data) {
				return false
			}
			pos += 2 // introducer + label
			if !skipSubBlocks() {
				return false
			}
		case 0x2c: // image descriptor
			frames++
			if frames >= 2 {
				return true
			}
			if pos+10 > len(data) {
				return false
			}
			imgPacked := data[pos+9]
			pos += 10
			if imgPacked&0x80 != 0 {
				lctSize := 3 * (1 << ((imgPacked & 0x07) + 1))
				pos += lctSize
			}
			if pos >= len(data) {
				return false
			}
			pos++ // LZW minimum code size
			if !skipSubBlocks() {
				return false
			}
		default:
			return false
		}
	}
	return false
}

// isAnimatedWebP reports whether a RIFF/WEBP image sets the VP8X animation bit
// or carries an ANIM/ANMF chunk.
func isAnimatedWebP(data []byte) bool {
	if len(data) < 12 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WEBP" {
		return false
	}
	if len(data) >= 21 && string(data[12:16]) == "VP8X" {
		return data[20]&0x02 != 0
	}
	offset := 12
	for count := 0; count < 64 && offset+8 <= len(data); count++ {
		tag := string(data[offset : offset+4])
		size := int(binary.LittleEndian.Uint32(data[offset+4 : offset+8]))
		if tag == "ANIM" || tag == "ANMF" {
			return true
		}
		if size < 0 || offset+8+size > len(data) {
			return false
		}
		offset += 8 + size + (size % 2)
	}
	return false
}

// parseWebPHeaderDimensions parses canvas width and height from VP8X, VP8, or
// VP8L chunks without decoding pixel data (including animated WebP containers).
func parseWebPHeaderDimensions(head []byte) (int, int, bool) {
	if len(head) < 30 || string(head[0:4]) != "RIFF" || string(head[8:12]) != "WEBP" {
		return 0, 0, false
	}
	switch string(head[12:16]) {
	case "VP8X":
		w := (int(head[24]) | int(head[25])<<8 | int(head[26])<<16) + 1
		h := (int(head[27]) | int(head[28])<<8 | int(head[29])<<16) + 1
		return w, h, w > 0 && h > 0
	case "VP8 ":
		if len(head) >= 30 && head[23] == 0x9d && head[24] == 0x01 && head[25] == 0x2a {
			w := int(binary.LittleEndian.Uint16(head[26:28]) & 0x3fff)
			h := int(binary.LittleEndian.Uint16(head[28:30]) & 0x3fff)
			return w, h, w > 0 && h > 0
		}
	case "VP8L":
		if len(head) >= 25 && head[20] == 0x2f {
			bits := binary.LittleEndian.Uint32(head[21:25])
			w := int(bits&0x3fff) + 1
			h := int((bits>>14)&0x3fff) + 1
			return w, h, w > 0 && h > 0
		}
	}
	return 0, 0, false
}

// inlineImageOrientation reads only bounded container metadata (skipping pixel
// payloads) to return the EXIF Orientation value (1..8), or 0 when absent.
func inlineImageOrientation(data []byte, mediaType string) int {
	var offset int
	switch mediaType {
	case "image/jpeg":
		if len(data) < 2 || data[0] != 0xff || data[1] != 0xd8 {
			return 0
		}
		offset = 2
	case "image/png":
		if !bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")) {
			return 0
		}
		offset = 8
	case "image/webp":
		if len(data) < 12 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WEBP" {
			return 0
		}
		offset = 12
	default:
		return 0
	}

	for count := 0; count < 64 && offset+8 <= len(data); count++ {
		var exif bool
		var length, padding int
		switch mediaType {
		case "image/jpeg":
			if data[offset] != 0xff || data[offset+1] == 0xda || data[offset+1] == 0xd9 {
				return 0
			}
			if data[offset+1] == 0xff {
				offset++
				continue
			}
			// Standalone markers (RST0..RST7, SOI, EOI, TEM) carry no length field.
			marker := data[offset+1]
			if marker == 0x01 || (marker >= 0xd0 && marker <= 0xd8) {
				offset += 2
				continue
			}
			exif = marker == 0xe1
			length = int(binary.BigEndian.Uint16(data[offset+2:offset+4])) - 2
			offset += 4
		case "image/png":
			exif = string(data[offset+4:offset+8]) == "eXIf"
			length = int(binary.BigEndian.Uint32(data[offset : offset+4]))
			padding = 4 // CRC
			offset += 8
		case "image/webp":
			exif = string(data[offset:offset+4]) == "EXIF"
			length = int(binary.LittleEndian.Uint32(data[offset+4 : offset+8]))
			padding = length % 2
			offset += 8
		}
		if length < 0 || length > len(data)-offset {
			return 0
		}
		if exif && length <= maxInlineImageEXIFBytes {
			chunk := data[offset : offset+length]
			trimmed, found := bytes.CutPrefix(chunk, []byte("Exif\x00\x00"))
			if mediaType != "image/jpeg" || found {
				if orientation := parseTIFFOrientation(trimmed); orientation != 0 {
					return orientation
				}
			}
		}
		offset += length + padding
	}
	return 0
}

func parseTIFFOrientation(data []byte) int {
	if len(data) < 8 {
		return 0
	}
	var order binary.ByteOrder
	switch string(data[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 0
	}
	if order.Uint16(data[2:4]) != 42 {
		return 0
	}
	offset := int64(order.Uint32(data[4:8]))
	if offset < 8 || offset+2 > int64(len(data)) {
		return 0
	}
	count := int(order.Uint16(data[offset : offset+2]))
	entries := data[offset+2:]
	for i := 0; i < count && len(entries) >= 12; i, entries = i+1, entries[12:] {
		if order.Uint16(entries[:2]) == 0x0112 && order.Uint16(entries[2:4]) == 3 && order.Uint32(entries[4:8]) == 1 {
			if orientation := int(order.Uint16(entries[8:10])); orientation >= 1 && orientation <= 8 {
				return orientation
			}
		}
	}
	return 0
}

// applyEXIFOrientation materializes an EXIF-oriented copy into a concrete
// *image.NRGBA so x/image/draw.CatmullRom.Scale takes its fast concrete path
// instead of per-pixel interface boxing through At(), and checks ctx.Err()
// periodically so large rotated photos stay cancellable.
func applyEXIFOrientation(ctx context.Context, src image.Image, orientation int) (*image.NRGBA, error) {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	outW, outH := w, h
	if orientation >= 5 {
		outW, outH = h, w
	}
	dst := image.NewNRGBA(image.Rect(0, 0, outW, outH))
	nrgba, isNRGBA := src.(*image.NRGBA)
	ycbcr, isYCbCr := src.(*image.YCbCr)
	for y := range outH {
		if y&63 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		dstRowOff := y * dst.Stride
		for x := range outW {
			sx, sy := x, y
			switch orientation {
			case 2:
				sx = w - 1 - x
			case 3:
				sx, sy = w-1-x, h-1-y
			case 4:
				sy = h - 1 - y
			case 5:
				sx, sy = y, x
			case 6:
				sx, sy = y, h-1-x
			case 7:
				sx, sy = w-1-y, h-1-x
			case 8:
				sx, sy = w-1-y, x
			}
			dOff := dstRowOff + x*4
			switch {
			case isNRGBA:
				sOff := (b.Min.Y+sy-nrgba.Rect.Min.Y)*nrgba.Stride + (b.Min.X+sx-nrgba.Rect.Min.X)*4
				copy(dst.Pix[dOff:dOff+4], nrgba.Pix[sOff:sOff+4])
			case isYCbCr:
				r, g, bl := color.YCbCrToRGB(
					ycbcr.Y[ycbcr.YOffset(b.Min.X+sx, b.Min.Y+sy)],
					ycbcr.Cb[ycbcr.COffset(b.Min.X+sx, b.Min.Y+sy)],
					ycbcr.Cr[ycbcr.COffset(b.Min.X+sx, b.Min.Y+sy)],
				)
				dst.Pix[dOff], dst.Pix[dOff+1], dst.Pix[dOff+2], dst.Pix[dOff+3] = r, g, bl, 255
			default:
				c := color.NRGBAModel.Convert(src.At(b.Min.X+sx, b.Min.Y+sy)).(color.NRGBA)
				dst.Pix[dOff], dst.Pix[dOff+1], dst.Pix[dOff+2], dst.Pix[dOff+3] = c.R, c.G, c.B, c.A
			}
		}
	}
	return dst, nil
}

func imageHasTransparency(img image.Image) bool {
	if op, ok := img.(interface{ Opaque() bool }); ok {
		return !op.Opaque()
	}
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			_, _, _, a := img.At(x, y).RGBA()
			if a < 0xffff {
				return true
			}
		}
	}
	return false
}

func replaceImageExt(filename, ext string) string {
	curExt := path.Ext(filename)
	if curExt == "" {
		return filename + ext
	}
	return strings.TrimSuffix(filename, curExt) + ext
}

// downscaleInlineImage downscales a resized non-GIF, non-animated inline image
// to a 2x HiDPI pixel cap (2 * displayWidth) using Catmull-Rom resampling.
//
// Rules:
//   - Original (displayWidth <= 0), GIF, and animated images stay untouched.
//   - Never upscales (natural oriented width <= 2*displayWidth stays untouched).
//   - JPEG: EXIF-oriented, EXIF-stripped, re-encoded at quality 85.
//   - PNG: stays PNG.
//   - WebP: re-encoded as PNG if transparent, else JPEG quality 85 (updating
//     contentType and filename extension).
//   - If re-encoding fails or produces bytes >= len(raw), returns the original
//     bytes, contentType, and filename untouched.
//   - Returns ctx.Err() if cancelled while waiting for a decode slot or scaling.
func downscaleInlineImage(ctx context.Context, raw []byte, contentType, filename string, animated bool, displayWidth int) (data []byte, outType, outFilename string, err error) {
	if displayWidth <= 0 || animated || contentType == "image/gif" {
		return raw, contentType, filename, nil
	}
	if contentType != "image/jpeg" && contentType != "image/png" && contentType != "image/webp" {
		return raw, contentType, filename, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, "", "", err
	}
	maxWidth := displayWidth * 2
	meta := inspectDraftImage(raw, contentType)
	if meta.Animated || meta.Width <= 0 || meta.Height <= 0 || meta.Width <= maxWidth {
		return raw, contentType, filename, nil
	}
	if meta.Width > maxInlineImagePixels/meta.Height {
		return raw, contentType, filename, nil
	}

	select {
	case inlineDownscaleSem <- struct{}{}:
		defer func() { <-inlineDownscaleSem }()
	case <-ctx.Done():
		return nil, "", "", ctx.Err()
	}

	var decoded image.Image
	switch contentType {
	case "image/jpeg":
		decoded, err = jpeg.Decode(bytes.NewReader(raw))
	case "image/png":
		decoded, err = png.Decode(bytes.NewReader(raw))
	case "image/webp":
		decoded, err = webp.Decode(bytes.NewReader(raw))
	}
	if err != nil || decoded == nil {
		return raw, contentType, filename, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, "", "", err
	}

	var src image.Image = decoded
	if orient := inlineImageOrientation(raw, contentType); orient >= 2 && orient <= 8 {
		oriented, oerr := applyEXIFOrientation(ctx, decoded, orient)
		if oerr != nil {
			return nil, "", "", oerr
		}
		src = oriented
	}
	bounds := src.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	if srcW <= 0 || srcH <= 0 || srcW <= maxWidth || srcW > maxInlineImagePixels/srcH {
		return raw, contentType, filename, nil
	}

	targetW := maxWidth
	targetH := max(1, (srcH*targetW+srcW/2)/srcW)
	dst := image.NewNRGBA(image.Rect(0, 0, targetW, targetH))
	draw.CatmullRom.Scale(dst, dst.Bounds(), src, bounds, draw.Src, nil)
	if err := ctx.Err(); err != nil {
		return nil, "", "", err
	}

	var buf bytes.Buffer
	outType = contentType
	outFilename = filename
	switch contentType {
	case "image/jpeg":
		err = jpeg.Encode(&buf, dst, &jpeg.Options{Quality: inlineImageJPEGQuality})
	case "image/png":
		err = png.Encode(&buf, dst)
	case "image/webp":
		if imageHasTransparency(decoded) {
			outType = "image/png"
			outFilename = replaceImageExt(filename, ".png")
			err = png.Encode(&buf, dst)
		} else {
			outType = "image/jpeg"
			outFilename = replaceImageExt(filename, ".jpg")
			err = jpeg.Encode(&buf, dst, &jpeg.Options{Quality: inlineImageJPEGQuality})
		}
	}
	if err != nil || buf.Len() == 0 || buf.Len() >= len(raw) {
		return raw, contentType, filename, nil
	}
	return buf.Bytes(), outType, outFilename, nil
}

// parseInlineImageWidth extracts a bounded positive pixel width from an <img>
// element's HTML width attribute or inline style="...width: Npx..." declaration.
// Percentages, non-pixel units, negative/zero, and out-of-range values are
// ignored and return (0, false) (meaning Original).
func parseInlineImageWidth(n *html.Node) (int, bool) {
	if rawAttr := strings.TrimSpace(htmlAttr(n, "width")); rawAttr != "" {
		if w, ok := parseHTMLWidthAttr(rawAttr); ok {
			return w, true
		}
	}
	if styleAttr := strings.TrimSpace(htmlAttr(n, "style")); styleAttr != "" {
		if w, ok := parseStylePixelWidth(styleAttr); ok {
			return w, true
		}
	}
	return 0, false
}

func parseHTMLWidthAttr(raw string) (int, bool) {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && strings.EqualFold(s[len(s)-2:], "px") {
		s = strings.TrimSpace(s[:len(s)-2])
	}
	if s == "" {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	w, err := strconv.Atoi(s)
	if err != nil || w < minInlineImageWidth || w > maxInlineImageWidth {
		return 0, false
	}
	return w, true
}

func parseStylePixelWidth(style string) (int, bool) {
	var (
		found int
		has   bool
	)
	for decl := range strings.SplitSeq(style, ";") {
		colon := strings.IndexByte(decl, ':')
		if colon < 0 {
			continue
		}
		prop := strings.TrimSpace(decl[:colon])
		if !strings.EqualFold(prop, "width") {
			continue
		}
		val := strings.TrimSpace(decl[colon+1:])
		if len(val) >= len("!important") && strings.EqualFold(val[len(val)-len("!important"):], "!important") {
			val = strings.TrimSpace(val[:len(val)-len("!important")])
		}
		if w, ok := parseCSSPixels(val); ok {
			found, has = w, true
		} else {
			// A later width declaration such as width:100% or width:auto overrides
			// any earlier fixed pixel width in the same style attribute.
			found, has = 0, false
		}
	}
	return found, has
}

func parseCSSPixels(val string) (int, bool) {
	if len(val) < 3 || !strings.EqualFold(val[len(val)-2:], "px") {
		return 0, false
	}
	numStr := strings.TrimSpace(val[:len(val)-2])
	if numStr == "" || strings.HasPrefix(numStr, "+") || strings.HasPrefix(numStr, "-") {
		return 0, false
	}
	dotSeen := false
	digitSeen := false
	for i := 0; i < len(numStr); i++ {
		c := numStr[i]
		switch {
		case c >= '0' && c <= '9':
			digitSeen = true
		case c == '.' && !dotSeen:
			dotSeen = true
		default:
			return 0, false
		}
	}
	if !digitSeen {
		return 0, false
	}
	f, err := strconv.ParseFloat(numStr, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	w := int(math.Round(f))
	if w < minInlineImageWidth || w > maxInlineImageWidth {
		return 0, false
	}
	return w, true
}

// inlineImageStyleForWidth returns the Outlook-safe inline CSS for an outgoing
// or IMAP-synced inline image. When width is 0 (Original), width is omitted.
func inlineImageStyleForWidth(width int) string {
	if width >= minInlineImageWidth && width <= maxInlineImageWidth {
		return fmt.Sprintf("display:block;width:%dpx;max-width:100%%;height:auto;margin:0 0 12px", width)
	}
	return composeImageStyle
}

// inlineImageWidthTargets inspects composer HTML and returns the effective
// display width (in CSS pixels) required for each referenced inline image URL
// in allowedURLs. When an image is referenced multiple times, the largest
// required width wins, and any Original (unconstrained) reference wins over
// resized references (returning 0 for Original).
func inlineImageWidthTargets(rawHTML string, allowedURLs map[string]bool) map[string]int {
	if len(allowedURLs) == 0 || strings.TrimSpace(rawHTML) == "" {
		return nil
	}
	bodyCtx := &html.Node{Type: html.ElementNode, Data: "body", DataAtom: atom.Body}
	nodes, err := html.ParseFragment(strings.NewReader(rawHTML), bodyCtx)
	if err != nil {
		return nil
	}
	targets := map[string]int{}
	originals := map[string]bool{}
	var walk func(n *html.Node, depth int)
	walk = func(n *html.Node, depth int) {
		if n.Type != html.ElementNode || depth >= composeMaxDepth || n.Namespace != "" {
			return
		}
		if n.DataAtom == atom.Img {
			src := strings.TrimSpace(htmlAttr(n, "src"))
			if allowedURLs[src] {
				if w, ok := parseInlineImageWidth(n); ok {
					if !originals[src] && w > targets[src] {
						targets[src] = w
					}
				} else {
					originals[src] = true
					targets[src] = 0
				}
			}
			return
		}
		if composeDropped[n.DataAtom] {
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c, depth+1)
		}
	}
	for _, n := range nodes {
		walk(n, 0)
	}
	return targets
}
