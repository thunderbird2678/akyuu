use exif::{In, Reader as ExifReader, Tag};
use image::GenericImage;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ColorType, DynamicImage, GrayImage, ImageReader, Rgb, RgbImage};
use jpeg_decoder::{Decoder as JpegDecoder, PixelFormat};
use rsraw::{RawImage, ThumbFormat};
use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime};
use tokio::sync::Semaphore;

use crate::stats;

/*
 * Single-bucket thumbnails. Grid + filmstrip both render at the same size,
 * detail view streams the original via the protocol's no-query path.
 */
pub const THUMB_SIZE: u32 = 512;

const JPEG_QUALITY: u8 = 82;

/*
 * Previews up to this longest-edge land in the byte-copy fast path (Fuji
 * FPXR at 640x480 qualifies comfortably). Larger previews - Canon/Sony
 * MPF can be 1920x1280 - get decoded and resized to keep the cache from
 * ballooning; 50k files * 500KB each would be 25GB of disk otherwise.
 * Tune up if/when we have telemetry suggesting users want verbatim copies
 * for bigger embedded previews.
 */
const MAX_COPY_DIM: u32 = 1024;

/*
 * Foreground (user-visible scroll requests) and prewarm (background cache
 * fill) each get their own permit pool. A single shared pool is a trap:
 * the ~50k-request prewarm queue out-competes foreground under any tokio-
 * fair scheduling, so scroll thumbs end up waiting behind an ocean of
 * background work. Splitting the pools guarantees foreground always has
 * its full concurrency budget, and prewarm gets whatever's left on the
 * underlying disk without ever starving it completely.
 *
 * These numbers assume the preview-extraction fast path: each cold
 * request reads ~256KB of header (vs the old ~17MB full-file read), so
 * USB-attached SSDs tolerate a lot more concurrent work than they used
 * to. 8 + 3 = 11 total in-flight reads at ~256KB = ~2.8MB of disk
 * pressure, well under any real drive's queue saturation point. Internal
 * NVMe would happily eat more; this is the conservative floor that works
 * everywhere without per-volume detection.
 */
const FOREGROUND_PERMITS: usize = 8;
const PREWARM_PERMITS: usize = 3;

/*
 * Bumped whenever the on-disk thumbnail format or extractor changes in a
 * way that makes old cache entries incorrect. v4 switches the preview-hit
 * path to a byte-copy that skips decode/resize/encode, so cached entries
 * now match the source camera's preview bytes (not our re-encoded version).
 */
const CACHE_VERSION: u32 = 4;

/*
 * Initial header read for embedded-preview scanning. 256KB captures:
 *   - full APP1 EXIF (typically <= 64KB, hard-capped at 64KB by the JPEG
 *     spec),
 *   - APP1 XMP sidecar (usually <= 16KB),
 *   - APP2 MPF / FPXR / ICC_PROFILE segments,
 * plus any preview up to about 128KB. Fuji's 640x480 FPXR preview
 * (~40KB) fits comfortably. Canon/Sony MPF previews at 1920x1280 are
 * 200-500KB and extend past this window - for those we do a targeted
 * seek+read for the preview body (see read_preview_body).
 */
const HEADER_READ_BYTES: usize = 256 * 1024;

/*
 * Max bytes we're willing to pull for a single preview body. Caps the
 * worst-case "pathological 2MB preview embedded in a 50MB RAW" from
 * defeating the whole purpose of this optimization.
 */
const MAX_PREVIEW_BYTES: usize = 2 * 1024 * 1024;

/*
 * A preview is "good enough" for our bucket if its short edge is at least
 * this fraction of the target. 480 / 512 = 0.9375, so Fuji's 640x480
 * preview clears the 0.75 floor at 512 and lets the resize step cap at
 * source size rather than upscaling (which would blur).
 */
const PREVIEW_MIN_RATIO: f32 = 0.75;

pub struct ThumbCacheDir(pub PathBuf);

static FOREGROUND_SEMAPHORE: OnceLock<Semaphore> = OnceLock::new();
static PREWARM_SEMAPHORE: OnceLock<Semaphore> = OnceLock::new();

pub fn foreground_semaphore() -> &'static Semaphore {
    FOREGROUND_SEMAPHORE.get_or_init(|| Semaphore::new(FOREGROUND_PERMITS))
}

fn prewarm_semaphore() -> &'static Semaphore {
    PREWARM_SEMAPHORE.get_or_init(|| Semaphore::new(PREWARM_PERMITS))
}

/// Monotonic generation counter used to cancel in-flight thumbnail decode work
/// when the user switches folders. Each incoming request captures the current
/// generation; tasks recheck after acquiring a semaphore permit and bail out if
/// the generation has moved on.
static REQUEST_GEN: AtomicU64 = AtomicU64::new(0);

pub fn current_gen() -> u64 {
    REQUEST_GEN.load(Ordering::Relaxed)
}

