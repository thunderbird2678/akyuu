use crate::thumbnails::CACHE_VERSION;
use rusqlite::{params, Connection, ErrorCode, OptionalExtension};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock};
use std::time::SystemTime;
use tauri::{AppHandle, Emitter};
use walkdir::WalkDir;

/*
 * Thumbnail storage: one SQLite database per library root, on the same drive
 * as the photos.
 *
 *   /Volumes/X9 Pro/2025/.akyuu/thumbs.db
 *
 * Why a database and not files: the library lives on an exFAT drive with
 * 512KB allocation blocks, so every file costs at least 512KB no matter how
 * small - 40KB thumbnails as individual files took 37GB for 1.5GB of data
 * (plus a `._` AppleDouble companion per file for macOS's provenance xattr).
 * One database file has no per-thumbnail slack.
 *
 * Why per library root, keyed by path relative to the root: the drive moves
 * between machines and mounts at different places (/Volumes/X9 Pro on a Mac,
 * E:\ on Windows). Relative keys mean the thumbnails still match, so a new
 * machine rebuilds nothing.
 *
 * Freshness: each row records the photo's mtime (ms) and CACHE_VERSION when
 * it was built; a mismatch on either is a miss and the thumbnail is rebuilt.
 *
 * RAW+JPG pairs are one photo in akyuu and the JPG is its face, so only the
 * JPG ever gets a row.
 *
 * Deletion: soft delete moves the row along with the photo (rekey_thumb) to
 * its key under .akyuu/deleted/, which sweeps leave alone; permanent delete
 * removes it (remove_thumb). Every library scan deletes rows whose photo is gone (sweep_orphans) - that
 * covers photos deleted or renamed in Finder.
 *
 * Read-only libraries (can't create/write the database) get no cache: their
 * thumbnails are built in memory on every request and the frontend is told
 * once (thumb-folder-readonly) so it can warn.
 *
 * Migration: the previous layout put one file per photo in a `.thumbs` folder
 * next to it. Lookups adopt from there on a miss, and migrate_legacy copies a
 * whole library into the database and then deletes the `.thumbs` folders.
 */

const STORE_DIR: &str = ".akyuu";
const DB_FILE: &str = "thumbs.db";
const LEGACY_THUMBS_DIR: &str = ".thumbs";
const META_LEGACY_MIGRATED: &str = "legacy_thumbs_migrated";
const MIGRATE_BATCH: usize = 200;

struct LibStore {
    root: PathBuf,
    conn: Mutex<Connection>,
    /* Per-folder .thumbs from the previous layout may still exist. */
    legacy_pending: AtomicBool,
}

impl LibStore {
    fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/* Registered library roots. None = read-only (no cache for that library). */
type Registry = HashMap<PathBuf, Option<Arc<LibStore>>>;

static STORES: OnceLock<RwLock<Registry>> = OnceLock::new();
static DRAG_DIR: OnceLock<PathBuf> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();
static MIGRATING: AtomicBool = AtomicBool::new(false);

fn stores() -> &'static RwLock<Registry> {
    STORES.get_or_init(|| RwLock::new(HashMap::new()))
}

/*
 * `drag_dir` is a scratch dir on the local disk for drag-icon files (the
 * drag plugin needs a real file path). Cleared on every launch.
 */
pub fn init(drag_dir: PathBuf) {
    let _ = fs::remove_dir_all(&drag_dir);
    let _ = DRAG_DIR.set(drag_dir);
}

/// Lets the store emit events (read-only warnings, migration progress).
pub fn attach_app(app: AppHandle) {
    let _ = APP.set(app);
}

