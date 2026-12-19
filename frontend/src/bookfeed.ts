/**
 * The order book of a replay (futures with depth files): the book as it stood at the end of each second, loaded an hour at a
 * time like the replay's trades. The server builds what a day needs the first time (a few seconds to a minute); until then,
 * and where the files say nothing, the ladder says why. `update(t)` puts the book as of replay time t into `book`.
 */
import { getBookFeed, getJob, prepareBook, type BookPiece } from "./api";
import { OrderBook } from "./book";

const HOUR = 3600;
const L = 10;
const NO_DATA = "No order book data in the files for this time";

export class BookFeed {
  readonly book: OrderBook;
  private scratch: OrderBook;
  private pieces = new Map<number, BookPiece>();
  private loading = new Set<number>();
  private prepared = new Set<string>();
  private preparing = new Map<string, Promise<void>>();
  private note = "Loading the order book...";
  private closed = false;
  private at = 0;                  // replay time of the last update
  /** called when an hour piece arrived (a paused replay has no other way to know) */
  onLoaded: (() => void) | null = null;
  private shown = "";              // what `book` shows now: "<piece>|<row>", or why there is none

  /** dp, dq: the decimals of the replay's prices and quantities (the book comes in the same units). */
  constructor(private symbol: string, private dp: number, private dq: number) {
    this.book = new OrderBook(dp, dq, () => {});
    this.scratch = new OrderBook(dp, dq, () => {});
    this.book.note = this.note;
  }

  close() { this.closed = true; this.pieces.clear(); this.loading.clear(); }

  /** Show the book as of replay time t (the engine has every second before t), and load what is coming. */
  update(t: number) {
    if (this.closed) return;
    this.at = t;
    const sec = Math.floor(t) - 1, key = Math.floor(sec / HOUR) * HOUR;
    this.load(key);
    if (sec - key > HOUR - 1200) this.load(key + HOUR);
    for (const k of this.pieces.keys()) if (k < key - HOUR || k > key + 3 * HOUR) this.pieces.delete(k); // (after a seek)
    const p = this.pieces.get(key);
    if (!p) return this.none(`loading|${this.note}`, this.note);
    // the last row at or before `sec`
    let lo = 0, hi = p.n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (p.ts[m] <= sec) lo = m + 1; else hi = m; }
    const i = lo - 1;
    if (i < 0) return this.none("none", NO_DATA);
    const row = `${key}|${i}`;
    if (row === this.shown) return;
    this.shown = row;
    const lv = (pr: Int32Array, q: Int32Array): [number, number][] => {
      const out: [number, number][] = [];
      for (let k = 0; k < L; k++) if (pr[i * L + k]) out.push([pr[i * L + k], q[i * L + k]]);
      return out;
    };
    const bids = lv(p.bp, p.bq), asks = lv(p.ap, p.aq);
    if (!bids.length && !asks.length) this.book.setState(t * 1000, null, null, NO_DATA);
    else this.book.setState(t * 1000, bids, asks);
  }

  /** The book at the end of every second in (from, to], for the heatmap: fn(book, second), only where it is known.
   * Returns the last second done: it stops at a second whose hour is not loaded yet, so the caller can come back to it. */
  eachSecond(from: number, to: number, fn: (book: OrderBook, sec: number) => void): number {
    let done = from, piece: BookPiece | undefined, key = NaN, i = 0;
    for (let sec = from + 1; sec <= to; sec++) {
      const k = Math.floor(sec / HOUR) * HOUR;
      if (k !== key) {
        piece = this.pieces.get(k);
        if (!piece) return done;
        key = k;
        let lo = 0, hi = piece.n;
        while (lo < hi) { const m = (lo + hi) >> 1; if (piece.ts[m] <= sec) lo = m + 1; else hi = m; }
        i = lo - 1;
      } else {
        while (i + 1 < piece!.n && piece!.ts[i + 1] <= sec) i++;
      }
      done = sec;
      if (i < 0 || !piece) continue;
      const lv = (pr: Int32Array, q: Int32Array): [number, number][] => {
        const out: [number, number][] = [];
        for (let j = 0; j < L; j++) if (pr[i * L + j]) out.push([pr[i * L + j], q[i * L + j]]);
        return out;
      };
      const bids = lv(piece.bp, piece.bq), asks = lv(piece.ap, piece.aq);
      if (!bids.length || !asks.length) continue;
      this.scratch.setState(sec * 1000, bids, asks);
      fn(this.scratch, sec);
    }
    return done;
  }

  private none(id: string, note: string) {
    if (this.shown === id) return;
    this.shown = id;
    this.book.setState(this.at * 1000, null, null, note);
  }

  private load(key: number) {
    if (this.pieces.has(key) || this.loading.has(key)) return;
    this.loading.add(key);
    const day = new Date(key * 1000).toISOString().slice(0, 10);
    (async () => {
      try {
        await this.ensureDay(day);
        const piece = await getBookFeed(this.symbol, this.dp, this.dq, key, key + HOUR);
        if (this.closed) return;
        this.pieces.set(key, piece);
        this.loading.delete(key);
        this.shown = "";
        this.update(this.at);
        this.onLoaded?.();
      } catch (e) {
        this.note = (e as Error).message;
        this.none(`error|${this.note}`, this.note);
        window.setTimeout(() => { this.loading.delete(key); if (!this.closed) this.update(this.at); }, 5000); // then try again
      }
    })();
  }

  /** Ask the server to have the day's book ready (it builds it the first time), and wait for it. */
  private ensureDay(day: string): Promise<void> {
    if (this.prepared.has(day)) return Promise.resolve();
    let p = this.preparing.get(day);
    if (!p) {
      p = (async () => {
        let job = await prepareBook(this.symbol, day);
        while (job.state === "running" && !this.closed) {
          this.note = job.day_progress === null ? job.message : `${job.message} ${Math.round(job.day_progress * 100)}%`;
          this.none(`loading|${this.note}`, this.note);
          await new Promise((r) => setTimeout(r, 700));
          job = await getJob(job.id);
        }
        if (job.state === "error") throw new Error(job.message);
        this.prepared.add(day);
      })().finally(() => this.preparing.delete(day));
      this.preparing.set(day, p);
    }
    return p;
  }
}
