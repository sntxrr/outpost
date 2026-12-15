package drive_test

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func itemMetadataPath(id string) string { return driveItemsPath + "/" + id + "/metadata" }
func itemContentPath(id string) string  { return driveItemsPath + "/" + id + "/content" }

func TestDrivePDFAndMediaPreviews(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)

	for _, tc := range []struct {
		name, handler, contentType string
		data                       []byte
	}{
		{"report.bin", "pdf", "application/pdf", []byte("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")},
		{"seek.mp3", "audio", "audio/mpeg", previewFixture(t, "seek.mp3")},
		{"seek.webm", "video", "video/webm", previewFixture(t, "seek.webm")},
		{"legacy.avi", "video", "video/x-msvideo", []byte("RIFF\x04\x00\x00\x00AVI ")},
		{"theora.ogv", "video", "video/ogg", append(append([]byte("OggS"), make([]byte, 23)...), []byte("\x80theora")...)},
		{"modern.mp4", "video", "video/mp4", []byte("\x00\x00\x00\x14ftypiso6\x00\x00\x00\x00av01")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			item := seedPreviewBytes(t, f, tc.name, tc.data)
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			type previewResponse struct {
				Handler string
				ETag    string
				Audio   struct {
					Title, Artist, Album string
					CoverArt             struct {
						MediaType string `json:"media_type"`
						Data      []byte
					} `json:"cover_art"`
				}
			}
			meta := apiclient.Decode[previewResponse](t, raw)
			if meta.Handler != tc.handler || meta.ETag == "" || meta.ETag != res.Header.Get("ETag") {
				t.Fatalf("unexpected preview metadata: %s", raw)
			}
			if tc.handler == "audio" {
				audio := meta.Audio
				if audio.Title != "Blue Tone" || audio.Artist != "Outpost Test" || audio.Album != "Preview Samples" ||
					audio.CoverArt.MediaType != "image/png" {
					t.Fatalf("unexpected audio tags: %+v", audio)
				}
				cfg, err := png.DecodeConfig(bytes.NewReader(audio.CoverArt.Data))
				if err != nil || cfg.Width != 32 || cfg.Height != 32 {
					t.Fatalf("embedded artwork is not the fixture PNG: %+v, %v", cfg, err)
				}
			}

			path := itemContentPath(item.ID)
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodHead, path, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			if res.Header.Get("Content-Type") != tc.contentType || res.Header.Get("ETag") != meta.ETag ||
				res.Header.Get("Accept-Ranges") != "bytes" || res.Header.Get("X-Content-Type-Options") != "nosniff" ||
				res.ContentLength != int64(len(tc.data)) || len(raw) != 0 {
				t.Fatalf("invalid preview headers: %v", res.Header)
			}
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, path+"?version="+url.QueryEscape(meta.ETag), nil, f.AliceCookie,
				map[string]string{"Range": "bytes=4-7", "If-Range": meta.ETag})
			apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
			if !bytes.Equal(raw, tc.data[4:8]) || res.Header.Get("ETag") != meta.ETag ||
				res.Header.Get("Content-Range") != fmt.Sprintf("bytes 4-7/%d", len(tc.data)) {
				t.Fatalf("unexpected preview range: %q, %v", raw, res.Header)
			}
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie,
				map[string]string{"Range": "bytes=4-7", "If-Range": `"stale"`})
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			if !bytes.Equal(raw, tc.data) {
				t.Fatal("stale If-Range did not return full bytes")
			}
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, path+"?version=%22stale%22", nil, f.AliceCookie,
				map[string]string{"Range": "bytes=4-7"})
			apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")

			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, map[string]string{"Range": "bytes=999999-"})
			apiclient.AssertStatus(t, res, raw, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")
			if res.Header.Get("ETag") != meta.ETag || res.Header.Get("Content-Range") != fmt.Sprintf("bytes */%d", len(tc.data)) {
				t.Fatalf("invalid unsatisfiable range headers: %v", res.Header)
			}
		})
	}
}

func previewFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "previews", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestDriveAudioPreviewTagsAcrossContainers(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	chunk := func(name string, data []byte) []byte {
		out := binary.LittleEndian.AppendUint32([]byte(name), uint32(len(data)))
		out = append(out, data...)
		if len(data)%2 != 0 {
			out = append(out, 0)
		}
		return out
	}
	wav := func(metadata []byte) []byte {
		// Mono 8 kHz, 8-bit PCM. The metadata follows more than 2 MiB of audio.
		format := []byte{1, 0, 1, 0, 0x40, 0x1f, 0, 0, 0x40, 0x1f, 0, 0, 1, 0, 8, 0}
		body := append([]byte("WAVE"), chunk("fmt ", format)...)
		body = append(body, chunk("data", bytes.Repeat([]byte{128}, 3<<20))...)
		return chunk("RIFF", append(body, metadata...))
	}
	info := []byte("INFO")
	for _, field := range [][2]string{{"INAM", "Fixture track"}, {"IART", "Fixture artist"}, {"IPRD", "Fixture album"}} {
		info = append(info, chunk(field[0], []byte(field[1]+"\x00"))...)
	}
	mp3 := previewFixture(t, "seek.mp3")
	tagSize := int(mp3[6])<<21 | int(mp3[7])<<14 | int(mp3[8])<<7 | int(mp3[9])

	for _, tc := range []struct {
		name, mimeType, title, artist, album string
		data                                 []byte
		cover                                bool
	}{
		{"tags.flac", "audio/flac", "Fixture track", "Fixture artist", "Fixture album", previewFixture(t, "tags.flac"), true},
		{"tags.opus", "audio/ogg", "Fixture track", "Fixture artist", "Fixture album", previewFixture(t, "tags.opus"), true},
		{"tags.m4a", "audio/mp4", "Fixture track", "Fixture artist", "Fixture album", previewFixture(t, "tags.m4a"), true},
		{"info-tail.wav", "audio/wav", "Fixture track", "Fixture artist", "Fixture album", wav(chunk("LIST", info)), false},
		{"id3-tail.wav", "audio/wav", "Blue Tone", "Outpost Test", "Preview Samples", wav(chunk("id3 ", mp3[:10+tagSize])), true},
		{"sample.aac", "audio/aac", "", "", "", previewFixture(t, "sample.aac"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			item := seedPreviewBytes(t, f, tc.name, tc.data)
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			meta := apiclient.Decode[drive.PreviewMetadata](t, raw)
			if meta.Handler != "audio" || meta.MediaType != tc.mimeType {
				t.Fatalf("unexpected media classification: %s, %s", meta.Handler, meta.MediaType)
			}
			audio := meta.Audio
			if tc.title == "" {
				if audio != nil {
					t.Fatal("untagged audio reported metadata")
				}
				return
			}
			if audio == nil || audio.Title != tc.title || audio.Artist != tc.artist || audio.Album != tc.album {
				t.Fatalf("unexpected title, artist, and album for %s", tc.name)
			}
			if (audio.CoverArt != nil) != tc.cover {
				t.Fatalf("cover art presence = %t, want %t", audio.CoverArt != nil, tc.cover)
			}
			if tc.cover {
				cfg, err := png.DecodeConfig(bytes.NewReader(audio.CoverArt.Data))
				if err != nil || cfg.Width != 32 || cfg.Height != 32 {
					t.Fatalf("embedded artwork is not the fixture PNG: %+v, %v", cfg, err)
				}
			}
		})
	}
}