pub fn bump_gen() {
    REQUEST_GEN.fetch_add(1, Ordering::Relaxed);
}

/// Fast-path read. Returns `Some(bytes)` if a cached thumbnail exists, `None` otherwise.
pub fn try_read_cached(original_path: &Path, cache_dir: &Path) -> Option<Vec<u8>> {
    let cache_path = cache_path_for(original_path, cache_dir).ok()?;
    std::fs::read(&cache_path).ok()
}

pub fn get_or_build_thumbnail(original_path: &Path, cache_dir: &Path) -> Result<Vec<u8>, String> {
    let cache_path = cache_path_for(original_path, cache_dir)?;

    if let Ok(bytes) = std::fs::read(&cache_path) {
        return Ok(bytes);
    }

    let mut trace = stats::PhaseTrace::default();
    if stats::trace_enabled() {
        trace.path_display = original_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("?")
            .to_string();
    }
    let total_start = Instant::now();

    let bytes = build_thumbnail_bytes(original_path, &mut trace)?;

    let write_start = Instant::now();
    std::fs::create_dir_all(cache_dir).map_err(|e| e.to_string())?;
    let tmp = cache_path.with_extension("jpg.tmp");
    std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &cache_path).map_err(|e| e.to_string())?;
    trace.write_us = write_start.elapsed().as_micros() as u64;

    let total = total_start.elapsed();
    trace.total_us = total.as_micros() as u64;
    stats::record_decode_timing(total);
    trace.emit();

    Ok(bytes)
}

/*
 * Exposed wrapper so callers outside this module (drag-start in particular,
 * which needs a real filesystem path to hand to tauri-plugin-drag as the
 * drag-preview icon) can resolve the deterministic cache location without
 * re-hashing the key themselves.
 */
pub fn cache_path_of(original_path: &Path, cache_dir: &Path) -> Result<PathBuf, String> {
    cache_path_for(original_path, cache_dir)
}

fn cache_path_for(original_path: &Path, cache_dir: &Path) -> Result<PathBuf, String> {
    let mtime_nanos = std::fs::metadata(original_path)
        .and_then(|m| m.modified())
        .map_err(|e| e.to_string())?
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();

    let mut hasher = DefaultHasher::new();
    CACHE_VERSION.hash(&mut hasher);
    original_path.hash(&mut hasher);
    mtime_nanos.hash(&mut hasher);
    let key = hasher.finish();

    Ok(cache_dir.join(format!("{key:016x}.jpg")))
}

fn build_thumbnail_bytes(path: &Path, trace: &mut stats::PhaseTrace) -> Result<Vec<u8>, String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase());

    match ext.as_deref() {
        Some("jpg" | "jpeg") => build_jpeg_thumb(path, trace),
        Some("png") => build_png_thumb(path, trace),
        _ => build_raw_thumb(path, trace),
    }
}

/*
 * JPEG path: try the embedded-preview fast path first. On hit, either
 * write bytes verbatim (orientation 1, within size cap) or decode the
 * preview just long enough to apply the rotation and re-encode. On miss,
 * scale-decode the full file - this is the slow path and only triggers
 * for files without a usable embedded preview.
 */
fn build_jpeg_thumb(path: &Path, trace: &mut stats::PhaseTrace) -> Result<Vec<u8>, String> {
    trace.preview_attempted = true;

    let extract_start = Instant::now();
    let extracted = extract_embedded_preview(path);
    trace.decode_us = extract_start.elapsed().as_micros() as u64;

    if let Some(preview) = extracted {
        trace.preview_hit = true;
        trace.preview_dims = Some(preview.dims);
        stats::record_preview_hit();

        let needs_resize = preview.dims.0.max(preview.dims.1) > MAX_COPY_DIM;

        if preview.orientation == 1 && !needs_resize {
            /*
             * Pure byte-copy. Preview is a valid JPEG from the camera in
             * the right orientation and a sane size - there is literally
             * nothing we need to do to it. This is the 60-70% case for
             * landscape shooters and drops the pipeline cost to just the
             * disk write.
             */
            trace.source_kind = "jpeg-copy";
            return Ok(preview.bytes);
        }

        trace.source_kind = if needs_resize {
            "jpeg-resize"
        } else {
            "jpeg-rotate"
        };

        let img = ImageReader::with_format(Cursor::new(&preview.bytes), image::ImageFormat::Jpeg)
            .decode()
            .map_err(|e| e.to_string())?;

        return build_from_dynimg(img, preview.orientation, trace, needs_resize);
    }

    trace.source_kind = "jpeg-fallback";
    stats::record_fallback_decode();

    let decode_start = Instant::now();
    let img = decode_jpeg_scaled(path, THUMB_SIZE)?;
    trace.decode_us = decode_start.elapsed().as_micros() as u64;

    let orientation = read_exif_orientation(path);
    build_from_dynimg(img, orientation, trace, true)
}

