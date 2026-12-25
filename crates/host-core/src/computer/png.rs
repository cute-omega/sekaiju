//! Minimal PNG decode/resize/encode for Computer screenshots.
//!
//! Screenshots from the Windows helper are 8-bit RGB/RGBA PNGs. When one
//! exceeds the inline image budget we decode it, scale it down (never wider
//! than `MAX_INLINE_IMAGE_WIDTH`), and re-encode it as an RGB PNG. The encoder
//! uses valid zlib stored blocks so no new compression dependency is needed.

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

pub struct FittedPng {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub scaled: bool,
}

pub fn read_png_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    if bytes.len() < 24 || &bytes[..8] != PNG_SIGNATURE {
        return Err("image is not a PNG file".into());
    }
    if &bytes[12..16] != b"IHDR" {
        return Err("PNG is missing its IHDR header".into());
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if width == 0 || height == 0 {
        return Err("PNG has zero dimensions".into());
    }
    Ok((width, height))
}

/// Return the original PNG when it fits, otherwise scale it to `max_width`
/// and, if still too large, keep reducing both dimensions until it fits.
pub fn fit_png_to_limits(
    bytes: &[u8],
    max_bytes: usize,
    max_width: u32,
) -> Result<FittedPng, String> {
    let (width, height) = read_png_dimensions(bytes)?;
    if bytes.len() <= max_bytes && width <= max_width {
        return Ok(FittedPng {
            bytes: bytes.to_vec(),
            width,
            height,
            scaled: false,
        });
    }
    let image = decode_png(bytes)?;
    let mut target_width = image.width.min(max_width).max(1);
    let mut target_height = if image.width > 0 {
        let scaled = (image.height as u64 * target_width as u64 + image.width as u64 / 2)
            / image.width as u64;
        (scaled.max(1)).min(u32::MAX as u64) as u32
    } else {
        1
    };
    loop {
        let rgb = resize_rgba_to_rgb(&image, target_width, target_height);
        let encoded = encode_rgb_png(target_width, target_height, &rgb)?;
        if encoded.len() <= max_bytes {
            return Ok(FittedPng {
                bytes: encoded,
                width: target_width,
                height: target_height,
                scaled: true,
            });
        }
        if target_width <= 16 || target_height <= 16 {
            return Err("screenshot is too large to fit inside the inline image budget".into());
        }
        let next_width = ((target_width as f64 * 0.8).floor() as u32).max(1);
        let next_height = ((target_height as f64 * 0.8).floor() as u32).max(1);
        target_width = next_width.min(max_width);
        target_height = next_height;
    }
}

