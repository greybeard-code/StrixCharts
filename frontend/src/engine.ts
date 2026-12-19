/**
 * The trade engine: takes in slices of new trades and keeps every feature up to date.
 *
 * It knows nothing about charts or networks. Replay feeds it from disk; live mode feeds it from Binance.
 * It holds data from `base` (a UTC midnight) up to `now`, and nothing after `now` - so nothing computed from it
 * can look into the future. Finished days before `base` come from the server.
 *
 * A slice is a short piece of time (a second in replay; live may use shorter ones): open/high/low/close, buy/sell
 * volume, trade and order counts, the running delta's extremes, the volume at each price, and its big orders.
 * Everything below only ever ADDS slices, so any slice length gives the same result.
 *
 * Slices built from Binance's 1-minute candles (for time whose single trades are not loaded yet) carry flag 1: they
 * give exact candles, volume, delta, CVD closes and VWAP, but no price rows or orders, so whatever needs those is
 * reported as incomplete.
 *
 * Prices and quantities are whole numbers of the smallest unit (price * 10^dp, quantity * 10^dq): sums are exact.
 */
import { dayKey, dayStartOf } from "./session.ts";

/** Slices in columns. `cells[i]` = how many (price, buy, sell) rows belong to slice i. */
export interface Feed {
  ts: Int32Array; o: Int32Array; h: Int32Array; l: Int32Array; c: Int32Array; dhi: Int32Array; dlo: Int32Array;
  bv: Uint32Array; sv: Uint32Array; n: Uint32Array; no: Uint32Array; cells: Uint32Array;
  cp: Int32Array; cb: Uint32Array; cs: Uint32Array;
  bigMs: Float64Array; bigVwap: Float64Array; bigQ: Float64Array;
  bigPmin: Int32Array; bigPmax: Int32Array; bigN: Uint32Array; bigSell: Uint32Array;
  /** Optional: 1 = slice made from a 1-minute candle; qv = its quote volume (sum of price x quantity). */
  flag?: Uint8Array; qv?: Float64Array;
}

export interface Candles {
  t: number[]; o: number[]; h: number[]; l: number[]; c: number[];
  v: number[]; bv: number[]; sv: number[]; n: number[];
  cvd_o: number[]; cvd_h: number[]; cvd_l: number[]; cvd_c: number[];
  /** 1 = (partly) made from 1-minute candles: no price rows, no orders (engine candles only). */
  inc?: number[];
}

export interface BigDay { t: number; orders: number; floor: number; thresholds: Record<string, number> }
export interface BigTrades {
  t: number[]; sell: number[]; q: number[]; n: number[]; p: number[]; pmin: number[]; pmax: number[];
  days: BigDay[];
}

export interface ProfileRows { from: number; to: number; row: number; r0: number; b: ArrayLike<number>; s: ArrayLike<number>; incomplete?: boolean }
export interface FPCandle { r0: number; b: Float64Array; s: Float64Array; poc: number; maxSide: number }
export interface VwapPoints { t: number[]; vwap: (number | null)[]; sd: (number | null)[]; full_from: number }

export interface EngineOptions {
  base: number;                       // UTC midnight, seconds
  dp: number; dq: number;             // price / quantity decimals
  strengths: Record<string, number>;  // automatic big trade filter: name -> top %
  floorPct: number;                   // big orders are complete down to this top %
}

const DAY = 86400;

// ------------------------------------------------------------------ growable typed arrays
interface Arr { length: number; set(a: ArrayLike<number>, off?: number): void; [i: number]: number }

class Col<T extends Arr> {
  a: T;
  len = 0;
  make: (n: number) => T;
  constructor(make: (n: number) => T, cap = 4096) { this.make = make; this.a = make(cap); }
  append(src: { subarray(a: number, b: number): ArrayLike<number> }, from: number, to: number) {
    const n = to - from;
    this.reserve(this.len + n);
    this.a.set(src.subarray(from, to), this.len);
    this.len += n;
  }
  push(v: number) { this.reserve(this.len + 1); this.a[this.len++] = v; }
  reserve(n: number) {
    if (n <= this.a.length) return;
    const b = this.make(Math.max(n, Math.ceil(this.a.length * 1.7)));
    b.set(this.a);
    this.a = b;
  }
  /** Forget the first k entries. */
  drop(k: number) {
    const b = this.make(Math.max(4096, Math.ceil((this.len - k) * 1.3)));
    for (let i = k; i < this.len; i++) b[i - k] = this.a[i];
    this.a = b;
    this.len -= k;
  }
}
const i32 = () => new Col<Int32Array>((n) => new Int32Array(n));
const u32 = () => new Col<Uint32Array>((n) => new Uint32Array(n));
const f64 = () => new Col<Float64Array>((n) => new Float64Array(n));
const u8 = () => new Col<Uint8Array>((n) => new Uint8Array(n));

/** "top pct %" of `orders` as a count (the server uses the same formula). */
export const topCount = (orders: number, pct: number) => Math.max(1, Math.floor((orders * pct) / 100 + 0.5));

// ------------------------------------------------------------------ engine
export class Engine {
  base: number;
  /** Everything strictly before this moment (UTC seconds) has been taken in. */
  now: number;
  /** Changes whenever data is added. */
  version = 0;
  dp: number;
  dq: number;
  pScale: number;
  qScale: number;
  /** First price seen; VWAP sums are centred on it to stay precise. */
  pRef = NaN;

