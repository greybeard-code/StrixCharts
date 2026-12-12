/**
 * Footprint chart: a Lightweight Charts custom series that draws every candle as bid x ask volume per price row.
 *
 * How it stays readable at every zoom level (decided per frame from the candle width and row height):
 *   - candles narrower than ~7 px          -> plain candles
 *   - medium width                         -> "bid/ask bars": per row, sell volume as a bar to the left,
 *                                             buy volume to the right (a mini volume profile per candle)
 *   - wide enough for text (~52-70 px)     -> bars cross-fade into numbers ("bid x ask"), text size follows zoom
 * With Row = Auto the price row size is picked from "nice" multiples of the tick so rows stay a comfortable
 * height; it changes as you zoom (new data is fetched, the old rows are drawn until it arrives).
 *
 * Imbalances are diagonal: ask (buy) volume at a row vs bid (sell) volume one row lower, and bid volume at a
 * row vs ask volume one row higher. The point of control (row with the most volume) is outlined in amber.
 */
import { ui } from "./ui";
import {
  customSeriesDefaultOptions,
  type CustomData, type CustomSeriesOptions, type CustomSeriesPricePlotValues, type CustomSeriesWhitespaceData,
  type IChartApi, type ICustomSeriesPaneRenderer, type ICustomSeriesPaneView, type ISeriesApi,
  type PaneRendererCustomData, type PriceToCoordinateConverter, type SeriesPartialOptions, type Time, type UTCTimestamp,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import { getFootprint, type FootprintChunk } from "./api";
import { historyEnd, type Engine } from "./engine";

// ------------------------------------------------------------------ data
export interface FPBar extends CustomData<Time> {
  open: number; high: number; low: number; close: number;
}

/** One candle's footprint, dense from row r0 upwards. b = ask/buy volume, s = bid/sell volume. */
export interface FPCandle {
  r0: number;
  b: Float64Array;
  s: Float64Array;
  poc: number;      // index (into b/s) of the point of control
  maxSide: number;  // largest single bid or ask value in the candle (scales colours/bars)
}

interface RowSet { cells: Map<number, FPCandle>; chunks: Set<number>; pending: Set<number>; error?: string; tries?: number }

const ROW_MULTIPLIERS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 50000, 100000];
const CHUNK_BARS = 240;

export interface FootprintContext { symbol: string; start: string; end: string; tf: string; tfSeconds: number; tick: number }

export class FootprintController {
  ctx: FootprintContext | null = null;
  rowSetting: "auto" | number = "auto";
  imbalanceRatio = 3;
  /** Row size currently wanted (resolved from Auto or the manual setting). */
  row = 0;
  private sets = new Map<number, RowSet>();
  private lastDrawnRow = 0;
  private generation = 0;
  private series: ISeriesApi<"Custom", Time, FPBar | CustomSeriesWhitespaceData<Time>, FootprintOptions, SeriesPartialOptions<FootprintOptions>> | null = null;
  private times: number[] = [];
  private redrawVersion = 0;
  private fetchTimer: number | undefined;

  constructor(private chart: IChartApi, private onStatus: (msg: string, error?: boolean) => void) {}

  attach(series: FootprintController["series"]) { this.series = series; }

  /** Candle time (UTC seconds) for the chart's bar index. */
  timeAt(index: number): number { return this.times[index]; }

  setContext(ctx: FootprintContext, times: number[]) {
    const same = this.ctx && JSON.stringify(this.ctx) === JSON.stringify(ctx);
    this.times = times;
    if (same) return;
    this.ctx = ctx;
    this.sets.clear();
    this.generation++;
    this.row = this.rowSetting === "auto" ? 0 : this.rowSetting;
    this.lastDrawnRow = 0;
  }

  private live: Engine | null = null;

  /** Replay / live: candles from the engine's base on come from the engine, earlier days from the server. */
  setLive(e: Engine | null) {
    this.live = e;
    this.sets.clear();
    this.generation++;
    this.lastDrawnRow = 0;
  }

  setRowSetting(v: "auto" | number) {
    this.rowSetting = v;
    if (v !== "auto") this.useRow(v);
    else this.row = 0; // re-pick on next frame
    this.redraw();
  }

  setImbalance(ratio: number) { this.imbalanceRatio = ratio; this.redraw(); }

  /** Height (px) of the footprint rows last drawn: room the price axis keeps above and below. */
  lastRowPx = 0;
  /** redraws asked for in a row while the row height settles (see the renderer) */
  settle = 0;
  redraw() { this.series?.applyOptions({ version: ++this.redrawVersion }); }