pub fn decode_png(bytes: &[u8]) -> Result<RgbaImage, String> {
    let (width, height) = read_png_dimensions(bytes)?;
    let mut offset = 8usize;
    let mut header: Option<(u8, u8)> = None;
    let mut idat = Vec::new();
    let mut palette: Vec<[u8; 3]> = Vec::new();
    while offset + 12 <= bytes.len() {
        let length = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        let kind = &bytes[offset + 4..offset + 8];
        let data_start = offset + 8;
        let data_end = data_start
            .checked_add(length)
            .ok_or_else(|| "PNG chunk length overflow".to_string())?;
        if data_end + 4 > bytes.len() {
            return Err("PNG chunk exceeds file length".into());
        }
        let data = &bytes[data_start..data_end];
        match kind {
            b"IHDR" => {
                if data.len() != 13 {
                    return Err("PNG IHDR has the wrong length".into());
                }
                let bit_depth = data[8];
                let color_type = data[9];
                let compression = data[10];
                let filter = data[11];
                let interlace = data[12];
                if compression != 0 || filter != 0 || interlace != 0 {
                    return Err("unsupported PNG compression, filter, or interlacing".into());
                }
                if bit_depth != 8 {
                    return Err(format!("unsupported PNG bit depth {bit_depth}"));
                }
                if !matches!(color_type, 0 | 2 | 3 | 4 | 6) {
                    return Err(format!("unsupported PNG color type {color_type}"));
                }
                header = Some((bit_depth, color_type));
            }
            b"PLTE" => {
                palette = data
                    .chunks_exact(3)
                    .map(|chunk| [chunk[0], chunk[1], chunk[2]])
                    .collect();
            }
            b"IDAT" => idat.extend_from_slice(data),
            b"IEND" => break,
            _ => {}
        }
        offset = data_end + 4;
    }
    let (_, color_type) = header.ok_or_else(|| "PNG is missing IHDR".to_string())?;
    if idat.is_empty() {
        return Err("PNG has no image data".into());
    }
    let channels = match color_type {
        0 => 1,
        2 => 3,
        3 => 1,
        4 => 2,
        6 => 4,
        _ => unreachable!(),
    };
    let width_usize = width as usize;
    let height_usize = height as usize;
    let row_bytes = width_usize
        .checked_mul(channels)
        .ok_or_else(|| "PNG dimensions overflow".to_string())?;
    if row_bytes > 64 * 1024 * 1024 || height_usize > 65536 {
        return Err("PNG dimensions exceed supported bounds".into());
    }
    let raw_len = (row_bytes + 1)
        .checked_mul(height_usize)
        .ok_or_else(|| "PNG decoded size overflow".to_string())?;
    let inflated = inflate_zlib(&idat)?;
    if inflated.len() < raw_len {
        return Err("PNG image data is truncated".into());
    }
    let bpp = channels;
    let mut previous = vec![0u8; row_bytes];
    let mut current = vec![0u8; row_bytes];
    let mut rgba = vec![0u8; width_usize * height_usize * 4];
    for y in 0..height_usize {
        let filter_offset = y * (row_bytes + 1);
        let filter = inflated[filter_offset];
        let source = &inflated[filter_offset + 1..filter_offset + 1 + row_bytes];
        for x in 0..row_bytes {
            let left = if x >= bpp { current[x - bpp] } else { 0 };
            let up = previous[x];
            let up_left = if x >= bpp { previous[x - bpp] } else { 0 };
            current[x] = match filter {
                0 => source[x],
                1 => source[x].wrapping_add(left),
                2 => source[x].wrapping_add(up),
                3 => source[x].wrapping_add(((left as u16 + up as u16) / 2) as u8),
                4 => source[x].wrapping_add(paeth(left, up, up_left)),
                other => return Err(format!("unsupported PNG scanline filter {other}")),
            };
        }
        let row_out = y * width_usize * 4;
        for x in 0..width_usize {
            let src = &current[x * channels..x * channels + channels];
            let dst = row_out + x * 4;
            match color_type {
                0 => {
                    rgba[dst] = src[0];
                    rgba[dst + 1] = src[0];
                    rgba[dst + 2] = src[0];
                    rgba[dst + 3] = 255;
                }
                2 => {
                    rgba[dst] = src[0];
                    rgba[dst + 1] = src[1];
                    rgba[dst + 2] = src[2];
                    rgba[dst + 3] = 255;
                }
                3 => {
                    let entry = palette
                        .get(src[0] as usize)
                        .ok_or_else(|| "PNG palette index out of range".to_string())?;
                    rgba[dst] = entry[0];
                    rgba[dst + 1] = entry[1];
                    rgba[dst + 2] = entry[2];
                    rgba[dst + 3] = 255;
                }
                4 => {
                    rgba[dst] = src[0];
                    rgba[dst + 1] = src[0];
                    rgba[dst + 2] = src[0];
                    rgba[dst + 3] = src[1];
                }
                6 => {
                    rgba[dst] = src[0];
                    rgba[dst + 1] = src[1];
                    rgba[dst + 2] = src[2];
                    rgba[dst + 3] = src[3];
                }
                _ => unreachable!(),
            }
        }
        std::mem::swap(&mut previous, &mut current);
    }
    Ok(RgbaImage {
        width,
        height,
        rgba,
    })
}

pub struct RgbaImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

fn paeth(left: u8, up: u8, up_left: u8) -> u8 {
    let p = left as i16 + up as i16 - up_left as i16;
    let pa = (p - left as i16).abs();
    let pb = (p - up as i16).abs();
    let pc = (p - up_left as i16).abs();
    if pa <= pb && pa <= pc {
        left
    } else if pb <= pc {
        up
    } else {
        up_left
    }
}

fn resize_rgba_to_rgb(image: &RgbaImage, target_width: u32, target_height: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(target_width as usize * target_height as usize * 3);
    if image.width == 0 || image.height == 0 || target_width == 0 || target_height == 0 {
        return out;
    }
    for y in 0..target_height {
        let sy = ((y as u64 * image.height as u64) / target_height as u64)
            .min(image.height as u64 - 1) as u32;
        for x in 0..target_width {
            let sx = ((x as u64 * image.width as u64) / target_width as u64)
                .min(image.width as u64 - 1) as u32;
            let index = ((sy * image.width + sx) * 4) as usize;
            out.push(image.rgba[index]);
            out.push(image.rgba[index + 1]);
            out.push(image.rgba[index + 2]);
        }
    }
    out
}

