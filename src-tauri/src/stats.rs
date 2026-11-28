use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/*
 * Lock-free thumbnail pipeline instrumentation. Every counter here is an
 * AtomicU64 with Relaxed ordering - we don't need causal guarantees, just
 * eventually-consistent aggregates that won't tear under concurrent writes.
 *
 * The 30s periodic dumper takes snapshots and reports deltas; the frontend
 * debug overlay reads the running cumulative totals. Both avoid any locking
 * on the hot path.
 */

pub struct Counters {
    pub cache_hits: AtomicU64,
    pub preview_hits: AtomicU64,
    pub fallback_decodes: AtomicU64,
    pub raw_decodes: AtomicU64,
    pub png_decodes: AtomicU64,
    pub errors: AtomicU64,
    pub cancelled: AtomicU64,

    pub decode_count: AtomicU64,
    pub decode_time_us_sum: AtomicU64,
    pub decode_time_us_max: AtomicU64,

    /*
     * Log-ish latency buckets (ms): 5, 10, 20, 40, 80, 160, 320, 640, 1280+.
     * Percentiles come from the CDF at dump time. Not exact but good enough
     * to spot outlier regressions without locking a reservoir sample.
     */
    pub bucket_5ms: AtomicU64,
    pub bucket_10ms: AtomicU64,
    pub bucket_20ms: AtomicU64,
    pub bucket_40ms: AtomicU64,
    pub bucket_80ms: AtomicU64,
    pub bucket_160ms: AtomicU64,
    pub bucket_320ms: AtomicU64,
    pub bucket_640ms: AtomicU64,
    pub bucket_1280ms_plus: AtomicU64,

    pub prewarm_total: AtomicU64,
    pub prewarm_done: AtomicU64,
}

impl Counters {
    const fn new() -> Self {
        Self {
            cache_hits: AtomicU64::new(0),
            preview_hits: AtomicU64::new(0),
            fallback_decodes: AtomicU64::new(0),
            raw_decodes: AtomicU64::new(0),
            png_decodes: AtomicU64::new(0),
            errors: AtomicU64::new(0),
            cancelled: AtomicU64::new(0),
            decode_count: AtomicU64::new(0),
            decode_time_us_sum: AtomicU64::new(0),
            decode_time_us_max: AtomicU64::new(0),
            bucket_5ms: AtomicU64::new(0),
            bucket_10ms: AtomicU64::new(0),
            bucket_20ms: AtomicU64::new(0),
            bucket_40ms: AtomicU64::new(0),
            bucket_80ms: AtomicU64::new(0),
            bucket_160ms: AtomicU64::new(0),
            bucket_320ms: AtomicU64::new(0),
            bucket_640ms: AtomicU64::new(0),
            bucket_1280ms_plus: AtomicU64::new(0),
            prewarm_total: AtomicU64::new(0),
            prewarm_done: AtomicU64::new(0),
        }
    }
}

static COUNTERS: Counters = Counters::new();

pub fn counters() -> &'static Counters {
    &COUNTERS
}

pub fn record_cache_hit() {
    COUNTERS.cache_hits.fetch_add(1, Ordering::Relaxed);
}

pub fn record_preview_hit() {
    COUNTERS.preview_hits.fetch_add(1, Ordering::Relaxed);
}

pub fn record_fallback_decode() {
    COUNTERS.fallback_decodes.fetch_add(1, Ordering::Relaxed);
}

pub fn record_raw_decode() {
    COUNTERS.raw_decodes.fetch_add(1, Ordering::Relaxed);
}

pub fn record_png_decode() {
    COUNTERS.png_decodes.fetch_add(1, Ordering::Relaxed);
}

pub fn record_error() {
    COUNTERS.errors.fetch_add(1, Ordering::Relaxed);
}

pub fn record_cancelled() {
    COUNTERS.cancelled.fetch_add(1, Ordering::Relaxed);
}

pub fn record_decode_timing(elapsed: Duration) {
    let us = elapsed.as_micros() as u64;
    COUNTERS.decode_count.fetch_add(1, Ordering::Relaxed);
    COUNTERS.decode_time_us_sum.fetch_add(us, Ordering::Relaxed);
    COUNTERS.decode_time_us_max.fetch_max(us, Ordering::Relaxed);

    let bucket = match us / 1000 {
        0..=4 => &COUNTERS.bucket_5ms,
        5..=9 => &COUNTERS.bucket_10ms,
        10..=19 => &COUNTERS.bucket_20ms,
        20..=39 => &COUNTERS.bucket_40ms,
        40..=79 => &COUNTERS.bucket_80ms,
        80..=159 => &COUNTERS.bucket_160ms,
        160..=319 => &COUNTERS.bucket_320ms,
        320..=639 => &COUNTERS.bucket_640ms,
        _ => &COUNTERS.bucket_1280ms_plus,
    };
    bucket.fetch_add(1, Ordering::Relaxed);
}

