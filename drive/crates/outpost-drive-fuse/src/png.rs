//! Pure-Rust FreeDesktop thumbnail PNG framing, plain uncompressed `tEXt` chunk
//! injection (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`), RFC 1951 inflate +
//! downscaling to FreeDesktop `normal` (<= 128 px) and `large` (<= 256 px) bounds,
//! fallback file-type icon PNG encoder, RFC 1321 MD5, IEEE CRC-32, and Adler-32
//! (Ticket #1294 / ADR-0039).
//!
//! Zero external image or compression crates are required, and `tEXt` chunks are
//! guaranteed plain uncompressed (never `zTXt` or `iTXt`) as required by Folio,
//! Dolphin KIO, and Nautilus.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use crate::error::{FuseError, Result};
use crate::jpeg::decode_baseline_jpeg;

/// Standard 8-byte PNG file signature.
pub const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// FreeDesktop Thumbnail Managing Standard required PNG `tEXt` keys.
pub const THUMB_TEXT_URI: &str = "Thumb::URI";
pub const THUMB_TEXT_MTIME: &str = "Thumb::MTime";
pub const THUMB_TEXT_SIZE: &str = "Thumb::Size";

/// Internal `tEXt` marker stamped ONLY on cold fallback file-type icon PNGs so
/// `XdgThumbnailCache::has_valid_cached_thumbnail` never mistakes a fallback icon
/// for a real server thumbnail across daemon restarts or transient fetch failures.
pub const OUTPOST_FALLBACK_TEXT_KEY: &str = "Outpost::ThumbnailFallback";

/// FreeDesktop Thumbnail Managing Standard max longest edge for `thumbnails/normal/`.
pub const FREEDESKTOP_NORMAL_MAX_EDGE: u32 = 128;

/// FreeDesktop Thumbnail Managing Standard max longest edge for `thumbnails/large/`.
pub const FREEDESKTOP_LARGE_MAX_EDGE: u32 = 256;

/// Maximum accepted pixel edge for incoming server thumbnail PNGs.
pub const MAX_THUMBNAIL_PNG_DIM: u32 = 4096;

/// Maximum accepted decoded raw pixel buffer size (64 MiB) for PNG inflation.
const MAX_DECODED_SCANLINE_BYTES: usize = 64 * 1024 * 1024;

/// Maximum header bytes read during fast header-only PNG `tEXt` metadata checks
/// (stops at `IDAT` so warm `readdir` checks never read full pixel payloads).
const MAX_HEADER_PROBE_BYTES: usize = 64 * 1024;

/// Metadata stamped into plain uncompressed PNG `tEXt` chunks per the FreeDesktop
/// Thumbnail Managing Standard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThumbnailMetadata {
    /// Canonical percent-encoded `file://` URI of the target file on the FUSE mount.
    pub uri: String,
    /// File modification time in Unix seconds (`stat.st_mtime`).
    pub mtime_secs: i64,
    /// Logical file size in bytes (`stat.st_size`).
    pub size_bytes: u64,
}

/// Pair of spec-compliant FreeDesktop PNG payloads sized for `normal/` (<= 128 px)
/// and `large/` (<= 256 px).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedXdgThumbnails {
    pub normal_png: Vec<u8>,
    pub large_png: Vec<u8>,
}

/// Visual category for the cold-fallback file-type icon PNG written when a large
/// `online_only` file's server thumbnail is not ready within 2 seconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FallbackIconCategory {
    Image,
    Video,
    Pdf,
    Audio,
    Generic,
}

impl FallbackIconCategory {
    /// Classifies a file's fallback icon category from its MIME type or extension.
    pub fn from_metadata(rel_path: &str, mime_type: Option<&str>) -> Self {
        if let Some(mime) = mime_type
            .and_then(|m| m.split(';').next())
            .map(|m| m.trim().to_ascii_lowercase())
        {
            if mime.starts_with("image/") {
                return Self::Image;
            }
            if mime.starts_with("video/") {
                return Self::Video;
            }
            if mime == "application/pdf" {
                return Self::Pdf;
            }
            if mime.starts_with("audio/") {
                return Self::Audio;
            }
        }
        let ext = rel_path
            .rsplit('.')
            .next()
            .filter(|_| rel_path.contains('.'))
            .map(|e| e.to_ascii_lowercase());
        match ext.as_deref() {
            Some(
                "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "bmp" | "tif" | "tiff" | "heic"
                | "heif" | "dng" | "cr2" | "cr3" | "nef" | "arw" | "svg",
            ) => Self::Image,
            Some("mp4" | "m4v" | "mov" | "webm" | "mkv" | "avi" | "ogv" | "wmv" | "flv") => {
                Self::Video
            }
            Some("pdf") => Self::Pdf,
            Some("mp3" | "flac" | "wav" | "ogg" | "oga" | "m4a" | "aac" | "opus") => Self::Audio,
            _ => Self::Generic,
        }
    }
}

/// Parsed summary of a PNG file's structural header and text metadata chunks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPngSummary {
    pub width: u32,
    pub height: u32,
    pub text_chunks: BTreeMap<String, String>,
    pub has_compressed_thumb_chunks: bool,
}

impl ParsedPngSummary {
    /// Returns `true` when this PNG carries Outpost's fallback icon marker chunk.
    pub fn is_fallback_icon(&self) -> bool {
        self.text_chunks.contains_key(OUTPOST_FALLBACK_TEXT_KEY)
    }
}

/// Computes the 32-character lowercase hex RFC 1321 MD5 digest of `input`.
/// Used exclusively for FreeDesktop Thumbnail Managing Standard filenames
/// (`$XDG_CACHE_HOME/thumbnails/{normal,large}/<md5(file://...)>.png`).
pub fn md5_hex(input: &[u8]) -> String {
    const SHIFTS: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76a_a478,
        0xe8c7_b756,
        0x2420_70db,
        0xc1bd_ceee,
        0xf57c_0faf,
        0x4787_c62a,
        0xa830_4613,
        0xfd46_9501,
        0x6980_98d8,
        0x8b44_f7af,
        0xffff_5bb1,
        0x895c_d7be,
        0x6b90_1122,
        0xfd98_7193,
        0xa679_438e,
        0x49b4_0821,
        0xf61e_2562,
        0xc040_b340,
        0x265e_5a51,
        0xe9b6_c7aa,
        0xd62f_105d,
        0x0244_1453,
        0xd8a1_e681,
        0xe7d3_fbc8,
        0x21e1_cde6,
        0xc337_07d6,
        0xf4d5_0d87,
        0x455a_14ed,
        0xa9e3_e905,
        0xfcef_a3f8,
        0x676f_02d9,
        0x8d2a_4c8a,
        0xfffa_3942,
        0x8771_f681,
        0x6d9d_6122,
        0xfde5_380c,
        0xa4be_ea44,
        0x4bde_cfa9,
        0xf6bb_4b60,
        0xbebf_bc70,
        0x289b_7ec6,
        0xeaa1_27fa,
        0xd4ef_3085,
        0x0488_1d05,
        0xd9d4_d039,
        0xe6db_99e5,
        0x1fa2_7cf8,
        0xc4ac_5665,
        0xf429_2244,
        0x432a_ff97,
        0xab94_23a7,
        0xfc93_a039,
        0x655b_59c3,
        0x8f0c_cc92,
        0xffef_f47d,
        0x8584_5dd1,
        0x6fa8_7e4f,
        0xfe2c_e6e0,
        0xa301_4314,
        0x4e08_11a1,
        0xf753_7e82,
        0xbd3a_f235,
        0x2ad7_d2bb,
        0xeb86_d391,
    ];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(input.len() + 72);
    msg.extend_from_slice(input);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());

    let mut a0: u32 = 0x6745_2301;
    let mut b0: u32 = 0xefcd_ab89;
    let mut c0: u32 = 0x98ba_dcfe;
    let mut d0: u32 = 0x1032_5476;

    for chunk in msg.as_chunks::<64>().0 {
        let mut m = [0u32; 16];
        for (i, word) in m.iter_mut().enumerate() {
            let base = i * 4;
            *word = u32::from_le_bytes([
                chunk[base],
                chunk[base + 1],
                chunk[base + 2],
                chunk[base + 3],
            ]);
        }

        let mut a = a0;
        let mut b = b0;
        let mut c = c0;
        let mut d = d0;

        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | ((!b) & d), i),
                16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            let sum = a.wrapping_add(f).wrapping_add(K[i]).wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(SHIFTS[i]));
            a = temp;
        }

        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut digest = [0u8; 16];
    digest[0..4].copy_from_slice(&a0.to_le_bytes());
    digest[4..8].copy_from_slice(&b0.to_le_bytes());
    digest[8..12].copy_from_slice(&c0.to_le_bytes());
    digest[12..16].copy_from_slice(&d0.to_le_bytes());

    let mut hex = String::with_capacity(32);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Computes the IEEE 802.3 CRC-32 checksum used by PNG chunks.
