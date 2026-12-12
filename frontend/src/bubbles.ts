/**
 * Big trade bubbles, drawn on top of the price chart (candles or footprint).
 *
 * Each bubble is one aggressive order: all fills on one side in the same millisecond.
 *   - position: the order's average fill price, at its exact time inside the candle
 *   - colour:   green = aggressive buyer, red = aggressive seller
 *   - size and opacity grow with the order size
 *   - filled circle = filled as one block (a single print at one price),
 *     hollow circle = built from several fills (it swept several price levels)
 */
import type {
  IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive,
  Logical, SeriesType, Time,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import type { BigDay, BigTrades, Engine } from "./engine";
import { ui } from "./ui";

export type Strength = "low" | "medium" | "strong";
export interface BubbleSettings {
  mode: "auto" | "manual";
  strength: Strength;
  min: number;          // manual minimum size (base asset)
  max: number | null;   // manual maximum size, null = no maximum
  text: boolean;        // print the size next to / inside the bubble
}

const BUY = [46, 204, 170] as const;
const SELL = [255, 92, 88] as const;
const MAX_DRAWN = 4000;
const rgba = (c: readonly number[], a: number) => `rgba(${c[0]},${c[1]},${c[2]},${Math.min(1, a).toFixed(3)})`;

export const fmtSize = (v: number) =>
  v >= 1e6 ? (v / 1e6).toFixed(2) + "M" : v >= 1e4 ? (v / 1e3).toFixed(1) + "K" : v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);

interface Hit { x: number; y: number; r: number; i: number }

export class BubbleLayer {
  enabled = false;
  settings: BubbleSettings = { mode: "auto", strength: "medium", min: 10, max: null, text: false };
  data: BigTrades | null = null;
  private times: number[] = [];
  private tf = 60;
  private shown: number[] = [];   // indexes into data, passing the filter, time-sorted
  private qMin = 0;
  private qMax = 1;
  private hits: Hit[] = [];
  private prims: BubblePrimitive[] = [];
  /** True while footprint numbers are on screen: bubbles get lighter so the numbers stay readable. */
  subtle: () => boolean = () => false;

  constructor(private chart: IChartApi) {}

  attachTo(series: ISeriesApi<SeriesType, Time>) {
    const p = new BubblePrimitive(this, series);
    series.attachPrimitive(p);
    this.prims.push(p);
  }

  setCandles(times: number[], tfSeconds: number) {
    this.times = times;
    this.tf = tfSeconds;
    this.redraw();
  }

  setData(d: BigTrades | null) {
    this.data = d;
    this.applyFilter();
  }

  private live: Engine | null = null;
  private taken = 0; // engine orders already listed

  /** Replay / live: `history` = finished days before the engine's base; the rest comes from the engine. */
  setLive(e: Engine | null, history: BigTrades | null) {
    this.live = e;
    this.taken = 0;
    if (!e) return;
    const h = history ?? { t: [], sell: [], q: [], n: [], p: [], pmin: [], pmax: [], days: [] };
    this.data = {
      t: [...h.t], sell: [...h.sell], q: [...h.q], n: [...h.n], p: [...h.p], pmin: [...h.pmin], pmax: [...h.pmax], days: [...h.days],
    };
    this.histDays = h.days;
    this.refresh();
  }
  private histDays: BigDay[] = [];

  /** Take over new orders and thresholds from the engine. */
  refresh() {
    const e = this.live, d = this.data;
    if (!e || !d) return;
    const b = e.big;
    for (; this.taken < b.t.length; this.taken++) {
      const i = this.taken;
      d.t.push(b.t[i]); d.sell.push(b.sell[i]); d.q.push(b.q[i]); d.n.push(b.n[i]); d.p.push(b.p[i]);
      d.pmin.push(b.pmin[i]); d.pmax.push(b.pmax[i]);
    }
    d.days = [...this.histDays, ...b.days];
    this.applyFilter();
  }

  setEnabled(on: boolean) { this.enabled = on; this.redraw(); }

  update(s: Partial<BubbleSettings>) {
    Object.assign(this.settings, s);
    this.applyFilter();
  }

