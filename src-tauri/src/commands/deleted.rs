use crate::commands::filesystem::{is_supported_format, read_xmp_sidecar, ImageInfo};
use crate::queue::WriteQueue;
use crate::thumb_store;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/*
 * Soft delete. Deleting a photo moves it - with its RAW/JPG sibling and its
 * .xmp sidecar - into a folder of its own inside the library:
 *
 *   <library>/.akyuu/deleted/<id>/
 *       item.json       original folder (relative to the library), time, files
 *       IMG_0001.CR3
 *       IMG_0001.JPG
 *       IMG_0001.xmp
 *
 * Same drive, so every move is a rename: instant, even on exFAT. Files keep
 * their names (the <id> folder is what keeps two deleted IMG_0001s apart),
 * and the sidecar travels along, so ratings and tags come back on restore.
 * item.json makes each folder self-describing: there is no separate index to
 * fall out of step, and the Deleted view is just a listing of these folders.
 * The scanner skips dot-folders, so none of this shows up as live photos.
 *
 * Thumbnail rows move with the photo (thumb_store::rekey_thumb) to the key
 * of the photo's new location, so the Deleted view shows them without a
 * rebuild and a new photo that takes the old name never inherits them.
 *
 * Crash safety. Delete writes item.json first, then moves files; restore
 * moves files back, then removes the folder. Either one interrupted leaves a
 * folder whose files are partly here and partly back in the library, and
 * finishing the move back is the right repair for both. reconcile() does
 * that, and the rest of the cleanup, before every listing.
 *
 * Every operation holds OPS so a listing's reconcile can never mistake an
 * in-flight delete for an interrupted one.
 *
 * Name matching ignores case throughout: exFAT and APFS treat IMG_0001.JPG
 * and img_0001.jpg as the same file. A "photo" in a folder is every image or
 * sidecar sharing a stem, the same grouping the grid uses for RAW+JPG pairs.
 */

const DELETED_DIR: &str = "deleted";
const MANIFEST: &str = "item.json";
const MANIFEST_TMP: &str = "item.json.tmp";
const MANIFEST_VERSION: u32 = 1;