/// Encode 8-bit RGB pixels as a valid PNG using uncompressed zlib blocks.
pub fn encode_rgb_png(width: u32, height: u32, rgb: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("PNG dimensions must be positive".into());
    }
    let expected = width as usize * height as usize * 3;
    if rgb.len() != expected {
        return Err("PNG pixel buffer length does not match dimensions".into());
    }
    let mut raw = Vec::with_capacity(expected + height as usize);
    for y in 0..height as usize {
        raw.push(0);
        let start = y * width as usize * 3;
        raw.extend_from_slice(&rgb[start..start + width as usize * 3]);
    }
    let mut zlib = Vec::with_capacity(raw.len() + raw.len() / 65535 * 5 + 16);
    zlib.extend_from_slice(&[0x78, 0x01]);
    let mut offset = 0usize;
    loop {
        let remaining = raw.len() - offset;
        let block_len = remaining.min(65535);
        let final_block = offset + block_len == raw.len();
        zlib.push(if final_block { 0x01 } else { 0x00 });
        let len16 = block_len as u16;
        zlib.extend_from_slice(&len16.to_le_bytes());
        zlib.extend_from_slice(&(!len16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + block_len]);
        offset += block_len;
        if final_block {
            break;
        }
    }
    let adler = adler32(&raw);
    zlib.extend_from_slice(&adler.to_be_bytes());

    let mut png = Vec::new();
    png.extend_from_slice(PNG_SIGNATURE);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    write_chunk(&mut png, b"IHDR", &ihdr);
    write_chunk(&mut png, b"IDAT", &zlib);
    write_chunk(&mut png, b"IEND", &[]);
    Ok(png)
}

fn write_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let mut crc_input = Vec::with_capacity(4 + data.len());
    crc_input.extend_from_slice(kind);
    crc_input.extend_from_slice(data);
    out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
}

fn adler32(data: &[u8]) -> u32 {
    let mut a = 1u32;
    let mut b = 0u32;
    for &byte in data {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

struct BitReader<'a> {
    data: &'a [u8],
    byte: usize,
    bit: u8,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            byte: 0,
            bit: 0,
        }
    }

    fn read_bit(&mut self) -> Result<u32, String> {
        if self.byte >= self.data.len() {
            return Err("deflate stream ended early".into());
        }
        let value = ((self.data[self.byte] >> self.bit) & 1) as u32;
        self.bit += 1;
        if self.bit == 8 {
            self.bit = 0;
            self.byte += 1;
        }
        Ok(value)
    }

    fn read_bits(&mut self, count: u8) -> Result<u32, String> {
        let mut value = 0u32;
        for shift in 0..count {
            value |= self.read_bit()? << shift;
        }
        Ok(value)
    }

    fn align_byte(&mut self) {
        if self.bit != 0 {
            self.bit = 0;
            self.byte += 1;
        }
    }

    fn read_u16_le(&mut self) -> Result<u16, String> {
        self.align_byte();
        if self.byte + 2 > self.data.len() {
            return Err("deflate stored block header is truncated".into());
        }
        let value = u16::from_le_bytes([self.data[self.byte], self.data[self.byte + 1]]);
        self.byte += 2;
        Ok(value)
    }

    fn read_bytes(&mut self, count: usize, out: &mut Vec<u8>) -> Result<(), String> {
        self.align_byte();
        if self.byte + count > self.data.len() {
            return Err("deflate stored block is truncated".into());
        }
        out.extend_from_slice(&self.data[self.byte..self.byte + count]);
        self.byte += count;
        Ok(())
    }
}

struct Huffman {
    counts: [u16; 16],
    symbols: Vec<u16>,
}

