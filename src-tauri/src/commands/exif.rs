use exif::{In, Reader as ExifReader, Tag, Value};
use serde::Serialize;
use std::fs::File;
use std::io::BufReader;
use std::path::Path;

/*
 * EXIF summary for the status bar. The four fields photographers actually
 * look at; everything else (white balance, metering mode, lens model, etc.)
 * is deferred until we have a reason. Field types:
 *   shutter_speed: pretty-formatted "1/250" or "2s"
 *   aperture:      "f/2.8"
 *   focal_length:  "50mm"
 *   iso:           raw integer (no ISO prefix; UI adds it)
 *
 * Each field is Option<_> because not every file has all of them - crops
 * stripped of EXIF, screen captures, or processed exports. The UI renders
 * only the fields that are Some so we don't show "--" garbage.
 */
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExifSummary {
    pub shutter_speed: Option<String>,
    pub aperture: Option<String>,
    pub focal_length: Option<String>,
    pub iso: Option<u32>,
}

/*
 * Format a rational as a shutter-speed string. ExposureTime is stored as a
 * URational: for fast shutters the num is always 1 (e.g. 1/250), for long
 * exposures the denom is 1 (e.g. 2s), and a few oddball cameras store
 * decimal rationals (e.g. 65536/1000000 for 1/15). We normalize all three
 * into "1/N" under a second and "N.Ns" over a second.
 */
fn format_shutter(num: u32, denom: u32) -> Option<String> {
    if num == 0 || denom == 0 {
        return None;
    }
    if num == 1 {
        return Some(format!("1/{}", denom));
    }
    let secs = num as f64 / denom as f64;
    if secs >= 1.0 {
        if (secs - secs.round()).abs() < 0.05 {
            Some(format!("{}s", secs.round() as u64))
        } else {
            Some(format!("{:.1}s", secs))
        }
    } else if secs > 0.0 {
        let inv = 1.0 / secs;
        Some(format!("1/{}", inv.round() as u64))
    } else {
        None
    }
}

fn read_shutter(exif: &exif::Exif) -> Option<String> {
    let field = exif.get_field(Tag::ExposureTime, In::PRIMARY)?;
    match &field.value {
        Value::Rational(v) => {
            let r = v.first()?;
            format_shutter(r.num, r.denom)
        }
        _ => None,
    }
}

fn read_aperture(exif: &exif::Exif) -> Option<String> {
    let field = exif.get_field(Tag::FNumber, In::PRIMARY)?;
    match &field.value {
        Value::Rational(v) => {
            let r = v.first()?;
            if r.denom == 0 {
                return None;
            }
            let f = r.num as f64 / r.denom as f64;
            Some(format!("f/{:.1}", f))
        }
        _ => None,
    }
}

fn read_focal_length(exif: &exif::Exif) -> Option<String> {
    let field = exif.get_field(Tag::FocalLength, In::PRIMARY)?;
    match &field.value {
        Value::Rational(v) => {
            let r = v.first()?;
            if r.denom == 0 {
                return None;
            }
            let mm = r.num as f64 / r.denom as f64;
            if (mm - mm.round()).abs() < 0.05 {
                Some(format!("{}mm", mm.round() as u64))
            } else {
                Some(format!("{:.1}mm", mm))
            }
        }
        _ => None,
    }
}

fn read_iso(exif: &exif::Exif) -> Option<u32> {
    /*
     * Modern cameras use PhotographicSensitivity (0x8827); some older
     * bodies and odd processing pipelines still write ISOSpeed (0x8833).
     * Both are Short or Long; get_uint handles both.
     */
    exif.get_field(Tag::PhotographicSensitivity, In::PRIMARY)
        .or_else(|| exif.get_field(Tag::ISOSpeed, In::PRIMARY))
        .and_then(|f| f.value.get_uint(0))
}

fn parse_exif(path: &Path) -> Option<ExifSummary> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let exif = ExifReader::new().read_from_container(&mut reader).ok()?;
    Some(ExifSummary {
        shutter_speed: read_shutter(&exif),
        aperture: read_aperture(&exif),
        focal_length: read_focal_length(&exif),
        iso: read_iso(&exif),
    })
}

/*
 * Lazy EXIF lookup for the status bar. Called one-image-at-a-time from the
 * frontend (debounced hover on grid / selected image in detail view) so
 * spawn_blocking is appropriate - we're a single file open + header parse,
 * but we don't want to block the tokio runtime if something hangs.
 *
 * A file that can't be opened or has no EXIF block returns Default
 * (all fields None) rather than an error, because the UI wants to degrade
 * gracefully: failing to read EXIF from a random screenshot shouldn't
 * splat an error toast.
 */
#[tauri::command]
pub async fn get_exif(path: String) -> Result<ExifSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        parse_exif(Path::new(&path)).unwrap_or_default()
    })
    .await
    .map_err(|e| format!("join error: {e}"))
}