static OPS: Mutex<()> = Mutex::new(());
static ID_COUNTER: AtomicU32 = AtomicU32::new(0);

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    /* Relative to the library root, `/`-separated; "" is the root itself. */
    original_dir: String,
    deleted_at_ms: i64,
    files: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct DeletedRef {
    pub root: String,
    pub id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedFile {
    /* Where the file is now, inside .akyuu/deleted/<id>/. */
    path: String,
    /* Where it came from, and goes back to on restore. */
    original_path: String,
    rating: Option<u8>,
    tags: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedItem {
    root: String,
    id: String,
    original_dir: String,
    deleted_at_ms: i64,
    /* Images only; the sidecar is implied. */
    files: Vec<DeletedFile>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    deleted: Vec<DeletedRef>,
    /* Input paths that are still where they were. */
    failed: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreConflict {
    root: String,
    id: String,
    /* Live files already in the folder under the same name. */
    existing: Vec<String>,
    /* Or: an earlier item of this same restore claims the name. */
    batch_id: Option<String>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Resolution {
    /* The photo in the way moves into Deleted; the restored one takes its place. */
    Replace,
    /* The restored photo gets a " (restored)" suffix. */
    KeepBoth,
    Skip,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreRequest {
    root: String,
    id: String,
    /* None = no conflict expected. One found anyway fails the item, never overwrites. */
    resolution: Option<Resolution>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreFailure {
    id: String,
    error: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    /* Net change to the live library: add these... */
    added: Vec<ImageInfo>,
    /* ...and drop these (photos a Replace moved into Deleted). */
    removed: Vec<String>,
    restored: Vec<String>,
    skipped: Vec<String>,
    failed: Vec<RestoreFailure>,
}

fn lock_ops() -> std::sync::MutexGuard<'static, ()> {
    OPS.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn deleted_root(root: &Path) -> PathBuf {
    thumb_store::store_dir(root).join(DELETED_DIR)
}

fn item_dir(root: &Path, id: &str) -> PathBuf {
    deleted_root(root).join(id)
}

fn rel_dir(root: &Path, dir: &Path) -> Option<String> {
    let rel = dir.strip_prefix(root).ok()?;
    Some(
        rel.components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/"),
    )
}

fn abs_dir(root: &Path, rel: &str) -> PathBuf {
    rel.split('/')
        .filter(|p| !p.is_empty() && *p != "." && *p != "..")
        .fold(root.to_path_buf(), |acc, part| acc.join(part))
}

fn lower_stem(name: &str) -> String {
    Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

fn is_sidecar(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("xmp"))
}

/* Photo-ish files: what a conflict or a Replace is about. Never a .MOV etc. */
fn is_photo_file(path: &Path) -> bool {
    is_supported_format(path) || is_sidecar(path)
}

/* `._foo` AppleDouble companions, .DS_Store and other dot-files are noise. */
fn is_junk(name: &str) -> bool {
    name.starts_with('.')
}

fn file_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/* Photo files in `dir` whose stem matches, ignoring case. */
fn stem_group_in_dir(dir: &Path, stem_lower: &str) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![];
    };
    let mut out: Vec<PathBuf> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| e.path())
        .filter(|p| !is_junk(&file_name(p)) && is_photo_file(p))
        .filter(|p| lower_stem(&file_name(p)) == stem_lower)
        .collect();
    out.sort();
    out
}

/* Everything we might have put in an item folder (not item.json itself). */
fn item_files(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![];
    };
    let mut out: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !is_junk(n) && n != MANIFEST && n != MANIFEST_TMP)
        .collect();
    out.sort();
    out
}

fn read_manifest(dir: &Path) -> Option<Manifest> {
    let text = fs::read_to_string(dir.join(MANIFEST)).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_manifest(dir: &Path, m: &Manifest) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(m).map_err(|e| e.to_string())?;
    let tmp = dir.join(MANIFEST_TMP);
    fs::write(&tmp, json).map_err(|e| format!("write manifest: {e}"))?;
    fs::rename(&tmp, dir.join(MANIFEST)).map_err(|e| format!("write manifest: {e}"))
}

/* A fresh, empty item folder. create_dir (not _all) fails if it exists. */
fn new_item_dir(root: &Path) -> Result<(String, PathBuf), String> {
    let base = deleted_root(root);
    thumb_store::ensure_store_dir(root).map_err(|e| format!("create .akyuu: {e}"))?;
    fs::create_dir_all(&base).map_err(|e| format!("create deleted folder: {e}"))?;
    for _ in 0..64 {
        let n = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
        let id = format!("{}-{:04x}", now_ms(), n & 0xffff);
        let dir = base.join(&id);
        match fs::create_dir(&dir) {
            Ok(()) => return Ok((id, dir)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("create item folder: {e}")),
        }
    }
    Err("couldn't pick a free item id".into())
}

/* Undo the moves done so far: each (from, to) goes back to `from`. */
fn move_back(moved: &[(PathBuf, PathBuf)]) {
    for (from, to) in moved.iter().rev() {
        if let Err(e) = fs::rename(to, from) {
            eprintln!(
                "deleted: couldn't move {} back to {}: {e}",
                to.display(),
                from.display()
            );
        } else {
            thumb_store::rekey_thumb(to, from);
        }
    }
}

/*
 * Move one photo's files (all in the same folder) into a new item folder.
 * All or nothing: on any failure the moved files go back and the folder is
 * removed.
 */
fn delete_group(root: &Path, files: &[PathBuf]) -> Result<DeletedRef, String> {
    let first = files.first().ok_or("nothing to delete")?;
    let dir = first.parent().ok_or("no parent folder")?;
    let original_dir = rel_dir(root, dir).ok_or("photo is outside its library")?;

    let (id, item) = new_item_dir(root)?;
    let manifest = Manifest {
        version: MANIFEST_VERSION,
        original_dir,
        deleted_at_ms: now_ms(),
        files: files.iter().map(|f| file_name(f)).collect(),
    };
    if let Err(e) = write_manifest(&item, &manifest) {
        let _ = fs::remove_dir_all(&item);
        return Err(e);
    }

    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for src in files {
        let dest = item.join(file_name(src));
        if let Err(e) = fs::rename(src, &dest) {
            move_back(&moved);
            let _ = fs::remove_dir_all(&item);
            return Err(format!("move {}: {e}", src.display()));
        }
        thumb_store::rekey_thumb(src, &dest);
        moved.push((src.clone(), dest));
    }

    Ok(DeletedRef {
        root: root.to_string_lossy().into_owned(),
        id,
    })
}

/*
 * Repair one item folder after an interrupted operation (see the module
 * comment). Leaves it either complete with an accurate item.json, or gone.
 */
fn reconcile_item(root: &Path, dir: &Path) {
    let actual = item_files(dir);
    let manifest = read_manifest(dir);

    let Some(mut m) = manifest else {
        if actual.is_empty() {
            let _ = fs::remove_dir_all(dir);
        } else {
            // Files with no record of where they came from: file them under
            // the library root so they stay visible and restorable.
            let deleted_at_ms = fs::metadata(dir)
                .and_then(|md| md.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or_else(now_ms);
            let _ = write_manifest(
                dir,
                &Manifest {
                    version: MANIFEST_VERSION,
                    original_dir: String::new(),
                    deleted_at_ms,
                    files: actual,
                },
            );
        }
        return;
    };

    let actual_set: HashSet<&String> = actual.iter().collect();
    let all_present = m.files.iter().all(|f| actual_set.contains(f));

    if all_present {
        if actual.len() != m.files.len() {
            m.files = actual;
            let _ = write_manifest(dir, &m);
        }
        return;
    }

    if actual.is_empty() {
        // Every file is back in the library (or gone): nothing left to hold.
        let _ = fs::remove_dir_all(dir);
        return;
    }

    // Partly moved: finish moving back whatever doesn't collide.
    let target = abs_dir(root, &m.original_dir);
    let _ = fs::create_dir_all(&target);
    for name in &actual {
        let src = dir.join(name);
        let dest = target.join(name);
        if dest.exists() {
            continue;
        }
        if fs::rename(&src, &dest).is_ok() {
            thumb_store::rekey_thumb(&src, &dest);
        }
    }
    let remaining = item_files(dir);
    if remaining.is_empty() {
        let _ = fs::remove_dir_all(dir);
    } else {
        m.files = remaining;
        let _ = write_manifest(dir, &m);
    }
}

fn reconcile(root: &Path) {
    let Ok(entries) = fs::read_dir(deleted_root(root)) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_junk(&name) || !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        reconcile_item(root, &entry.path());
    }
}

fn list_root(root: &Path) -> Vec<DeletedItem> {
    reconcile(root);
    let Ok(entries) = fs::read_dir(deleted_root(root)) else {
        return vec![];
    };
    let root_str = root.to_string_lossy().into_owned();
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if is_junk(&id) {
            continue;
        }
        let dir = entry.path();
        let Some(m) = read_manifest(&dir) else {
            continue;
        };
        let target = abs_dir(root, &m.original_dir);
        let files: Vec<DeletedFile> = m
            .files
            .iter()
            .map(|name| dir.join(name))
            .filter(|p| is_supported_format(p) && p.is_file())
            .map(|p| {
                let (rating, tags) = read_xmp_sidecar(&p);
                DeletedFile {
                    original_path: target.join(file_name(&p)).to_string_lossy().into_owned(),
                    path: p.to_string_lossy().into_owned(),
                    rating,
                    tags,
                }
            })
            .collect();
        if files.is_empty() {
            continue;
        }
        items.push(DeletedItem {
            root: root_str.clone(),
            id,
            original_dir: target.to_string_lossy().into_owned(),
            deleted_at_ms: m.deleted_at_ms,
            files,
        });
    }
    items.sort_by(|a, b| a.deleted_at_ms.cmp(&b.deleted_at_ms).then(a.id.cmp(&b.id)));
    items
}