  ts = i32(); o = i32(); h = i32(); l = i32(); c = i32(); dhi = i32(); dlo = i32();
  bv = u32(); sv = u32(); n = u32(); no = u32();
  /** cellEnd[i] = end of slice i's rows in cp/cb/cs (they start where slice i-1 ended). */
  cellEnd = f64();
  cp = i32(); cb = u32(); cs = u32();
  /** Running sums for VWAP, up to and including slice i. */
  cumV = f64(); cumPV = f64(); cumPV2 = f64();
  /** flag per slice, and how many flagged slices there are up to and including slice i */
  flag = u8(); cumFlag = f64(); qv = f64();

  /** Every order taken in (time order): from replays only the big ones, live all of them. */
  ordT = f64(); ordQ = f64(); ordQU = f64(); ordN = u32(); ordP = f64(); ordPmin = i32(); ordPmax = i32(); ordSell = u8();
  private listed = u8();

  /** Orders shown as bubbles: every order that was among the day's biggest (floorPct %) at some moment. */
  big: BigTrades = { t: [], sell: [], q: [], n: [], p: [], pmin: [], pmax: [], days: [] };
  private books: DayBook[] = []; // per entry of big.days
  private opt: EngineOptions;
  private profiles = new Map<string, { agg: RangeAgg; version: number; out: ProfileRows }>();
  private fps = new Map<string, FpCache>();

  constructor(opt: EngineOptions) {
    this.opt = opt;
    this.base = this.now = opt.base;
    this.dp = opt.dp; this.dq = opt.dq;
    this.pScale = 10 ** opt.dp; this.qScale = 10 ** opt.dq;
  }

  /** Take in slices i0..i1-1 of a feed; cell0/big0 = where their rows start. `now` = all data before it is in. */
  ingest(f: Feed, i0: number, i1: number, cell0: number, big0: number, big1: number, now: number) {
    const touched = new Set<DayBook>();
    if (i1 > i0) {
      let cells = 0;
      for (let i = i0; i < i1; i++) cells += f.cells[i];
      let end = this.cp.len;
      for (let i = i0; i < i1; i++) { end += f.cells[i]; this.cellEnd.push(end); }
      this.ts.append(f.ts, i0, i1); this.o.append(f.o, i0, i1); this.h.append(f.h, i0, i1);
      this.l.append(f.l, i0, i1); this.c.append(f.c, i0, i1);
      this.dhi.append(f.dhi, i0, i1); this.dlo.append(f.dlo, i0, i1);
      this.bv.append(f.bv, i0, i1); this.sv.append(f.sv, i0, i1);
      this.n.append(f.n, i0, i1); this.no.append(f.no, i0, i1);
      this.cp.append(f.cp, cell0, cell0 + cells);
      this.cb.append(f.cb, cell0, cell0 + cells);
      this.cs.append(f.cs, cell0, cell0 + cells);
      if (Number.isNaN(this.pRef)) this.pRef = f.o[i0] / this.pScale;

      let k = cell0;
      let V = this.cumV.len ? this.cumV.a[this.cumV.len - 1] : 0;
      let PV = this.cumPV.len ? this.cumPV.a[this.cumPV.len - 1] : 0;
      let PV2 = this.cumPV2.len ? this.cumPV2.a[this.cumPV2.len - 1] : 0;
      let F = this.cumFlag.len ? this.cumFlag.a[this.cumFlag.len - 1] : 0;
      for (let i = i0; i < i1; i++) {
        const flagged = f.flag ? f.flag[i] : 0;
        if (flagged) {
          // 1-minute candle: volume and quote volume give the VWAP exactly; the spread (bands) is unknown
          const v = (f.bv[i] + f.sv[i]) / this.qScale;
          V += v; PV += f.qv![i] - this.pRef * v; F++;
        }
        for (const e = k + f.cells[i]; k < e; k++) {
          const v = (f.cb[k] + f.cs[k]) / this.qScale, d = f.cp[k] / this.pScale - this.pRef;
          V += v; PV += d * v; PV2 += d * d * v;
        }
        this.cumV.push(V); this.cumPV.push(PV); this.cumPV2.push(PV2);
        this.flag.push(flagged); this.cumFlag.push(F); this.qv.push(flagged ? f.qv![i] : 0);
        const book = this.dayOf(f.ts[i]);
        book.info.orders += f.no[i];
        touched.add(book);
      }
    }
    for (const book of touched) this.settle(book); // the top grows with the order count: promote before adding new ones
    for (let j = big0; j < big1; j++) {
      const i = this.ordT.len;
      this.ordT.push(f.bigMs[j]); this.ordQU.push(f.bigQ[j]); this.ordQ.push(f.bigQ[j] / this.qScale); this.ordN.push(f.bigN[j]);
      this.ordP.push(f.bigVwap[j]); this.ordPmin.push(f.bigPmin[j]); this.ordPmax.push(f.bigPmax[j]);
      this.ordSell.push(f.bigSell[j]); this.listed.push(0);
      const book = this.dayOf(Math.floor(f.bigMs[j] / 1000));
      this.addOrder(book, i);
      touched.add(book);
    }
    for (const book of touched) this.settle(book); // thresholds use this day's orders up to now, nothing later
    if (i1 > i0 || big1 > big0) this.version++;
    this.now = Math.max(this.now, now);
  }

  private dayOf(t: number): DayBook {
    const d = this.big.days, day = Math.floor(t / DAY) * DAY;
    const k = this.books.length - 1;
    if (k >= 0 && this.books[k].info.t === day) return this.books[k];
    const info: BigDay = { t: day, orders: 0, floor: Infinity, thresholds: {} };
    for (const name of Object.keys(this.opt.strengths)) info.thresholds[name] = Infinity;
    d.push(info);
    const book = new DayBook(info);
    this.books.push(book);
    return book;
  }

