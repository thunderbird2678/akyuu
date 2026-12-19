use crate::thumbnails;
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use walkdir::WalkDir;

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageInfo {
    pub path: String,
    pub rating: Option<u8>,
    pub tags: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub folders: Vec<String>,
    pub images: Vec<ImageInfo>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ScanProgress {
    folders: usize,
    images: usize,
    path: String,
}

const PROGRESS_THROTTLE: Duration = Duration::from_millis(100);

#[tauri::command]
pub async fn scan_library(path: String, app: AppHandle) -> Result<ScanResult, String> {
    /*
     * Bump the thumbnail request generation synchronously before we do anything
     * else. Any in-flight <img> decodes from the previous folder are queued
     * against the old generation and will drop their semaphore permits as soon
     * as they pop off the queue. Crucially, this must happen BEFORE grid
     * mounts on the frontend - putting the bump here (rather than in a separate
     * fire-and-forget command on the JS side) eliminates a race where new
     * requests could be birthed at gen N, then retroactively cancelled when
     * the async cancel finally lands at gen N+1.
     */
    thumbnails::bump_gen();

    let _ = app.emit(
        "scan-started",
        ScanProgress {
            folders: 0,
            images: 0,
            path: path.clone(),
        },
    );

    let scan_path = path.clone();
    let scan_app = app.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || scan_blocking(&scan_path, Some(&scan_app)))
            .await
            .map_err(|e| e.to_string())?;

    let _ = app.emit("scan-complete", ());
    Ok(result)
}

/*
 * Core walker. `app` is optional so background rescans (the kind that run
 * silently after a cached load_library hit) can reuse this without pushing
 * scan-progress events - those would pop the scan modal mid-session and
 * confuse the user into thinking they triggered a scan.
 */
pub fn scan_blocking(root: &str, app: Option<&AppHandle>) -> ScanResult {
    let mut folders: Vec<String> = Vec::new();
    let mut images: Vec<ImageInfo> = Vec::new();
    let mut last_emit = Instant::now() - PROGRESS_THROTTLE;

    for dir_entry in WalkDir::new(root)
        .into_iter()
        .filter_entry(|e| !is_hidden_entry(e.file_name().to_str()))
    {
        let Ok(entry) = dir_entry else { continue };
        if entry.file_type().is_dir() {
            folders.push(entry.path().to_string_lossy().into_owned());
        } else if entry.file_type().is_file() && is_supported_format(entry.path()) {
            let (rating, tags) = read_xmp_sidecar(entry.path());
            images.push(ImageInfo {
                path: entry.path().to_string_lossy().into_owned(),
                rating,
                tags,
            });
        }

        if let Some(app) = app {
            if last_emit.elapsed() >= PROGRESS_THROTTLE {
                last_emit = Instant::now();
                let _ = app.emit(
                    "scan-progress",
                    ScanProgress {
                        folders: folders.len(),
                        images: images.len(),
                        path: root.to_string(),
                    },
                );
            }
        }
    }

    if let Some(app) = app {
        let _ = app.emit(
            "scan-progress",
            ScanProgress {
                folders: folders.len(),
                images: images.len(),
                path: root.to_string(),
            },
        );
    }

    images.sort_by(|a, b| a.path.cmp(&b.path));
    folders.sort();
    // Drop thumbnails of photos deleted or renamed outside akyuu.
    crate::thumb_store::sweep_orphans(root, images.iter().map(|i| i.path.as_str()));
    ScanResult { folders, images }
}

/*
 * Skip the entry if its name looks like a hidden/system directory.
 * WalkDir invokes filter_entry on every item (files and dirs); if we return
 * false for a directory, WalkDir will not descend into it at all, which is
 * exactly what we want for trash/recycle folders that may contain tens of
 * thousands of junk files that would otherwise pollute the scan AND the
 * thumbnail semaphore queue with guaranteed-to-fail decodes.
 *
 * The None case (non-UTF-8 filename) is treated as hidden too - better to
 * miss a weirdly-named folder than to crash.
 */
fn is_hidden_entry(name: Option<&str>) -> bool {
    let Some(name) = name else { return true };
    if name.starts_with('.') {
        return true;
    }
    if name.starts_with('$') {
        return true;
    }
    matches!(name, "System Volume Information" | "$RECYCLE.BIN")
}

pub(crate) fn is_supported_format(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            matches!(
                ext.to_lowercase().as_str(),
                "cr2"
                    | "cr3"
                    | "nef"
                    | "arw"
                    | "raf"
                    | "dng"
                    | "rw2"
                    | "orf"
                    | "pef"
                    | "jpg"
                    | "jpeg"
                    | "png"
            )
        })
        .unwrap_or(false)
}

pub(crate) fn read_xmp_sidecar(image_path: &Path) -> (Option<u8>, Vec<String>) {
    let xmp_path = image_path.with_extension("xmp");
    let Ok(content) = std::fs::read_to_string(&xmp_path) else {
        return (None, vec![]);
    };
    parse_xmp(&content)
}

fn parse_xmp(content: &str) -> (Option<u8>, Vec<String>) {
    let mut reader = Reader::from_str(content);
    reader.config_mut().trim_text(true);

    let mut rating: Option<u8> = None;
    let mut tags: Vec<String> = Vec::new();

    let mut in_subject = false;
    let mut in_bag = false;
    let mut capture_rating = false;
    let mut capture_tag = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    b"Rating" => capture_rating = true,
                    b"subject" => in_subject = true,
                    b"Bag" if in_subject => in_bag = true,
                    b"li" if in_bag => capture_tag = true,
                    _ => {}
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    b"Rating" => capture_rating = false,
                    b"subject" => {
                        in_subject = false;
                        in_bag = false;
                    }
                    b"Bag" => in_bag = false,
                    b"li" => capture_tag = false,
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if let Ok(text) = e.decode() {
                    let trimmed = text.trim();
                    if capture_rating {
                        rating = trimmed.parse().ok();
                    } else if capture_tag && !trimmed.is_empty() {
                        tags.push(trimmed.to_string());
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }

    (rating, tags)
}
