//! Pure-Rust baseline DCT JPEG (`SOF0`) decoder for transcoding server-returned
//! `image/jpeg` thumbnails (from Outpost's `/api/v1/drive/items/{id}/thumbnail`)
//! into FreeDesktop-compliant PNGs without adding external Cargo dependencies.
//!
//! Strictly bounded to thumbnail-sized images (`<= 2048x2048`, `<= 4_194_304` pixels)
//! with zero `unsafe` code and checked indexing throughout.

use crate::error::{FuseError, Result};

const MAX_JPEG_DIM: u32 = 2048;
const MAX_JPEG_PIXELS: u64 = 4_194_304;

/// Zigzag index table mapping scan order `0..64` to natural 8x8 block index.
const ZIGZAG: [usize; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
    13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
    52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

/// Decoded 8-bit sRGB image produced by [`decode_baseline_jpeg`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedRgbImage {
    pub width: u32,
    pub height: u32,
    /// Packed `width * height * 3` RGB bytes in row-major order.
    pub rgb: Vec<u8>,
}

#[derive(Clone, Default)]
struct HuffmanTable {
    values: Vec<u8>,
    max_code: [i32; 17],
    val_offset: [i32; 17],
    present: bool,
}

impl HuffmanTable {
    fn build(counts: &[u8; 16], symbols: &[u8]) -> Result<Self> {
        let total: usize = counts.iter().map(|&c| usize::from(c)).sum();
        if total != symbols.len() || total > 256 {
            return Err(jpeg_err("invalid Huffman symbol count"));
        }
        let mut max_code = [-1i32; 17];
        let mut val_offset = [0i32; 17];

        let mut code: u32 = 0;
        let mut idx: usize = 0;
        for bits in 1..=16 {
            let count = usize::from(counts[bits - 1]);
            if count > 0 {
                val_offset[bits] = (idx as i32) - (code as i32);
                code += count as u32;
                idx += count;
                max_code[bits] = (code as i32) - 1;
            }
            code <<= 1;
        }

        Ok(Self {
            values: symbols.to_vec(),
            max_code,
            val_offset,
            present: true,
        })
    }
}

#[derive(Clone, Copy, Default)]
struct ComponentSpec {
    id: u8,
    h_samp: u8,
    v_samp: u8,
    q_table: u8,
    dc_table: u8,
    ac_table: u8,
    dc_pred: i32,
}

struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
    bit_buf: u32,
    bit_count: u8,
    eof_hit: bool,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8], pos: usize) -> Self {
        Self {
            data,
            pos,
            bit_buf: 0,
            bit_count: 0,
            eof_hit: false,
        }
    }

    fn read_next_entropy_byte(&mut self) -> Result<u8> {
        if self.pos >= self.data.len() {
            self.eof_hit = true;
            return Ok(0);
        }
        let b = self.data[self.pos];
        self.pos += 1;
        if b != 0xFF {
            return Ok(b);
        }
        // Skip fill 0xFF bytes per JPEG spec while keeping the last 0xFF index.
        let mut last_ff = self.pos - 1;
        while self.pos < self.data.len() && self.data[self.pos] == 0xFF {
            last_ff = self.pos;
            self.pos += 1;
        }
        if self.pos >= self.data.len() {
            self.eof_hit = true;
            return Ok(0);
        }
        let next = self.data[self.pos];
        if next == 0x00 {
            // Byte-stuffed literal 0xFF.
            self.pos += 1;
            return Ok(0xFF);
        }
        // Marker encountered in entropy stream (e.g. EOI / RSTn): rewind to the 0xFF
        // byte directly before the marker and feed zero padding bits so the final
        // buffered symbol can finish cleanly without losing the marker.
        self.pos = last_ff;
        Ok(0)
    }

    fn read_bit(&mut self) -> Result<u32> {
        if self.bit_count == 0 {
            let byte = self.read_next_entropy_byte()?;
            self.bit_buf = u32::from(byte);
            self.bit_count = 8;
        }
        self.bit_count -= 1;
        Ok((self.bit_buf >> self.bit_count) & 1)
    }

    fn read_bits(&mut self, n: u8) -> Result<u32> {
        let mut out = 0u32;
        for _ in 0..n {
            out = (out << 1) | self.read_bit()?;
        }
        Ok(out)
    }

    fn decode_huffman(&mut self, table: &HuffmanTable) -> Result<u8> {
        if !table.present {
            return Err(jpeg_err("missing Huffman table"));
        }
        let mut code: i32 = 0;
        for bits in 1..=16 {
            code = (code << 1) | (self.read_bit()? as i32);
            if table.max_code[bits] >= 0 && code <= table.max_code[bits] {
                let idx = code + table.val_offset[bits];
                let idx_usize =
                    usize::try_from(idx).map_err(|_| jpeg_err("invalid Huffman index"))?;
                return table
                    .values
                    .get(idx_usize)
                    .copied()
                    .ok_or_else(|| jpeg_err("Huffman index out of bounds"));
            }
        }
        Err(jpeg_err("invalid Huffman code in JPEG scan"))
    }

    fn consume_restart_marker(&mut self, expected_rst: u8) -> Result<()> {
        self.bit_buf = 0;
        self.bit_count = 0;
        while self.pos < self.data.len() && self.data[self.pos] != 0xFF {
            self.pos += 1;
        }
        while self.pos < self.data.len() && self.data[self.pos] == 0xFF {
            self.pos += 1;
        }
        if self.pos >= self.data.len() {
            return Err(jpeg_err("unexpected EOF before restart marker"));
        }
        let marker = self.data[self.pos];
        if marker != 0xD0 + (expected_rst & 7) {
            return Err(jpeg_err("unexpected JPEG restart marker"));
        }
        self.pos += 1;
        Ok(())
    }
}