fn build_png_thumb(path: &Path, trace: &mut stats::PhaseTrace) -> Result<Vec<u8>, String> {
    trace.source_kind = "png";
    stats::record_png_decode();

    let decode_start = Instant::now();
    let img = ImageReader::open(path)
        .map_err(|e| e.to_string())?
        .decode()
        .map_err(|e| e.to_string())?;
    trace.decode_us = decode_start.elapsed().as_micros() as u64;

    let orientation = read_exif_orientation(path);
    build_from_dynimg(img, orientation, trace, true)
}

fn build_raw_thumb(path: &Path, trace: &mut stats::PhaseTrace) -> Result<Vec<u8>, String> {
    trace.source_kind = "raw";
    stats::record_raw_decode();

    let decode_start = Instant::now();
    let img = decode_raw_embedded(path)?;
    trace.decode_us = decode_start.elapsed().as_micros() as u64;

    let orientation = read_exif_orientation(path);
    build_from_dynimg(img, orientation, trace, true)
}

fn build_from_dynimg(
    img: DynamicImage,
    orientation: u32,
    trace: &mut stats::PhaseTrace,
    resize: bool,
) -> Result<Vec<u8>, String> {
    let orient_start = Instant::now();
    let oriented = apply_orientation_transform(img, orientation);
    trace.orient_us = orient_start.elapsed().as_micros() as u64;

    let processed = if resize {
        let resize_start = Instant::now();
        let resized = resize_to_fit(&oriented, THUMB_SIZE);
        trace.resize_us = resize_start.elapsed().as_micros() as u64;
        resized
    } else {
        oriented
    };

    let encode_start = Instant::now();
    let bytes = encode_jpeg(&processed)?;
    trace.encode_us = encode_start.elapsed().as_micros() as u64;

    Ok(bytes)
}

fn decode_jpeg_scaled(path: &Path, bucket: u32) -> Result<DynamicImage, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut decoder = JpegDecoder::new(BufReader::new(file));

    let target = bucket.min(u16::MAX as u32) as u16;
    decoder.scale(target, target).map_err(|e| e.to_string())?;

    let pixels = decoder.decode().map_err(|e| e.to_string())?;
    let info = decoder
        .info()
        .ok_or_else(|| "jpeg-decoder returned no info".to_string())?;
    let (w, h) = (info.width as u32, info.height as u32);

    match info.pixel_format {
        PixelFormat::RGB24 => RgbImage::from_raw(w, h, pixels)
            .map(DynamicImage::ImageRgb8)
            .ok_or_else(|| "invalid RGB buffer size".to_string()),
        PixelFormat::L8 => GrayImage::from_raw(w, h, pixels)
            .map(DynamicImage::ImageLuma8)
            .ok_or_else(|| "invalid L8 buffer size".to_string()),
        other => Err(format!("unsupported jpeg pixel format: {other:?}")),
    }
}

struct ExtractedPreview {
    bytes: Vec<u8>,
    dims: (u32, u32),
    orientation: u32,
}

/*
 * Single-pass header walk: find the largest embedded JPEG in any APP
 * segment AND pull the EXIF orientation from APP1, both from one 256KB
 * read. Previously the orientation read required a second `File::open`
 * + BufReader + exif-crate container parse per thumbnail. Doing it
 * inline here saves ~1-3ms and a syscall on every cold request.
 *
 * JPEG byte stuffing guarantees the embedded-JPEG scan is safe:
 * entropy-coded 0xFF bytes are always followed by 0x00, so FFD9 can only
 * appear at real marker boundaries inside the embedded image's scan data.
 */
fn extract_embedded_preview(path: &Path) -> Option<ExtractedPreview> {
    let mut file = File::open(path).ok()?;

    let mut header = vec![0u8; HEADER_READ_BYTES];
    let n = file.read(&mut header).ok()?;
    header.truncate(n);

    if header.len() < 4 || header[0] != 0xFF || header[1] != 0xD8 {
        return None;
    }

    let mut orientation: u32 = 1;
    let mut best: Option<(Vec<u8>, (u32, u32))> = None;

    let mut i = 2;
    while i + 4 <= header.len() {
        if header[i] != 0xFF {
            break;
        }
        let marker = header[i + 1];
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        let seg_len = u16::from_be_bytes([header[i + 2], header[i + 3]]) as usize;
        if seg_len < 2 {
            break;
        }
        let payload_start = i + 4;
        let payload_end = i + 2 + seg_len;
        if payload_end > header.len() {
            break;
        }

        if marker == 0xE1
            && payload_end - payload_start >= 6
            && &header[payload_start..payload_start + 6] == b"Exif\0\0"
        {
            if let Some(o) = parse_tiff_orientation(&header[payload_start + 6..payload_end]) {
                orientation = o;
            }
        }

        if (0xE0..=0xEF).contains(&marker) {
            scan_segment_for_preview(&mut file, &header, payload_start, payload_end, &mut best);
        }

        i = payload_end;
    }

    let (bytes, dims) = best?;
    let min_dim = dims.0.min(dims.1) as f32;
    if min_dim < (THUMB_SIZE as f32) * PREVIEW_MIN_RATIO {
        return None;
    }

    Some(ExtractedPreview {
        bytes,
        dims,
        orientation,
    })
}