pub fn prewarm_mark_done() {
    COUNTERS.prewarm_done.fetch_add(1, Ordering::Relaxed);
}

/*
 * Prewarm runs once per library, and libraries load concurrently, so a new
 * batch must ADD to the progress rather than reset it - resetting while the
 * previous library's workers were still marking items done is what produced
 * "34767/20279 (171%)". Only when everything queued so far is finished does
 * a new batch start the count fresh.
 */
static PREWARM_LOCK: Mutex<()> = Mutex::new(());

pub fn prewarm_add(count: u64) {
    let _guard = PREWARM_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let total = COUNTERS.prewarm_total.load(Ordering::Relaxed);
    let done = COUNTERS.prewarm_done.load(Ordering::Relaxed);
    if done >= total {
        COUNTERS.prewarm_done.store(0, Ordering::Relaxed);
        COUNTERS.prewarm_total.store(count, Ordering::Relaxed);
    } else {
        COUNTERS.prewarm_total.fetch_add(count, Ordering::Relaxed);
    }
}

/*
 * A batch cancelled partway (folder switch bumps the generation) gives back
 * the items it never processed, so the bar can still reach 100% instead of
 * sticking at e.g. 12000/20000 forever.
 */
pub fn prewarm_forfeit(count: u64) {
    if count == 0 {
        return;
    }
    let _guard = PREWARM_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _ = COUNTERS
        .prewarm_total
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |t| {
            Some(t.saturating_sub(count))
        });
}

/*
 * Which file prewarm is currently chewing on. Written by workers on every
 * pickup (rare; one write per thumbnail build - at most a few hundred per
 * second at peak concurrency) and read by the UI status bar's 500ms poll.
 * std::sync::Mutex is plenty: contention is effectively zero because writers
 * only touch this briefly at claim-time and there's exactly one reader.
 *
 * Option<String> so "no active batch" can be represented; cleared when a
 * batch drains so the UI drops the label instead of stalely displaying the
 * last file prewarm ever touched.
 */
static CURRENT_PREWARM_PATH: Mutex<Option<String>> = Mutex::new(None);

pub fn prewarm_set_current(path: Option<String>) {
    if let Ok(mut guard) = CURRENT_PREWARM_PATH.lock() {
        *guard = path;
    }
}