  /** Called by the renderer every frame: pick the row size for the current zoom (Auto mode). */
  chooseRow(pxPerPrice: number, barSpacing: number) {
    if (!this.ctx || this.rowSetting !== "auto" || pxPerPrice <= 0) return;
    const numbers = barSpacing >= 45 * ui.ts;
    const target = numbers ? 15 * ui.ts : 5; // taller rows when numbers are about to show (larger with larger text)
    if (this.row > 0) {
      const px = this.row * pxPerPrice;
      const wasNumbers = this.lastTarget > 5;
      if (px >= target * 0.55 && px <= target * 1.9 && wasNumbers === numbers) return;
    }
    this.lastTarget = target;
    const tick = this.ctx.tick;
    let pick = ROW_MULTIPLIERS[ROW_MULTIPLIERS.length - 1] * tick;
    for (const m of ROW_MULTIPLIERS) {
      if (m * tick * pxPerPrice >= target) { pick = m * tick; break; }
    }
    pick = roundRow(pick, tick);
    if (pick !== this.row) {
      // leave the draw call before touching state that triggers fetches/redraws
      setTimeout(() => this.useRow(pick), 0);
      this.row = pick;
    }
  }
  private lastTarget = 0;

  /** Called whenever the row size in use changes (to show it in the toolbar). */
  onRowChange: (row: number) => void = () => {};

  private useRow(row: number) {
    this.row = row;
    this.onRowChange(row);
    this.scheduleFetch(0);
  }

  /** Footprint for a candle: the wanted row size if loaded, else the last row size that was drawn. */
  cellsFor(time: number): { row: number; fp: FPCandle } | undefined {
    if (this.live && time >= this.live.base) {
      if (!this.ctx || this.row <= 0) return undefined;
      const fp = this.live.footprint(time, this.ctx.tfSeconds, this.row);
      return fp && { row: this.row, fp };
    }
    const want = this.sets.get(this.row)?.cells.get(time);
    if (want) { this.lastDrawnRow = this.row; return { row: this.row, fp: want }; }
    if (this.lastDrawnRow && this.lastDrawnRow !== this.row) {
      const old = this.sets.get(this.lastDrawnRow)?.cells.get(time);
      if (old) return { row: this.lastDrawnRow, fp: old };
    }
    return undefined;
  }

  /** Bid/ask at a price inside a candle (for the legend). */
  cellAt(time: number, price: number) {
    const hit = this.cellsFor(time);
    if (!hit) return undefined;
    const r = Math.floor(price / hit.row + 1e-9);
    const k = r - hit.fp.r0;
    if (k < 0 || k >= hit.fp.b.length) return { row: hit.row, price: r * hit.row, b: 0, s: 0 };
    return { row: hit.row, price: r * hit.row, b: hit.fp.b[k], s: hit.fp.s[k] };
  }

  /** Visible range changed: fetch footprints for what's on screen (debounced). */
  scheduleFetch(delay = 120) {
    clearTimeout(this.fetchTimer);
    this.fetchTimer = window.setTimeout(() => this.fetchVisible(), delay);
  }

  private async fetchVisible() {
    const ctx = this.ctx;
    if (!ctx || !this.series || this.row <= 0 || this.times.length === 0) return;
    if (this.chart.timeScale().options().barSpacing < 7) return; // plain candles: nothing to fetch
    const lr = this.chart.timeScale().getVisibleLogicalRange();
    if (!lr) return;
    const n = this.times.length;
    const span = lr.to - lr.from;
    const i0 = Math.max(0, Math.floor(lr.from - span * 0.5));
    const i1 = Math.min(n - 1, Math.ceil(lr.to + span * 0.5));
    if (i1 < i0) return;
    const chunkSec = ctx.tfSeconds * CHUNK_BARS;
    const c0 = Math.floor(this.times[i0] / chunkSec), c1 = Math.floor(this.times[i1] / chunkSec);

    const row = this.row;
    const gen = this.generation;
    let set = this.sets.get(row);
    if (!set) { set = { cells: new Map(), chunks: new Set(), pending: new Set() }; this.sets.set(row, set); }
    if (set.error) return;
    for (let c = c0; c <= c1; c++) {
      if (set.chunks.has(c) || set.pending.has(c)) continue;
      const to = Math.min((c + 1) * chunkSec, this.live?.base ?? Infinity); // never ask past the engine's base
      if (to <= c * chunkSec) continue;
      set.pending.add(c);
      let chunk;
      try {
        chunk = await getFootprint(ctx.symbol, ctx.start, historyEnd(ctx.end, this.live), ctx.tf, row, c * chunkSec, to);
      } catch (e) {
        if (gen !== this.generation) return;
        // tried again on the next scroll or update; said only if it keeps failing
        set.tries = (set.tries ?? 0) + 1;
        if (set.tries >= 3) { set.error = (e as Error).message; this.onStatus(`Footprints could not be loaded (${set.error})`, true); }
        return;
      } finally {
        set.pending.delete(c);
      }
      if (gen !== this.generation) return;
      addChunk(set, chunk);
      set.chunks.add(c);
      set.tries = 0;
      this.redraw(); // (outside the download's error handling: a drawing failure is reported as one, not as a download)
    }
  }
}