fn scan_segment_for_preview(
    file: &mut File,
    header: &[u8],
    payload_start: usize,
    payload_end: usize,
    best: &mut Option<(Vec<u8>, (u32, u32))>,
) {
    let slice = &header[payload_start..payload_end];
    let mut i = 0;
    while i + 1 < slice.len() {
        if slice[i] != 0xFF || slice[i + 1] != 0xD8 {
            i += 1;
            continue;
        }
        let soi_abs = payload_start + i;

        let mut j = i + 2;
        let mut eoi_rel: Option<usize> = None;
        while j + 1 < slice.len() {
            if slice[j] == 0xFF && slice[j + 1] == 0xD9 {
                eoi_rel = Some(j + 2);
                break;
            }
            j += 1;
        }

        let bytes: Option<Vec<u8>> = match eoi_rel {
            Some(end) => Some(slice[i..end].to_vec()),
            None => read_preview_body(file, soi_abs),
        };

        if let Some(bytes) = bytes {
            if bytes.len() >= 20_000 {
                if let Some(dims) = parse_jpeg_dims(&bytes) {
                    let pixels = (dims.0 as u64) * (dims.1 as u64);
                    let keep = best
                        .as_ref()
                        .is_none_or(|(_, d)| (d.0 as u64) * (d.1 as u64) < pixels);
                    if keep {
                        *best = Some((bytes, dims));
                    }
                }
            }
        }

        i = eoi_rel.unwrap_or(slice.len());
    }
}

fn read_preview_body(file: &mut File, soi_abs: usize) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(soi_abs as u64)).ok()?;
    let mut buf = vec![0u8; MAX_PREVIEW_BYTES];
    let n = file.read(&mut buf).ok()?;
    buf.truncate(n);

    let mut j = 2;
    while j + 1 < buf.len() {
        if buf[j] == 0xFF && buf[j + 1] == 0xD9 {
            buf.truncate(j + 2);
            return Some(buf);
        }
        j += 1;
    }
    None
}

/*
 * Pull (width, height) out of a JPEG's Start-of-Frame marker without
 * decoding the scan data. Used so we can size-check embedded previews
 * without paying the full decode - the byte-copy fast path never touches
 * the pixel data at all.
 */
fn parse_jpeg_dims(jpeg: &[u8]) -> Option<(u32, u32)> {
    if jpeg.len() < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return None;
    }
    let mut i = 2;
    while i + 9 <= jpeg.len() {
        if jpeg[i] != 0xFF {
            return None;
        }
        let marker = jpeg[i + 1];
        // Fill bytes (0xFF padding) can appear between segments.
        if marker == 0xFF {
            i += 1;
            continue;
        }
        if marker == 0xDA || marker == 0xD9 {
            return None;
        }
        /*
         * SOF markers are 0xC0..=0xCF excluding DHT (0xC4), JPG (0xC8),
         * and DAC (0xCC). All SOF variants have the same layout:
         * [marker][seg_len:2][precision:1][height:2][width:2]...
         */
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            let h = u16::from_be_bytes([jpeg[i + 5], jpeg[i + 6]]) as u32;
            let w = u16::from_be_bytes([jpeg[i + 7], jpeg[i + 8]]) as u32;
            return Some((w, h));
        }
        let seg_len = u16::from_be_bytes([jpeg[i + 2], jpeg[i + 3]]) as usize;
        if seg_len < 2 {
            return None;
        }
        i += 2 + seg_len;
    }
    None
}

/*
 * Parse the TIFF payload inside an APP1 EXIF segment and return the IFD0
 * Orientation tag (0x0112) value. The TIFF header sets byte order (II
 * little-endian / MM big-endian), then points at IFD0 which contains a
 * sequence of 12-byte entries. Orientation is a SHORT so its value fits
 * in the 4-byte value-or-offset field (leftmost 2 bytes in the TIFF's
 * byte order).
 */
