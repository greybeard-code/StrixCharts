import { decodeFeed, type BigTrades, type Feed, type Minutes } from "./engine";
export type { BigTrades } from "./engine";

export interface SymbolInfo {
  tick: number; precision: number;
  /** "binance" (archive + live), "futures" (own tick files: history and replay only) or "local" (own trade files, history and replay) */
  source?: "binance" | "futures" | "local";
  /** money per 1.00 of price for one contract / coin */
  point_value?: number;
  folder?: string; tz?: string;
  /** what quantities are counted in (BTC, contracts, ...) */
  unit?: string;
  live?: boolean;
  /** "et18": a day is a trading session (18:00 US/Eastern to 18:00); absent: UTC days */
  session?: string;
  /** futures and local data: the first and last day the data covers */
  first_day?: string | null; last_day?: string | null;
  /** futures: there are order book (depth) files: the DOM works in a replay */
  book?: boolean;
}
export interface Meta { symbols: Record<string, SymbolInfo>; timeframes: string[]; version: string }

export interface Job {
  id: string;
  state: "running" | "done" | "error";
  message: string;
  days: number;
  day_index: number;
  day_progress: number | null;
  /** local data: the days of the range that have no trades (weekend, holiday, no file) */
  empty_days?: string[];
}

/** Column-wise candles: t (UTC seconds), OHLC, total/buy/sell volume, trade count, CVD OHLC. */
export interface Candles {
  t: number[]; o: number[]; h: number[]; l: number[]; c: number[];
  v: number[]; bv: number[]; sv: number[]; n: number[];
  cvd_o: number[]; cvd_h: number[]; cvd_l: number[]; cvd_c: number[];
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error("Cannot reach the StrixCharts server. Is the Start.bat window still open?");
  }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail ?? detail; } catch { /* not JSON */ }
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return res.json() as Promise<T>;
}

export const getMeta = () => request<Meta>("/api/symbols");

// ---- local data (trade files on this computer)
export interface LocalPreview {
  files: number; first_file: string; format: string; columns: Record<string, string>;
  named_from: string | null; named_to: string | null; trades_in_first: number; skipped_in_first: number;
  sample: { time_ms: number; price: number; size: number; aggressor: string }[]; tick_guess: number | null;
}
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
export const localPreview = (folder: string, tz: string) => request<LocalPreview>("/api/local/preview", post({ folder, tz }));
export const localSave = (s: { name: string; folder: string; tick: number; point_value: number; tz: string }) =>
  request<{ symbol: string; symbols: Record<string, SymbolInfo> }>("/api/local/save", post(s));
export const localRemove = (symbol: string) =>
  request<{ symbols: Record<string, SymbolInfo> }>(`/api/local?${new URLSearchParams({ symbol })}`, { method: "DELETE" });

export const prepare = (symbol: string, start: string, end: string) =>
  request<Job>("/api/prepare", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ symbol, start, end }),
  });

export const getJob = (id: string) => request<Job>(`/api/jobs/${id}`);

export const getCandles = (symbol: string, start: string, end: string, tf: string, cvd: string) =>
  request<Candles>(`/api/candles?${new URLSearchParams({ symbol, start, end, tf, cvd })}`);

/** Big orders (all fills of one aggressor side in one millisecond), column-wise. t in milliseconds. */
export const getBigTrades = (symbol: string, start: string, end: string) =>
  request<BigTrades>(`/api/bigtrades?${new URLSearchParams({ symbol, start, end })}`);

/** Futures data: stretches without any trades (seconds, UTC) and price steps where the data changes contract. */
export interface FeedMarks { gaps: [number, number][]; rolls: { t: number; from: number; to: number }[] }

export const getMarks = (symbol: string, start: string, end: string) =>
  request<FeedMarks>(`/api/marks?${new URLSearchParams({ symbol, start, end })}`);

/** VWAP + standard deviation at each candle close. Values before full_from are incomplete (rolling warm-up). */
export interface VwapData { t: number[]; vwap: (number | null)[]; sd: (number | null)[]; full_from: number }

export const getVwap = (symbol: string, start: string, end: string, tf: string, mode: string, window: number) =>
  request<VwapData>(`/api/vwap?${new URLSearchParams({ symbol, start, end, tf, mode, window: String(window) })}`);

/** A price profile over [from, to): buy (b) and sell (s) volume per row, dense from row index r0. */
export interface ProfileData { from: number; to: number; row: number; r0: number; b: ArrayLike<number>; s: ArrayLike<number> }

export const getProfiles = (symbol: string, start: string, end: string, row: number, ranges: [number, number][],
                             clip: { p0: number; p1: number } | null = null) =>
  request<{ profiles: ProfileData[] }>(`/api/profiles?${new URLSearchParams({
    symbol, start, end, row: String(row), ranges: ranges.map(([a, b]) => `${a}-${b}`).join(","),
    ...(clip ? { p_from: String(clip.p0), p_to: String(clip.p1) } : {}),
  })}`);

/** Sparse footprint for candles starting in [from, to): rows r with buy (ask) b and sell (bid) s volume. */
export interface FootprintChunk { row: number; t: number[]; off: number[]; r: number[]; b: number[]; s: number[] }

export const getFootprint = (symbol: string, start: string, end: string, tf: string, row: number, from: number, to: number) =>
  request<FootprintChunk>(`/api/footprint?${new URLSearchParams({
    symbol, start, end, tf, row: String(row), t_from: String(from), t_to: String(to),
  })}`);

// ------------------------------------------------------------------ replay feed (binary)
export interface FeedInfo {
  dp: number; dq: number; strengths: Record<string, number>; floor_pct: number;
  /** local data: the [from, to) stretches (UTC seconds) that have trades; a replay jumps over the gaps between them */
  spans?: [number, number][];
}