struct LoadedItem {
    root: PathBuf,
    id: String,
    dir: PathBuf,
    manifest: Manifest,
}

fn load_item(r: &DeletedRef) -> Result<LoadedItem, String> {
    let root = PathBuf::from(&r.root);
    if r.id.contains(['/', '\\']) || r.id.starts_with('.') {
        return Err("bad item id".into());
    }
    let dir = item_dir(&root, &r.id);
    let manifest = read_manifest(&dir).ok_or("deleted item not found")?;
    Ok(LoadedItem {
        root,
        id: r.id.clone(),
        dir,
        manifest,
    })
}

fn item_stems(m: &Manifest) -> BTreeSet<String> {
    m.files.iter().map(|f| lower_stem(f)).collect()
}

/* Live photo files in the item's original folder that share one of its stems. */
fn live_conflicts(item: &LoadedItem) -> Vec<PathBuf> {
    let target = abs_dir(&item.root, &item.manifest.original_dir);
    item_stems(&item.manifest)
        .iter()
        .flat_map(|stem| stem_group_in_dir(&target, stem))
        .collect()
}

/*
 * Keep-both names: "IMG_0001 (restored).JPG", then "(restored 2)" and up,
 * the first suffix under which none of the item's files collide (ignoring
 * case) with a photo file already in the folder. The suffix goes on every
 * file so a RAW+JPG pair stays a pair.
 */
