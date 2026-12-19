/**
 * Volume / delta profiles on the price chart.
 *
 * Periods:  one per UTC day, the visible range (right edge, follows scrolling/zooming) and custom ranges
 *           drawn with the mouse.
 * Types:    volume, bid/ask volume, delta, and delta + volume (volume right and delta left of one spine).
 *
 * Two kinds of rows, on purpose:
 *   - BARS follow the screen. On Auto every bar is exactly the same number of device pixels high at any zoom
 *     (about 2 px plus a hairline gap), so the profile looks like a sharp density graph.
 *   - LEVELS (POC, VAH, VAL) come from a fixed price resolution and never move when you zoom.
 *   With a fixed row size both use that row size.
 *
 * Everything is painted in device pixels (crisp edges) below the candles / footprint.
 */
import { dayStartOf, nextDayStart } from "./session";
import {
  LineSeries,
  type IChartApi, type IPrimitivePaneView, type ISeriesApi, type ISeriesPrimitive, type Logical,
  type SeriesType, type Time,
} from "lightweight-charts";
import type { BitmapCoordinatesRenderingScope, CanvasRenderingTarget2D } from "fancy-canvas";
import { getProfiles, type AfterRange, type ProfileData } from "./api";
import { historyEnd, mergeProfiles, type Engine } from "./engine";
import { ui } from "./ui";

export type ProfileType = "vol" | "ba" | "delta" | "dv";
export type Period = "day" | "vis";

export interface ProfileSettings {
  type: ProfileType;
  periods: Period[];
  va: number;                  // value area percentage (e.g. 70)
  row: "auto" | number;
  naked: boolean;              // extend untested POCs to the right
  custom: [number, number][];  // custom ranges, UTC seconds [from, to)
}

export interface ProfileContext { symbol: string; start: string; end: string; tfSeconds: number; tick: number; precision: number }

interface Wanted { kind: "day" | "vis" | "custom"; from: number; to: number }
interface Levels { va: number; poc: number; vah: number; val: number; reach: number; pocRow: number; windowCenter: number; group: number }   // prices; reach = half the POC window
interface Bins { rowPrice: number; center: number | null; low: number; b: Float64Array; s: Float64Array; maxTot: number; maxDelta: number }
interface Clip { p0: number; p1: number }
interface Request { w: Wanted; base: number; clip: Clip | null }
/** Screen geometry of the price pane, in device pixels. */
interface View { w: number; h: number; hr: number; vr: number; pTop: number; D: number }

// ------------------------------------------------------------------ look
const PITCH = 3;            // css px per auto row: a 2 px bar + a 1 px gap
const WIDTH_SHARE = 0.18;   // longest bar as a share of the period's width
const MAX_WIDTH = 160;      // ... and never wider than this (css px)
const VIS_SHARE = 0.13;     // visible-range column as a share of the pane width
const VIS_GAP = 10;         // between the visible range's volume and delta columns
const DELTA_SHARE = 0.75;   // delta + volume: longest delta bar relative to the longest volume bar
const MAX_ROWS = 25_000;    // above this, only the rows around the screen are requested

const C = {
  volIn: "#3f7fe0", volOut: "#2a4670",
  poc: "#f5b942",
  // deeper than the candles' teal and coral, so delta never reads as price
  buyIn: "#4fa32f", buyOut: "#2c5a20",
  sellIn: "#b81e48", sellOut: "#641a30",
  pocLine: "rgba(245,185,66,0.5)", vaLine: "rgba(120,165,235,0.5)",
  nakedLine: "rgba(245,185,66,0.8)", testedLine: "rgba(245,185,66,0.28)",
};

const LADDER: number[] = [];
for (let e = 0; e < 8; e++) for (const m of [1, 2, 5]) LADDER.push(m * 10 ** e);

export class ProfileLayer {
  enabled = false;
  settings: ProfileSettings = { type: "vol", periods: ["day", "vis"], va: 70, row: "auto", naked: false, custom: [] };
  /** Price height of the bars on screen (Auto) or the fixed row size. */
  row = 0;
  onRowChange: (row: number) => void = () => {};
  onStatus: (msg: string, err?: boolean) => void = () => {};
  /** While drawing a custom profile: the range being dragged (pane x coordinates). */
  dragging: { x0: number; x1: number } | null = null;

  private ctx: ProfileContext | null = null;
  private times: number[] = [];
  private allTimes: number[] = [];
  private highs: number[] = [];
  private lows: number[] = [];
  private fineRow = 1;                                   // resolution the levels are computed from
  private cache = new Map<string, Map<string, ProfileData>>(); // window -> "base|clip" -> data
  private pending = new Set<string>();
  private failed = new Map<string, number>();
  private tries = new Map<string, number>();
  private levelCache = new WeakMap<ProfileData, Levels>();
  private binCache = new WeakMap<ProfileData, Bins>();
  private touchCache = new Map<string, { i: number; upto: number }>();
  /** History: the market after the loaded range until now (a POC traded there is not untested). */
  private after: AfterRange | null = null;
  private lastVis: Wanted | null = null;                 // last visible range that could be drawn
  private view: View | null = null;
  private fetchTimer: number | undefined;
  private generation = 0;
  private visBusy = false;
  private prim: ProfilePrimitive;
  private carrier: ISeriesApi<"Line">;