function roundRow(row: number, tick: number) {
  const dec = Math.max(0, -Math.floor(Math.log10(tick) + 1e-9));
  return Number(row.toFixed(dec));
}

function addChunk(set: RowSet, ch: FootprintChunk) {
  for (let i = 0; i < ch.t.length; i++) {
    const a = ch.off[i], z = ch.off[i + 1];
    if (z <= a) continue;
    const r0 = ch.r[a], r1 = ch.r[z - 1];
    const len = r1 - r0 + 1;
    const b = new Float64Array(len), s = new Float64Array(len);
    for (let j = a; j < z; j++) { b[ch.r[j] - r0] = ch.b[j]; s[ch.r[j] - r0] = ch.s[j]; }
    let poc = 0, best = -1, maxSide = 0;
    for (let k = 0; k < len; k++) {
      const tot = b[k] + s[k];
      if (tot > best) { best = tot; poc = k; }
      if (b[k] > maxSide) maxSide = b[k];
      if (s[k] > maxSide) maxSide = s[k];
    }
    set.cells.set(ch.t[i], { r0, b, s, poc, maxSide });
  }
}

// ------------------------------------------------------------------ series view + renderer
export interface FootprintOptions extends CustomSeriesOptions {
  upColor: string;
  downColor: string;
  version: number;
}

