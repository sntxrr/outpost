package mail

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
	"time"

	vpxwebp "github.com/gen2brain/vpx/webp"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

func makeNoisyNRGBA(w, h int, withAlpha bool) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	var state uint32 = 0x12345678
	for y := range h {
		for x := range w {
			state = state*1664525 + 1013904223
			r := uint8((state >> 24) ^ uint32(x*3))
			g := uint8((state >> 16) ^ uint32(y*5))
			b := uint8((state >> 8) ^ uint32(x+y))
			a := uint8(255)
			if withAlpha && x < w/4 && y < h/4 {
				a = 128
			}
			img.SetNRGBA(x, y, color.NRGBA{R: r, G: g, B: b, A: a})
		}
	}
	return img
}

func makeTestPNG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	return buf.Bytes()
}

func makeTestAPNG(t *testing.T, w, h int, numFrames uint32) []byte {
	t.Helper()
	base := makeTestPNG(t, image.NewNRGBA(image.Rect(0, 0, w, h)))
	// Insert acTL chunk immediately after IHDR (8-byte sig + 25-byte IHDR = 33).
	var payload [8]byte
	binary.BigEndian.PutUint32(payload[0:4], numFrames)
	binary.BigEndian.PutUint32(payload[4:8], 0)
	var chunk bytes.Buffer
	_ = binary.Write(&chunk, binary.BigEndian, uint32(len(payload)))
	chunk.WriteString("acTL")
	chunk.Write(payload[:])
	crc := crc32.ChecksumIEEE(append([]byte("acTL"), payload[:]...))
	_ = binary.Write(&chunk, binary.BigEndian, crc)

	var out bytes.Buffer
	out.Write(base[:33])
	out.Write(chunk.Bytes())
	out.Write(base[33:])
	return out.Bytes()
}

func makeTestJPEGWithEXIF(t *testing.T, img image.Image, quality int, orientation uint16, secret string) []byte {
	t.Helper()
	var original bytes.Buffer
	if err := jpeg.Encode(&original, img, &jpeg.Options{Quality: quality}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	if orientation == 0 && secret == "" {
		return original.Bytes()
	}
	if orientation == 0 {
		orientation = 1
	}
	exif := []byte("Exif\x00\x00II\x2a\x00\x08\x00\x00\x00\x01\x00\x12\x01\x03\x00\x01\x00\x00\x00")
	exif = binary.LittleEndian.AppendUint16(exif, orientation)
	exif = append(exif, 0, 0, 0, 0, 0, 0)
	exif = append(exif, []byte(secret)...)
	app1 := binary.BigEndian.AppendUint16([]byte{0xff, 0xe1}, uint16(len(exif)+2))
	raw := original.Bytes()
	out := make([]byte, 0, len(raw)+len(app1)+len(exif))
	out = append(out, raw[:2]...)
	out = append(out, app1...)
	out = append(out, exif...)
	out = append(out, raw[2:]...)
	return out
}

func makeTestGIF(t *testing.T, w, h, frames int) []byte {
	t.Helper()
	pal := color.Palette{color.Black, color.White, color.RGBA{R: 255, A: 255}}
	g := &gif.GIF{}
	for i := range frames {
		frame := image.NewPaletted(image.Rect(0, 0, w, h), pal)
		frame.SetColorIndex(i%w, 0, uint8(i%len(pal)))
		g.Image = append(g.Image, frame)
		g.Delay = append(g.Delay, 10)
	}
	var buf bytes.Buffer
	if err := gif.EncodeAll(&buf, g); err != nil {
		t.Fatalf("gif.EncodeAll: %v", err)
	}
	return buf.Bytes()
}

func makeTestWebP(t *testing.T, img image.Image, lossless bool) []byte {
	t.Helper()
	var buf bytes.Buffer
	opts := vpxwebp.EncodeOptions{Quality: 95, Lossless: lossless, Method: 1, Threads: 1}
	if err := vpxwebp.Encode(&buf, img, opts); err != nil {
		t.Fatalf("webp.Encode: %v", err)
	}
	return buf.Bytes()
}

func makeTestAnimatedWebPHeader(w, h int) []byte {
	// Minimal valid RIFF/WEBP with VP8X chunk having animation bit (0x02) set.
	buf := make([]byte, 30)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], uint32(len(buf)-8))
	copy(buf[8:12], "WEBP")
	copy(buf[12:16], "VP8X")
	binary.LittleEndian.PutUint32(buf[16:20], 10)
	buf[20] = 0x02 // Animation flag
	wm1 := uint32(w - 1)
	hm1 := uint32(h - 1)
	buf[24], buf[25], buf[26] = byte(wm1), byte(wm1>>8), byte(wm1>>16)
	buf[27], buf[28], buf[29] = byte(hm1), byte(hm1>>8), byte(hm1>>16)
	return buf
}