impl Huffman {
    fn new(lengths: &[u8]) -> Result<Self, String> {
        let mut counts = [0u16; 16];
        for &length in lengths {
            if length as usize > 15 {
                return Err("deflate Huffman code is too long".into());
            }
            if length > 0 {
                counts[length as usize] += 1;
            }
        }
        let mut offsets = [0usize; 16];
        for len in 1..15 {
            offsets[len + 1] = offsets[len] + counts[len] as usize;
        }
        let mut symbols = vec![0u16; lengths.len()];
        for (symbol, &length) in lengths.iter().enumerate() {
            if length > 0 {
                let index = offsets[length as usize];
                if index >= symbols.len() {
                    return Err("deflate Huffman table is malformed".into());
                }
                symbols[index] = symbol as u16;
                offsets[length as usize] += 1;
            }
        }
        Ok(Self { counts, symbols })
    }

    fn decode(&self, reader: &mut BitReader<'_>) -> Result<u16, String> {
        let mut code = 0u32;
        let mut first = 0u32;
        let mut index = 0usize;
        for len in 1..=15 {
            code |= reader.read_bit()?;
            let count = self.counts[len] as u32;
            if code < first + count {
                let symbol_index = index + (code - first) as usize;
                return self
                    .symbols
                    .get(symbol_index)
                    .copied()
                    .ok_or_else(|| "deflate Huffman symbol is out of range".into());
            }
            index += count as usize;
            first = (first + count) << 1;
            code <<= 1;
        }
        Err("invalid deflate Huffman code".into())
    }
}

fn fixed_tables() -> Result<(Huffman, Huffman), String> {
    let mut lit_lengths = vec![0u8; 288];
    for (symbol, length) in lit_lengths.iter_mut().enumerate() {
        *length = if symbol <= 143 {
            8
        } else if symbol <= 255 {
            9
        } else if symbol <= 279 {
            7
        } else {
            8
        };
    }
    let dist_lengths = vec![5u8; 32];
    Ok((Huffman::new(&lit_lengths)?, Huffman::new(&dist_lengths)?))
}

fn dynamic_tables(reader: &mut BitReader<'_>) -> Result<(Huffman, Huffman), String> {
    let literal_count = reader.read_bits(5)? as usize + 257;
    let distance_count = reader.read_bits(5)? as usize + 1;
    let code_length_count = reader.read_bits(4)? as usize + 4;
    if literal_count > 286 || distance_count > 32 {
        return Err("deflate dynamic table counts are invalid".into());
    }
    const ORDER: [usize; 19] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ];
    let mut code_lengths = [0u8; 19];
    for &index in ORDER.iter().take(code_length_count) {
        code_lengths[index] = reader.read_bits(3)? as u8;
    }
    let code_length_table = Huffman::new(&code_lengths)?;
    let total = literal_count + distance_count;
    let mut lengths = Vec::with_capacity(total);
    while lengths.len() < total {
        let symbol = code_length_table.decode(reader)?;
        match symbol {
            0..=15 => lengths.push(symbol as u8),
            16 => {
                let previous = *lengths
                    .last()
                    .ok_or_else(|| "deflate repeat has no previous length".to_string())?;
                let repeat = reader.read_bits(2)? as usize + 3;
                for _ in 0..repeat {
                    lengths.push(previous);
                }
            }
            17 => {
                let repeat = reader.read_bits(3)? as usize + 3;
                lengths.extend(std::iter::repeat_n(0u8, repeat));
            }
            18 => {
                let repeat = reader.read_bits(7)? as usize + 11;
                lengths.extend(std::iter::repeat_n(0u8, repeat));
            }
            _ => return Err("invalid deflate code-length symbol".into()),
        }
        if lengths.len() > total {
            return Err("deflate code lengths exceed the table size".into());
        }
    }
    Ok((
        Huffman::new(&lengths[..literal_count])?,
        Huffman::new(&lengths[literal_count..])?,
    ))
}

