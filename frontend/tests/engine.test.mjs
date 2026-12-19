/**
 * Engine tests. Needs a running server with the days prepared:
 *   node tests/engine.test.mjs [port]
 * 1) a replay that reaches the end of a day must equal the normal chart (server) in every feature
 * 2) whatever happens after the replay moment must not change anything (tampered future)
 * 3) playing in small, random steps must equal playing in one go
 */
import { CandleView, Engine, FeedCursor, VwapView, decodeFeed, emptyCandles, mergeProfiles } from "../src/engine.ts";
import { sessionDays, setSessionDays } from "../src/session.ts";

const PORT = process.argv[2] ?? "8765";
const DAY = 86400;
const q = (o) => new URLSearchParams(o).toString();
const api = async (path, o) => {
  const r = await fetch(`http://localhost:${PORT}/api/${path}?${q(o)}`);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r;
};
const json = (path, o) => api(path, o).then((r) => r.json());
const ts = (d) => Date.parse(d + "T00:00:00Z") / 1000;
const iso = (t) => new Date(t * 1000).toISOString().slice(0, 10);
let fails = 0, checks = 0;

function same(name, a, b, tol = 2e-6) {
  checks++;
  if (a.length !== b.length) { fails++; console.log(`  FAIL ${name}: ${a.length} vs ${b.length} values`); return; }
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x === null || y === null || !(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y) * 1e-3))) {
      fails++; console.log(`  FAIL ${name}[${i}]: ${x} vs ${y}`); return;
    }
  }
}

async function loadChunks(symbol, start, end, from, to, info) {
  const out = [];
  for (let t = from; t < to; t += 3600) {
    const r = await api("feed", { symbol, start, end, dp: info.dp, dq: info.dq, t_from: t, t_to: t + 3600 });
    out.push(decodeFeed(await r.arrayBuffer(), info.dp, info.dq));
  }
  return out;
}

function play(info, base, chunks, until, stepper) {
  const e = new Engine({ base, dp: info.dp, dq: info.dq, strengths: info.strengths, floorPct: info.floor_pct });
  let t = base;
  for (const f of chunks) {
    const cur = new FeedCursor(f);
    const end = Math.min(t + 3600, until);
    if (t >= until) break;
    if (!stepper) cur.playUntil(e, end);
    else for (let x = t; x < end;) { x = Math.min(end, x + stepper(e)); cur.playUntil(e, x); }
    t += 3600;
  }
  return e;
}

async function history(symbol, start, histEnd, tf, cvd, mode, window, pRef) {
  const none = histEnd < start;
  const c = none ? emptyCandles() : await json("candles", { symbol, start, end: histEnd, tf, cvd });
  const v = none ? { t: [], vwap: [], sd: [], full_from: ts(start) + (mode === "rolling" ? window : 0) }
    : await json("vwap", { symbol, start, end: histEnd, tf, mode, window });
  let sums = null;
  if (!none && (mode === "rolling" || (sessionDays() && mode === "session"))) { // (a session that began before the base needs its first part too)
    const parts = [];
    for (let d = ts(start); d <= ts(histEnd); d += DAY) {
      const a = new Float64Array(await (await api("vwap_seconds", { symbol, day: iso(d), ref: pRef })).arrayBuffer());
      const n = a.length / 4;
      parts.push([a.subarray(0, n), a.subarray(n, 2 * n), a.subarray(2 * n, 3 * n), a.subarray(3 * n)]);
    }
    const n = parts.reduce((x, p) => x + p[0].length, 0);
    sums = { ts: new Float64Array(n), v: new Float64Array(n), pv: new Float64Array(n), pv2: new Float64Array(n) };
    let k = 0, V = 0, P = 0, Q = 0;
    for (const p of parts) for (let i = 0; i < p[0].length; i++, k++) {
      sums.ts[k] = p[0][i]; sums.v[k] = V += p[1][i]; sums.pv[k] = P += p[2][i]; sums.pv2[k] = Q += p[3][i];
    }
  }
  return { c, v, sums };
}

const TFS = { "5s": 5, "1m": 60, "15m": 900, "4h": 14400, "1d": 86400 };

