/**
 * Live mode in the browser: the same trade engine as replay, fed by the local server (which talks to Binance).
 *
 * Opening:  1. ask the server for a plan: which days have archives, which stretches of the other days have every
 *              trade (saved or streamed), and where the stream continues (trade id);
 *           2. stretches without trades yet come from Binance's 1-minute candles (fast, marked incomplete);
 *           3. trades of the covered stretches are loaded, then the stream takes over trade by trade.
 * While live: every batch of trades goes into the engine on the next animation frame. When the server has filled
 *           more history (newest first), the engine is rebuilt with those trades in place of 1-minute candles.
 *           When a day's archive appears, that day moves to history.
 */
import { getLiveFeed, getLiveMinutes, getLivePlan, type LivePlan, type LiveStatus } from "./api";
import { Engine, minutesFeed, slicesFromTrades, unitFactor, type Feed, type Trade } from "./engine";
import { OrderBook } from "./book";

const DAY = 86400;

export interface LiveHooks {
  onAdvance(): void;
  onStatus(s: LiveStatus): void;
  /** The engine was replaced (more trades filled in) or its base moved (an archive arrived). Resolves when shown. */
  onRebuilt(): Promise<void>;
  onError(msg: string): void;
  /** Something failed that live mode cannot fix in place: `what` in plain words. The page starts live over. */
  onFailure(what: string, err: unknown): void;
}

interface Piece { t0: number; t1: number; kind: "trades" | "minutes" } // seconds

export class Live {
  engine!: Engine;
  plan!: LivePlan;
  status: LiveStatus | null = null;
  // the same surface as Replay, so the chart code can treat both alike
  playing = true;
  ended = false;
  speed = 1;
  start = NaN;
  hold = 0;

  private pieces: Piece[] = [];     // [base, upto): where the engine's data came from
  private upto = 0;                 // seconds: the stream continues from here
  private lastId: number | null = null;
  private ws: WebSocket | null = null;
  private queue: { trades: Trade[]; now: number }[] = [];
  private raf = 0;
  private closed = false;
  private covered: [number, number][] = []; // newly filled stretches (seconds) waiting for a rebuild
  private rebuilding = false;
  private archivedLater: string[] = []; // archives that arrived during a rebuild
  private rebuildTimer: number | undefined;
  private rebuildFailures = 0;
  private reconnectTimer: number | undefined;
  /** Fills of one order (same millisecond) split over two messages: counted, should stay 0. */
  splitOrders = 0;
  private lastT = -1;
  private symbol = "";
  private from = "";

  constructor(private hooks: LiveHooks) {}

  get base() { return this.engine.base; }
  get now() { return this.engine.now; }
  /** Binance's clock (ms), from this computer's clock plus the measured offset. */
  binanceNow() { return Date.now() + (this.status?.offset ?? this.plan?.status.offset ?? 0); }

  /** `progress` gets a text and 0..1. Resolves when the chart can be shown (stream running). */
  async open(symbol: string, back: number, progress: (msg: string, f: number | null) => void) {
    this.symbol = symbol;
    progress("Connecting to Binance...", null);
    const plan = this.plan = await getLivePlan(symbol, back);
    this.from = plan.start;
    this.status = plan.status;
    if (plan.base === null) throw new Error("Every day of this range has an archive: nothing to show live");
    const base = plan.base / 1000, upto = this.upto = plan.upto / 1000;
    this.lastId = plan.last_id;
    // pieces: covered stretches = trades, the rest = 1-minute candles (all boundaries are whole minutes)
    const cov = plan.covered.map(([a, b]) => [a / 1000, b / 1000] as [number, number]).filter(([a, b]) => b > base && a < upto);
    let t = base;
    for (const [a, b] of cov) {
      if (a > t) this.pieces.push({ t0: t, t1: a, kind: "minutes" });
      this.pieces.push({ t0: Math.max(a, t), t1: Math.min(b, upto), kind: "trades" });
      t = Math.min(b, upto);
    }
    if (t < upto) this.pieces.push({ t0: t, t1: upto, kind: "minutes" });
    checkPieces(this.pieces, base, upto);

    const feeds = new Map<Piece, Feed[]>();
    const minutes = this.pieces.filter((p) => p.kind === "minutes");
    let done = 0;
    const total = minutes.length + this.pieces.filter((p) => p.kind === "trades").reduce((n, p) => n + chunks(p).length, 0);
    const step = (what: string) => progress(what, ++done / Math.max(1, total));
    for (const p of minutes) {
      feeds.set(p, [minutesFeed(await getLiveMinutes(symbol, plan.dp, plan.dq, p.t0, p.t1))]);
      step("Loading 1-minute candles...");
    }
    await Promise.all(this.pieces.filter((p) => p.kind === "trades").map(async (p) => {
      const parts: Feed[] = [];
      for (const [a, b] of chunks(p)) { parts.push(await getLiveFeed(symbol, plan.dp, plan.dq, a, b)); step("Loading trades..."); }
      feeds.set(p, parts);
    }));
    if (this.closed) return;
    const e = this.newEngine(base);
    for (const p of this.pieces) for (const f of feeds.get(p)!) e.ingest(f, 0, f.ts.length, 0, 0, f.bigMs.length, p.t1);
    e.now = upto;
    this.engine = e;
    this.connect();
    this.raf = requestAnimationFrame(this.frame);
  }