fn extend_sign(val: u32, bits: u8) -> i32 {
    if bits == 0 {
        return 0;
    }
    let threshold = 1u32 << (bits - 1);
    if val < threshold {
        (val as i32) - ((1i32 << bits) - 1)
    } else {
        val as i32
    }
}

fn build_cosine_table() -> [[f32; 8]; 8] {
    let mut table = [[0.0f32; 8]; 8];
    for (u, row) in table.iter_mut().enumerate() {
        let cu = if u == 0 {
            std::f32::consts::FRAC_1_SQRT_2
        } else {
            1.0
        };
        for (x, cell) in row.iter_mut().enumerate() {
            let angle = ((2 * x + 1) as f32) * (u as f32) * std::f32::consts::PI / 16.0;
            *cell = cu * angle.cos();
        }
    }
    table
}

/// 2D separable 8x8 inverse DCT producing level-shifted `[0, 255]` samples.
fn idct_8x8(coeffs: &[i32; 64], cos_table: &[[f32; 8]; 8]) -> [u8; 64] {
    let mut tmp = [0.0f32; 64];
    for y in 0..8 {
        let row_off = y * 8;
        for x in 0..8 {
            let mut sum = 0.0f32;
            for u in 0..8 {
                sum += (coeffs[row_off + u] as f32) * cos_table[u][x];
            }
            tmp[row_off + x] = sum * 0.5;
        }
    }
    let mut out = [0u8; 64];
    for x in 0..8 {
        for y in 0..8 {
            let mut sum = 0.0f32;
            for v in 0..8 {
                sum += tmp[v * 8 + x] * cos_table[v][y];
            }
            let sample = (sum * 0.5 + 128.0).round().clamp(0.0, 255.0);
            out[y * 8 + x] = sample as u8;
        }
    }
    out
}

fn ycbcr_to_rgb(y: u8, cb: u8, cr: u8) -> [u8; 3] {
    let yf = f32::from(y);
    let cbf = f32::from(cb) - 128.0;
    let crf = f32::from(cr) - 128.0;
    let r = (yf + 1.402 * crf).round().clamp(0.0, 255.0) as u8;
    let g = (yf - 0.344_136 * cbf - 0.714_136 * crf)
        .round()
        .clamp(0.0, 255.0) as u8;
    let b = (yf + 1.772 * cbf).round().clamp(0.0, 255.0) as u8;
    [r, g, b]
}