  /**
   * Must be created BEFORE the candle series: the profiles are painted with an empty helper series, and series
   * are stacked in creation order, so the candles end up on top. (The library's "bottom" layer is no use here:
   * the grid lines would cut through the solid bars.)
   */
  constructor(private chart: IChartApi) {
    this.carrier = chart.addSeries(LineSeries, {
      lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false,
      autoscaleInfoProvider: () => null,
    });
    this.prim = new ProfilePrimitive(this);
    this.carrier.attachPrimitive(this.prim);
  }

  private price!: ISeriesApi<SeriesType, Time>;
  setPriceSeries(s: ISeriesApi<SeriesType, Time>) { this.price = s; }

  private live: Engine | null = null;
  private merged = new Map<string, { h: ProfileData; l: ProfileData; out: ProfileData }>();

  /** Replay / live: everything from the engine's base on comes from the engine, earlier days from the server. */
  setAfter(a: AfterRange | null) {
    this.after = a;
    this.touchCache.clear();
    this.redraw();
  }

  setLive(e: Engine | null) {
    this.live = e;
    if (e) this.after = null; // (live has everything up to now; a replay must not know what comes later)
    this.merged.clear();
    this.touchCache.clear();
    this.lastVis = null;
    this.redraw();
  }

  /** c = candles on the chart; all = every candle so far (a replay only puts recent ones on the chart). */
  setContext(ctx: ProfileContext, c: { t: number[] }, all: { t: number[]; o: number[]; h: number[]; l: number[] }) {
    const id = (x: ProfileContext) => `${x.symbol}|${x.start}|${x.end}`;
    const same = this.ctx !== null && id(this.ctx) === id(ctx);
    this.ctx = ctx;
    this.times = c.t; this.allTimes = all.t; this.highs = all.h; this.lows = all.l;
    this.touchCache.clear();
    // the price axis takes its format from the first series, which is our helper series
    this.carrier.applyOptions({ priceFormat: { type: "price", precision: ctx.precision, minMove: ctx.tick } });
    if (!same) {
      this.cache.clear(); this.pending.clear(); this.failed.clear(); this.tries.clear();
      this.lastVis = null;
      this.visBusy = false;
      this.generation++;
      this.row = 0;
      this.fineRow = 0;
    }
    this.opens = all.o;
    this.redraw();
  }

  private opens: number[] = [];

  setEnabled(on: boolean) { this.enabled = on; this.redraw(); }

  update(s: Partial<ProfileSettings>) {
    if (s.row !== undefined && s.row !== this.settings.row) this.failed.clear();
    Object.assign(this.settings, s);
    this.redraw();
  }

  redraw() { this.prim.requestUpdate(); }