fn keep_both_names(item: &LoadedItem, target: &Path) -> Result<Vec<String>, String> {
    for n in 1..1000 {
        let suffix = if n == 1 {
            " (restored)".to_string()
        } else {
            format!(" (restored {n})")
        };
        let names: Vec<String> = item
            .manifest
            .files
            .iter()
            .map(|f| {
                let p = Path::new(f);
                let stem = p.file_stem().map(|s| s.to_string_lossy()).unwrap_or_default();
                match p.extension() {
                    Some(ext) => format!("{stem}{suffix}.{}", ext.to_string_lossy()),
                    None => format!("{stem}{suffix}"),
                }
            })
            .collect();
        let clear = names.iter().all(|name| {
            !target.join(name).exists()
                && stem_group_in_dir(target, &lower_stem(name)).is_empty()
        });
        if clear {
            return Ok(names);
        }
    }
    Err("couldn't find a free name".into())
}

/* Accumulates the net live-library change across one restore batch. */
#[derive(Default)]
struct NetChange {
    added: BTreeMap<String, ImageInfo>,
    removed: BTreeSet<String>,
}

impl NetChange {
    fn remove(&mut self, path: String) {
        // Restored earlier in this batch: it was never live to begin with.
        if self.added.remove(&path).is_none() {
            self.removed.insert(path);
        }
    }
    fn add(&mut self, info: ImageInfo) {
        self.added.insert(info.path.clone(), info);
    }
}

fn restore_one(
    item: &LoadedItem,
    resolution: Option<Resolution>,
    net: &mut NetChange,
) -> Result<bool, String> {
    let target = abs_dir(&item.root, &item.manifest.original_dir);
    fs::create_dir_all(&target).map_err(|e| format!("recreate folder: {e}"))?;

    let mut names = item.manifest.files.clone();
    let conflicts = live_conflicts(item);
    if !conflicts.is_empty() {
        match resolution {
            None => return Err("a photo with the same name is already there".into()),
            Some(Resolution::Skip) => return Ok(false),
            Some(Resolution::KeepBoth) => names = keep_both_names(item, &target)?,
            Some(Resolution::Replace) => {
                let mut by_stem: BTreeMap<String, Vec<PathBuf>> = BTreeMap::new();
                for p in conflicts {
                    by_stem.entry(lower_stem(&file_name(&p))).or_default().push(p);
                }
                for group in by_stem.values() {
                    /*
                     * Only a leftover sidecar in the way (no photo): there is
                     * nothing to show in Deleted, so it's removed rather than
                     * parked where no view could ever reach it.
                     */
                    if !group.iter().any(|p| is_supported_format(p)) {
                        for p in group {
                            fs::remove_file(p)
                                .map_err(|e| format!("remove leftover {}: {e}", file_name(p)))?;
                        }
                        continue;
                    }
                    delete_group(&item.root, group)
                        .map_err(|e| format!("move the existing photo aside: {e}"))?;
                    for p in group.iter().filter(|p| is_supported_format(p)) {
                        net.remove(p.to_string_lossy().into_owned());
                    }
                }
            }
        }
    }

    // std::fs::rename silently replaces an existing file on Unix: check first.
    let pairs: Vec<(PathBuf, PathBuf)> = item
        .manifest
        .files
        .iter()
        .zip(&names)
        .map(|(from, to)| (item.dir.join(from), target.join(to)))
        .collect();
    if let Some((_, dest)) = pairs.iter().find(|(_, dest)| dest.exists()) {
        return Err(format!("{} already exists", file_name(dest)));
    }

    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (src, dest) in &pairs {
        if !src.exists() {
            continue;
        }
        if let Err(e) = fs::rename(src, dest) {
            move_back(&moved);
            return Err(format!("move {}: {e}", file_name(src)));
        }
        thumb_store::rekey_thumb(src, dest);
        moved.push((src.clone(), dest.clone()));
    }

    let _ = fs::remove_file(item.dir.join(MANIFEST));
    let _ = fs::remove_dir_all(&item.dir);

    for (_, dest) in moved.iter().filter(|(_, d)| is_supported_format(d)) {
        let (rating, tags) = read_xmp_sidecar(dest);
        net.add(ImageInfo {
            path: dest.to_string_lossy().into_owned(),
            rating,
            tags,
        });
    }
    Ok(true)
}