pub fn crc32(data: &[u8]) -> u32 {
    crc32_update(0xFFFF_FFFF, data) ^ 0xFFFF_FFFF
}

fn crc32_update(mut crc: u32, data: &[u8]) -> u32 {
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    crc
}

/// Computes the RFC 1950 Adler-32 checksum used at the end of a zlib stream.
pub fn adler32(data: &[u8]) -> u32 {
    const MOD_ADLER: u32 = 65_521;
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for &byte in data {
        a = (a + u32::from(byte)) % MOD_ADLER;
        b = (b + a) % MOD_ADLER;
    }
    (b << 16) | a
}

fn append_png_chunk(out: &mut Vec<u8>, chunk_type: [u8; 4], data: &[u8]) -> Result<()> {
    let len = u32::try_from(data.len()).map_err(|_| FuseError::InvalidThumbnail {
        detail: "PNG chunk exceeds u32 length".to_string(),
    })?;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(&chunk_type);
    out.extend_from_slice(data);
    let mut crc = crc32_update(0xFFFF_FFFF, &chunk_type);
    crc = crc32_update(crc, data) ^ 0xFFFF_FFFF;
    out.extend_from_slice(&crc.to_be_bytes());
    Ok(())
}

fn append_text_chunk(out: &mut Vec<u8>, keyword: &str, value: &str) -> Result<()> {
    let mut payload = Vec::with_capacity(keyword.len() + 1 + value.len());
    payload.extend_from_slice(keyword.as_bytes());
    payload.push(0);
    payload.extend_from_slice(value.as_bytes());
    append_png_chunk(out, *b"tEXt", &payload)
}

fn append_thumbnail_text_chunks(
    out: &mut Vec<u8>,
    meta: &ThumbnailMetadata,
    is_fallback: bool,
) -> Result<()> {
    append_text_chunk(out, THUMB_TEXT_URI, &meta.uri)?;
    append_text_chunk(out, THUMB_TEXT_MTIME, &meta.mtime_secs.to_string())?;
    append_text_chunk(out, THUMB_TEXT_SIZE, &meta.size_bytes.to_string())?;
    if is_fallback {
        append_text_chunk(out, OUTPOST_FALLBACK_TEXT_KEY, "1")?;
    }
    Ok(())
}

/// Validates an existing PNG byte stream (including `MAX_THUMBNAIL_PNG_DIM` dimension
/// bounds and chunk CRCs), strips any pre-existing `Thumb::*` or `Outpost::ThumbnailFallback`
/// text chunks, and inserts plain uncompressed `tEXt` chunks (`Thumb::URI`, `Thumb::MTime`,
/// `Thumb::Size`) directly after `IHDR`.
pub fn inject_thumbnail_text_chunks(png_bytes: &[u8], meta: &ThumbnailMetadata) -> Result<Vec<u8>> {
    if png_bytes.len() < PNG_SIGNATURE.len() || png_bytes[..8] != PNG_SIGNATURE {
        return Err(FuseError::InvalidThumbnail {
            detail: "missing PNG signature".to_string(),
        });
    }

    let mut out = Vec::with_capacity(png_bytes.len() + 256);
    out.extend_from_slice(&PNG_SIGNATURE);

    let mut pos = 8usize;
    let mut saw_ihdr = false;
    let mut saw_idat = false;
    let mut saw_iend = false;

    while pos < png_bytes.len() {
        if pos + 12 > png_bytes.len() {
            return Err(FuseError::InvalidThumbnail {
                detail: "truncated PNG chunk header".to_string(),
            });
        }
        let len = u32::from_be_bytes([
            png_bytes[pos],
            png_bytes[pos + 1],
            png_bytes[pos + 2],
            png_bytes[pos + 3],
        ]) as usize;
        let chunk_type = [
            png_bytes[pos + 4],
            png_bytes[pos + 5],
            png_bytes[pos + 6],
            png_bytes[pos + 7],
        ];
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG chunk length overflow".to_string(),
            })?;
        let crc_end = data_end
            .checked_add(4)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG chunk CRC overflow".to_string(),
            })?;
        if crc_end > png_bytes.len() {
            return Err(FuseError::InvalidThumbnail {
                detail: "truncated PNG chunk payload".to_string(),
            });
        }

        let data = &png_bytes[data_start..data_end];
        let stored_crc = u32::from_be_bytes([
            png_bytes[data_end],
            png_bytes[data_end + 1],
            png_bytes[data_end + 2],
            png_bytes[data_end + 3],
        ]);
        let computed_crc = crc32_update(crc32_update(0xFFFF_FFFF, &chunk_type), data) ^ 0xFFFF_FFFF;
        if stored_crc != computed_crc {
            return Err(FuseError::InvalidThumbnail {
                detail: "PNG chunk CRC mismatch".to_string(),
            });
        }

        if !saw_ihdr {
            if &chunk_type != b"IHDR" || len != 13 {
                return Err(FuseError::InvalidThumbnail {
                    detail: "first PNG chunk must be 13-byte IHDR".to_string(),
                });
            }
            let width = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
            let height = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
            if width == 0
                || height == 0
                || width > MAX_THUMBNAIL_PNG_DIM
                || height > MAX_THUMBNAIL_PNG_DIM
            {
                return Err(FuseError::InvalidThumbnail {
                    detail: format!("PNG dimensions {width}x{height} out of bounds"),
                });
            }
            saw_ihdr = true;
            out.extend_from_slice(&png_bytes[pos..crc_end]);
            append_thumbnail_text_chunks(&mut out, meta, false)?;
        } else {
            if &chunk_type == b"IDAT" {
                saw_idat = true;
            }
            let drop_chunk = matches!(&chunk_type, b"tEXt" | b"zTXt" | b"iTXt")
                && data.split(|&b| b == 0).next().is_some_and(|kw| {
                    kw.starts_with(b"Thumb::") || kw == OUTPOST_FALLBACK_TEXT_KEY.as_bytes()
                });
            if !drop_chunk {
                out.extend_from_slice(&png_bytes[pos..crc_end]);
            }
            if &chunk_type == b"IEND" {
                saw_iend = true;
                break;
            }
        }
        pos = crc_end;
    }

    if !saw_ihdr || !saw_idat || !saw_iend {
        return Err(FuseError::InvalidThumbnail {
            detail: "PNG missing required IHDR, IDAT, or IEND chunk".to_string(),
        });
    }
    Ok(out)
}

