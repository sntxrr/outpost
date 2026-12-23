#!/usr/bin/env python3
"""Deterministic synthetic fixture generators and FreeDesktop XDG thumbnail
validators for Outpost Drive real-desktop QA (Ticket #1306 / ADR-0039).

Uses Python 3 standard library only (zero committed large binary blobs and
zero third-party runtime dependencies).
"""

from __future__ import annotations

import base64
import hashlib
import struct
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Final

# Minimum size strictly exceeding Outpost Drive's 10 MiB cold thumbnailer guard.
DEFAULT_LARGE_FILE_BYTES: Final[int] = (10 * 1024 * 1024) + (512 * 1024)  # 10.5 MiB
CACHE_BLOCK_SIZE: Final[int] = 256 * 1024  # 256 KiB (outpost-drive-core CACHE_BLOCK_SIZE)

PNG_SIGNATURE: Final[bytes] = b"\x89PNG\r\n\x1a\n"
FREEDESKTOP_NORMAL_MAX_EDGE: Final[int] = 128
FREEDESKTOP_LARGE_MAX_EDGE: Final[int] = 256

THUMB_TEXT_URI: Final[str] = "Thumb::URI"
THUMB_TEXT_MTIME: Final[str] = "Thumb::MTime"
THUMB_TEXT_SIZE: Final[str] = "Thumb::Size"
OUTPOST_FALLBACK_TEXT_KEY: Final[str] = "Outpost::ThumbnailFallback"

# Canonical 64-byte verifiable markers placed at exact byte offset 256 KiB inside
# each >10 MiB fixture so tests prove ordinary reads (e.g., kioworker file.so)
# fetch exact real server bytes while thumbnailers are blocked with EIO.
PNG_MARKER_256K: Final[bytes] = (
    b"OUTPOST-QA-LARGE-PNG-256K-MARKER-REAL-SERVER-BYTES-TICKET-1306!!"
)
JPEG_MARKER_256K: Final[bytes] = (
    b"OUTPOST-QA-LARGE-JPG-256K-MARKER-REAL-SERVER-BYTES-TICKET-1306!!"
)
PDF_MARKER_256K: Final[bytes] = (
    b"OUTPOST-QA-LARGE-PDF-256K-MARKER-REAL-SERVER-BYTES-TICKET-1306!!"
)
MP4_MARKER_256K: Final[bytes] = (
    b"OUTPOST-QA-LARGE-MP4-256K-MARKER-REAL-SERVER-BYTES-TICKET-1306!!"
)

# Genuine 24x16 multi-block 4:2:0 YCbCr color baseline JPEG accepted by Go's
# `image/jpeg.Decode`, Qt `QImageReader`, `gdk-pixbuf`, and `glycin`.
_BASE_COLOR_420_JPEG: Final[bytes] = base64.b64decode(
    "/9j/2wCEAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMU"
    "FRUVDA8XGBYUGBIUFRQBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU"
    "FBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIABAAGAMBIgACEQEDEQH/xAGiAAABBQEBAQEBAQAA"
    "AAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGh"
    "CCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hp"
    "anN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV"
    "1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQAC"
    "AQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXx"
    "FxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqS"
    "k5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T1"
    "9vf4+fr/2gAMAwEAAhEDEQA/APEq7r4X/wDMT/7Zf+z14vX1n+wZ/wAzz/24/wDtxXV4g+G3+p/D"
    "WKzv637X2XJ7vJy35qkIfFzytbmvs72t5n2PEvH/APr/AJVW4a+q+w9vy+/z8/LySVT4eSF78lvi"
    "Vr31tZ59FfYdFfxr/rN/05/8m/8AtT8L/wCIVf8AUb/5T/8Atz//2Q=="
)

