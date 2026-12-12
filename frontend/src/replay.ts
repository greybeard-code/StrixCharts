/**
 * Bar replay: a clock that plays stored data into the trade engine.
 *
 * The clock runs at `speed` times real time. Every frame, all seconds that are complete by then are handed to the
 * engine; nothing else ever is. Upcoming data is loaded an hour at a time and waits here, outside the engine.
 *
 * Days with an archive come from it. Days without one yet (today, or yesterday early in the day) come from the trades
 * live mode saved; those grow while the replay runs, so their last piece is loaded up to "now" and continued in
 * further pieces. When the clock reaches the present the replay is `caughtUp` (and can hand over to live mode).
 *
 * Local data comes in stretches with gaps between them (a morning session per day, nights, weekends): the server says
 * where the stretches are, and when the clock reaches the end of one it jumps to the start of the next.
 */
import { getFeed, getFeedInfo, getLiveFeed, getLiveUpto, type FeedInfo, type ReplayPlan } from "./api";
import { Engine, FeedCursor, decodeFeed, type Feed } from "./engine";

const HOUR = 3600;
export const SPEEDS = [1, 2, 5, 10, 20, 50, 100, 200, 300];

export interface ReplayHooks {
  /** New data was taken in (called at most once per frame). */
  onAdvance(): void;
  /** Play/pause/end changed. */
  onState(): void;
  onError(msg: string): void;
}

/** A loaded stretch [key, end) of data; the stretches follow each other without gaps. */
interface Piece { feed: Feed; end: number }

export class Replay {
  engine!: Engine;
  playing = false;
  speed = 50;
  /** Replay start and the end of the loaded range (UTC seconds). */
  start = 0;
  rangeEnd = 0;
  /** >0: the clock stands still (e.g. while a new timeframe loads). */
  hold = 0;
  /** First second that comes from live data (Infinity: none), and how far live data goes right now. */
  liveFrom = Infinity;
  avail = Infinity;
  /** The replay has reached the present (only with live data). */
  caughtUp = false;
  /** UTC midnight of the first day the engine plays: everything before comes from the server. */
  base = 0;

  private clock = 0;
  private info!: FeedInfo;
  private pieces = new Map<number, Piece>();
  private ends = new Map<number, number>();          // piece key -> end, known as soon as its loading starts
  private loading = new Map<number, Promise<void>>();
  private cursor: { key: number; end: number; cur: FeedCursor } | null = null;
  private raf = 0;
  private lastFrame = 0;
  private closed = false;
  private symbol = "";
  private from = "";
  private archTo = "";                                // last day of the range served from archives
  private poll: number | undefined;
  private spans: [number, number][] | null = null;    // stretches with data (local data), else null

  constructor(private hooks: ReplayHooks) {}

  get now() { return this.engine.now; }
  get ended() { return this.engine.now >= this.rangeEnd; }
  get hasLive() { return this.liveFrom < Infinity; }

  /** Load everything up to `start`; `progress` gets 0..1. With `plan`, the range reaches days without archive. */
  async open(symbol: string, from: string, to: string, start: number, progress: (f: number) => void, plan?: ReplayPlan) {
    this.symbol = symbol; this.from = from;
    this.start = Math.floor(start);
    this.rangeEnd = Date.parse(to + "T00:00:00Z") / 1000 + 86400;
    this.archTo = to;
    this.base = Math.floor(this.start / 86400) * 86400;
    if (plan && plan.live_from !== null) {
      this.info = plan;
      this.liveFrom = plan.live_from / 1000;
      this.avail = plan.upto / 1000;
      this.archTo = new Date((this.liveFrom - 86400) * 1000).toISOString().slice(0, 10);
      this.base = Math.min(this.base, this.liveFrom); // (no archive for the days from liveFrom on: the engine plays them)
      this.start = Math.min(this.start, Math.floor(this.avail));
      this.poll = window.setInterval(() => this.refresh(), 1000);
    } else {
      this.info = await getFeedInfo(symbol, from, to);
      this.spans = this.info.spans ?? null;
    }
    await this.build(progress);
  }

