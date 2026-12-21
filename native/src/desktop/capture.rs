#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedImage {
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub pixels: Vec<u8>,
}

impl CapturedImage {
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn new(width: u32, height: u32, pixels: Vec<u8>) -> Result<Self, String> {
        let stride = width
            .checked_mul(4)
            .ok_or_else(|| "image width overflows".to_string())?;
        let expected = stride as usize * height as usize;
        if pixels.len() != expected {
            return Err(format!(
                "image buffer length {} does not match {}x{} BGRA",
                pixels.len(),
                width,
                height
            ));
        }
        Ok(Self {
            width,
            height,
            stride,
            pixels,
        })
    }

    pub fn bmp_bytes(&self) -> Vec<u8> {
        let pixel_bytes = self.pixels.len() as u32;
        let file_size = 14 + 40 + pixel_bytes;
        let mut output = Vec::with_capacity(file_size as usize);
        output.extend_from_slice(b"BM");
        output.extend_from_slice(&file_size.to_le_bytes());
        output.extend_from_slice(&0u32.to_le_bytes());
        output.extend_from_slice(&54u32.to_le_bytes());
        output.extend_from_slice(&40u32.to_le_bytes());
        output.extend_from_slice(&(self.width as i32).to_le_bytes());
        output.extend_from_slice(&(-(self.height as i32)).to_le_bytes());
        output.extend_from_slice(&1u16.to_le_bytes());
        output.extend_from_slice(&32u16.to_le_bytes());
        output.extend_from_slice(&0u32.to_le_bytes());
        output.extend_from_slice(&pixel_bytes.to_le_bytes());
        output.extend_from_slice(&2835i32.to_le_bytes());
        output.extend_from_slice(&2835i32.to_le_bytes());
        output.extend_from_slice(&0u32.to_le_bytes());
        output.extend_from_slice(&0u32.to_le_bytes());
        output.extend_from_slice(&self.pixels);
        output
    }

    pub fn base64_bmp(&self) -> String {
        base64_encode(&self.bmp_bytes())
    }
}

pub fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let (chunks, remainder) = bytes.as_chunks::<3>();
    for chunk in chunks {
        let value = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | chunk[2] as u32;
        output.push(TABLE[((value >> 18) & 0x3f) as usize] as char);
        output.push(TABLE[((value >> 12) & 0x3f) as usize] as char);
        output.push(TABLE[((value >> 6) & 0x3f) as usize] as char);
        output.push(TABLE[(value & 0x3f) as usize] as char);
    }
    match remainder.len() {
        1 => {
            let value = (remainder[0] as u32) << 16;
            output.push(TABLE[((value >> 18) & 0x3f) as usize] as char);
            output.push(TABLE[((value >> 12) & 0x3f) as usize] as char);
            output.push('=');
            output.push('=');
        }
        2 => {
            let value = ((remainder[0] as u32) << 16) | ((remainder[1] as u32) << 8);
            output.push(TABLE[((value >> 18) & 0x3f) as usize] as char);
            output.push(TABLE[((value >> 12) & 0x3f) as usize] as char);
            output.push(TABLE[((value >> 6) & 0x3f) as usize] as char);
            output.push('=');
        }
        _ => {}
    }
    output
}

#[cfg(test)]
mod tests {
    use super::{CapturedImage, base64_encode};

    #[test]
    fn encodes_base64_with_padding() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn writes_a_top_down_bmp_header() {
        let image = CapturedImage::new(2, 1, vec![1, 2, 3, 4, 5, 6, 7, 8]).expect("image");
        let bmp = image.bmp_bytes();
        assert_eq!(&bmp[0..2], b"BM");
        assert_eq!(bmp.len(), 54 + 8);
        assert_eq!(i32::from_le_bytes(bmp[18..22].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(bmp[22..26].try_into().unwrap()), -1);
        assert_eq!(u16::from_le_bytes(bmp[28..30].try_into().unwrap()), 32);
        assert_eq!(&bmp[54..], &[1, 2, 3, 4, 5, 6, 7, 8]);
    }

    #[test]
    fn rejects_a_buffer_that_does_not_match_the_dimensions() {
        assert!(CapturedImage::new(2, 2, vec![0; 4]).is_err());
    }
}
