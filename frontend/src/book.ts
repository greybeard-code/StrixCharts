/**
 * The live order book in the browser: a full copy from the server, then every change, each numbered. A missing
 * number means a change was lost: the book says it is not valid and asks for a full copy, instead of being wrong.
 *
 * Kept separate from the ladder so a liquidity heatmap can use the same book later (listen to onChange: it gets the
 * changed levels and Binance's time of each update).
 */
import { unitFactor } from "./engine";

export type Side = "bids" | "asks";
export interface BookChange { time: number; b: [number, number][]; a: [number, number][]; full: boolean }

export class OrderBook {
  /** price units -> quantity units (the chart's units: price decimals dp, quantity decimals dq) */
  bids = new Map<number, number>();
  asks = new Map<number, number>();
  /** Binance's update id and time (ms) the book is at; our change number */
  u = 0;
  time = 0;
  seq = -1;
  /** false while waiting for a full copy (at the start, or after a change went missing) */
  valid = false;
  /** why there is no book right now (a replay: loading, or the files say nothing for that time) */
  note = "";
  gaps = 0;
  private listeners: ((c: BookChange) => void)[] = [];

  constructor(public dp: number, public dq: number, private askFull: () => void) {}

  onChange(fn: (c: BookChange) => void) { this.listeners.push(fn); }

  /** A replay: put the book exactly as the files had it (levels as [price units, quantity units]); null: not known now. */
  setState(time: number, bids: [number, number][] | null, asks: [number, number][] | null, note = "") {
    this.valid = !!bids && !!asks;
    this.note = this.valid ? "" : note;
    this.bids = new Map(bids ?? []);
    this.asks = new Map(asks ?? []);
    this.time = time;
    for (const fn of this.listeners) fn({ time, b: bids ?? [], a: asks ?? [], full: true });
  }

  /** A "book" message from the server. */
  apply(m: { kind: string; seq: number; prev?: number; u: number; E: number; dp: number; dq: number; b: [number, number][]; a: [number, number][] }) {
    const fp = unitFactor(m.dp, this.dp, "Order book prices"), fq = unitFactor(m.dq, this.dq, "Order book quantities");
    const conv = (l: [number, number][]) => l.map(([p, q]) => [p * fp, q * fq] as [number, number]);
    const b = conv(m.b), a = conv(m.a);
    if (m.kind === "snap") {
      this.bids = new Map(b);
      this.asks = new Map(a);
      this.valid = true;
    } else {
      if (!this.valid) return;            // waiting for a full copy: changes on top of a wrong book are useless
      if (m.prev !== this.seq) {          // a change is missing: the book would be wrong from here on
        this.valid = false;
        this.gaps++;
        this.askFull();
        return;
      }
      for (const [p, q] of b) { if (q) this.bids.set(p, q); else this.bids.delete(p); }
      for (const [p, q] of a) { if (q) this.asks.set(p, q); else this.asks.delete(p); }
      if (++this.changes % 600 === 0) this.prune();
    }
    this.seq = m.seq;
    this.u = m.u;
    this.time = m.E;
    for (const fn of this.listeners) fn({ time: m.E, b, a, full: m.kind === "snap" });
  }

  private changes = 0;
  /** Levels further than 5% from the price only grow the book (Binance reports changes far away too): dropped. */
  private prune() {
    const mid = (this.bestBid() + this.bestAsk()) / 2;
    if (!Number.isFinite(mid)) return;
    for (const p of this.bids.keys()) if (p < mid * 0.95) this.bids.delete(p);
    for (const p of this.asks.keys()) if (p > mid * 1.05) this.asks.delete(p);
  }

  bestBid() { let x = -Infinity; for (const p of this.bids.keys()) if (p > x) x = p; return x; }
  bestAsk() { let x = Infinity; for (const p of this.asks.keys()) if (p < x) x = p; return x; }

  /** The n best levels of a side, best first: [price units, quantity units]. */
  top(side: Side, n: number): [number, number][] {
    const m = side === "bids" ? this.bids : this.asks;
    return [...m.entries()].sort((x, y) => (side === "bids" ? y[0] - x[0] : x[0] - y[0])).slice(0, n);
  }

  /** Quantity resting in [lo, hi) price units on a side (steps through the ticks in between). */
  sum(side: Side, lo: number, hi: number, tick: number): number {
    const m = side === "bids" ? this.bids : this.asks;
    let s = 0;
    for (let p = lo; p < hi; p += tick) s += m.get(p) ?? 0;
    return s;
  }
}
