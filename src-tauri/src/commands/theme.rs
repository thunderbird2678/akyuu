use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/*
 * Mirrors pywal's colors.json schema on disk. We deliberately don't re-expose
 * every nested field one-for-one to the frontend - the frontend only cares
 * about the final flat palette, so we normalize here.
 */
#[derive(Deserialize)]
struct WalColors {
    special: WalSpecial,
    colors: WalPalette16,
}

#[derive(Deserialize)]
struct WalSpecial {
    background: String,
    foreground: String,
    #[serde(default)]
    cursor: Option<String>,
}

#[derive(Deserialize)]
struct WalPalette16 {
    color0: String,
    color1: String,
    color2: String,
    color3: String,
    color4: String,
    color5: String,
    color6: String,
    color7: String,
    color8: String,
    color9: String,
    color10: String,
    color11: String,
    color12: String,
    color13: String,
    color14: String,
    color15: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Palette {
    pub background: String,
    pub foreground: String,
    pub cursor: String,
    pub accent: String,
    pub colors: [String; 16],
    pub source: PaletteSource,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "lowercase")]
pub enum PaletteSource {
    Pywal,
    Fallback,
}

fn fallback_palette() -> Palette {
    Palette {
        background: "#0a0a0a".into(),
        foreground: "#e5e5e5".into(),
        cursor: "#e5e5e5".into(),
        accent: "#737373".into(),
        colors: [
            "#0a0a0a".into(),
            "#525252".into(),
            "#737373".into(),
            "#a3a3a3".into(),
            "#d4d4d4".into(),
            "#e5e5e5".into(),
            "#f5f5f5".into(),
            "#fafafa".into(),
            "#171717".into(),
            "#262626".into(),
            "#404040".into(),
            "#525252".into(),
            "#737373".into(),
            "#a3a3a3".into(),
            "#d4d4d4".into(),
            "#ffffff".into(),
        ],
        source: PaletteSource::Fallback,
    }
}

/*
 * Pywal writes to $XDG_CACHE_HOME/wal/colors.json if the env var is set,
 * otherwise $HOME/.cache/wal/colors.json - regardless of OS convention.
 * On macOS dirs::cache_dir() returns ~/Library/Caches, which is wrong here:
 * pywal is Unix-centric and doesn't respect macOS cache-dir norms.
 */
pub fn wal_colors_path() -> Option<PathBuf> {
    if let Ok(xdg) = std::env::var("XDG_CACHE_HOME") {
        if !xdg.is_empty() {
            return Some(PathBuf::from(xdg).join("wal").join("colors.json"));
        }
    }
    dirs::home_dir().map(|h| h.join(".cache").join("wal").join("colors.json"))
}

pub fn load_palette() -> Palette {
    let Some(path) = wal_colors_path() else {
        eprintln!("[palette] no wal path resolvable; using fallback");
        return fallback_palette();
    };
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!(
                "[palette] read {} failed: {}; using fallback",
                path.display(),
                e
            );
            return fallback_palette();
        }
    };
    let wal = match serde_json::from_slice::<WalColors>(&bytes) {
        Ok(w) => w,
        Err(e) => {
            eprintln!(
                "[palette] parse {} failed: {}; using fallback",
                path.display(),
                e
            );
            return fallback_palette();
        }
    };
    eprintln!("[palette] loaded from {}", path.display());
    let colors = [
        wal.colors.color0,
        wal.colors.color1,
        wal.colors.color2,
        wal.colors.color3,
        wal.colors.color4.clone(),
        wal.colors.color5,
        wal.colors.color6,
        wal.colors.color7,
        wal.colors.color8,
        wal.colors.color9,
        wal.colors.color10,
        wal.colors.color11,
        wal.colors.color12,
        wal.colors.color13,
        wal.colors.color14,
        wal.colors.color15,
    ];
    Palette {
        background: wal.special.background,
        foreground: wal.special.foreground.clone(),
        cursor: wal.special.cursor.unwrap_or(wal.special.foreground),
        accent: wal.colors.color4,
        colors,
        source: PaletteSource::Pywal,
    }
}

#[tauri::command]
pub fn get_palette() -> Palette {
    load_palette()
}
