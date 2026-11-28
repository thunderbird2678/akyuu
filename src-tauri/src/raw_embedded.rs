const IFD_ENTRY_SIZE: usize = 12;
const JPEG_OFFSET_TAG: u16 = 0x0201;
const JPEG_LENGTH_TAG: u16 = 0x0202;

#[derive(Default, Eq, PartialEq)]
struct EmbeddedJpeg {
    offset: usize,
    length: usize,
}

trait TiffByteOrder {
    fn read_u16(data: &[u8]) -> u16;
    fn read_u32(data: &[u8]) -> u32;
}

struct LittleEndian;
struct BigEndian;

impl TiffByteOrder for LittleEndian {
    fn read_u16(data: &[u8]) -> u16 {
        u16::from_le_bytes([data[0], data[1]])
    }

    fn read_u32(data: &[u8]) -> u32 {
        u32::from_le_bytes([data[0], data[1], data[2], data[3]])
    }
}

impl TiffByteOrder for BigEndian {
    fn read_u16(data: &[u8]) -> u16 {
        u16::from_be_bytes([data[0], data[1]])
    }

    fn read_u32(data: &[u8]) -> u32 {
        u32::from_be_bytes([data[0], data[1], data[2], data[3]])
    }
}

fn find_largest_embedded_jpeg_impl<B: TiffByteOrder>(raw: &[u8]) -> Result<EmbeddedJpeg, String> {
    if raw.len() < 8 {
        return Err("file too small for TIFF header".to_string());
    }

    let mut next_ifd_offset = B::read_u32(&raw[4..8]) as usize;
    let mut largest = EmbeddedJpeg::default();

    while next_ifd_offset != 0 {
        if next_ifd_offset + 2 > raw.len() {
            return Err("invalid IFD offset".to_string());
        }

        let cursor = &raw[next_ifd_offset..];
        let num_entries = B::read_u16(&cursor[..2]) as usize;
        let entries_start = 2;
        let entries_len = num_entries * IFD_ENTRY_SIZE;

        if entries_start + entries_len > cursor.len() {
            return Err("invalid IFD entry count".to_string());
        }

        let entries = &cursor[entries_start..entries_start + entries_len];
        let mut jpeg_offset = None;
        let mut jpeg_length = None;

        for entry in entries.chunks_exact(IFD_ENTRY_SIZE).take(num_entries) {
            let tag = B::read_u16(&entry[..2]);
            match tag {
                JPEG_OFFSET_TAG => {
                    jpeg_offset = Some(B::read_u32(&entry[8..12]) as usize);
                }
                JPEG_LENGTH_TAG => {
                    jpeg_length = Some(B::read_u32(&entry[8..12]) as usize);
                }
                _ => {}
            }
        }

        if let (Some(offset), Some(length)) = (jpeg_offset, jpeg_length) {
            if length > largest.length {
                largest = EmbeddedJpeg { offset, length };
            }
        }

        let next_ifd_pos = entries_start + entries_len;
        if next_ifd_pos + 4 > cursor.len() {
            return Err("invalid next IFD pointer".to_string());
        }

        next_ifd_offset = B::read_u32(&cursor[next_ifd_pos..next_ifd_pos + 4]) as usize;
    }

    if largest == EmbeddedJpeg::default() {
        return Err("no embedded JPEG thumbnail found".to_string());
    }

    if largest.offset + largest.length > raw.len() {
        return Err("embedded JPEG exceeds file bounds".to_string());
    }

    Ok(largest)
}

fn locate_embedded_jpeg(raw: &[u8]) -> Result<EmbeddedJpeg, String> {
    if raw.len() < 4 {
        return Err("file too small for TIFF header".to_string());
    }

    match &raw[0..4] {
        b"II*\0" => find_largest_embedded_jpeg_impl::<LittleEndian>(raw),
        b"MM\0*" => find_largest_embedded_jpeg_impl::<BigEndian>(raw),
        _ => Err("not a TIFF-based RAW file".to_string()),
    }
}

pub fn extract_embedded_jpeg_bytes(raw: &[u8]) -> Result<Vec<u8>, String> {
    let jpeg = locate_embedded_jpeg(raw)?;
    Ok(raw[jpeg.offset..jpeg.offset + jpeg.length].to_vec())
}