  private newEngine() {
    return new Engine({ base: this.base, dp: this.info.dp, dq: this.info.dq, strengths: this.info.strengths, floorPct: this.info.floor_pct });
  }

  private async build(progress: (f: number) => void) {
    const total = Math.max(1, Math.ceil((this.start - this.base) / HOUR) + 1);
    let done = 0;
    // pieces from base up to the start, six at a time
    let key = this.base;
    while (key <= this.start && key < this.rangeEnd) {
      const batch: number[] = [];
      for (let k = key; batch.length < 6 && k <= this.start && k < Math.min(this.rangeEnd, this.avail); ) {
        batch.push(k);
        k = this.endOf(k);
      }
      if (!batch.length) break;
      await Promise.all(batch.map((k) => this.load(k).then(() => progress(++done / total))));
      if (this.closed) return;
      key = this.ends.get(batch[batch.length - 1])!;
    }
    const e = this.newEngine();
    this.cursor = null;
    this.engine = e;
    this.ingestTo(this.start);
    this.clock = this.engine.now;
    this.prefetch();
  }

  // ---------------------------------------------------------------- data
  /** Where a piece starting at `key` ends: the end of its hour, or for live data no later than what exists now. */
  private endOf(key: number) {
    const hourEnd = (Math.floor(key / HOUR) + 1) * HOUR;
    return key >= this.liveFrom ? Math.min(hourEnd, Math.floor(this.avail)) : hourEnd;
  }

  /** Second t if there is data there, else the start of the next stretch with data (the end of the range if none). */
  private skipGap(t: number) {
    if (!this.spans) return t;
    for (const [a, b] of this.spans) { if (t < a) return a; if (t < b) return t; }
    return this.rangeEnd;
  }

  /** The piece starting at `key` if it lies in a gap: empty, made here without asking the server. */
  private gapPiece(key: number): Piece | null {
    if (!this.spans || key >= this.rangeEnd) return null;
    const end = this.ends.get(key) ?? this.endOf(key);
    if (this.spans.some(([a, b]) => a < end && b > key)) return null;
    const { dp, dq } = this.info;
    const piece = { feed: decodeFeed(new Int32Array([0, 0, 0, 1000 + dp * 10 + dq]).buffer, dp, dq), end };
    this.ends.set(key, end);
    this.pieces.set(key, piece);
    return piece;
  }

  private load(key: number): Promise<void> {
    if (this.pieces.has(key) || key >= this.rangeEnd || this.gapPiece(key)) return Promise.resolve();
    let p = this.loading.get(key);
    if (!p) {
      const end = this.ends.get(key) ?? this.endOf(key);
      if (end <= key) return Promise.resolve(); // live data does not reach that far yet
      this.ends.set(key, end);
      const get = key >= this.liveFrom
        ? getLiveFeed(this.symbol, this.info.dp, this.info.dq, key, end)
        : getFeed(this.symbol, this.from, this.archTo, this.info.dp, this.info.dq, key, end);
      p = get.then((feed) => { if (!this.closed) this.pieces.set(key, { feed, end }); })
        .catch((err) => { this.ends.delete(key); throw err; })
        .finally(() => this.loading.delete(key));
      this.loading.set(key, p);
    }
    return p;
  }

  /** The key of the piece that holds second t (pieces start at whole hours unless they continue a cut-off one). */
  private keyAt(t: number) {
    let k = Math.floor(t / HOUR) * HOUR;
    for (let e = this.ends.get(k); e !== undefined && e <= t; e = this.ends.get(k)) k = e;
    return k;
  }

  private prefetch() {
    let k = this.cursor ? this.cursor.key : this.keyAt(this.engine.now);
    for (let i = 0; i <= 2 && k < this.rangeEnd; i++) {
      this.load(k).catch((e) => { this.pause(); this.hooks.onError((e as Error).message); });
      const e = this.ends.get(k);
      if (e === undefined) break;
      k = e;
    }
  }

