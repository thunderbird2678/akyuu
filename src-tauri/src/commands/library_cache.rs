use crate::commands::filesystem::{scan_blocking, ImageInfo, ScanResult};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, State};

pub struct LibraryCacheDir(pub PathBuf);

/*
 * Bump whenever LibrarySnapshot's shape changes in a way that would make
 * old cache files misdeserialize. A mismatch is treated as "no cache" and
 * triggers a fresh full scan - no migration, cheaper to rebuild than to
 * write migrators we'll run once.
 */
const SNAPSHOT_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibrarySnapshot {
    version: u32,
    root: String,
    scanned_at: u64,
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

fn snapshot_path(cache_dir: &Path, root: &str) -> PathBuf {
    let mut h = DefaultHasher::new();
    root.hash(&mut h);
    cache_dir.join(format!("{:016x}.json", h.finish()))
}

fn load_snapshot(path: &Path, expected_root: &str) -> Option<LibrarySnapshot> {
    let bytes = fs::read(path).ok()?;
    let snap: LibrarySnapshot = serde_json::from_slice(&bytes).ok()?;
    if snap.version != SNAPSHOT_VERSION || snap.root != expected_root {
        return None;
    }
    Some(snap)
}

fn save_snapshot(path: &Path, snap: &LibrarySnapshot) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let bytes =
        serde_json::to_vec(snap).map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    fs::write(&tmp, &bytes)?;
    fs::rename(&tmp, path)?;
    Ok(())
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
    let snap_path = snapshot_path(&cache_dir, &path);
    crate::thumb_store::register_root(&path);

    if let Some(snap) = load_snapshot(&snap_path, &path) {
        spawn_background_rescan(
            path.clone(),
            snap_path.clone(),
            snap.folders.clone(),
            snap.images.clone(),
            app.clone(),
        );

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

    let snap = LibrarySnapshot {
        version: SNAPSHOT_VERSION,
        root: path.clone(),
        scanned_at: unix_now(),
        folders: result.folders.clone(),
        images: result.images.clone(),
    };
    if let Err(e) = save_snapshot(&snap_path, &snap) {
        eprintln!("library snapshot save failed for {}: {}", path, e);
    }

    Ok(LoadLibraryResult {
        root: path,
        cached: false,
        folders: result.folders,
        images: result.images,
    })
}

fn spawn_background_rescan(
    root: String,
    snap_path: PathBuf,
    cached_folders: Vec<String>,
    cached_images: Vec<ImageInfo>,
    app: AppHandle,
) {
    tauri::async_runtime::spawn(async move {
        let walk_root = root.clone();
        let fresh =
            tauri::async_runtime::spawn_blocking(move || scan_blocking(&walk_root, None)).await;

        let Ok(fresh) = fresh else {
            return;
        };

        let unchanged = fresh.folders == cached_folders && fresh.images == cached_images;
        if unchanged {
            return;
        }

        let new_snap = LibrarySnapshot {
            version: SNAPSHOT_VERSION,
            root: root.clone(),
            scanned_at: unix_now(),
            folders: fresh.folders.clone(),
            images: fresh.images.clone(),
        };
        if let Err(e) = save_snapshot(&snap_path, &new_snap) {
            eprintln!("library snapshot refresh failed for {}: {}", root, e);
        }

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
 * Deletes the on-disk snapshot for this root. Called when the user removes
 * a root from the sidebar - re-adding later should re-scan fresh in case
 * they removed the root precisely because it was stale/broken.
 */
#[tauri::command]
pub fn forget_library(root: String, cache: State<'_, LibraryCacheDir>) {
    crate::thumb_store::forget_root(&root);
    let path = snapshot_path(&cache.0, &root);
    let _ = fs::remove_file(&path);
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
    let snap_path = snapshot_path(&cache.0, &root);
    let walk_root = root.clone();
    let fresh: ScanResult =
        tauri::async_runtime::spawn_blocking(move || scan_blocking(&walk_root, None))
            .await
            .map_err(|e| e.to_string())?;

    let snap = LibrarySnapshot {
        version: SNAPSHOT_VERSION,
        root: root.clone(),
        scanned_at: unix_now(),
        folders: fresh.folders.clone(),
        images: fresh.images.clone(),
    };
    if let Err(e) = save_snapshot(&snap_path, &snap) {
        eprintln!("library snapshot refresh failed for {}: {}", root, e);
    }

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
