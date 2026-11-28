use crate::stats;
use crate::{thumb_store, thumbnails};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::Ordering;

#[tauri::command]
pub fn cancel_pending_thumbnails() {
    thumbnails::bump_gen();
}

/*
 * A real file path for the drag-preview icon. Thumbnails live inside a
 * database, so the drag plugin gets a copy written to a local scratch dir
 * (see thumb_store::drag_icon_file). On failure the frontend falls back to
 * using the original photo as the icon.
 */
#[tauri::command]
pub async fn get_thumb_path(path: String) -> Result<String, String> {
    let original = PathBuf::from(&path);
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = thumbnails::get_or_build_thumbnail(&original)?;
        let icon = thumb_store::drag_icon_file(&original, &bytes)?;
        Ok(icon.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/*
 * Fired once per library scan. We pre-generate thumbnails in the
 * background so subsequent scrolls hit the disk cache instead of paying
 * decode cost. Callers pass photo faces only (the JPG of a RAW+JPG pair).
 */
#[tauri::command]
pub fn prewarm_library(paths: Vec<String>) {
    thumbnails::spawn_prewarm(paths);
}

/* Library roots whose thumbnails can't be cached (read-only). */
#[tauri::command]
pub fn get_readonly_thumb_folders() -> Vec<String> {
    thumb_store::unwritable_folders()
}

/*
 * One-time move of the previous per-folder .thumbs layout into each
 * library's thumbnail database. No-op for libraries already migrated.
 * Progress arrives as thumb-migrate-progress / thumb-migrate-complete.
 */
#[tauri::command]
pub fn migrate_legacy_thumbs(paths: Vec<String>) {
    thumb_store::migrate_legacy(paths);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbStatsPayload {
    cache_hits: u64,
    preview_hits: u64,
    fallback_decodes: u64,
    raw_decodes: u64,
    png_decodes: u64,
    errors: u64,
    cancelled: u64,
    decode_count: u64,
    avg_decode_ms: f32,
    p50_decode_ms: u32,
    p95_decode_ms: u32,
    max_decode_ms: u32,
    prewarm_total: u64,
    prewarm_done: u64,
    current_prewarm_path: Option<String>,
    uptime_secs: u64,
}

#[tauri::command]
pub fn get_thumb_stats() -> ThumbStatsPayload {
    let c = stats::counters();
    let snap = stats::Snapshot::capture();

    let decode_count = c.decode_count.load(Ordering::Relaxed);
    let decode_time_us_sum = c.decode_time_us_sum.load(Ordering::Relaxed);
    let avg_decode_ms = if decode_count > 0 {
        (decode_time_us_sum / decode_count) as f32 / 1000.0
    } else {
        0.0
    };

    ThumbStatsPayload {
        cache_hits: c.cache_hits.load(Ordering::Relaxed),
        preview_hits: c.preview_hits.load(Ordering::Relaxed),
        fallback_decodes: c.fallback_decodes.load(Ordering::Relaxed),
        raw_decodes: c.raw_decodes.load(Ordering::Relaxed),
        png_decodes: c.png_decodes.load(Ordering::Relaxed),
        errors: c.errors.load(Ordering::Relaxed),
        cancelled: c.cancelled.load(Ordering::Relaxed),
        decode_count,
        avg_decode_ms,
        p50_decode_ms: snap.percentile(0.50),
        p95_decode_ms: snap.percentile(0.95),
        max_decode_ms: (c.decode_time_us_max.load(Ordering::Relaxed) / 1000) as u32,
        prewarm_total: c.prewarm_total.load(Ordering::Relaxed),
        prewarm_done: c.prewarm_done.load(Ordering::Relaxed),
        current_prewarm_path: stats::prewarm_current(),
        uptime_secs: stats::process_start().elapsed().as_secs(),
    }
}
