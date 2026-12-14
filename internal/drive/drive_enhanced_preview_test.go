package drive_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"image"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
	"time"

	"golang.org/x/image/webp"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func itemDisplayPreviewPath(id string) string { return driveItemsPath + "/" + id + "/preview" }

func getDisplayPreview(t *testing.T, f driveFixture, endpoint string) (*http.Response, []byte) {
	t.Helper()
	var res *http.Response
	var data []byte
	eventuallyDrive(t, "display preview ready for "+endpoint, func() bool {
		res, data = apiclient.DoJSON(t, f.TI, http.MethodGet, endpoint, nil, f.AliceCookie, nil)
		return res.StatusCode != http.StatusAccepted
	})
	apiclient.AssertStatus(t, res, data, http.StatusOK, "")
	return res, data
}

func TestDriveSelectsDisplayPreviewOnlyForOversizedNativeImages(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	png := makeTestPNG(t, 2000, 100)
	small := seedPreviewBytes(t, f, "small.png", png)
	ctx, cancel := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancel()
	events := apiclient.OpenWorkspaceStream(t, ctx, f.TI, f.AliceCookie, nil, 0)
	big := successfulUpload(t, f, "", "large.png", append(png, make([]byte, 10_000_001)...), nil)
	ready := make(map[bool]bool)
	for range 2 {
		event := nextThumbnailReady(t, events)
		if event.ItemID != big.ID || event.Variant != "thumb" {
			t.Fatalf("unexpected eager preview event: %+v", event)
		}
		ready[event.DisplayPreview] = true
	}
	if len(ready) != 2 {
		t.Fatalf("thumbnail and display preview must each signal readiness, got %v", ready)
	}

	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemDisplayPreviewPath(small.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusUnsupportedMediaType, "preview_unsupported")

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(big.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if meta := apiclient.Decode[drive.PreviewMetadata](t, raw); !meta.DisplayPreviewSupported || meta.Handler != "image" {
		t.Fatalf("oversized native photo should retain original handler and offer a display preview: %s", raw)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDisplayPreviewPath(big.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	picture, err := webp.Decode(bytes.NewReader(raw))
	if err != nil || picture.Bounds().Size() != image.Pt(1920, 96) || res.Header.Get("Content-Type") != "image/webp" {
		t.Fatalf("expected a 1920 × 96 WebP display preview: %v (%v)", picture, err)
	}

	_, _ = getReadyThumbnail(t, f, big.ID)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDisplayPreviewPath(big.ID), nil, f.AliceCookie, map[string]string{"If-None-Match": res.Header.Get("ETag")})
	apiclient.AssertStatus(t, res, raw, http.StatusNotModified, "")

	gif := append(makeTestGIF(t, 2, 2), make([]byte, 10_000_001)...)
	animated := seedPreviewBytes(t, f, "animation.gif", gif)
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDisplayPreviewPath(animated.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusUnsupportedMediaType, "preview_unsupported")
	for _, height := range []int{4000, 4001} {
		item := seedPreviewBytes(t, f, fmt.Sprintf("photo-%d.webp", height), makeTestWebPVP8X(6000, height))
		res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
		if meta := apiclient.Decode[drive.PreviewMetadata](t, raw); meta.DisplayPreviewSupported != (height > 4000) {
			t.Fatalf("expected display preview eligibility only above 24 MP, got %s", raw)
		}
	}
}

func TestDriveRawDisplayUsesEmbeddedJPEGPixels(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	jpeg := orientedJPEG(t)
	rawTIFF := func(jpeg []byte) []byte {
		order := binary.LittleEndian
		data := append([]byte("II\x2a\x00"), 8, 0, 0, 0)
		data = order.AppendUint16(data, 2)
		for _, entry := range []struct {
			tag   uint16
			value uint32
		}{{513, 38}, {514, uint32(len(jpeg))}} {
			data = order.AppendUint16(data, entry.tag)
			data = order.AppendUint16(data, 4)
			data = order.AppendUint32(data, 1)
			data = order.AppendUint32(data, entry.value)
		}
		return append(order.AppendUint32(data, 0), jpeg...)
	}
	isoBox := func(name string, contents []byte) []byte {
		return append(append(binary.BigEndian.AppendUint32(nil, uint32(len(contents)+8)), name...), contents...)
	}
	canon := func(jpeg []byte) []byte {
		ftyp := isoBox("ftyp", []byte("crx \x00\x00\x00\x00crx "))
		header := []byte("\xea\xf4\x2b\x5e\x1c\x98\x4b\x88\xb9\xfb\xb7\xdc\x40\x6e\x4d\x16\x00\x00\x00\x00\x00\x00\x00\x01")
		exifEnd := 4 + int(binary.BigEndian.Uint16(jpeg[4:6]))
		preview := append(append([]byte(nil), jpeg[:2]...), jpeg[exifEnd:]...)
		prvw := append(binary.BigEndian.AppendUint32(make([]byte, 12), uint32(len(preview))), preview...)
		metadataUUID := []byte("\x85\xc0\xb6\x87\x82\x0f\x11\xe0\x81\x11\xf4\xce\x46\x2b\x6a\x48")
		metadata := isoBox("uuid", append(metadataUUID, isoBox("CMT1", jpeg[12:exifEnd])...))
		return append(append(ftyp, isoBox("moov", metadata)...), isoBox("uuid", append(header, isoBox("PRVW", prvw)...))...)
	}
	for _, sample := range []struct {
		name string
		data []byte
	}{
		{"photo.nef", rawTIFF(jpeg)}, {"photo.dng", rawTIFF(jpeg)}, {"photo.arw", rawTIFF(jpeg)}, {"renamed.bin", canon(jpeg)},
	} {
		t.Run(sample.name, func(t *testing.T) {
			item := seedPreviewBytes(t, f, sample.name, sample.data)
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			meta := apiclient.Decode[drive.PreviewMetadata](t, raw)
			if meta.Handler != "fallback" || meta.MediaType != "image/x-camera-raw" || !meta.DisplayPreviewSupported {
				t.Fatalf("wrong RAW metadata: %s", raw)
			}
			res, raw = getDisplayPreview(t, f, itemDisplayPreviewPath(item.ID)+"?version="+url.QueryEscape(meta.ETag))
			cfg, err := webp.DecodeConfig(bytes.NewReader(raw))
			if err != nil || cfg.Width != 102 || cfg.Height != 408 || bytes.Contains(raw, []byte("private camera data")) {
				t.Fatalf("preview should contain the re-encoded, rotated JPEG: %+v, %v", cfg, err)
			}
			res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemDisplayPreviewPath(item.ID)+"?version=stale", nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusPreconditionFailed, "version_conflict")
		})
	}

	missing := seedPreviewBytes(t, f, "no-preview.dng", rawTIFF(nil))
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemDisplayPreviewPath(missing.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusUnsupportedMediaType, "preview_unsupported")
}

func TestDrivePDFCoverWithOptionalTool(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	f := newSingleUserDriveFixture(t)
	item := seedPreviewBytes(t, f, "report.pdf", []byte("%PDF-1.7\n"))
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemThumbnailPath(item.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusUnsupportedMediaType, "thumbnail_unsupported")
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if meta := apiclient.Decode[drive.PreviewMetadata](t, raw); meta.ThumbnailSupported || meta.Handler != "pdf" {
		t.Fatalf("standalone PDF viewer should remain available without a cover: %s", raw)
	}

	linkPreviewLimiter(t, bin)
	png := filepath.Join(bin, "cover.png")
	if err := os.WriteFile(png, makeTestPNG(t, 300, 400), 0600); err != nil {
		t.Fatal(err)
	}
	writePreviewTool(t, bin, "pdftoppm", `
		test "$1 $2 $3 $4 $5 $6 $7 $8" = "-f 1 -l 1 -scale-to 400 -singlefile -png"
		/bin/cp "`+png+`" "${10}.png"`)
	f = newSingleUserDriveFixture(t)
	item = seedPreviewBytes(t, f, "report.pdf", []byte("%PDF-1.7\n"))
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if meta := apiclient.Decode[drive.PreviewMetadata](t, raw); !meta.ThumbnailSupported || meta.Handler != "pdf" {
		t.Fatalf("installed tool should advertise a cover and preserve the PDF viewer: %s", raw)
	}
	_, raw = getThumbnail(t, f, item.ID)
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width != 300 || cfg.Height != 400 {
		t.Fatalf("optional PDF cover should use the first-page renderer: %+v, %v", cfg, err)
	}
}

func linkPreviewLimiter(t *testing.T, bin string) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("isolated CLI tools require Linux prlimit")
	}
	for _, dir := range []string{"/usr/bin", "/bin"} {
		source := filepath.Join(dir, "prlimit")
		if _, err := os.Stat(source); err == nil {
			if err := os.Symlink(source, filepath.Join(bin, "prlimit")); err != nil {
				t.Fatal(err)
			}
			return
		}
	}
	t.Skip("Linux prlimit is unavailable")
}

