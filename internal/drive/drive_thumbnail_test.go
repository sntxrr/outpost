package drive_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gen2brain/gav1d/avif"
	"github.com/gen2brain/vpx/webp"
	"golang.org/x/image/bmp"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func itemThumbnailPath(id string) string { return driveItemsPath + "/" + id + "/thumbnail" }

func orientedJPEG(t *testing.T) []byte {
	t.Helper()
	picture := image.NewRGBA(image.Rect(0, 0, 408, 102))
	for y := range 102 {
		for x := range 408 {
			pixel := color.RGBA{R: 240, A: 255}
			if y >= 51 {
				pixel = color.RGBA{B: 240, A: 255}
			}
			picture.SetRGBA(x, y, pixel)
		}
	}
	var original bytes.Buffer
	if err := jpeg.Encode(&original, picture, nil); err != nil {
		t.Fatal(err)
	}
	// TIFF IFD0 orientation 6 (90° clockwise), followed by a private marker.
	exif := []byte("Exif\x00\x00II\x2a\x00\x08\x00\x00\x00\x01\x00\x12\x01\x03\x00\x01\x00\x00\x00\x06\x00\x00\x00\x00\x00\x00\x00private camera data")
	app1 := binary.BigEndian.AppendUint16([]byte{0xff, 0xe1}, uint16(len(exif)+2))
	result := append([]byte{0xff, 0xd8}, app1...)
	return append(append(result, exif...), original.Bytes()[2:]...)
}

func TestDriveStandardThumbnailRotatesAndStripsMetadata(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	item := seedPreviewBytes(t, f, "photo-renamed.bin", orientedJPEG(t))

	res, raw := getThumbnail(t, f, item.ID)
	if res.Header.Get("X-Content-Type-Options") != "nosniff" || res.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" {
		t.Fatalf("thumbnail missing security headers: %v", res.Header)
	}
	got, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	if got.Bounds().Size() != image.Pt(100, 400) || bytes.Contains(raw, []byte("private camera data")) || bytes.Contains(raw, []byte("Exif\x00\x00")) {
		t.Fatalf("thumbnail should be resized, rotated and stripped, got %v", got.Bounds())
	}
	r, _, b, _ := got.At(85, 20).RGBA()
	if r <= b {
		t.Fatalf("clockwise rotation should put the red band on the right, got r=%d b=%d", r, b)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	meta := apiclient.Decode[drive.PreviewMetadata](t, raw)
	if meta.Width == nil || *meta.Width != 102 || meta.Height == nil || *meta.Height != 408 || meta.MediaType != "image/jpeg" {
		t.Fatalf("image metadata = %+v, want displayed dimensions 102 × 408 and JPEG", meta)
	}
}

func TestDriveThumbnailDecodesStandardRasterFormats(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t)
	picture := image.NewRGBA(image.Rect(0, 0, 12, 8))
	picture.SetRGBA(0, 0, color.RGBA{R: 255, A: 255})
	var avifBytes, bmpBytes, gifBytes, webpBytes bytes.Buffer
	if err := avif.Encode(&avifBytes, picture); err != nil {
		t.Fatal(err)
	}
	// Like a large mdat, an opaque top-level box must be skipped to read
	// AVIF dimensions without requiring its payload in the metadata buffer.
	avifBytes.Write(binary.BigEndian.AppendUint32(nil, 2<<20))
	avifBytes.WriteString("free")
	avifBytes.Write(make([]byte, (2<<20)-8))
	if err := bmp.Encode(&bmpBytes, picture); err != nil {
		t.Fatal(err)
	}
	first := image.NewPaletted(image.Rect(3, 2, 9, 6), color.Palette{color.White, color.Black})
	second := image.NewPaletted(picture.Bounds(), color.Palette{color.Black, color.White})
	if err := gif.EncodeAll(&gifBytes, &gif.GIF{
		Image: []*image.Paletted{first, second}, Delay: []int{10, 10},
		Config: image.Config{Width: 12, Height: 8, ColorModel: first.Palette},
	}); err != nil {
		t.Fatal(err)
	}
	if err := webp.Encode(&webpBytes, picture); err != nil {
		t.Fatal(err)
	}

	for ftype, data := range map[string][]byte{
		"avif": avifBytes.Bytes(), "bmp": bmpBytes.Bytes(), "gif": gifBytes.Bytes(), "webp": webpBytes.Bytes(),
	} {
		t.Run(ftype, func(t *testing.T) {
			item := seedPreviewBytes(t, f, "raster."+ftype, data)
			res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemMetadataPath(item.ID), nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
			meta := apiclient.Decode[drive.PreviewMetadata](t, raw)
			if !meta.ThumbnailSupported || meta.Width == nil || *meta.Width != 12 || meta.Height == nil || *meta.Height != 8 {
				t.Fatalf("%s metadata = %+v, want 12 × 8 and thumbnail support", ftype, meta)
			}
			_, raw = getThumbnail(t, f, item.ID)
			thumbnail, _, err := image.Decode(bytes.NewReader(raw))
			if err != nil {
				t.Fatal(err)
			}
			if thumbnail.Bounds().Size() != image.Pt(12, 8) {
				t.Fatalf("%s thumbnail dimensions = %v", ftype, thumbnail.Bounds().Size())
			}
			if ftype == "gif" {
				r, _, _, _ := thumbnail.At(4, 3).RGBA()
				if r != 0xffff {
					t.Fatal("animated GIF thumbnail does not show the first frame at its canvas offset")
				}
			}
		})
	}
}

