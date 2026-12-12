/**
 * Text size of the whole app (setting "Text": Small, Normal, Large, Extra large; saved in this browser).
 * HTML scales through the CSS variable --ts; text drawn on the chart canvas multiplies its sizes by ui.ts.
 */
export const TEXT_SIZES = { small: 1, normal: 1.15, large: 1.3, xl: 1.5 } as const;
export type TextSize = keyof typeof TEXT_SIZES;
export const TEXT_SIZE_NAMES: Record<TextSize, string> = { small: "Small", normal: "Normal", large: "Large", xl: "Extra large" };

export const ui = { size: "normal" as TextSize, ts: TEXT_SIZES.normal as number };

const KEY = "orderflow.textSize";

export function loadTextSize(): TextSize {
  try {
    const v = localStorage.getItem(KEY);
    if (v && v in TEXT_SIZES) return v as TextSize;
  } catch { /* storage blocked: default */ }
  return "normal";
}

export function setTextSize(size: TextSize) {
  ui.size = size;
  ui.ts = TEXT_SIZES[size];
  document.documentElement.style.setProperty("--ts", String(ui.ts));
  try { localStorage.setItem(KEY, size); } catch { /* not saved, still applied */ }
}

/** Pixels kept free at the top of a pane for its legend line (grows with the text). */
export const legendRoom = () => Math.round(24 * ui.ts);

/** Autoscale with room at the top for the legend (+ `above`) and `below` pixels at the bottom. */
export function withRoom<T extends { priceRange: unknown } | null>(base: T, above = 0, below = 0): T | { priceRange: unknown; margins: { above: number; below: number } } {
  if (!base) return base;
  return { ...base, margins: { above: legendRoom() + above, below } };
}
