use image::Rgb;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter};

use crate::thumbnails::{
    build_export_preview_jpeg, clear_preview_base_cache, compute_export_dimensions,
    encode_jpeg_with_quality, process_export_image, ExportDecodeMode, ExportDimensions,
    ExportSettings, clamp_border_px,
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFailure {
    pub path: String,
    pub error: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBordersResult {
    pub exported: usize,
    pub failed: Vec<ExportFailure>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    pub current: usize,
    pub total: usize,
    pub path: String,
}

fn parse_hex_color(color: &str) -> Result<Rgb<u8>, String> {
    let hex = color.trim_start_matches('#');
    if hex.len() != 6 {
        return Err(format!("expected #RRGGBB, got {color}"));
    }
    let r = u8::from_str_radix(&hex[0..2], 16).map_err(|e| e.to_string())?;
    let g = u8::from_str_radix(&hex[2..4], 16).map_err(|e| e.to_string())?;
    let b = u8::from_str_radix(&hex[4..6], 16).map_err(|e| e.to_string())?;
    Ok(Rgb([r, g, b]))
}

fn export_settings(
    resolution_pct: u8,
    border_px: u32,
    color: &str,
) -> Result<ExportSettings, String> {
    Ok(ExportSettings {
        resolution_pct: resolution_pct.clamp(25, 100),
        border_px: clamp_border_px(border_px),
        color: parse_hex_color(color)?,
    })
}

fn export_dest_path(dest_dir: &Path, source: &Path) -> PathBuf {
    let stem = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("export");
    let mut candidate = dest_dir.join(format!("{stem}.jpg"));
    let mut n = 1;
    while candidate.exists() {
        candidate = dest_dir.join(format!("{stem}_{n}.jpg"));
        n += 1;
    }
    candidate
}

fn export_one(
    source: &Path,
    dest_dir: &Path,
    settings: &ExportSettings,
    jpeg_quality: u8,
) -> Result<(), String> {
    let img = process_export_image(source, settings, ExportDecodeMode::Export)?;
    let bytes = encode_jpeg_with_quality(&img, jpeg_quality)?;
    let dest = export_dest_path(dest_dir, source);
    std::fs::write(&dest, bytes).map_err(|e| e.to_string())
}

fn export_all(
    app: &AppHandle,
    paths: &[String],
    dest_dir: &str,
    settings: &ExportSettings,
    jpeg_quality: u8,
) -> Result<ExportBordersResult, String> {
    let dest = Path::new(dest_dir);
    if !dest.is_dir() {
        return Err(format!("destination is not a directory: {dest_dir}"));
    }

    let total = paths.len();
    let mut exported = 0;
    let mut failed = Vec::new();

    for (idx, path_str) in paths.iter().enumerate() {
        let source = Path::new(path_str);
        match export_one(source, dest, settings, jpeg_quality) {
            Ok(()) => exported += 1,
            Err(e) => failed.push(ExportFailure {
                path: path_str.clone(),
                error: e,
            }),
        }

        let _ = app.emit(
            "export-progress",
            ExportProgress {
                current: idx + 1,
                total,
                path: path_str.clone(),
            },
        );
    }

    Ok(ExportBordersResult { exported, failed })
}

#[tauri::command]
pub async fn export_with_borders(
    app: AppHandle,
    paths: Vec<String>,
    dest_dir: String,
    resolution_pct: u8,
    jpeg_quality: u8,
    border_px: u32,
    color: String,
) -> Result<ExportBordersResult, String> {
    let settings = export_settings(resolution_pct, border_px, &color)?;
    let quality = jpeg_quality.clamp(1, 100);
    let app_clone = app.clone();
    let paths_clone = paths.clone();

    let join = tauri::async_runtime::spawn_blocking(move || {
        export_all(&app_clone, &paths_clone, &dest_dir, &settings, quality)
    })
    .await
    .map_err(|e| e.to_string())?;

    join
}

#[tauri::command]
pub async fn get_export_preview(
    path: String,
    resolution_pct: u8,
    jpeg_quality: u8,
    border_px: u32,
    color: String,
) -> Result<Vec<u8>, String> {
    let settings = export_settings(resolution_pct, border_px, &color)?;
    let quality = jpeg_quality.clamp(1, 100);

    tauri::async_runtime::spawn_blocking(move || {
        build_export_preview_jpeg(Path::new(&path), &settings, quality)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_export_dimensions(
    path: String,
    resolution_pct: u8,
    border_px: u32,
) -> Result<ExportDimensions, String> {
    let pct = resolution_pct.clamp(25, 100);

    tauri::async_runtime::spawn_blocking(move || {
        compute_export_dimensions(Path::new(&path), pct, clamp_border_px(border_px))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn clear_export_preview_cache() {
    clear_preview_base_cache();
}