  // ---------------------------------------------------------------- big orders
  // Per day: `top` = the biggest k orders (k = floorPct % of the day's orders so far), largest first; all other orders
  // sit in a max-heap. An order is listed as a bubble the first time it is in the top or ties with its smallest one.

  private list(i: number) {
    if (this.listed.a[i]) return;
    this.listed.a[i] = 1;
    const b = this.big;
    b.t.push(this.ordT.a[i]); b.sell.push(this.ordSell.a[i]); b.q.push(this.ordQ.a[i]); b.n.push(this.ordN.a[i]);
    b.p.push(this.ordP.a[i]); b.pmin.push(this.ordPmin.a[i] / this.pScale); b.pmax.push(this.ordPmax.a[i] / this.pScale);
  }

  private addOrder(book: DayBook, i: number) {
    const Q = this.ordQU.a, q = Q[i], top = book.top;
    const k = topCount(book.info.orders, this.opt.floorPct);
    if (top.length < k) { this.insertTop(book, i); return; }
    if (top.length && q > Q[top[top.length - 1]]) {
      this.insertTop(book, i);
      book.push(top.pop()!, Q); // the order it pushed out joins the rest
      return;
    }
    book.push(i, Q);
  }

  private insertTop(book: DayBook, i: number) {
    const Q = this.ordQU.a, top = book.top, q = Q[i];
    let lo = 0, hi = top.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (Q[top[m]] >= q) lo = m + 1; else hi = m; }
    top.splice(lo, 0, i);
    this.list(i);
  }

  private settle(book: DayBook) {
    const Q = this.ordQU.a, top = book.top, info = book.info;
    const k = topCount(info.orders, this.opt.floorPct);
    while (top.length < k) {
      const i = book.pop(Q);
      if (i < 0) break;
      top.push(i);
      this.list(i);
    }
    if (!top.length) return;
    const floor = Q[top[top.length - 1]];
    book.atLeast(floor, Q, (i) => this.list(i)); // orders tying with the smallest top order show too
    const kth = (pct: number) => Q[top[Math.min(topCount(info.orders, pct), top.length) - 1]] / this.qScale;
    info.floor = kth(this.opt.floorPct);
    for (const [name, pct] of Object.entries(this.opt.strengths)) info.thresholds[name] = kth(pct);
  }

  /** First slice at or after time t. */
  sliceAt(t: number): number {
    const a = this.ts.a;
    let lo = 0, hi = this.ts.len;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < t) lo = m + 1; else hi = m; }
    return lo;
  }

  cellStart(i: number) { return i <= 0 ? 0 : this.cellEnd.a[i - 1]; }
  rowUnits(row: number) { return Math.max(1, Math.round(row * this.pScale)); }

  // ---------------------------------------------------------------- profiles
  /**
   * Volume per price row in [from, to). `slot` names the use (e.g. "vis"): as long as it asks for a similar range
   * again, only the difference is added or removed.
   */
  profile(slot: string, from: number, to: number, row: number, clip: { p0: number; p1: number } | null): ProfileRows {
    const key = `${slot}|${row}|${clip ? `${clip.p0}:${clip.p1}` : ""}`;
    let e = this.profiles.get(key);
    if (e) { this.profiles.delete(key); this.profiles.set(key, e); }  // most recently used last
    else {
      const u = this.rowUnits(row);
      e = { agg: new RangeAgg(u, clip ? Math.floor(clip.p0 / row) : -Infinity, clip ? Math.floor(clip.p1 / row) : Infinity),
            version: -1, out: { from, to, row, r0: 0, b: [], s: [] } };
      this.profiles.set(key, e);
      if (this.profiles.size > 48) this.profiles.delete(this.profiles.keys().next().value!);
    }
    if (e.version !== this.version || e.out.from !== from || e.out.to !== to) {
      if (e.agg.sync(this, this.sliceAt(from), this.sliceAt(to)) || e.version === -1 || e.out.from !== from || e.out.to !== to) {
        e.out = { from, to, row, ...e.agg.dense(this.qScale), incomplete: this.flagged(this.sliceAt(from), this.sliceAt(to)) };
      }
      e.version = this.version;
    }
    return e.out;
  }

  /** Are any of slices i0..i1-1 made from 1-minute candles? */
  flagged(i0: number, i1: number): boolean {
    if (i1 <= i0) return false;
    return this.cumFlag.a[i1 - 1] - (i0 > 0 ? this.cumFlag.a[i0 - 1] : 0) > 0;
  }

  /** Time ranges made from 1-minute candles, merged (for marking them on the chart). */
  flaggedRanges(): [number, number][] {
    const out: [number, number][] = [];
    for (let i = 0; i < this.ts.len; i++) {
      if (!this.flag.a[i]) continue;
      const t = this.ts.a[i], last = out[out.length - 1];
      if (last && last[1] >= t) last[1] = t + 60;
      else out.push([t, t + 60]);
    }
    return out;
  }

  // ---------------------------------------------------------------- footprints
  /** Footprint of the candle starting at t (undefined if it has no trades yet). */
  footprint(t: number, tf: number, row: number): FPCandle | undefined {
    const key = `${tf}|${row}`;
    let c = this.fps.get(key);
    if (!c) {
      c = { done: new Map(), forming: null };
      this.fps.set(key, c);
      if (this.fps.size > 4) this.fps.delete(this.fps.keys().next().value!);
    }
    if (c.done.size > 5000) c.done.clear(); // a long live session: keep memory flat (they are quick to rebuild)
    const ready = c.done.get(t);
    if (ready) return ready;
    if (t >= this.now) return undefined;
    const i0 = this.sliceAt(t), i1 = this.sliceAt(t + tf);
    if (i1 <= i0 || this.flagged(i0, i1)) return undefined; // no price rows for 1-minute candle data
    const closed = this.now >= t + tf;
    if (closed) {
      const agg = c.forming?.t === t ? c.forming.agg : new RangeAgg(this.rowUnits(row), -Infinity, Infinity);
      agg.sync(this, i0, i1);
      const fp = toFP(agg.dense(this.qScale));
      c.done.set(t, fp);
      if (c.forming?.t === t) c.forming = null;
      return fp;
    }
    if (c.forming?.t !== t) c.forming = { t, agg: new RangeAgg(this.rowUnits(row), -Infinity, Infinity), version: -1, fp: null };
    const f = c.forming!;
    if (f.version !== this.version || !f.fp) {
      f.agg.sync(this, i0, i1);
      f.fp = toFP(f.agg.dense(this.qScale));
      f.version = this.version;
    }
    return f.fp;
  }

  // ---------------------------------------------------------------- VWAP sums
  /** Running sums over all slices with time <= t. */
  cumAt(t: number): [number, number, number] {
    const i = this.sliceAt(t + 1) - 1;
    return i < 0 ? [0, 0, 0] : [this.cumV.a[i], this.cumPV.a[i], this.cumPV2.a[i]];
  }

  /** Everything in [t0, t1) as a feed (views on the engine's own arrays: copy it into a new engine before changing this one). */
  feedView(t0: number, t1: number): { feed: Feed; slices: number; orders: number } {
    const i0 = this.sliceAt(t0), i1 = this.sliceAt(t1), c0 = this.cellStart(i0), c1 = this.cellStart(i1);
    const T = this.ordT.a, n = this.ordT.len;
    const at = (t: number) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (T[m] < t) lo = m + 1; else hi = m; } return lo; };
    const o0 = at(t0 * 1000), o1 = at(t1 * 1000);
    const cells = new Uint32Array(i1 - i0);
    for (let i = i0; i < i1; i++) cells[i - i0] = this.cellStart(i + 1) - this.cellStart(i);
    const v = <A extends { subarray(a: number, b: number): A }>(c: { a: A }, a: number, b: number) => c.a.subarray(a, b);
    return {
      feed: {
        ts: v(this.ts, i0, i1), o: v(this.o, i0, i1), h: v(this.h, i0, i1), l: v(this.l, i0, i1), c: v(this.c, i0, i1),
        dhi: v(this.dhi, i0, i1), dlo: v(this.dlo, i0, i1), bv: v(this.bv, i0, i1), sv: v(this.sv, i0, i1),
        n: v(this.n, i0, i1), no: v(this.no, i0, i1), cells,
        cp: v(this.cp, c0, c1), cb: v(this.cb, c0, c1), cs: v(this.cs, c0, c1),
        bigMs: v(this.ordT, o0, o1), bigVwap: v(this.ordP, o0, o1), bigQ: v(this.ordQU, o0, o1),
        bigPmin: v(this.ordPmin, o0, o1), bigPmax: v(this.ordPmax, o0, o1), bigN: v(this.ordN, o0, o1),
        bigSell: Uint32Array.from(this.ordSell.a.subarray(o0, o1)),
        flag: v(this.flag, i0, i1), qv: v(this.qv, i0, i1),
      },
      slices: i1 - i0, orders: o1 - o0,
    };
  }

  // ---------------------------------------------------------------- memory
  get cellCount() { return this.cp.len; }

  /** Forget everything before midnight `t` (long replays); the server answers for those days from now on. */
  dropBefore(t: number) {
    const k = this.sliceAt(t);
    const cells = this.cellStart(k);
    for (let i = k; i < this.cellEnd.len; i++) this.cellEnd.a[i] -= cells;
    const v = k ? this.cumV.a[k - 1] : 0, pv = k ? this.cumPV.a[k - 1] : 0, pv2 = k ? this.cumPV2.a[k - 1] : 0;
    for (let i = k; i < this.cumV.len; i++) { this.cumV.a[i] -= v; this.cumPV.a[i] -= pv; this.cumPV2.a[i] -= pv2; }
    for (const c of [this.ts, this.o, this.h, this.l, this.c, this.dhi, this.dlo]) c.drop(k);
    for (const c of [this.bv, this.sv, this.n, this.no]) c.drop(k);
    const f = k ? this.cumFlag.a[k - 1] : 0;
    for (let i = k; i < this.cumFlag.len; i++) this.cumFlag.a[i] -= f;
    for (const c of [this.cellEnd, this.cumV, this.cumPV, this.cumPV2, this.cumFlag, this.qv]) c.drop(k);
    this.flag.drop(k);
    // orders of the dropped days go too (their bubbles stay listed); later days' books refer to positions: shift them
    const T = this.ordT.a;
    let o = 0;
    while (o < this.ordT.len && T[o] < t * 1000) o++;
    for (const c of [this.ordT, this.ordQ, this.ordQU, this.ordP]) c.drop(o);
    for (const c of [this.ordPmin, this.ordPmax]) c.drop(o);
    this.ordN.drop(o); this.ordSell.drop(o); this.listed.drop(o);
    this.books = this.books.filter((b) => b.info.t >= t);
    for (const b of this.books) b.shift(o);
    this.cp.drop(cells); this.cb.drop(cells); this.cs.drop(cells);
    this.base = t;
    this.profiles.clear();
    this.fps.clear();
    this.version++;
    return k; // how many slices went away
  }
}