  // ---------------------------------------------------------------- time <-> x (css px)
  private indexAtOrAfter(t: number, ts = this.times): number {
    let lo = 0, hi = ts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ts[mid] < t) lo = mid + 1; else hi = mid; }
    return lo;
  }

  /** x of a time boundary (left edge of the candle starting at or after t). */
  private xOfTime(t: number): number | null {
    const ts = this.chart.timeScale();
    const n = this.times.length;
    if (n === 0) return null;
    const sp = ts.options().barSpacing;
    if (t < this.times[0]) { // before the first candle on the chart
      const x0 = ts.logicalToCoordinate(0 as Logical);
      return x0 === null ? null : x0 - sp / 2 - ((this.times[0] - t) / this.ctx!.tfSeconds) * sp;
    }
    const i = this.indexAtOrAfter(t);
    const x = ts.logicalToCoordinate(Math.min(i, n - 1) as Logical);
    if (x === null) return null;
    if (i < n) return x - sp / 2;
    const tf = this.ctx!.tfSeconds;
    return x + sp / 2 + Math.max(0, (t - (this.times[n - 1] + tf)) / tf) * sp;
  }

  /** Time of the candle boundary nearest to pane x (for drawing custom profiles). */
  timeAtX(x: number, edge: "start" | "end"): number | null {
    const l = this.chart.timeScale().coordinateToLogical(x);
    if (l === null || this.times.length === 0) return null;
    const i = Math.max(0, Math.min(this.times.length - 1, Math.round(l)));
    return edge === "start" ? this.times[i] : this.times[i] + this.ctx!.tfSeconds;
  }

  // ---------------------------------------------------------------- which profiles, which data
  private visWanted(): Wanted | null {
    if (!this.settings.periods.includes("vis")) return null;
    const lr = this.chart.timeScale().getVisibleLogicalRange();
    if (!lr) return null;
    const n = this.times.length;
    const i0 = Math.max(0, Math.ceil(lr.from)), i1 = Math.min(n - 1, Math.floor(lr.to));
    return i1 >= i0 ? { kind: "vis", from: this.times[i0], to: this.times[i1] + this.ctx!.tfSeconds } : null;
  }

  private periodsWanted(): Wanted[] {
    const ctx = this.ctx!;
    const out: Wanted[] = [];
    if (this.settings.periods.includes("day")) {
      // one per day (futures: per trading session) that touches the loaded range [start 00:00, end 24:00) UTC
      const a = Date.parse(ctx.start + "T00:00:00Z") / 1000, b = Date.parse(ctx.end + "T00:00:00Z") / 1000 + 86400;
      for (let d = dayStartOf(a); d < b; d = nextDayStart(d)) out.push({ kind: "day", from: d, to: nextDayStart(d) });
    }
    for (const [a, b] of this.settings.custom) out.push({ kind: "custom", from: a, to: b });
    const now = this.live?.now;
    return now === undefined ? out : out.filter((w) => w.from < now); // nothing that has not begun yet
  }

  private onScreen(w: Wanted): { x0: number; x1: number } | null {
    const x0 = this.xOfTime(w.from), x1 = this.xOfTime(w.to);
    if (x0 === null || x1 === null || !this.view || x1 <= x0) return null;
    return { x0, x1 };
  }

  private get levelRow() { return this.settings.row === "auto" ? this.fineRow : this.settings.row; }

  private data(w: Wanted, base: number, clip: Clip | null = null): ProfileData | undefined {
    const e = this.live;
    if (!e || w.to <= e.base) return this.cache.get(wkey(w))?.get(dkey(base, clip));
    const slot = w.kind === "vis" ? "vis" : `${w.kind}${w.from}`;
    const l = e.profile(slot, Math.max(w.from, e.base), w.to, base, clip);
    if (w.from >= e.base) return l;
    const h = this.cache.get(wkey(histPart(w, e)))?.get(dkey(base, clip));
    if (!h) return undefined;
    const key = `${slot}|${dkey(base, clip)}`, m = this.merged.get(key);
    if (m && m.h === h && m.l === l) return m.out;
    const out = mergeProfiles(h, l, w.from, w.to);
    this.merged.set(key, { h, l, out });
    if (this.merged.size > 40) this.merged.delete(this.merged.keys().next().value!);
    return out;
  }

  /** The raw rows the bars should be built from at the current zoom (undefined until the levels are known). */
  private detail(w: Wanted): Request | undefined {
    const fixed = this.settings.row;
    if (fixed !== "auto") return { w, base: fixed, clip: null };
    const v = this.view!;
    const lv = this.data(w, this.fineRow);
    if (!lv) return undefined;
    const want = (this.pitchDev() * 0.2) / v.D; // at least five raw rows per bar
    if (this.fineRow <= want) return { w, base: this.fineRow, clip: null };
    const tick = this.ctx!.tick;
    let base = tick;
    for (const m of LADDER) { if (m * tick <= want) base = clean(m * tick); else break; }
    if ((lv.b.length * this.fineRow) / base <= MAX_ROWS) return { w, base, clip: null };
    // zoomed in very far: only the rows around the screen, in blocks so small scrolls reuse them
    const span = v.h / v.D, block = clean((LADDER.find((m) => m * tick >= span) ?? 1) * tick);
    const p0 = clean((Math.floor((v.pTop - span) / block) - 1) * block);
    const p1 = clean((Math.ceil(v.pTop / block) + 1) * block);
    return { w, base, clip: { p0, p1 } };
  }

  private pitchDev() { return Math.max(2, Math.round(PITCH * this.view!.vr)); }

  /** Best rows available right now: the wanted ones, else the closest resolution already loaded. */
  private best(w: Wanted): ProfileData | undefined {
    const d = this.detail(w);
    const exact = d && this.data(w, d.base, d.clip);
    if (exact) return exact;
    const all = this.cache.get(wkey(this.live && w.to > this.live.base ? histPart(w, this.live) : w));
    if (!all) return undefined;
    if (this.settings.row !== "auto") return undefined;
    let best: ProfileData | undefined;
    for (const [k, part] of all) {
      if (!k.endsWith("|")) continue; // skip clipped pieces
      const p = this.data(w, part.row);
      if (!p) continue;
      if (!best || (d ? Math.abs(Math.log(p.row / d.base)) < Math.abs(Math.log(best.row / d.base)) : p.row < best.row)) best = p;
    }
    return best;
  }

  private missing(): { periods: Request[]; vis: Request[] } {
    const v = this.view!;
    const need = (r: Request | undefined, out: Request[]) => {
      if (!r || this.data(r.w, r.base, r.clip)) return;
      if (this.live && r.w.to > this.live.base) {
        if (r.w.from >= this.live.base) return; // all in the engine
        r = { ...r, w: histPart(r.w, this.live) };
      }
      const k = rkey(r);
      if (this.pending.has(k) || (this.failed.get(k) ?? 0) > Date.now()) return;
      out.push(r);
    };
    const periods: Request[] = [], vis: Request[] = [];
    for (const w of this.periodsWanted()) {
      need({ w, base: this.levelRow, clip: null }, periods);
      const g = this.onScreen(w);
      if (g && g.x1 > 0 && g.x0 < v.w / v.hr) need(this.detail(w), periods);
    }
    const vw = this.visWanted();
    if (vw) {
      need({ w: vw, base: this.levelRow, clip: null }, vis);
      need(this.detail(vw), vis);
    }
    return { periods, vis };
  }

  /** Called from drawing: fetch whatever the current view lacks (throttled, so scrolling updates live). */
  private scheduleFetch() {
    if (this.fetchTimer !== undefined) return;
    this.fetchTimer = window.setTimeout(() => {
      this.fetchTimer = undefined;
      if (!this.enabled || !this.ctx || !this.view || this.times.length === 0) return;
      const m = this.missing();
      if (m.periods.length) this.load(m.periods);
      if (m.vis.length && !this.visBusy) {
        this.visBusy = true;
        const gen = this.generation;
        this.load(m.vis).finally(() => {
          if (gen === this.generation) { this.visBusy = false; this.redraw(); }
        });
      }
    }, 60);
  }

  private async load(reqs: Request[]) {
    const ctx = this.ctx!, gen = this.generation;
    const groups = new Map<string, Request[]>();
    for (const r of reqs) {
      if (this.pending.has(rkey(r))) continue;
      this.pending.add(rkey(r));
      const g = dkey(r.base, r.clip);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(r);
    }
    const jobs: Request[][] = [];
    for (const g of groups.values()) for (let i = 0; i < g.length; i += 8) jobs.push(g.slice(i, i + 8));
    await Promise.all(jobs.map(async (part) => {
      const { base, clip } = part[0];
      try {
        const res = await getProfiles(ctx.symbol, ctx.start, historyEnd(ctx.end, this.live), base, part.map((r) => [r.w.from, r.w.to]), clip);
        if (gen !== this.generation) return;
        res.profiles.forEach((p, k) => {
          const wk = wkey(part[k].w);
          if (!this.cache.has(wk)) this.cache.set(wk, new Map());
          this.cache.get(wk)!.set(dkey(base, clip), p);
        });
        this.prune();
      } catch (e) {
        if (gen !== this.generation) return;
        // retried after 5 s; said only if it keeps failing (right after a symbol switch the days may still be downloading)
        let n = 0;
        for (const r of part) { this.failed.set(rkey(r), Date.now() + 5000); n = Math.max(n, (this.tries.get(rkey(r)) ?? 0) + 1); this.tries.set(rkey(r), n); }
        if (n >= 3) this.onStatus(`Profiles could not be loaded (${(e as Error).message})`, true);
      } finally {
        if (gen === this.generation) for (const r of part) this.pending.delete(rkey(r));
      }
    }));
    if (gen === this.generation) this.redraw();
  }

  /** Scrolling creates many visible-range windows: keep only recent ones. */
  private prune() {
    const keep = new Set(this.periodsWanted().map(wkey));
    if (this.live) for (const w of this.periodsWanted()) keep.add(wkey(histPart(w, this.live)));
    if (this.lastVis) keep.add(wkey(this.lastVis));
    const vis = [...this.cache.keys()].filter((k) => !keep.has(k));
    for (const k of vis.slice(0, Math.max(0, vis.length - 24))) this.cache.delete(k);
  }

  // ---------------------------------------------------------------- levels and bins
  private levels(w: Wanted): Levels | undefined {
    if (w.kind === "vis" && this.settings.row === "auto") return this.visLevels(w);
    const p = this.data(w, this.levelRow);
    if (!p || p.b.length === 0) return undefined;
    let l = this.levelCache.get(p);
    const group = this.settings.row === "auto" ? 5 : 1;
    if (!l || l.va !== this.settings.va || l.group !== group) {
      l = computeLevels(p, group, this.settings.va);
      this.levelCache.set(p, l);
    }
    return l;
  }

  /** The visible range changes with every scroll, so its levels simply follow its own bars (POC = longest bar). */
  private visLevels(w: Wanted): Levels | undefined {
    const p = this.best(w);
    if (!p || p.b.length === 0) return undefined;
    const group = Math.max(1, Math.round(this.pitchDev() / this.view!.D / p.row));
    let l = this.levelCache.get(p);
    if (!l || l.va !== this.settings.va || l.group !== group) {
      l = { ...computeLevels(p, group, this.settings.va), group };
      l.poc = l.windowCenter; // a bar centred here covers exactly the busiest window
      this.levelCache.set(p, l);
    }
    return l;
  }

  /** Raw rows -> bars. Auto: every bar covers exactly `pitch` device pixels, split proportionally at the edges. */
  private bins(p: ProfileData, D: number, poc: number): { bins: Bins; exact: boolean } {
    const pitch = this.pitchDev(), tick = this.ctx!.tick;
    let rowPrice = p.row, exact = false;
    if (this.settings.row === "auto") {
      const tickPx = tick * D;
      if (p.row * D > pitch * 0.75) rowPrice = p.row;                       // data not fine enough (yet)
      else if (tickPx > pitch / 4 && p.row <= tick * 1.001) rowPrice = clean(Math.max(1, Math.round(pitch / tickPx)) * tick);
      else { rowPrice = pitch / D; exact = true; }
    }
    const old = this.binCache.get(p);
    const center = exact ? poc : null; // bars are centred on the POC, so its line runs through the middle of its bar
    if (old && old.center === center && Math.abs(old.rowPrice / rowPrice - 1) < 1e-9) return { bins: old, exact };
    const bins = rebin(p, rowPrice, center);
    this.binCache.set(p, bins);
    return { bins, exact };
  }

  // ---------------------------------------------------------------- drawing
  draw(scope: BitmapCoordinatesRenderingScope, layer: "profile" | "top") {
    const { context: ctx, bitmapSize, horizontalPixelRatio: hr, verticalPixelRatio: vr } = scope;
    if (layer === "top") this.drawDrag(ctx, bitmapSize.width, bitmapSize.height, hr);
    if (!this.enabled || !this.ctx || this.times.length === 0 || !this.price) return;
    const hCss = bitmapSize.height / vr;
    const pTop = this.price.coordinateToPrice(0) as number | null, pBot = this.price.coordinateToPrice(hCss) as number | null;
    if (pTop === null || pBot === null || pTop <= pBot) return;
    if (this.fineRow === 0) {
      // about 0.008% of price (BTC: $10); levels use groups of five of these
      const m = LADDER.find((x) => x * this.ctx!.tick >= this.opens[0] * 0.00008) ?? LADDER[LADDER.length - 1];
      this.fineRow = clean(m * this.ctx.tick);
    }
    this.view = { w: bitmapSize.width, h: bitmapSize.height, hr, vr, pTop, D: bitmapSize.height / (pTop - pBot) };

    if (layer === "top") { this.drawNakedLabels(ctx); return; }

    this.scheduleIfNeeded();
    const periods = this.periodsWanted();
    this.drawnLines.clear();
    for (const w of periods) this.drawPeriodLines(ctx, w);
    for (const w of periods) this.drawPeriodBars(ctx, w);
    this.drawVisible(ctx);
    this.reportRow();
  }

  private scheduleIfNeeded() {
    const m = this.missing();
    if (m.periods.length || (m.vis.length && !this.visBusy)) this.scheduleFetch();
  }

  private reportRow() {
    const row = this.settings.row === "auto" ? this.pitchDev() / this.view!.D : this.settings.row;
    if (Math.abs(row / (this.row || 1e-9) - 1) < 0.02) return;
    this.row = row;
    setTimeout(() => this.onRowChange(row), 0);
  }

  private y(price: number) { return (this.view!.pTop - price) * this.view!.D; }

  private hline(ctx: CanvasRenderingContext2D, price: number, x0: number, x1: number, color: string, dotted: boolean) {
    const v = this.view!;
    const y = Math.round(this.y(price));
    const a = Math.round(Math.max(0, x0 * v.hr)), b = Math.round(Math.min(v.w, x1 * v.hr));
    if (b <= a || y < 0 || y > v.h) return;
    const lw = Math.max(1, Math.floor(v.vr));
    ctx.fillStyle = color;
    if (!dotted) { ctx.fillRect(a, y, b - a, lw); return; }
    const on = Math.max(1, Math.round(2 * v.hr)), step = on * 2;
    const phase = Math.round(x0 * v.hr); // anchored to the period, so the dots do not crawl while panning
    for (let x = phase + Math.max(0, Math.floor((a - phase) / step)) * step; x < b; x += step) {
      const l = Math.max(a, x);
      if (x + on > l) ctx.fillRect(l, y, Math.min(b, x + on) - l, lw);
    }
  }

  /** First candle after the period that trades through its POC (-1 = untested so far). */
  private touchIndex(poc: number, to: number): number {
    const k = `${poc}|${to}`;
    let x = this.touchCache.get(k);
    if (!x) {
      if (this.touchCache.size > 500) this.touchCache.clear();
      x = { i: -1, upto: this.indexAtOrAfter(to, this.allTimes) };
      this.touchCache.set(k, x);
    }
    if (x.i < 0) {
      for (let j = x.upto; j < this.allTimes.length; j++) {
        if (this.lows[j] <= poc && this.highs[j] >= poc) { x.i = j; break; }
      }
      x.upto = Math.max(x.upto, this.allTimes.length - 1); // the last candle may still be forming: look at it again
    }
    if (x.i < 0 && this.after && !this.live) {
      // traded again after the loaded range (today included): tested, the line runs to the end of the chart
      const a = this.after;
      for (let j = 0; j < a.t.length; j++) if (a.lo[j] <= poc && a.hi[j] >= poc) return this.allTimes.length;
    }
    return x.i;
  }

  /** Pixel rows of period lines reaching the right edge (the visible range does not draw over those again). */
  private drawnLines = new Set<number>();

  private drawPeriodLines(ctx: CanvasRenderingContext2D, w: Wanted) {
    const g = this.onScreen(w), l = this.levels(w);
    if (!g || !l) return;
    const open = this.live !== null && w.to > this.live.now; // still developing: lines end at the replay moment
    if (open) g.x1 = Math.min(g.x1, this.xOfTime(this.live!.now) ?? g.x1);
    this.hline(ctx, l.vah, g.x0, g.x1, C.vaLine, true);
    this.hline(ctx, l.val, g.x0, g.x1, C.vaLine, true);
    this.hline(ctx, l.poc, g.x0, g.x1, C.pocLine, false);
    if (g.x1 * this.view!.hr > this.visColumns().left) {
      for (const x of [l.vah, l.val, l.poc]) this.drawnLines.add(Math.round(this.y(x)));
    }
    if (!this.settings.naked || open) return;
    const ti = this.touchIndex(l.poc, w.to);
    const wCss = this.view!.w / this.view!.hr;
    const xt = ti < 0 ? wCss : ti >= this.allTimes.length ? (this.xOfTime(this.allTimes[ti - 1]) ?? wCss) + this.chart.timeScale().options().barSpacing / 2
      : (this.xOfTime(this.allTimes[ti]) ?? wCss) + this.chart.timeScale().options().barSpacing / 2;
    this.hline(ctx, l.poc, g.x1, xt, ti < 0 ? C.nakedLine : C.testedLine, ti >= 0);
  }

  private drawPeriodBars(ctx: CanvasRenderingContext2D, w: Wanted) {
    const g = this.onScreen(w);
    if (!g) return;
    const v = this.view!;
    const len = Math.min(MAX_WIDTH, (g.x1 - g.x0) * WIDTH_SHARE);
    if (g.x0 + len < 0 || g.x0 - len > v.w / v.hr) return;
    const p = this.best(w), l = this.levels(w);
    if (!p || !l) return;
    const spine = Math.round(g.x0 * v.hr), L = Math.max(1, Math.round(len * v.hr));
    this.drawBars(ctx, p, l, w, { spine, dir: 1, len: L, dSpine: spine, dDir: -1 });
  }

  private visColumns() {
    const v = this.view!;
    const len = Math.round(Math.min(MAX_WIDTH, (v.w / v.hr) * VIS_SHARE) * v.hr);
    const dSpine = v.w - len - Math.round(VIS_GAP * v.hr);
    return { len, dSpine, left: this.settings.type === "dv" ? dSpine - len : v.w - len };
  }

  private drawVisible(ctx: CanvasRenderingContext2D) {
    let w = this.visWanted();
    if (!w) return;
    if (this.best(w) && this.levels(w)) this.lastVis = w;
    else if (this.lastVis && this.levels(this.lastVis)) w = this.lastVis; // keep the previous one while loading
    const p = this.best(w), l = this.levels(w);
    if (!p || !l) return;
    const v = this.view!, c = this.visColumns();
    const x0 = c.left / v.hr, x1 = v.w / v.hr;
    const fresh = (price: number) => ![-1, 0, 1].some((d) => this.drawnLines.has(Math.round(this.y(price)) + d));
    if (fresh(l.vah)) this.hline(ctx, l.vah, x0, x1, C.vaLine, true);
    if (fresh(l.val)) this.hline(ctx, l.val, x0, x1, C.vaLine, true);
    if (fresh(l.poc)) this.hline(ctx, l.poc, x0, x1, C.pocLine, false);
    this.drawBars(ctx, p, l, w, { spine: v.w, dir: -1, len: c.len, dSpine: c.dSpine, dDir: -1 });
  }

  private drawBars(ctx: CanvasRenderingContext2D, p: ProfileData, l: Levels, w: Wanted,
                   g: { spine: number; dir: 1 | -1; len: number; dSpine: number; dDir: 1 | -1 }) {
    const v = this.view!, type = this.settings.type;
    const { bins, exact } = this.bins(p, v.D, l.poc);
    const n = bins.b.length;
    if (n === 0) return;

    // Scale to the longest bar of the WHOLE profile, also when only the rows around the screen are loaded.
    let maxTot = bins.maxTot;
    const whole = this.data(w, this.levelRow);
    if (whole && this.detail(w)?.clip) maxTot = Math.max(maxTot, peakDensity(whole) * bins.rowPrice);
    const volScale = maxTot > 0 ? g.len / maxTot : 0;
    const delScale = bins.maxDelta > 0 ? (g.len * (type === "dv" ? DELTA_SHARE : 1)) / bins.maxDelta : 0;

    // vertical layout in whole device pixels; on Auto everything is stacked from the POC bar, centred on its line
    const pitch = this.pitchDev();
    const gapPx = Math.max(1, Math.floor(v.vr));
    const rowPx = exact ? pitch : bins.rowPrice * v.D;
    const gap = rowPx >= 3 ? gapPx : 0;
    const kOf = (price: number) => Math.max(0, Math.min(n - 1, Math.floor((price - bins.low) / bins.rowPrice + 1e-9)));
    let pocK = exact ? Math.round((l.poc - bins.low) / bins.rowPrice - 0.5) : kOf(l.poc);
    if (!exact) {
      // fixed or tick rows: the highlighted bar is the longest one touching the POC window
      for (let k = kOf(l.poc - l.reach); k <= kOf(l.poc + l.reach * 0.999); k++) {
        if (bins.b[k] + bins.s[k] > bins.b[pocK] + bins.s[pocK]) pocK = k;
      }
    }
    // zoomed in past the level resolution, the whole busiest price row is the POC
    const band = bins.rowPrice < l.pocRow * 0.999 ? l.pocRow / 2 : 0;
    const isPoc = (k: number, mid: number) => k === pocK || (band > 0 && Math.abs(mid - l.poc) <= band);
    const pocTop = Math.round(this.y(l.poc)) - Math.floor((pitch - gap) / 2);
    const edge = (k: number) => (exact ? pocTop + (pocK + 1 - k) * pitch : Math.round(this.y(bins.low + k * bins.rowPrice)));
    const rowAt = (y: number) => (exact ? pocK + 1 - Math.ceil((y - pocTop) / pitch)
      : Math.floor((this.y(bins.low) - y) / v.D / bins.rowPrice));
    const kLo = Math.max(0, rowAt(v.h) - 2), kHi = Math.min(n - 1, rowAt(0) + 2);

    const bar = (spine: number, dir: 1 | -1, from: number, to: number, y: number, h: number) => {
      const a = Math.round(from), b = Math.round(to);
      if (b > a) ctx.fillRect(dir === 1 ? spine + a : spine - b, y, b - a, h);
    };

    for (let k = kLo; k <= kHi; k++) {
      const b = bins.b[k], s = bins.s[k], tot = b + s;
      if (tot <= 0) continue;
      const top = edge(k + 1), h = Math.max(1, edge(k) - top - gap);
      const mid = bins.low + (k + 0.5) * bins.rowPrice;
      const inside = mid >= l.val && mid <= l.vah;
      const d = b - s;

      if (type === "vol" || type === "dv") {
        ctx.fillStyle = isPoc(k, mid) ? C.poc : inside ? C.volIn : C.volOut;
        bar(g.spine, g.dir, 0, Math.max(1, tot * volScale), top, h);
      }
      if (type === "dv" || type === "delta") {
        ctx.fillStyle = d >= 0 ? (inside || type === "dv" ? C.buyIn : C.buyOut) : inside || type === "dv" ? C.sellIn : C.sellOut;
        const dl = Math.abs(d) * delScale;
        if (type === "dv") bar(g.dSpine, g.dDir, 0, dl, top, h);
        else bar(g.spine, g.dir, 0, dl, top, h);
      }
      if (type === "ba") {
        const ls = s * volScale, lt = Math.max(1, tot * volScale);
        ctx.fillStyle = inside ? C.sellIn : C.sellOut;
        bar(g.spine, g.dir, 0, ls, top, h);
        ctx.fillStyle = inside ? C.buyIn : C.buyOut;
        bar(g.spine, g.dir, ls, lt, top, h);
      }
      if (k === pocK && (type === "ba" || type === "delta")) {
        ctx.fillStyle = C.poc; // these bars carry buy/sell colours, so mark the POC row with a tab at its tip
        const tip = type === "ba" ? tot * volScale : Math.abs(d) * delScale;
        bar(g.spine, g.dir, tip, tip + Math.round(8 * v.hr), top, h);
      }
    }
  }

  /** POCs drawn as untested (nPOC) at the last redraw. */
  untested: number[] = [];

  private drawNakedLabels(ctx: CanvasRenderingContext2D) {
    if (!this.settings.naked) return;
    const v = this.view!;
    const right = (this.settings.periods.includes("vis") ? this.visColumns().left : v.w) - Math.round(8 * v.hr);
    ctx.save();
    ctx.font = `600 ${Math.round(10 * v.vr * ui.ts)}px Inter, "Segoe UI", system-ui, sans-serif`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const used: number[] = [];
    this.untested = [];
    for (const w of this.periodsWanted()) {
      const g = this.onScreen(w), l = this.levels(w);
      if (!g || !l || (this.live && w.to > this.live.now) || this.touchIndex(l.poc, w.to) >= 0) continue;
      this.untested.push(l.poc);
      const y = Math.round(this.y(l.poc)), hh = Math.round(7 * v.vr * ui.ts);
      const label = `nPOC ${l.poc.toFixed(this.ctx!.precision)}`;
      const tw = Math.ceil(ctx.measureText(label).width);
      const x = Math.max(right - tw, Math.round((g.x0 + Math.min(MAX_WIDTH, (g.x1 - g.x0) * WIDTH_SHARE) + 6) * v.hr));
      if (x + tw > v.w || y < hh * 2 || y > v.h || used.some((u) => Math.abs(u - y) < hh * 2)) continue;
      used.push(y);
      // just above its line, with a thin dark outline instead of a box that would hide candles
      ctx.lineWidth = 3 * v.vr;
      ctx.lineJoin = "round";
      ctx.strokeStyle = "rgba(11,14,19,0.9)";
      ctx.strokeText(label, x, y - hh);
      ctx.fillStyle = C.poc;
      ctx.fillText(label, x, y - hh);
    }
    ctx.restore();
  }

  private drawDrag(ctx: CanvasRenderingContext2D, w: number, h: number, hr: number) {
    if (!this.dragging) return;
    const a = Math.round(Math.max(0, Math.min(this.dragging.x0, this.dragging.x1) * hr));
    const b = Math.round(Math.min(w, Math.max(this.dragging.x0, this.dragging.x1) * hr));
    ctx.fillStyle = "rgba(47,129,247,0.12)";
    ctx.fillRect(a, 0, b - a, h);
    ctx.fillStyle = "rgba(47,129,247,0.8)";
    ctx.fillRect(a, 0, 1, h);
    ctx.fillRect(b - 1, 0, 1, h);
  }
}