fn read_be_u16(data: &[u8], pos: usize) -> Result<u16> {
    let slice = data
        .get(pos..pos + 2)
        .ok_or_else(|| jpeg_err("unexpected EOF reading u16"))?;
    Ok(u16::from_be_bytes([slice[0], slice[1]]))
}

fn jpeg_err(detail: &str) -> FuseError {
    FuseError::InvalidThumbnail {
        detail: detail.to_string(),
    }
}

/// Decodes a baseline DCT (`SOF0`) 8-bit grayscale or YCbCr JPEG image into packed RGB bytes.
pub fn decode_baseline_jpeg(data: &[u8]) -> Result<DecodedRgbImage> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return Err(jpeg_err("missing JPEG SOI marker"));
    }

    let mut q_tables: [Option<[u16; 64]>; 4] = [None, None, None, None];
    let mut dc_tables: [HuffmanTable; 4] = Default::default();
    let mut ac_tables: [HuffmanTable; 4] = Default::default();
    let mut width: u32 = 0;
    let mut height: u32 = 0;
    let mut components: Vec<ComponentSpec> = Vec::new();
    let mut restart_interval: u16 = 0;
    let mut pos: usize = 2;

    while pos < data.len() {
        // Seek next marker starting with 0xFF.
        if data[pos] != 0xFF {
            return Err(jpeg_err("expected JPEG marker prefix 0xFF"));
        }
        while pos < data.len() && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= data.len() {
            return Err(jpeg_err("unexpected EOF after 0xFF"));
        }
        let marker = data[pos];
        pos += 1;

        match marker {
            0xD9 => return Err(jpeg_err("JPEG ended before SOS scan data")),
            0x01 | 0xD0..=0xD7 => continue, // Standalone markers without payload.
            0xDB => {
                // DQT: Define Quantization Table(s).
                let seg_len = usize::from(read_be_u16(data, pos)?);
                if seg_len < 2 || pos + seg_len > data.len() {
                    return Err(jpeg_err("invalid DQT segment length"));
                }
                let end = pos + seg_len;
                let mut p = pos + 2;
                while p < end {
                    let info = data[p];
                    p += 1;
                    let precision = info >> 4;
                    let table_id = usize::from(info & 0x0F);
                    if table_id >= 4 {
                        return Err(jpeg_err("invalid DQT table ID"));
                    }
                    let mut qt = [0u16; 64];
                    match precision {
                        0 => {
                            if p + 64 > end {
                                return Err(jpeg_err("truncated 8-bit DQT"));
                            }
                            for (i, slot) in qt.iter_mut().enumerate() {
                                *slot = u16::from(data[p + i]);
                            }
                            p += 64;
                        }
                        1 => {
                            if p + 128 > end {
                                return Err(jpeg_err("truncated 16-bit DQT"));
                            }
                            for (i, slot) in qt.iter_mut().enumerate() {
                                *slot = read_be_u16(data, p + i * 2)?;
                            }
                            p += 128;
                        }
                        _ => return Err(jpeg_err("unsupported DQT precision")),
                    }
                    q_tables[table_id] = Some(qt);
                }
                pos = end;
            }
            0xC4 => {
                // DHT: Define Huffman Table(s).
                let seg_len = usize::from(read_be_u16(data, pos)?);
                if seg_len < 2 || pos + seg_len > data.len() {
                    return Err(jpeg_err("invalid DHT segment length"));
                }
                let end = pos + seg_len;
                let mut p = pos + 2;
                while p < end {
                    if p + 17 > end {
                        return Err(jpeg_err("truncated DHT header"));
                    }
                    let info = data[p];
                    p += 1;
                    let class = info >> 4;
                    let table_id = usize::from(info & 0x0F);
                    if class > 1 || table_id >= 4 {
                        return Err(jpeg_err("invalid DHT class or table ID"));
                    }
                    let mut counts = [0u8; 16];
                    counts.copy_from_slice(&data[p..p + 16]);
                    p += 16;
                    let sym_count: usize = counts.iter().map(|&c| usize::from(c)).sum();
                    if p + sym_count > end {
                        return Err(jpeg_err("truncated DHT symbol list"));
                    }
                    let table = HuffmanTable::build(&counts, &data[p..p + sym_count])?;
                    p += sym_count;
                    if class == 0 {
                        dc_tables[table_id] = table;
                    } else {
                        ac_tables[table_id] = table;
                    }
                }
                pos = end;
            }
            0xDD => {
                // DRI: Define Restart Interval.
                let seg_len = usize::from(read_be_u16(data, pos)?);
                if seg_len != 4 || pos + seg_len > data.len() {
                    return Err(jpeg_err("invalid DRI segment"));
                }
                restart_interval = read_be_u16(data, pos + 2)?;
                pos += seg_len;
            }
            0xC0 => {
                // SOF0: Baseline DCT.
                let seg_len = usize::from(read_be_u16(data, pos)?);
                if seg_len < 8 || pos + seg_len > data.len() {
                    return Err(jpeg_err("invalid SOF0 segment"));
                }
                let precision = data[pos + 2];
                if precision != 8 {
                    return Err(jpeg_err("only 8-bit baseline JPEG is supported"));
                }
                height = u32::from(read_be_u16(data, pos + 3)?);
                width = u32::from(read_be_u16(data, pos + 5)?);
                if width == 0
                    || height == 0
                    || width > MAX_JPEG_DIM
                    || height > MAX_JPEG_DIM
                    || u64::from(width) * u64::from(height) > MAX_JPEG_PIXELS
                {
                    return Err(jpeg_err("JPEG thumbnail dimensions out of bounds"));
                }
                let num_comp = usize::from(data[pos + 7]);
                if (num_comp != 1 && num_comp != 3) || seg_len != 8 + num_comp * 3 {
                    return Err(jpeg_err(
                        "only 1-component (grayscale) or 3-component (YCbCr) JPEG is supported",
                    ));
                }
                components.clear();
                for i in 0..num_comp {
                    let base = pos + 8 + i * 3;
                    let id = data[base];
                    let samp = data[base + 1];
                    let h_samp = samp >> 4;
                    let v_samp = samp & 0x0F;
                    let q_table = data[base + 2];
                    if h_samp == 0 || h_samp > 4 || v_samp == 0 || v_samp > 4 || q_table >= 4 {
                        return Err(jpeg_err("invalid SOF0 component sampling or q_table"));
                    }
                    components.push(ComponentSpec {
                        id,
                        h_samp,
                        v_samp,
                        q_table,
                        dc_table: 0,
                        ac_table: 0,
                        dc_pred: 0,
                    });
                }
                pos += seg_len;
            }
            0xC1..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF => {
                return Err(jpeg_err(
                    "only baseline DCT (SOF0) JPEG thumbnails are supported",
                ));
            }
            0xDA => {
                // SOS: Start of Scan.
                let seg_len = usize::from(read_be_u16(data, pos)?);
                if seg_len < 6 || pos + seg_len > data.len() {
                    return Err(jpeg_err("invalid SOS segment"));
                }
                if width == 0 || height == 0 || components.is_empty() {
                    return Err(jpeg_err("SOS encountered before SOF0"));
                }
                let scan_comp_count = usize::from(data[pos + 2]);
                if scan_comp_count != components.len() || seg_len != 6 + scan_comp_count * 2 {
                    return Err(jpeg_err(
                        "non-interleaved or mismatched SOS component count unsupported",
                    ));
                }
                let mut scan_order = Vec::with_capacity(scan_comp_count);
                for i in 0..scan_comp_count {
                    let cs = data[pos + 3 + i * 2];
                    let td_ta = data[pos + 4 + i * 2];
                    let dc_t = td_ta >> 4;
                    let ac_t = td_ta & 0x0F;
                    if dc_t >= 4 || ac_t >= 4 {
                        return Err(jpeg_err("invalid SOS Huffman table selector"));
                    }
                    let comp_idx = components
                        .iter()
                        .position(|c| c.id == cs)
                        .ok_or_else(|| jpeg_err("SOS references unknown component ID"))?;
                    components[comp_idx].dc_table = dc_t;
                    components[comp_idx].ac_table = ac_t;
                    scan_order.push(comp_idx);
                }
                let ss = data[pos + 3 + scan_comp_count * 2];
                let se = data[pos + 4 + scan_comp_count * 2];
                let ah_al = data[pos + 5 + scan_comp_count * 2];
                if ss != 0 || se != 63 || ah_al != 0 {
                    return Err(jpeg_err("unexpected progressive spectral selection in SOS"));
                }
                pos += seg_len;

                return decode_scan(
                    data,
                    pos,
                    width,
                    height,
                    &mut components,
                    &scan_order,
                    &q_tables,
                    &dc_tables,
                    &ac_tables,
                    restart_interval,
                );
            }
            _ => {
                // Skip APPn, COM, and other length-prefixed segments.
                let seg_len = usize::from(read_be_u16(data, pos)?);
                if seg_len < 2 || pos + seg_len > data.len() {
                    return Err(jpeg_err("truncated JPEG segment"));
                }
                pos += seg_len;
            }
        }
    }

    Err(jpeg_err("JPEG ended without scan data"))
}

