package seed

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"strings"
	"sync"
)

var (
	showcaseMediaOnce    sync.Once
	showcaseJPEGData     []byte
	showcasePNGData      []byte
	showcasePDFData      []byte
	showcaseWAVData      []byte
	showcaseMP3Data      []byte
	showcaseMP4Data      []byte
	showcaseMediaInitErr error
)

func loadShowcaseMedia() error {
	showcaseMediaOnce.Do(func() {
		var err error
		if showcaseJPEGData, err = generateShowcaseBambooJPEG(); err != nil {
			showcaseMediaInitErr = fmt.Errorf("generate showcase JPEG: %w", err)
			return
		}
		if showcasePNGData, err = generateShowcaseCanalPNG(); err != nil {
			showcaseMediaInitErr = fmt.Errorf("generate showcase PNG: %w", err)
			return
		}
		showcasePDFData = generateShowcaseBookingPDF()
		showcaseWAVData = generateShowcaseChimeWAV()
		showcaseMP3Data = generateShowcaseWalkingMP3()
		showcaseMP4Data = generateShowcaseRiverMP4()
	})
	return showcaseMediaInitErr
}

// generateShowcaseBambooJPEG renders a deterministic 640x480 JPEG depicting
// morning mist and bamboo stalks in Arashiyama.
func generateShowcaseBambooJPEG() ([]byte, error) {
	const w, h = 640, 480
	img := image.NewRGBA(image.Rect(0, 0, w, h))

	// Soft morning mist gradient backdrop.
	for y := range h {
		t := float64(y) / float64(h-1)
		r := lerpU8(214, 152, t)
		g := lerpU8(232, 186, t)
		b := lerpU8(218, 158, t)
		for x := range w {
			// Gentle diagonal sunlit shaft.
			beam := math.Exp(-math.Pow((float64(x)-float64(y)*0.65-220)/115.0, 2))
			rr := clampU8(float64(r) + beam*26)
			gg := clampU8(float64(g) + beam*28)
			bb := clampU8(float64(b) + beam*18)
			img.SetRGBA(x, y, color.RGBA{R: rr, G: gg, B: bb, A: 255})
		}
	}

	// Ground path at the bottom.
	for y := 392; y < h; y++ {
		t := float64(y-392) / float64(h-392)
		for x := range w {
			r := lerpU8(138, 92, t)
			g := lerpU8(132, 88, t)
			b := lerpU8(116, 76, t)
			img.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}

	// Layered bamboo stalks with subtle cylindrical shading and culm nodes.
	type stalk struct {
		cx    float64
		width float64
		tilt  float64
		baseR float64
		baseG float64
		baseB float64
		nodeH int
	}
	stalks := []stalk{
		{cx: 58, width: 22, tilt: -0.02, baseR: 62, baseG: 112, baseB: 72, nodeH: 74},
		{cx: 122, width: 16, tilt: 0.015, baseR: 84, baseG: 136, baseB: 92, nodeH: 66},
		{cx: 186, width: 28, tilt: -0.01, baseR: 48, baseG: 98, baseB: 58, nodeH: 82},
		{cx: 264, width: 18, tilt: 0.02, baseR: 78, baseG: 132, baseB: 86, nodeH: 70},
		{cx: 348, width: 24, tilt: -0.015, baseR: 54, baseG: 108, baseB: 64, nodeH: 78},
		{cx: 432, width: 20, tilt: 0.01, baseR: 70, baseG: 124, baseB: 78, nodeH: 68},
		{cx: 510, width: 30, tilt: -0.02, baseR: 44, baseG: 92, baseB: 54, nodeH: 86},
		{cx: 588, width: 20, tilt: 0.015, baseR: 66, baseG: 118, baseB: 74, nodeH: 72},
	}
	for _, s := range stalks {
		for y := range h {
			center := s.cx + float64(y-h/2)*s.tilt
			x0 := max(0, int(center-s.width/2))
			x1 := min(w-1, int(center+s.width/2))
			isNode := y%s.nodeH < 4
			for x := x0; x <= x1; x++ {
				u := (float64(x) - (center - s.width/2)) / s.width
				shade := 0.72 + 0.42*math.Sin(u*math.Pi)
				if isNode {
					shade *= 0.68
				}
				img.SetRGBA(x, y, color.RGBA{
					R: clampU8(s.baseR * shade),
					G: clampU8(s.baseG * shade),
					B: clampU8(s.baseB * shade),
					A: 255,
				})
			}
		}
	}

	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// generateShowcaseCanalPNG renders a deterministic 640x480 PNG depicting
// autumn foliage along the Philosopher's Path stone canal in Kyoto.
func generateShowcaseCanalPNG() ([]byte, error) {
	const w, h = 640, 480
	img := image.NewRGBA(image.Rect(0, 0, w, h))

	// Dusk sky gradient.
	for y := range 270 {
		t := float64(y) / 269.0
		c := color.RGBA{
			R: lerpU8(56, 232, t),
			G: lerpU8(78, 168, t),
			B: lerpU8(118, 128, t),
			A: 255,
		}
		for x := range w {
			img.SetRGBA(x, y, c)
		}
	}

	// Stone canal banks and calm reflective water.
	for y := 270; y < h; y++ {
		t := float64(y-270) / float64(h-270)
		for x := range w {
			bankLeft := 170 - t*95
			bankRight := 470 + t*95
			if float64(x) < bankLeft || float64(x) > bankRight {
				// Stone embankment.
				grain := ((x/18 + y/12) % 2) * 10
				img.SetRGBA(x, y, color.RGBA{
					R: clampU8(102 + float64(grain) - t*22),
					G: clampU8(98 + float64(grain) - t*20),
					B: clampU8(94 + float64(grain) - t*18),
					A: 255,
				})
				continue
			}
			// Rippled water reflecting sunset & foliage.
			ripple := math.Sin(float64(y)*0.45+float64(x)*0.03) * 10
			img.SetRGBA(x, y, color.RGBA{
				R: clampU8(74 + (1-t)*96 + ripple),
				G: clampU8(92 + (1-t)*52 + ripple*0.6),
				B: clampU8(116 + t*24),
				A: 255,
			})
		}
	}

	// Warm autumn maple canopy clusters along both banks.
	type canopy struct {
		cx, cy, r float64
		col       color.RGBA
	}
	canopies := []canopy{
		{cx: 82, cy: 195, r: 96, col: color.RGBA{R: 184, G: 58, B: 42, A: 255}},
		{cx: 158, cy: 230, r: 72, col: color.RGBA{R: 214, G: 102, B: 38, A: 255}},
		{cx: 556, cy: 190, r: 102, col: color.RGBA{R: 176, G: 52, B: 46, A: 255}},
		{cx: 478, cy: 232, r: 74, col: color.RGBA{R: 222, G: 124, B: 44, A: 255}},
	}
	for _, c := range canopies {
		x0 := max(0, int(c.cx-c.r))
		x1 := min(w-1, int(c.cx+c.r))
		y0 := max(0, int(c.cy-c.r))
		y1 := min(h-1, int(c.cy+c.r))
		for y := y0; y <= y1; y++ {
			dy := float64(y) - c.cy
			for x := x0; x <= x1; x++ {
				dx := float64(x) - c.cx
				d2 := dx*dx + dy*dy
				if d2 <= c.r*c.r {
					shade := 0.82 + 0.18*(1-math.Sqrt(d2)/c.r)
					img.SetRGBA(x, y, color.RGBA{
						R: clampU8(float64(c.col.R) * shade),
						G: clampU8(float64(c.col.G) * shade),
						B: clampU8(float64(c.col.B) * shade),
						A: 255,
					})
				}
			}
		}
	}

	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// generateShowcaseBookingPDF builds a valid, spec-compliant PDF 1.4 document
// with accurate byte-offset xref entries for Maya Lin's Kyoto guesthouse stay.
func generateShowcaseBookingPDF() []byte {
	stream := strings.Join([]string{
		"0.11 0.15 0.20 rg",
		"54 694 504 52 re f",
		"1 1 1 rg",
		"BT /F2 18 Tf 72 714 Td (Machiya Guesthouse Kyoto) Tj ET",
		"0.15 0.15 0.18 rg",
		"BT /F2 12 Tf 72 664 Td (Reservation Confirmation - Ref KYO-2026-418) Tj ET",
		"0.80 0.82 0.85 RG 1 w 72 652 m 540 652 l S",
		"BT /F1 11 Tf 72 628 Td (Guest: Maya Lin \\(3 guests: Maya, Sam, Leo\\)) Tj ET",
		"BT /F1 11 Tf 72 608 Td (Neighborhood: Philosopher's Path, Sakyo-ku, Kyoto) Tj ET",
		"BT /F1 11 Tf 72 588 Td (Check-in: Early luggage drop-off confirmed for 10:30 AM) Tj ET",
		"BT /F1 11 Tf 72 568 Td (Host: Kenji Watanabe - kenji@machiyakyoto.example) Tj ET",
		"BT /F1 11 Tf 72 548 Td (Notes: Four-night autumn stay for Higashiyama, Arashiyama, and Nara.) Tj ET",
	}, "\n")

	objects := []string{
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
		"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
		"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
		fmt.Sprintf("6 0 obj\n<< /Length %d >>\nstream\n%s\nendstream\nendobj\n", len(stream), stream),
	}

	var buf bytes.Buffer
	buf.WriteString("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
	offsets := make([]int, len(objects))
	for i, obj := range objects {
		offsets[i] = buf.Len()
		buf.WriteString(obj)
	}
	xrefOffset := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n", len(objects)+1)
	buf.WriteString("0000000000 65535 f \n")
	for _, off := range offsets {
		fmt.Fprintf(&buf, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xrefOffset)
	return buf.Bytes()
}

// generateShowcaseChimeWAV builds a deterministic 1-second 22050 Hz 16-bit mono
// PCM WAV clip with a gentle synthesized bell chord and RIFF LIST/INFO tags.
func generateShowcaseChimeWAV() []byte {
	const (
		sampleRate = 22050
		numSamples = sampleRate // 1.0 second
		numCh      = 1
		bitsPerSmp = 16
	)
	pcm := make([]byte, numSamples*2)
	for i := range numSamples {
		t := float64(i) / float64(sampleRate)
		attack := min(1.0, t/0.015)
		env := attack * math.Exp(-3.4*t)
		val := 0.55*math.Sin(2*math.Pi*523.25*t) +
			0.25*math.Sin(2*math.Pi*1046.50*t) +
			0.12*math.Sin(2*math.Pi*1567.98*t)
		sample := int16(math.Round(val * env * 22000))
		binary.LittleEndian.PutUint16(pcm[i*2:], uint16(sample))
	}

	wavChunk := func(id string, payload []byte) []byte {
		out := make([]byte, 0, 8+len(payload)+len(payload)%2)
		out = append(out, id[:4]...)
		out = binary.LittleEndian.AppendUint32(out, uint32(len(payload)))
		out = append(out, payload...)
		if len(payload)%2 != 0 {
			out = append(out, 0)
		}
		return out
	}

	fmtPayload := make([]byte, 16)
	binary.LittleEndian.PutUint16(fmtPayload[0:2], 1) // PCM
	binary.LittleEndian.PutUint16(fmtPayload[2:4], numCh)
	binary.LittleEndian.PutUint32(fmtPayload[4:8], sampleRate)
	binary.LittleEndian.PutUint32(fmtPayload[8:12], sampleRate*numCh*(bitsPerSmp/8))
	binary.LittleEndian.PutUint16(fmtPayload[12:14], numCh*(bitsPerSmp/8))
	binary.LittleEndian.PutUint16(fmtPayload[14:16], bitsPerSmp)

	info := []byte("INFO")
	for _, field := range [][2]string{
		{"INAM", "Kyoto Temple Chime"},
		{"IART", "Maya Lin"},
		{"IPRD", "Kyoto Autumn Field Notes"},
	} {
		info = append(info, wavChunk(field[0], []byte(field[1]+"\x00"))...)
	}

	body := make([]byte, 0, 4+24+8+len(pcm)+8+len(info))
	body = append(body, "WAVE"...)
	body = append(body, wavChunk("fmt ", fmtPayload)...)
	body = append(body, wavChunk("data", pcm)...)
	body = append(body, wavChunk("LIST", info)...)

	out := make([]byte, 0, 8+len(body))
	out = append(out, "RIFF"...)
	out = binary.LittleEndian.AppendUint32(out, uint32(len(body)))
	out = append(out, body...)
	return out
}

// generateShowcaseWalkingMP3 builds a deterministic ~1-second valid MPEG-1
// Layer III stream (128 kbps, 44100 Hz, mono) with ID3v2.3 metadata frames.
func generateShowcaseWalkingMP3() []byte {
	id3Frame := func(id, value string) []byte {
		payload := append([]byte{0x00}, []byte(value)...) // ISO-8859-1 encoding
		out := make([]byte, 0, 10+len(payload))
		out = append(out, id[:4]...)
		out = binary.BigEndian.AppendUint32(out, uint32(len(payload)))
		out = append(out, 0x00, 0x00) // flags
		out = append(out, payload...)
		return out
	}

	var frames bytes.Buffer
	frames.Write(id3Frame("TIT2", "Kyoto Walking Audio Note"))
	frames.Write(id3Frame("TPE1", "Maya Lin"))
	frames.Write(id3Frame("TALB", "Kyoto Autumn Field Notes"))
	tagBody := frames.Bytes()
	tagLen := len(tagBody)

	// 10-byte ID3v2.3 header with 7-bit syncsafe size.
	header := []byte{
		'I', 'D', '3',
		0x03, 0x00, // v2.3.0
		0x00, // flags
		byte((tagLen >> 21) & 0x7f),
		byte((tagLen >> 14) & 0x7f),
		byte((tagLen >> 7) & 0x7f),
		byte(tagLen & 0x7f),
	}

	// MPEG-1 Layer III, no CRC, 128 kbps, 44100 Hz, no padding, mono:
	// frame length = floor(144 * 128000 / 44100) = 417 bytes.
	// Zeroed 17-byte mono side info (part2_3_length=0) + zero payload is a valid silent frame.
	const (
		mp3FrameSize  = 417
		mp3FrameCount = 39 // ~1.02s at 1152 samples / 44100 Hz
	)
	singleFrame := make([]byte, mp3FrameSize)
	singleFrame[0] = 0xff
	singleFrame[1] = 0xfb
	singleFrame[2] = 0x90
	singleFrame[3] = 0xc4

	out := make([]byte, 0, len(header)+len(tagBody)+mp3FrameSize*mp3FrameCount)
	out = append(out, header...)
	out = append(out, tagBody...)
	for range mp3FrameCount {
		out = append(out, singleFrame...)
	}
	return out
}

// generateShowcaseRiverMP4 builds a deterministic 1-second (10 frames @ 10 fps)
// 176x144 (standard QCIF) ISO BMFF MP4 clip using standard H.264 Baseline
// Profile I_PCM keyframes with faststart (moov before mdat).
func generateShowcaseRiverMP4() []byte {
	const (
		width      = 176
		height     = 144
		mbCols     = width / 16
		mbRows     = height / 16
		fps        = 10
		frameCount = 10
	)

	sps := buildH264BaselineSPS(mbCols, mbRows)
	pps := buildH264BaselinePPS()

	frames := make([][]byte, frameCount)
	sampleSizes := make([]uint32, frameCount)
	var mdatPayload bytes.Buffer
	for f := range frameCount {
		nal := buildH264IPCMFrameNAL(mbCols, mbRows, f)
		frames[f] = nal
		sampleSizes[f] = uint32(4 + len(nal))
		var lenBuf [4]byte
		binary.BigEndian.PutUint32(lenBuf[:], uint32(len(nal)))
		mdatPayload.Write(lenBuf[:])
		mdatPayload.Write(nal)
	}

	ftyp := mp4Box("ftyp",
		[]byte("isom"),
		u32be(0x00000200),
		[]byte("isomiso2avc1mp41"),
	)

	// Build moov once with placeholder stco offset to measure its exact size,
	// then rebuild with the real mdat payload offset.
	buildMoov := func(mdatOffset uint32) []byte {
		mvhd := mp4FullBox("mvhd", 0, 0,
			u32be(0), u32be(0), // creation, modification
			u32be(1000),                        // timescale (ms)
			u32be(uint32(frameCount*1000/fps)), // duration (ms)
			u32be(0x00010000),                  // rate 1.0
			u16be(0x0100),                      // volume 1.0
			make([]byte, 10),                   // reserved
			mp4IdentityMatrix(),
			make([]byte, 24), // pre_defined
			u32be(2),         // next_track_ID
		)

		tkhd := mp4FullBox("tkhd", 0, 3, // enabled | in_movie
			u32be(0), u32be(0),
			u32be(1), // track_ID
			u32be(0), // reserved
			u32be(uint32(frameCount*1000/fps)),
			make([]byte, 8),
			u16be(0), u16be(0), // layer, alternate_group
			u16be(0), u16be(0), // volume, reserved
			mp4IdentityMatrix(),
			u32be(uint32(width)<<16),
			u32be(uint32(height)<<16),
		)

		mdhd := mp4FullBox("mdhd", 0, 0,
			u32be(0), u32be(0),
			u32be(fps),
			u32be(frameCount),
			u16be(0x55c4), // 'und' language
			u16be(0),
		)

		hdlr := mp4FullBox("hdlr", 0, 0,
			u32be(0),
			[]byte("vide"),
			make([]byte, 12),
			[]byte("VideoHandler\x00"),
		)

		vmhd := mp4FullBox("vmhd", 0, 1, make([]byte, 8))
		urlBox := mp4FullBox("url ", 0, 1)
		dref := mp4FullBox("dref", 0, 0, u32be(1), urlBox)
		dinf := mp4Box("dinf", dref)

		avcC := mp4Box("avcC",
			[]byte{1, sps[1], sps[2], sps[3], 0xff, 0xe1},
			u16be(uint16(len(sps))), sps,
			[]byte{1},
			u16be(uint16(len(pps))), pps,
		)

		avc1 := mp4Box("avc1",
			make([]byte, 6),
			u16be(1),         // data_reference_index
			make([]byte, 16), // pre_defined + reserved
			u16be(width),
			u16be(height),
			u32be(0x00480000), // horizresolution 72 dpi
			u32be(0x00480000), // vertresolution 72 dpi
			u32be(0),          // reserved
			u16be(1),          // frame_count
			make([]byte, 32),  // compressorname
			u16be(0x0018),     // depth 24
			u16be(0xffff),     // pre_defined = -1
			avcC,
		)

		stsd := mp4FullBox("stsd", 0, 0, u32be(1), avc1)
		stts := mp4FullBox("stts", 0, 0, u32be(1), u32be(frameCount), u32be(1))

		stssPayload := make([]byte, 0, 4+4*frameCount)
		stssPayload = binary.BigEndian.AppendUint32(stssPayload, frameCount)
		for i := uint32(1); i <= frameCount; i++ {
			stssPayload = binary.BigEndian.AppendUint32(stssPayload, i)
		}
		stss := mp4FullBox("stss", 0, 0, stssPayload)

		stsc := mp4FullBox("stsc", 0, 0, u32be(1), u32be(1), u32be(frameCount), u32be(1))

		stszPayload := make([]byte, 0, 8+4*frameCount)
		stszPayload = binary.BigEndian.AppendUint32(stszPayload, 0) // variable sample sizes
		stszPayload = binary.BigEndian.AppendUint32(stszPayload, frameCount)
		for _, sz := range sampleSizes {
			stszPayload = binary.BigEndian.AppendUint32(stszPayload, sz)
		}
		stsz := mp4FullBox("stsz", 0, 0, stszPayload)

		stco := mp4FullBox("stco", 0, 0, u32be(1), u32be(mdatOffset))

		stbl := mp4Box("stbl", stsd, stts, stss, stsc, stsz, stco)
		minf := mp4Box("minf", vmhd, dinf, stbl)
		mdia := mp4Box("mdia", mdhd, hdlr, minf)
		trak := mp4Box("trak", tkhd, mdia)
		return mp4Box("moov", mvhd, trak)
	}

	probeMoov := buildMoov(0)
	mdatDataOffset := uint32(len(ftyp) + len(probeMoov) + 8)
	moov := buildMoov(mdatDataOffset)
	mdat := mp4Box("mdat", mdatPayload.Bytes())

	out := make([]byte, 0, len(ftyp)+len(moov)+len(mdat))
	out = append(out, ftyp...)
	out = append(out, moov...)
	out = append(out, mdat...)
	return out
}

// h264BitWriter writes MSB-first bits and Exp-Golomb codes for H.264 RBSPs.
type h264BitWriter struct {
	buf  []byte
	cur  byte
	bits uint8
}

func (w *h264BitWriter) writeBit(b uint8) {
	w.cur = (w.cur << 1) | (b & 1)
	w.bits++
	if w.bits == 8 {
		w.buf = append(w.buf, w.cur)
		w.cur = 0
		w.bits = 0
	}
}

func (w *h264BitWriter) writeBits(val uint32, n uint8) {
	for i := int(n) - 1; i >= 0; i-- {
		w.writeBit(uint8((val >> i) & 1))
	}
}

func (w *h264BitWriter) writeUE(val uint32) {
	codeNum := val + 1
	leadingZeros := uint8(0)
	for tmp := codeNum; tmp > 1; tmp >>= 1 {
		leadingZeros++
	}
	for range leadingZeros {
		w.writeBit(0)
	}
	w.writeBits(codeNum, leadingZeros+1)
}

func (w *h264BitWriter) writeSE(val int32) {
	var mapped uint32
	if val <= 0 {
		mapped = uint32(-2 * val)
	} else {
		mapped = uint32(2*val - 1)
	}
	w.writeUE(mapped)
}

func (w *h264BitWriter) alignZero() {
	for w.bits != 0 {
		w.writeBit(0)
	}
}

func (w *h264BitWriter) writeRawBytes(p []byte) {
	w.alignZero()
	w.buf = append(w.buf, p...)
}

func (w *h264BitWriter) finishRBSP() []byte {
	w.writeBit(1)
	w.alignZero()
	return w.buf
}

func h264NALFromRBSP(header byte, rbsp []byte) []byte {
	out := make([]byte, 0, 1+len(rbsp)+8)
	out = append(out, header)
	zeroRun := 0
	for _, b := range rbsp {
		if zeroRun == 2 && b <= 0x03 {
			out = append(out, 0x03)
			zeroRun = 0
		}
		out = append(out, b)
		if b == 0x00 {
			zeroRun++
		} else {
			zeroRun = 0
		}
	}
	return out
}

func buildH264BaselineSPS(mbCols, mbRows uint32) []byte {
	var w h264BitWriter
	w.writeBits(66, 8)   // profile_idc = Baseline
	w.writeBits(0xe0, 8) // constraint_set0..2 = 1
	w.writeBits(30, 8)   // level_idc = 3.0
	w.writeUE(0)         // seq_parameter_set_id
	w.writeUE(0)         // log2_max_frame_num_minus4 (4 bits)
	w.writeUE(2)         // pic_order_cnt_type = 2
	w.writeUE(0)         // max_num_ref_frames
	w.writeBit(0)        // gaps_in_frame_num_value_allowed_flag
	w.writeUE(mbCols - 1)
	w.writeUE(mbRows - 1)
	w.writeBit(1) // frame_mbs_only_flag
	w.writeBit(0) // direct_8x8_inference_flag
	w.writeBit(0) // frame_cropping_flag
	w.writeBit(0) // vui_parameters_present_flag
	return h264NALFromRBSP(0x67, w.finishRBSP())
}

func buildH264BaselinePPS() []byte {
	var w h264BitWriter
	w.writeUE(0)  // pic_parameter_set_id
	w.writeUE(0)  // seq_parameter_set_id
	w.writeBit(0) // entropy_coding_mode_flag = CAVLC
	w.writeBit(0) // bottom_field_pic_order_in_frame_present_flag
	w.writeUE(0)  // num_slice_groups_minus1
	w.writeUE(0)  // num_ref_idx_l0_default_active_minus1
	w.writeUE(0)  // num_ref_idx_l1_default_active_minus1
	w.writeBit(0) // weighted_pred_flag
	w.writeBits(0, 2)
	w.writeSE(0)  // pic_init_qp_minus26
	w.writeSE(0)  // pic_init_qs_minus26
	w.writeSE(0)  // chroma_qp_index_offset
	w.writeBit(0) // deblocking_filter_control_present_flag
	w.writeBit(0) // constrained_intra_pred_flag
	w.writeBit(0) // redundant_pic_cnt_present_flag
	return h264NALFromRBSP(0x68, w.finishRBSP())
}

func buildH264IPCMFrameNAL(mbCols, mbRows, frameIdx int) []byte {
	var w h264BitWriter
	w.writeUE(0)                    // first_mb_in_slice
	w.writeUE(7)                    // slice_type = I (all slices)
	w.writeUE(0)                    // pic_parameter_set_id
	w.writeBits(0, 4)               // frame_num = 0 for IDR
	w.writeUE(uint32(frameIdx % 2)) // idr_pic_id
	w.writeBit(0)                   // no_output_of_prior_pics_flag
	w.writeBit(0)                   // long_term_reference_flag
	w.writeSE(0)                    // slice_qp_delta

	var yPlane [256]byte
	var cbPlane [64]byte
	var crPlane [64]byte
	phase := float64(frameIdx) / 10.0

	for mbY := range mbRows {
		for mbX := range mbCols {
			w.writeUE(25) // mb_type = I_PCM
			w.alignZero()

			for py := range 16 {
				gy := mbY*16 + py
				for px := range 16 {
					gx := mbX*16 + px
					// Animated warm dawn horizon over river water.
					grad := float64(gy) / float64(mbRows*16)
					wave := math.Sin(float64(gx)*0.08 + phase*2*math.Pi)
					yVal := 185 - grad*95 + wave*14
					yPlane[py*16+px] = clampRangeU8(yVal, 16, 235)
				}
			}
			for cy := range 8 {
				gy := mbY*8 + cy
				for cx := range 8 {
					gx := mbX*8 + cx
					grad := float64(gy) / float64(mbRows*8)
					cb := 108 + grad*42 + math.Sin(phase*2*math.Pi+float64(gx)*0.1)*8
					cr := 152 - grad*36 + math.Cos(phase*2*math.Pi)*6
					cbPlane[cy*8+cx] = clampRangeU8(cb, 16, 240)
					crPlane[cy*8+cx] = clampRangeU8(cr, 16, 240)
				}
			}

			w.writeRawBytes(yPlane[:])
			w.writeRawBytes(cbPlane[:])
			w.writeRawBytes(crPlane[:])
		}
	}

	return h264NALFromRBSP(0x65, w.finishRBSP())
}

func mp4Box(kind string, parts ...[]byte) []byte {
	size := 8
	for _, p := range parts {
		size += len(p)
	}
	out := make([]byte, 0, size)
	out = binary.BigEndian.AppendUint32(out, uint32(size))
	out = append(out, kind[:4]...)
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

func mp4FullBox(kind string, version byte, flags uint32, parts ...[]byte) []byte {
	vf := []byte{version, byte(flags >> 16), byte(flags >> 8), byte(flags)}
	all := make([][]byte, 0, len(parts)+1)
	all = append(all, vf)
	all = append(all, parts...)
	return mp4Box(kind, all...)
}

func mp4IdentityMatrix() []byte {
	var b bytes.Buffer
	b.Write(u32be(0x00010000))
	b.Write(u32be(0))
	b.Write(u32be(0))
	b.Write(u32be(0))
	b.Write(u32be(0x00010000))
	b.Write(u32be(0))
	b.Write(u32be(0))
	b.Write(u32be(0))
	b.Write(u32be(0x40000000))
	return b.Bytes()
}

func u32be(v uint32) []byte {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], v)
	return b[:]
}

func u16be(v uint16) []byte {
	var b [2]byte
	binary.BigEndian.PutUint16(b[:], v)
	return b[:]
}

func lerpU8(a, b uint8, t float64) uint8 {
	return clampU8(float64(a)*(1-t) + float64(b)*t)
}

func clampU8(v float64) uint8 {
	return clampRangeU8(v, 0, 255)
}

func clampRangeU8(v, lo, hi float64) uint8 {
	if v < lo {
		return uint8(lo)
	}
	if v > hi {
		return uint8(hi)
	}
	return uint8(math.Round(v))
}