fn parse_tiff_orientation(tiff: &[u8]) -> Option<u32> {
    if tiff.len() < 8 {
        return None;
    }

    let le = match &tiff[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let read_u16 = |off: usize| -> u16 {
        if le {
            u16::from_le_bytes([tiff[off], tiff[off + 1]])
        } else {
            u16::from_be_bytes([tiff[off], tiff[off + 1]])
        }
    };
    let read_u32 = |off: usize| -> u32 {
        if le {
            u32::from_le_bytes([tiff[off], tiff[off + 1], tiff[off + 2], tiff[off + 3]])
        } else {
            u32::from_be_bytes([tiff[off], tiff[off + 1], tiff[off + 2], tiff[off + 3]])
        }
    };

    if read_u16(2) != 0x002A {
        return None;
    }
    let ifd0_offset = read_u32(4) as usize;
    if ifd0_offset + 2 > tiff.len() {
        return None;
    }

    let count = read_u16(ifd0_offset) as usize;
    let entries_start = ifd0_offset + 2;
    if entries_start + count * 12 > tiff.len() {
        return None;
    }

    for k in 0..count {
        let e = entries_start + k * 12;
        let tag = read_u16(e);
        if tag == 0x0112 {
            return Some(read_u16(e + 8) as u32);
        }
    }
    None
}

fn decode_raw_embedded(path: &Path) -> Result<DynamicImage, String> {
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    let mut raw = RawImage::open(&data).map_err(|e| e.to_string())?;
    let mut thumbs = raw.extract_thumbs().map_err(|e| e.to_string())?;

    let thumb = thumbs
        .pop()
        .ok_or_else(|| "no embedded thumbnails found".to_string())?;

    match thumb.format {
        ThumbFormat::Jpeg => {
            ImageReader::with_format(Cursor::new(thumb.data), image::ImageFormat::Jpeg)
                .decode()
                .map_err(|e| e.to_string())
        }
        other => Err(format!("unsupported thumbnail format: {other:?}")),
    }
}

/*
 * Fallback EXIF orientation read for paths that don't use the header-
 * scanning preview extractor (PNG, RAW, and JPEG fallback after a failed
 * preview lookup). Opens the file a second time via the exif crate's
 * container parser; cheap but worth avoiding on the hot JPEG path, which
 * pulls orientation from the same 256KB buffer it already read.
 */
fn read_exif_orientation(path: &Path) -> u32 {
    let Ok(file) = File::open(path) else {
        return 1;
    };
    let mut reader = BufReader::new(file);
    let Ok(exif) = ExifReader::new().read_from_container(&mut reader) else {
        return 1;
    };
    exif.get_field(Tag::Orientation, In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
        .unwrap_or(1)
}

fn apply_orientation_transform(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

/*
 * Resize so the longer edge matches `target`, preserving aspect ratio.
 * Never upscales: a 640x480 preview going into a 512 bucket stays
 * 512x384, not a blurry 512-on-short-edge stretch.
 */
fn resize_to_fit(img: &DynamicImage, target: u32) -> DynamicImage {
    let (w, h) = (img.width(), img.height());
    let longest = w.max(h);
    if longest <= target {
        return img.clone();
    }

    let (new_w, new_h) = if w >= h {
        let new_w = target;
        let new_h = ((h as f32) * (target as f32) / (w as f32)).round() as u32;
        (new_w, new_h.max(1))
    } else {
        let new_h = target;
        let new_w = ((w as f32) * (target as f32) / (h as f32)).round() as u32;
        (new_w.max(1), new_h)
    };

    img.resize(new_w, new_h, FilterType::Triangle)
}

fn encode_jpeg(img: &DynamicImage) -> Result<Vec<u8>, String> {
    encode_jpeg_with_quality(img, JPEG_QUALITY)
}

pub fn encode_jpeg_with_quality(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, String> {
    let rgb = img.to_rgb8();
    let mut bytes = Vec::with_capacity(32 * 1024);
    let mut encoder = JpegEncoder::new_with_quality(&mut bytes, quality);
    encoder.encode_image(&rgb).map_err(|e| e.to_string())?;
    Ok(bytes)
}

const EXPORT_PREVIEW_MAX_LONG_EDGE: u32 = 480;
const PREVIEW_DECODE_MAX_LONG_EDGE: u32 = 512;
const PREVIEW_JPEG_QUALITY_CAP: u8 = 72;
const PREVIEW_CACHE_MAX_ENTRIES: usize = 8;
pub const MIN_BORDER_PX: u32 = 30;
pub const MAX_BORDER_PX: u32 = 150;
pub const BORDER_PX_STEP: u32 = 10;

pub fn clamp_border_px(border_px: u32) -> u32 {
    let snapped = ((border_px + BORDER_PX_STEP / 2) / BORDER_PX_STEP) * BORDER_PX_STEP;
    snapped.clamp(MIN_BORDER_PX, MAX_BORDER_PX)
}

struct PreviewCacheEntry {
    mtime: SystemTime,
    image: DynamicImage,
    source_width: u32,
    source_height: u32,
}

struct PreviewBase {
    image: DynamicImage,
    source_width: u32,
    source_height: u32,
}

static PREVIEW_BASE_CACHE: OnceLock<Mutex<HashMap<String, PreviewCacheEntry>>> = OnceLock::new();

fn preview_base_cache() -> &'static Mutex<HashMap<String, PreviewCacheEntry>> {
    PREVIEW_BASE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn clear_preview_base_cache() {
    if let Ok(mut cache) = preview_base_cache().lock() {
        cache.clear();
    }
}

pub struct ExportSettings {
    pub resolution_pct: u8,
    pub border_px: u32,
    pub color: Rgb<u8>,
}

pub enum ExportDecodeMode {
    Preview,
    Export,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDimensions {
    pub source_width: u32,
    pub source_height: u32,
    pub output_width: u32,
    pub output_height: u32,
}

pub fn decode_for_export(path: &Path, resolution_pct: u8) -> Result<DynamicImage, String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase());

    match ext.as_deref() {
        Some("jpg" | "jpeg") => decode_jpeg_export(path, resolution_pct),
        Some("png") => {
            let img = ImageReader::open(path)
                .map_err(|e| e.to_string())?
                .decode()
                .map_err(|e| e.to_string())?;
            let orientation = read_exif_orientation(path);
            let oriented = apply_orientation_transform(img, orientation);
            Ok(scale_by_percent(&oriented, resolution_pct))
        }
        _ => {
            let img = decode_raw_embedded(path)?;
            let orientation = read_exif_orientation(path);
            let oriented = apply_orientation_transform(img, orientation);
            Ok(scale_by_percent(&oriented, resolution_pct))
        }
    }
}

fn decode_preview_base(path: &Path) -> Result<DynamicImage, String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase());

    match ext.as_deref() {
        Some("jpg" | "jpeg") => decode_jpeg_preview(path),
        Some("png") => {
            let img = ImageReader::open(path)
                .map_err(|e| e.to_string())?
                .decode()
                .map_err(|e| e.to_string())?;
            let orientation = read_exif_orientation(path);
            Ok(apply_orientation_transform(img, orientation))
        }
        _ => {
            let img = decode_raw_embedded(path)?;
            let orientation = read_exif_orientation(path);
            Ok(apply_orientation_transform(img, orientation))
        }
    }
}

fn scaled_content_dims(
    source_width: u32,
    source_height: u32,
    resolution_pct: u8,
) -> (u32, u32) {
    (
        ((source_width as f32 * resolution_pct as f32 / 100.0)
            .round()
            .max(1.0)) as u32,
        ((source_height as f32 * resolution_pct as f32 / 100.0)
            .round()
            .max(1.0)) as u32,
    )
}

/*
 * Preview decodes at ~512px but export borders are absolute output pixels.
 * A 32px border on a 6000px export is ~0.5% of width; on a 512px preview
 * decode it's ~6% — comically thick. Scale border down to match export
 * proportions before compositing.
 */
fn preview_border_px(
    border_px: u32,
    preview_content_w: u32,
    preview_content_h: u32,
    export_content_w: u32,
    export_content_h: u32,
) -> u32 {
    if export_content_w == 0 || export_content_h == 0 {
        return border_px;
    }
    let scale_x = preview_content_w as f32 / export_content_w as f32;
    let scale_y = preview_content_h as f32 / export_content_h as f32;
    let scale = scale_x.min(scale_y);
    (border_px as f32 * scale).round().max(0.0) as u32
}

fn get_cached_preview_base(path: &Path) -> Result<PreviewBase, String> {
    let mtime = std::fs::metadata(path)
        .map_err(|e| e.to_string())?
        .modified()
        .map_err(|e| e.to_string())?;
    let key = path.to_string_lossy().into_owned();

    if let Ok(cache) = preview_base_cache().lock() {
        if let Some(entry) = cache.get(&key) {
            if entry.mtime == mtime {
                return Ok(PreviewBase {
                    image: entry.image.clone(),
                    source_width: entry.source_width,
                    source_height: entry.source_height,
                });
            }
        }
    }

    let (source_width, source_height) = read_oriented_source_dimensions(path)?;
    let image = decode_preview_base(path)?;

    if let Ok(mut cache) = preview_base_cache().lock() {
        if cache.len() >= PREVIEW_CACHE_MAX_ENTRIES {
            if let Some(oldest) = cache.keys().next().cloned() {
                cache.remove(&oldest);
            }
        }
        cache.insert(
            key,
            PreviewCacheEntry {
                mtime,
                image: image.clone(),
                source_width,
                source_height,
            },
        );
    }

    Ok(PreviewBase {
        image,
        source_width,
        source_height,
    })
}

fn oriented_dimensions(width: u32, height: u32, orientation: u32) -> (u32, u32) {
    match orientation {
        5 | 6 | 7 | 8 => (height, width),
        _ => (width, height),
    }
}

fn read_oriented_source_dimensions(path: &Path) -> Result<(u32, u32), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase());

    match ext.as_deref() {
        Some("jpg" | "jpeg") => read_jpeg_oriented_dimensions(path),
        Some("png") => read_png_oriented_dimensions(path),
        _ => {
            let img = decode_raw_embedded(path)?;
            let orientation = read_exif_orientation(path);
            Ok(oriented_dimensions(img.width(), img.height(), orientation))
        }
    }
}