const COL = {
  up: "#26a69a",
  down: "#ef5350",
  buy: [38, 166, 154] as const,
  sell: [239, 83, 80] as const,
  buyImb: "#2fe0b9",
  sellImb: "#ff6b68",
  poc: "#e3b341",
  text: "#e6edf3",
  textDim: "#59626e",
};
const rgba = (c: readonly number[], a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;
const smooth = (x: number, a: number, b: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function fmtCell(v: number): string {
  if (v === 0) return "0";
  if (v >= 10000) return (v / 1000).toFixed(0) + "K";
  if (v >= 1000) return (v / 1000).toFixed(1) + "K";
  if (v >= 100) return v.toFixed(0);
  if (v >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

export class FootprintSeriesView implements ICustomSeriesPaneView<Time, FPBar, FootprintOptions> {
  private data: PaneRendererCustomData<Time, FPBar> | null = null;
  private options: FootprintOptions | null = null;
  constructor(private ctrl: FootprintController) {}

  renderer(): ICustomSeriesPaneRenderer {
    return { draw: (target, p2c) => this.draw(target, p2c) };
  }
  update(data: PaneRendererCustomData<Time, FPBar>, options: FootprintOptions) {
    this.data = data;
    this.options = options;
  }
  priceValueBuilder(d: FPBar): CustomSeriesPricePlotValues { return [d.low, d.high, d.close]; }
  isWhitespace(d: FPBar | CustomSeriesWhitespaceData<Time>): d is CustomSeriesWhitespaceData<Time> {
    return (d as FPBar).close === undefined;
  }
  defaultOptions(): FootprintOptions {
    return { ...customSeriesDefaultOptions, upColor: COL.up, downColor: COL.down, version: 0 };
  }

  private draw(target: CanvasRenderingTarget2D, p2c: PriceToCoordinateConverter) {
    const data = this.data, opt = this.options;
    if (!data || !opt || !data.visibleRange || data.bars.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const W = data.barSpacing;
      const H = mediaSize.height;
      const ref = data.bars[data.visibleRange!.from]?.originalData.close ?? data.bars[0].originalData.close;
      // coordinates are rounded to whole pixels, so measure the scale over a wide (1%) price span
      const span = Math.abs(ref) * 0.01 || 1;
      const y1 = p2c(ref), y2 = p2c(ref + span);
      const pxPerPrice = y1 !== null && y2 !== null ? Math.abs(y2 - y1) / span : 0;
      this.ctrl.chooseRow(pxPerPrice, W);
      const ratio = this.ctrl.imbalanceRatio;
      const rowBefore = this.ctrl.lastRowPx;

      for (let i = data.visibleRange!.from; i < data.visibleRange!.to; i++) {
        const bar = data.bars[i];
        const d = bar.originalData;
        // the renderer gets the chart's internal bar index, not the candle time
        const hit = W >= 7 ? this.ctrl.cellsFor(this.ctrl.timeAt(bar.time)) : undefined;
        const rowPx = hit ? hit.row * pxPerPrice : 0;
        if (hit) this.ctrl.lastRowPx = Math.ceil(rowPx);
        if (!hit || rowPx < 0.25) { drawCandle(ctx, bar.x, W, d, p2c); continue; }
        drawFootprint(ctx, bar.x, W, H, d, hit.fp, hit.row, rowPx, ratio, p2c);
      }
      // The room kept above and below the candles is one row, and the row's height in pixels depends on that room:
      // when it changed, draw once more right away so the chart settles now, not on the next mouse click
      // (otherwise the candles shift by a few pixels at the next redraw, e.g. when picking a drawing tool).
      if (this.ctrl.lastRowPx !== rowBefore && this.ctrl.settle++ < 3) requestAnimationFrame(() => this.ctrl.redraw());
      else if (this.ctrl.lastRowPx === rowBefore) this.ctrl.settle = 0;
    });
  }
}

function drawCandle(ctx: CanvasRenderingContext2D, x: number, W: number, d: FPBar, p2c: PriceToCoordinateConverter) {
  const yo = p2c(d.open), yc = p2c(d.close), yh = p2c(d.high), yl = p2c(d.low);
  if (yo === null || yc === null || yh === null || yl === null) return;
  const color = d.close >= d.open ? COL.up : COL.down;
  const bw = Math.max(1, Math.floor(W * 0.7));
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x) - 0.5, yh, 1, Math.max(1, yl - yh));
  const top = Math.min(yo, yc);
  ctx.fillRect(Math.round(x - bw / 2), top, bw, Math.max(1, Math.abs(yc - yo)));
}

function drawFootprint(
  ctx: CanvasRenderingContext2D, x: number, W: number, H: number, d: FPBar, fp: FPCandle,
  row: number, rowPx: number, ratio: number, p2c: PriceToCoordinateConverter,
) {
  const up = d.close >= d.open;
  const fpW = W * 0.88;
  const x0 = x - fpW / 2;
  const stripW = Math.min(6, Math.max(2, W * 0.07));
  const cx0 = x0 + stripW + 2, cx1 = x + fpW / 2;
  const mid = (cx0 + cx1) / 2, halfW = (cx1 - cx0) / 2;
  if (halfW < 2) { drawCandle(ctx, x, W, d, p2c); return; }

  // OHLC strip on the left so price action stays visible
  const yo = p2c(d.open)!, yc = p2c(d.close)!, yh = p2c(d.high)!, yl = p2c(d.low)!;
  ctx.fillStyle = up ? COL.up : COL.down;
  ctx.fillRect(x0 + stripW / 2 - 0.5, yh, 1, Math.max(1, yl - yh));
  ctx.fillRect(x0, Math.min(yo, yc), stripW, Math.max(1, Math.abs(yc - yo)));

  // how much of "numbers" vs "bars" to show (cross-fade = smooth zoom transition)
  let maxChars = 1;
  for (let k = 0; k < fp.b.length; k++) {
    if (fp.b[k] || fp.s[k]) maxChars = Math.max(maxChars, fmtCell(fp.b[k]).length, fmtCell(fp.s[k]).length);
  }
  const k = ui.ts;
  const fontSize = Math.min(13 * k, rowPx * 0.78, (halfW - 5) / (maxChars * 0.62));
  const numA = smooth(W, 52 * k, 70 * k) * smooth(rowPx, 9 * k, 12 * k) * smooth(fontSize, 7 * k, 8.5 * k);
  const barA = 1 - numA;
  const gap = rowPx > 5 ? 1 : 0;
  const floor = fp.maxSide * 0.01; // ignore "imbalances" against dust
  const n = fp.b.length;

  if (numA > 0.01) {
    ctx.font = `${fontSize.toFixed(1)}px "JetBrains Mono", "Cascadia Mono", Consolas, monospace`;
    ctx.textBaseline = "middle";
  }

  for (let k = 0; k < n; k++) {
    const b = fp.b[k], s = fp.s[k];
    if (b === 0 && s === 0) continue;
    const r = fp.r0 + k;
    const yTop = p2c((r + 1) * row), yBot = p2c(r * row);
    if (yTop === null || yBot === null || yBot < 0 || yTop > H) continue;
    const h = Math.max(1, yBot - yTop - gap);
    const buyImb = b > 0 && b >= ratio * Math.max(k > 0 ? fp.s[k - 1] : 0, floor);
    const sellImb = s > 0 && s >= ratio * Math.max(k < n - 1 ? fp.b[k + 1] : 0, floor);

    if (barA > 0.01) {
      const ls = (halfW * s) / fp.maxSide, lb = (halfW * b) / fp.maxSide;
      ctx.globalAlpha = barA;
      ctx.fillStyle = sellImb ? COL.sellImb : rgba(COL.sell, 0.6);
      ctx.fillRect(mid - ls, yTop, ls, h);
      ctx.fillStyle = buyImb ? COL.buyImb : rgba(COL.buy, 0.6);
      ctx.fillRect(mid, yTop, lb, h);
    }
    if (numA > 0.01) {
      ctx.globalAlpha = numA;
      // solid backing: profile bars behind the cells must not disturb the numbers
      ctx.fillStyle = "#0b0e13";
      ctx.fillRect(cx0, yTop, cx1 - cx0, h + gap);
      // shading = volume (softer); imbalance = bright edge marker + bold coloured number
      ctx.fillStyle = rgba(COL.sell, 0.05 + 0.3 * (s / fp.maxSide));
      ctx.fillRect(cx0, yTop, halfW - 0.5, h);
      ctx.fillStyle = rgba(COL.buy, 0.05 + 0.3 * (b / fp.maxSide));
      ctx.fillRect(mid + 0.5, yTop, halfW - 0.5, h);
      if (sellImb) { ctx.fillStyle = COL.sellImb; ctx.fillRect(cx0, yTop, 2.5, h); }
      if (buyImb) { ctx.fillStyle = COL.buyImb; ctx.fillRect(cx1 - 2.5, yTop, 2.5, h); }
      const ym = yTop + h / 2 + 0.5;
      const font = (imb: boolean) => `${imb ? "bold " : ""}${fontSize.toFixed(1)}px "JetBrains Mono", "Cascadia Mono", Consolas, monospace`;
      ctx.textAlign = "right";
      ctx.font = font(sellImb);
      ctx.fillStyle = sellImb ? COL.sellImb : s === 0 ? COL.textDim : COL.text;
      ctx.fillText(fmtCell(s), mid - 4, ym);
      ctx.textAlign = "left";
      ctx.font = font(buyImb);
      ctx.fillStyle = buyImb ? COL.buyImb : b === 0 ? COL.textDim : COL.text;
      ctx.fillText(fmtCell(b), mid + 4, ym);
    }
  }
  ctx.globalAlpha = 1;

  // point of control
  const pr = fp.r0 + fp.poc;
  const pTop = p2c((pr + 1) * row), pBot = p2c(pr * row);
  if (pTop !== null && pBot !== null) {
    // numbers: amber box around the row; bars: a thin amber line that fades in as candles widen
    if (numA > 0.01) {
      ctx.globalAlpha = numA;
      ctx.strokeStyle = COL.poc;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cx0 + 0.75, pTop + 0.75, cx1 - cx0 - 1.5, Math.max(1, pBot - pTop - gap - 1.5));
    }
    const lineA = barA * smooth(W, 10, 24);
    if (lineA > 0.01) {
      ctx.globalAlpha = lineA;
      ctx.fillStyle = COL.poc;
      ctx.fillRect(cx0, (pTop + pBot) / 2 - 0.75, cx1 - cx0, 1.5);
    }
    ctx.globalAlpha = 1;
  }

  // candle body outline across the cells (open -> close) when numbers are shown
  if (numA > 0.3) {
    ctx.globalAlpha = numA * 0.6;
    ctx.strokeStyle = up ? COL.up : COL.down;
    ctx.lineWidth = 1;
    ctx.strokeRect(cx0 - 0.5, Math.min(yo, yc), cx1 - cx0 + 1, Math.max(1, Math.abs(yc - yo)));
    ctx.globalAlpha = 1;
  }
}

export function toFPBars(c: { t: number[]; o: number[]; h: number[]; l: number[]; c: number[] }): FPBar[] {
  const out: FPBar[] = new Array(c.t.length);
  for (let i = 0; i < c.t.length; i++) {
    out[i] = { time: c.t[i] as UTCTimestamp, open: c.o[i], high: c.h[i], low: c.l[i], close: c.c[i] };
  }
  return out;
}