func TestInspectDraftImageDimensionsEXIFAndAnimation(t *testing.T) {
	t.Parallel()

	staticPNG := makeTestPNG(t, makeNoisyNRGBA(320, 200, false))
	if got := inspectDraftImage(staticPNG, "image/png"); got != (inlineImageMeta{Width: 320, Height: 200, Animated: false}) {
		t.Errorf("static PNG meta = %+v, want 320x200 static", got)
	}

	apng2 := makeTestAPNG(t, 120, 80, 2)
	if got := inspectDraftImage(apng2, "image/png"); got != (inlineImageMeta{Width: 120, Height: 80, Animated: true}) {
		t.Errorf("APNG (2 frames) meta = %+v, want 120x80 animated", got)
	}
	apng1 := makeTestAPNG(t, 120, 80, 1)
	if got := inspectDraftImage(apng1, "image/png"); got != (inlineImageMeta{Width: 120, Height: 80, Animated: false}) {
		t.Errorf("APNG (1 frame) meta = %+v, want 120x80 static", got)
	}

	// Stored 400x200 JPEG with EXIF Orientation=6 (90° CW) displays as 200x400.
	rotatedJPEG := makeTestJPEGWithEXIF(t, makeNoisyNRGBA(400, 200, false), 85, 6, "GPS:secret")
	if got := inspectDraftImage(rotatedJPEG, "image/jpeg"); got != (inlineImageMeta{Width: 200, Height: 400, Animated: false}) {
		t.Errorf("rotated JPEG meta = %+v, want 200x400 static", got)
	}

	staticGIF := makeTestGIF(t, 64, 48, 1)
	if got := inspectDraftImage(staticGIF, "image/gif"); got != (inlineImageMeta{Width: 64, Height: 48, Animated: false}) {
		t.Errorf("static GIF meta = %+v, want 64x48 static", got)
	}
	animGIF := makeTestGIF(t, 64, 48, 3)
	if got := inspectDraftImage(animGIF, "image/gif"); got != (inlineImageMeta{Width: 64, Height: 48, Animated: true}) {
		t.Errorf("animated GIF meta = %+v, want 64x48 animated", got)
	}

	staticWebP := makeTestWebP(t, makeNoisyNRGBA(250, 150, false), false)
	if got := inspectDraftImage(staticWebP, "image/webp"); got != (inlineImageMeta{Width: 250, Height: 150, Animated: false}) {
		t.Errorf("static WebP meta = %+v, want 250x150 static", got)
	}
	animWebP := makeTestAnimatedWebPHeader(512, 288)
	if got := inspectDraftImage(animWebP, "image/webp"); got != (inlineImageMeta{Width: 512, Height: 288, Animated: true}) {
		t.Errorf("animated WebP meta = %+v, want 512x288 animated", got)
	}
}