/// Fast header-only PNG metadata probe used for warm XDG cache checks: reads only up to
/// the first `IDAT` chunk (at most 64 KiB) without reading or checksumming pixel data.
///
/// Falls back to full parsing if `Thumb::*` chunks were placed after `IDAT` by another
/// writer (not Outpost, which always places `tEXt` immediately after `IHDR`).
pub fn probe_png_header_metadata(path: &Path) -> Result<ParsedPngSummary> {
    let mut file = File::open(path).map_err(|source| FuseError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    let mut buf = vec![0u8; MAX_HEADER_PROBE_BYTES];
    let mut read_total = 0usize;
    while read_total < buf.len() {
        let n = file
            .read(&mut buf[read_total..])
            .map_err(|source| FuseError::Io {
                path: path.to_path_buf(),
                source,
            })?;
        if n == 0 {
            break;
        }
        read_total += n;
        // Stop reading as soon as we have seen the `IDAT` chunk header after `IHDR` + `tEXt`.
        if read_total >= 33 && buf[..read_total].windows(4).any(|w| w == b"IDAT") {
            break;
        }
    }
    buf.truncate(read_total);
    if let Ok(summary) = parse_png_leading_chunks(&buf) {
        if summary.text_chunks.contains_key(THUMB_TEXT_URI) {
            return Ok(summary);
        }
    }
    // Fallback for thumbnails written by third-party tools that place `tEXt` after `IDAT`.
    let full = std::fs::read(path).map_err(|source| FuseError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    parse_png_summary(&full)
}

fn parse_png_leading_chunks(png_bytes: &[u8]) -> Result<ParsedPngSummary> {
    if png_bytes.len() < PNG_SIGNATURE.len() || png_bytes[..8] != PNG_SIGNATURE {
        return Err(FuseError::InvalidThumbnail {
            detail: "missing PNG signature".to_string(),
        });
    }
    let mut pos = 8usize;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut saw_ihdr = false;
    let mut text_chunks = BTreeMap::new();
    let mut has_compressed_thumb_chunks = false;

    while pos + 8 <= png_bytes.len() {
        let len = u32::from_be_bytes([
            png_bytes[pos],
            png_bytes[pos + 1],
            png_bytes[pos + 2],
            png_bytes[pos + 3],
        ]) as usize;
        let chunk_type = [
            png_bytes[pos + 4],
            png_bytes[pos + 5],
            png_bytes[pos + 6],
            png_bytes[pos + 7],
        ];
        if &chunk_type == b"IDAT" || &chunk_type == b"IEND" {
            if !saw_ihdr {
                return Err(FuseError::InvalidThumbnail {
                    detail: "missing IHDR before IDAT".to_string(),
                });
            }
            return Ok(ParsedPngSummary {
                width,
                height,
                text_chunks,
                has_compressed_thumb_chunks,
            });
        }
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG chunk length overflow".to_string(),
            })?;
        let crc_end = data_end
            .checked_add(4)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG chunk CRC overflow".to_string(),
            })?;
        if crc_end > png_bytes.len() {
            return Err(FuseError::InvalidThumbnail {
                detail: "truncated leading PNG chunk".to_string(),
            });
        }
        let data = &png_bytes[data_start..data_end];
        let stored_crc = u32::from_be_bytes([
            png_bytes[data_end],
            png_bytes[data_end + 1],
            png_bytes[data_end + 2],
            png_bytes[data_end + 3],
        ]);
        let computed_crc = crc32_update(crc32_update(0xFFFF_FFFF, &chunk_type), data) ^ 0xFFFF_FFFF;
        if stored_crc != computed_crc {
            return Err(FuseError::InvalidThumbnail {
                detail: "PNG chunk CRC mismatch".to_string(),
            });
        }
        if !saw_ihdr {
            if &chunk_type != b"IHDR" || len != 13 {
                return Err(FuseError::InvalidThumbnail {
                    detail: "first PNG chunk must be 13-byte IHDR".to_string(),
                });
            }
            width = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
            height = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
            if width == 0 || height == 0 {
                return Err(FuseError::InvalidThumbnail {
                    detail: "PNG IHDR has zero dimension".to_string(),
                });
            }
            saw_ihdr = true;
        } else {
            match &chunk_type {
                b"tEXt" => {
                    if let Some(nul) = data.iter().position(|&b| b == 0) {
                        let key = String::from_utf8_lossy(&data[..nul]).to_string();
                        let val = String::from_utf8_lossy(&data[nul + 1..]).to_string();
                        text_chunks.insert(key, val);
                    }
                }
                b"zTXt" | b"iTXt"
                    if data
                        .split(|&b| b == 0)
                        .next()
                        .is_some_and(|kw| kw.starts_with(b"Thumb::")) =>
                {
                    has_compressed_thumb_chunks = true;
                }
                _ => {}
            }
        }
        pos = crc_end;
    }

    Err(FuseError::InvalidThumbnail {
        detail: "PNG header probe did not reach IDAT".to_string(),
    })
}

/// Validates a full PNG byte stream (signature, `IHDR`, `IDAT`, `IEND`, and every chunk
/// CRC-32) and returns its dimensions and plain uncompressed `tEXt` metadata entries.
pub fn parse_png_summary(png_bytes: &[u8]) -> Result<ParsedPngSummary> {
    if png_bytes.len() < PNG_SIGNATURE.len() || png_bytes[..8] != PNG_SIGNATURE {
        return Err(FuseError::InvalidThumbnail {
            detail: "missing PNG signature".to_string(),
        });
    }

    let mut pos = 8usize;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut saw_ihdr = false;
    let mut saw_idat = false;
    let mut saw_iend = false;
    let mut text_chunks = BTreeMap::new();
    let mut has_compressed_thumb_chunks = false;

    while pos < png_bytes.len() {
        if pos + 12 > png_bytes.len() {
            return Err(FuseError::InvalidThumbnail {
                detail: "truncated PNG chunk header".to_string(),
            });
        }
        let len = u32::from_be_bytes([
            png_bytes[pos],
            png_bytes[pos + 1],
            png_bytes[pos + 2],
            png_bytes[pos + 3],
        ]) as usize;
        let chunk_type = [
            png_bytes[pos + 4],
            png_bytes[pos + 5],
            png_bytes[pos + 6],
            png_bytes[pos + 7],
        ];
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG chunk length overflow".to_string(),
            })?;
        let crc_end = data_end
            .checked_add(4)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG chunk CRC overflow".to_string(),
            })?;
        if crc_end > png_bytes.len() {
            return Err(FuseError::InvalidThumbnail {
                detail: "truncated PNG chunk payload".to_string(),
            });
        }

        let data = &png_bytes[data_start..data_end];
        let stored_crc = u32::from_be_bytes([
            png_bytes[data_end],
            png_bytes[data_end + 1],
            png_bytes[data_end + 2],
            png_bytes[data_end + 3],
        ]);
        let computed_crc = crc32_update(crc32_update(0xFFFF_FFFF, &chunk_type), data) ^ 0xFFFF_FFFF;
        if stored_crc != computed_crc {
            return Err(FuseError::InvalidThumbnail {
                detail: "PNG chunk CRC mismatch".to_string(),
            });
        }

        if !saw_ihdr {
            if &chunk_type != b"IHDR" || len != 13 {
                return Err(FuseError::InvalidThumbnail {
                    detail: "first PNG chunk must be 13-byte IHDR".to_string(),
                });
            }
            width = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
            height = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
            if width == 0 || height == 0 {
                return Err(FuseError::InvalidThumbnail {
                    detail: "PNG IHDR has zero dimension".to_string(),
                });
            }
            saw_ihdr = true;
        } else {
            match &chunk_type {
                b"IDAT" => saw_idat = true,
                b"tEXt" => {
                    if let Some(nul) = data.iter().position(|&b| b == 0) {
                        let key = String::from_utf8_lossy(&data[..nul]).to_string();
                        let val = String::from_utf8_lossy(&data[nul + 1..]).to_string();
                        text_chunks.insert(key, val);
                    }
                }
                b"zTXt" | b"iTXt"
                    if data
                        .split(|&b| b == 0)
                        .next()
                        .is_some_and(|kw| kw.starts_with(b"Thumb::")) =>
                {
                    has_compressed_thumb_chunks = true;
                }
                b"IEND" => {
                    saw_iend = true;
                    break;
                }
                _ => {}
            }
        }
        pos = crc_end;
    }

    if !saw_ihdr || !saw_idat || !saw_iend {
        return Err(FuseError::InvalidThumbnail {
            detail: "PNG missing required IHDR, IDAT, or IEND chunk".to_string(),
        });
    }

    Ok(ParsedPngSummary {
        width,
        height,
        text_chunks,
        has_compressed_thumb_chunks,
    })
}