fn read_jpeg_file_dimensions(path: &Path) -> Result<(u32, u32), String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut decoder = JpegDecoder::new(BufReader::new(file));
    decoder.read_info().map_err(|e| e.to_string())?;
    let info = decoder
        .info()
        .ok_or_else(|| "jpeg-decoder returned no info".to_string())?;
    Ok((info.width as u32, info.height as u32))
}

fn read_jpeg_oriented_dimensions(path: &Path) -> Result<(u32, u32), String> {
    let (w, h) = read_jpeg_file_dimensions(path)?;
    let orientation = read_exif_orientation(path);
    Ok(oriented_dimensions(w, h, orientation))
}

fn read_png_oriented_dimensions(path: &Path) -> Result<(u32, u32), String> {
    let reader = ImageReader::open(path).map_err(|e| e.to_string())?;
    let reader = reader.with_guessed_format().map_err(|e| e.to_string())?;
    let (w, h) = reader.into_dimensions().map_err(|e| e.to_string())?;
    let orientation = read_exif_orientation(path);
    Ok(oriented_dimensions(w, h, orientation))
}

fn decode_jpeg_unscaled(path: &Path) -> Result<DynamicImage, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut decoder = JpegDecoder::new(BufReader::new(file));
    let pixels = decoder.decode().map_err(|e| e.to_string())?;
    let info = decoder
        .info()
        .ok_or_else(|| "jpeg-decoder returned no info".to_string())?;
    let (w, h) = (info.width as u32, info.height as u32);

    match info.pixel_format {
        PixelFormat::RGB24 => RgbImage::from_raw(w, h, pixels)
            .map(DynamicImage::ImageRgb8)
            .ok_or_else(|| "invalid RGB buffer size".to_string()),
        PixelFormat::L8 => GrayImage::from_raw(w, h, pixels)
            .map(DynamicImage::ImageLuma8)
            .ok_or_else(|| "invalid L8 buffer size".to_string()),
        other => Err(format!("unsupported jpeg pixel format: {other:?}")),
    }
}