export const getFeedInfo = (symbol: string, start: string, end: string) =>
  request<FeedInfo>(`/api/feed_info?${new URLSearchParams({ symbol, start, end })}`);

async function binary(url: string): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("Cannot reach the StrixCharts server. Is the Start.bat window still open?");
  }
  if (!res.ok) throw new Error(`Replay data could not be loaded (${res.status})`);
  return res.arrayBuffer();
}

/** All trading in [from, to), in one-second slices (from/to within one UTC day). */
export const getFeed = async (symbol: string, start: string, end: string, dp: number, dq: number, from: number, to: number): Promise<Feed> =>
  decodeFeed(await binary(`/api/feed?${new URLSearchParams({
    symbol, start, end, dp: String(dp), dq: String(dq), t_from: String(from), t_to: String(to),
  })}`), dp, dq);

/** Per-second VWAP sums of one day: float64 columns ts, v, pv, pv2 (prices relative to ref). */
export const getVwapSeconds = async (symbol: string, day: string, ref: number) =>
  new Float64Array(await binary(`/api/vwap_seconds?${new URLSearchParams({ symbol, day, ref: String(ref) })}`));

// ------------------------------------------------------------------ live mode
export interface LiveStatus {
  connected: boolean; error: string | null; notice: string; offset: number; delay: number | null; upto: number;
  disconnects: number;
  fill: {
    hours: number | null; from: number; to: number; total: number; left: number; task: [number, number] | null; rate: number;
    /** market time filled (ms), progress in the hour being fetched (0..1), speed (x real time), seconds left */
    done: number; pos: number | null; piece: number | null; speed: number; eta: number | null;
    last_hour: { missing: number; eta: number | null };
  };
  weight: { used: number; budget: number; limit: number; paused: number; pauses: number };
}
export interface LivePlan {
  symbol: string; now: number; today: number; start: string; base: number | null; days: { day: string; t: number; archived: boolean }[];
  dp: number; dq: number; upto: number; last_id: number | null; covered: [number, number][]; status: LiveStatus;
  strengths: Record<string, number>; floor_pct: number;
}

export const getLivePlan = (symbol: string, back: number) =>
  request<LivePlan>(`/api/live/plan?${new URLSearchParams({ symbol, back: String(back) })}`);

export const getLiveFeed = async (symbol: string, dp: number, dq: number, from: number, to: number): Promise<Feed> =>
  decodeFeed(await binary(`/api/live/feed?${new URLSearchParams({
    symbol, dp: String(dp), dq: String(dq), t_from: String(from), t_to: String(to),
  })}`), dp, dq);

export const getLiveMinutes = async (symbol: string, dp: number, dq: number, from: number, to: number) => {
  const m = await request<Minutes & { dp: number; dq: number }>(`/api/live/minutes?${new URLSearchParams({
    symbol, dp: String(dp), dq: String(dq), t_from: String(from), t_to: String(to),
  })}`);
  if (m.dp !== dp || m.dq !== dq) throw new Error(`1-minute candles came in other units than asked for (${m.dp}/${m.dq})`);
  return m as Minutes;
};

export const setLiveFill = (symbol: string, hours: number | null) =>
  request<LiveStatus>("/api/live/fill", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol, hours }),
  });

/** A replay whose range reaches days without an archive: what each day is, and how far filling is. */
export interface ReplayPlan extends FeedInfo {
  days: { day: string; t: number; kind: "stored" | "archive" | "live" }[];
  live_from: number | null; upto: number; left: number; total: number; rate: number; error: string | null; notice: string;
}

export const prepareReplay = (symbol: string, start: string, end: string) =>
  request<ReplayPlan>("/api/live/replay", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol, start, end }),
  });

export const getLiveUpto = (symbol: string) =>
  request<{ upto: number; connected: boolean }>(`/api/live/upto?${new URLSearchParams({ symbol })}`);

/** Low/high of the market after a history range until now (whether untested POCs were traded again later). */
export interface AfterRange { interval: string | null; t: number[]; lo: number[]; hi: number[]; partial?: boolean }
export const getAfterRange = (symbol: string, end: string) =>
  request<AfterRange>(`/api/after_range?${new URLSearchParams({ symbol, end })}`);

export const cancelReplayFill = (symbol: string) =>
  request<LiveStatus>("/api/live/replay_cancel", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol }),
  });

// ------------------------------------------------------------------ order book of a replay (futures depth files)
/** The book at the end of each listed second: n rows, `ts`, and per row the 10 best levels (best first, 0 = no level). */
export interface BookPiece { n: number; ts: Int32Array; bp: Int32Array; ap: Int32Array; bq: Int32Array; aq: Int32Array }

export const prepareBook = (symbol: string, day: string) =>
  request<Job>("/api/book/prepare", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol, day }),
  });

export async function getBookFeed(symbol: string, dp: number, dq: number, from: number, to: number): Promise<BookPiece> {
  const buf = await binary(`/api/book_feed?${new URLSearchParams({ symbol, dp: String(dp), dq: String(dq), t_from: String(from), t_to: String(to) })}`);
  const h = new Int32Array(buf, 0, 4), n = h[0];
  if (h[1] !== 1000 + dp * 10 + dq) throw new Error(`Order book data came in other units than asked for (${h[1]})`);
  const a = new Int32Array(buf, 16), L = 10;
  return {
    n, ts: a.subarray(0, n), bp: a.subarray(n, n + n * L), ap: a.subarray(n + n * L, n + 2 * n * L),
    bq: a.subarray(n + 2 * n * L, n + 3 * n * L), aq: a.subarray(n + 3 * n * L, n + 4 * n * L),
  };
}