/** Every feature of engine e (plus history) vs the normal chart of start..end. */
async function compareWithChart(label, e, symbol, start, end, tick) {
  const histEnd = iso(e.base - DAY);
  const f0 = fails;
  for (const [tf, sec] of Object.entries(TFS)) {
    for (const cvd of ["none", "day"]) {
      const { c } = await history(symbol, start, histEnd, tf, cvd, "session", 3600, 0);
      const view = new CandleView(e, sec, cvd, c); view.update();
      const ref = await json("candles", { symbol, start, end, tf, cvd });
      for (const k of Object.keys(ref)) same(`${label} candles ${tf} cvd=${cvd} ${k}`, view.out[k], ref[k]);
    }
    for (const [mode, win] of [["session", 3600], ["rolling", 5400], ["rolling", 30 * 3600]]) {
      const { v, sums } = await history(symbol, start, histEnd, tf, "none", mode, win, e.pRef);
      const hist = v.t.length;
      const cv = new CandleView(e, sec, "none", { ...emptyCandles(), t: [...v.t] }); cv.update();
      const view = new VwapView(e, sec, mode, win, v, sums); view.update(cv.out.t, hist);
      const ref = await json("vwap", { symbol, start, end, tf, mode, window: win });
      same(`${label} vwap ${tf} ${mode} t`, view.out.t, ref.t);
      for (const k of ["vwap", "sd"]) same(`${label} vwap ${tf} ${mode} ${win} ${k}`, view.out[k], ref[k], 2e-4);
    }
  }
  // footprints: every candle of the engine's days
  for (const [tf, rows] of [["1m", [10, 100, 1000]], ["5s", [50]], ["1h", [100, 2500]]]) {
    for (const m of rows) {
      const row = Number((m * tick).toFixed(8)), sec = { "1m": 60, "5s": 5, "1h": 3600 }[tf];
      for (let t = e.base; t < e.now; t += 7200) {
        let ref;
        try { ref = await json("footprint", { symbol, start, end, tf, row, t_from: t, t_to: t + 7200 }); }
        catch (x) { if (String(x).includes("413")) continue; throw x; } // the chart cannot show that either
        for (let i = 0; i < ref.t.length; i++) {
          const fp = e.footprint(ref.t[i], sec, row);
          const a = ref.off[i], z = ref.off[i + 1];
          const n = ref.r[z - 1] - ref.r[a] + 1, b = new Float64Array(n), s = new Float64Array(n);
          for (let j = a; j < z; j++) { b[ref.r[j] - ref.r[a]] = ref.b[j]; s[ref.r[j] - ref.r[a]] = ref.s[j]; }
          same(`${label} footprint ${tf} ${row} ${ref.t[i]} buy`, fp?.b ?? [], b);
          same(`${label} footprint ${tf} ${row} ${ref.t[i]} sell`, fp?.s ?? [], s);
          if (fp && fp.r0 !== ref.r[a]) { fails++; console.log("  FAIL footprint row", label, tf, row); }
        }
      }
    }
  }
  // profiles: whole days, and ranges crossing into history
  const S = ts(start), N = e.now;
  const ranges = [[e.base, e.base + DAY], [e.base + 7205, N - 3600], [S, N], [Math.max(S, e.base - 5000), e.base + 5000]];
  for (const [a, b] of ranges) for (const m of [100, 500, 7]) {
    const row = Number((m * tick).toFixed(8));
    let ref;
    try { ref = (await json("profiles", { symbol, start, end, row, ranges: `${a}-${b}` })).profiles[0]; }
    catch (x) { if (String(x).includes("413")) continue; throw x; }
    let p = e.profile("t", Math.max(a, e.base), b, row, null);
    if (a < e.base) p = mergeProfiles((await json("profiles", { symbol, start, end: histEnd, row, ranges: `${a}-${e.base}` })).profiles[0], p, a, b);
    checks++; if (p.r0 !== ref.r0) { fails++; console.log(`  FAIL ${label} profile r0`); }
    same(`${label} profile ${a}-${b} ${row} buy`, p.b, ref.b, 1e-4);
    same(`${label} profile ${a}-${b} ${row} sell`, p.s, ref.s, 1e-4);
  }
  // big trades: what the chart may show (>= the floor), and the automatic thresholds
  const ref = await json("bigtrades", { symbol, start, end });
  const days = ref.days.filter((d) => d.t >= e.base);
  e.big.days.filter((d) => d.t >= e.base).forEach((d, i) => { // (bubbles of days dropped from memory stay listed)
    same(`${label} big orders count`, [d.orders], [days[i].orders]);
    same(`${label} big floor`, [d.floor], [days[i].floor]);
    for (const k of Object.keys(d.thresholds)) same(`${label} big ${k}`, [d.thresholds[k]], [days[i].thresholds[k]]);
  });
  const mine = e.big.t.map((_, i) => i).filter((i) => e.big.t[i] >= e.base * 1000 && e.big.q[i] >= days.find((d) => d.t === Math.floor(e.big.t[i] / 1000 / DAY) * DAY).floor - 1e-9);
  const theirs = ref.t.map((_, i) => i).filter((i) => ref.t[i] >= e.base * 1000);
  mine.sort((x, y) => e.big.t[x] - e.big.t[y] || e.big.sell[x] - e.big.sell[y]); // (orders can be listed late)
  for (const k of ["t", "sell", "q", "n", "p", "pmin", "pmax"]) same(`${label} big ${k}`, mine.map((i) => e.big[k][i]), theirs.map((i) => ref[k][i]));
  console.log(`${fails === f0 ? "ok  " : "FAIL"} ${label}: equals the normal chart`);
}