#[allow(clippy::too_many_arguments)]
fn decode_scan(
    data: &[u8],
    scan_start: usize,
    width: u32,
    height: u32,
    components: &mut [ComponentSpec],
    scan_order: &[usize],
    q_tables: &[Option<[u16; 64]>; 4],
    dc_tables: &[HuffmanTable; 4],
    ac_tables: &[HuffmanTable; 4],
    restart_interval: u16,
) -> Result<DecodedRgbImage> {
    let max_h = components
        .iter()
        .map(|c| usize::from(c.h_samp))
        .max()
        .unwrap_or(1);
    let max_v = components
        .iter()
        .map(|c| usize::from(c.v_samp))
        .max()
        .unwrap_or(1);

    let mcu_w = max_h * 8;
    let mcu_h = max_v * 8;
    let mcu_cols = (width as usize).div_ceil(mcu_w);
    let mcu_rows = (height as usize).div_ceil(mcu_h);

    let cos_table = build_cosine_table();
    let mut reader = BitReader::new(data, scan_start);

    let pixel_count = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(3))
        .ok_or_else(|| jpeg_err("RGB buffer size overflow"))?;
    let mut rgb = vec![0u8; pixel_count];

    let mut mcu_index: usize = 0;
    let mut rst_num: u8 = 0;

    // Temporary per-MCU component sample buffers (sized for max 4x4 blocks = 32x32).
    let mut comp_planes: Vec<Vec<u8>> = components
        .iter()
        .map(|c| vec![0u8; usize::from(c.h_samp) * 8 * usize::from(c.v_samp) * 8])
        .collect();

    for mcu_y in 0..mcu_rows {
        for mcu_x in 0..mcu_cols {
            if restart_interval > 0
                && mcu_index > 0
                && mcu_index.is_multiple_of(usize::from(restart_interval))
            {
                reader.consume_restart_marker(rst_num)?;
                rst_num = (rst_num + 1) & 7;
                for comp in components.iter_mut() {
                    comp.dc_pred = 0;
                }
            }

            for &comp_idx in scan_order {
                let comp = components[comp_idx];
                let qt = q_tables[usize::from(comp.q_table)]
                    .ok_or_else(|| jpeg_err("missing quantization table"))?;
                let dc_tab = &dc_tables[usize::from(comp.dc_table)];
                let ac_tab = &ac_tables[usize::from(comp.ac_table)];
                let plane_w = usize::from(comp.h_samp) * 8;
                let mut dc_pred = comp.dc_pred;

                for bv in 0..usize::from(comp.v_samp) {
                    for bh in 0..usize::from(comp.h_samp) {
                        let mut coeffs = [0i32; 64];

                        // DC coefficient.
                        let dc_cat = reader.decode_huffman(dc_tab)?;
                        if dc_cat > 15 {
                            return Err(jpeg_err("invalid JPEG DC category"));
                        }
                        let dc_diff = if dc_cat == 0 {
                            0
                        } else {
                            let bits = reader.read_bits(dc_cat)?;
                            extend_sign(bits, dc_cat)
                        };
                        dc_pred = dc_pred.wrapping_add(dc_diff);
                        coeffs[0] = dc_pred.wrapping_mul(i32::from(qt[0]));

                        // AC coefficients.
                        let mut k: usize = 1;
                        while k < 64 {
                            let sym = reader.decode_huffman(ac_tab)?;
                            if sym == 0x00 {
                                break; // EOB
                            }
                            let run = usize::from(sym >> 4);
                            let size = sym & 0x0F;
                            if size == 0 {
                                if run == 15 {
                                    // ZRL: 16 zeros.
                                    k += 16;
                                    continue;
                                }
                                break;
                            }
                            k += run;
                            if k >= 64 {
                                return Err(jpeg_err("AC coefficient index out of bounds"));
                            }
                            let bits = reader.read_bits(size)?;
                            let val = extend_sign(bits, size);
                            coeffs[ZIGZAG[k]] = val.wrapping_mul(i32::from(qt[k]));
                            k += 1;
                        }

                        let block = idct_8x8(&coeffs, &cos_table);
                        let plane = &mut comp_planes[comp_idx];
                        for py in 0..8 {
                            let dst_row = (bv * 8 + py) * plane_w + bh * 8;
                            plane[dst_row..dst_row + 8].copy_from_slice(&block[py * 8..py * 8 + 8]);
                        }
                    }
                }
                components[comp_idx].dc_pred = dc_pred;
            }

            // Write MCU pixels into output RGB buffer with nearest/box upsampling.
            let base_y = mcu_y * mcu_h;
            let base_x = mcu_x * mcu_w;
            let lim_y = (base_y + mcu_h).min(height as usize);
            let lim_x = (base_x + mcu_w).min(width as usize);

            if components.len() == 1 {
                let c0 = components[0];
                let plane_w = usize::from(c0.h_samp) * 8;
                let y_plane = &comp_planes[0];
                for py in base_y..lim_y {
                    let ly = py - base_y;
                    let y0 = (ly * usize::from(c0.v_samp)) / max_v;
                    let row_start = py * (width as usize) * 3;
                    for px in base_x..lim_x {
                        let lx = px - base_x;
                        let x0 = (lx * usize::from(c0.h_samp)) / max_h;
                        let lum = y_plane[y0 * plane_w + x0];
                        let off = row_start + px * 3;
                        rgb[off] = lum;
                        rgb[off + 1] = lum;
                        rgb[off + 2] = lum;
                    }
                }
            } else {
                let c0 = components[0];
                let c1 = components[1];
                let c2 = components[2];
                let w0 = usize::from(c0.h_samp) * 8;
                let w1 = usize::from(c1.h_samp) * 8;
                let w2 = usize::from(c2.h_samp) * 8;
                let p0 = &comp_planes[0];
                let p1 = &comp_planes[1];
                let p2 = &comp_planes[2];

                for py in base_y..lim_y {
                    let ly = py - base_y;
                    let y0 = (ly * usize::from(c0.v_samp)) / max_v;
                    let y1 = (ly * usize::from(c1.v_samp)) / max_v;
                    let y2 = (ly * usize::from(c2.v_samp)) / max_v;
                    let row_start = py * (width as usize) * 3;
                    for px in base_x..lim_x {
                        let lx = px - base_x;
                        let x0 = (lx * usize::from(c0.h_samp)) / max_h;
                        let x1 = (lx * usize::from(c1.h_samp)) / max_h;
                        let x2 = (lx * usize::from(c2.h_samp)) / max_h;
                        let [r, g, b] =
                            ycbcr_to_rgb(p0[y0 * w0 + x0], p1[y1 * w1 + x1], p2[y2 * w2 + x2]);
                        let off = row_start + px * 3;
                        rgb[off] = r;
                        rgb[off + 1] = g;
                        rgb[off + 2] = b;
                    }
                }
            }

            mcu_index += 1;
        }
    }

    if reader.eof_hit {
        return Err(jpeg_err("truncated JPEG entropy scan before EOI"));
    }

    Ok(DecodedRgbImage { width, height, rgb })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    /// Genuine 24x16 4:2:0 YCbCr baseline JPEG produced by Go's `image/jpeg.Encode`
    /// with four color quadrants (TL red, TR green, BL blue, BR yellow).
    const GO_COLOR_420_24X16_JPEG: &[u8] = &[
        0xff, 0xd8, 0xff, 0xdb, 0x00, 0x84, 0x00, 0x03, 0x02, 0x02, 0x03, 0x02, 0x02, 0x03, 0x03,
        0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05, 0x05, 0x04, 0x04, 0x05, 0x0a, 0x07,
        0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b, 0x0a, 0x0b, 0x0b, 0x0d, 0x0e, 0x12, 0x10,
        0x0d, 0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10, 0x16, 0x10, 0x11, 0x13, 0x14, 0x15, 0x15, 0x15,
        0x0c, 0x0f, 0x17, 0x18, 0x16, 0x14, 0x18, 0x12, 0x14, 0x15, 0x14, 0x01, 0x03, 0x04, 0x04,
        0x05, 0x04, 0x05, 0x09, 0x05, 0x05, 0x09, 0x14, 0x0d, 0x0b, 0x0d, 0x14, 0x14, 0x14, 0x14,
        0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14,
        0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14,
        0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14, 0x14,
        0x14, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x18, 0x03, 0x01, 0x22, 0x00, 0x02,
        0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xc4, 0x01, 0xa2, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01,
        0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03,
        0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x10, 0x00, 0x02, 0x01, 0x03, 0x03, 0x02,
        0x04, 0x03, 0x05, 0x05, 0x04, 0x04, 0x00, 0x00, 0x01, 0x7d, 0x01, 0x02, 0x03, 0x00, 0x04,
        0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32,
        0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62,
        0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a,
        0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a,
        0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
        0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88,
        0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
        0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2,
        0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8,
        0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3,
        0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0x01, 0x00, 0x03, 0x01, 0x01, 0x01, 0x01, 0x01,
        0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05,
        0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x11, 0x00, 0x02, 0x01, 0x02, 0x04, 0x04, 0x03, 0x04,
        0x07, 0x05, 0x04, 0x04, 0x00, 0x01, 0x02, 0x77, 0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05,
        0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14,
        0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a,
        0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a,
        0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53,
        0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a,
        0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88,
        0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
        0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2,
        0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8,
        0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5,
        0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03,
        0x11, 0x00, 0x3f, 0x00, 0xf1, 0x2a, 0xee, 0xbe, 0x17, 0xff, 0x00, 0xcc, 0x4f, 0xfe, 0xd9,
        0x7f, 0xec, 0xf5, 0xe2, 0xf5, 0xf5, 0x9f, 0xec, 0x19, 0xff, 0x00, 0x33, 0xcf, 0xfd, 0xb8,
        0xff, 0x00, 0xed, 0xc5, 0x75, 0x78, 0x83, 0xe1, 0xb7, 0xfa, 0x9f, 0xc3, 0x58, 0xac, 0xef,
        0xeb, 0x7e, 0xd7, 0xd9, 0x72, 0x7b, 0xbc, 0x9c, 0xb7, 0xe6, 0xa9, 0x08, 0x7c, 0x5c, 0xf2,
        0xb5, 0xb9, 0xaf, 0xb3, 0xbd, 0xad, 0xe6, 0x7d, 0x8f, 0x12, 0xf1, 0xff, 0x00, 0xfa, 0xff,
        0x00, 0x95, 0x56, 0xe1, 0xaf, 0xaa, 0xfb, 0x0f, 0x6f, 0xcb, 0xef, 0xf3, 0xf3, 0xf2, 0xf2,
        0x49, 0x54, 0xf8, 0x79, 0x21, 0x7b, 0xf2, 0x5b, 0xe2, 0x56, 0xbd, 0xf5, 0xb5, 0x9e, 0x7d,
        0x15, 0xf6, 0x1d, 0x15, 0xfc, 0x6b, 0xfe, 0xb3, 0x7f, 0xd3, 0x9f, 0xfc, 0x9b, 0xff, 0x00,
        0xb5, 0x3f, 0x0b, 0xff, 0x00, 0x88, 0x55, 0xff, 0x00, 0x51, 0xbf, 0xf9, 0x4f, 0xff, 0x00,
        0xb7, 0x3f, 0xff, 0xd9,
    ];

    #[test]
    fn rejects_corrupt_truncated_and_non_jpeg_inputs_without_panicking() {
        assert!(decode_baseline_jpeg(&[]).is_err());
        assert!(decode_baseline_jpeg(&[0x89, b'P', b'N', b'G']).is_err());
        assert!(decode_baseline_jpeg(&[0xFF, 0xD8, 0xFF, 0xD9]).is_err());
        // Progressive SOF2 rejected cleanly
        assert!(decode_baseline_jpeg(&[0xFF, 0xD8, 0xFF, 0xC2, 0x00, 0x02]).is_err());
        // Truncated entropy stream must fail instead of returning silent garbage
        assert!(decode_baseline_jpeg(
            &GO_COLOR_420_24X16_JPEG[..GO_COLOR_420_24X16_JPEG.len() - 40]
        )
        .is_err());
    }

    #[test]
    fn decodes_realistic_go_color_420_multi_block_jpeg_quadrants() {
        let img = decode_baseline_jpeg(GO_COLOR_420_24X16_JPEG).expect("decode 24x16 4:2:0 JPEG");
        assert_eq!(img.width, 24);
        assert_eq!(img.height, 16);
        let px = |x: usize, y: usize| -> [u8; 3] {
            let off = (y * 24 + x) * 3;
            [img.rgb[off], img.rgb[off + 1], img.rgb[off + 2]]
        };
        // Top-left red (~220, 30, 30)
        let tl = px(3, 3);
        assert!(tl[0] > 180 && tl[1] < 70 && tl[2] < 70, "TL={tl:?}");
        // Top-right green (~30, 200, 40)
        let tr = px(20, 3);
        assert!(tr[0] < 70 && tr[1] > 170 && tr[2] < 80, "TR={tr:?}");
        // Bottom-left blue (~30, 60, 230)
        let bl = px(3, 12);
        assert!(bl[0] < 70 && bl[1] < 95 && bl[2] > 190, "BL={bl:?}");
        // Bottom-right yellow (~235, 220, 40)
        let br = px(20, 12);
        assert!(br[0] > 200 && br[1] > 185 && br[2] < 80, "BR={br:?}");
    }

    #[test]
    fn decodes_minimal_valid_1x1_grayscale_baseline_jpeg() {
        // Hand-assembled 1x1 baseline SOF0 grayscale JPEG (single DC=0, EOB).
        let mut jpg = Vec::new();
        jpg.extend_from_slice(&[0xFF, 0xD8]); // SOI
                                              // DQT table 0 (all 1s)
        jpg.extend_from_slice(&[0xFF, 0xDB, 0x00, 67, 0x00]);
        jpg.extend_from_slice(&[1u8; 64]);
        // SOF0: 8-bit, 1x1, 1 component (id=1, 1x1, qt=0)
        jpg.extend_from_slice(&[0xFF, 0xC0, 0x00, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
        // DHT DC table 0: 1 symbol of length 1 -> symbol 0 (DC diff=0)
        jpg.extend_from_slice(&[0xFF, 0xC4, 0x00, 20, 0x00]);
        jpg.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00]);
        // DHT AC table 0: 1 symbol of length 1 -> symbol 0x00 (EOB)
        jpg.extend_from_slice(&[0xFF, 0xC4, 0x00, 20, 0x10]);
        jpg.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00]);
        // SOS: 1 component id=1, dc=0 ac=0, Ss=0 Se=63 AhAl=0
        jpg.extend_from_slice(&[0xFF, 0xDA, 0x00, 8, 1, 1, 0x00, 0, 63, 0]);
        // Entropy: bit 0 (DC=0), bit 0 (AC=EOB), pad 1s -> 0b0011_1111 = 0x3F
        jpg.push(0x3F);
        jpg.extend_from_slice(&[0xFF, 0xD9]); // EOI

        let img = decode_baseline_jpeg(&jpg).expect("decode minimal 1x1 JPEG");
        assert_eq!(img.width, 1);
        assert_eq!(img.height, 1);
        // Level shift 0 + 128 = 128 across R, G, B.
        assert_eq!(img.rgb, vec![128, 128, 128]);
    }
}