func pollThumbnailResult(t *testing.T, f driveFixture, path string) (*http.Response, []byte) {
	t.Helper()
	var res *http.Response
	var raw []byte
	eventuallyDrive(t, "thumbnail result for "+path, func() bool {
		res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, path, nil, f.AliceCookie, nil)
		return res.StatusCode != http.StatusAccepted
	})
	return res, raw
}

func TestDriveThumbnailRejectsOverLimitAndMalformedImages(t *testing.T) {
	t.Parallel()
	f := apiclient.NewSingleUserFixture(t)
	pixelBomb := makeTestPNG(t, 6, 4)
	binary.BigEndian.PutUint32(pixelBomb[16:20], 20_000)
	binary.BigEndian.PutUint32(pixelBomb[20:24], 20_000)
	binary.BigEndian.PutUint32(pixelBomb[29:33], crc32.ChecksumIEEE(pixelBomb[12:29]))
	item := seedPreviewBytes(t, f, "too-many-pixels.png", pixelBomb)
	res, raw := pollThumbnailResult(t, f, itemThumbnailPath(item.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusRequestEntityTooLarge, "thumbnail_input_too_large")

	item = seedPreviewBytes(t, f, "spoofed.png", []byte("<html>Not an image</html>"))
	res, raw = pollThumbnailResult(t, f, itemThumbnailPath(item.ID))
	apiclient.AssertStatus(t, res, raw, http.StatusUnsupportedMediaType, "thumbnail_unsupported")
}

func TestDriveThumbnailCacheReusesMovesAndRejectsLiveEdits(t *testing.T) {
	t.Parallel()
	f := newSingleUserDriveFixture(t, testutil.WithEnv(map[string]string{"OUTPOST_DRIVE_PREVIEW_CACHE_BYTES": "8192"}))
	createOrdinaryDriveFolders(t, f)
	photo := seedPreviewBytes(t, f, "01-photo.png", makeTestPNG(t, 200, 150))
	second := seedPreviewBytes(t, f, "02-photo.png", makeTestPNG(t, 100, 50))
	third := seedPreviewBytes(t, f, "03-photo.png", makeTestPNG(t, 50, 20))

	firstResponse, first := getThumbnail(t, f, photo.ID)
	secondResponse, _ := getThumbnail(t, f, second.ID)
	cacheDir := filepath.Join(f.TI.DataDir, "cache", "previews")
	cacheEntry := func(response *http.Response) string {
		return filepath.Join(cacheDir, strings.Trim(response.Header.Get("ETag"), "\""))
	}
	firstEntry, err := os.Stat(cacheEntry(firstResponse))
	if err != nil {
		t.Fatal(err)
	}

	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	oldPath := filepath.Join(root, photo.Path)
	newPath := filepath.Join(root, "Photos", photo.Name)
	if err := os.Rename(oldPath, newPath); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	if moved := getDriveItem(t, f.TI, f.AliceCookie, photo.ID); moved.Path != "Photos/"+photo.Name {
		t.Fatalf("move did not preserve ID: %+v", moved)
	}
	moved, bytesAfterMove := getThumbnail(t, f, photo.ID)
	entryAfterMove, err := os.Stat(cacheEntry(moved))
	if err != nil || !os.SameFile(firstEntry, entryAfterMove) || !bytes.Equal(first, bytesAfterMove) || moved.Header.Get("ETag") != firstResponse.Header.Get("ETag") {
		t.Fatalf("move should hit the existing cached representation; %v", err)
	}

	thirdResponse, _ := getThumbnail(t, f, third.ID)
	if _, err := os.Stat(cacheEntry(secondResponse)); !os.IsNotExist(err) {
		t.Fatalf("least recently used cache entry remains: %v", err)
	}
	for _, response := range []*http.Response{firstResponse, thirdResponse} {
		if _, err := os.Stat(cacheEntry(response)); err != nil {
			t.Fatalf("recent cache entry unexpectedly absent: %v", err)
		}
	}

	// No scan occurs between a same-size external edit and the next request.
	replacement := makeTestPNG(t, 150, 200)
	originalBytes := makeTestPNG(t, 200, 150)
	// Padding after IEND does not affect decoding but makes fixture sizes exact.
	length := max(len(replacement), len(originalBytes))
	if err := os.WriteFile(newPath, append(originalBytes, make([]byte, length-len(originalBytes))...), 0o600); err != nil {
		t.Fatal(err)
	}
	scanDriveDownloads(t, f.TI)
	beforeEdit, _ := getThumbnail(t, f, photo.ID)
	before, err := os.Stat(newPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newPath, append(replacement, make([]byte, length-len(replacement))...), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(newPath, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	after, changed := getThumbnail(t, f, photo.ID)
	cfg, _, err := image.DecodeConfig(bytes.NewReader(changed))
	if err != nil || cfg.Width != 150 || cfg.Height != 200 || after.Header.Get("ETag") == beforeEdit.Header.Get("ETag") {
		t.Fatalf("edit served an outdated thumbnail: %+v, %v", cfg, err)
	}
}

func TestDriveThumbnailsGenerateEagerlyAndScopeReadyToWorkspace(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancel()
	aliceEvents := apiclient.OpenWorkspaceStream(t, ctx, f.TI, f.AliceCookie, nil, 0)
	bobEvents := apiclient.OpenWorkspaceStream(t, ctx, f.TI, f.BobCookie, nil, 0)

	aliceUpload := successfulUpload(t, f, "", "uploaded-photo", makeTestPNG(t, 31, 19), nil)
	if ready := nextThumbnailReady(t, aliceEvents); ready.ItemID != aliceUpload.ID || ready.Variant != "thumb" {
		t.Fatalf("eager generation notified the wrong item: %+v", ready)
	}
	bobFixture := driveFixture{TI: f.TI, AliceCookie: f.BobCookie}
	bobUpload := successfulUpload(t, bobFixture, "", "others-photo", makeTestPNG(t, 19, 31), nil)
	if ready := nextThumbnailReady(t, bobEvents); ready.ItemID != bobUpload.ID {
		t.Fatalf("Bob received a thumbnail notification for another Workspace: %+v", ready)
	}
	response, _ := getReadyThumbnail(t, f, aliceUpload.ID)
	cached, body := apiclient.DoJSON(t, f.TI, http.MethodGet, itemThumbnailPath(aliceUpload.ID), nil, f.AliceCookie, map[string]string{
		"If-None-Match": response.Header.Get("ETag"),
	})
	apiclient.AssertStatus(t, cached, body, http.StatusNotModified, "")
}

func TestDriveThumbnailPendingOnSlowS3AndReusesCache(t *testing.T) {
	t.Parallel()
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "thumb-bucket")
	initial := makeTestPNG(t, 45, 30)
	now := time.Date(2026, 5, 1, 8, 0, 0, 0, time.UTC)
	s3.Put("thumb-bucket", "ws/Remote.png", initial, now)
	s3.Put("thumb-bucket", "ws/Readme.txt", []byte("This is plain text."), now)
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	s3Client := &http.Client{Transport: thumbnailS3Transport{gate: release, next: s3.Client().Transport}}
	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3Client), testutil.WithStartTime(now),
		testutil.WithEnv(map[string]string{"OUTPOST_DRIVE_PREVIEW_WORKERS": "1"}))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, "thumb-bucket", "ws")
	waitDriveWatch(t, f.TI, f.AliceCookie, "polling", "ready", time.Time{})
	items := listDrive(t, f.TI, f.AliceCookie, "").Items
	photo := driveItemNamed(t, items, "Remote.png")
	textFile := driveItemNamed(t, items, "Readme.txt")
	ctx, cancel := context.WithTimeout(t.Context(), driveWaitLimit)
	defer cancel()
	stream := apiclient.OpenWorkspaceStream(t, ctx, f.TI, f.AliceCookie, nil, 0)

	pending, body := apiclient.DoJSON(t, f.TI, http.MethodGet, itemThumbnailPath(photo.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, pending, body, http.StatusAccepted, "")
	if pending.Header.Get("Retry-After") != "1" {
		t.Fatalf("pending thumbnail omitted Retry-After: %v", pending.Header)
	}
	s3.ResetStats()
	unsupported, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemThumbnailPath(textFile.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, unsupported, raw, http.StatusUnsupportedMediaType, "thumbnail_unsupported")
	if ranges := s3.RangeHeaders(); len(ranges) != 1 || ranges[0] != "bytes=0-18" {
		t.Fatalf("non-image must be rejected through a bounded probe while the only worker is busy: %v", ranges)
	}
	unblock()
	if ready := nextThumbnailReady(t, stream); ready.ItemID != photo.ID || ready.Variant != "thumb" {
		t.Fatalf("ready payload = %+v", ready)
	}
	first, firstBytes := getReadyThumbnail(t, f, photo.ID)

	// A copy-and-delete move keeps the S3 ETag, even when Last-Modified changes.
	s3.Delete("thumb-bucket", "ws/Remote.png")
	s3.Put("thumb-bucket", "ws/Moved.png", initial, now.Add(time.Minute))
	scanDriveDownloads(t, f.TI)
	if item := getDriveItem(t, f.TI, f.AliceCookie, photo.ID); item.Name != "Moved.png" {
		t.Fatalf("S3 move did not preserve identity: %+v", item)
	}
	s3.ResetStats()
	moved, movedBytes := getThumbnail(t, f, photo.ID)
	if !bytes.Equal(movedBytes, firstBytes) || moved.Header.Get("ETag") != first.Header.Get("ETag") || len(s3.RangeHeaders()) != 0 || s3.HeadCount() == 0 {
		t.Fatalf("S3 move should validate live metadata and reuse the cached bytes")
	}

	s3.Put("thumb-bucket", "ws/Moved.png", makeTestPNG(t, 30, 45), now.Add(2*time.Minute))
	latest, latestBytes := getThumbnail(t, f, photo.ID)
	cfg, _, err := image.DecodeConfig(bytes.NewReader(latestBytes))
	if err != nil || cfg.Width != 30 || cfg.Height != 45 || latest.Header.Get("ETag") == first.Header.Get("ETag") {
		t.Fatalf("S3 edit served outdated pixels: %+v, %v", cfg, err)
	}
	s3.Delete("thumb-bucket", "ws/Moved.png")
	gone, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, itemThumbnailPath(photo.ID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, gone, raw, http.StatusNotFound, "not_found")
}