/** One day's big order bookkeeping (indices into the engine's order arrays). */
class DayBook {
  info: BigDay;
  top: number[] = [];
  heap = new Int32Array(64);
  hn = 0;
  constructor(info: BigDay) { this.info = info; }

  push(i: number, Q: ArrayLike<number>) {
    if (this.hn === this.heap.length) { const h = new Int32Array(this.hn * 2); h.set(this.heap); this.heap = h; }
    const H = this.heap;
    let c = this.hn++;
    while (c > 0) { const p = (c - 1) >> 1; if (Q[H[p]] >= Q[i]) break; H[c] = H[p]; c = p; }
    H[c] = i;
  }

  pop(Q: ArrayLike<number>): number {
    if (!this.hn) return -1;
    const H = this.heap, top = H[0], x = H[--this.hn];
    let c = 0;
    for (;;) {
      let m = 2 * c + 1;
      if (m >= this.hn) break;
      if (m + 1 < this.hn && Q[H[m + 1]] > Q[H[m]]) m++;
      if (Q[H[m]] <= Q[x]) break;
      H[c] = H[m]; c = m;
    }
    if (this.hn) H[c] = x;
    return top;
  }

  /** Call f for every heap entry with a size of at least q (only walks the part of the heap above q). */
  atLeast(q: number, Q: ArrayLike<number>, f: (i: number) => void) {
    const st = this.hn ? [0] : [];
    while (st.length) {
      const c = st.pop()!;
      if (Q[this.heap[c]] < q) continue;
      f(this.heap[c]);
      if (2 * c + 1 < this.hn) st.push(2 * c + 1);
      if (2 * c + 2 < this.hn) st.push(2 * c + 2);
    }
  }