fn inflate_zlib(zlib: &[u8]) -> Result<Vec<u8>, String> {
    if zlib.len() < 6 {
        return Err("zlib stream is too short".into());
    }
    let cmf = zlib[0];
    let flg = zlib[1];
    if cmf & 0x0f != 8 || ((cmf as u16) * 256 + flg as u16) % 31 != 0 {
        return Err("invalid zlib header".into());
    }
    let mut reader = BitReader::new(&zlib[2..]);
    let mut out = Vec::new();
    let mut final_block = false;
    while !final_block {
        final_block = reader.read_bit()? == 1;
        let block_type = reader.read_bits(2)?;
        match block_type {
            0 => {
                let len = reader.read_u16_le()?;
                let nlen = reader.read_u16_le()?;
                if len != !nlen {
                    return Err("deflate stored block length check failed".into());
                }
                reader.read_bytes(len as usize, &mut out)?;
            }
            1 | 2 => {
                let (literal_table, distance_table) = if block_type == 1 {
                    fixed_tables()?
                } else {
                    dynamic_tables(&mut reader)?
                };
                loop {
                    let symbol = literal_table.decode(&mut reader)? as usize;
                    if symbol < 256 {
                        out.push(symbol as u8);
                    } else if symbol == 256 {
                        break;
                    } else if symbol <= 285 {
                        const LEN_BASE: [usize; 29] = [
                            3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51,
                            59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
                        ];
                        const LEN_EXTRA: [u8; 29] = [
                            0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4,
                            5, 5, 5, 5, 0,
                        ];
                        const DIST_BASE: [usize; 30] = [
                            1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385,
                            513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385,
                            24577,
                        ];
                        const DIST_EXTRA: [u8; 30] = [
                            0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10,
                            10, 11, 11, 12, 12, 13, 13,
                        ];
                        let index = symbol - 257;
                        let length = LEN_BASE[index] + reader.read_bits(LEN_EXTRA[index])? as usize;
                        let dist_symbol = distance_table.decode(&mut reader)? as usize;
                        if dist_symbol >= DIST_BASE.len() {
                            return Err("invalid deflate distance code".into());
                        }
                        let distance = DIST_BASE[dist_symbol]
                            + reader.read_bits(DIST_EXTRA[dist_symbol])? as usize;
                        if distance == 0 || distance > out.len() {
                            return Err("deflate distance reaches before the output".into());
                        }
                        if out.len() + length > 256 * 1024 * 1024 {
                            return Err("deflate output exceeds the image bound".into());
                        }
                        for _ in 0..length {
                            let byte = out[out.len() - distance];
                            out.push(byte);
                        }
                    } else {
                        return Err("invalid deflate literal/length symbol".into());
                    }
                }
            }
            _ => return Err("reserved deflate block type".into()),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noise(width: u32, height: u32) -> Vec<u8> {
        let mut state = 0x1234_5678u32;
        let mut bytes = Vec::with_capacity(width as usize * height as usize * 3);
        for _ in 0..width as usize * height as usize {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            bytes.push((state >> 24) as u8);
            bytes.push((state >> 16) as u8);
            bytes.push((state >> 8) as u8);
        }
        bytes
    }

    #[test]
    fn decodes_encoded_rgb_png() {
        let rgb = vec![255u8, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0];
        let png = encode_rgb_png(2, 2, &rgb).unwrap();
        assert_eq!(read_png_dimensions(&png).unwrap(), (2, 2));
        let decoded = decode_png(&png).unwrap();
        assert_eq!(decoded.width, 2);
        assert_eq!(decoded.height, 2);
        assert_eq!(&decoded.rgba[..4], &[255, 0, 0, 255]);
        assert_eq!(&decoded.rgba[4..8], &[0, 255, 0, 255]);
    }

    #[test]
    fn fits_oversize_png_by_scaling_to_width_limit() {
        let width = 320u32;
        let height = 180u32;
        let rgb = noise(width, height);
        let png = encode_rgb_png(width, height, &rgb).unwrap();
        let fitted = fit_png_to_limits(&png, 50_000, 160).unwrap();
        assert!(fitted.scaled);
        assert!(fitted.width <= 160);
        assert!(fitted.height <= 90);
        assert!(fitted.bytes.len() <= 50_000);
        let (fitted_width, fitted_height) = read_png_dimensions(&fitted.bytes).unwrap();
        assert_eq!((fitted_width, fitted_height), (fitted.width, fitted.height));
        let decoded = decode_png(&fitted.bytes).unwrap();
        assert_eq!(decoded.width, fitted.width);
    }

    #[test]
    fn keeps_small_png_unchanged() {
        let rgb = vec![1u8, 2, 3, 4, 5, 6];
        let png = encode_rgb_png(2, 1, &rgb).unwrap();
        let fitted = fit_png_to_limits(&png, 10_000, 1280).unwrap();
        assert!(!fitted.scaled);
        assert_eq!(fitted.bytes, png);
    }

    #[test]
    fn rejects_non_png_bytes() {
        assert!(read_png_dimensions(b"not an image").is_err());
        assert!(fit_png_to_limits(b"not an image", 100, 1280).is_err());
    }
}