func TestDownscaleInlineImageFormatsEXIFAndBounds(t *testing.T) {
	t.Parallel()

	t.Run("JPEG EXIF oriented, stripped, quality 85, 2x HiDPI", func(t *testing.T) {
		t.Parallel()
		// Raw 1600x1200 with EXIF Orientation=6 -> upright 1200x1600.
		// Display width 240 -> 2x HiDPI cap = 480x640.
		raw := makeTestJPEGWithEXIF(t, makeNoisyNRGBA(1600, 1200, false), 95, 6, "PRIVATE-EXIF-MARKER")
		got, outType, outName, err := downscaleInlineImage(t.Context(), raw, "image/jpeg", "photo.jpg", false, 240)
		if err != nil {
			t.Fatalf("downscaleInlineImage: %v", err)
		}
		if outType != "image/jpeg" || outName != "photo.jpg" {
			t.Fatalf("got (%s, %s), want (image/jpeg, photo.jpg)", outType, outName)
		}
		if len(got) >= len(raw) {
			t.Fatalf("downscaled JPEG len=%d not smaller than raw len=%d", len(got), len(raw))
		}
		if bytes.Contains(got, []byte("PRIVATE-EXIF-MARKER")) || bytes.Contains(got, []byte("Exif\x00\x00")) {
			t.Fatal("downscaled JPEG still contains EXIF metadata")
		}
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(got))
		if err != nil {
			t.Fatalf("jpeg.DecodeConfig: %v", err)
		}
		if cfg.Width != 480 || cfg.Height != 640 {
			t.Fatalf("downscaled JPEG dims = %dx%d, want 480x640 (oriented upright)", cfg.Width, cfg.Height)
		}
		if orient := inlineImageOrientation(got, "image/jpeg"); orient != 0 {
			t.Fatalf("downscaled JPEG orientation = %d, want 0 (stripped)", orient)
		}
	})

	t.Run("PNG stays PNG and preserves alpha", func(t *testing.T) {
		t.Parallel()
		raw := makeTestPNG(t, makeNoisyNRGBA(1200, 800, true))
		got, outType, outName, err := downscaleInlineImage(t.Context(), raw, "image/png", "diagram.png", false, 240)
		if err != nil {
			t.Fatalf("downscaleInlineImage: %v", err)
		}
		if outType != "image/png" || outName != "diagram.png" {
			t.Fatalf("got (%s, %s), want (image/png, diagram.png)", outType, outName)
		}
		if len(got) >= len(raw) {
			t.Fatalf("downscaled PNG len=%d not smaller than raw len=%d", len(got), len(raw))
		}
		img, err := png.Decode(bytes.NewReader(got))
		if err != nil {
			t.Fatalf("png.Decode: %v", err)
		}
		if b := img.Bounds(); b.Dx() != 480 || b.Dy() != 320 {
			t.Fatalf("downscaled PNG dims = %dx%d, want 480x320", b.Dx(), b.Dy())
		}
		if !imageHasTransparency(img) {
			t.Fatal("downscaled PNG lost alpha transparency")
		}
	})

	t.Run("Opaque WebP converts to JPEG q85", func(t *testing.T) {
		t.Parallel()
		raw := makeTestWebP(t, makeNoisyNRGBA(1200, 900, false), true)
		got, outType, outName, err := downscaleInlineImage(t.Context(), raw, "image/webp", "shot.webp", false, 240)
		if err != nil {
			t.Fatalf("downscaleInlineImage: %v", err)
		}
		if outType != "image/jpeg" || outName != "shot.jpg" {
			t.Fatalf("got (%s, %s), want (image/jpeg, shot.jpg)", outType, outName)
		}
		if len(got) >= len(raw) {
			t.Fatalf("converted JPEG len=%d not smaller than raw WebP len=%d", len(got), len(raw))
		}
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(got))
		if err != nil {
			t.Fatalf("jpeg.DecodeConfig: %v", err)
		}
		if cfg.Width != 480 || cfg.Height != 360 {
			t.Fatalf("converted JPEG dims = %dx%d, want 480x360", cfg.Width, cfg.Height)
		}
	})

	t.Run("Transparent WebP converts to PNG", func(t *testing.T) {
		t.Parallel()
		raw := makeTestWebP(t, makeNoisyNRGBA(1200, 900, true), true)
		got, outType, outName, err := downscaleInlineImage(t.Context(), raw, "image/webp", "badge.webp", false, 200)
		if err != nil {
			t.Fatalf("downscaleInlineImage: %v", err)
		}
		if outType != "image/png" || outName != "badge.png" {
			t.Fatalf("got (%s, %s), want (image/png, badge.png)", outType, outName)
		}
		if len(got) >= len(raw) {
			t.Fatalf("converted PNG len=%d not smaller than raw WebP len=%d", len(got), len(raw))
		}
		img, err := png.Decode(bytes.NewReader(got))
		if err != nil {
			t.Fatalf("png.Decode: %v", err)
		}
		if b := img.Bounds(); b.Dx() != 400 || b.Dy() != 300 {
			t.Fatalf("converted PNG dims = %dx%d, want 400x300", b.Dx(), b.Dy())
		}
		if !imageHasTransparency(img) {
			t.Fatal("converted PNG lost WebP transparency")
		}
	})

	t.Run("Never upscales, GIF untouched, Original untouched", func(t *testing.T) {
		t.Parallel()
		small := makeTestPNG(t, makeNoisyNRGBA(400, 300, false))
		got, outType, _, err := downscaleInlineImage(t.Context(), small, "image/png", "small.png", false, 480)
		if err != nil || !bytes.Equal(got, small) || outType != "image/png" {
			t.Fatalf("small image (400px <= 2x480) should stay untouched: err=%v", err)
		}

		large := makeTestPNG(t, makeNoisyNRGBA(1200, 800, false))
		gotOrig, _, _, err := downscaleInlineImage(t.Context(), large, "image/png", "orig.png", false, 0)
		if err != nil || !bytes.Equal(gotOrig, large) {
			t.Fatalf("Original (displayWidth=0) should stay untouched: err=%v", err)
		}

		animGIF := makeTestGIF(t, 1200, 800, 2)
		gotGIF, outType, _, err := downscaleInlineImage(t.Context(), animGIF, "image/gif", "party.gif", true, 240)
		if err != nil || !bytes.Equal(gotGIF, animGIF) || outType != "image/gif" {
			t.Fatalf("GIF should stay untouched: err=%v", err)
		}
		staticGIF := makeTestGIF(t, 1200, 800, 1)
		gotStaticGIF, _, _, err := downscaleInlineImage(t.Context(), staticGIF, "image/gif", "still.gif", false, 240)
		if err != nil || !bytes.Equal(gotStaticGIF, staticGIF) {
			t.Fatalf("static GIF should stay untouched: err=%v", err)
		}
	})

	t.Run("Keeps original when re-encoded is larger", func(t *testing.T) {
		t.Parallel()
		// Low-quality JPEG (quality=10) with high-frequency noise re-encoded at
		// quality=85 at ~90% width produces a larger file -> original must be kept.
		raw := makeTestJPEGWithEXIF(t, makeNoisyNRGBA(1000, 800, false), 10, 0, "")
		got, outType, outName, err := downscaleInlineImage(t.Context(), raw, "image/jpeg", "tiny.jpg", false, 480)
		if err != nil || !bytes.Equal(got, raw) || outType != "image/jpeg" || outName != "tiny.jpg" {
			t.Fatalf("expected original kept (raw=%d, got=%d, err=%v)", len(raw), len(got), err)
		}
	})
}