/*
 * Group requested paths into photos: same folder + same stem (ignoring case),
 * plus that photo's sidecar if it has one.
 */
fn group_for_delete(paths: &[String]) -> Vec<(Vec<String>, Vec<PathBuf>)> {
    let mut groups: BTreeMap<(PathBuf, String), (Vec<String>, BTreeSet<PathBuf>)> = BTreeMap::new();
    for raw in paths {
        let p = PathBuf::from(raw);
        let Some(dir) = p.parent().map(Path::to_path_buf) else {
            continue;
        };
        let stem = lower_stem(&file_name(&p));
        let entry = groups.entry((dir, stem)).or_default();
        entry.0.push(raw.clone());
        entry.1.insert(p);
    }
    groups
        .into_iter()
        .map(|((dir, stem), (inputs, mut files))| {
            for side in stem_group_in_dir(&dir, &stem).into_iter().filter(|p| is_sidecar(p)) {
                files.insert(side);
            }
            (inputs, files.into_iter().collect())
        })
        .collect()
}

#[tauri::command]
pub async fn soft_delete_images(
    queue: tauri::State<'_, WriteQueue>,
    paths: Vec<String>,
) -> Result<DeleteResult, String> {
    queue.flush().await;
    tauri::async_runtime::spawn_blocking(move || {
        let _ops = lock_ops();
        let mut deleted = Vec::new();
        let mut failed = Vec::new();
        for (inputs, files) in group_for_delete(&paths) {
            let Some(root) = files.first().and_then(|f| thumb_store::root_of(f)) else {
                eprintln!("deleted: {:?} isn't in a loaded library", inputs);
                failed.extend(inputs);
                continue;
            };
            match delete_group(&root, &files) {
                Ok(r) => deleted.push(r),
                Err(e) => {
                    eprintln!("deleted: delete {:?} failed: {e}", inputs);
                    failed.extend(inputs);
                }
            }
        }
        DeleteResult { deleted, failed }
    })
    .await
    .map_err(|e| format!("join error: {e}"))
}

#[tauri::command]
pub async fn list_deleted(roots: Vec<String>) -> Result<Vec<DeletedItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _ops = lock_ops();
        roots
            .iter()
            .flat_map(|r| list_root(Path::new(r)))
            .collect()
    })
    .await
    .map_err(|e| format!("join error: {e}"))
}

#[tauri::command]
pub async fn check_restore_conflicts(
    items: Vec<DeletedRef>,
) -> Result<Vec<RestoreConflict>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _ops = lock_ops();
        let mut loaded: Vec<LoadedItem> = items.iter().filter_map(|r| load_item(r).ok()).collect();
        loaded.sort_by(|a, b| {
            a.manifest
                .deleted_at_ms
                .cmp(&b.manifest.deleted_at_ms)
                .then(a.id.cmp(&b.id))
        });
        // (folder, stem) -> the earlier item in this batch restoring there.
        let mut claimed: HashMap<(PathBuf, String), String> = HashMap::new();
        let mut out = Vec::new();
        for item in &loaded {
            let target = abs_dir(&item.root, &item.manifest.original_dir);
            let existing: Vec<String> = live_conflicts(item)
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            let stems = item_stems(&item.manifest);
            let batch_id = stems
                .iter()
                .find_map(|s| claimed.get(&(target.clone(), s.clone())).cloned());
            if !existing.is_empty() || batch_id.is_some() {
                out.push(RestoreConflict {
                    root: item.root.to_string_lossy().into_owned(),
                    id: item.id.clone(),
                    existing: existing.clone(),
                    // A live photo in the way is what the user needs to see first.
                    batch_id: if existing.is_empty() { batch_id } else { None },
                });
            }
            for s in stems {
                claimed.entry((target.clone(), s)).or_insert_with(|| item.id.clone());
            }
        }
        out
    })
    .await
    .map_err(|e| format!("join error: {e}"))
}