/*
 * Fuji RAF is not TIFF-based, so the IFD walk above can't read it. Its
 * fixed header says directly where the embedded full-size JPEG preview is:
 *
 *   0..16   "FUJIFILMCCD-RAW " magic
 *   84..88  JPEG offset (u32, big-endian)
 *   88..92  JPEG length (u32, big-endian)
 *
 * Returns the (offset, length) only if they make sense for a file of
 * `file_len` bytes.
 */
const RAF_MAGIC: &[u8] = b"FUJIFILMCCD-RAW";
const RAF_HEADER_LEN: usize = 92;

fn raf_jpeg_range(header: &[u8], file_len: u64) -> Option<(u64, u64)> {
    if header.len() < RAF_HEADER_LEN || !header.starts_with(RAF_MAGIC) {
        return None;
    }
    let offset = u32::from_be_bytes(header[84..88].try_into().ok()?) as u64;
    let length = u32::from_be_bytes(header[88..92].try_into().ok()?) as u64;
    (length > 0 && offset.checked_add(length)? <= file_len).then_some((offset, length))
}

/*
 * Read at most `limit` bytes of the embedded JPEG (None = all of it). RAF
 * reads just the preview's byte range instead of the whole 30-50MB file;
 * TIFF-based RAWs still need the whole file for the IFD walk.
 */
fn read_embedded_jpeg_limited(path: &std::path::Path, limit: Option<u64>) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let file_len = file.metadata().map_err(|e| e.to_string())?.len();
    let mut header = [0u8; RAF_HEADER_LEN];
    let got = file.read(&mut header).map_err(|e| e.to_string())?;

    if let Some((offset, length)) = raf_jpeg_range(&header[..got], file_len) {
        let take = limit.map_or(length, |l| l.min(length));
        let mut jpeg = vec![0u8; take as usize];
        file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        file.read_exact(&mut jpeg).map_err(|e| e.to_string())?;
        if !jpeg.starts_with(&[0xFF, 0xD8]) {
            return Err("RAF preview offset doesn't point at a JPEG".to_string());
        }
        return Ok(jpeg);
    }

    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    let mut jpeg = extract_embedded_jpeg_bytes(&data)?;
    if let Some(l) = limit {
        jpeg.truncate(l as usize);
    }
    Ok(jpeg)
}

/// The embedded JPEG preview of a RAW file (RAF or TIFF-based).
pub fn read_embedded_jpeg(path: &std::path::Path) -> Result<Vec<u8>, String> {
    read_embedded_jpeg_limited(path, None)
}

/// Just the start of the embedded JPEG - enough for its EXIF block.
pub fn read_embedded_jpeg_head(path: &std::path::Path, bytes: u64) -> Result<Vec<u8>, String> {
    read_embedded_jpeg_limited(path, Some(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raf_header(offset: u32, length: u32) -> Vec<u8> {
        let mut h = vec![0u8; RAF_HEADER_LEN];
        h[..16].copy_from_slice(b"FUJIFILMCCD-RAW ");
        h[84..88].copy_from_slice(&offset.to_be_bytes());
        h[88..92].copy_from_slice(&length.to_be_bytes());
        h
    }

    #[test]
    fn reads_raf_preview_range_from_header() {
        // Values from a real X-E5 file: offset 0x94, length 0x46380d.
        let h = raf_header(0x94, 0x0046_380d);
        assert_eq!(raf_jpeg_range(&h, 38_974_192), Some((0x94, 0x0046_380d)));
        // Out of bounds, zero length, or not a RAF: rejected.
        assert_eq!(raf_jpeg_range(&h, 1000), None);
        assert_eq!(raf_jpeg_range(&raf_header(0x94, 0), 38_974_192), None);
        assert_eq!(raf_jpeg_range(b"II*\0", 38_974_192), None);
    }

    #[test]
    fn extracts_jpeg_from_a_synthetic_raf() {
        let jpeg = [0xFF, 0xD8, 0xFF, 0xE1, 1, 2, 3, 0xFF, 0xD9];
        let mut file = raf_header(RAF_HEADER_LEN as u32 + 8, jpeg.len() as u32);
        file.extend_from_slice(&[0u8; 8]);
        file.extend_from_slice(&jpeg);
        let path = std::env::temp_dir().join(format!("akyuu-raf-{}.raf", std::process::id()));
        std::fs::write(&path, &file).unwrap();
        assert_eq!(read_embedded_jpeg(&path).unwrap(), jpeg);
        assert_eq!(read_embedded_jpeg_head(&path, 4).unwrap(), &jpeg[..4]);
        let _ = std::fs::remove_file(&path);
    }
}