# Genuine 64x64 1-frame baseline H.264 MP4 (`ftyp` + `moov`/`trak`/`stco` + `free` + `mdat`)
# generated with `ffmpeg -movflags +faststart`. Expanding the `free` box before `mdat` and
# shifting `stco`'s chunk offset produces a 100% playable >10 MiB MP4 whose video frame
# (`mdat`) sits past 10 MiB so real video thumbnailers must seek past the 256 KiB guard.
_BASE_H264_MP4: Final[bytes] = base64.b64decode(
    "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMQbW9vdgAAAGxtdmhkAAAAAAAAAAAA"
    "AAAAAAAD6AAAAGQAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAA"
    "AABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAjp0cmFrAAAAXHRraGQAAAADAAAA"
    "AAAAAAAAAAABAAAAAAAAAGQAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAA"
    "AAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAABkAAAAAAABAAAA"
    "AAGybWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAABABVxAAAAAAALWhkbHIAAAAAAAAAAHZp"
    "ZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABXW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAA"
    "ACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAR1zdGJsAAAAuXN0c2QAAAAAAAAA"
    "AQAAAKlhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2"
    "My4yNC4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAAL2F2Y0MBQsAK/+EAF2dCwArZBCbARAAA"
    "AwAEAAADAFA8SJkgAQAFaMuDyyAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAADPgAAAAAAA"
    "AAAYc3R0cwAAAAAAAAABAAAAAQAABAAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0"
    "c3oAAAAAAAACmAAAAAEAAAAUc3RjbwAAAAAAAAABAAADQAAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAA"
    "IWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAA"
    "AQAAAABMYXZmNjMuMTYuMTAwAAAACGZyZWUAAAKgbWRhdAAAAnEGBf//bdxF6b3m2Ui3lizYINkj"
    "7u94MjY0IC0gY29yZSAxNjUgcjMyMjIgYjM1NjA1YSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMg"
    "LSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwg"
    "LSBvcHRpb25zOiBjYWJhYz0wIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDE6MHgxMTEg"
    "bWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5n"
    "ZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEg"
    "ZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0yIGxvb2thaGVhZF90aHJl"
    "YWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJh"
    "eV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50"
    "PTI1MCBrZXlpbnRfbWluPTEwIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhl"
    "YWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02"
    "OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAH2WIhA3xGKAAI78cAAR5I4AA"
    "iQycnJ1111111111114="
)

# Canonical fixture layout paths relative to the Drive mount root.
QA_ROOT_DIR: Final[str] = "DesktopQA"
LARGE_MEDIA_DIR: Final[str] = f"{QA_ROOT_DIR}/LargeMedia"
MULTI_SELECT_DIR: Final[str] = f"{QA_ROOT_DIR}/MultiSelect"
CONFLICTS_DIR: Final[str] = f"{QA_ROOT_DIR}/Conflicts"
IGNORED_REPO_DIR: Final[str] = f"{QA_ROOT_DIR}/LocalIgnoredRepo"

LARGE_PNG_REL: Final[str] = f"{LARGE_MEDIA_DIR}/large-photo.png"
LARGE_JPEG_REL: Final[str] = f"{LARGE_MEDIA_DIR}/large-camera.jpg"
LARGE_PDF_REL: Final[str] = f"{LARGE_MEDIA_DIR}/large-manual.pdf"
LARGE_MP4_REL: Final[str] = f"{LARGE_MEDIA_DIR}/large-clip.mp4"

CONFLICT_FILE_REL: Final[str] = f"{CONFLICTS_DIR}/quarterly-plan.md"

OBSIDIAN_NOTES_FILES: Final[dict[str, bytes]] = {
    "Notes/Welcome to Desktop QA.md": (
        b"# Outpost Drive Desktop QA\n\n"
        b"This note lives in `Notes/` alongside an `.obsidian/` vault directory.\n\n"
        b"- See [[2026-12-23]] for today's QA log.\n"
        b"- Large >10 MiB media fixtures live in `DesktopQA/LargeMedia/`.\n"
    ),
    "Notes/Daily/2026-12-23.md": (
        b"# 2026-12-23 Desktop QA Log\n\n"
        b"- Verify cold thumbnailer guard does not hydrate >10 MiB files.\n"
        b"- Verify theme-aware circle emblems in Light and Dark themes.\n"
    ),
}

OBSIDIAN_VAULT_FILES: Final[dict[str, bytes]] = {
    "Notes/.obsidian/app.json": b'{"livePreview":true,"showUnsupportedFiles":false}\n',
    "Notes/.obsidian/workspace.json": b'{"main":{"id":"desktop-qa","type":"split"}}\n',
    "Notes/.obsidian/.hidden-plugin-state": b"outpost-drive-desktop-qa-dotfile\n",
}