#[tauri::command]
pub async fn restore_deleted(
    queue: tauri::State<'_, WriteQueue>,
    requests: Vec<RestoreRequest>,
) -> Result<RestoreResult, String> {
    queue.flush().await;
    tauri::async_runtime::spawn_blocking(move || {
        let _ops = lock_ops();
        let mut net = NetChange::default();
        let mut restored = Vec::new();
        let mut skipped = Vec::new();
        let mut failed = Vec::new();

        let mut loaded: Vec<(LoadedItem, Option<Resolution>)> = Vec::new();
        for req in requests {
            let r = DeletedRef {
                root: req.root,
                id: req.id,
            };
            match load_item(&r) {
                Ok(item) => loaded.push((item, req.resolution)),
                Err(error) => failed.push(RestoreFailure { id: r.id, error }),
            }
        }
        // Oldest deletion first, so in-batch name clashes resolve in a fixed order.
        loaded.sort_by(|(a, _), (b, _)| {
            a.manifest
                .deleted_at_ms
                .cmp(&b.manifest.deleted_at_ms)
                .then(a.id.cmp(&b.id))
        });

        for (item, resolution) in &loaded {
            match restore_one(item, *resolution, &mut net) {
                Ok(true) => restored.push(item.id.clone()),
                Ok(false) => skipped.push(item.id.clone()),
                Err(error) => {
                    eprintln!("deleted: restore {} failed: {error}", item.id);
                    failed.push(RestoreFailure {
                        id: item.id.clone(),
                        error,
                    });
                }
            }
        }

        RestoreResult {
            added: net.added.into_values().collect(),
            removed: net.removed.into_iter().collect(),
            restored,
            skipped,
            failed,
        }
    })
    .await
    .map_err(|e| format!("join error: {e}"))
}

