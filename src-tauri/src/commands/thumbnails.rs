use crate::stats;
use crate::thumbnails::{self, ThumbCacheDir};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use tauri::State;

#[tauri::command]
pub fn cancel_pending_thumbnails() {
    thumbnails::bump_gen();
}

/*
 * Resolve the on-disk path of a cached thumbnail for drag-icon purposes.
 * If the cache file isn't present we build it synchronously (off the UI
 * thread via spawn_blocking), because the drag plugin requires a real
 * filesystem path - handing it a missing path produces an invisible drag
 * preview on macOS. Prewarm normally means this is a no-op read, but on
 * a very fresh library scan the user might drag before prewarm gets to
 * every photo.
 */
#[tauri::command]
pub async fn get_thumb_path(
    path: String,
    cache: State<'_, ThumbCacheDir>,
) -> Result<String, String> {
    let cache_dir = cache.0.clone();
    let original = PathBuf::from(&path);
    tauri::async_runtime::spawn_blocking(move || {
        let cache_path = thumbnails::cache_path_of(&original, &cache_dir)?;
        if !cache_path.exists() {
            let _ = thumbnails::get_or_build_thumbnail(&original, &cache_dir)?;
        }
        Ok(cache_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/*
 * Fired once per library scan. We pre-generate thumbnails in the
 * background so subsequent scrolls hit the disk cache instead of paying
 * decode cost. The worker pool lives inside thumbnails.rs and uses a
 * dedicated prewarm semaphore - isolated from foreground so it can
 * neither starve nor be starved by user scroll traffic.
 */
#[tauri::command]
pub fn prewarm_library(paths: Vec<String>, cache: State<'_, ThumbCacheDir>) {
    thumbnails::spawn_prewarm(paths, cache.0.clone());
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