fn emit<T: Serialize + Clone>(event: &str, payload: T) {
    if let Some(app) = APP.get() {
        let _ = app.emit(event, payload);
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ReadonlyFolder {
    folder: String,
}

fn warn_readonly(root: &Path, why: &str) {
    eprintln!(
        "[thumb_store] no thumbnail cache for {} ({why}); serving uncached",
        root.display()
    );
    emit(
        "thumb-folder-readonly",
        ReadonlyFolder {
            folder: root.to_string_lossy().into_owned(),
        },
    );
}

/*
 * <library>/.akyuu - akyuu's per-library data folder on the photo drive
 * (thumbnail database, library scan snapshot). Created on demand.
 */
pub fn store_dir(root: &Path) -> PathBuf {
    root.join(STORE_DIR)
}

pub fn ensure_store_dir(root: &Path) -> std::io::Result<PathBuf> {
    let dir = store_dir(root);
    if !dir.is_dir() {
        fs::create_dir_all(&dir)?;
        // A leading dot doesn't hide anything on Windows; the attribute does.
        #[cfg(target_os = "windows")]
        {
            let _ = std::process::Command::new("attrib")
                .arg("+h")
                .arg(&dir)
                .status();
        }
    }
    Ok(dir)
}

fn open_store(root: &Path) -> Result<LibStore, String> {
    let dir = ensure_store_dir(root).map_err(|e| e.to_string())?;

    let conn = Connection::open(dir.join(DB_FILE)).map_err(|e| e.to_string())?;
    /*
     * auto_vacuum must come before the first table is created. TRUNCATE
     * journal (not WAL): no shared-memory file, which is the safest choice
     * on a removable exFAT drive, and the journal file is reused instead of
     * recreated per transaction (each new file would cost a 512KB block and
     * an AppleDouble companion).
     */
    conn.execute_batch(
        "PRAGMA auto_vacuum = INCREMENTAL;
         PRAGMA journal_mode = TRUNCATE;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         CREATE TABLE IF NOT EXISTS thumbs (
             rel TEXT PRIMARY KEY,
             src_mtime_ms INTEGER NOT NULL,
             version INTEGER NOT NULL,
             data BLOB NOT NULL
         );
         CREATE TABLE IF NOT EXISTS meta (
             key TEXT PRIMARY KEY,
             value TEXT NOT NULL
         );",
    )
    .map_err(|e| e.to_string())?;

    // Opening can succeed read-only; a write proves we can actually cache.
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', '1')",
        [],
    )
    .map_err(|e| e.to_string())?;

    let migrated: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            [META_LEGACY_MIGRATED],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    Ok(LibStore {
        root: root.to_path_buf(),
        conn: Mutex::new(conn),
        legacy_pending: AtomicBool::new(migrated.is_none()),
    })
}

/*
 * Called when a library is loaded. Idempotent. A root that doesn't exist
 * (drive unplugged) is skipped silently rather than marked read-only.
 */
pub fn register_root(root: &str) {
    let root = PathBuf::from(root);
    if stores().read().map(|s| s.contains_key(&root)).unwrap_or(false) || !root.is_dir() {
        return;
    }
    let entry = match open_store(&root) {
        Ok(store) => Some(Arc::new(store)),
        Err(e) => {
            warn_readonly(&root, &e);
            None
        }
    };
    if let Ok(mut s) = stores().write() {
        s.entry(root).or_insert(entry);
    }
}

/// Called when a library is removed from akyuu. The database stays on disk.
pub fn forget_root(root: &str) {
    if let Ok(mut s) = stores().write() {
        s.remove(Path::new(root));
    }
}

/* The registered root containing `original`, if any. Roots never overlap. */
fn lookup(original: &Path) -> Option<(PathBuf, Option<Arc<LibStore>>)> {
    let s = stores().read().ok()?;
    s.iter()
        .find(|(root, _)| original.starts_with(root))
        .map(|(root, store)| (root.clone(), store.clone()))
}

/*
 * Path relative to the library root, always with `/` separators, so the same
 * photo has the same key on macOS and Windows.
 */
fn rel_key(root: &Path, original: &Path) -> Option<String> {
    let rel = original.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

fn store_for(original: &Path) -> Option<(Arc<LibStore>, String)> {
    let (root, store) = lookup(original)?;
    Some((store?, rel_key(&root, original)?))
}

/// The loaded library root containing `original`, if any.
pub fn root_of(original: &Path) -> Option<PathBuf> {
    lookup(original).map(|(root, _)| root)
}

/*
 * The photo moved within its library (soft delete / restore): carry its
 * thumbnail row along. A rename keeps the photo's mtime, so the row stays
 * fresh and nothing is rebuilt.
 */
pub fn rekey_thumb(from: &Path, to: &Path) {
    let (Some((store, from_rel)), Some((_, to_rel))) = (store_for(from), store_for(to)) else {
        return;
    };
    let _ = store.conn().execute(
        "UPDATE OR REPLACE thumbs SET rel = ?2 WHERE rel = ?1",
        params![from_rel, to_rel],
    );
}

/// Whether `original` belongs to a currently loaded library.
pub fn is_tracked(original: &Path) -> bool {
    lookup(original).is_some()
}

pub fn is_unwritable(original: &Path) -> bool {
    matches!(lookup(original), Some((_, None)))
}

pub fn unwritable_folders() -> Vec<String> {
    let mut out: Vec<String> = stores()
        .read()
        .map(|s| {
            s.iter()
                .filter(|(_, store)| store.is_none())
                .map(|(root, _)| root.to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

fn mtime(p: &Path) -> Option<SystemTime> {
    fs::metadata(p).and_then(|m| m.modified()).ok()
}

/* exFAT keeps 10ms resolution; ms is exact enough and survives OS hops. */
fn mtime_ms(p: &Path) -> Option<i64> {
    let d = mtime(p)?.duration_since(SystemTime::UNIX_EPOCH).ok()?;
    i64::try_from(d.as_millis()).ok()
}

fn get(store: &LibStore, rel: &str, src_mtime_ms: i64) -> Option<Vec<u8>> {
    store
        .conn()
        .query_row(
            "SELECT data FROM thumbs WHERE rel = ?1 AND src_mtime_ms = ?2 AND version = ?3",
            params![rel, src_mtime_ms, CACHE_VERSION],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
}

fn put(conn: &Connection, rel: &str, src_mtime_ms: i64, bytes: &[u8]) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO thumbs (rel, src_mtime_ms, version, data) VALUES (?1, ?2, ?3, ?4)",
        params![rel, src_mtime_ms, CACHE_VERSION, bytes],
    )
    .map(|_| ())
}

/// Cached bytes for `original` if a fresh thumbnail exists.
pub fn read_fresh(original: &Path) -> Option<Vec<u8>> {
    let (store, rel) = store_for(original)?;
    let src_mtime_ms = mtime_ms(original)?;
    if let Some(bytes) = get(&store, &rel, src_mtime_ms) {
        return Some(bytes);
    }
    if store.legacy_pending.load(Ordering::Relaxed) {
        return adopt_legacy_file(&store, original, &rel, src_mtime_ms);
    }
    None
}

/*
 * Never fails the caller: the thumbnail bytes are already built and get
 * served either way. A read-only database flips the library to uncached
 * (and warns once); anything else is just logged.
 */
pub fn write_thumb(original: &Path, bytes: &[u8]) {
    let Some((store, rel)) = store_for(original) else {
        return;
    };
    let Some(src_mtime_ms) = mtime_ms(original) else {
        return;
    };
    let result = put(&store.conn(), &rel, src_mtime_ms, bytes);
    match result {
        Ok(()) => {}
        Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == ErrorCode::ReadOnly => {
            mark_readonly(&store.root);
        }
        Err(e) => eprintln!("[thumb_store] write {rel} failed: {e}"),
    }
}

fn mark_readonly(root: &Path) {
    let changed = stores()
        .write()
        .map(|mut s| match s.get_mut(root) {
            Some(slot @ Some(_)) => {
                *slot = None;
                true
            }
            _ => false,
        })
        .unwrap_or(false);
    if changed {
        warn_readonly(root, "database is read-only");
    }
}

/// Called when the photo itself is deleted from akyuu.
pub fn remove_thumb(original: &Path) {
    if let Some((store, rel)) = store_for(original) {
        let _ = store
            .conn()
            .execute("DELETE FROM thumbs WHERE rel = ?1", [&rel]);
    }
}

/*
 * The drag plugin needs a real file for the drag icon. Write the thumbnail
 * to the local scratch dir (not the photo drive) under a name that changes
 * with the photo's mtime, so an edited photo never shows a stale icon.
 */
pub fn drag_icon_file(original: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    let dir = DRAG_DIR.get().ok_or("drag dir not initialised")?;
    let mut h = DefaultHasher::new();
    original.hash(&mut h);
    mtime_ms(original).hash(&mut h);
    let path = dir.join(format!("{:016x}.jpg", h.finish()));
    if !path.exists() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        fs::write(&path, bytes).map_err(|e| e.to_string())?;
    }
    Ok(path)
}

/*
 * Delete rows whose photo no longer exists - the "deleted or renamed in
 * Finder" case. Runs at the end of every library scan using the scan's own
 * results. An empty scan is skipped: that's far more likely to be an
 * unreadable drive than a library whose every photo was deleted.
 */
pub fn sweep_orphans<'a>(root: &str, image_paths: impl Iterator<Item = &'a str>) {
    register_root(root);
    let root_path = Path::new(root);
    let Some(Some(store)) = stores().read().ok().and_then(|s| s.get(root_path).cloned()) else {
        return;
    };
    let live: HashSet<String> = image_paths
        .filter_map(|p| rel_key(root_path, Path::new(p)))
        .collect();
    if live.is_empty() {
        return;
    }

    let conn = store.conn();
    let result = (|| -> rusqlite::Result<usize> {
        let stored: Vec<String> = conn
            .prepare("SELECT rel FROM thumbs")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        // Rows under .akyuu/ belong to soft-deleted photos, which scans never see.
        let akyuu_prefix = format!("{STORE_DIR}/");
        let orphans: Vec<&String> = stored
            .iter()
            .filter(|r| !live.contains(*r) && !r.starts_with(&akyuu_prefix))
            .collect();
        if orphans.is_empty() {
            return Ok(0);
        }
        let tx = conn.unchecked_transaction()?;
        for rel in &orphans {
            tx.execute("DELETE FROM thumbs WHERE rel = ?1", [rel])?;
        }
        tx.commit()?;
        // Hand the freed pages back to the filesystem.
        conn.execute_batch("PRAGMA incremental_vacuum;")?;
        Ok(orphans.len())
    })();
    match result {
        Ok(0) => {}
        Ok(n) => eprintln!("[thumb_store] swept {n} orphaned thumbnails in {root}"),
        Err(e) => eprintln!("[thumb_store] sweep {root} failed: {e}"),
    }
}

/*
 * Previous layout: <photo dir>/.thumbs/IMG_0001_thumb.JPG (non-JPEG sources
 * got _thumb.jpg). Only used to find files to migrate.
 */
fn legacy_thumb_file(original: &Path) -> Option<PathBuf> {
    let stem = original.file_stem()?;
    let ext = original.extension().unwrap_or_default();
    let is_jpeg = ext.eq_ignore_ascii_case("jpg") || ext.eq_ignore_ascii_case("jpeg");
    let mut name: OsString = stem.to_os_string();
    name.push("_thumb.");
    name.push(if is_jpeg { ext } else { "jpg".as_ref() });
    Some(original.parent()?.join(LEGACY_THUMBS_DIR).join(name))
}

/* A legacy file counts only if it's at least as new as the photo. */
fn read_legacy_fresh(original: &Path) -> Option<(PathBuf, Vec<u8>)> {
    let file = legacy_thumb_file(original)?;
    let (orig, thumb) = (mtime(original)?, mtime(&file)?);
    if orig > thumb {
        return None;
    }
    Some((file.clone(), fs::read(&file).ok()?))
}

fn adopt_legacy_file(
    store: &LibStore,
    original: &Path,
    rel: &str,
    src_mtime_ms: i64,
) -> Option<Vec<u8>> {
    let (file, bytes) = read_legacy_fresh(original)?;
    if put(&store.conn(), rel, src_mtime_ms, &bytes).is_ok() {
        let _ = fs::remove_file(&file);
    }
    Some(bytes)
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct MigrateProgress {
    done: usize,
    total: usize,
}

#[derive(Serialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MigrateComplete {
    moved: usize,
    failed: usize,
}

/*
 * Move a library's per-folder .thumbs files into its database, then delete
 * the .thumbs folders (including the `._` AppleDouble junk exFAT grew next
 * to every file). `paths` are photo faces (JPGs) across all loaded
 * libraries; only libraries still pending migration are touched. If any
 * insert fails, that library's .thumbs folders are kept and the next launch
 * retries.
 */
fn migrate_sync(paths: &[String]) -> MigrateComplete {
    let pending: Vec<Arc<LibStore>> = stores()
        .read()
        .map(|s| {
            s.values()
                .flatten()
                .filter(|st| st.legacy_pending.load(Ordering::Relaxed))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    let mut result = MigrateComplete::default();
    if pending.is_empty() {
        return result;
    }

    let total = paths.len();
    for store in &pending {
        let mut failed = 0;
        let mut batch: Vec<(String, i64, Vec<u8>)> = Vec::with_capacity(MIGRATE_BATCH);
        let flush = |batch: &mut Vec<(String, i64, Vec<u8>)>| -> rusqlite::Result<()> {
            if batch.is_empty() {
                return Ok(());
            }
            let conn = store.conn();
            let tx = conn.unchecked_transaction()?;
            for (rel, m, bytes) in batch.iter() {
                put(&tx, rel, *m, bytes)?;
            }
            tx.commit()?;
            batch.clear();
            Ok(())
        };

        for (i, p) in paths.iter().enumerate() {
            let original = Path::new(p);
            let Some(rel) = rel_key(&store.root, original) else {
                continue;
            };
            let (Some(m), Some((_, bytes))) = (mtime_ms(original), read_legacy_fresh(original))
            else {
                continue;
            };
            if get(store, &rel, m).is_none() {
                batch.push((rel, m, bytes));
                result.moved += 1;
            }
            if batch.len() >= MIGRATE_BATCH {
                if let Err(e) = flush(&mut batch) {
                    eprintln!("[thumb_store] migrate batch failed: {e}");
                    failed += batch.len();
                    batch.clear();
                }
            }
            if i % 250 == 0 {
                emit("thumb-migrate-progress", MigrateProgress { done: i, total });
            }
        }
        if let Err(e) = flush(&mut batch) {
            eprintln!("[thumb_store] migrate batch failed: {e}");
            failed += batch.len();
        }

        if failed == 0 {
            remove_legacy_dirs(&store.root);
            let _ = store.conn().execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, '1')",
                [META_LEGACY_MIGRATED],
            );
            store.legacy_pending.store(false, Ordering::Relaxed);
        }
        result.failed += failed;
    }
    emit("thumb-migrate-progress", MigrateProgress { done: total, total });
    result
}

/*
 * Delete the old `.thumbs` folders - only folders named exactly that, the
 * layout akyuu itself created - gently. A plain remove_dir_all of ~76k files
 * (thumbs + their `._` AppleDouble companions) wedged macOS's FSKit exFAT
 * driver outright: the whole drive stopped answering until force-unmounted.
 * So: real files first (the driver drops each one's `._` companion itself,
 * and unlinking a `._` it's already removing is the likeliest trigger), then
 * whatever `._`/tmp stragglers remain, pausing between small batches so the
 * driver never has a deep queue. Slow (a few minutes for a big library) but
 * it runs in the background and the thumbnails are already in the db.
 */
const DELETE_BATCH: usize = 50;
const DELETE_PAUSE: std::time::Duration = std::time::Duration::from_millis(25);

fn remove_legacy_dirs(root: &Path) {
    // Find .thumbs folders without descending into them (or into .akyuu).
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut walk = WalkDir::new(root).into_iter();
    while let Some(entry) = walk.next() {
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_dir() {
            continue;
        }
        if entry.file_name() == LEGACY_THUMBS_DIR {
            dirs.push(entry.into_path());
            walk.skip_current_dir();
        } else if entry.file_name() == STORE_DIR {
            walk.skip_current_dir();
        }
    }

    let mut deleted = 0usize;
    let mut pace = || {
        deleted += 1;
        if deleted % DELETE_BATCH == 0 {
            std::thread::sleep(DELETE_PAUSE);
        }
    };
    for dir in dirs {
        let list = |dir: &Path| -> Vec<PathBuf> {
            fs::read_dir(dir)
                .map(|rd| rd.flatten().map(|e| e.path()).collect())
                .unwrap_or_default()
        };
        let is_appledouble = |p: &Path| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("._"))
        };
        for file in list(&dir).iter().filter(|p| !is_appledouble(p)) {
            let _ = fs::remove_file(file);
            pace();
        }
        for file in list(&dir) {
            let _ = fs::remove_file(&file);
            pace();
        }
        if let Err(e) = fs::remove_dir(&dir) {
            eprintln!("[thumb_store] removing {} failed: {e}", dir.display());
        }
    }
}

pub fn migrate_legacy(paths: Vec<String>) {
    if MIGRATING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let result = migrate_sync(&paths);
        MIGRATING.store(false, Ordering::SeqCst);
        emit("thumb-migrate-complete", result);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "akyuu-thumb-store-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn keys_are_relative_with_forward_slashes() {
        assert_eq!(
            rel_key(Path::new("/v/2025"), Path::new("/v/2025/Tokyo/IMG_1.JPG")).as_deref(),
            Some("Tokyo/IMG_1.JPG")
        );
        assert_eq!(rel_key(Path::new("/v/2025"), Path::new("/v/2026/a.jpg")), None);
    }

    #[test]
    fn roundtrip_staleness_delete_sweep_and_migration() {
        let root = scratch("lib");
        let folder = root.join("Tokyo");
        fs::create_dir_all(&folder).unwrap();
        let a = folder.join("IMG_0001.JPG");
        let b = folder.join("IMG_0002.JPG");
        fs::write(&a, b"a").unwrap();
        fs::write(&b, b"b").unwrap();

        // Legacy per-folder file for `a`, plus exFAT-style junk next to it.
        std::thread::sleep(Duration::from_millis(20));
        let legacy = legacy_thumb_file(&a).unwrap();
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, b"legacy-a").unwrap();
        fs::write(legacy.with_file_name("._IMG_0001_thumb.JPG"), b"junk").unwrap();

        register_root(&s(&root));
        assert!(root.join(STORE_DIR).join(DB_FILE).exists());

        // Bulk migration moves it into the db and removes .thumbs entirely.
        let result = migrate_sync(&[s(&a), s(&b)]);
        assert_eq!(result, MigrateComplete { moved: 1, failed: 0 });
        assert!(!folder.join(LEGACY_THUMBS_DIR).exists());
        assert_eq!(read_fresh(&a).unwrap(), b"legacy-a");

        // Write + read; editing the photo makes it stale.
        write_thumb(&b, b"thumb-b");
        assert_eq!(read_fresh(&b).unwrap(), b"thumb-b");
        std::thread::sleep(Duration::from_millis(20));
        fs::write(&b, b"edited").unwrap();
        assert!(read_fresh(&b).is_none());
        write_thumb(&b, b"thumb-b2");
        assert_eq!(read_fresh(&b).unwrap(), b"thumb-b2");

        // Deleting through akyuu drops the row.
        remove_thumb(&b);
        assert!(read_fresh(&b).is_none());

        // A photo deleted behind our back is swept on the next scan.
        write_thumb(&b, b"thumb-b3");
        fs::remove_file(&a).unwrap();
        sweep_orphans(&s(&root), std::iter::once(s(&b).as_str()));
        let count: i64 = lookup(&b)
            .unwrap()
            .1
            .unwrap()
            .conn()
            .query_row("SELECT count(*) FROM thumbs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);

        forget_root(&s(&root));
        assert!(read_fresh(&b).is_none());
    }
}
