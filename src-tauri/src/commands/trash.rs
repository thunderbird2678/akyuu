use std::path::{Path, PathBuf};

/*
 * Move files to the OS trash instead of hard-deleting. User's answer was
 * "treat like Finder: no confirm dialog". Files land in ~/.Trash and are
 * recoverable from there.
 *
 * Partial success is surfaced back to the frontend: the command returns
 * the list of paths that FAILED. Frontend already removed everything
 * optimistically; it re-inserts the failed subset.
 *
 * Sidecar handling: for each image.jpg we also trash image.xmp if it
 * exists. Sidecars are invisible to the user but tracked by our metadata
 * layer; leaving them behind would create ghost metadata that'd
 * repopulate if the user ever moved a different file named image.jpg
 * into the folder. Best-effort: a sidecar-trash failure is logged but
 * doesn't flip the overall per-file success (the image is already gone,
 * the sidecar is just orphan noise).
 *
 * PERF / UX: the `trash` crate defaults to `DeleteMethod::Finder` on
 * macOS, which spawns `osascript` per file, asks Finder to delete via
 * AppleEvents, and plays the trashcan "swoosh" sound for every file.
 * A 50-photo bulk delete fires 50 process spawns + 50 Finder round-trips
 * + 50 queued sound effects that pile up like a malfunctioning car alarm.
 *
 * Switch to `DeleteMethod::NsFileManager` which calls
 * -[NSFileManager trashItemAtURL:] directly: no process spawn, no Finder,
 * no sound. Tradeoff per the crate's docs: the "Put Back" option in
 * Trash's right-click menu may not appear for items trashed this way
 * (a macOS bug, not the crate's). Files still land in ~/.Trash and can
 * be recovered by dragging them out. Acceptable for bulk-delete UX,
 * and the user's "treat like Finder" framing explicitly doesn't ask
 * for Put Back support.
 */

fn sidecar_path(image: &Path) -> PathBuf {
    image.with_extension("xmp")
}

fn build_trash_ctx() -> trash::TrashContext {
    let mut ctx = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        ctx.set_delete_method(DeleteMethod::NsFileManager);
    }
    ctx
}

#[tauri::command]
pub async fn trash_images(paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ctx = build_trash_ctx();
        let mut failed = Vec::new();
        for path in paths {
            let p = PathBuf::from(&path);
            match ctx.delete(&p) {
                Ok(()) => {
                    // Regenerable, so deleted outright rather than trashed.
                    crate::thumb_store::remove_thumb(&p);
                    let sidecar = sidecar_path(&p);
                    if sidecar.exists() {
                        if let Err(e) = ctx.delete(&sidecar) {
                            eprintln!(
                                "trash: sidecar cleanup failed for {}: {}",
                                sidecar.display(),
                                e
                            );
                        }
                    }
                }
                Err(e) => {
                    eprintln!("trash: {} failed: {}", path, e);
                    failed.push(path);
                }
            }
        }
        Ok(failed)
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}
