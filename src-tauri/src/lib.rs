mod commands;
mod protocol;
mod queue;
mod raw_embedded;
mod stats;
mod theme_watcher;
mod thumb_store;
mod thumbnails;

use commands::deleted::{
    check_restore_conflicts, list_deleted, purge_deleted, restore_deleted, soft_delete_images,
};
use commands::exif::get_exif;
use commands::export::{
    clear_export_preview_cache, export_with_borders, get_export_dimensions, get_export_preview,
};
use commands::filesystem::{list_other_files, scan_library};
use commands::library_cache::{forget_library, load_library, refresh_library, LibraryCacheDir};
use commands::metadata::update_image_metadata;
use commands::reveal::{open_in_file_manager, open_with_default_app, reveal_in_finder};
use commands::theme::get_palette;
use commands::thumbnails::{
    cancel_pending_thumbnails, get_readonly_thumb_folders, get_thumb_path, get_thumb_stats,
    migrate_legacy_thumbs, prewarm_library,
};
use queue::WriteQueue;
use std::path::PathBuf;

/*
 * Thumbnails live in a database inside each library (see thumb_store); the
 * only local thumbnail files are drag-icon copies, kept here and cleared on
 * every launch.
 */
fn resolve_drag_icon_dir() -> PathBuf {
    dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("akyuu")
        .join("drag-icons")
}

fn resolve_library_cache_dir() -> PathBuf {
    dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("akyuu")
        .join("library-cache")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let (tx, rx) = tokio::sync::mpsc::channel(256);
    thumb_store::init(resolve_drag_icon_dir());
    let library_cache_dir = resolve_library_cache_dir();

    protocol::register(tauri::Builder::default())
        .manage(WriteQueue(tx))
        .manage(LibraryCacheDir(library_cache_dir))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .setup(|app| {
            stats::init_trace_from_env();
            let _ = stats::process_start();
            stats::spawn_periodic_dumper();
            tauri::async_runtime::spawn(queue::run_writer(rx));
            theme_watcher::spawn(app.handle().clone());
            thumb_store::attach_app(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            scan_library,
            load_library,
            refresh_library,
            forget_library,
            update_image_metadata,
            cancel_pending_thumbnails,
            prewarm_library,
            get_thumb_stats,
            get_thumb_path,
            get_readonly_thumb_folders,
            migrate_legacy_thumbs,
            get_palette,
            soft_delete_images,
            list_deleted,
            check_restore_conflicts,
            restore_deleted,
            purge_deleted,
            reveal_in_finder,
            open_in_file_manager,
            open_with_default_app,
            list_other_files,
            get_exif,
            export_with_borders,
            get_export_preview,
            get_export_dimensions,
            clear_export_preview_cache
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