  /** Smallest size shown on a day (big orders are only complete down to the day's floor). */
  private dayMin(d: BigDay): number {
    return Math.max(d.floor, this.settings.mode === "auto" ? d.thresholds[this.settings.strength] : this.settings.min);
  }

  /** Smallest size currently shown on the latest day. */
  minSize(): number {
    const d = this.lastDay();
    return d ? this.dayMin(d) : 0;
  }

  lastDay(): BigDay | undefined { return this.data?.days[this.data.days.length - 1]; }

  count() { return this.shown.length; }

  private applyFilter() {
    const d = this.data;
    this.shown = [];
    if (d) {
      // the filter works per UTC day: the biggest X % of that day's orders (so far, in a replay)
      const mins = d.days.map((x) => this.dayMin(x));
      let day = 0;
      const dayIndex = (days: BigDay[], ms: number) => { let lo = 0, hi = days.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (days[m].t * 1000 <= ms) lo = m; else hi = m - 1; } return lo; };
      const hi = this.settings.mode === "manual" && this.settings.max !== null ? this.settings.max : Infinity;
      let qMax = 0;
      for (let i = 0; i < d.t.length; i++) {
        day = dayIndex(d.days, d.t[i]);
        if (d.q[i] >= mins[day] - 1e-9 && d.q[i] <= hi) { this.shown.push(i); if (d.q[i] > qMax) qMax = d.q[i]; }
      }
      // orders can be listed after later ones (when a day's top grows): drawing needs them in time order
      this.shown.sort((x, y) => d.t[x] - d.t[y]);
      const lo = mins.reduce((x, y) => Math.min(x, y), Infinity);
      this.qMin = Number.isFinite(lo) ? lo : 0;
      this.qMax = Math.max(qMax, this.qMin * 1.0001, 1e-9);
    }
    this.redraw();
  }

  redraw() { for (const p of this.prims) p.requestUpdate(); }

  /** The bubble under the mouse (pane coordinates), if any. */
  hitTest(x: number, y: number): number | undefined {
    let best: Hit | undefined;
    for (const h of this.hits) {
      const d2 = (h.x - x) ** 2 + (h.y - y) ** 2;
      if (d2 <= (h.r + 2) ** 2 && (!best || h.r < best.r)) best = h; // smallest bubble wins when stacked
    }
    return best?.i;
  }

  // ---------------------------------------------------------------- drawing
  private candleIndexAt(t: number): number {
    const ts = this.times;
    let lo = 0, hi = ts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ts[mid] <= t) lo = mid; else hi = mid - 1; }
    return lo;
  }

  /** Fractional bar index for a time in seconds: candle i spans [i - 0.5, i + 0.5]. */
  private logicalOf(tSec: number): number {
    const i = this.candleIndexAt(tSec);
    return i - 0.5 + Math.min(1, Math.max(0, (tSec - this.times[i]) / this.tf));
  }

  draw(ctx: CanvasRenderingContext2D, series: ISeriesApi<SeriesType, Time>) {
    this.hits = [];
    const d = this.data;
    if (!this.enabled || !d || this.shown.length === 0 || this.times.length === 0) return;
    const ts = this.chart.timeScale();
    const lr = ts.getVisibleLogicalRange();
    if (!lr) return;
    const n = this.times.length;
    const i0 = Math.max(0, Math.floor(lr.from) - 1), i1 = Math.min(n - 1, Math.ceil(lr.to) + 1);
    if (i1 < i0) return;
    const tFrom = this.times[i0] * 1000, tTo = (this.times[i1] + this.tf) * 1000;

    // binary search the first shown bubble in the window
    let lo = 0, hi = this.shown.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (d.t[this.shown[mid]] < tFrom) lo = mid + 1; else hi = mid; }
    let vis: number[] = [];
    for (let k = lo; k < this.shown.length && d.t[this.shown[k]] < tTo; k++) vis.push(this.shown[k]);
    if (vis.length > MAX_DRAWN) vis = vis.sort((a, b) => d.q[b] - d.q[a]).slice(0, MAX_DRAWN);
    vis.sort((a, b) => d.q[b] - d.q[a]); // big ones first, small ones stay visible on top

    const span = this.qMax - this.qMin;
    const spacing = ts.options().barSpacing;
    // bubbles shrink when zoomed out, so they don't bury the candles
    const zoomScale = Math.min(1, Math.max(0.4, (spacing + 4) / 18));
    const showText = this.settings.text;
    const subtle = this.subtle();
    const fillK = subtle ? 0.4 : 1;
    ctx.save();
    ctx.font = `600 ${(10 * ui.ts).toFixed(1)}px Inter, "Segoe UI", system-ui, sans-serif`;
    ctx.textBaseline = "middle";
    for (const i of vis) {
      // logicalToCoordinate only handles whole bars: interpolate between them ourselves
      const l = this.logicalOf(d.t[i] / 1000);
      const base = Math.floor(l);
      const xb = ts.logicalToCoordinate(base as Logical);
      const x = xb === null ? null : xb + (l - base) * spacing;
      const y = series.priceToCoordinate(d.p[i]);
      if (x === null || y === null) continue;
      const s = Math.sqrt(Math.max(0, d.q[i] - this.qMin) / span); // 0..1
      const r = Math.max(2.5, (3.5 + 16.5 * s) * zoomScale);
      const col = d.sell[i] ? SELL : BUY;
      const a = 0.25 + 0.5 * s;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      if (d.n[i] <= 1) {
        ctx.fillStyle = rgba(col, a * fillK);
        ctx.fill();
        ctx.lineWidth = subtle ? 1.5 : 1;
        ctx.strokeStyle = rgba(col, a + 0.35);
        ctx.stroke();
      } else {
        ctx.fillStyle = rgba(col, 0.07 * fillK);
        ctx.fill();
        ctx.lineWidth = 1.5 + 1.5 * s;
        ctx.strokeStyle = rgba(col, a + 0.25);
        ctx.stroke();
      }
      this.hits.push({ x, y, r, i });
    }
    // size labels on top of all bubbles, biggest first, skipping any that would overlap
    if (showText) {
      const placed: [number, number, number, number][] = [];
      const free = (x0: number, y0: number, x1: number, y1: number) =>
        placed.every(([a, b, c, e]) => x1 < a || x0 > c || y1 < b || y0 > e);
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(11,14,19,0.85)";
      for (const h of this.hits) {
        if (h.r < 5) continue;
        const label = fmtSize(d.q[h.i]);
        const w = ctx.measureText(label).width;
        const inside = h.r >= 10 && w <= h.r * 2 - 2;
        if (subtle && !inside) continue; // no side labels over footprint numbers
        const lx = inside ? h.x - w / 2 : h.x + h.r + 3;
        if (!free(lx - 1, h.y - 7, lx + w + 1, h.y + 7)) continue;
        placed.push([lx - 1, h.y - 7, lx + w + 1, h.y + 7]);
        ctx.textAlign = "left";
        ctx.strokeText(label, lx, h.y + 0.5);
        ctx.fillStyle = inside ? "#ffffff" : rgba(d.sell[h.i] ? SELL : BUY, 1);
        ctx.fillText(label, lx, h.y + 0.5);
      }
    }
    ctx.restore();
  }
}

class BubblePrimitive implements ISeriesPrimitive<Time> {
  private requestUpdateFn: (() => void) | null = null;
  private view: IPrimitivePaneView;

  constructor(layer: BubbleLayer, series: ISeriesApi<SeriesType, Time>) {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target: CanvasRenderingTarget2D) => {
        if (!series.options().visible) return; // attached to both candles and footprint: draw once
        target.useMediaCoordinateSpace(({ context }) => layer.draw(context, series));
      },
    };
    this.view = { zOrder: () => "top", renderer: () => renderer };
  }
  attached(p: { requestUpdate: () => void }) { this.requestUpdateFn = p.requestUpdate; }
  detached() { this.requestUpdateFn = null; }
  paneViews() { return [this.view]; }
  requestUpdate() { this.requestUpdateFn?.(); }
}
