/**
 * The order book ladder (DOM): live mode, or a replay of futures with depth files. One row per price (grouped):
 *   Sells | Bids | Price | Asks | Buys | Volume
 * Bids / Asks: resting orders now (from the live order book), with size bars, heat shading and a stronger colour
 * for walls. Sells / Buys: traded at market at that price over a recent window. Volume: traded at that price today.
 * The last trade price is highlighted and trades that just hit a price flash briefly. The ladder keeps itself
 * centred on the price until it is scrolled; Centre (or the C key) brings it back.
 */
import type { OrderBook } from "./book";
import { dayStartOf } from "./session";
import type { Engine, Trade } from "./engine";
import { fmtCell } from "./footprint";
import { ui } from "./ui";

const FONT = 'Inter, "Segoe UI", system-ui, sans-serif';
const MONO = '"JetBrains Mono", "Cascadia Mono", Consolas, monospace';
const C = {
  bg: "#0b0e13", grid: "rgba(255,255,255,0.04)", text: "#c9d1d9", muted: "#6e7681",
  bid: [38, 166, 154], ask: [239, 83, 80], wallBid: "#3fe0c5", wallAsk: "#ff6b66",
  price: "#e6edf3", last: "#e3b341", vol: "rgba(140,150,170,0.28)",
};
const FLASH_MS = 800;

/** Price groupings (in price) per symbol; the first of each list is the default. Others: from the tick. */
export const GROUPINGS: Record<string, { def: number; list: number[] }> = {
  BTCUSDT: { def: 1, list: [0.1, 0.5, 1, 5, 10, 25, 50] },
  ETHUSDT: { def: 0.1, list: [0.01, 0.05, 0.1, 0.5, 1, 5] },
  SOLUSDT: { def: 0.01, list: [0.01, 0.02, 0.05, 0.1, 0.5] },
};
export function groupings(symbol: string, tick: number) {
  // (a book of 10 levels a side is a few ticks deep: the first row is one tick)
  return GROUPINGS[symbol] ?? { def: tick, list: [1, 2, 4, 10, 20, 40].map((k) => Number((k * tick).toFixed(10))) };
}

export interface LadderFeed {
  book: OrderBook;
  engine: () => Engine;
  /** the symbol's tick and display decimals */
  tick: number;
  precision: number;
}

export class Ladder {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private note: HTMLElement;
  private centreBtn: HTMLButtonElement;
  feed: LadderFeed | null = null;
  group = 1;
  window = 300;                       // seconds of the Sells / Buys columns
  private centreRow = NaN;            // row (price / group) in the middle of the panel
  private auto = true;                // follows the price
  private lastPrice = NaN;            // price units
  private flashes: { ms: number; p: number; q: number; sell: boolean }[] = [];
  private dirty = true;
  private raf = 0;
  private flashTimer: number | undefined;
  /** last drawn rows, for tests: [price, bid, ask, sells, buys, volume] */
  shown: number[][] = [];
  drawMs = 0;

