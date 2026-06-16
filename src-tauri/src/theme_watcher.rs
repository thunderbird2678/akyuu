use crate::commands::theme::{load_palette, wal_colors_path};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::sync::mpsc::channel;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const DEBOUNCE: Duration = Duration::from_millis(150);

pub fn spawn(app: AppHandle) {
    thread::spawn(move || {
        let Some(colors_path) = wal_colors_path() else {
            return;
        };
        let Some(parent) = colors_path.parent().map(|p| p.to_path_buf()) else {
            return;
        };

        /*
         * We watch the PARENT directory rather than the file itself because
         * pywal typically writes colors.json via a rename-over (atomic write),
         * which some platforms surface as deletion-then-creation of the target
         * file - a file-level watcher can lose track of the inode and go deaf.
         */
        let (tx, rx) = channel::<notify::Result<Event>>();
        let mut watcher: RecommendedWatcher = match notify::recommended_watcher(tx) {
            Ok(w) => w,
            Err(_) => return,
        };
        if std::fs::create_dir_all(&parent).is_err() {
            return;
        }
        if watcher.watch(&parent, RecursiveMode::NonRecursive).is_err() {
            return;
        }

        let mut last_emit = Instant::now() - DEBOUNCE;
        for res in rx {
            let Ok(event) = res else {
                continue;
            };
            let touches_target = event.paths.iter().any(|p| p == &colors_path);
            if !touches_target {
                continue;
            }
            if !matches!(
                event.kind,
                EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
            ) {
                continue;
            }
            if last_emit.elapsed() < DEBOUNCE {
                continue;
            }
            last_emit = Instant::now();
            let palette = load_palette();
            let _ = app.emit("palette-updated", &palette);
        }
    });
}
