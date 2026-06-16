use std::path::PathBuf;
use std::process::Command;

/*
 * Open Finder focused on the given path's parent, with the file selected.
 * Equivalent to right-click → Reveal in Finder. We could use the Tauri
 * opener plugin but that only opens the file itself (i.e. opens the image
 * in Preview); what the user actually wants here is the folder view with
 * the item highlighted.
 *
 * macOS-only for now. Linux/Windows would need per-DE shims (nautilus
 * --select, explorer /select, etc.); we'll wire those when we actually
 * ship on those platforms. The frontend command is gated by being
 * single-selection only, so users hitting this with N=0 or N>1 never
 * get here.
 */
#[tauri::command]
pub async fn reveal_in_finder(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if !p.exists() {
            return Err(format!("path does not exist: {}", p.display()));
        }

        #[cfg(target_os = "macos")]
        {
            Command::new("open")
                .arg("-R")
                .arg(&p)
                .status()
                .map_err(|e| format!("open -R failed: {e}"))?;
            Ok(())
        }

        #[cfg(not(target_os = "macos"))]
        {
            let _ = p;
            Err("reveal_in_finder only supported on macOS".to_string())
        }
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}
