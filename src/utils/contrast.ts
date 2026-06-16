/*
 * WCAG 2.1 relative luminance + contrast ratio. Nothing fancy, no dependencies,
 * exact numbers from the spec (https://www.w3.org/TR/WCAG21/#dfn-relative-luminance).
 *
 * Why we need this: pywal generates 16 colors from a wallpaper without any
 * guarantee that any single slot contrasts with another. Our theme pipes
 * color4 into accent/primary/ring simultaneously, so one bad slot tanks the
 * whole UI. A tiny runtime picker scores the slots against the card bg and
 * promotes the best contender - see pickBestAccent in this module.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export const hexToRgb = (hex: string): Rgb | null => {
  const cleaned = hex.trim().replace(/^#/, "");
  if (cleaned.length !== 6) return null;
  const n = Number.parseInt(cleaned, 16);
  if (Number.isNaN(n)) return null;
  return {
    r: (n >> 16) & 0xff,
    g: (n >> 8) & 0xff,
    b: n & 0xff,
  };
};

const channelLuminance = (c: number): number => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};

export const relativeLuminance = ({ r, g, b }: Rgb): number =>
  0.2126 * channelLuminance(r) +
  0.7152 * channelLuminance(g) +
  0.0722 * channelLuminance(b);

export const contrastRatio = (a: Rgb, b: Rgb): number => {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [lighter, darker] = la > lb ? [la, lb] : [lb, la];
  return (lighter + 0.05) / (darker + 0.05);
};

/*
 * Chroma proxy: max channel minus min. Not a real perceptual chroma (that'd
 * need OKLCH), but it's monotonic-enough to sort "vividness" among the
 * pywal slots. Pure grays score 0, saturated hues score high. Cheap enough
 * to not justify pulling in a color-space library.
 */
export const chromaApprox = ({ r, g, b }: Rgb): number =>
  Math.max(r, g, b) - Math.min(r, g, b);

/*
 * Slot 0 (near-black) and 8 (near-dark) are always bg/card territory and
 * must never be promoted to accent. Slot 15 (near-white) and 7 (near-white)
 * would win on contrast but look awful as "the interactive color" - we
 * explicitly exclude grayscales via a chroma floor rather than hardcoding
 * slot indices, which stays robust against exotic pywal themes.
 */
const CHROMA_FLOOR = 24;
const WCAG_AA_NORMAL = 4.5;

export interface AccentCandidate {
  hex: string;
  slotIndex: number;
  contrastVsCard: number;
  contrastVsBg: number;
  chroma: number;
  passesAa: boolean;
}

export interface PickBestAccentInput {
  colors: string[];
  cardBg: string;
  pageBg: string;
  fallback: string;
}

export interface PickBestAccentResult {
  accent: string;
  ranking: AccentCandidate[];
  usedFallback: boolean;
}

/*
 * Score every pywal slot against the two backgrounds it'll actually paint
 * against (card + page). Winner is the highest-chroma candidate whose
 * contrast clears AA on BOTH surfaces; if nobody clears both, we fall back
 * to the pywal-provided accent and flag it so the caller can warn. We
 * intentionally don't try to lighten/darken - that shifts hue perceptually
 * and loses the "this is YOUR theme" feel. Better to admit defeat loudly
 * than to smuggle in a color the user didn't pick.
 */
export const pickBestAccent = (
  input: PickBestAccentInput,
): PickBestAccentResult => {
  const card = hexToRgb(input.cardBg);
  const bg = hexToRgb(input.pageBg);
  if (!card || !bg) {
    return { accent: input.fallback, ranking: [], usedFallback: true };
  }

  const ranking: AccentCandidate[] = input.colors
    .map((hex, slotIndex) => {
      const rgb = hexToRgb(hex);
      if (!rgb) return null;
      return {
        hex,
        slotIndex,
        chroma: chromaApprox(rgb),
        contrastVsCard: contrastRatio(rgb, card),
        contrastVsBg: contrastRatio(rgb, bg),
      };
    })
    .filter((c): c is Omit<AccentCandidate, "passesAa"> => c !== null)
    .filter((c) => c.chroma >= CHROMA_FLOOR)
    .map((c) => ({
      ...c,
      passesAa:
        c.contrastVsCard >= WCAG_AA_NORMAL && c.contrastVsBg >= WCAG_AA_NORMAL,
    }))
    .sort((a, b) => {
      if (a.passesAa !== b.passesAa) return a.passesAa ? -1 : 1;
      return b.chroma - a.chroma;
    });

  const winner = ranking.find((c) => c.passesAa);
  if (winner) {
    return { accent: winner.hex, ranking, usedFallback: false };
  }
  return { accent: input.fallback, ranking, usedFallback: true };
};

export interface AuditPair {
  label: string;
  fg: string;
  bg: string;
  ratio: number;
  passesAa: boolean;
}

export const auditContrast = (
  pairs: { label: string; fg: string; bg: string }[],
): AuditPair[] =>
  pairs
    .map(({ label, fg, bg }) => {
      const fgRgb = hexToRgb(fg);
      const bgRgb = hexToRgb(bg);
      if (!fgRgb || !bgRgb) return null;
      const ratio = contrastRatio(fgRgb, bgRgb);
      return {
        label,
        fg,
        bg,
        ratio,
        passesAa: ratio >= WCAG_AA_NORMAL,
      };
    })
    .filter((p): p is AuditPair => p !== null);