func TestDriveS3MediaPreviewRangesStayOnTheInspectedVersion(t *testing.T) {
	t.Parallel()
	const bucket = "media-preview"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	data := previewFixture(t, "seek.webm")
	now := time.Now().UTC()
	s3.Put(bucket, "ws/seek.webm", data, now)
	m4a := previewFixture(t, "tags.m4a")
	moovStart := bytes.Index(m4a, []byte("moov")) - 4
	if moovStart < 0 {
		t.Fatal("M4A fixture lacks a movie box")
	}
	padding := make([]byte, 64<<10)
	binary.BigEndian.PutUint32(padding, uint32(len(padding)))
	copy(padding[4:], "free")
	paddedM4A := append(append(append([]byte(nil), m4a[:moovStart]...), padding...), m4a[moovStart:]...)
	s3.Put(bucket, "ws/tags.m4a", paddedM4A, now)
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "ws")
	items := listDrive(t, f.TI, f.AliceCookie, "").Items
	item := driveItemNamed(t, items, "seek.webm")

	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	meta := apiclient.Decode[drive.PreviewMetadata](t, raw)
	if meta.Handler != "video" || meta.MediaType != "video/webm" || meta.ETag == "" {
		t.Fatalf("unexpected S3 preview metadata: %+v", meta)
	}
	s3.ResetStats()
	path := itemContentPath(item.ID) + "?version=" + url.QueryEscape(meta.ETag)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, map[string]string{"Range": "bytes=18000-18031"})
	apiclient.AssertStatus(t, res, raw, http.StatusPartialContent, "")
	if !bytes.Equal(raw, data[18000:18032]) || res.Header.Get("ETag") != meta.ETag {
		t.Fatalf("unexpected S3 bytes or validator: %x, %v", raw, res.Header)
	}
	ranges := s3.RangeHeaders()
	if len(ranges) != 2 || ranges[0] != "bytes=0-8191" || ranges[1] != "bytes=18000-18031" {
		t.Fatalf("expected a bounded sniff and exact S3 seek range, got %v", ranges)
	}

	s3.Put(bucket, "ws/seek.webm", append(data, 0), now.Add(time.Second))
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, map[string]string{"Range": "bytes=20000-20031"})
	apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
	if res.Header.Get("ETag") == "" || res.Header.Get("ETag") == meta.ETag {
		t.Fatalf("version conflict must advertise the live S3 ETag: %v", res.Header)
	}

	m4aItem := driveItemNamed(t, items, "tags.m4a")
	s3.ResetStats()
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(m4aItem.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	audioMeta := apiclient.Decode[drive.PreviewMetadata](t, raw)
	if audioMeta.Audio == nil || audioMeta.Audio.Title != "Fixture track" || audioMeta.Audio.CoverArt == nil {
		t.Fatal("S3 tail metadata did not return the track title and cover")
	}
	ranges = s3.RangeHeaders()
	if len(ranges) != 2 || ranges[0] != "bytes=0-8191" ||
		ranges[1] != fmt.Sprintf("bytes=%d-%d", moovStart+len(padding), len(paddedM4A)-1) {
		t.Fatalf("expected a bounded sniff and one tail metadata read, got %v", ranges)
	}
}

func makeTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, color.RGBA{R: 20, G: 120, B: 220, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTestJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTestGIF(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewPaletted(image.Rect(0, 0, w, h), color.Palette{color.Black, color.White})
	var buf bytes.Buffer
	if err := gif.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTestWebPVP8X(w, h int) []byte {
	buf := make([]byte, 30)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], 22)
	copy(buf[8:12], "WEBP")
	copy(buf[12:16], "VP8X")
	binary.LittleEndian.PutUint32(buf[16:20], 10)
	wm1 := uint32(w - 1)
	hm1 := uint32(h - 1)
	buf[24] = byte(wm1)
	buf[25] = byte(wm1 >> 8)
	buf[26] = byte(wm1 >> 16)
	buf[27] = byte(hm1)
	buf[28] = byte(hm1 >> 8)
	buf[29] = byte(hm1 >> 16)
	return buf
}

func makeTestBMP(w, h int) []byte {
	buf := make([]byte, 26)
	buf[0], buf[1] = 'B', 'M'
	binary.LittleEndian.PutUint32(buf[14:18], 40)
	binary.LittleEndian.PutUint32(buf[18:22], uint32(w))
	binary.LittleEndian.PutUint32(buf[22:26], uint32(h))
	return buf
}

func makeTestZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeTestGzip(t *testing.T, body string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write([]byte(body)); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func seedPreviewBytes(t *testing.T, f driveFixture, relPath string, data []byte) drive.Item {
	t.Helper()
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(root, relPath), data)
	scanDriveDownloads(t, f.TI)
	name := filepath.Base(relPath)
	return driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?show_hidden=true").Items, name)
}

func TestDrivePreviewContentInspectionAndSecurityHeaders(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)

	pngBytes := makeTestPNG(t, 13, 7)
	jpgBytes := makeTestJPEG(t, 16, 9)
	gifBytes := makeTestGIF(t, 5, 4)
	webpBytes := makeTestWebPVP8X(321, 145)
	bmpBytes := makeTestBMP(20, 10)
	svgBytes := []byte(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><script>alert(1)</script><rect width="24" height="24"/></svg>`)
	htmlBytes := []byte(`<!DOCTYPE html><html><body><script>window.__xss = true;</script><h1>Hello</h1></body></html>`)
	csvBytes := []byte("Name,Role\nAlice,Engineer\nBob,Designer\n")
	tsvBytes := []byte("Key\tValue\nmode\tdark\n")
	docxBytes := makeTestZip(t, map[string]string{"word/document.xml": "<w:document/>"})
	xlsxBytes := makeTestZip(t, map[string]string{"xl/workbook.xml": "<workbook/>"})
	zipBytes := makeTestZip(t, map[string]string{"readme.txt": "inside zip"})
	gzipBytes := makeTestGzip(t, "compressed payload")
	oleBytes := append([]byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}, bytes.Repeat([]byte{0}, 32)...)
	binBytes := []byte{0x7f, 'E', 'L', 'F', 0x02, 0x01, 0x01, 0x00}

	cases := []struct {
		name           string
		data           []byte
		wantHandler    string
		wantCategory   string
		wantMediaType  string
		wantLanguage   string
		wantDelimiter  string
		wantFallback   string
		wantW, wantH   int
		wantServedType string
		wantAttach     bool
	}{
		{"photo.png", pngBytes, "image", "image", "image/png", "", "", "", 13, 7, "image/png", false},
		{"pretend.txt", pngBytes, "image", "image", "image/png", "", "", "", 13, 7, "image/png", false},
		{"photo.jpg", jpgBytes, "image", "image", "image/jpeg", "", "", "", 16, 9, "image/jpeg", false},
		{"anim.gif", gifBytes, "image", "image", "image/gif", "", "", "", 5, 4, "image/gif", false},
		{"modern.webp", webpBytes, "image", "image", "image/webp", "", "", "", 321, 145, "image/webp", false},
		{"bitmap.bmp", bmpBytes, "image", "image", "image/bmp", "", "", "", 20, 10, "image/bmp", false},
		{"icon.svg", svgBytes, "svg", "image", "image/svg+xml", "", "", "", 0, 0, "image/svg+xml", true},
		{"disguised-svg.txt", svgBytes, "svg", "image", "image/svg+xml", "", "", "", 0, 0, "image/svg+xml", true},
		{"page.html", htmlBytes, "text", "code", "text/html", "html", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"spoofed-html.png", htmlBytes, "text", "code", "text/html", "html", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"metrics.csv", csvBytes, "table", "table", "text/csv", "", "comma", "", 0, 0, "text/plain; charset=utf-8", false},
		{"metrics.tsv", tsvBytes, "table", "table", "text/tab-separated-values", "", "tab", "", 0, 0, "text/plain; charset=utf-8", false},
		{"script.go", []byte("package main\nfunc main() {}\n"), "text", "code", "text/x-go", "go", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"notes-pdf.txt", []byte("See spec header %PDF-1.7 for details.\n"), "text", "text", "text/plain", "", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"notes-id3.txt", []byte("ID3 metadata format notes\n"), "text", "text", "text/plain", "", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"notes-gif.txt", []byte("GIF89a header overview\n"), "text", "text", "text/plain", "", "", "", 0, 0, "text/plain; charset=utf-8", false},
		{"report.bin", docxBytes, "fallback", "office", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "", "", "office", 0, 0, "application/octet-stream", true},
		{"sheet.xlsx", xlsxBytes, "fallback", "office", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "", "", "office", 0, 0, "application/octet-stream", true},
		{"legacy.doc", oleBytes, "fallback", "office", "application/msword", "", "", "office", 0, 0, "application/octet-stream", true},
		{"spoofed.csv", zipBytes, "fallback", "archive", "application/zip", "", "", "archive", 0, 0, "application/octet-stream", true},
		{"bundle.gz", gzipBytes, "fallback", "archive", "application/gzip", "", "", "archive", 0, 0, "application/octet-stream", true},
		{"program.bin", binBytes, "fallback", "binary", "application/octet-stream", "", "", "unsupported", 0, 0, "application/octet-stream", true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			item := seedPreviewBytes(t, f, tc.name, tc.data)
			res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, body, http.StatusOK, "")
			meta := apiclient.Decode[drive.PreviewMetadata](t, body)
			if meta.Handler != tc.wantHandler || meta.Category != tc.wantCategory || meta.MediaType != tc.wantMediaType ||
				meta.Language != tc.wantLanguage || meta.Delimiter != tc.wantDelimiter || meta.FallbackReason != tc.wantFallback {
				t.Fatalf("metadata mismatch: got %+v", meta)
			}
			if tc.wantW > 0 {
				if meta.Width == nil || meta.Height == nil || *meta.Width != tc.wantW || *meta.Height != tc.wantH {
					t.Fatalf("dimensions got (%v, %v), want (%d, %d)", meta.Width, meta.Height, tc.wantW, tc.wantH)
				}
			}
			if res.Header.Get("ETag") != meta.ETag || meta.ETag == "" {
				t.Fatalf("missing or mismatched ETag: header=%q body=%q", res.Header.Get("ETag"), meta.ETag)
			}

			// Direct GET /content (without Sec-Fetch-Dest: image)
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemContentPath(item.ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			if !bytes.Equal(raw, tc.data) {
				t.Fatalf("content bytes mismatch for %s", tc.name)
			}
			if res.Header.Get("Content-Type") != tc.wantServedType {
				t.Fatalf("Content-Type = %q, want %q", res.Header.Get("Content-Type"), tc.wantServedType)
			}
			if res.Header.Get("X-Content-Type-Options") != "nosniff" ||
				res.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" ||
				res.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" ||
				res.Header.Get("Cache-Control") != "private, no-store" {
				t.Fatalf("missing required security headers: %v", res.Header)
			}
			disp, _, err := mime.ParseMediaType(res.Header.Get("Content-Disposition"))
			wantDisp := "inline"
			if tc.wantAttach {
				wantDisp = "attachment"
			}
			if err != nil || disp != wantDisp {
				t.Fatalf("Content-Disposition = %q, want %s", res.Header.Get("Content-Disposition"), wantDisp)
			}

			// SVG specifically allows inline rendering ONLY for image subresource loads.
			if tc.wantHandler == "svg" {
				if !strings.Contains(res.Header.Get("Vary"), "Sec-Fetch-Dest") {
					t.Fatalf("SVG response missing Vary: Sec-Fetch-Dest: %v", res.Header)
				}
				imgRes, imgRaw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemContentPath(item.ID), nil, f.AliceCookie, map[string]string{
					"Sec-Fetch-Dest": "image",
				})
				apiclient.AssertStatus(t, imgRes, imgRaw, http.StatusOK, "")
				imgDisp, _, err := mime.ParseMediaType(imgRes.Header.Get("Content-Disposition"))
				if err != nil || imgDisp != "inline" || imgRes.Header.Get("Content-Type") != "image/svg+xml" ||
					imgRes.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
					t.Fatalf("SVG image subresource headers invalid: %v", imgRes.Header)
				}
			}
		})
	}
}

func TestDrivePreviewTruncationRangesHiddenAndScope(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	createOrdinaryDriveFolders(t, f)

	// File exceeding the 2 MiB text preview cap
	large := bytes.Repeat([]byte("abcdefghij\n"), 200_000) // ~2.2 MB
	largeItem := seedPreviewBytes(t, f, "large.log", large)

	res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(largeItem.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, http.StatusOK, "")
	meta := apiclient.Decode[drive.PreviewMetadata](t, body)
	if !meta.Truncated || meta.MaxPreviewBytes == nil || *meta.MaxPreviewBytes != drive.MaxTextPreviewBytes || meta.SizeBytes != int64(len(large)) {
		t.Fatalf("expected truncated metadata for large log: %+v", meta)
	}

	// Bounded Range fetch for first 2 MiB
	res, partial := apiclient.DoJSON(t, f.TI, http.MethodGet, itemContentPath(largeItem.ID), nil, f.AliceCookie, map[string]string{
		"Range":    "bytes=0-2097151",
		"If-Match": meta.ETag,
	})
	apiclient.AssertStatus(t, res, partial, http.StatusPartialContent, "")
	if int64(len(partial)) != drive.MaxTextPreviewBytes || !bytes.Equal(partial, large[:drive.MaxTextPreviewBytes]) {
		t.Fatalf("bounded range returned %d bytes, want %d", len(partial), drive.MaxTextPreviewBytes)
	}

	// Stale If-Match returns 412, matching If-None-Match returns 304, out-of-bounds range returns 416
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, itemContentPath(largeItem.ID), nil, f.AliceCookie, map[string]string{
		"If-Match": `"stale"`,
	})
	apiclient.AssertStatus(t, res, body, http.StatusPreconditionFailed, "version_conflict")
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, itemContentPath(largeItem.ID), nil, f.AliceCookie, map[string]string{
		"If-None-Match": meta.ETag,
	})
	apiclient.AssertStatus(t, res, body, http.StatusNotModified, "")
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, itemContentPath(largeItem.ID), nil, f.AliceCookie, map[string]string{
		"Range": "bytes=99999999-",
	})
	apiclient.AssertStatus(t, res, body, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable")

	// Folder returns 404 on metadata and content
	filesFolder := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	for _, endpoint := range []string{itemMetadataPath(filesFolder.ID), itemContentPath(filesFolder.ID)} {
		res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusNotFound, "not_found")
	}

	// Hidden file stays 404 unless show_hidden=true is explicitly passed
	hiddenItem := seedPreviewBytes(t, f, ".secret.env", []byte("KEY=value\n"))
	for _, endpoint := range []string{itemMetadataPath(hiddenItem.ID), itemContentPath(hiddenItem.ID), itemDownloadPath(hiddenItem.ID)} {
		res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusNotFound, "not_found")
		res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint+"?show_hidden=true", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")
	}

	// Symlink escape is rejected with 404
	outside := filepath.Join(t.TempDir(), "escape.txt")
	apiclient.WriteFixtureFile(t, outside, []byte("outside"))
	targetPath := filepath.Join(f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID), "large.log")
	if err := os.Remove(targetPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, targetPath); err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []string{itemMetadataPath(largeItem.ID), itemContentPath(largeItem.ID)} {
		res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, http.StatusNotFound, "not_found")
	}

	// OAuth Bearer scope enforcement
	normal := seedPreviewBytes(t, f, "scoped.txt", []byte("hello"))
	for _, tc := range []struct {
		cookie *http.Cookie
		scope  string
		status int
		code   string
	}{
		{f.AliceCookie, auth.ScopeRead, http.StatusOK, ""},
		{f.AliceCookie, auth.ScopeWrite, http.StatusForbidden, "insufficient_scope"},
		{f.BobCookie, auth.ScopeRead, http.StatusNotFound, "not_found"},
	} {
		status, token := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, tc.cookie, tc.scope))
		if status != http.StatusOK || token.Access == "" {
			t.Fatalf("OAuth exchange returned %d", status)
		}
		for _, endpoint := range []string{itemMetadataPath(normal.ID), itemContentPath(normal.ID)} {
			res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, nil, apiclient.BearerHeader(token.Access))
			apiclient.AssertStatus(t, res, body, tc.status, tc.code)
		}
	}
}