  private newEngine(base: number) {
    const p = this.plan;
    return new Engine({ base, dp: p.dp, dq: p.dq, strengths: p.strengths, floorPct: p.floor_pct });
  }

  // ---------------------------------------------------------------- stream
  private connect() {
    if (this.closed) return;
    const url = new URL(`/api/live/ws`, location.href);
    url.protocol = url.protocol.replace("http", "ws");
    url.searchParams.set("symbol", this.symbol);
    if (this.lastId !== null) url.searchParams.set("after", String(this.lastId));
    const ws = this.ws = new WebSocket(url);
    ws.onmessage = (m) => this.message(JSON.parse(m.data));
    ws.onopen = () => { if (this.book) { this.book.valid = false; this.send({ type: "book_on" }); } };
    ws.onclose = () => {
      if (this.closed || this.ws !== ws) return;
      this.status = { ...(this.status ?? this.plan.status), connected: false, notice: "Lost the connection to the StrixCharts server; reconnecting" };
      this.hooks.onStatus(this.status);
      this.reconnectTimer = window.setTimeout(() => this.connect(), 1500);
    };
  }

  private message(m: any) {
    try {
      this.handle(m);
    } catch (err) {
      this.fail("Taking in live data from the server", err);
    }
  }

  private handle(m: any) {
    if (m.type === "trades") {
      // the server sends Binance's units; the engine may use more decimals (an archived day in the range can need them)
      let fp: number, fq: number;
      try {
        fp = unitFactor(m.dp, this.plan.dp, "Live prices");
        fq = unitFactor(m.dq, this.plan.dq, "Live quantities");
      } catch (err) {
        this.hooks.onError((err as Error).message);
        this.close();
        return;
      }
      const n = m.T.length, trades: Trade[] = new Array(n);
      for (let i = 0; i < n; i++) trades[i] = { ms: m.T[i], p: m.p[i] * fp, q: m.q[i] * fq, sell: m.m.charCodeAt(i) === 49 };
      if (this.lastId !== null && m.a0 !== this.lastId + 1) {
        // should not happen (the server checks ids): start over rather than show wrong data
        this.fail(`Checking the trade sequence (ids jumped from ${this.lastId} to ${m.a0})`, new Error("trades missing"));
        return;
      }
      if (trades.length && trades[0].ms === this.lastT) this.splitOrders++;
      this.lastId = m.a0 + n - 1;
      this.lastT = trades[n - 1]?.ms ?? this.lastT;
      this.queue.push({ trades, now: m.now / 1000 });
      for (const fn of this.tradeListeners) fn(trades);
    } else if (m.type === "book") {
      this.book?.apply(m);
    } else if (m.type === "status") {
      this.status = m;
      this.catchUp(m.covered);
      this.hooks.onStatus(m);
    } else if (m.type === "covered") {
      this.covered.push([m.t0 / 1000, m.t1 / 1000]);
      this.scheduleRebuild();
    } else if (m.type === "archived") {
      this.archived(m.day);
    } else if (m.type === "reset") {
      this.fail("Catching up after the browser fell behind", new Error("the server no longer has those trades"));
    } else if (m.type === "error") {
      this.hooks.onError(m.message);
    }
  }

