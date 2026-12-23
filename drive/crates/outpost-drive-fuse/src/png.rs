//! Pure-Rust FreeDesktop thumbnail PNG framing, plain uncompressed `tEXt` chunk
//! injection (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`), fallback file-type icon
//! PNG encoder, RFC 1321 MD5, IEEE CRC-32, and Adler-32 (Ticket #1294 / ADR-0039).
//!
//! Zero external image or compression crates are required, and `tEXt` chunks are
//! guaranteed plain uncompressed (never `zTXt` or `iTXt`) as required by Folio,
//! Dolphin KIO, and Nautilus.

use std::collections::BTreeMap;

use crate::error::{FuseError, Result};
use crate::jpeg::decode_baseline_jpeg;

/// Standard 8-byte PNG file signature.
pub const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// FreeDesktop Thumbnail Managing Standard required PNG `tEXt` keys.
pub const THUMB_TEXT_URI: &str = "Thumb::URI";
pub const THUMB_TEXT_MTIME: &str = "Thumb::MTime";
pub const THUMB_TEXT_SIZE: &str = "Thumb::Size";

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
        if let Some(mime) = mime_type.map(|m| m.trim().to_ascii_lowercase()) {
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

fn append_thumbnail_text_chunks(out: &mut Vec<u8>, meta: &ThumbnailMetadata) -> Result<()> {
    append_text_chunk(out, THUMB_TEXT_URI, &meta.uri)?;
    append_text_chunk(out, THUMB_TEXT_MTIME, &meta.mtime_secs.to_string())?;
    append_text_chunk(out, THUMB_TEXT_SIZE, &meta.size_bytes.to_string())?;
    Ok(())
}

/// Validates an existing PNG byte stream, strips any pre-existing `Thumb::*`
/// `tEXt`/`zTXt`/`iTXt` chunks, and inserts plain uncompressed `tEXt` chunks
/// (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`) directly after `IHDR`.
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
            saw_ihdr = true;
            out.extend_from_slice(&png_bytes[pos..crc_end]);
            append_thumbnail_text_chunks(&mut out, meta)?;
        } else {
            if &chunk_type == b"IDAT" {
                saw_idat = true;
            }
            let drop_chunk = matches!(&chunk_type, b"tEXt" | b"zTXt" | b"iTXt")
                && data
                    .split(|&b| b == 0)
                    .next()
                    .is_some_and(|kw| kw.starts_with(b"Thumb::"));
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

/// Validates a PNG byte stream (signature, `IHDR`, `IDAT`, `IEND`, and every chunk CRC-32)
/// and returns its dimensions and plain uncompressed `tEXt` metadata entries.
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
                b"zTXt" | b"iTXt" => {
                    if data
                        .split(|&b| b == 0)
                        .next()
                        .is_some_and(|kw| kw.starts_with(b"Thumb::"))
                    {
                        has_compressed_thumb_chunks = true;
                    }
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
    encode_uncompressed_png(width, height, 2, 3, rgb, meta)
}

/// Encodes packed 8-bit RGBA pixels into a spec-compliant uncompressed PNG carrying
/// plain uncompressed `tEXt` chunks (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`).
pub fn encode_rgba_png(
    width: u32,
    height: u32,
    rgba: &[u8],
    meta: &ThumbnailMetadata,
) -> Result<Vec<u8>> {
    encode_uncompressed_png(width, height, 6, 4, rgba, meta)
}

fn encode_uncompressed_png(
    width: u32,
    height: u32,
    color_type: u8,
    bytes_per_pixel: usize,
    pixels: &[u8],
    meta: &ThumbnailMetadata,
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

    // Build unfiltered scanlines (filter byte 0x00 per row).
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

    // Wrap raw scanlines in an RFC 1950 zlib stream using uncompressed deflate stored blocks.
    const MAX_STORED_BLOCK: usize = 65_535;
    let num_blocks = raw.len().div_ceil(MAX_STORED_BLOCK).max(1);
    let mut zlib = Vec::with_capacity(2 + raw.len() + num_blocks * 5 + 4);
    zlib.push(0x78); // CMF: deflate, 32K window
    zlib.push(0x01); // FLG: no dict, check bits (0x7801 % 31 == 0)

    let mut offset = 0usize;
    loop {
        let remaining = raw.len().saturating_sub(offset);
        let chunk_len = remaining.min(MAX_STORED_BLOCK);
        let is_final = offset + chunk_len >= raw.len();
        zlib.push(u8::from(is_final)); // BFINAL | BTYPE=00 (stored)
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
    ihdr[8] = 8; // bit depth
    ihdr[9] = color_type;
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace

    let mut out = Vec::with_capacity(64 + zlib.len() + 256);
    out.extend_from_slice(&PNG_SIGNATURE);
    append_png_chunk(&mut out, *b"IHDR", &ihdr)?;
    append_thumbnail_text_chunks(&mut out, meta)?;
    append_png_chunk(&mut out, *b"IDAT", &zlib)?;
    append_png_chunk(&mut out, *b"IEND", &[])?;
    Ok(out)
}

/// Converts a server thumbnail payload (`image/png` or baseline `image/jpeg`) into a
/// spec-compliant FreeDesktop thumbnail PNG carrying plain uncompressed `tEXt` chunks
/// (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`).
pub fn server_thumbnail_to_xdg_png(
    bytes: &[u8],
    media_type: &str,
    meta: &ThumbnailMetadata,
) -> Result<Vec<u8>> {
    if bytes.starts_with(&PNG_SIGNATURE) {
        return inject_thumbnail_text_chunks(bytes, meta);
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        let decoded = decode_baseline_jpeg(bytes)?;
        return encode_rgb_png(decoded.width, decoded.height, &decoded.rgb, meta);
    }
    Err(FuseError::InvalidThumbnail {
        detail: format!(
            "unsupported thumbnail image encoding (content-type {media_type:?}, {} bytes)",
            bytes.len()
        ),
    })
}

/// Renders a clean 128x128 file-type fallback icon PNG carrying plain uncompressed
/// `tEXt` chunks (`Thumb::URI`, `Thumb::MTime`, `Thumb::Size`).
///
/// Written into `$XDG_CACHE_HOME/thumbnails/{normal,large}/` ONLY when a cold large-file
/// thumbnailer read exceeds the 2-second wait, and atomically replaced once the real
/// server thumbnail arrives.
pub fn render_fallback_icon_png(
    category: FallbackIconCategory,
    meta: &ThumbnailMetadata,
) -> Result<Vec<u8>> {
    const SIZE: u32 = 128;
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

    // Draw clean document card (x: 20..108, y: 12..116) with folded top-right corner.
    for y in 12..116usize {
        for x in 20..108usize {
            // Cut top-right diagonal fold (x >= 84, y <= 36, (x - 84) + (36 - y) > 24).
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

    // Draw simple crisp geometric category glyph in the center of the card.
    match category {
        FallbackIconCategory::Image => {
            // Simple mountain silhouette + sun dot.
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
            // Right-pointing play triangle centered in card.
            for y in 46..86usize {
                let dy = y.abs_diff(66);
                let max_dx = 30usize.saturating_sub((dy * 3) / 2);
                for x in 50..=(50 + max_dx).min(86) {
                    set_px(&mut rgba, x, y, accent);
                }
            }
        }
        FallbackIconCategory::Pdf => {
            // Top accent band + horizontal document lines.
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
            // Equalizer vertical bars.
            for &(bx, h) in &[(40usize, 18usize), (52, 34), (64, 44), (76, 28), (88, 16)] {
                for y in (90 - h)..90 {
                    for x in bx..bx + 6 {
                        set_px(&mut rgba, x, y, accent);
                    }
                }
            }
        }
        FallbackIconCategory::Generic => {
            // Clean horizontal document bars.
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

    encode_rgba_png(SIZE, SIZE, &rgba, meta)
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
    fn fallback_icon_png_contains_valid_uncompressed_text_chunks() {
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
    fn inject_replaces_existing_and_compressed_thumb_chunks_with_plain_text() {
        let meta_old = ThumbnailMetadata {
            uri: "file:///old".to_string(),
            mtime_secs: 100,
            size_bytes: 50,
        };
        let mut base = encode_rgba_png(2, 2, &[255u8; 16], &meta_old).unwrap();
        // Splice a fake zTXt Thumb::URI chunk before IEND to ensure stripping works.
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
    fn inject_rejects_corrupted_crc_and_non_png() {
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
    }
}