/// Encodes packed 8-bit RGB pixels into a spec-compliant uncompressed PNG carrying
/// plain uncompressed `tEXt` chunks (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`).
pub fn encode_rgb_png(
    width: u32,
    height: u32,
    rgb: &[u8],
    meta: &ThumbnailMetadata,
) -> Result<Vec<u8>> {
    encode_uncompressed_png(width, height, 2, 3, rgb, meta, false)
}

/// Encodes packed 8-bit RGBA pixels into a spec-compliant uncompressed PNG carrying
/// plain uncompressed `tEXt` chunks (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`).
pub fn encode_rgba_png(
    width: u32,
    height: u32,
    rgba: &[u8],
    meta: &ThumbnailMetadata,
) -> Result<Vec<u8>> {
    encode_uncompressed_png(width, height, 6, 4, rgba, meta, false)
}

fn encode_uncompressed_png(
    width: u32,
    height: u32,
    color_type: u8,
    bytes_per_pixel: usize,
    pixels: &[u8],
    meta: &ThumbnailMetadata,
    is_fallback: bool,
) -> Result<Vec<u8>> {
    if width == 0 || height == 0 {
        return Err(FuseError::InvalidThumbnail {
            detail: "PNG dimensions must be positive".to_string(),
        });
    }
    let row_bytes = (width as usize)
        .checked_mul(bytes_per_pixel)
        .ok_or_else(|| FuseError::InvalidThumbnail {
            detail: "PNG row size overflow".to_string(),
        })?;
    let expected_pixels =
        row_bytes
            .checked_mul(height as usize)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG buffer size overflow".to_string(),
            })?;
    if pixels.len() != expected_pixels {
        return Err(FuseError::InvalidThumbnail {
            detail: format!(
                "PNG pixel buffer length mismatch: expected {expected_pixels}, got {}",
                pixels.len()
            ),
        });
    }

    let raw_len = (row_bytes + 1)
        .checked_mul(height as usize)
        .ok_or_else(|| FuseError::InvalidThumbnail {
            detail: "PNG scanline buffer overflow".to_string(),
        })?;
    let mut raw = Vec::with_capacity(raw_len);
    for row in pixels.chunks_exact(row_bytes) {
        raw.push(0x00);
        raw.extend_from_slice(row);
    }

    const MAX_STORED_BLOCK: usize = 65_535;
    let num_blocks = raw.len().div_ceil(MAX_STORED_BLOCK).max(1);
    let mut zlib = Vec::with_capacity(2 + raw.len() + num_blocks * 5 + 4);
    zlib.push(0x78); // CMF: deflate, 32K window
    zlib.push(0x01); // FLG: no dict, check bits

    let mut offset = 0usize;
    loop {
        let remaining = raw.len().saturating_sub(offset);
        let chunk_len = remaining.min(MAX_STORED_BLOCK);
        let is_final = offset + chunk_len >= raw.len();
        zlib.push(u8::from(is_final));
        let len_u16 = chunk_len as u16;
        let nlen_u16 = !len_u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&nlen_u16.to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + chunk_len]);
        offset += chunk_len;
        if is_final {
            break;
        }
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = color_type;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    let mut out = Vec::with_capacity(64 + zlib.len() + 256);
    out.extend_from_slice(&PNG_SIGNATURE);
    append_png_chunk(&mut out, *b"IHDR", &ihdr)?;
    append_thumbnail_text_chunks(&mut out, meta, is_fallback)?;
    append_png_chunk(&mut out, *b"IDAT", &zlib)?;
    append_png_chunk(&mut out, *b"IEND", &[])?;
    Ok(out)
}

/// Converts a server thumbnail payload (`image/png` or baseline `image/jpeg`) into a
/// spec-compliant FreeDesktop pair of PNGs:
/// - `normal_png`: longest edge `<= 128 px` (`FREEDESKTOP_NORMAL_MAX_EDGE`)
/// - `large_png`: longest edge `<= 256 px` (`FREEDESKTOP_LARGE_MAX_EDGE`)
///
/// Both carry plain uncompressed `tEXt` chunks (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`).
pub fn server_thumbnail_to_xdg_png_pair(
    bytes: &[u8],
    media_type: &str,
    meta: &ThumbnailMetadata,
) -> Result<RenderedXdgThumbnails> {
    if bytes.starts_with(&PNG_SIGNATURE) {
        let summary = parse_png_summary(bytes)?;
        if summary.width > MAX_THUMBNAIL_PNG_DIM || summary.height > MAX_THUMBNAIL_PNG_DIM {
            return Err(FuseError::InvalidThumbnail {
                detail: format!(
                    "PNG dimensions {}x{} exceed max {MAX_THUMBNAIL_PNG_DIM}",
                    summary.width, summary.height
                ),
            });
        }
        let longest = summary.width.max(summary.height);
        if longest <= FREEDESKTOP_NORMAL_MAX_EDGE {
            let injected = inject_thumbnail_text_chunks(bytes, meta)?;
            return Ok(RenderedXdgThumbnails {
                normal_png: injected.clone(),
                large_png: injected,
            });
        }
        let decoded = decode_png_8bit_rgba(bytes)?;
        let (nw, nh, normal_rgba) = downscale_pixels(
            decoded.width,
            decoded.height,
            4,
            &decoded.rgba,
            FREEDESKTOP_NORMAL_MAX_EDGE,
        );
        let normal_png = encode_rgba_png(nw, nh, &normal_rgba, meta)?;
        let large_png = if longest <= FREEDESKTOP_LARGE_MAX_EDGE {
            inject_thumbnail_text_chunks(bytes, meta)?
        } else {
            let (lw, lh, large_rgba) = downscale_pixels(
                decoded.width,
                decoded.height,
                4,
                &decoded.rgba,
                FREEDESKTOP_LARGE_MAX_EDGE,
            );
            encode_rgba_png(lw, lh, &large_rgba, meta)?
        };
        return Ok(RenderedXdgThumbnails {
            normal_png,
            large_png,
        });
    }

    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        let decoded = decode_baseline_jpeg(bytes)?;
        let (nw, nh, normal_rgb) = downscale_pixels(
            decoded.width,
            decoded.height,
            3,
            &decoded.rgb,
            FREEDESKTOP_NORMAL_MAX_EDGE,
        );
        let normal_png = encode_rgb_png(nw, nh, &normal_rgb, meta)?;
        let (lw, lh, large_rgb) = downscale_pixels(
            decoded.width,
            decoded.height,
            3,
            &decoded.rgb,
            FREEDESKTOP_LARGE_MAX_EDGE,
        );
        let large_png = encode_rgb_png(lw, lh, &large_rgb, meta)?;
        return Ok(RenderedXdgThumbnails {
            normal_png,
            large_png,
        });
    }

    Err(FuseError::InvalidThumbnail {
        detail: format!(
            "unsupported thumbnail image encoding (content-type {media_type:?}, {} bytes)",
            bytes.len()
        ),
    })
}

/// Convenience helper returning a single `large`-tier (`<= 256 px`) XDG PNG.
pub fn server_thumbnail_to_xdg_png(
    bytes: &[u8],
    media_type: &str,
    meta: &ThumbnailMetadata,
) -> Result<Vec<u8>> {
    Ok(server_thumbnail_to_xdg_png_pair(bytes, media_type, meta)?.large_png)
}