  shift(k: number) {
    this.top = this.top.map((i) => i - k);
    for (let j = 0; j < this.hn; j++) this.heap[j] -= k;
  }
}

interface FpCache { done: Map<number, FPCandle>; forming: { t: number; agg: RangeAgg; version: number; fp: FPCandle | null } | null }

function toFP(d: { r0: number; b: Float64Array; s: Float64Array }): FPCandle {
  let poc = 0, best = -1, maxSide = 0;
  for (let k = 0; k < d.b.length; k++) {
    const t = d.b[k] + d.s[k];
    if (t > best) { best = t; poc = k; }
    maxSide = Math.max(maxSide, d.b[k], d.s[k]);
  }
  return { r0: d.r0, b: d.b, s: d.s, poc, maxSide };
}

/** Volume per price row over a sliding window of slices. */
class RangeAgg {
  unit: number;
  rLo: number;
  rHi: number;
  private i0 = 0;
  private i1 = 0;
  private org = 0;   // row of index 0
  private b = new Float64Array(0);
  private s = new Float64Array(0);

  constructor(unit: number, rLo: number, rHi: number) { this.unit = unit; this.rLo = rLo; this.rHi = rHi; }

  /** Make the window exactly slices i0..i1-1; returns whether anything changed. */
  sync(e: Engine, i0: number, i1: number): boolean {
    if (i0 === this.i0 && i1 === this.i1) return false;
    const c = (i: number) => e.cellStart(i);
    const move = Math.abs(c(i0) - c(this.i0)) + Math.abs(c(i1) - c(this.i1));
    if (i1 <= this.i0 || i0 >= this.i1 || move > c(i1) - c(i0)) {
      this.b.fill(0); this.s.fill(0);
      this.add(e, c(i0), c(i1), 1);
    } else {
      if (i1 > this.i1) this.add(e, c(this.i1), c(i1), 1);
      if (i1 < this.i1) this.add(e, c(i1), c(this.i1), -1);
      if (i0 < this.i0) this.add(e, c(i0), c(this.i0), 1);
      if (i0 > this.i0) this.add(e, c(this.i0), c(i0), -1);
    }
    this.i0 = i0; this.i1 = i1;
    return true;
  }

  private add(e: Engine, from: number, to: number, sign: 1 | -1) {
    if (to <= from) return;
    const p = e.cp.a, cb = e.cb.a, cs = e.cs.a, u = this.unit;
    let lo = Infinity, hi = -Infinity;
    for (let k = from; k < to; k++) { if (p[k] < lo) lo = p[k]; if (p[k] > hi) hi = p[k]; }
    const a = Math.max(this.rLo, Math.floor(lo / u)), z = Math.min(this.rHi, Math.floor(hi / u));
    if (z < a) return;
    this.reserve(a, z);
    const org = this.org, B = this.b, S = this.s;
    for (let k = from; k < to; k++) {
      const r = Math.floor(p[k] / u);
      if (r < a || r > z) continue;
      B[r - org] += sign * cb[k];
      S[r - org] += sign * cs[k];
    }
  }

  private reserve(a: number, z: number) {
    const n = this.b.length;
    if (n && a >= this.org && z < this.org + n) return;
    const lo = n ? Math.min(a, this.org) : a, hi = n ? Math.max(z, this.org + n - 1) : z;
    const pad = Math.max(16, Math.ceil((hi - lo + 1) * 0.25));
    const org = lo - pad, len = hi - lo + 1 + 2 * pad;
    const b = new Float64Array(len), s = new Float64Array(len);
    b.set(this.b, n ? this.org - org : 0); s.set(this.s, n ? this.org - org : 0);
    this.org = org; this.b = b; this.s = s;
  }