/* Permanently erase deleted items. Returns the ones that couldn't be erased. */
#[tauri::command]
pub async fn purge_deleted(items: Vec<DeletedRef>) -> Result<Vec<DeletedRef>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _ops = lock_ops();
        let mut failed = Vec::new();
        for r in items {
            let Ok(item) = load_item(&r) else {
                // Already gone counts as erased.
                continue;
            };
            for name in item_files(&item.dir) {
                thumb_store::remove_thumb(&item.dir.join(name));
            }
            if let Err(e) = fs::remove_dir_all(&item.dir) {
                eprintln!("deleted: purge {} failed: {e}", item.id);
                failed.push(r);
            }
        }
        failed
    })
    .await
    .map_err(|e| format!("join error: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempLib(PathBuf);
    impl TempLib {
        fn new(name: &str) -> Self {
            let n = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "akyuu-deleted-test-{name}-{}-{n}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(dir.join("2025/01")).unwrap();
            TempLib(dir)
        }
        fn folder(&self) -> PathBuf {
            self.0.join("2025/01")
        }
        fn touch(&self, name: &str, body: &str) -> PathBuf {
            let p = self.folder().join(name);
            fs::write(&p, body).unwrap();
            p
        }
        fn read(&self, name: &str) -> String {
            fs::read_to_string(self.folder().join(name)).unwrap()
        }
        fn items(&self) -> Vec<DeletedItem> {
            list_root(&self.0)
        }
        fn load(&self, r: &DeletedRef) -> LoadedItem {
            load_item(r).unwrap()
        }
    }
    impl Drop for TempLib {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn delete(lib: &TempLib, names: &[&str]) -> DeletedRef {
        let paths: Vec<String> = names
            .iter()
            .map(|n| lib.folder().join(n).to_string_lossy().into_owned())
            .collect();
        let groups = group_for_delete(&paths);
        assert_eq!(groups.len(), 1);
        delete_group(&lib.0, &groups[0].1).unwrap()
    }

    #[test]
    fn delete_moves_pair_and_sidecar_then_restores() {
        let lib = TempLib::new("roundtrip");
        lib.touch("IMG_0001.JPG", "jpg");
        lib.touch("IMG_0001.CR3", "raw");
        lib.touch("IMG_0001.xmp", "<xmp/>");
        lib.touch("IMG_0002.JPG", "other");

        let r = delete(&lib, &["IMG_0001.JPG", "IMG_0001.CR3"]);
        assert!(!lib.folder().join("IMG_0001.JPG").exists());
        assert!(!lib.folder().join("IMG_0001.xmp").exists(), "sidecar travels along");
        assert!(lib.folder().join("IMG_0002.JPG").exists());

        let items = lib.items();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].files.len(), 2, "JPG + CR3 listed, sidecar implied");
        assert!(items[0].files[0].original_path.contains("2025/01/IMG_0001"));

        let mut net = NetChange::default();
        assert!(restore_one(&lib.load(&r), None, &mut net).unwrap());
        assert_eq!(lib.read("IMG_0001.JPG"), "jpg");
        assert_eq!(lib.read("IMG_0001.xmp"), "<xmp/>");
        assert_eq!(net.added.len(), 2);
        assert!(lib.items().is_empty());
        assert!(!item_dir(&lib.0, &r.id).exists());
    }

    #[test]
    fn same_name_deleted_twice_keeps_both() {
        let lib = TempLib::new("twice");
        lib.touch("IMG_0001.JPG", "first");
        let a = delete(&lib, &["IMG_0001.JPG"]);
        lib.touch("IMG_0001.JPG", "second");
        let b = delete(&lib, &["IMG_0001.JPG"]);
        assert_ne!(a.id, b.id);
        assert_eq!(lib.items().len(), 2);
    }

    #[test]
    fn conflict_ignores_case_and_blocks_unresolved_restore() {
        let lib = TempLib::new("case");
        lib.touch("IMG_0001.JPG", "old");
        let r = delete(&lib, &["IMG_0001.JPG"]);
        lib.touch("img_0001.jpg", "new");

        let item = lib.load(&r);
        assert_eq!(live_conflicts(&item).len(), 1);
        let mut net = NetChange::default();
        assert!(restore_one(&item, None, &mut net).is_err(), "never overwrites");
        assert_eq!(lib.read("img_0001.jpg"), "new");
        assert!(item_dir(&lib.0, &r.id).exists());
    }

    #[test]
    fn leftover_sidecar_counts_as_conflict() {
        let lib = TempLib::new("sidecar");
        lib.touch("IMG_0001.JPG", "jpg");
        let r = delete(&lib, &["IMG_0001.JPG"]);
        lib.touch("IMG_0001.xmp", "stray");
        assert_eq!(live_conflicts(&lib.load(&r)).len(), 1);
    }

    #[test]
    fn replace_removes_leftover_sidecar() {
        let lib = TempLib::new("sidecar-replace");
        lib.touch("IMG_0001.JPG", "jpg");
        lib.touch("IMG_0001.xmp", "mine");
        let r = delete(&lib, &["IMG_0001.JPG"]);
        lib.touch("IMG_0001.xmp", "stray");
        let mut net = NetChange::default();
        assert!(restore_one(&lib.load(&r), Some(Resolution::Replace), &mut net).unwrap());
        assert_eq!(lib.read("IMG_0001.xmp"), "mine");
        assert!(lib.items().is_empty());
        assert!(net.removed.is_empty());
    }

    #[test]
    fn non_photo_same_stem_is_not_a_conflict() {
        let lib = TempLib::new("mov");
        lib.touch("IMG_0001.JPG", "jpg");
        let r = delete(&lib, &["IMG_0001.JPG"]);
        lib.touch("IMG_0001.MOV", "video");
        assert!(live_conflicts(&lib.load(&r)).is_empty());
    }

    #[test]
    fn keep_both_suffixes_every_file_of_the_pair() {
        let lib = TempLib::new("keepboth");
        lib.touch("IMG_0001.JPG", "old jpg");
        lib.touch("IMG_0001.CR3", "old raw");
        let r = delete(&lib, &["IMG_0001.JPG", "IMG_0001.CR3"]);
        lib.touch("IMG_0001.JPG", "new jpg");

        let mut net = NetChange::default();
        assert!(restore_one(&lib.load(&r), Some(Resolution::KeepBoth), &mut net).unwrap());
        assert_eq!(lib.read("IMG_0001.JPG"), "new jpg");
        assert_eq!(lib.read("IMG_0001 (restored).JPG"), "old jpg");
        assert_eq!(lib.read("IMG_0001 (restored).CR3"), "old raw");

        // Second keep-both of the same name picks the next suffix.
        let r2 = delete(&lib, &["IMG_0001.JPG"]);
        lib.touch("IMG_0001.JPG", "newest");
        let mut net = NetChange::default();
        restore_one(&lib.load(&r2), Some(Resolution::KeepBoth), &mut net).unwrap();
        // "(restored)" is taken by the earlier restore, so this is "(restored 2)".
        assert_eq!(lib.read("IMG_0001 (restored 2).JPG"), "new jpg");
    }

    #[test]
    fn replace_moves_existing_into_deleted() {
        let lib = TempLib::new("replace");
        lib.touch("IMG_0001.JPG", "old");
        let r = delete(&lib, &["IMG_0001.JPG"]);
        lib.touch("IMG_0001.JPG", "new");
        lib.touch("IMG_0001.xmp", "new sidecar");

        let mut net = NetChange::default();
        assert!(restore_one(&lib.load(&r), Some(Resolution::Replace), &mut net).unwrap());
        assert_eq!(lib.read("IMG_0001.JPG"), "old");
        assert!(!lib.folder().join("IMG_0001.xmp").exists(), "replaced photo's sidecar went with it");

        let items = lib.items();
        assert_eq!(items.len(), 1, "the replaced photo is now in Deleted");
        assert_eq!(fs::read_to_string(&items[0].files[0].path).unwrap(), "new");
        // Same path was live before and after: removed and re-added.
        let p = lib.folder().join("IMG_0001.JPG").to_string_lossy().into_owned();
        assert!(net.removed.contains(&p));
        assert!(net.added.contains_key(&p));
    }

    #[test]
    fn skip_leaves_item_in_deleted() {
        let lib = TempLib::new("skip");
        lib.touch("IMG_0001.JPG", "old");
        let r = delete(&lib, &["IMG_0001.JPG"]);
        lib.touch("IMG_0001.JPG", "new");
        let mut net = NetChange::default();
        assert!(!restore_one(&lib.load(&r), Some(Resolution::Skip), &mut net).unwrap());
        assert_eq!(lib.items().len(), 1);
    }

    #[test]
    fn restore_recreates_removed_folder() {
        let lib = TempLib::new("folder");
        lib.touch("IMG_0001.JPG", "jpg");
        let r = delete(&lib, &["IMG_0001.JPG"]);
        fs::remove_dir_all(lib.folder()).unwrap();
        let mut net = NetChange::default();
        assert!(restore_one(&lib.load(&r), None, &mut net).unwrap());
        assert_eq!(lib.read("IMG_0001.JPG"), "jpg");
    }

    #[test]
    fn reconcile_finishes_interrupted_moves() {
        let lib = TempLib::new("reconcile");
        lib.touch("IMG_0001.JPG", "jpg");
        lib.touch("IMG_0001.CR3", "raw");
        let r = delete(&lib, &["IMG_0001.JPG", "IMG_0001.CR3"]);
        let dir = item_dir(&lib.0, &r.id);

        // Simulate a crash halfway through: the JPG made it back, the RAW didn't.
        fs::rename(dir.join("IMG_0001.JPG"), lib.folder().join("IMG_0001.JPG")).unwrap();
        assert!(lib.items().is_empty(), "reconcile moved the RAW back too");
        assert_eq!(lib.read("IMG_0001.CR3"), "raw");
        assert!(!dir.exists());
    }

    #[test]
    fn reconcile_drops_item_whose_files_never_moved() {
        let lib = TempLib::new("nomove");
        let (_, dir) = new_item_dir(&lib.0).unwrap();
        lib.touch("IMG_0001.JPG", "jpg");
        write_manifest(
            &dir,
            &Manifest {
                version: MANIFEST_VERSION,
                original_dir: "2025/01".into(),
                deleted_at_ms: 1,
                files: vec!["IMG_0001.JPG".into()],
            },
        )
        .unwrap();
        assert!(lib.items().is_empty());
        assert!(!dir.exists());
        assert_eq!(lib.read("IMG_0001.JPG"), "jpg");
    }

    #[test]
    fn reconcile_adopts_files_without_manifest() {
        let lib = TempLib::new("adopt");
        let (_, dir) = new_item_dir(&lib.0).unwrap();
        fs::write(dir.join("IMG_0009.JPG"), "orphan").unwrap();
        let items = lib.items();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].original_dir, lib.0.to_string_lossy());
    }
}
