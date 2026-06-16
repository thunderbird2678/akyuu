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