  /** Rows from the lowest to the highest one that traded, in real quantities. */
  dense(scale: number): { r0: number; b: Float64Array; s: Float64Array } {
    let a = 0, z = this.b.length - 1;
    while (a <= z && this.b[a] === 0 && this.s[a] === 0) a++;
    while (z >= a && this.b[z] === 0 && this.s[z] === 0) z--;
    const n = Math.max(0, z - a + 1), b = new Float64Array(n), s = new Float64Array(n);
    for (let k = 0; k < n; k++) { b[k] = this.b[a + k] / scale; s[k] = this.s[a + k] / scale; }
    return { r0: n ? this.org + a : 0, b, s };
  }
}

/** Add two profiles with the same row size (finished days from the server + the engine's part). */
export function mergeProfiles(x: ProfileRows, y: ProfileRows, from: number, to: number): ProfileRows {
  if (x.b.length === 0) return { ...y, from, to };
  if (y.b.length === 0) return { ...x, from, to };
  const r0 = Math.min(x.r0, y.r0), r1 = Math.max(x.r0 + x.b.length, y.r0 + y.b.length);
  const b = new Float64Array(r1 - r0), s = new Float64Array(r1 - r0);
  for (const p of [x, y]) for (let k = 0; k < p.b.length; k++) { b[p.r0 - r0 + k] += p.b[k]; s[p.r0 - r0 + k] += p.s[k]; }
  return { from, to, row: x.row, r0, b, s };
}

// ------------------------------------------------------------------ candles + volume + delta + CVD
export function emptyCandles(): Candles {
  return { t: [], o: [], h: [], l: [], c: [], v: [], bv: [], sv: [], n: [], cvd_o: [], cvd_h: [], cvd_l: [], cvd_c: [] };
}

/** Candles of one timeframe: finished history plus everything the engine has seen; updated in place. */
export class CandleView {
  out: Candles;
  private pos = 0;      // slices already used
  private cvd: number;  // running CVD in quantity units, relative to `cvd0`
  private cvd0: number; // CVD carried over from history
  private bvU = 0;
  private svU = 0;

  private e: Engine;
  tf: number;
  private reset: "none" | "day";
  /** The day (UTC day or session) the last slice belonged to, to see where a new one starts. */
  private lastKey = NaN;

  /** `history` = candles of the days before the engine's base, same timeframe and CVD mode (becomes part of `out`). */
  constructor(e: Engine, tf: number, reset: "none" | "day", history: Candles) {
    this.e = e; this.tf = tf; this.reset = reset;
    this.out = history;
    const n = history.t.length;
    this.cvd0 = reset === "none" && n ? history.cvd_c[n - 1] : 0;
    // a session that began before the engine's base (futures: 22:00/23:00 UTC) carries its total over: the history
    // ends exactly at the base, so its last CVD close is the session's total at that moment, whatever the timeframe
    if (reset === "day" && n && dayKey(e.base - 1) === dayKey(e.base)) {
      this.cvd0 = history.cvd_c[n - 1];
      this.lastKey = dayKey(e.base);
    }
    this.cvd = 0;
  }

  /** Take in new slices; returns the index of the first candle that changed (-1 = nothing new). */
  update(): number {
    const e = this.e, x = this.out, ps = e.pScale, qs = e.qScale;
    if (this.pos >= e.ts.len) return -1;
    let first = -1;
    for (let i = this.pos; i < e.ts.len; i++) {
      const ts = e.ts.a[i], t = Math.floor(ts / this.tf) * this.tf;
      let k = x.t.length - 1;
      if (this.reset === "day") {
        const key = dayKey(ts);
        if (key !== this.lastKey) { this.cvd = 0; this.cvd0 = 0; }
        this.lastKey = key;
      }
      const start = this.cvd0 + this.cvd / qs;
      const o = e.o.a[i] / ps, h = e.h.a[i] / ps, l = e.l.a[i] / ps, c = e.c.a[i] / ps;
      if (k < 0 || x.t[k] !== t) {
        x.t.push(t); x.o.push(o); x.h.push(h); x.l.push(l); x.c.push(c);
        x.v.push(0); x.bv.push(0); x.sv.push(0); x.n.push(0);
        x.cvd_o.push(start); x.cvd_h.push(start); x.cvd_l.push(start); x.cvd_c.push(start);
        (x.inc ??= new Array(x.t.length - 1).fill(0)).push(0);
        this.bvU = this.svU = 0;
        k++;
      }
      if (h > x.h[k]) x.h[k] = h;
      if (l < x.l[k]) x.l[k] = l;
      x.c[k] = c;
      this.bvU += e.bv.a[i]; this.svU += e.sv.a[i];
      x.bv[k] = this.bvU / qs; x.sv[k] = this.svU / qs; x.v[k] = (this.bvU + this.svU) / qs;
      x.n[k] += e.n.a[i];
      if (e.flag.a[i]) x.inc![k] = 1;
      x.cvd_h[k] = Math.max(x.cvd_h[k], this.cvd0 + (this.cvd + e.dhi.a[i]) / qs);
      x.cvd_l[k] = Math.min(x.cvd_l[k], this.cvd0 + (this.cvd + e.dlo.a[i]) / qs);
      this.cvd += e.bv.a[i] - e.sv.a[i];
      x.cvd_c[k] = this.cvd0 + this.cvd / qs;
      if (first < 0) first = k;
    }
    this.pos = e.ts.len;
    return first;
  }

  /** The engine forgot its first k slices. */
  dropped(k: number) { this.pos -= k; }
}

// ------------------------------------------------------------------ VWAP
/** Per-second sums of days before the engine's base (only needed for rolling windows reaching back there). */
export interface VwapHistory { ts: Float64Array; v: Float64Array; pv: Float64Array; pv2: Float64Array } // v/pv/pv2 cumulative