fn decode_jpeg_export(path: &Path, resolution_pct: u8) -> Result<DynamicImage, String> {
    let orientation = read_exif_orientation(path);
    let (file_w, file_h) = read_jpeg_file_dimensions(path)?;
    let file_long = file_w.max(file_h);

    let img = if resolution_pct >= 100 {
        decode_jpeg_unscaled(path)?
    } else {
        let target = ((file_long as f32 * resolution_pct as f32 / 100.0).round() as u32).max(1);
        if target >= file_long {
            decode_jpeg_unscaled(path)?
        } else {
            decode_jpeg_scaled(path, target)?
        }
    };

    Ok(apply_orientation_transform(img, orientation))
}

fn decode_jpeg_preview(path: &Path) -> Result<DynamicImage, String> {
    /*
     * Embedded camera previews (Fuji FPXR etc.) often bake in letterboxing
     * at 640x480 — using them for export preview produces black bars inside
     * the border. Scaled full-file decode matches export geometry; 512px
     * long edge is plenty for the ~280px UI preview and keeps slider
     * updates snappy, especially with the preview-base cache.
     */
    let img = decode_jpeg_scaled(path, PREVIEW_DECODE_MAX_LONG_EDGE)?;
    let orientation = read_exif_orientation(path);
    Ok(apply_orientation_transform(img, orientation))
}

pub fn scale_by_percent(img: &DynamicImage, pct: u8) -> DynamicImage {
    if pct >= 100 {
        return img.clone();
    }

    let (w, h) = (img.width(), img.height());
    let new_w = ((w as f32 * pct as f32 / 100.0).round() as u32).max(1);
    let new_h = ((h as f32 * pct as f32 / 100.0).round() as u32).max(1);

    if new_w == w && new_h == h {
        return img.clone();
    }

    img.resize(new_w, new_h, FilterType::Triangle)
}

fn blend_rgba_pixel(fg: [u8; 4], bg: Rgb<u8>) -> Rgb<u8> {
    let alpha = fg[3] as f32 / 255.0;
    let inv = 1.0 - alpha;
    Rgb([
        (fg[0] as f32 * alpha + bg[0] as f32 * inv).round() as u8,
        (fg[1] as f32 * alpha + bg[1] as f32 * inv).round() as u8,
        (fg[2] as f32 * alpha + bg[2] as f32 * inv).round() as u8,
    ])
}

fn paste_onto_canvas(canvas: &mut RgbImage, img: &DynamicImage, x: u32, y: u32, bg: Rgb<u8>) {
    if img.color() == ColorType::Rgba8 {
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        for row in 0..h {
            for col in 0..w {
                let pixel = rgba.get_pixel(col, row).0;
                canvas.put_pixel(x + col, y + row, blend_rgba_pixel(pixel, bg));
            }
        }
    } else {
        let rgb = img.to_rgb8();
        let _ = canvas.copy_from(&rgb, x, y);
    }
}