  constructor(el: HTMLElement) {
    this.el = el;
    this.canvas = el.querySelector("canvas")!;
    this.note = el.querySelector(".dom-note")!;
    this.centreBtn = el.querySelector(".dom-centre")!;
    this.centreBtn.onclick = () => { this.centreBtn.blur(); this.recentre(); };
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (!Number.isFinite(this.centreRow)) return;
      this.centreRow += Math.sign(e.deltaY) * Math.max(1, Math.round(Math.abs(e.deltaY) / 40));
      this.auto = false;
      this.centreBtn.classList.add("active");
      this.invalidate();
    }, { passive: false });
    new ResizeObserver(() => this.invalidate()).observe(this.canvas);
  }

  attach(feed: LadderFeed) {
    this.feed = feed;
    this.flashes = [];
    this.lastPrice = NaN;
    this.recentre();
    feed.book.onChange(() => this.invalidate());
  }

  detach() {
    this.feed = null;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** New trades from the live stream: last price and flashes. */
  trades(ts: Trade[]) {
    if (!ts.length) return;
    const now = performance.now();
    for (const t of ts) this.flashes.push({ ms: now, p: t.p, q: t.q, sell: t.sell });
    this.lastPrice = ts[ts.length - 1].p;
    if (this.flashTimer === undefined) this.flashTimer = window.setInterval(() => this.invalidate(), 100);
    this.invalidate();
  }

  /** The last traded price (price units), when it does not come from a trade stream (a replay). */
  setLast(p: number) {
    if (p === this.lastPrice || (Number.isNaN(p) && Number.isNaN(this.lastPrice))) return;
    this.lastPrice = p;
    this.invalidate();
  }

  recentre() {
    this.auto = true;
    this.centreRow = NaN;
    this.centreBtn.classList.remove("active");
    this.invalidate();
  }

  setGroup(g: number) { this.group = g; this.centreRow = NaN; this.invalidate(); }

  invalidate() {
    this.dirty = true;
    if (!this.raf && this.feed) this.raf = requestAnimationFrame(() => { this.raf = 0; if (this.dirty) this.draw(); });
  }

  private draw() {
    this.dirty = false;
    const f = this.feed;
    if (!f) return;
    const t0 = performance.now();
    const book = f.book, e = f.engine();
    const pScale = 10 ** book.dp, qScale = 10 ** book.dq;
    const gU = Math.max(1, Math.round(this.group * pScale)), tickU = Math.max(1, Math.round(f.tick * pScale));
    const dpr = window.devicePixelRatio || 1;
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    if (W < 10 || H < 10) return;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr); this.canvas.height = Math.round(H * dpr);
    }
    const ctx = this.canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, W, H);

    if (!book.valid) {
      this.note.textContent = book.note || (book.gaps ? "An order book update went missing: rebuilding the book..." : "Loading the order book...");
      this.note.classList.remove("hidden");
      return;
    }
    // the price to centre on: the last trade, else the middle of the spread
    const bb = book.bestBid(), ba = book.bestAsk();
    const ref = Number.isFinite(this.lastPrice) ? this.lastPrice : (bb + ba) / 2;
    if (!Number.isFinite(ref)) return;
    const rowH = Math.round(17 * ui.ts), rows = Math.max(1, Math.floor(H / rowH) - 1); // (first row: column names)
    const refRow = Math.floor(ref / gU);
    if (!Number.isFinite(this.centreRow)) this.centreRow = refRow;
    if (this.auto && Math.abs(refRow - this.centreRow) > rows * 0.2) this.centreRow = refRow; // keep it near the middle
    const top = this.centreRow + Math.floor(rows / 2);

    // columns: Sells | Bids | Price | Asks | Buys | Volume
    const k = ui.ts, cw = [54, 68, 74, 68, 54, 60].map((w) => w * k), tot = cw.reduce((a, b) => a + b, 0);
    const sc = W / tot, xs: number[] = []; let x = 0;
    for (const w of cw) { xs.push(x); x += w * sc; }
    const colW = (i: number) => cw[i] * sc;

    // traded at market: recent window and today (the engine's own price profiles, kept up to date incrementally)
    const now = e.now, day0 = Math.max(e.base, dayStartOf(now - 1)); // (the day: a trading session for futures)
    const recent = e.profile("dom-recent", Math.max(e.base, now - this.window), now + 1, this.group, null);
    const today = e.profile("dom-today", day0, now + 1, this.group, null);
    const at = (pr: { r0: number; b: ArrayLike<number>; s: ArrayLike<number> }, r: number): [number, number] => {
      const i = r - pr.r0; return i >= 0 && i < pr.b.length ? [pr.b[i], pr.s[i]] : [0, 0];
    };

    // rows' values, and the scale for the size bars
    const vals: number[][] = [];
    let maxQ = 0, maxV = 0;
    const qs: number[] = [];
    for (let i = 0; i < rows; i++) {
      const r = top - i, lo = r * gU;
      const bid = book.sum("bids", lo, lo + gU, tickU) / qScale, ask = book.sum("asks", lo, lo + gU, tickU) / qScale;
      const [rb, rs] = at(recent, r), [db, ds] = at(today, r);
      vals.push([r * gU / pScale, bid, ask, rs, rb, db + ds]);
      maxQ = Math.max(maxQ, bid, ask); maxV = Math.max(maxV, db + ds);
      if (bid) qs.push(bid); if (ask) qs.push(ask);
    }
    qs.sort((a, b) => a - b);
    const typical = qs.length ? qs[Math.floor(qs.length / 2)] : 0, bigCut = qs.length ? qs[Math.floor(qs.length * 0.95)] : Infinity;
    const isWall = (q: number) => q > 0 && q >= 4 * typical && q >= bigCut;

    // flashes of the trades that just hit each row
    const tNow = performance.now();
    this.flashes = this.flashes.filter((f) => tNow - f.ms < FLASH_MS);
    if (!this.flashes.length && this.flashTimer !== undefined) { clearInterval(this.flashTimer); this.flashTimer = undefined; }
    const flash = new Map<number, { b: number; s: number; age: number }>();
    for (const fl of this.flashes) {
      const r = Math.floor(fl.p / gU), m = flash.get(r) ?? { b: 0, s: 0, age: Infinity };
      if (fl.sell) m.s += fl.q / qScale; else m.b += fl.q / qScale;
      m.age = Math.min(m.age, tNow - fl.ms);
      flash.set(r, m);
    }

    const fs = Math.round(11.5 * ui.ts);
    ctx.textBaseline = "middle";
    const lastRow = Number.isFinite(this.lastPrice) ? Math.floor(this.lastPrice / gU) : NaN;
    for (let i = 0; i < rows; i++) {
      const r = top - i, y = (i + 1) * rowH, cy = y + rowH / 2, [price, bid, ask, sells, buys, vol] = vals[i];
      ctx.fillStyle = C.grid;
      ctx.fillRect(0, y + rowH - 1, W, 1);
      // volume today: grey bar
      if (vol > 0 && maxV > 0) { ctx.fillStyle = C.vol; ctx.fillRect(xs[5] + 2, y + 2, (colW(5) - 4) * vol / maxV, rowH - 4); }
      // resting bids / asks: heat shading, size bar from the price column outwards, walls stronger
      for (const [q, col, rgb, wall] of [[bid, 1, C.bid, C.wallBid], [ask, 3, C.ask, C.wallAsk]] as const) {
        if (!q) continue;
        const rel = maxQ ? q / maxQ : 0;
        ctx.fillStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(0.05 + 0.22 * Math.sqrt(rel)).toFixed(3)})`;
        ctx.fillRect(xs[col], y, colW(col), rowH - 1);
        const bw = (colW(col) - 2) * rel;
        ctx.fillStyle = isWall(q) ? wall : `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.55)`;
        if (col === 1) ctx.fillRect(xs[col] + colW(col) - 1 - bw, y + 2, bw, rowH - 5);
        else ctx.fillRect(xs[col] + 1, y + 2, bw, rowH - 5);
      }
      // trades that just hit this price
      const fl = flash.get(r);
      if (fl) {
        const a = Math.max(0, 1 - fl.age / FLASH_MS) * 0.75;
        if (fl.s) { ctx.fillStyle = `rgba(239,83,80,${a.toFixed(3)})`; ctx.fillRect(xs[0], y, colW(0), rowH - 1); }
        if (fl.b) { ctx.fillStyle = `rgba(38,166,154,${a.toFixed(3)})`; ctx.fillRect(xs[4], y, colW(4), rowH - 1); }
      }
      // price: the last trade highlighted, the spread marked
      if (r === lastRow) { ctx.fillStyle = C.last; ctx.fillRect(xs[2] + 1, y + 1, colW(2) - 2, rowH - 2); }
      ctx.font = `${r === lastRow ? "700 " : ""}${fs}px ${MONO}`;
      ctx.textAlign = "center";
      ctx.fillStyle = r === lastRow ? "#0b0e13" : C.price;
      ctx.fillText(price.toFixed(Math.max(f.precision, decimals(this.group))), xs[2] + colW(2) / 2, cy);
      // numbers
      ctx.font = `${fs}px ${MONO}`;
      const num = (v: number, col: number, color: string, align: "left" | "right", bold = false) => {
        if (!v) return;
        ctx.font = `${bold ? "700 " : ""}${fs}px ${MONO}`;
        ctx.textAlign = align;
        ctx.fillStyle = color;
        ctx.fillText(v < 0.01 ? v.toFixed(3) : fmtCell(v), align === "right" ? xs[col] + colW(col) - 4 : xs[col] + 4, cy);
      };
      num(fl?.s || sells, 0, fl?.s ? "#ffffff" : "#e8837f", "right", !!fl?.s);
      num(bid, 1, isWall(bid) ? "#ffffff" : C.text, "right", isWall(bid));
      num(ask, 3, isWall(ask) ? "#ffffff" : C.text, "left", isWall(ask));
      num(fl?.b || buys, 4, fl?.b ? "#ffffff" : "#5cc8b8", "left", !!fl?.b);
      num(vol, 5, C.muted, "right");
    }
    // column names (the window of Sells / Buys in them)
    ctx.fillStyle = "#11161e";
    ctx.fillRect(0, 0, W, rowH);
    ctx.font = `600 ${Math.round(10.5 * ui.ts)}px ${FONT}`;
    ctx.textAlign = "center";
    ctx.fillStyle = C.muted;
    const win = this.window >= 3600 ? `${this.window / 3600}h` : `${this.window / 60}m`;
    ["Sells " + win, "Bids", "Price", "Asks", "Buys " + win, "Vol today"].forEach((name, i) => ctx.fillText(name, xs[i] + colW(i) / 2, rowH / 2));
    // column lines
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    for (let i = 1; i < xs.length; i++) ctx.fillRect(Math.round(xs[i]), 0, 1, H);
    this.note.classList.toggle("hidden", !today.incomplete);
    if (today.incomplete) this.note.textContent = "Volume today: still filling in (striped part of the chart)";
    this.shown = vals;
    this.drawMs = performance.now() - t0;
  }
}

function decimals(x: number) {
  const s = String(x);
  return s.includes(".") ? s.length - s.indexOf(".") - 1 : 0;
}