  private frame = () => {
    if (this.closed) return;
    try {
      this.ingestQueue();
    } catch (err) {
      this.fail("Adding new trades to the chart", err);
      return;
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  private ingestQueue() {
    if (this.queue.length && this.hold === 0 && !this.rebuilding) {
      const all: Trade[] = [];
      let now = 0;
      for (const b of this.queue) { for (const t of b.trades) all.push(t); now = b.now; }
      this.queue = [];
      const f = slicesFromTrades(all, 0, 10 ** this.plan.dp); // every order: the engine finds the big ones itself
      this.engine.ingest(f, 0, f.ts.length, 0, 0, f.bigMs.length, now);
      this.hooks.onAdvance();
    }
  }


  // ---------------------------------------------------------------- more history filled in
  private scheduleRebuild() {
    clearTimeout(this.rebuildTimer);
    this.rebuildTimer = window.setTimeout(() => this.rebuild(), 400);
  }

  private async rebuild() {
    if (this.rebuilding || this.closed) return;
    const todo = this.covered.splice(0);
    // which minute-candle pieces get trades now (the same stretch can be announced more than once, also overlapping:
    // merge first, so no trade is taken in twice)
    const swap: { piece: Piece; a: number; b: number }[] = [];
    for (const [a, b] of union(todo)) {
      for (const p of this.pieces) {
        if (p.kind !== "minutes") continue;
        const x = Math.max(a, p.t0), y = Math.min(b, p.t1);
        if (y > x) swap.push({ piece: p, a: x, b: y });
      }
    }
    if (!swap.length) return;
    this.rebuilding = true;
    let swapped = false;
    try {
      const fresh = new Map<string, Feed>();
      for (const s of swap) {
        for (const [a, b] of chunks({ t0: s.a, t1: s.b, kind: "trades" })) {
          fresh.set(`${a}`, await getLiveFeed(this.symbol, this.plan.dp, this.plan.dq, a, b));
        }
      }
      if (this.closed) return;
      // new piece list: split minute pieces around the newly covered stretches
      const next: Piece[] = [];
      for (const p of this.pieces) {
        if (p.kind === "trades") { next.push(p); continue; }
        let t = p.t0;
        for (const s of swap.filter((x) => x.piece === p).sort((x, y) => x.a - y.a)) {
          if (s.a > t) next.push({ t0: t, t1: s.a, kind: "minutes" });
          next.push({ t0: s.a, t1: s.b, kind: "trades" });
          t = s.b;
        }
        if (t < p.t1) next.push({ t0: t, t1: p.t1, kind: "minutes" });
      }
      // a new engine: unchanged pieces copied from the old one, new trades in their place, then everything streamed
      const old = this.engine, e = this.newEngine(old.base);
      const put = (f: Feed, end: number) => e.ingest(f, 0, f.ts.length, 0, 0, f.bigMs.length, end);
      for (const p of next) {
        const s = swap.find((x) => x.a === p.t0 && p.kind === "trades");
        if (s) { for (const [a] of chunks(p)) put(fresh.get(`${a}`)!, p.t1); }
        else put(old.feedView(p.t0, p.t1).feed, p.t1);
      }
      put(old.feedView(this.upto, Infinity).feed, old.now);
      e.now = old.now;
      const pieces = mergePieces(next);
      checkPieces(pieces, old.base, this.upto); // (refuses anything overlapping or missing: never show wrong data)
      this.pieces = pieces;
      this.engine = e;
      swapped = true;
      await this.hooks.onRebuilt();
      this.rebuildFailures = 0;
    } catch (err) {
      if (this.closed) return;
      if (!swapped && ++this.rebuildFailures < 3) {
        // the download failed: try again shortly
        this.covered.push(...todo);
        this.hooks.onError(`Could not load the filled-in trades (${(err as Error).message}); trying again`);
      } else {
        // the chart could not take them (or downloads keep failing): live starts over, nothing stays half done
        this.fail("Putting the filled-in trades on the chart", err);
        return;
      }
    } finally {
      this.rebuilding = false;
      for (const d of this.archivedLater.splice(0)) this.archived(d);
      if (this.covered.length) this.scheduleRebuild();
    }
  }

  /** The server lists every filled stretch with each status: anything still striped here that is filled there gets
   *  swapped in (so a "covered" message that came while this page was loading or reconnecting is never lost). */
  private catchUp(covered: [number, number][] | undefined) {
    if (!covered || !this.engine || this.rebuilding) return;
    let any = false;
    for (const [a0, b0] of covered) {
      const a = a0 / 1000, b = b0 / 1000;
      if (this.pieces.some((p) => p.kind === "minutes" && Math.max(a, p.t0) < Math.min(b, p.t1))) { this.covered.push([a, b]); any = true; }
    }
    if (any) this.scheduleRebuild();
  }

  /** Something failed: say what, stop, and let the page start live over. */
  private fail(what: string, err: unknown) {
    if (this.closed) return;
    this.close();
    this.hooks.onFailure(what, err);
  }

  /** A day got its archive: if the engine still holds it, hand it over to history. */
  private archived(day: string) {
    if (this.rebuilding) { this.archivedLater.push(day); return; }
    const d0 = Date.parse(day + "T00:00:00Z") / 1000;
    if (d0 < this.engine.base || d0 + DAY > this.engine.now) return;
    this.engine.dropBefore(d0 + DAY);
    this.pieces = this.pieces.filter((p) => p.t1 > d0 + DAY).map((p) => ({ ...p, t0: Math.max(p.t0, d0 + DAY) }));
    this.upto = Math.max(this.upto, d0 + DAY); // (what is left of the stream starts no earlier than the next day)
    this.hooks.onRebuilt().catch((err) => this.fail("Switching a finished day to its new archive", err));
  }

  // ---------------------------------------------------------------- the Replay surface
  play() {}
  pause() {}
  async step() {}
  async reset() {}
  // ---------------------------------------------------------------- order book (for the ladder)
  /** The live order book: followed while `want` (the ladder is shown). */
  book: OrderBook | null = null;
  private tradeListeners: ((t: Trade[]) => void)[] = [];
  onTrades(fn: (t: Trade[]) => void) { this.tradeListeners.push(fn); }

  followBook(want: boolean): OrderBook | null {
    if (want && !this.book) {
      this.book = new OrderBook(this.plan.dp, this.plan.dq, () => this.send({ type: "book_resync" }));
      this.send({ type: "book_on" });
    } else if (!want && this.book) {
      this.book = null;
      this.send({ type: "book_off" });
    }
    return this.book;
  }

  private send(m: object) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  close() {
    this.closed = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.rebuildTimer);
    clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }
  /** Time ranges shown from 1-minute candles (seconds). */
  minutesOnly(): [number, number][] {
    return this.pieces.filter((p) => p.kind === "minutes").map((p) => [p.t0, p.t1]);
  }
  get rangeFrom() { return this.from; }
}

/** Feed requests of at most one hour, within one day. */
function chunks(p: Piece): [number, number][] {
  const out: [number, number][] = [];
  for (let a = p.t0; a < p.t1;) {
    const b = Math.min(p.t1, (Math.floor(a / 3600) + 1) * 3600);
    out.push([a, b]);
    a = b;
  }
  return out;
}

/** Sorted, non-overlapping union of time ranges. */
function union(ranges: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of ranges.slice().sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The pieces must follow each other without gap or overlap from base to upto. */
function checkPieces(ps: Piece[], base: number, upto: number) {
  let t = base;
  for (const p of ps) {
    if (p.t0 !== t || p.t1 <= p.t0) throw new Error(`data pieces do not join up at ${new Date(t * 1000).toISOString().slice(11, 19)}`);
    t = p.t1;
  }
  if (ps.length && t !== upto) throw new Error(`data pieces end at ${new Date(t * 1000).toISOString().slice(11, 19)}`);
}

function mergePieces(ps: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const p of ps) {
    const last = out[out.length - 1];
    if (last && last.kind === p.kind && last.t1 === p.t0) last.t1 = p.t1;
    else out.push({ ...p });
  }
  return out;
}