pub fn compose_bordered_image(
    img: DynamicImage,
    border_px: u32,
    color: Rgb<u8>,
) -> Result<DynamicImage, String> {
    let (w, h) = (img.width(), img.height());
    let new_w = w + 2 * border_px;
    let new_h = h + 2 * border_px;
    let mut canvas = RgbImage::from_pixel(new_w, new_h, color);
    paste_onto_canvas(&mut canvas, &img, border_px, border_px, color);
    Ok(DynamicImage::ImageRgb8(canvas))
}

pub fn compute_export_dimensions(
    path: &Path,
    resolution_pct: u8,
    border_px: u32,
) -> Result<ExportDimensions, String> {
    let border_px = clamp_border_px(border_px);
    let (source_width, source_height) = read_oriented_source_dimensions(path)?;
    let (scaled_w, scaled_h) =
        scaled_content_dims(source_width, source_height, resolution_pct);
    Ok(ExportDimensions {
        source_width,
        source_height,
        output_width: scaled_w + 2 * border_px,
        output_height: scaled_h + 2 * border_px,
    })
}

pub fn process_export_image(
    path: &Path,
    settings: &ExportSettings,
    mode: ExportDecodeMode,
) -> Result<DynamicImage, String> {
    match mode {
        ExportDecodeMode::Preview => {
            let base = get_cached_preview_base(path)?;
            let scaled = scale_by_percent(&base.image, settings.resolution_pct);
            let (export_w, export_h) = scaled_content_dims(
                base.source_width,
                base.source_height,
                settings.resolution_pct,
            );
            let border = preview_border_px(
                settings.border_px,
                scaled.width(),
                scaled.height(),
                export_w,
                export_h,
            );
            compose_bordered_image(scaled, border, settings.color)
        }
        ExportDecodeMode::Export => {
            let scaled = decode_for_export(path, settings.resolution_pct)?;
            compose_bordered_image(scaled, settings.border_px, settings.color)
        }
    }
}

pub fn build_export_preview_jpeg(
    path: &Path,
    settings: &ExportSettings,
    quality: u8,
) -> Result<Vec<u8>, String> {
    let img = process_export_image(path, settings, ExportDecodeMode::Preview)?;
    let capped = resize_to_fit(&img, EXPORT_PREVIEW_MAX_LONG_EDGE);
    let preview_quality = quality.min(PREVIEW_JPEG_QUALITY_CAP);
    encode_jpeg_with_quality(&capped, preview_quality)
}

/*
 * Background pre-warm workers acquire from their OWN semaphore, separate
 * from foreground. This makes starvation impossible in either direction:
 * scroll thumbs never wait behind 50k queued prewarm tasks, and prewarm
 * always has its full worker count guaranteed even when the user is
 * hammer-scrolling.
 *
 * Each iteration captures `current_gen()`; on mismatch the worker exits,
 * so opening a new library immediately abandons the previous prewarm.
 */
pub fn spawn_prewarm(paths: Vec<String>, cache_dir: PathBuf) {
    if paths.is_empty() {
        return;
    }

    stats::prewarm_reset(paths.len() as u64);

    let start_gen = current_gen();
    let paths = Arc::new(paths);
    let cache_dir = Arc::new(cache_dir);
    let cursor = Arc::new(AtomicUsize::new(0));
    /*
     * Shared worker-count so we know which worker is the last to drain;
     * only the last one clears the current-path display. Without this,
     * an earlier worker exiting would stomp the label while sibling
     * workers are still building thumbnails.
     */
    let active = Arc::new(AtomicUsize::new(PREWARM_PERMITS));

    for _ in 0..PREWARM_PERMITS {
        let paths = paths.clone();
        let cache_dir = cache_dir.clone();
        let cursor = cursor.clone();
        let active = active.clone();

        tauri::async_runtime::spawn(async move {
            loop {
                if current_gen() != start_gen {
                    break;
                }
                let idx = cursor.fetch_add(1, Ordering::Relaxed);
                if idx >= paths.len() {
                    break;
                }

                let path_str = paths[idx].clone();
                let path = PathBuf::from(&path_str);

                stats::prewarm_set_current(Some(path_str.clone()));

                if try_read_cached(&path, &cache_dir).is_some() {
                    stats::prewarm_mark_done();
                    continue;
                }

                let Some(_permit) = prewarm_semaphore().acquire().await.ok() else {
                    break;
                };
                if current_gen() != start_gen {
                    break;
                }

                let cd = (*cache_dir).clone();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    let _ = get_or_build_thumbnail(&path, &cd);
                })
                .await;
                stats::prewarm_mark_done();
            }

            if active.fetch_sub(1, Ordering::Relaxed) == 1 {
                stats::prewarm_set_current(None);
            }
        });
    }
}
