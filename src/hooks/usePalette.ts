import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { auditContrast, pickBestAccent } from "../utils/contrast";

interface Palette {
  background: string;
  foreground: string;
  cursor: string;
  accent: string;
  colors: string[];
  source: "pywal" | "fallback";
}

const AUDIT_ENABLED = import.meta.env.VITE_CONTRAST_AUDIT === "1";

/*
 * Pywal hands us 16 colors with no guarantee of contrast. Before we paint
 * --wal-accent (which cascades to accent/primary/ring - see App.css) we run
 * a picker that scores every slot against the card bg (color8) and page
 * bg. The highest-chroma slot that clears WCAG AA on BOTH wins. If nothing
 * clears, we keep the pywal-provided accent and warn - the user's theme is
 * fundamentally low-contrast and we can't silently fix it without changing
 * the hue the user chose.
 */
const applyPalette = (palette: Palette) => {
  const root = document.documentElement.style;
  root.setProperty("--wal-background", palette.background);
  root.setProperty("--wal-foreground", palette.foreground);
  root.setProperty("--wal-cursor", palette.cursor);
  palette.colors.forEach((hex, i) => {
    root.setProperty(`--wal-color${i}`, hex);
  });

  const pick = pickBestAccent({
    colors: palette.colors,
    cardBg: palette.colors[8] ?? palette.background,
    pageBg: palette.background,
    fallback: palette.accent,
  });
  root.setProperty("--wal-accent", pick.accent);

  if (pick.usedFallback) {
    console.warn(
      "[palette] no slot cleared WCAG AA on both card+page bg; keeping pywal accent. Your theme is fundamentally low-contrast.",
      pick.ranking,
    );
  } else {
    console.info(
      `[palette] accent auto-picked: slot ${pick.ranking.find((c) => c.hex === pick.accent)?.slotIndex} (${pick.accent})`,
    );
  }

  if (AUDIT_ENABLED) {
    const audit = auditContrast([
      {
        label: "accent/card",
        fg: pick.accent,
        bg: palette.colors[8] ?? palette.background,
      },
      { label: "accent/page", fg: pick.accent, bg: palette.background },
      {
        label: "foreground/card",
        fg: palette.foreground,
        bg: palette.colors[8] ?? palette.background,
      },
      {
        label: "foreground/page",
        fg: palette.foreground,
        bg: palette.background,
      },
      {
        label: "muted-fg/card",
        fg: palette.colors[7] ?? palette.foreground,
        bg: palette.colors[8] ?? palette.background,
      },
      {
        label: "muted-fg/muted",
        fg: palette.colors[7] ?? palette.foreground,
        bg: palette.colors[9] ?? palette.background,
      },
    ]);
    console.table(audit);
  }
};

/*
 * Paints pywal colors onto :root as CSS custom properties, then listens for
 * live updates when the user swaps wallpapers/themes. No React state - we
 * mutate the document directly and let Tailwind's theme tokens (which read
 * the --wal-* vars) drive repaint. This avoids an unnecessary re-render of
 * every consumer on every palette update.
 */
export const usePalette = () => {
  useEffect(() => {
    let unlisten: (() => void) | undefined;

    invoke<Palette>("get_palette")
      .then((p) => {
        console.info(`[palette] loaded (source=${p.source})`);
        applyPalette(p);
      })
      .catch((err) => console.error("get_palette failed:", err));

    listen<Palette>("palette-updated", (event) => {
      applyPalette(event.payload);
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch((err) => console.error("palette-updated listen failed:", err));

    return () => {
      unlisten?.();
    };
  }, []);
};