// ------------------------------------------------------------------ helpers
const wkey = (w: { from: number; to: number }) => `${w.from}-${w.to}`;
/** The part of a period that lies in finished days before the engine's base. */
const histPart = (w: Wanted, e: Engine): Wanted => (w.to > e.base ? { kind: w.kind, from: w.from, to: e.base } : w);
const dkey = (base: number, clip: Clip | null) => `${base}|${clip ? `${clip.p0}:${clip.p1}` : ""}`;
const rkey = (r: Request) => `${wkey(r.w)}|${dkey(r.base, r.clip)}`;
/** Remove floating point dust (0.30000000000000004 -> 0.3). */
const clean = (x: number) => Number(x.toPrecision(12));

const peakCache = new WeakMap<ProfileData, number>();
/** Highest volume per unit of price, over price steps of five rows. */
function peakDensity(p: ProfileData): number {
  let m = peakCache.get(p);
  if (m === undefined) {
    m = 0;
    for (let i = 0; i < p.b.length; i += 5) {
      let t = 0;
      for (let j = i; j < Math.min(i + 5, p.b.length); j++) t += p.b[j] + p.s[j];
      m = Math.max(m, t / (5 * p.row));
    }
    peakCache.set(p, m);
  }
  return m;
}

/** Re-bin raw rows into bars of `rowPrice`; a raw row crossing a bar edge is split in proportion. */
export function rebin(p: ProfileData, rowPrice: number, center: number | null): Bins {
  const n = p.b.length, ratio = p.row / rowPrice;
  const aligned = center === null; // rowPrice is a whole multiple of p.row: bars start at multiples of rowPrice
  const start = p.r0 * p.row;
  const low = aligned ? clean(Math.floor(start / rowPrice + 1e-9) * rowPrice)
    : center - (Math.ceil((center - start) / rowPrice - 0.5) + 0.5) * rowPrice;
  const off = (start - low) / rowPrice;
  const m = n === 0 ? 0 : Math.ceil(off + n * ratio - 1e-6);
  const b = new Float64Array(m), s = new Float64Array(m);
  for (let i = 0; i < n; i++) {
    const tot = p.b[i] + p.s[i];
    if (tot === 0) continue;
    if (aligned) {
      const k = Math.min(m - 1, Math.floor(off + i * ratio + 1e-6));
      b[k] += p.b[i]; s[k] += p.s[i];
      continue;
    }
    const u0 = off + i * ratio, u1 = u0 + ratio;
    const k0 = Math.max(0, Math.min(m - 1, Math.floor(u0 + 1e-9))), k1 = Math.max(k0, Math.min(m - 1, Math.floor(u1 - 1e-9)));
    for (let k = k0; k <= k1; k++) {
      const f = k0 === k1 ? 1 : ((k === k1 ? u1 : k + 1) - (k === k0 ? u0 : k)) / ratio;
      b[k] += p.b[i] * f; s[k] += p.s[i] * f;
    }
  }
  let maxTot = 0, maxDelta = 0;
  for (let k = 0; k < m; k++) {
    maxTot = Math.max(maxTot, b[k] + s[k]);
    maxDelta = Math.max(maxDelta, Math.abs(b[k] - s[k]));
  }
  return { rowPrice, center, low, b, s, maxTot, maxDelta };
}

