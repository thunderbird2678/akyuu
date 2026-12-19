use std::path::PathBuf;
use std::process::Command;

/*
 * Show the given file in the OS file manager with the item highlighted.
 * Equivalent to right-click → Reveal in Finder / Show in File Explorer. We
 * don't use the Tauri opener plugin because that opens the file itself (i.e.
 * the image in Preview); the user wants the folder view with the item
 * selected.
 *
 * The command keeps its historical name so the frontend invoke doesn't
 * change, but it now covers macOS, Windows, and Linux (best effort: Linux has
 * no universal "select this file" verb, so we open the parent folder).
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

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            // explorer.exe needs `/select,"<path>"` as ONE argument with the
            // quotes preserved, which std's normal arg escaping would mangle.
            // It also exits non-zero on success, so the status is ignored.
            Command::new("explorer")
                .raw_arg(format!("/select,\"{}\"", p.display()))
                .spawn()
                .map_err(|e| format!("explorer failed: {e}"))?;
            Ok(())
        }

        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            let dir = p.parent().unwrap_or(&p);
            Command::new("xdg-open")
                .arg(dir)
                .spawn()
                .map_err(|e| format!("xdg-open failed: {e}"))?;
            Ok(())
        }
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

/*
 * Open a folder itself in the OS file manager, showing its contents. Used by
 * the sidebar's folder right-click menu: for a folder the user wants to land
 * inside it, not see it highlighted in its parent like reveal_in_finder does.
 */
#[tauri::command]
pub async fn open_in_file_manager(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if !p.is_dir() {
            return Err(format!("not a folder: {}", p.display()));
        }

        #[cfg(target_os = "macos")]
        let program = "open";
        // explorer.exe exits non-zero on success, so spawn and don't wait.
        #[cfg(target_os = "windows")]
        let program = "explorer";
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        let program = "xdg-open";

        Command::new(program)
            .arg(&p)
            .spawn()
            .map_err(|e| format!("{program} failed: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}