func TestInlineImageWidthSanitizationAndOutlookCSS(t *testing.T) {
	t.Parallel()

	pngData := makeTestPNG(t, makeNoisyNRGBA(800, 600, false))
	u1 := "/api/v1/mail/drafts/drf_1/attachments/att_1"
	u2 := "/api/v1/mail/drafts/drf_1/attachments/att_2"
	u3 := "/api/v1/mail/drafts/drf_1/attachments/att_3"
	u4 := "/api/v1/mail/drafts/drf_1/attachments/att_4"

	rawHTML := `<p>Images:</p>` +
		`<img src="` + u1 + `" alt="Resized" width="480">` +
		`<img src="` + u2 + `" alt="Custom style" style="width: 375px; height: auto">` +
		`<img src="` + u3 + `" alt="Original">` +
		`<img src="` + u4 + `" alt="Invalid width" width="50%" style="width: 99999px; max-width: 300px">`

	msg := OutgoingMessage{
		From:    MailAddress{Name: "Alice", Address: "alice@example.test"},
		To:      []MailAddress{{Address: "bob@example.test"}},
		Subject: "Inline image widths",
		HTML:    rawHTML,
		Date:    time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC),
		Inline: []OutgoingPart{
			{Source: u1, Filename: "a.png", ContentType: "image/png", Data: pngData},
			{Source: u2, Filename: "b.png", ContentType: "image/png", Data: pngData},
			{Source: u3, Filename: "c.png", ContentType: "image/png", Data: pngData},
			{Source: u4, Filename: "d.png", ContentType: "image/png", Data: pngData},
		},
	}

	for name, build := range map[string]func(OutgoingMessage) (BuiltMessage, error){
		"BuildMessage":      BuildMessage,
		"BuildDraftMessage": BuildDraftMessage,
	} {
		t.Run(name, func(t *testing.T) {
			built, err := build(msg)
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			htmlStr := htmlPart(t, built.Raw)
			doc, err := html.Parse(strings.NewReader(htmlStr))
			if err != nil {
				t.Fatalf("html.Parse: %v", err)
			}
			var imgs []*html.Node
			var walk func(*html.Node)
			walk = func(n *html.Node) {
				if n.Type == html.ElementNode && n.DataAtom == atom.Img {
					imgs = append(imgs, n)
				}
				for c := n.FirstChild; c != nil; c = c.NextSibling {
					walk(c)
				}
			}
			walk(doc)
			if len(imgs) != 4 {
				t.Fatalf("found %d <img> nodes, want 4 in %s", len(imgs), htmlStr)
			}
			// 1. width="480"
			if w := htmlAttr(imgs[0], "width"); w != "480" {
				t.Errorf("img[0] width = %q, want 480", w)
			}
			if st := htmlAttr(imgs[0], "style"); st != "display:block;width:480px;max-width:100%;height:auto;margin:0 0 12px" {
				t.Errorf("img[0] style = %q", st)
			}
			// 2. style="width: 375px"
			if w := htmlAttr(imgs[1], "width"); w != "375" {
				t.Errorf("img[1] width = %q, want 375", w)
			}
			if st := htmlAttr(imgs[1], "style"); st != "display:block;width:375px;max-width:100%;height:auto;margin:0 0 12px" {
				t.Errorf("img[1] style = %q", st)
			}
			// 3. Original -> no width attr, no width in style
			if htmlHasAttr(imgs[2], "width") {
				t.Errorf("img[2] Original should omit width attr, got %q", htmlAttr(imgs[2], "width"))
			}
			if st := htmlAttr(imgs[2], "style"); st != composeImageStyle {
				t.Errorf("img[2] style = %q, want %q", st, composeImageStyle)
			}
			// 4. Out-of-range / percentage width -> omitted (treated as Original)
			if htmlHasAttr(imgs[3], "width") {
				t.Errorf("img[3] invalid width should omit width attr, got %q", htmlAttr(imgs[3], "width"))
			}
			if st := htmlAttr(imgs[3], "style"); st != composeImageStyle {
				t.Errorf("img[3] style = %q, want %q", st, composeImageStyle)
			}
		})
	}
}