/// Box-average pixel downscaler preserving aspect ratio so `max(out_w, out_h) <= max_edge`.
fn downscale_pixels(
    src_w: u32,
    src_h: u32,
    channels: usize,
    src: &[u8],
    max_edge: u32,
) -> (u32, u32, Vec<u8>) {
    let longest = src_w.max(src_h);
    if longest <= max_edge {
        return (src_w, src_h, src.to_vec());
    }
    let dst_w = ((u64::from(src_w) * u64::from(max_edge) + u64::from(longest / 2))
        / u64::from(longest))
    .max(1) as u32;
    let dst_h = ((u64::from(src_h) * u64::from(max_edge) + u64::from(longest / 2))
        / u64::from(longest))
    .max(1) as u32;

    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let mut dst = vec![0u8; dw * dh * channels];

    for dy in 0..dh {
        let sy0 = (dy * sh) / dh;
        let sy1 = (((dy + 1) * sh) / dh).max(sy0 + 1).min(sh);
        for dx in 0..dw {
            let sx0 = (dx * sw) / dw;
            let sx1 = (((dx + 1) * sw) / dw).max(sx0 + 1).min(sw);
            let mut sums = [0u64; 4];
            let mut count = 0u64;
            for sy in sy0..sy1 {
                let row = sy * sw * channels;
                for sx in sx0..sx1 {
                    let off = row + sx * channels;
                    for c in 0..channels {
                        sums[c] += u64::from(src[off + c]);
                    }
                    count += 1;
                }
            }
            let dst_off = (dy * dw + dx) * channels;
            for c in 0..channels {
                dst[dst_off + c] = ((sums[c] + count / 2) / count) as u8;
            }
        }
    }

    (dst_w, dst_h, dst)
}

struct DecodedRgbaPng {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

/// Decodes an 8-bit non-interlaced PNG (color types 0 Gray, 2 RGB, 4 GrayAlpha, 6 RGBA,
/// or 3 Indexed with PLTE) using pure-Rust RFC 1950/1951 DEFLATE inflation.
fn decode_png_8bit_rgba(png_bytes: &[u8]) -> Result<DecodedRgbaPng> {
    if png_bytes.len() < 8 || png_bytes[..8] != PNG_SIGNATURE {
        return Err(FuseError::InvalidThumbnail {
            detail: "missing PNG signature".to_string(),
        });
    }
    let mut pos = 8usize;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut color_type = 0u8;
    let mut palette: Vec<[u8; 3]> = Vec::new();
    let mut palette_alpha: Vec<u8> = Vec::new();
    let mut idat = Vec::new();
    let mut saw_ihdr = false;

    while pos + 12 <= png_bytes.len() {
        let len = u32::from_be_bytes([
            png_bytes[pos],
            png_bytes[pos + 1],
            png_bytes[pos + 2],
            png_bytes[pos + 3],
        ]) as usize;
        let chunk_type = [
            png_bytes[pos + 4],
            png_bytes[pos + 5],
            png_bytes[pos + 6],
            png_bytes[pos + 7],
        ];
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG chunk length overflow".to_string(),
            })?;
        let crc_end = data_end
            .checked_add(4)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG chunk CRC overflow".to_string(),
            })?;
        if crc_end > png_bytes.len() {
            return Err(FuseError::InvalidThumbnail {
                detail: "truncated PNG chunk".to_string(),
            });
        }
        let data = &png_bytes[data_start..data_end];
        match &chunk_type {
            b"IHDR" => {
                if len != 13 {
                    return Err(FuseError::InvalidThumbnail {
                        detail: "invalid IHDR length".to_string(),
                    });
                }
                width = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
                height = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
                let bit_depth = data[8];
                color_type = data[9];
                let compression = data[10];
                let filter = data[11];
                let interlace = data[12];
                if width == 0
                    || height == 0
                    || width > MAX_THUMBNAIL_PNG_DIM
                    || height > MAX_THUMBNAIL_PNG_DIM
                {
                    return Err(FuseError::InvalidThumbnail {
                        detail: "PNG dimensions out of bounds".to_string(),
                    });
                }
                if bit_depth != 8 || compression != 0 || filter != 0 || interlace != 0 {
                    return Err(FuseError::InvalidThumbnail {
                        detail: "only 8-bit non-interlaced PNGs are supported for downscaling"
                            .to_string(),
                    });
                }
                saw_ihdr = true;
            }
            b"PLTE" => {
                if !len.is_multiple_of(3) {
                    return Err(FuseError::InvalidThumbnail {
                        detail: "invalid PLTE length".to_string(),
                    });
                }
                palette = data.as_chunks::<3>().0.to_vec();
            }
            b"tRNS" => {
                palette_alpha = data.to_vec();
            }
            b"IDAT" => idat.extend_from_slice(data),
            b"IEND" => break,
            _ => {}
        }
        pos = crc_end;
    }

    if !saw_ihdr || idat.is_empty() {
        return Err(FuseError::InvalidThumbnail {
            detail: "PNG missing IHDR or IDAT".to_string(),
        });
    }

    let bpp: usize = match color_type {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        _ => {
            return Err(FuseError::InvalidThumbnail {
                detail: format!("unsupported PNG color type {color_type}"),
            });
        }
    };
    let stride = (width as usize)
        .checked_mul(bpp)
        .ok_or_else(|| FuseError::InvalidThumbnail {
            detail: "PNG stride overflow".to_string(),
        })?;
    let expected_raw =
        (stride + 1)
            .checked_mul(height as usize)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "PNG scanline overflow".to_string(),
            })?;
    if expected_raw > MAX_DECODED_SCANLINE_BYTES {
        return Err(FuseError::InvalidThumbnail {
            detail: "PNG decoded buffer exceeds cap".to_string(),
        });
    }

    let raw = zlib_inflate(&idat, expected_raw)?;
    if raw.len() != expected_raw {
        return Err(FuseError::InvalidThumbnail {
            detail: format!(
                "inflated PNG scanline size mismatch: expected {expected_raw}, got {}",
                raw.len()
            ),
        });
    }

    // Reconstruct PNG scanlines (filters 0..=4).
    let mut prev_row = vec![0u8; stride];
    let mut cur_row = vec![0u8; stride];
    let mut rgba = Vec::with_capacity((width as usize) * (height as usize) * 4);

    for row_idx in 0..(height as usize) {
        let base = row_idx * (stride + 1);
        let filter_type = raw[base];
        let src = &raw[base + 1..base + 1 + stride];

        for i in 0..stride {
            let a = if i >= bpp { cur_row[i - bpp] } else { 0 };
            let b = prev_row[i];
            let c = if i >= bpp { prev_row[i - bpp] } else { 0 };
            cur_row[i] = match filter_type {
                0 => src[i],
                1 => src[i].wrapping_add(a),
                2 => src[i].wrapping_add(b),
                3 => src[i].wrapping_add(((u16::from(a) + u16::from(b)) / 2) as u8),
                4 => src[i].wrapping_add(paeth_predictor(a, b, c)),
                _ => {
                    return Err(FuseError::InvalidThumbnail {
                        detail: format!("invalid PNG filter byte {filter_type}"),
                    });
                }
            };
        }

        match color_type {
            0 => {
                for &g in &cur_row {
                    rgba.extend_from_slice(&[g, g, g, 255]);
                }
            }
            2 => {
                for px in cur_row.as_chunks::<3>().0 {
                    rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
            }
            3 => {
                for &idx in &cur_row {
                    let rgb = palette.get(usize::from(idx)).copied().ok_or_else(|| {
                        FuseError::InvalidThumbnail {
                            detail: "PNG palette index out of bounds".to_string(),
                        }
                    })?;
                    let alpha = palette_alpha.get(usize::from(idx)).copied().unwrap_or(255);
                    rgba.extend_from_slice(&[rgb[0], rgb[1], rgb[2], alpha]);
                }
            }
            4 => {
                for px in cur_row.as_chunks::<2>().0 {
                    rgba.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
                }
            }
            6 => rgba.extend_from_slice(&cur_row),
            _ => unreachable!(),
        }

        std::mem::swap(&mut prev_row, &mut cur_row);
    }

    Ok(DecodedRgbaPng {
        width,
        height,
        rgba,
    })
}