pub fn prewarm_current() -> Option<String> {
    CURRENT_PREWARM_PATH
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

static TRACE_ENABLED: AtomicBool = AtomicBool::new(false);

pub fn init_trace_from_env() {
    let enabled = std::env::var("AKYUU_THUMB_TRACE")
        .ok()
        .map(|v| !v.is_empty() && v != "0" && v.to_lowercase() != "false")
        .unwrap_or(false);
    TRACE_ENABLED.store(enabled, Ordering::Relaxed);
    if enabled {
        eprintln!("[thumb-trace] enabled - per-thumb timing will print to stderr");
    }
}

pub fn trace_enabled() -> bool {
    TRACE_ENABLED.load(Ordering::Relaxed)
}

/*
 * Per-thumb phase timing struct. Only populated when trace is enabled; the
 * normal path builds this once and prints it in one eprintln to avoid
 * interleaved output under concurrent decodes.
 */
#[derive(Default)]
pub struct PhaseTrace {
    pub path_display: String,
    pub source_kind: &'static str,
    pub preview_attempted: bool,
    pub preview_hit: bool,
    pub preview_dims: Option<(u32, u32)>,
    pub decode_us: u64,
    pub orient_us: u64,
    pub resize_us: u64,
    pub encode_us: u64,
    pub write_us: u64,
    pub total_us: u64,
}

impl PhaseTrace {
    pub fn emit(&self) {
        if !trace_enabled() {
            return;
        }
        let preview = if self.preview_hit {
            match self.preview_dims {
                Some((w, h)) => format!("hit({}x{})", w, h),
                None => "hit".to_string(),
            }
        } else if self.preview_attempted {
            "miss (fallback)".to_string()
        } else {
            "n/a".to_string()
        };
        eprintln!(
            "[thumb-trace] path={} kind={} preview={} total={}ms (decode={}ms orient={}ms resize={}ms encode={}ms write={}ms)",
            self.path_display,
            self.source_kind,
            preview,
            self.total_us / 1000,
            self.decode_us / 1000,
            self.orient_us / 1000,
            self.resize_us / 1000,
            self.encode_us / 1000,
            self.write_us / 1000,
        );
    }
}

/*
 * Snapshot of cumulative counters at a point in time. Subtracting two
 * snapshots gives you the delta for that window - used by the 30s dumper
 * to report "what happened in the last window" without needing locked
 * reset-on-dump semantics.
 */
#[derive(Clone, Copy)]
pub struct Snapshot {
    pub cache_hits: u64,
    pub preview_hits: u64,
    pub fallback_decodes: u64,
    pub raw_decodes: u64,
    pub png_decodes: u64,
    pub errors: u64,
    pub cancelled: u64,
    pub decode_count: u64,
    pub decode_time_us_sum: u64,
    pub decode_time_us_max: u64,
    pub bucket_5ms: u64,
    pub bucket_10ms: u64,
    pub bucket_20ms: u64,
    pub bucket_40ms: u64,
    pub bucket_80ms: u64,
    pub bucket_160ms: u64,
    pub bucket_320ms: u64,
    pub bucket_640ms: u64,
    pub bucket_1280ms_plus: u64,
}

impl Snapshot {
    pub fn capture() -> Self {
        Self {
            cache_hits: COUNTERS.cache_hits.load(Ordering::Relaxed),
            preview_hits: COUNTERS.preview_hits.load(Ordering::Relaxed),
            fallback_decodes: COUNTERS.fallback_decodes.load(Ordering::Relaxed),
            raw_decodes: COUNTERS.raw_decodes.load(Ordering::Relaxed),
            png_decodes: COUNTERS.png_decodes.load(Ordering::Relaxed),
            errors: COUNTERS.errors.load(Ordering::Relaxed),
            cancelled: COUNTERS.cancelled.load(Ordering::Relaxed),
            decode_count: COUNTERS.decode_count.load(Ordering::Relaxed),
            decode_time_us_sum: COUNTERS.decode_time_us_sum.load(Ordering::Relaxed),
            decode_time_us_max: COUNTERS.decode_time_us_max.load(Ordering::Relaxed),
            bucket_5ms: COUNTERS.bucket_5ms.load(Ordering::Relaxed),
            bucket_10ms: COUNTERS.bucket_10ms.load(Ordering::Relaxed),
            bucket_20ms: COUNTERS.bucket_20ms.load(Ordering::Relaxed),
            bucket_40ms: COUNTERS.bucket_40ms.load(Ordering::Relaxed),
            bucket_80ms: COUNTERS.bucket_80ms.load(Ordering::Relaxed),
            bucket_160ms: COUNTERS.bucket_160ms.load(Ordering::Relaxed),
            bucket_320ms: COUNTERS.bucket_320ms.load(Ordering::Relaxed),
            bucket_640ms: COUNTERS.bucket_640ms.load(Ordering::Relaxed),
            bucket_1280ms_plus: COUNTERS.bucket_1280ms_plus.load(Ordering::Relaxed),
        }
    }

    pub fn delta(&self, prev: &Snapshot) -> Snapshot {
        Snapshot {
            cache_hits: self.cache_hits.saturating_sub(prev.cache_hits),
            preview_hits: self.preview_hits.saturating_sub(prev.preview_hits),
            fallback_decodes: self.fallback_decodes.saturating_sub(prev.fallback_decodes),
            raw_decodes: self.raw_decodes.saturating_sub(prev.raw_decodes),
            png_decodes: self.png_decodes.saturating_sub(prev.png_decodes),
            errors: self.errors.saturating_sub(prev.errors),
            cancelled: self.cancelled.saturating_sub(prev.cancelled),
            decode_count: self.decode_count.saturating_sub(prev.decode_count),
            decode_time_us_sum: self
                .decode_time_us_sum
                .saturating_sub(prev.decode_time_us_sum),
            decode_time_us_max: self.decode_time_us_max, // window max is captured at dump time elsewhere
            bucket_5ms: self.bucket_5ms.saturating_sub(prev.bucket_5ms),
            bucket_10ms: self.bucket_10ms.saturating_sub(prev.bucket_10ms),
            bucket_20ms: self.bucket_20ms.saturating_sub(prev.bucket_20ms),
            bucket_40ms: self.bucket_40ms.saturating_sub(prev.bucket_40ms),
            bucket_80ms: self.bucket_80ms.saturating_sub(prev.bucket_80ms),
            bucket_160ms: self.bucket_160ms.saturating_sub(prev.bucket_160ms),
            bucket_320ms: self.bucket_320ms.saturating_sub(prev.bucket_320ms),
            bucket_640ms: self.bucket_640ms.saturating_sub(prev.bucket_640ms),
            bucket_1280ms_plus: self
                .bucket_1280ms_plus
                .saturating_sub(prev.bucket_1280ms_plus),
        }
    }

    pub fn percentile(&self, p: f32) -> u32 {
        let total = self.bucket_5ms
            + self.bucket_10ms
            + self.bucket_20ms
            + self.bucket_40ms
            + self.bucket_80ms
            + self.bucket_160ms
            + self.bucket_320ms
            + self.bucket_640ms
            + self.bucket_1280ms_plus;
        if total == 0 {
            return 0;
        }
        let target = ((total as f32) * p).ceil() as u64;
        let mut acc = 0;
        let pairs = [
            (self.bucket_5ms, 5),
            (self.bucket_10ms, 10),
            (self.bucket_20ms, 20),
            (self.bucket_40ms, 40),
            (self.bucket_80ms, 80),
            (self.bucket_160ms, 160),
            (self.bucket_320ms, 320),
            (self.bucket_640ms, 640),
            (self.bucket_1280ms_plus, 1280),
        ];
        for (count, upper_ms) in pairs {
            acc += count;
            if acc >= target {
                return upper_ms;
            }
        }
        1280
    }
}

/*
 * Periodic digest printer. One line every 30s when there's activity; stays
 * silent on idle windows so we don't pollute the terminal while the user
 * is idle or typing. Spawned from lib.rs setup.
 */
pub fn spawn_periodic_dumper() {
    tauri::async_runtime::spawn(async move {
        let mut prev = Snapshot::capture();
        let mut ticker = tokio::time::interval(Duration::from_secs(30));
        ticker.tick().await; // skip the immediate first tick
        loop {
            ticker.tick().await;
            let now = Snapshot::capture();
            let delta = now.delta(&prev);

            let any_activity = delta.decode_count > 0
                || delta.cache_hits > 0
                || delta.errors > 0
                || delta.cancelled > 0;

            if any_activity {
                let avg_ms = if delta.decode_count > 0 {
                    (delta.decode_time_us_sum / delta.decode_count) as f32 / 1000.0
                } else {
                    0.0
                };
                let p50 = delta.percentile(0.50);
                let p95 = delta.percentile(0.95);
                let prewarm_done = COUNTERS.prewarm_done.load(Ordering::Relaxed);
                let prewarm_total = COUNTERS.prewarm_total.load(Ordering::Relaxed);
                let prewarm_pct = if prewarm_total > 0 {
                    (prewarm_done as f32 / prewarm_total as f32) * 100.0
                } else {
                    0.0
                };

                eprintln!(
                    "[thumb-stats] 30s: {} decodes ({} preview, {} fallback, {} raw, {} png) | {} cache | {} err | {} cancel | avg {:.1}ms p50 {}ms p95 {}ms | prewarm {}/{} ({:.0}%)",
                    delta.decode_count,
                    delta.preview_hits,
                    delta.fallback_decodes,
                    delta.raw_decodes,
                    delta.png_decodes,
                    delta.cache_hits,
                    delta.errors,
                    delta.cancelled,
                    avg_ms,
                    p50,
                    p95,
                    prewarm_done,
                    prewarm_total,
                    prewarm_pct,
                );
            }
            prev = now;
        }
    });
}

/*
 * Holder for the process start time so any rate calculations in the overlay
 * can normalize against uptime if needed. Lazy-init on first access.
 */
static PROCESS_START: OnceLock<Instant> = OnceLock::new();

pub fn process_start() -> Instant {
    *PROCESS_START.get_or_init(Instant::now)
}

#[cfg(test)]
mod prewarm_progress_tests {
    use super::*;

    fn progress() -> (u64, u64) {
        (
            COUNTERS.prewarm_done.load(Ordering::Relaxed),
            COUNTERS.prewarm_total.load(Ordering::Relaxed),
        )
    }

    #[test]
    fn batches_add_up_and_cancelled_work_is_given_back() {
        // Two libraries queued back to back: totals add, nothing resets.
        prewarm_add(18_934);
        for _ in 0..1_000 {
            prewarm_mark_done();
        }
        prewarm_add(20_279);
        assert_eq!(progress(), (1_000, 39_213));

        // The second library's batch is cancelled after 279 items.
        for _ in 0..(17_934 + 279) {
            prewarm_mark_done();
        }
        prewarm_forfeit(20_000);
        assert_eq!(progress(), (19_213, 19_213)); // 100%, not stuck

        // Everything finished, so the next batch starts the count fresh.
        prewarm_add(50);
        assert_eq!(progress(), (0, 50));
    }
}