MULTI_SELECT_FILES: Final[dict[str, bytes]] = {
    f"{MULTI_SELECT_DIR}/alpha.txt": b"Alpha file for multi-select Available Offline, Free Up Space, and Share Link QA.\n",
    f"{MULTI_SELECT_DIR}/beta.txt": b"Beta file for multi-select Available Offline and Free Up Space QA.\n",
    f"{MULTI_SELECT_DIR}/gamma.txt": b"Gamma file for multi-select Available Offline and Free Up Space QA.\n",
}

# Local-only ignored entries created inside the mounted Outpost Drive folder.
# None of these may ever create Pending Changes or appear on the Outpost server.
LOCAL_IGNORED_FILES: Final[dict[str, bytes]] = {
    f"{IGNORED_REPO_DIR}/.git/HEAD": b"ref: refs/heads/main\n",
    f"{IGNORED_REPO_DIR}/.git/config": (
        b"[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n"
    ),
    f"{IGNORED_REPO_DIR}/.git/objects/info/packs": b"",
    f"{IGNORED_REPO_DIR}/.~lock.report.docx#": b"alice,qa-desktop,2026-12-23 12:00,file:///home/alice;\n",
    f"{IGNORED_REPO_DIR}/.DS_Store": b"\x00\x00\x00\x01Bud1-desktop-qa-ignored",
    f"{IGNORED_REPO_DIR}/draft.swp": b"b0VIM 9.1 desktop-qa swap file (must stay local-only)\n",
    f"{IGNORED_REPO_DIR}/notes.md~": b"editor backup file (must stay local-only)\n",
    f"{IGNORED_REPO_DIR}/#autosave.md#": b"emacs autosave file (must stay local-only)\n",
}


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    if len(chunk_type) != 4:
        raise ValueError(f"PNG chunk type must be 4 bytes, got {chunk_type!r}")
    crc = zlib.crc32(chunk_type)
    crc = zlib.crc32(data, crc) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def generate_large_png(
    total_bytes: int = DEFAULT_LARGE_FILE_BYTES,
    width: int = 320,
    height: int = 320,
    marker_at_256k: bytes = PNG_MARKER_256K,
) -> bytes:
    """Generates a spec-valid, >10 MiB 320x320 RGBA PNG whose `IDAT` image data
    stream itself spans past the 256 KiB block-0 boundary (using uncompressed zlib
    stored blocks, ~410 KiB of pixel data), followed by an ancillary `ouTp` padding
    chunk bringing total size to `total_bytes` (>10 MiB).

    Because `IDAT` spans well past 256 KiB, any real PNG decoder (`QImageReader`,
    `gdk-pixbuf`, `glycin`) attempting to decode the raw file must read past
    block 0 and genuinely exercise the >10 MiB thumbnailer guard, while Go's
    `image/png` decodes it in milliseconds to generate the server thumbnail.
    """
    if total_bytes <= 10 * 1024 * 1024:
        raise ValueError("total_bytes must be strictly larger than 10 MiB")

    # Build a recognizable gradient + grid RGBA image so real desktops show a crisp preview.
    rows = bytearray()
    for y in range(height):
        rows.append(0)  # PNG filter type 0 (None)
        for x in range(width):
            checker = ((x // 24) + (y // 24)) % 2 == 0
            r = (40 + (x * 180) // max(1, width - 1)) if checker else 28
            g = (90 + (y * 130) // max(1, height - 1)) if checker else 72
            b = 205 if checker else 155
            rows.extend((r, g, b, 255))

    ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    # level=0 produces valid RFC 1950 zlib stored blocks (~410 KiB for 320x320 RGBA),
    # guaranteeing IDAT extends past CACHE_BLOCK_SIZE (256 KiB).
    idat_data = zlib.compress(bytes(rows), level=0)

    prefix = PNG_SIGNATURE + _png_chunk(b"IHDR", ihdr_data) + _png_chunk(b"IDAT", idat_data)
    if len(prefix) <= CACHE_BLOCK_SIZE:
        raise ValueError(
            f"PNG IDAT must extend past 256 KiB to exercise thumbnailer guard (got {len(prefix)} bytes)"
        )
    iend = _png_chunk(b"IEND", b"")

    padding_data_len = total_bytes - len(prefix) - len(iend) - 12  # 12 = len + type + crc
    if padding_data_len <= len(marker_at_256k):
        raise ValueError("total_bytes too small to fit ancillary padding chunk")

    payload = bytearray(b"P" * padding_data_len)
    payload[: len(marker_at_256k)] = marker_at_256k

    out = prefix + _png_chunk(b"ouTp", bytes(payload)) + iend
    assert len(out) == total_bytes
    return out


def generate_large_jpeg(
    total_bytes: int = DEFAULT_LARGE_FILE_BYTES,
    marker_at_256k: bytes = JPEG_MARKER_256K,
) -> bytes:
    """Generates a valid >10 MiB baseline 4:2:0 color JPEG keeping `SOI + DQT + SOF0 + DHT`
    at the very beginning (so `DecodeConfig` and `inspectNativeImage` read dimensions within
    the first 1 KiB) and inserting standard JPEG `COM` (0xFF 0xFE) comment segments right
    before `SOS` (`0xFF 0xDA`), with `marker_at_256k` placed at exact file offset 256 KiB.

    Decodes cleanly in Go `image/jpeg.Decode`, Qt `QImageReader`, `gdk-pixbuf`,
    and `glycin`.
    """
    if total_bytes <= CACHE_BLOCK_SIZE + len(marker_at_256k) + len(_BASE_COLOR_420_JPEG) + 128:
        raise ValueError("total_bytes must exceed 256 KiB + base JPEG size")

    # Walk JPEG markers cleanly to locate the true SOS (0xFF 0xDA) marker.
    pos = 2
    sos_idx = -1
    while pos + 4 <= len(_BASE_COLOR_420_JPEG):
        if _BASE_COLOR_420_JPEG[pos] != 0xFF:
            raise ValueError(f"corrupt base JPEG marker at offset {pos}")
        marker = _BASE_COLOR_420_JPEG[pos + 1]
        if marker == 0xDA:
            sos_idx = pos
            break
        seg_len = struct.unpack(">H", _BASE_COLOR_420_JPEG[pos + 2 : pos + 4])[0]
        pos += 2 + seg_len
    if sos_idx < 0:
        raise ValueError("base JPEG missing SOS marker")

    prefix = _BASE_COLOR_420_JPEG[:sos_idx]
    rest = _BASE_COLOR_420_JPEG[sos_idx:]
    assert prefix.startswith(b"\xff\xd8") and rest.endswith(b"\xff\xd9")

    # Fill total_bytes - len(_BASE_COLOR_420_JPEG) bytes with valid COM (0xFF 0xFE) segments.
    # Each COM segment is 4 header bytes (0xFF, 0xFE, len_hi, len_lo) + payload_len bytes,
    # where segment length field = payload_len + 2 (max 65535 -> max payload 65533).
    needed = total_bytes - len(_BASE_COLOR_420_JPEG)
    max_seg_total = 65535 + 2  # 4 + 65533 = 65537 bytes total

    out = bytearray(prefix)
    remaining = needed
    while remaining > 0:
        cur_pos = len(out)
        # Ensure we don't split the 256 KiB marker across a 4-byte COM header.
        if cur_pos < CACHE_BLOCK_SIZE < cur_pos + 4:
            raise AssertionError("COM header collided with 256 KiB marker offset")

        if remaining <= max_seg_total:
            seg_total = remaining
        else:
            seg_total = min(max_seg_total, remaining - 4)
            # If the end of this segment would land too close to (or split) the 256 KiB marker,
            # end this segment 128 bytes before 256 KiB so the marker sits squarely inside the
            # next segment's payload with plenty of margin.
            next_pos = cur_pos + seg_total
            marker_end = CACHE_BLOCK_SIZE + len(marker_at_256k)
            if cur_pos < CACHE_BLOCK_SIZE and (CACHE_BLOCK_SIZE - 4) <= next_pos < marker_end:
                seg_total = (CACHE_BLOCK_SIZE - 128) - cur_pos

        payload_len = seg_total - 4
        if payload_len < 0:
            raise ValueError("cannot partition JPEG COM padding cleanly")

        seg_len_field = payload_len + 2
        out.extend(b"\xff\xfe")
        out.extend(struct.pack(">H", seg_len_field))
        data_start = len(out)
        data_end = data_start + payload_len
        seg_payload = bytearray(b"J" * payload_len)

        if data_start <= CACHE_BLOCK_SIZE and CACHE_BLOCK_SIZE + len(marker_at_256k) <= data_end:
            rel = CACHE_BLOCK_SIZE - data_start
            seg_payload[rel : rel + len(marker_at_256k)] = marker_at_256k

        out.extend(seg_payload)
        remaining -= seg_total

    out.extend(rest)
    result = bytes(out)
    assert len(result) == total_bytes
    assert result[CACHE_BLOCK_SIZE : CACHE_BLOCK_SIZE + len(marker_at_256k)] == marker_at_256k
    return result


def generate_large_pdf(
    total_bytes: int = DEFAULT_LARGE_FILE_BYTES,
    marker_at_256k: bytes = PDF_MARKER_256K,
) -> bytes:
    """Generates a valid PDF 1.4 document strictly >10 MiB with a real rendered
    first page, valid `xref` byte offsets, and `marker_at_256k` at exact file
    offset 256 KiB inside an unreferenced binary stream object.
    """
    if total_bytes <= CACHE_BLOCK_SIZE + len(marker_at_256k) + 4096:
        raise ValueError("total_bytes too small for valid >10 MiB PDF")

    header = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"
    content_stream = (
        b"BT\n"
        b"/F1 20 Tf\n"
        b"72 720 Td\n"
        b"(Outpost Drive Desktop QA - Large PDF Fixture >10 MiB) Tj\n"
        b"0 -28 Td\n"
        b"/F1 12 Tf\n"
        b"(Cold thumbnailer reads past 256 KiB must never hydrate this file.) Tj\n"
        b"ET\n"
    )
    objects_before_pad = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        (
            b"3 0 obj\n"
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\n"
            b"endobj\n"
        ),
        b"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        (
            f"5 0 obj\n<< /Length {len(content_stream)} >>\nstream\n".encode("ascii")
            + content_stream
            + b"endstream\nendobj\n"
        ),
    ]

    prefix = bytearray(header)
    offsets: list[int] = []
    for obj in objects_before_pad:
        offsets.append(len(prefix))
        prefix.extend(obj)

    # Object 6 holds the deterministic padding stream sized so final PDF >= total_bytes.
    obj6_offset = len(prefix)
    offsets.append(obj6_offset)

    # Reserve exact xref + trailer length by iterating once (deterministic fixed width).
    def _build_with_stream_len(stream_len: int) -> bytes:
        obj6_head = f"6 0 obj\n<< /Length {stream_len} >>\nstream\n".encode("ascii")
        stream_start = obj6_offset + len(obj6_head)
        if stream_start > CACHE_BLOCK_SIZE:
            raise ValueError("PDF prefix exceeds 256 KiB marker offset")

        stream_data = bytearray(b"D" * stream_len)
        rel = CACHE_BLOCK_SIZE - stream_start
        stream_data[rel : rel + len(marker_at_256k)] = marker_at_256k

        body = bytes(prefix) + obj6_head + bytes(stream_data) + b"\nendstream\nendobj\n"
        xref_offset = len(body)
        xref_lines = [b"xref\n", f"0 {len(offsets) + 1}\n".encode("ascii"), b"0000000000 65535 f \n"]
        for off in offsets:
            xref_lines.append(f"{off:010d} 00000 n \n".encode("ascii"))
        trailer = (
            f"trailer\n<< /Size {len(offsets) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref_offset}\n%%EOF\n"
        ).encode("ascii")
        return body + b"".join(xref_lines) + trailer

    # First pass to measure exact overhead of obj6 framing + xref + trailer.
    probe = _build_with_stream_len(CACHE_BLOCK_SIZE + 1024)
    overhead = len(probe) - (CACHE_BLOCK_SIZE + 1024)
    target_stream_len = total_bytes - overhead
    result = _build_with_stream_len(target_stream_len)
    # Adjust if digit count of stream_len or xref_offset shifted by 1-2 bytes.
    if len(result) != total_bytes:
        target_stream_len += total_bytes - len(result)
        result = _build_with_stream_len(target_stream_len)

    assert len(result) == total_bytes
    assert result.startswith(b"%PDF-1.4\n")
    assert result.endswith(b"%%EOF\n")
    assert result[CACHE_BLOCK_SIZE : CACHE_BLOCK_SIZE + len(marker_at_256k)] == marker_at_256k
    return result


def _mp4_box(box_type: bytes, payload: bytes) -> bytes:
    if len(box_type) != 4:
        raise ValueError(f"MP4 box type must be 4 bytes, got {box_type!r}")
    return struct.pack(">I", 8 + len(payload)) + box_type + payload


def generate_large_mp4(
    total_bytes: int = DEFAULT_LARGE_FILE_BYTES,
    marker_at_256k: bytes = MP4_MARKER_256K,
) -> bytes:
    """Generates a genuine playable >10 MiB H.264 MP4 (`ftyp` + `moov`/`trak`/`stco`
    + expanded `free` box + `mdat`) with `marker_at_256k` at exact file offset 256 KiB
    and the video frame `mdat` placed past 10 MiB (with `stco` chunk offset updated).
    """
    if total_bytes <= CACHE_BLOCK_SIZE + len(marker_at_256k) + len(_BASE_H264_MP4) + 512:
        raise ValueError("total_bytes too small for >10 MiB MP4 fixture")

    # Walk top-level boxes of `_BASE_H264_MP4`: ftyp, moov, free, mdat.
    boxes: list[tuple[bytes, bytes]] = []
    pos = 0
    while pos < len(_BASE_H264_MP4):
        sz = struct.unpack(">I", _BASE_H264_MP4[pos : pos + 4])[0]
        bt = _BASE_H264_MP4[pos + 4 : pos + 8]
        boxes.append((bt, _BASE_H264_MP4[pos : pos + sz]))
        pos += sz
    if [bt for bt, _ in boxes] != [b"ftyp", b"moov", b"free", b"mdat"]:
        raise ValueError(f"unexpected base MP4 box layout: {[bt for bt, _ in boxes]!r}")

    ftyp_box = boxes[0][1]
    moov_box = bytearray(boxes[1][1])
    orig_free_len = len(boxes[2][1])
    mdat_box = boxes[3][1]

    delta = total_bytes - len(_BASE_H264_MP4)
    new_free_payload_len = (orig_free_len - 8) + delta

    # Shift every chunk offset inside `moov`'s `stco` box by `delta` so `mdat` stays playable.
    stco_pos = moov_box.index(b"stco")
    entry_count = struct.unpack(">I", moov_box[stco_pos + 8 : stco_pos + 12])[0]
    for i in range(entry_count):
        off_idx = stco_pos + 12 + (4 * i)
        orig_off = struct.unpack(">I", moov_box[off_idx : off_idx + 4])[0]
        struct.pack_into(">I", moov_box, off_idx, orig_off + delta)

    prefix = ftyp_box + bytes(moov_box)
    free_payload_offset = len(prefix) + 8
    if free_payload_offset > CACHE_BLOCK_SIZE:
        raise ValueError("MP4 prefix exceeds 256 KiB marker offset")

    free_payload = bytearray(b"V" * new_free_payload_len)
    rel = CACHE_BLOCK_SIZE - free_payload_offset
    free_payload[rel : rel + len(marker_at_256k)] = marker_at_256k
    free_box = _mp4_box(b"free", bytes(free_payload))

    out = prefix + free_box + mdat_box
    assert len(out) == total_bytes
    assert out[4:8] == b"ftyp"
    assert out[CACHE_BLOCK_SIZE : CACHE_BLOCK_SIZE + len(marker_at_256k)] == marker_at_256k
    return out


# ---------------------------------------------------------------------------
# FreeDesktop Thumbnail Managing Standard helpers (matching outpost-drive-fuse)
# ---------------------------------------------------------------------------

_GLIB_URI_UNENCODED: Final[frozenset[int]] = frozenset(
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/-._~!$&'()*+,:=@"
)


def file_uri_for_path(abs_path: Path | str) -> str:
    """Converts an absolute POSIX path to a canonical FreeDesktop `file://` URI
    matching GLib `g_filename_to_uri` and `outpost_drive_fuse::file_uri_for_path`.
    """
    p = Path(abs_path)
    if not p.is_absolute():
        raise ValueError(f"file_uri_for_path requires an absolute path, got {abs_path!r}")
    # Normalize `.` and `..` without resolving host symlinks in the FUSE path.
    parts: list[str] = []
    for part in p.parts:
        if part in ("/", ""):
            continue
        if part == ".":
            continue
        if part == "..":
            if parts:
                parts.pop()
            continue
        parts.append(part)
    normalized = "/" + "/".join(parts)
    raw = normalized.encode("utf-8", errors="surrogateescape")
    encoded = "".join(
        chr(b) if b in _GLIB_URI_UNENCODED else f"%{b:02X}" for b in raw
    )
    return f"file://{encoded}"


def thumbnail_md5_filename(uri: str) -> str:
    """Returns `<md5(uri)>.png` per the FreeDesktop Thumbnail Managing Standard."""
    return f"{hashlib.md5(uri.encode('utf-8')).hexdigest()}.png"


@dataclass(frozen=True)
class ParsedPngThumbnail:
    width: int
    height: int
    text_chunks: dict[str, str]
    has_compressed_thumb_chunks: bool

    @property
    def is_fallback_icon(self) -> bool:
        return OUTPOST_FALLBACK_TEXT_KEY in self.text_chunks


def parse_and_validate_png(raw: bytes) -> ParsedPngThumbnail:
    """Validates a full PNG byte stream (signature, IHDR, IDAT, IEND, every chunk
    CRC-32) and extracts plain uncompressed `tEXt` chunks, flagging any compressed
    `zTXt`/`iTXt` `Thumb::*` chunks forbidden by Folio/Dolphin/Nautilus.
    """
    if len(raw) < 8 or raw[:8] != PNG_SIGNATURE:
        raise ValueError("missing PNG signature")

    pos = 8
    width = 0
    height = 0
    saw_ihdr = False
    saw_idat = False
    saw_iend = False
    text_chunks: dict[str, str] = {}
    has_compressed_thumb_chunks = False

    while pos < len(raw):
        if pos + 12 > len(raw):
            raise ValueError("truncated PNG chunk header")
        chunk_len = struct.unpack(">I", raw[pos : pos + 4])[0]
        chunk_type = raw[pos + 4 : pos + 8]
        data_start = pos + 8
        data_end = data_start + chunk_len
        crc_end = data_end + 4
        if crc_end > len(raw):
            raise ValueError("truncated PNG chunk payload")

        data = raw[data_start:data_end]
        stored_crc = struct.unpack(">I", raw[data_end:crc_end])[0]
        computed_crc = zlib.crc32(data, zlib.crc32(chunk_type)) & 0xFFFFFFFF
        if stored_crc != computed_crc:
            raise ValueError(
                f"PNG chunk {chunk_type!r} CRC mismatch: stored={stored_crc:#x} computed={computed_crc:#x}"
            )

        if not saw_ihdr:
            if chunk_type != b"IHDR" or chunk_len != 13:
                raise ValueError("first PNG chunk must be 13-byte IHDR")
            width, height = struct.unpack(">II", data[:8])
            if width == 0 or height == 0:
                raise ValueError("PNG IHDR has zero dimension")
            saw_ihdr = True
        else:
            if chunk_type == b"IDAT":
                saw_idat = True
            elif chunk_type == b"tEXt":
                nul = data.find(b"\x00")
                if nul != -1:
                    key = data[:nul].decode("latin-1")
                    val = data[nul + 1 :].decode("latin-1")
                    text_chunks[key] = val
            elif chunk_type in (b"zTXt", b"iTXt"):
                kw = data.split(b"\x00", 1)[0]
                if kw.startswith(b"Thumb::"):
                    has_compressed_thumb_chunks = True
            elif chunk_type == b"IEND":
                saw_iend = True
                break

        pos = crc_end

    if not (saw_ihdr and saw_idat and saw_iend):
        raise ValueError("PNG missing required IHDR, IDAT, or IEND chunk")

    return ParsedPngThumbnail(
        width=width,
        height=height,
        text_chunks=text_chunks,
        has_compressed_thumb_chunks=has_compressed_thumb_chunks,
    )