export class VwapView {
  out: VwapPoints;
  private e: Engine;
  private tf: number;
  private mode: "session" | "rolling";
  private window: number;
  private hist: VwapHistory | null;

  /** `history` = points of the days before the engine's base; `sums` = their per-second sums (rolling only). */
  constructor(e: Engine, tf: number, mode: "session" | "rolling", window: number, history: VwapPoints, sums: VwapHistory | null) {
    this.e = e; this.tf = tf; this.mode = mode; this.window = window;
    this.out = history; this.hist = sums;
  }

  /** Recompute points from candle index i0 (candle times in t). */
  update(t: number[], i0: number) {
    const e = this.e, x = this.out;
    for (let i = Math.max(0, i0); i < t.length; i++) {
      // a candle's VWAP is taken at its close; while it forms, at the latest second seen
      const end = Math.min(Math.ceil(e.now) - 1, t[i] + this.tf - 1);
      const begin = this.mode === "session" ? dayStartOf(end) - 1 : end - this.window;
      const [v1, p1, q1] = e.cumAt(end);
      const ie = e.sliceAt(end + 1), ib = e.sliceAt(Math.max(begin, e.base - 1) + 1);
      const bandsKnown = !e.flagged(ib, ie);
      let v = v1, pv = p1, pv2 = q1;
      if (begin >= e.base) {
        const [v0, p0, q0] = e.cumAt(begin);
        v -= v0; pv -= p0; pv2 -= q0;
      } else if (this.hist && begin < e.base - 1) {
        const h = this.hist, n = h.ts.length;
        if (n) {
          let lo = 0, hi = n;
          while (lo < hi) { const m = (lo + hi) >> 1; if (h.ts[m] <= begin) lo = m + 1; else hi = m; }
          const k = lo - 1;
          v += h.v[n - 1] - (k < 0 ? 0 : h.v[k]);
          pv += h.pv[n - 1] - (k < 0 ? 0 : h.pv[k]);
          pv2 += h.pv2[n - 1] - (k < 0 ? 0 : h.pv2[k]);
        }
      }
      const mean = pv / v;
      x.t[i] = t[i];
      x.vwap[i] = v > 0 ? mean + e.pRef : null;
      x.sd[i] = v > 0 && bandsKnown ? Math.sqrt(Math.max(0, pv2 / v - mean * mean)) : null;
    }
  }
}

// ------------------------------------------------------------------ single trades -> slices (live mode)
export interface Trade { ms: number; p: number; q: number; sell: boolean } // p, q in whole units

/**
 * Group trades (in exchange order) into one-second slices. Only hand over complete milliseconds: all fills of one
 * side within one millisecond count as one order. Orders below `bigMin` units are counted but not listed.
 * Prices and quantities are whole units; `pScale` (10^price decimals) turns the average fill price into a price.
 */
export function slicesFromTrades(trades: Trade[], bigMin: number, pScale: number): Feed {
  const cols: Record<string, number[]> = {};
  for (const k of ["ts", "o", "h", "l", "c", "dhi", "dlo", "bv", "sv", "n", "no", "cells", "cp", "cb", "cs",
    "bigMs", "bigVwap", "bigQ", "bigPmin", "bigPmax", "bigN", "bigSell"]) cols[k] = [];
  let i = 0;
  while (i < trades.length) {
    const sec = Math.floor(trades[i].ms / 1000);
    const rows = new Map<number, [number, number]>();
    let j = i, h = -Infinity, l = Infinity, bv = 0, sv = 0, run = 0, dhi = -Infinity, dlo = Infinity, orders = 0;
    while (j < trades.length && Math.floor(trades[j].ms / 1000) === sec) {
      const ms = trades[j].ms;
      const sides = [false, true].map((sell) => ({ sell, q: 0, n: 0, pq: 0, lo: Infinity, hi: -Infinity }));
      for (; j < trades.length && trades[j].ms === ms; j++) {
        const { p, q, sell } = trades[j];
        h = Math.max(h, p); l = Math.min(l, p);
        if (sell) { sv += q; run -= q; } else { bv += q; run += q; }
        dhi = Math.max(dhi, run); dlo = Math.min(dlo, run);
        const r = rows.get(p) ?? [0, 0];
        r[sell ? 1 : 0] += q;
        rows.set(p, r);
        const x = sides[sell ? 1 : 0];
        x.q += q; x.n++; x.pq += p * q; x.lo = Math.min(x.lo, p); x.hi = Math.max(x.hi, p);
      }
      for (const x of sides) {
        if (!x.n) continue;
        orders++;
        if (x.q < bigMin) continue;
        cols.bigMs.push(ms); cols.bigVwap.push(x.pq / x.q / pScale); cols.bigQ.push(x.q);
        cols.bigPmin.push(x.lo); cols.bigPmax.push(x.hi); cols.bigN.push(x.n); cols.bigSell.push(x.sell ? 1 : 0);
      }
    }
    cols.ts.push(sec); cols.o.push(trades[i].p); cols.h.push(h); cols.l.push(l); cols.c.push(trades[j - 1].p);
    cols.dhi.push(dhi); cols.dlo.push(dlo); cols.bv.push(bv); cols.sv.push(sv); cols.n.push(j - i); cols.no.push(orders);
    cols.cells.push(rows.size);
    for (const [p, [b, s]] of [...rows].sort((x, y) => x[0] - y[0])) { cols.cp.push(p); cols.cb.push(b); cols.cs.push(s); }
    i = j;
  }
  const I = (k: string) => Int32Array.from(cols[k]), U = (k: string) => Uint32Array.from(cols[k]), F = (k: string) => Float64Array.from(cols[k]);
  return {
    ts: I("ts"), o: I("o"), h: I("h"), l: I("l"), c: I("c"), dhi: I("dhi"), dlo: I("dlo"),
    bv: U("bv"), sv: U("sv"), n: U("n"), no: U("no"), cells: U("cells"),
    cp: I("cp"), cb: U("cb"), cs: U("cs"),
    bigMs: F("bigMs"), bigVwap: F("bigVwap"), bigQ: F("bigQ"),
    bigPmin: I("bigPmin"), bigPmax: I("bigPmax"), bigN: U("bigN"), bigSell: U("bigSell"),
  };
}