fn paeth_predictor(a: u8, b: u8, c: u8) -> u8 {
    let a = i32::from(a);
    let b = i32::from(b);
    let c = i32::from(c);
    let p = a + b - c;
    let pa = (p - a).abs();
    let pb = (p - b).abs();
    let pc = (p - c).abs();
    if pa <= pb && pa <= pc {
        a as u8
    } else if pb <= pc {
        b as u8
    } else {
        c as u8
    }
}

/// Pure-Rust RFC 1950 zlib + RFC 1951 DEFLATE decompressor (stored, fixed, and dynamic Huffman).
fn zlib_inflate(data: &[u8], max_output: usize) -> Result<Vec<u8>> {
    if data.len() < 6 {
        return Err(FuseError::InvalidThumbnail {
            detail: "truncated zlib stream".to_string(),
        });
    }
    let cmf = data[0];
    let flg = data[1];
    if (cmf & 0x0F) != 8 || (cmf >> 4) > 7 {
        return Err(FuseError::InvalidThumbnail {
            detail: "unsupported zlib compression method/window".to_string(),
        });
    }
    if ((u16::from(cmf) << 8) | u16::from(flg)) % 31 != 0 {
        return Err(FuseError::InvalidThumbnail {
            detail: "invalid zlib header check bits".to_string(),
        });
    }
    if (flg & 0x20) != 0 {
        return Err(FuseError::InvalidThumbnail {
            detail: "preset zlib dictionaries are not supported".to_string(),
        });
    }

    let mut br = DeflateBitReader::new(&data[2..data.len() - 4]);
    let mut out = Vec::with_capacity(max_output.min(262_144));

    const LEN_BASE: [u16; 29] = [
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
        131, 163, 195, 227, 258,
    ];
    const LEN_EXTRA: [u8; 29] = [
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ];
    const DIST_BASE: [u16; 30] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
        2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ];
    const DIST_EXTRA: [u8; 30] = [
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12,
        13, 13,
    ];
    const CL_ORDER: [usize; 19] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ];

    loop {
        let bfinal = br.read_bits(1)?;
        let btype = br.read_bits(2)?;
        match btype {
            0 => {
                br.align_byte();
                let len = br.read_u16_le()? as usize;
                let nlen = br.read_u16_le()?;
                if (len as u16) != !nlen {
                    return Err(FuseError::InvalidThumbnail {
                        detail: "corrupt deflate stored block length".to_string(),
                    });
                }
                if out.len().saturating_add(len) > max_output {
                    return Err(FuseError::InvalidThumbnail {
                        detail: "deflate stored block exceeds output cap".to_string(),
                    });
                }
                let slice = br.read_aligned_bytes(len)?;
                out.extend_from_slice(slice);
            }
            1 | 2 => {
                let (lit_tree, dist_tree) = if btype == 1 {
                    let mut lit_lens = [0u8; 288];
                    lit_lens[..144].fill(8);
                    lit_lens[144..256].fill(9);
                    lit_lens[256..280].fill(7);
                    lit_lens[280..288].fill(8);
                    let dist_lens = [5u8; 32];
                    (
                        DeflateHuffman::from_lengths(&lit_lens)?,
                        DeflateHuffman::from_lengths(&dist_lens)?,
                    )
                } else {
                    let hlit = (br.read_bits(5)? as usize) + 257;
                    let hdist = (br.read_bits(5)? as usize) + 1;
                    let hclen = (br.read_bits(4)? as usize) + 4;
                    if hlit > 286 || hdist > 30 {
                        return Err(FuseError::InvalidThumbnail {
                            detail: "invalid dynamic deflate header counts".to_string(),
                        });
                    }
                    let mut cl_lens = [0u8; 19];
                    for &sym in &CL_ORDER[..hclen] {
                        cl_lens[sym] = br.read_bits(3)? as u8;
                    }
                    let cl_tree = DeflateHuffman::from_lengths(&cl_lens)?;
                    let total = hlit + hdist;
                    let mut lengths = Vec::with_capacity(total);
                    while lengths.len() < total {
                        let sym = cl_tree.decode(&mut br)?;
                        match sym {
                            0..=15 => lengths.push(sym as u8),
                            16 => {
                                let prev =
                                    *lengths.last().ok_or_else(|| FuseError::InvalidThumbnail {
                                        detail: "deflate repeat length without previous value"
                                            .to_string(),
                                    })?;
                                let repeat = (br.read_bits(2)? as usize) + 3;
                                if lengths.len() + repeat > total {
                                    return Err(FuseError::InvalidThumbnail {
                                        detail: "deflate code length overflow".to_string(),
                                    });
                                }
                                lengths.resize(lengths.len() + repeat, prev);
                            }
                            17 => {
                                let repeat = (br.read_bits(3)? as usize) + 3;
                                if lengths.len() + repeat > total {
                                    return Err(FuseError::InvalidThumbnail {
                                        detail: "deflate code length overflow".to_string(),
                                    });
                                }
                                lengths.resize(lengths.len() + repeat, 0);
                            }
                            18 => {
                                let repeat = (br.read_bits(7)? as usize) + 11;
                                if lengths.len() + repeat > total {
                                    return Err(FuseError::InvalidThumbnail {
                                        detail: "deflate code length overflow".to_string(),
                                    });
                                }
                                lengths.resize(lengths.len() + repeat, 0);
                            }
                            _ => {
                                return Err(FuseError::InvalidThumbnail {
                                    detail: "invalid deflate code length symbol".to_string(),
                                });
                            }
                        }
                    }
                    (
                        DeflateHuffman::from_lengths(&lengths[..hlit])?,
                        DeflateHuffman::from_lengths(&lengths[hlit..])?,
                    )
                };

                loop {
                    let sym = lit_tree.decode(&mut br)?;
                    match sym {
                        0..=255 => {
                            if out.len() >= max_output {
                                return Err(FuseError::InvalidThumbnail {
                                    detail: "deflate output exceeds cap".to_string(),
                                });
                            }
                            out.push(sym as u8);
                        }
                        256 => break,
                        257..=285 => {
                            let lidx = (sym - 257) as usize;
                            let length = usize::from(LEN_BASE[lidx])
                                + (br.read_bits(LEN_EXTRA[lidx])? as usize);
                            let dsym = dist_tree.decode(&mut br)? as usize;
                            if dsym >= DIST_BASE.len() {
                                return Err(FuseError::InvalidThumbnail {
                                    detail: "invalid deflate distance symbol".to_string(),
                                });
                            }
                            let dist = usize::from(DIST_BASE[dsym])
                                + (br.read_bits(DIST_EXTRA[dsym])? as usize);
                            if dist == 0 || dist > out.len() {
                                return Err(FuseError::InvalidThumbnail {
                                    detail: "deflate back-reference distance out of range"
                                        .to_string(),
                                });
                            }
                            if out.len().saturating_add(length) > max_output {
                                return Err(FuseError::InvalidThumbnail {
                                    detail: "deflate back-reference exceeds output cap".to_string(),
                                });
                            }
                            for _ in 0..length {
                                let byte = out[out.len() - dist];
                                out.push(byte);
                            }
                        }
                        _ => {
                            return Err(FuseError::InvalidThumbnail {
                                detail: "invalid deflate literal/length symbol".to_string(),
                            });
                        }
                    }
                }
            }
            _ => {
                return Err(FuseError::InvalidThumbnail {
                    detail: "invalid deflate block type 3".to_string(),
                });
            }
        }
        if bfinal != 0 {
            break;
        }
    }

    let expected_adler = u32::from_be_bytes([
        data[data.len() - 4],
        data[data.len() - 3],
        data[data.len() - 2],
        data[data.len() - 1],
    ]);
    if adler32(&out) != expected_adler {
        return Err(FuseError::InvalidThumbnail {
            detail: "zlib Adler-32 checksum mismatch".to_string(),
        });
    }
    Ok(out)
}

