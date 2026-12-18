/**
 * Liquidity heatmap: the resting orders of the live order book over time (or of a replay's book, as the replay plays),
 * drawn behind the candles.
 * Brighter = more size waiting at that price.
 *
 * Binance has no free order book history, so it only covers the time since live started. It is kept in memory with
 * a fixed limit: COLS columns of ROWS price rows each (about 10 MB). A column starts as one second; when all columns
 * are used, neighbouring columns are merged (averaged) and each column then covers twice the time. So it can run all
 * day without growing, and older time simply gets coarser.
 */
import type { IChartApi, IPanePrimitive, IPrimitivePaneRenderer, IPrimitivePaneView, Time } from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import type { OrderBook } from "./book";
import { ui } from "./ui";

const ROWS = 1024;   // price rows per column, centred on the price at that moment
const COLS = 2400;   // columns kept (merged in pairs when full)
const SAMPLE_MS = 250; // the newest column is refreshed this often
const CELL = 2;      // drawn in blocks of 2x2 screen pixels (then scaled up)

interface Col { t: number; lo: number; d: Float32Array }

export interface HeatmapHost {
  /** time (UTC s) at x, and price at y, in the price pane (media pixels) */
  t: (x: number) => number | null;
  x: (t: number) => number | null;
  p: (y: number) => number | null;
}

export class Heatmap {
  enabled = true;
  /** 0-100: how bright smaller resting size is (higher = more of the book visible) */
  liquidity = 50;
  /** 0-100: how soon the biggest sizes reach full brightness (higher = more levels at full brightness) */
  top = 50;

  private book: OrderBook | null = null;
  private bucket = 1;     // row height in price units of the book
  private unit = 1;       // price units per price (10^dp)
  private cols: Col[] = [];
  private pool: Float32Array[] = [];
  private period = 1;     // seconds per column
  private timer: number | undefined;
  private version = 0;
  private prim: HeatPrimitive;
  /** time (UTC s) the heatmap starts at (live start, or the moment it was switched on) */
  since: number | null = null;
  /** what `since` is called in the note on the chart */
  origin = "live start";
  /** a replay pushes its own time (`push`); nothing is sampled on a timer */
  private manual = false;
  /** a column also covers this many seconds after it when no newer one follows (a replay jumping ahead of its columns) */
  private hold = 0;

  // drawing cache
  private canvas = document.createElement("canvas");
  private key = "";

  constructor(private chart: IChartApi, private host: HeatmapHost) {
    this.prim = new HeatPrimitive(this);
    chart.panes()[0].attachPrimitive(this.prim);
  }

  reattach() { try { this.chart.panes()[0].attachPrimitive(this.prim); } catch { /* attached */ } }

  /** Follow an order book (bucket = row height in prices; dp = the book's price decimals). Same book: nothing.
   * replay: the caller says when time moved (`push`) instead of a timer sampling it. */
  attach(book: OrderBook, bucket: number, dp: number, replay = false) {
    if (this.book === book) return;
    this.detach();
    this.book = book;
    this.manual = replay;
    this.hold = replay ? 20 : 0;
    this.origin = replay ? "replay start" : "live start";
    this.unit = 10 ** dp;
    this.bucket = Math.max(1, Math.round(bucket * this.unit));
    if (!replay) this.timer = window.setInterval(() => this.sample(), SAMPLE_MS);
  }

  /** A replay: the book as it stood at the end of second t (UTC s) goes into that second's column. */
  push(b: OrderBook, t: number) {
    if (!this.manual || !this.book || !b.valid) return;
    this.take(b, t);
  }