func writePreviewTool(t *testing.T, dir, name, script string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\nset -eu\n"+script), 0700); err != nil {
		t.Fatal(err)
	}
}

func TestDriveS3VideoPosterAndMetadataReadBoundedPinnedRanges(t *testing.T) {
	curl, err := exec.LookPath("curl")
	if err != nil {
		t.Skip("curl is required for deterministic media tool fixtures")
	}
	bin := t.TempDir()
	linkPreviewLimiter(t, bin)
	t.Setenv("PATH", bin)
	png := filepath.Join(bin, "poster.png")
	if err := os.WriteFile(png, makeTestPNG(t, 400, 225), 0600); err != nil {
		t.Fatal(err)
	}
	script := `
		for arg in "$@"; do
			case "$arg" in http://127.0.0.1:*) source="$arg";; esac
			output="$arg"
		done
		test "$("` + curl + `" -fs --range 12582908-12582911 "$source")" = "tail"`
	writePreviewTool(t, bin, "ffprobe", script+`
		printf '{"format":{"duration":"12.25"},"streams":[{"codec_type":"video","codec_name":"vp9","width":1280,"height":720},{"codec_type":"audio","codec_name":"opus"}]}'`)
	writePreviewTool(t, bin, "ffmpeg", script+`
		"`+curl+`" -fs --range 0-7 "$source" >/dev/null
		/bin/cp "`+png+`" "$output"`)

	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "poster")
	video := make([]byte, 12<<20)
	copy(video, previewFixture(t, "seek.webm"))
	copy(video[len(video)-4:], "tail")
	tag := s3.Put("poster", "ws/scene.webm", video, time.Now().UTC())
	client := s3.Client()
	transport := client.Transport
	client.Transport = previewS3Transport(func(req *http.Request) (*http.Response, error) {
		if req.Method == http.MethodGet && req.URL.Path == "/poster/ws/scene.webm" &&
			(req.Header.Get("If-Match") != `"`+tag+`"` || req.Header.Get("Range") == "") {
			return nil, fmt.Errorf("video object download was not a version-pinned byte range")
		}
		return transport.RoundTrip(req)
	})
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(client))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, "poster", "ws")
	item := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "scene.webm")
	s3.ResetStats()

	_, raw := getThumbnail(t, f, item.ID)
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width != 400 || cfg.Height != 225 {
		t.Fatalf("wrong S3 poster: %+v, %v", cfg, err)
	}
	ranges := s3.RangeHeaders()
	want := []string{"bytes=0-8191", "bytes=12582908-12582911", "bytes=12582908-12582911", "bytes=0-7"}
	if !slices.Equal(ranges, want) {
		t.Fatalf("poster must read only bounded input intervals, got %v want %v", ranges, want)
	}

	s3.ResetStats()
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	type videoResponse struct {
		Video struct {
			Width           int
			Height          int
			DurationSeconds float64 `json:"duration_seconds"`
			VideoCodec      string  `json:"video_codec"`
			AudioCodec      string  `json:"audio_codec"`
		}
	}
	meta := apiclient.Decode[videoResponse](t, raw)
	if v := meta.Video; v.Width != 1280 || v.Height != 720 || v.DurationSeconds != 12.25 ||
		v.VideoCodec != "vp9" || v.AudioCodec != "opus" {
		t.Fatalf("wrong video metadata: %s", raw)
	}
	if ranges := s3.RangeHeaders(); !slices.Equal(ranges, []string{"bytes=0-8191"}) {
		t.Fatalf("metadata should reuse the completed poster job: %v", ranges)
	}
}

type previewS3Transport func(*http.Request) (*http.Response, error)

func (t previewS3Transport) RoundTrip(req *http.Request) (*http.Response, error) { return t(req) }

func TestDriveRejectsOversizedTIFFBeforeDecoding(t *testing.T) {
	bin := t.TempDir()
	linkPreviewLimiter(t, bin)
	t.Setenv("PATH", bin)
	writePreviewTool(t, bin, "vipsheader", `
		test "$(ulimit -v)" -eq 1048576
		printf '10001\n'`)
	writePreviewTool(t, bin, "vips", `exit 1`)
	f := apiclient.NewSingleUserFixture(t)
	item := seedPreviewBytes(t, f, "oversized.tiff", []byte("II\x2a\x00\x08\x00\x00\x00"))
	res, raw := pollThumbnailResult(t, f, itemDisplayPreviewPath(item.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusRequestEntityTooLarge, "preview_input_too_large")
}