struct DeflateBitReader<'a> {
    data: &'a [u8],
    pos: usize,
    bit_buf: u32,
    bit_count: u8,
}

impl<'a> DeflateBitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            bit_buf: 0,
            bit_count: 0,
        }
    }

    fn read_bits(&mut self, n: u8) -> Result<u32> {
        while self.bit_count < n {
            if self.pos >= self.data.len() {
                return Err(FuseError::InvalidThumbnail {
                    detail: "unexpected EOF in deflate stream".to_string(),
                });
            }
            self.bit_buf |= u32::from(self.data[self.pos]) << self.bit_count;
            self.pos += 1;
            self.bit_count += 8;
        }
        let val = self.bit_buf & ((1u32 << n) - 1);
        self.bit_buf >>= n;
        self.bit_count -= n;
        Ok(val)
    }

    fn align_byte(&mut self) {
        let discard = self.bit_count % 8;
        self.bit_buf >>= discard;
        self.bit_count -= discard;
    }

    fn read_u16_le(&mut self) -> Result<u16> {
        let lo = self.read_bits(8)? as u8;
        let hi = self.read_bits(8)? as u8;
        Ok(u16::from_le_bytes([lo, hi]))
    }

    fn read_aligned_bytes(&mut self, len: usize) -> Result<&'a [u8]> {
        debug_assert_eq!(self.bit_count % 8, 0);
        // Rewind any buffered whole bytes back into `pos`.
        let buffered_bytes = usize::from(self.bit_count / 8);
        self.pos -= buffered_bytes;
        self.bit_buf = 0;
        self.bit_count = 0;
        let end = self
            .pos
            .checked_add(len)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "deflate stored block overflow".to_string(),
            })?;
        let slice = self
            .data
            .get(self.pos..end)
            .ok_or_else(|| FuseError::InvalidThumbnail {
                detail: "truncated deflate stored block".to_string(),
            })?;
        self.pos = end;
        Ok(slice)
    }
}

struct DeflateHuffman {
    counts: [u16; 16],
    symbols: Vec<u16>,
}

impl DeflateHuffman {
    fn from_lengths(lengths: &[u8]) -> Result<Self> {
        let mut counts = [0u16; 16];
        for &len in lengths {
            if len > 15 {
                return Err(FuseError::InvalidThumbnail {
                    detail: "deflate Huffman code length > 15".to_string(),
                });
            }
            if len > 0 {
                counts[usize::from(len)] += 1;
            }
        }
        let mut offsets = [0usize; 16];
        let mut total = 0usize;
        for bits in 1..16 {
            offsets[bits] = total;
            total += usize::from(counts[bits]);
        }
        let mut symbols = vec![0u16; total];
        for (sym, &len) in lengths.iter().enumerate() {
            if len > 0 {
                let idx = offsets[usize::from(len)];
                symbols[idx] = sym as u16;
                offsets[usize::from(len)] += 1;
            }
        }
        Ok(Self { counts, symbols })
    }

    fn decode(&self, br: &mut DeflateBitReader<'_>) -> Result<u16> {
        let mut code: i32 = 0;
        let mut first: i32 = 0;
        let mut index: usize = 0;
        for bits in 1..16 {
            code |= br.read_bits(1)? as i32;
            let count = i32::from(self.counts[bits]);
            if code - count < first {
                let sym_idx = index + ((code - first) as usize);
                return self.symbols.get(sym_idx).copied().ok_or_else(|| {
                    FuseError::InvalidThumbnail {
                        detail: "deflate Huffman symbol out of bounds".to_string(),
                    }
                });
            }
            index += count as usize;
            first = (first + count) << 1;
            code <<= 1;
        }
        Err(FuseError::InvalidThumbnail {
            detail: "invalid deflate Huffman code".to_string(),
        })
    }
}