  /** Stop and forget everything (another symbol, live ended). */
  detach() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.book = null;
    for (const c of this.cols) this.pool.push(c.d);
    this.cols = [];
    this.period = 1;
    this.since = null;
    this.version++;
    this.redraw();
  }

  get attached() { return this.book !== null; }
  redraw() { this.prim.requestUpdate(); }

  /** Memory in use (bytes) and the seconds each column covers (for the tests and the settings note). */
  stats() { return { cols: this.cols.length, bytes: (this.cols.length + this.pool.length) * ROWS * 4, period: this.period, since: this.since }; }

  // ---------------------------------------------------------------- sampling
  private sample() {
    const b = this.book;
    if (!b || !b.valid || !b.time) return;
    this.take(b, b.time / 1000);
  }

  private take(b: OrderBook, now: number) {
    const bid = b.bestBid(), ask = b.bestAsk();
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) return;
    let slot = Math.floor(now / this.period) * this.period;
    let c: Col | undefined = this.cols[this.cols.length - 1];
    if (c && slot < c.t) {
      if (!this.manual) return; // (Binance's clock never goes back; just in case)
      // the replay went back: start over from here
      for (const x of this.cols) this.pool.push(x.d);
      this.cols = []; this.period = 1; this.since = null; this.version++;
      slot = Math.floor(now);
      c = undefined;
    }
    if (!c || c.t !== slot) {
      if (this.cols.length >= COLS) {
        this.merge();
        // columns now cover twice the time: the newest one may already cover this moment
        slot = Math.floor(now / this.period) * this.period;
        c = this.cols[this.cols.length - 1];
      }
      if (!c || c.t !== slot) {
        c = { t: slot, lo: 0, d: this.pool.pop() ?? new Float32Array(ROWS) };
        this.cols.push(c);
        this.since ??= now;
      }
    }
    // the newest column always shows the book as it is now
    const bk = this.bucket;
    c.lo = Math.floor((bid + ask) / 2 / bk) - ROWS / 2;
    const d = c.d, lo = c.lo;
    d.fill(0);
    for (const m of [b.bids, b.asks]) {
      for (const [p, q] of m) {
        const r = Math.floor(p / bk) - lo;
        if (r >= 0 && r < ROWS) d[r] += q;
      }
    }
    this.version++;
    this.redraw();
  }

  /** All columns used: merge neighbours (average), so each covers twice the time. */
  private merge() {
    const np = this.period * 2, out: Col[] = [];
    for (let i = 0; i < this.cols.length;) {
      const a = this.cols[i], slot = Math.floor(a.t / np) * np;
      const b = i + 1 < this.cols.length && Math.floor(this.cols[i + 1].t / np) * np === slot ? this.cols[i + 1] : null;
      if (b) {
        // average the two on a's rows (b may be centred a little differently)
        const sh = b.lo - a.lo, ad = a.d, bd = b.d;
        for (let r = 0; r < ROWS; r++) {
          const rb = r - sh;
          ad[r] = (ad[r] + (rb >= 0 && rb < ROWS ? bd[rb] : 0)) / 2;
        }
        this.pool.push(bd);
        i += 2;
      } else i += 1;
      a.t = slot;
      out.push(a);
    }
    this.cols = out;
    this.period = np;
  }

  // ---------------------------------------------------------------- drawing
  /** The column showing time t (the newest one also reaches to the right edge: the book as it is now). */
  private colAt(t: number): number {
    const c = this.cols, n = c.length;
    if (!n || t < c[0].t) return -1;
    if (t >= c[n - 1].t) return !this.manual || t < c[n - 1].t + Math.max(this.period, this.hold) ? n - 1 : -1; // (a replay has no "now" to the right)
    let lo = 0, hi = n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (c[m].t <= t) lo = m; else hi = m - 1; }
    return t < c[lo].t + Math.max(this.period, this.hold) ? lo : -1;
  }

  draw(target: CanvasRenderingTarget2D) {
    if (!this.enabled || !this.cols.length) return;
    target.useBitmapCoordinateSpace(({ context: ctx, bitmapSize, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
      const mw = bitmapSize.width / hr, mh = bitmapSize.height / vr;
      const W = Math.ceil(mw / CELL), H = Math.ceil(mh / CELL);
      if (W <= 0 || H <= 0) return;
      const h = this.host;
      const t0 = h.t(CELL / 2), t1 = h.t(mw - CELL / 2), p0 = h.p(CELL / 2), p1 = h.p(mh - CELL / 2);
      if (t0 === null || t1 === null || p0 === null || p1 === null) return;
      const key = `${W}x${H}|${t0}|${t1}|${p0}|${p1}|${this.version}|${this.liquidity}|${this.top}`;
      if (key !== this.key) { this.key = key; this.render(W, H); }
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(this.canvas, 0, 0, W, H, 0, 0, W * CELL * hr, H * CELL * vr);
      // where it starts: it only covers the time since live (or the replay) started
      const sx = this.since !== null ? h.x(this.since) : null;
      if (sx !== null && sx > 2 && sx < mw - 2) {
        const x = Math.round(sx * hr);
        ctx.fillStyle = "rgba(139,148,158,0.55)";
        for (let y = 0; y < bitmapSize.height; y += Math.round(8 * vr)) ctx.fillRect(x, y, Math.max(1, Math.round(hr)), Math.round(4 * vr));
        const fs = Math.round(11 * ui.ts * vr);
        ctx.font = `${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
        ctx.textBaseline = "bottom";
        ctx.fillStyle = "rgba(139,148,158,0.9)";
        const hhmm = new Date(this.since! * 1000).toISOString().slice(11, 16);
        const right = `heatmap from ${hhmm} UTC (${this.origin}) →`, left = `← no heatmap before ${hhmm} UTC (${this.origin})`;
        const y = bitmapSize.height - Math.round(6 * vr);
        if (x + Math.round(5 * hr) + ctx.measureText(right).width < bitmapSize.width - Math.round(4 * hr)) {
          ctx.fillText(right, x + Math.round(5 * hr), y);
        } else {
          ctx.textAlign = "right";
          ctx.fillText(left, x - Math.round(5 * hr), y);
        }
      }
      ctx.restore();
    });
  }

  private vals = new Float32Array(0);
  private colOf = new Int32Array(0);
  private rowOf = new Int32Array(0);
  private rowHi = new Int32Array(0);
  private prefix = new Float64Array(ROWS + 1);
  private sampleBuf = new Float32Array(4096);

  /** Build the image (one pixel per CELL x CELL block). */
  /** time the last image took to build (ms) */
  renderMs = 0;

  private render(W: number, H: number) {
    const t0 = performance.now();
    const h = this.host;
    if (this.colOf.length < W) this.colOf = new Int32Array(W);
    if (this.rowOf.length < H) this.rowOf = new Int32Array(H);
    if (this.vals.length < W * H) this.vals = new Float32Array(W * H);
    for (let i = 0; i < W; i++) { const t = h.t((i + 0.5) * CELL); this.colOf[i] = t === null ? -1 : this.colAt(t); }
    // the rows each block covers: from the price at its bottom edge up to the one at its top edge
    if (this.rowHi.length < H) this.rowHi = new Int32Array(H);
    for (let j = 0; j < H; j++) {
      const top = h.p(j * CELL), bot = h.p((j + 1) * CELL);
      if (top === null || bot === null) { this.rowOf[j] = 1; this.rowHi[j] = 0; continue; }
      const a = Math.floor(bot * this.unit / this.bucket), b = Math.floor(top * this.unit / this.bucket);
      this.rowOf[j] = Math.min(a, b); this.rowHi[j] = Math.max(a, b);
    }
    // values, and a sample of the non-empty ones to find what counts as "a lot" in view
    const v = this.vals, sb = this.sampleBuf;
    let ns = 0, seen = 0;
    const pre = this.prefix;
    let preCol = -2;
    for (let i = 0; i < W; i++) {
      const ci = this.colOf[i];
      const c = ci >= 0 ? this.cols[ci] : null;
      if (c && ci !== preCol) { // running totals of this column's rows: any band of rows is then one subtraction
        preCol = ci;
        pre[0] = 0;
        for (let r = 0; r < ROWS; r++) pre[r + 1] = pre[r] + c.d[r];
      }
      for (let j = 0; j < H; j++) {
        let x = 0;
        if (c) {
          const r0 = Math.max(0, this.rowOf[j] - c.lo), r1 = Math.min(ROWS - 1, this.rowHi[j] - c.lo);
          if (r1 >= r0) x = pre[r1 + 1] - pre[r0];
        }
        v[j * W + i] = x;
        if (x > 0) { seen++; if (ns < sb.length) sb[ns++] = x; else { const k = (Math.random() * seen) | 0; if (k < sb.length) sb[k] = x; } }
      }
    }
    if (this.canvas.width < W) this.canvas.width = W;
    if (this.canvas.height < H) this.canvas.height = H;
    const ctx = this.canvas.getContext("2d")!;
    const img = ctx.createImageData(W, H), px = img.data;
    if (ns) {
      const s = sb.subarray(0, ns).sort();
      const ref = s[Math.min(ns - 1, Math.floor(ns * 0.985))];
      const sat = ref * 2 ** ((50 - this.top) / 25);          // top contrast: the size shown at full brightness
      const gamma = 2 ** ((50 - this.liquidity) / 35);        // liquidity contrast: how bright the smaller sizes are
      const inv = 1 / Math.max(sat, 1e-9);
      for (let k = 0; k < W * H; k++) {
        const x = v[k];
        if (x <= 0) continue;
        const f = Math.min(1, x * inv) ** gamma;
        const li = (f * 255) | 0, o = k * 4, q = li * 4;
        px[o] = LUT[q]; px[o + 1] = LUT[q + 1]; px[o + 2] = LUT[q + 2]; px[o + 3] = LUT[q + 3];
      }
    }
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.putImageData(img, 0, 0);
    this.renderMs = performance.now() - t0;
  }
}

/** Colours for the dark theme: faint navy for little size, through blue and teal, to amber and near white for the
 * biggest. Never fully opaque, and the candles are drawn on top of it. */
const LUT = (() => {
  const stops: [number, number, number, number, number][] = [
    [0.00, 10, 25, 60, 0],
    [0.08, 18, 45, 110, 50],
    [0.30, 25, 95, 185, 100],
    [0.55, 20, 170, 190, 150],
    [0.80, 235, 190, 60, 195],
    [1.00, 255, 245, 215, 225],
  ];
  const out = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const f = i / 255;
    let k = 0;
    while (k < stops.length - 2 && f > stops[k + 1][0]) k++;
    const [fa, ...a] = stops[k], [fb, ...b] = stops[k + 1], u = (f - fa) / (fb - fa);
    for (let c = 0; c < 4; c++) out[i * 4 + c] = a[c] + (b[c] - a[c]) * u;
  }
  return out;
})();

class HeatPrimitive implements IPanePrimitive<Time> {
  private req: (() => void) | null = null;
  private view: IPrimitivePaneView;
  constructor(owner: Heatmap) {
    const renderer: IPrimitivePaneRenderer = { draw: () => {}, drawBackground: (t) => owner.draw(t) };
    this.view = { zOrder: () => "bottom", renderer: () => renderer };
  }
  attached(p: { requestUpdate: () => void }) { this.req = p.requestUpdate; }
  detached() { this.req = null; }
  paneViews() { return [this.view]; }
  requestUpdate() { this.req?.(); }
}