/**
 * POC and value area. `group` raw rows are always looked at together, through a sliding window, so the result does
 * not depend on where a price grid happens to start (round numbers would otherwise be cut in half).
 * POC = busiest raw row inside the busiest window. The value area grows from there, window by window, always
 * towards the side with more volume.
 */
export function computeLevels(p: ProfileData, group: number, va: number): Levels {
  const n = p.b.length;
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + p.b[i] + p.s[i];
  const sum = (a: number, b: number) => cum[Math.min(n, Math.max(0, b))] - cum[Math.min(n, Math.max(0, a))]; // rows a..b-1
  let w = 0;
  for (let i = 1; i + group <= n; i++) if (sum(i, i + group) > sum(w, w + group)) w = i;
  let poc = w;
  for (let i = w; i < Math.min(n, w + group); i++) if (sum(i, i + 1) > sum(poc, poc + 1)) poc = i;
  let lo = w, hi = Math.min(n, w + group); // value area = rows lo..hi-1
  const goal = (cum[n] * va) / 100;
  while (sum(lo, hi) < goal && (lo > 0 || hi < n)) {
    const up = hi < n ? sum(hi, hi + group) : -1, dn = lo > 0 ? sum(lo - group, lo) : -1;
    if (up >= dn) hi = Math.min(n, hi + group); else lo = Math.max(0, lo - group);
  }
  return {
    va, poc: clean((p.r0 + poc + 0.5) * p.row), reach: (group * p.row) / 2, pocRow: p.row, group,
    windowCenter: (p.r0 + w + Math.min(group, n) / 2) * p.row,
    vah: clean((p.r0 + hi) * p.row), val: clean((p.r0 + lo) * p.row),
  };
}

class ProfilePrimitive implements ISeriesPrimitive<Time> {
  private requestUpdateFn: (() => void) | null = null;
  private views: IPrimitivePaneView[];

  constructor(layer: ProfileLayer) {
    const make = (which: "profile" | "top") => ({
      draw: (target: CanvasRenderingTarget2D) => target.useBitmapCoordinateSpace((scope) => layer.draw(scope, which)),
    });
    const below = make("profile"), top = make("top");
    this.views = [
      { zOrder: () => "normal", renderer: () => below },
      { zOrder: () => "top", renderer: () => top },
    ];
  }
  attached(p: { requestUpdate: () => void }) { this.requestUpdateFn = p.requestUpdate; }
  detached() { this.requestUpdateFn = null; }
  paneViews() { return this.views; }
  requestUpdate() { this.requestUpdateFn?.(); }
}