/** Everything the chart could ask for at this moment, as one comparable string. */
function snapshot(e, tick) {
  const out = [e.now, e.version > 0];
  for (const tf of [5, 60, 900]) {
    const v = new CandleView(e, tf, "none", emptyCandles()); v.update(); out.push(v.out);
    const w = new VwapView(e, tf, "session", 0, { t: [], vwap: [], sd: [], full_from: 0 }, null); w.update(v.out.t, 0); out.push(w.out);
    const r = new VwapView(e, tf, "rolling", 3600, { t: [], vwap: [], sd: [], full_from: 0 }, null); r.update(v.out.t, 0); out.push(r.out);
    for (const t of v.out.t.slice(-30)) { const f = e.footprint(t, tf, 100 * tick); out.push(f && [f.r0, [...f.b], [...f.s], f.poc]); }
  }
  for (const [a, b] of [[e.base, e.base + DAY], [e.base + 600, e.base + 10 * DAY], [e.now - 5000, e.now + 5000]]) {
    const p = e.profile(`s${a}`, a, b, 100 * tick, null); out.push([p.r0, [...p.b], [...p.s]]);
  }
  // what can be shown: orders at or above their day's floor, in time order (the internal list order may differ)
  const floorAt = (ms) => e.big.days.find((d) => d.t === Math.floor(ms / 1000 / 86400) * 86400).floor;
  const shown = e.big.t.map((t, i) => i).filter((i) => e.big.q[i] >= floorAt(e.big.t[i]) - 1e-9)
    .sort((x, y) => e.big.t[x] - e.big.t[y] || e.big.sell[x] - e.big.sell[y]).map((i) => [e.big.t[i], e.big.sell[i], e.big.q[i], e.big.p[i]]);
  out.push(e.big.days, shown);
  return JSON.stringify(out);
}

// Futures symbols are tested when the server offers them (ONLY=NQ,MNQ or ONLY=BTCUSDT to pick; needs those days' data).
const SYMBOLS = (await json("symbols", {})).symbols;
const CASES = [
  ["BTCUSDT", "2025-10-10", "2025-10-10", 0.1], ["BTCUSDT", "2025-10-08", "2025-10-10", 0.1],
  ["BTCUSDT", "2025-10-11", "2025-10-11", 0.1], ["ETHUSDT", "2025-10-10", "2025-10-10", 0.01],
  ["SOLUSDT", "2025-10-10", "2025-10-10", 0.01],
  // summer (22:00Z session start), winter (23:00Z), a Sunday evening that starts Monday's session, and an empty Saturday
  ["NQ", "2026-07-13", "2026-07-14", 0.25], ["NQ", "2026-12-01", "2026-12-02", 0.25], ["MNQ", "2026-11-29", "2026-11-30", 0.25],
  ["NQ", "2026-11-27", "2026-11-28", 0.25],
].filter(([sym]) => sym in SYMBOLS && (!process.env.ONLY || process.env.ONLY.split(",").includes(sym)));
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