  /** Give the engine all complete seconds before t, as far as they are loaded. */
  private ingestTo(t: number) {
    const e = this.engine;
    t = Math.min(Math.floor(t), this.rangeEnd, Math.floor(this.avail));
    while (e.now < t) {
      if (!this.cursor || e.now >= this.cursor.end) {
        const key = this.cursor ? this.cursor.end : this.keyAt(e.now);
        const piece = this.pieces.get(key) ?? this.gapPiece(key);
        if (!piece) return; // not loaded yet: the clock waits
        this.cursor = { key, end: piece.end, cur: new FeedCursor(piece.feed) };
        // pieces after the start point are not needed again (reset only replays up to the start)
        for (const k of this.pieces.keys()) if (k < key && k > this.start) { this.pieces.delete(k); }
      }
      this.cursor.cur.playUntil(e, Math.min(t, this.cursor.end));
    }
  }

  /** Live data grows: find out how far it goes now. */
  private async refresh() {
    if (this.closed) return;
    try {
      const u = await getLiveUpto(this.symbol);
      if (u.upto / 1000 > this.avail) this.avail = u.upto / 1000;
    } catch { /* next time */ }
    const caught = this.engine && this.engine.now >= Math.floor(this.avail) - 2;
    if (caught !== this.caughtUp) { this.caughtUp = caught; this.hooks.onState(); }
    if (this.engine) this.prefetch(); // (also while playing: at the present nothing else asks for new data)
  }

  // ---------------------------------------------------------------- clock
  private frame = (ms: number) => {
    if (!this.playing || this.closed) return;
    try {
      this.tick(ms);
    } catch (err) {
      // never stop silently: pause, and say what failed
      this.playing = false;
      this.hooks.onState();
      this.hooks.onError(`Playing the replay failed (${(err as Error).message}); press Play to go on`);
    }
  };

  private tick(ms: number) {
    // a hidden or stalled tab must not make the replay jump
    const dt = Math.min(0.25, Math.max(0, (ms - this.lastFrame) / 1000));
    this.lastFrame = ms;
    if (this.hold === 0) {
      this.clock = Math.min(this.clock + dt * this.speed, this.rangeEnd, this.avail);
      this.clock = Math.max(this.clock, this.skipGap(Math.floor(this.clock))); // (a gap in local data: on to the next trades)
      const before = this.engine.now;
      this.ingestTo(this.clock);
      if (this.engine.now < Math.floor(this.clock)) this.clock = this.engine.now; // waiting for data
      if (this.engine.now !== before) {
        this.prefetch();
        this.hooks.onAdvance();
      }
      if (this.ended) { this.pause(); return; }
    }
    this.raf = requestAnimationFrame(this.frame);
  }

  play() {
    if (this.playing || this.ended) return;
    this.playing = true;
    this.lastFrame = performance.now();
    this.raf = requestAnimationFrame(this.frame);
    this.hooks.onState();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.clock = this.engine.now;
    this.hooks.onAdvance(); // show everything up to here
    this.hooks.onState();
  }

  /** Play on to the end of the current candle (or through the next one if a candle just closed). */
  async step(tf: number) {
    this.pause();
    const from = Math.max(this.engine.now, this.skipGap(this.engine.now)); // (in a gap: the next candle that has trades)
    const target = Math.min((Math.floor(from / tf) + 1) * tf, this.rangeEnd, Math.floor(this.avail));
    while (this.engine.now < target) {
      const key = this.cursor && this.engine.now >= this.cursor.end ? this.cursor.end : this.cursor?.key ?? this.keyAt(this.engine.now);
      await this.load(key);
      if (this.closed || this.playing) return;
      const before = this.engine.now;
      this.ingestTo(target);
      if (this.engine.now === before) break; // nothing more to have yet
    }
    this.clock = this.engine.now;
    this.prefetch();
    this.hooks.onAdvance();
    this.hooks.onState();
  }

  /** Back to the start point (the engine is rebuilt from scratch). */
  async reset() {
    this.pause();
    await this.build(() => {});
    this.hooks.onState();
  }

  close() {
    this.closed = true;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    clearInterval(this.poll);
    this.pieces.clear();
  }
}
