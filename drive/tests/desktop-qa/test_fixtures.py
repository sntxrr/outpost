"""Unit tests for synthetic >10 MiB desktop QA fixtures and XDG PNG validators."""

from __future__ import annotations

import hashlib
import struct
import sys
import zlib
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import fixtures  # noqa: E402


def test_large_png_is_valid_above_10mib_with_idat_past_256k() -> None:
    data = fixtures.generate_large_png()
    assert len(data) == fixtures.DEFAULT_LARGE_FILE_BYTES
    assert len(data) > 10 * 1024 * 1024

    # Verify IDAT spans past 256 KiB so real PNG decoders must cross block 0.
    pos = 8
    idat_end = 0
    while pos < len(data):
        clen = struct.unpack(">I", data[pos : pos + 4])[0]
        ctype = data[pos + 4 : pos + 8]
        if ctype == b"IDAT":
            idat_end = pos + 12 + clen
        pos += 12 + clen
    assert idat_end > fixtures.CACHE_BLOCK_SIZE, f"IDAT must extend past 256 KiB, got {idat_end}"

    parsed = fixtures.parse_and_validate_png(data)
    assert parsed.width == 320
    assert parsed.height == 320
    assert not parsed.has_compressed_thumb_chunks
    assert not parsed.is_fallback_icon


def test_large_jpeg_is_valid_above_10mib_with_256k_marker() -> None:
    data = fixtures.generate_large_jpeg()
    assert len(data) == fixtures.DEFAULT_LARGE_FILE_BYTES
    assert len(data) > 10 * 1024 * 1024
    assert data[:2] == b"\xff\xd8"
    assert data[-2:] == b"\xff\xd9"

    # Walk every JPEG marker segment up to SOS and confirm SOF0 appears within the first 1 KiB.
    pos = 2
    sof0_offset = -1
    sos_offset = -1
    while pos + 4 <= len(data):
        assert data[pos] == 0xFF, f"expected 0xFF marker at {pos}"
        marker = data[pos + 1]
        if marker == 0xC0:
            sof0_offset = pos
        if marker == 0xDA:
            sos_offset = pos
            break
        seg_len = struct.unpack(">H", data[pos + 2 : pos + 4])[0]
        assert seg_len >= 2
        pos += 2 + seg_len
    assert 0 < sof0_offset < 1024, f"SOF0 must appear in first 1 KiB, got {sof0_offset}"
    assert sos_offset > fixtures.CACHE_BLOCK_SIZE
    assert data[
        fixtures.CACHE_BLOCK_SIZE : fixtures.CACHE_BLOCK_SIZE + len(fixtures.JPEG_MARKER_256K)
    ] == fixtures.JPEG_MARKER_256K


def test_large_pdf_is_valid_above_10mib_with_xref_and_256k_marker() -> None:
    data = fixtures.generate_large_pdf()
    assert len(data) == fixtures.DEFAULT_LARGE_FILE_BYTES
    assert len(data) > 10 * 1024 * 1024
    assert data.startswith(b"%PDF-1.4\n")
    assert data.endswith(b"%%EOF\n")
    assert b"\nxref\n" in data
    assert b"/Type /Catalog" in data
    assert data[
        fixtures.CACHE_BLOCK_SIZE : fixtures.CACHE_BLOCK_SIZE + len(fixtures.PDF_MARKER_256K)
    ] == fixtures.PDF_MARKER_256K


def test_large_mp4_is_valid_above_10mib_with_trak_stco_and_256k_marker() -> None:
    data = fixtures.generate_large_mp4()
    assert len(data) == fixtures.DEFAULT_LARGE_FILE_BYTES
    assert len(data) > 10 * 1024 * 1024

    # Walk top-level ISO BMFF boxes and confirm exact total length coverage.
    pos = 0
    box_spans: dict[bytes, tuple[int, int]] = {}
    box_types: list[bytes] = []
    while pos < len(data):
        size = struct.unpack(">I", data[pos : pos + 4])[0]
        box_type = data[pos + 4 : pos + 8]
        assert size >= 8
        box_types.append(box_type)
        box_spans[box_type] = (pos, size)
        pos += size
    assert pos == len(data)
    assert box_types == [b"ftyp", b"moov", b"free", b"mdat"]

    # Verify moov carries a real video trak and stco points directly into mdat (>10 MiB).
    moov_start, moov_size = box_spans[b"moov"]
    moov = data[moov_start : moov_start + moov_size]
    assert b"trak" in moov and b"avc1" in moov
    stco_pos = moov.index(b"stco")
    chunk_off = struct.unpack(">I", moov[stco_pos + 12 : stco_pos + 16])[0]
    mdat_start, mdat_size = box_spans[b"mdat"]
    assert mdat_start < chunk_off < mdat_start + mdat_size
    assert chunk_off > 10 * 1024 * 1024

    assert data[
        fixtures.CACHE_BLOCK_SIZE : fixtures.CACHE_BLOCK_SIZE + len(fixtures.MP4_MARKER_256K)
    ] == fixtures.MP4_MARKER_256K


def test_file_uri_and_md5_match_freedesktop_glib_rules() -> None:
    uri = fixtures.file_uri_for_path("/home/alice/Outpost Drive/DesktopQA/LargeMedia/large-photo.png")
    assert uri == "file:///home/alice/Outpost%20Drive/DesktopQA/LargeMedia/large-photo.png"
    expected_md5 = hashlib.md5(uri.encode("utf-8")).hexdigest()
    assert fixtures.thumbnail_md5_filename(uri) == f"{expected_md5}.png"

    with pytest.raises(ValueError):
        fixtures.file_uri_for_path("relative/path.png")


def test_png_validator_flags_crc_error_and_compressed_thumb_chunks() -> None:
    # Build minimal valid PNG with a plain tEXt chunk and a zTXt Thumb::URI chunk.
    ihdr = fixtures._png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0))
    idat = fixtures._png_chunk(b"IDAT", zlib.compress(b"\x00\x01\x02\x03\xff"))
    iend = fixtures._png_chunk(b"IEND", b"")

    plain_text = fixtures._png_chunk(b"tEXt", b"Thumb::URI\x00file:///a.png")
    fb_text = fixtures._png_chunk(b"tEXt", b"Outpost::ThumbnailFallback\x001")
    valid_fb = fixtures.PNG_SIGNATURE + ihdr + plain_text + fb_text + idat + iend
    parsed = fixtures.parse_and_validate_png(valid_fb)
    assert parsed.text_chunks["Thumb::URI"] == "file:///a.png"
    assert parsed.is_fallback_icon is True
    assert parsed.has_compressed_thumb_chunks is False

    bad_ztxt = fixtures._png_chunk(b"zTXt", b"Thumb::URI\x00\x00" + zlib.compress(b"file:///a.png"))
    compressed_png = fixtures.PNG_SIGNATURE + ihdr + bad_ztxt + idat + iend
    parsed_bad = fixtures.parse_and_validate_png(compressed_png)
    assert parsed_bad.has_compressed_thumb_chunks is True

    corrupted = bytearray(valid_fb)
    corrupted[-5] ^= 0xFF
    with pytest.raises(ValueError, match="CRC mismatch"):
        fixtures.parse_and_validate_png(bytes(corrupted))