// ------------------------------------------------------------------ Binance 1-minute candles -> slices
export interface Minutes { t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; v: number[]; bv: number[]; qv: number[]; n: number[] }

/** One flagged slice per minute: exact OHLC, volume, delta and VWAP; no price rows, no orders, unknown intrabar delta. */
export function minutesFeed(m: Minutes): Feed {
  const n = m.t.length;
  const I = (a: number[]) => Int32Array.from(a), z = () => new Uint32Array(n);
  const sv = m.v.map((v, i) => v - m.bv[i]), d = m.bv.map((b, i) => b - sv[i]);
  return {
    ts: I(m.t), o: I(m.o), h: I(m.h), l: I(m.l), c: I(m.c),
    dhi: I(d.map((x) => Math.max(0, x))), dlo: I(d.map((x) => Math.min(0, x))),
    bv: Uint32Array.from(m.bv), sv: Uint32Array.from(sv), n: Uint32Array.from(m.n), no: z(), cells: z(),
    cp: new Int32Array(0), cb: new Uint32Array(0), cs: new Uint32Array(0),
    bigMs: new Float64Array(0), bigVwap: new Float64Array(0), bigQ: new Float64Array(0),
    bigPmin: new Int32Array(0), bigPmax: new Int32Array(0), bigN: new Uint32Array(0), bigSell: new Uint32Array(0),
    flag: new Uint8Array(n).fill(1), qv: Float64Array.from(m.qv),
  };
}

// ------------------------------------------------------------------ disk feed (replay)
/** Decode a server feed chunk (see store.feed_chunk). */
/** Decode a binary feed that must be in units with dp / dq decimals (the server writes its units in the header). */
export function decodeFeed(buf: ArrayBuffer, dp: number, dq: number): Feed {
  const [ns, nc, nb, units] = new Int32Array(buf, 0, 4);
  if (units !== 1000 + dp * 10 + dq) throw new Error(`Data came in other units than asked for (${units} instead of ${1000 + dp * 10 + dq})`);
  let off = 16;
  const F = (n: number) => { const a = new Float64Array(buf, off, n); off += n * 8; return a; };
  const I = (n: number) => { const a = new Int32Array(buf, off, n); off += n * 4; return a; };
  const U = (n: number) => { const a = new Uint32Array(buf, off, n); off += n * 4; return a; };
  const bigMs = F(nb), bigVwap = F(nb), bigQ = F(nb);
  const ts = I(ns), o = I(ns), h = I(ns), l = I(ns), c = I(ns), dhi = I(ns), dlo = I(ns);
  const bv = U(ns), sv = U(ns), n = U(ns), no = U(ns), cells = U(ns);
  const cp = I(nc), cb = U(nc), cs = U(nc);
  const bigPmin = I(nb), bigPmax = I(nb), bigN = U(nb), bigSell = U(nb);
  return { ts, o, h, l, c, dhi, dlo, bv, sv, n, no, cells, cp, cb, cs, bigMs, bigVwap, bigQ, bigPmin, bigPmax, bigN, bigSell };
}

/** Plays a feed chunk into an engine step by step. */
/**
 * Prices and quantities travel as whole units, and every source says how many decimals its units have. This turns
 * units with `from` decimals into the engine's units with `to` decimals; it refuses anything it cannot do exactly
 * (a missing unit size, or more decimals than the engine has), so a unit mix-up cannot quietly scale prices.
 */
export function unitFactor(from: unknown, to: number, what: string): number {
  if (typeof from !== "number" || !Number.isInteger(from) || from < 0 || from > to) {
    throw new Error(`${what} come with ${String(from)} decimals, the chart uses ${to}: cannot combine them`);
  }
  return 10 ** (to - from);
}

/**
 * The last day the server answers for when an engine (replay / live) plays from `e.base` on: the range end for
 * history requests. (The range itself may reach today, which has no archive.)
 */
export function historyEnd(rangeEnd: string, e: Engine | null): string {
  // without an engine: at most yesterday (a range reaching today is shown by live or replay, which have an engine)
  const t = e ? e.base - 86400 : Math.floor(Date.now() / 86400000) * 86400 - 86400;
  const d = new Date(t * 1000).toISOString().slice(0, 10);
  return d < rangeEnd ? d : rangeEnd;
}

export class FeedCursor {
  feed: Feed;
  private i = 0;
  private cell = 0;
  private big = 0;
  constructor(feed: Feed) { this.feed = feed; }

  /** Hand the engine all slices before time t (whole seconds only). */
  playUntil(e: Engine, t: number) {
    const f = this.feed, i0 = this.i, c0 = this.cell, b0 = this.big;
    while (this.i < f.ts.length && f.ts[this.i] < t) { this.cell += f.cells[this.i]; this.i++; }
    while (this.big < f.bigMs.length && f.bigMs[this.big] < t * 1000) this.big++;
    e.ingest(f, i0, this.i, c0, b0, this.big, t);
  }
}