/// Renders a clean 128x128 file-type fallback icon PNG carrying plain uncompressed
/// `tEXt` chunks (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`, plus the internal
/// `Outpost::ThumbnailFallback=1` marker so warm cache checks never mistake a
/// fallback icon for a real server thumbnail).
pub fn render_fallback_icon_png(
    category: FallbackIconCategory,
    meta: &ThumbnailMetadata,
) -> Result<Vec<u8>> {
    const SIZE: u32 = FREEDESKTOP_NORMAL_MAX_EDGE;
    let size_usize = SIZE as usize;
    let mut rgba = vec![0u8; size_usize * size_usize * 4];

    let (bg, border, accent) = match category {
        FallbackIconCategory::Image => (
            [238, 244, 252, 255],
            [148, 179, 214, 255],
            [66, 118, 179, 255],
        ),
        FallbackIconCategory::Video => (
            [243, 240, 252, 255],
            [168, 152, 214, 255],
            [104, 78, 181, 255],
        ),
        FallbackIconCategory::Pdf => (
            [252, 241, 240, 255],
            [219, 156, 152, 255],
            [184, 72, 64, 255],
        ),
        FallbackIconCategory::Audio => (
            [238, 250, 245, 255],
            [142, 201, 175, 255],
            [52, 145, 106, 255],
        ),
        FallbackIconCategory::Generic => (
            [244, 245, 247, 255],
            [176, 182, 191, 255],
            [104, 112, 124, 255],
        ),
    };

    let set_px = |buf: &mut [u8], x: usize, y: usize, color: [u8; 4]| {
        if x < size_usize && y < size_usize {
            let off = (y * size_usize + x) * 4;
            buf[off..off + 4].copy_from_slice(&color);
        }
    };

    for y in 12..116usize {
        for x in 20..108usize {
            if x >= 84 && y <= 36 && (x - 84) > (y - 12) {
                continue;
            }
            let is_border = x <= 22 || x >= 105 || y <= 14 || y >= 113;
            let is_fold_edge = x >= 84 && y <= 36 && ((x - 84).abs_diff(y - 12) <= 2);
            let color = if is_border || is_fold_edge {
                border
            } else {
                bg
            };
            set_px(&mut rgba, x, y, color);
        }
    }

    match category {
        FallbackIconCategory::Image => {
            for y in 52..88usize {
                for x in 36..92usize {
                    let mountain = ((38..=74).contains(&x) && y >= 86 - (x - 38).min(74 - x))
                        || ((60..=90).contains(&x) && y >= 86 - (x - 60).min(90 - x));
                    if mountain {
                        set_px(&mut rgba, x, y, accent);
                    }
                }
            }
            for y in 44..56usize {
                for x in 68..80usize {
                    let dx = x as isize - 74;
                    let dy = y as isize - 50;
                    if dx * dx + dy * dy <= 25 {
                        set_px(&mut rgba, x, y, accent);
                    }
                }
            }
        }
        FallbackIconCategory::Video => {
            for y in 46..86usize {
                let dy = y.abs_diff(66);
                let max_dx = 30usize.saturating_sub((dy * 3) / 2);
                for x in 50..=(50 + max_dx).min(86) {
                    set_px(&mut rgba, x, y, accent);
                }
            }
        }
        FallbackIconCategory::Pdf => {
            for y in 46..58usize {
                for x in 36..92usize {
                    set_px(&mut rgba, x, y, accent);
                }
            }
            for row in [68usize, 78, 88] {
                for y in row..row + 4 {
                    for x in 36..86usize {
                        set_px(&mut rgba, x, y, border);
                    }
                }
            }
        }
        FallbackIconCategory::Audio => {
            for &(bx, h) in &[(40usize, 18usize), (52, 34), (64, 44), (76, 28), (88, 16)] {
                for y in (90 - h)..90 {
                    for x in bx..bx + 6 {
                        set_px(&mut rgba, x, y, accent);
                    }
                }
            }
        }
        FallbackIconCategory::Generic => {
            for (i, row) in [48usize, 62, 76, 90].into_iter().enumerate() {
                let end_x = if i == 3 { 72 } else { 90 };
                for y in row..row + 5 {
                    for x in 36..end_x {
                        set_px(&mut rgba, x, y, accent);
                    }
                }
            }
        }
    }

    encode_uncompressed_png(SIZE, SIZE, 6, 4, &rgba, meta, true)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn md5_matches_all_rfc_1321_test_vectors() {
        let vectors = [
            ("", "d41d8cd98f00b204e9800998ecf8427e"),
            ("a", "0cc175b9c0f1b6a831c399e269772661"),
            ("abc", "900150983cd24fb0d6963f7d28e17f72"),
            ("message digest", "f96b697d7cb7938d525a2f31aaf161d0"),
            (
                "abcdefghijklmnopqrstuvwxyz",
                "c3fcd3d76192e4007dfb496cca67e13b",
            ),
            (
                "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
                "d174ab98d277d9f5a5611c2c9f419d9f",
            ),
            (
                "12345678901234567890123456789012345678901234567890123456789012345678901234567890",
                "57edf4a22be3c955ac49da2e2107b67a",
            ),
        ];
        for (input, expected) in vectors {
            assert_eq!(md5_hex(input.as_bytes()), expected, "input={input:?}");
        }
    }

    #[test]
    fn crc32_and_adler32_match_standard_vectors() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(adler32(b"Wikipedia"), 0x11E6_0398);
    }

    #[test]
    fn fallback_icon_png_carries_plain_text_chunks_and_fallback_marker() {
        let meta = ThumbnailMetadata {
            uri: "file:///home/alice/Outpost%20Drive/Videos/clip.mp4".to_string(),
            mtime_secs: 1_735_000_123,
            size_bytes: 42_000_000,
        };
        for cat in [
            FallbackIconCategory::Image,
            FallbackIconCategory::Video,
            FallbackIconCategory::Pdf,
            FallbackIconCategory::Audio,
            FallbackIconCategory::Generic,
        ] {
            let png = render_fallback_icon_png(cat, &meta).unwrap();
            let parsed = parse_png_summary(&png).unwrap();
            assert_eq!(parsed.width, 128);
            assert_eq!(parsed.height, 128);
            assert!(parsed.is_fallback_icon());
            assert!(!parsed.has_compressed_thumb_chunks);
            assert_eq!(
                parsed.text_chunks.get(THUMB_TEXT_URI).map(String::as_str),
                Some(meta.uri.as_str())
            );
            assert_eq!(
                parsed.text_chunks.get(THUMB_TEXT_MTIME).map(String::as_str),
                Some("1735000123")
            );
            assert_eq!(
                parsed.text_chunks.get(THUMB_TEXT_SIZE).map(String::as_str),
                Some("42000000")
            );
        }
    }

    #[test]
    fn downscales_oversized_png_into_freedesktop_128_normal_and_256_large() {
        let meta = ThumbnailMetadata {
            uri: "file:///home/alice/Outpost%20Drive/big.png".to_string(),
            mtime_secs: 1_700_000_123,
            size_bytes: 555_555,
        };
        let rgba = vec![120u8; 400 * 300 * 4];
        let src_png = encode_rgba_png(400, 300, &rgba, &meta).unwrap();

        let pair = server_thumbnail_to_xdg_png_pair(&src_png, "image/png", &meta).unwrap();
        let normal = parse_png_summary(&pair.normal_png).unwrap();
        let large = parse_png_summary(&pair.large_png).unwrap();
        assert_eq!((normal.width, normal.height), (128, 96));
        assert_eq!((large.width, large.height), (256, 192));
        assert!(!normal.is_fallback_icon());
        assert!(!large.is_fallback_icon());
        assert_eq!(
            normal.text_chunks.get(THUMB_TEXT_URI).map(String::as_str),
            Some(meta.uri.as_str())
        );
        assert_eq!(
            large.text_chunks.get(THUMB_TEXT_URI).map(String::as_str),
            Some(meta.uri.as_str())
        );
    }

    #[test]
    fn inject_replaces_existing_and_compressed_thumb_chunks_with_plain_text() {
        let meta_old = ThumbnailMetadata {
            uri: "file:///old".to_string(),
            mtime_secs: 100,
            size_bytes: 50,
        };
        let mut base = encode_rgba_png(2, 2, &[255u8; 16], &meta_old).unwrap();
        let iend_pos = base.len() - 12;
        let iend = base.split_off(iend_pos);
        append_png_chunk(&mut base, *b"zTXt", b"Thumb::URI\0\0compressed").unwrap();
        base.extend_from_slice(&iend);

        let before = parse_png_summary(&base).unwrap();
        assert!(before.has_compressed_thumb_chunks);

        let meta_new = ThumbnailMetadata {
            uri: "file:///home/alice/Outpost%20Drive/photo.png".to_string(),
            mtime_secs: 1_700_000_555,
            size_bytes: 999_999,
        };
        let rewritten = inject_thumbnail_text_chunks(&base, &meta_new).unwrap();
        let after = parse_png_summary(&rewritten).unwrap();
        assert!(!after.has_compressed_thumb_chunks);
        assert_eq!(after.width, 2);
        assert_eq!(after.height, 2);
        assert_eq!(
            after.text_chunks.get(THUMB_TEXT_URI).map(String::as_str),
            Some("file:///home/alice/Outpost%20Drive/photo.png")
        );
        assert_eq!(
            after.text_chunks.get(THUMB_TEXT_MTIME).map(String::as_str),
            Some("1700000555")
        );
        assert_eq!(
            after.text_chunks.get(THUMB_TEXT_SIZE).map(String::as_str),
            Some("999999")
        );
    }

    #[test]
    fn inject_rejects_corrupted_crc_oversized_dimensions_and_non_png() {
        let meta = ThumbnailMetadata {
            uri: "file:///a".to_string(),
            mtime_secs: 1,
            size_bytes: 2,
        };
        let mut png = encode_rgba_png(1, 1, &[0, 0, 0, 255], &meta).unwrap();
        let last = png.len() - 1;
        png[last] ^= 0xFF;
        assert!(inject_thumbnail_text_chunks(&png, &meta).is_err());
        assert!(parse_png_summary(&png).is_err());
        assert!(inject_thumbnail_text_chunks(b"not a png", &meta).is_err());

        // Construct a synthetic PNG with 5000x5000 IHDR (> MAX_THUMBNAIL_PNG_DIM) -> rejected.
        let mut big_ihdr = [0u8; 13];
        big_ihdr[0..4].copy_from_slice(&5000u32.to_be_bytes());
        big_ihdr[4..8].copy_from_slice(&5000u32.to_be_bytes());
        big_ihdr[8] = 8;
        big_ihdr[9] = 6;
        let mut big_png = Vec::new();
        big_png.extend_from_slice(&PNG_SIGNATURE);
        append_png_chunk(&mut big_png, *b"IHDR", &big_ihdr).unwrap();
        append_png_chunk(
            &mut big_png,
            *b"IDAT",
            &[0x78, 0x01, 0x01, 0, 0, 0xFF, 0xFF, 0, 0, 0, 1],
        )
        .unwrap();
        append_png_chunk(&mut big_png, *b"IEND", &[]).unwrap();
        assert!(inject_thumbnail_text_chunks(&big_png, &meta).is_err());
    }
}