type thumbnailS3Transport struct {
	gate <-chan struct{}
	next http.RoundTripper
}

func (t thumbnailS3Transport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodGet && r.Header.Get("Range") == "" && strings.HasSuffix(r.URL.Path, "/Remote.png") {
		select {
		case <-t.gate:
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
	}
	if t.next == nil {
		return http.DefaultTransport.RoundTrip(r)
	}
	return t.next.RoundTrip(r)
}

func getReadyThumbnail(t *testing.T, f driveFixture, itemID string) (*http.Response, []byte) {
	t.Helper()
	res, data := apiclient.DoJSON(t, f.TI, http.MethodGet, itemThumbnailPath(itemID), nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, data, http.StatusOK, "")
	return res, data
}

func getThumbnail(t *testing.T, f driveFixture, itemID string) (*http.Response, []byte) {
	t.Helper()
	var res *http.Response
	var data []byte
	eventuallyDrive(t, "thumbnail ready for "+itemID, func() bool {
		res, data = apiclient.DoJSON(t, f.TI, http.MethodGet, itemThumbnailPath(itemID), nil, f.AliceCookie, nil)
		return res.StatusCode != http.StatusAccepted
	})
	apiclient.AssertStatus(t, res, data, http.StatusOK, "")
	return res, data
}

func nextThumbnailReady(t *testing.T, stream *bufio.Scanner) sse.PreviewReadyEvent {
	t.Helper()
	var event string
	for stream.Scan() {
		if name, ok := strings.CutPrefix(stream.Text(), "event: "); ok {
			event = name
		}
		if data, ok := strings.CutPrefix(stream.Text(), "data: "); ok && event == sse.EventPreviewReady {
			return apiclient.Decode[sse.PreviewReadyEvent](t, []byte(data))
		}
	}
	t.Fatalf("expected a preview.ready frame: %v", stream.Err())
	return sse.PreviewReadyEvent{}
}
