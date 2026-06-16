use crate::{stats, thumbnails};
use http::Response;
use percent_encoding::percent_decode_str;
use rsraw::{RawImage, ThumbFormat};
use std::path::{Path, PathBuf};

pub fn register<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    cache_dir: PathBuf,
) -> tauri::Builder<R> {
    builder.register_asynchronous_uri_scheme_protocol(
        "swift-img",
        move |_ctx, request, responder| {
            let uri = request.uri();
            let path = decode_path_from_url(uri.path());
            let wants_thumb = query_has_thumb_flag(uri.query());
            let cache_dir = cache_dir.clone();
            let birth_gen = thumbnails::current_gen();

            tauri::async_runtime::spawn(async move {
                let result = if wants_thumb {
                    if let Some(bytes) = thumbnails::try_read_cached(Path::new(&path), &cache_dir) {
                        stats::record_cache_hit();
                        Ok((bytes, "image/jpeg"))
                    } else {
                        let _permit = thumbnails::foreground_semaphore().acquire().await.ok();

                        if thumbnails::current_gen() != birth_gen {
                            Err("cancelled".to_string())
                        } else {
                            let task_path = path.clone();
                            let task_cache = cache_dir.clone();
                            let join = tauri::async_runtime::spawn_blocking(move || {
                                thumbnails::get_or_build_thumbnail(
                                    Path::new(&task_path),
                                    &task_cache,
                                )
                                .map(|bytes| (bytes, "image/jpeg"))
                            })
                            .await;
                            match join {
                                Ok(r) => r,
                                Err(e) => Err(e.to_string()),
                            }
                        }
                    }
                } else {
                    let task_path = path.clone();
                    let join =
                        tauri::async_runtime::spawn_blocking(move || serve_image(&task_path)).await;
                    match join {
                        Ok(r) => r,
                        Err(e) => Err(e.to_string()),
                    }
                };

                let response = match result {
                    Ok((bytes, content_type)) => Response::builder()
                        .header("Content-Type", content_type)
                        .header("Cache-Control", "max-age=3600")
                        .body(bytes)
                        .unwrap(),
                    Err(e) => {
                        if e == "cancelled" {
                            stats::record_cancelled();
                        } else {
                            stats::record_error();
                            eprintln!("[swift-img] ERR path={} err={}", path, e);
                        }
                        Response::builder()
                            .status(if e == "cancelled" { 499 } else { 404 })
                            .header("Cache-Control", "no-store")
                            .body(vec![])
                            .unwrap()
                    }
                };
                responder.respond(response);
            });
        },
    )
}

/*
 * Presence of `?thumb=1` in the query switches the protocol from
 * streaming the original image to serving a cached thumbnail. No-query
 * requests keep the old "serve original" behavior used by the detail
 * view. The bucket size itself is fixed in thumbnails.rs, so the flag
 * is just a mode switch - any truthy value works.
 */
fn query_has_thumb_flag(query: Option<&str>) -> bool {
    let Some(q) = query else {
        return false;
    };
    q.split('&').any(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        k == "thumb" && !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false")
    })
}

fn decode_path_from_url(url_path: &str) -> String {
    let decoded = percent_decode_str(url_path)
        .decode_utf8_lossy()
        .into_owned();

    // Windows paths arrive as /C:/Users/... — strip the leading slash.
    // macOS paths arrive as /Users/... — keep the leading slash.
    #[cfg(target_os = "windows")]
    return decoded.trim_start_matches('/').to_string();

    #[cfg(not(target_os = "windows"))]
    if decoded.starts_with('/') {
        decoded
    } else {
        format!("/{decoded}")
    }
}

fn serve_image(path: &str) -> Result<(Vec<u8>, &'static str), String> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase());

    match ext.as_deref() {
        Some("jpg" | "jpeg") => {
            let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
            Ok((bytes, "image/jpeg"))
        }
        Some("png") => {
            let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
            Ok((bytes, "image/png"))
        }
        _ => extract_raw_thumbnail(path),
    }
}

fn extract_raw_thumbnail(path: &str) -> Result<(Vec<u8>, &'static str), String> {
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    let mut raw = RawImage::open(&data).map_err(|e| e.to_string())?;
    let mut thumbs = raw.extract_thumbs().map_err(|e| e.to_string())?;

    let thumb = thumbs
        .pop()
        .ok_or_else(|| "no embedded thumbnails found".to_string())?;

    let content_type = match thumb.format {
        ThumbFormat::Jpeg => "image/jpeg",
        _ => return Err(format!("unsupported thumbnail format: {:?}", thumb.format)),
    };

    Ok((thumb.data, content_type))
}
