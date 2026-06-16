mod commands;
mod protocol;
mod queue;
mod raw_embedded;
mod stats;
mod theme_watcher;
mod thumbnails;

use commands::exif::get_exif;
use commands::export::{
    clear_export_preview_cache, export_with_borders, get_export_dimensions, get_export_preview,
};
use commands::filesystem::scan_library;
use commands::library_cache::{forget_library, load_library, refresh_library, LibraryCacheDir};
use commands::metadata::update_image_metadata;
use commands::reveal::reveal_in_finder;
use commands::theme::get_palette;
use commands::thumbnails::{
    cancel_pending_thumbnails, get_thumb_path, get_thumb_stats, prewarm_library,
};
use commands::trash::trash_images;
use queue::WriteQueue;
use std::path::PathBuf;
use thumbnails::ThumbCacheDir;

fn resolve_thumb_cache_dir() -> PathBuf {
    dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("akyuu")
        .join("thumbs")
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
    let thumb_cache_dir = resolve_thumb_cache_dir();
    let library_cache_dir = resolve_library_cache_dir();

    protocol::register(tauri::Builder::default(), thumb_cache_dir.clone())
        .manage(WriteQueue(tx))
        .manage(ThumbCacheDir(thumb_cache_dir))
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
            get_palette,
            trash_images,
            reveal_in_finder,
            get_exif,
            export_with_borders,
            get_export_preview,
            get_export_dimensions,
            clear_export_preview_cache
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