for (const [symbol, start, end, tick] of CASES) {
  setSessionDays(SYMBOLS[symbol].session === "et18"); // (futures: days are trading sessions, as in the app)
  const info = await json("feed_info", { symbol, start, end });
  const base = ts(end);
  const chunks = await loadChunks(symbol, start, end, base, base + DAY, info);
  const t0 = performance.now();
  const e = play(info, base, chunks, base + DAY);
  console.log(`${symbol} ${end}: ${e.cellCount.toLocaleString()} rows played in ${Math.round(performance.now() - t0)} ms`);
  await compareWithChart(`${symbol} ${start}..${end}`, e, symbol, start, end, tick);

  // stepping: random small and large steps, asking for features along the way (like a real replay with scrolling)
  let k = 0;
  const e2 = play(info, base, chunks, base + DAY, (x) => {
    if (++k % 97 === 0) {
      x.profile("vis", x.now - Math.floor(rnd() * 9000), x.now, 100 * tick, null);
      x.footprint(Math.floor((x.now - 1) / 60) * 60, 60, 100 * tick);
      x.footprint(Math.floor((x.now - 1) / 900) * 900, 900, 500 * tick);
    }
    return rnd() < 0.5 ? 1 : 1 + Math.floor(rnd() * 120);
  });
  checks++;
  if (snapshot(e2, tick) !== snapshot(e, tick)) { fails++; console.log("  FAIL stepping differs from one go"); } else console.log("ok   random steps equal one go");
  const v = new CandleView(e2, 60, "none", emptyCandles()); // incremental candles vs rebuilt
  const e3 = new Engine({ base, dp: info.dp, dq: info.dq, strengths: info.strengths, floorPct: info.floor_pct });
  const inc = new CandleView(e3, 60, "none", emptyCandles());
  const vw = new VwapView(e3, 60, "session", 0, { t: [], vwap: [], sd: [], full_from: 0 }, null);
  chunks.forEach((f, i) => { const c = new FeedCursor(f); for (let x = base + i * 3600; x < base + (i + 1) * 3600;) { x += 1 + Math.floor(rnd() * 40); x = Math.min(x, base + (i + 1) * 3600); c.playUntil(e3, x); const ch = inc.update(); vw.update(inc.out.t, ch < 0 ? inc.out.t.length - 1 : ch - 1); } });
  v.update();
  for (const key of Object.keys(v.out)) same(`incremental candles ${key}`, inc.out[key], v.out[key]);
  const full = new VwapView(e2, 60, "session", 0, { t: [], vwap: [], sd: [], full_from: 0 }, null); full.update(v.out.t, 0);
  same("incremental vwap", vw.out.vwap, full.out.vwap, 1e-9);

  // tampered future: change everything after T (prices x2, sizes x50, extra huge orders) - nothing may differ
  for (const T of [base + 3601, base + 21 * 3600 + 14 * 60 + 7, base + 21 * 3600 + 20 * 60, base + 86399]) {
    const evil = chunks.map((f) => {
      const g = Object.fromEntries(Object.entries(f).map(([key, a]) => [key, a.slice()]));
      let cell = 0;
      for (let i = 0; i < g.ts.length; i++) {
        const after = g.ts[i] >= T;
        if (after) { for (const key of ["o", "h", "l", "c"]) g[key][i] *= 2; g.bv[i] *= 50; g.sv[i] += 999999; g.dhi[i] += 12345; g.no[i] += 5000; }
        for (let j = 0; j < g.cells[i]; j++, cell++) if (after) { g.cp[cell] *= 2; g.cb[cell] += 777; }
      }
      for (let j = 0; j < g.bigMs.length; j++) if (g.bigMs[j] >= T * 1000) { g.bigQ[j] *= 100; }
      return g;
    });
    checks++;
    if (snapshot(play(info, base, chunks, T), tick) !== snapshot(play(info, base, evil, T), tick)) { fails++; console.log(`  FAIL future leaks at ${T}`); }
  }
  console.log("ok   tampered future checked at 4 moments");
  if (symbol === "BTCUSDT" && start !== end) {
    // long replays drop old days from memory: base moves to the next midnight, results stay the same
    const b0 = ts("2025-10-09"), i2 = await json("feed_info", { symbol, start, end });
    const two = [...await loadChunks(symbol, start, end, b0, b0 + DAY, i2), ...chunks];
    const d = play(i2, b0, two.slice(0, 24), b0 + DAY);
    const view = new CandleView(d, 60, "none", emptyCandles()); view.update();
    view.dropped(d.dropBefore(b0 + DAY));
    two.slice(24).forEach((f, i) => { new FeedCursor(f).playUntil(d, b0 + DAY + (i + 1) * 3600); view.update(); });
    await compareWithChart("after dropping a day", d, symbol, start, end, tick);
    const ref = await json("candles", { symbol, start: "2025-10-09", end, tf: "1m", cvd: "none" });
    for (const key of Object.keys(ref)) same(`dropped candles ${key}`, view.out[key], ref[key]);
  }
}
console.log(`\n${checks.toLocaleString()} checks, ${fails} failures`);
process.exit(fails ? 1 : 0);