func TestInlineImageMultiReferenceDeduplication(t *testing.T) {
	t.Parallel()
	uA := "/api/v1/mail/drafts/drf_1/attachments/att_a"
	uB := "/api/v1/mail/drafts/drf_1/attachments/att_b"
	uC := "/api/v1/mail/drafts/drf_1/attachments/att_c"
	allowed := map[string]bool{uA: true, uB: true, uC: true}

	rawHTML := `<p>Multi-ref:</p>` +
		`<img src="` + uA + `" width="240">` +
		`<img src="` + uA + `" width="640">` +
		`<img src="` + uA + `" width="480">` +
		`<img src="` + uB + `" width="240">` +
		`<img src="` + uB + `">` +
		`<img src="` + uB + `" width="640">` +
		`<img src="` + uC + `" style="width: 310px">` +
		`<script><img src="` + uC + `"></script>`

	targets := inlineImageWidthTargets(rawHTML, allowed)
	if targets[uA] != 640 {
		t.Errorf("targets[uA] = %d, want 640 (largest cap)", targets[uA])
	}
	if targets[uB] != 0 {
		t.Errorf("targets[uB] = %d, want 0 (Original wins)", targets[uB])
	}
	if targets[uC] != 310 {
		t.Errorf("targets[uC] = %d, want 310 (script ignored)", targets[uC])
	}
}

func TestComposeEditorHTMLWithImagesRemoteImport(t *testing.T) {
	t.Parallel()
	cidMap := map[string]string{
		"img1@example.test": "/api/v1/mail/drafts/drf_1/attachments/att_1",
		"img2@example.test": "/api/v1/mail/drafts/drf_1/attachments/att_2",
		"img3@example.test": "/api/v1/mail/drafts/drf_1/attachments/att_3",
	}
	rawHTML := `<p>Hello</p>` +
		`<img src="cid:IMG1@example.test" alt="Chart" width="375">` +
		`<img src="cid:img2@example.test" alt="Wide" style="display:block; width: 512px; max-width: 100%">` +
		`<img src="cid:img3@example.test" alt="Percent" width="80%" style="width: 100%">` +
		`<img src="https://tracker.example.test/pixel.png" alt="tracker">` +
		`<img src="http://insecure.example.test/a.jpg">` +
		`<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">` +
		`<img src="cid:unknown@example.test" alt="missing">`

	got := composeEditorHTMLWithImages(rawHTML, func(src string) (string, bool) {
		key, ok := parseCIDRef(src)
		if !ok {
			return "", false
		}
		u, found := cidMap[key]
		return u, found
	})

	for _, want := range []string{
		`src="/api/v1/mail/drafts/drf_1/attachments/att_1"`,
		`alt="Chart"`,
		`width="375"`,
		`src="/api/v1/mail/drafts/drf_1/attachments/att_2"`,
		`alt="Wide"`,
		`width="512"`,
		`src="/api/v1/mail/drafts/drf_1/attachments/att_3"`,
		`alt="Percent"`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("cleaned editor HTML missing %q:\n%s", want, got)
		}
	}
	for _, forbid := range []string{
		"tracker.example.test",
		"insecure.example.test",
		"data:image/svg",
		"unknown@example.test",
		`width="80%"`,
		`width="100%"`,
	} {
		if strings.Contains(got, forbid) {
			t.Errorf("cleaned editor HTML leaked %q:\n%s", forbid, got)
		}
	}
}
