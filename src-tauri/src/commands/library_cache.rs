use crate::commands::filesystem::{scan_blocking, ImageInfo, ScanResult};
use crate::thumb_store;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, State};

/*
 * Local fallback dir for library snapshots (~/Library/Caches/akyuu/
 * library-cache). Snapshots normally live on the photo drive, next to the
 * thumbnail database; this dir is only used for libraries akyuu can't write
 * to, and to migrate snapshots saved by older builds.
 */
pub struct LibraryCacheDir(pub PathBuf);

/*
 * Snapshot of a library scan, so launch can show the library instantly and
 * rescan in the background.
 *
 * Stored at <library>/.akyuu/library.json so it travels with the drive.
 * Paths are relative to the library root with `/` separators (folders: ""
 * is the root itself), so the snapshot is still valid when the drive mounts
 * somewhere else - /Volumes/X9 Pro on a Mac, E:\ on Windows.
 *
 * v1 (older builds) lived in the local cache dir with absolute paths; it is
 * read once, converted, and deleted.
 */
const SNAPSHOT_VERSION: u32 = 2;
const SNAPSHOT_FILE: &str = "library.json";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibrarySnapshot {
    version: u32,
    scanned_at: u64,
    folders: Vec<String>,
    images: Vec<ImageInfo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacySnapshotV1 {
    version: u32,
    root: String,
    folders: Vec<String>,
    images: Vec<ImageInfo>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadLibraryResult {
    pub root: String,
    pub cached: bool,
    pub folders: Vec<String>,
    pub images: Vec<ImageInfo>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ScanRefreshedPayload {
    root: String,
    folders: Vec<String>,
    images: Vec<ImageInfo>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ScanProgressStub {
    folders: usize,
    images: usize,
    path: String,
}

fn drive_snapshot_path(root: &str) -> PathBuf {
    thumb_store::store_dir(Path::new(root)).join(SNAPSHOT_FILE)
}

fn local_snapshot_path(cache_dir: &Path, root: &str) -> PathBuf {
    let mut h = DefaultHasher::new();
    root.hash(&mut h);
    cache_dir.join(format!("{:016x}.json", h.finish()))
}

fn to_relative(root: &Path, path: &str) -> String {
    Path::new(path)
        .strip_prefix(root)
        .map(|rel| {
            rel.components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/")
        })
        .unwrap_or_else(|_| path.to_string())
}

fn to_absolute(root: &Path, rel: &str) -> String {
    rel.split('/')
        .filter(|part| !part.is_empty())
        .fold(root.to_path_buf(), |p, part| p.join(part))
        .to_string_lossy()
        .into_owned()
}

fn snapshot_from_scan(root: &str, scan: &ScanResult) -> LibrarySnapshot {
    let root = Path::new(root);
    LibrarySnapshot {
        version: SNAPSHOT_VERSION,
        scanned_at: unix_now(),
        folders: scan.folders.iter().map(|f| to_relative(root, f)).collect(),
        images: scan
            .images
            .iter()
            .map(|img| ImageInfo {
                path: to_relative(root, &img.path),
                ..img.clone()
            })
            .collect(),
    }
}

fn scan_from_snapshot(root: &str, snap: LibrarySnapshot) -> ScanResult {
    let root = Path::new(root);
    ScanResult {
        folders: snap.folders.iter().map(|f| to_absolute(root, f)).collect(),
        images: snap
            .images
            .into_iter()
            .map(|img| ImageInfo {
                path: to_absolute(root, &img.path),
                ..img
            })
            .collect(),
    }
}

fn read_v2(path: &Path, root: &str) -> Option<ScanResult> {
    let snap: LibrarySnapshot = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (snap.version == SNAPSHOT_VERSION).then(|| scan_from_snapshot(root, snap))
}

/*
 * Drive first, then the local fallback (which may hold a v2 snapshot for a
 * read-only library, or a v1 snapshot from an older build).
 */
fn load_snapshot(cache_dir: &Path, root: &str) -> Option<ScanResult> {
    if let Some(scan) = read_v2(&drive_snapshot_path(root), root) {
        return Some(scan);
    }
    let local = local_snapshot_path(cache_dir, root);
    if let Some(scan) = read_v2(&local, root) {
        return Some(scan);
    }
    let legacy: LegacySnapshotV1 = serde_json::from_slice(&fs::read(&local).ok()?).ok()?;
    (legacy.version == 1 && legacy.root == root).then(|| ScanResult {
        folders: legacy.folders,
        images: legacy.images,
    })
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)
}

/*
 * Save to the drive; once that works, the local copy (fallback or legacy)
 * is redundant and removed. If the drive can't be written, keep a local
 * fallback so the library still opens instantly.
 */
fn save_snapshot(cache_dir: &Path, root: &str, scan: &ScanResult) {
    let bytes = match serde_json::to_vec(&snapshot_from_scan(root, scan)) {
        Ok(b) => b,
        Err(e) => return eprintln!("library snapshot encode failed for {root}: {e}"),
    };
    let local = local_snapshot_path(cache_dir, root);

    let on_drive = thumb_store::ensure_store_dir(Path::new(root))
        .and_then(|_| write_atomic(&drive_snapshot_path(root), &bytes));
    match on_drive {
        Ok(()) => {
            let _ = fs::remove_file(&local);
            // Only succeeds once every library has moved off the laptop.
            let _ = fs::remove_dir(cache_dir);
        }
        Err(e) => {
            eprintln!("library snapshot: can't write to {root} ({e}); keeping it locally");
            let result = fs::create_dir_all(cache_dir).and_then(|_| write_atomic(&local, &bytes));
            if let Err(e) = result {
                eprintln!("library snapshot save failed for {root}: {e}");
            }
        }
    }
}

/// True when the snapshot came from an older build and should be re-saved.
fn needs_migration(cache_dir: &Path, root: &str) -> bool {
    !drive_snapshot_path(root).exists() && local_snapshot_path(cache_dir, root).exists()
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/*
 * Cache-first library load. Fast path returns a persisted scan snapshot
 * immediately (no disk walk, no UI modal) and spawns a silent rescan in the
 * background - if disk reality has drifted from the snapshot we emit
 * scan-refreshed so the frontend can swap the stale slice for fresh data.
 * Slow path behaves exactly like the old scan_library: emit scan-started,
 * walk the tree, emit scan-complete, persist the snapshot for next time.
 *
 * Does NOT bump thumbnails::bump_gen() - multi-root UX adds libraries
 * additively, and a generation bump would cancel in-flight thumb requests
 * for sibling roots still on screen.
 */
#[tauri::command]
pub async fn load_library(
    path: String,
    app: AppHandle,
    cache: State<'_, LibraryCacheDir>,
) -> Result<LoadLibraryResult, String> {
    let cache_dir = cache.0.clone();
    thumb_store::register_root(&path);

    if let Some(snap) = load_snapshot(&cache_dir, &path) {
        // A snapshot from the laptop gets moved onto the drive right away.
        if needs_migration(&cache_dir, &path) {
            save_snapshot(&cache_dir, &path, &snap);
        }
        spawn_background_rescan(path.clone(), cache_dir, snap.clone(), app.clone());

        return Ok(LoadLibraryResult {
            root: path,
            cached: true,
            folders: snap.folders,
            images: snap.images,
        });
    }

    let _ = app.emit(
        "scan-started",
        ScanProgressStub {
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
    save_snapshot(&cache_dir, &path, &result);

    Ok(LoadLibraryResult {
        root: path,
        cached: false,
        folders: result.folders,
        images: result.images,
    })
}

fn spawn_background_rescan(root: String, cache_dir: PathBuf, cached: ScanResult, app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let walk_root = root.clone();
        let fresh =
            tauri::async_runtime::spawn_blocking(move || scan_blocking(&walk_root, None)).await;

        let Ok(fresh) = fresh else {
            return;
        };

        if fresh == cached {
            return;
        }

        save_snapshot(&cache_dir, &root, &fresh);

        let _ = app.emit(
            "scan-refreshed",
            ScanRefreshedPayload {
                root,
                folders: fresh.folders,
                images: fresh.images,
            },
        );
    });
}

/*
 * Deletes the snapshot for this root. Called when the user removes a root
 * from the sidebar - re-adding later should re-scan fresh in case they
 * removed the root precisely because it was stale/broken. The thumbnail
 * database stays (it's keyed by photo, and rebuilding it is expensive).
 */
#[tauri::command]
pub fn forget_library(root: String, cache: State<'_, LibraryCacheDir>) {
    thumb_store::forget_root(&root);
    let _ = fs::remove_file(drive_snapshot_path(&root));
    let _ = fs::remove_file(local_snapshot_path(&cache.0, &root));
}

/*
 * Explicit rescan entry point. Same as the background branch of
 * load_library, but user-initiated and unconditional (doesn't need a cached
 * snapshot to run). Emits scan-refreshed on completion regardless of
 * whether the results changed - the frontend already handles identity-case
 * no-ops via merge preserving existing ImageInfo.
 */
#[tauri::command]
pub async fn refresh_library(
    root: String,
    app: AppHandle,
    cache: State<'_, LibraryCacheDir>,
) -> Result<(), String> {
    let cache_dir = cache.0.clone();
    let walk_root = root.clone();
    let fresh: ScanResult =
        tauri::async_runtime::spawn_blocking(move || scan_blocking(&walk_root, None))
            .await
            .map_err(|e| e.to_string())?;

    save_snapshot(&cache_dir, &root, &fresh);

    let _ = app.emit(
        "scan-refreshed",
        ScanRefreshedPayload {
            root,
            folders: fresh.folders,
            images: fresh.images,
        },
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn img(path: &str, rating: Option<u8>) -> ImageInfo {
        ImageInfo {
            path: path.into(),
            rating,
            tags: vec!["t".into()],
        }
    }

    #[test]
    fn snapshot_moves_with_the_drive() {
        // Saved while mounted at /Volumes/X9 Pro, loaded at E:/X9 elsewhere.
        let scan = ScanResult {
            folders: vec!["/Volumes/X9 Pro/2025".into(), "/Volumes/X9 Pro/2025/Tokyo".into()],
            images: vec![img("/Volumes/X9 Pro/2025/Tokyo/IMG_1.JPG", Some(4))],
        };
        let snap = snapshot_from_scan("/Volumes/X9 Pro/2025", &scan);
        assert_eq!(snap.folders, vec!["", "Tokyo"]);
        assert_eq!(snap.images[0].path, "Tokyo/IMG_1.JPG");
        assert_eq!(snap.images[0].rating, Some(4));

        let moved = scan_from_snapshot("/mnt/x9/2025", snap);
        assert_eq!(moved.folders, vec!["/mnt/x9/2025", "/mnt/x9/2025/Tokyo"]);
        assert_eq!(moved.images[0].path, "/mnt/x9/2025/Tokyo/IMG_1.JPG");
    }

    #[test]
    fn migrates_legacy_local_snapshot_to_the_drive() {
        let base = std::env::temp_dir().join(format!("akyuu-libcache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("lib");
        let cache = base.join("laptop-cache");
        fs::create_dir_all(root.join("Tokyo")).unwrap();
        fs::create_dir_all(&cache).unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let photo = root.join("Tokyo/IMG_1.JPG").to_string_lossy().into_owned();

        // What an older build left in the laptop cache.
        let legacy = serde_json::json!({
            "version": 1, "root": root_s, "scannedAt": 0,
            "folders": [root_s.clone()],
            "images": [{ "path": photo, "rating": 5, "tags": [] }],
        });
        let local = local_snapshot_path(&cache, &root_s);
        fs::write(&local, serde_json::to_vec(&legacy).unwrap()).unwrap();

        let loaded = load_snapshot(&cache, &root_s).unwrap();
        assert_eq!(loaded.images[0].rating, Some(5));
        assert!(needs_migration(&cache, &root_s));

        save_snapshot(&cache, &root_s, &loaded);
        assert!(drive_snapshot_path(&root_s).exists());
        assert!(!local.exists());
        assert!(!cache.exists(), "empty laptop cache dir is removed");
        assert!(!needs_migration(&cache, &root_s));

        let again = load_snapshot(&cache, &root_s).unwrap();
        assert_eq!(again.images[0].path, photo);
        assert_eq!(again.images[0].rating, Some(5));
        let _ = fs::remove_dir_all(&base);
    }
}
