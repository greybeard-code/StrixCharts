// Live against the stand-in Binance: a minute without connection, midnight, a new archive while live.
// Mock clock: 2026-11-21 23:53 at the start (the trades are 2026-11-22's, moved 12 h back).
import { launch, sleep } from "./cdp.mjs";
import { digest, compare } from "./digest.mjs";
import { slicesFromTrades, decodeFeed } from "../../frontend/src/engine.ts";

const APP = "http://localhost:8780", MOCK = "http://127.0.0.1:8790";
const D21 = Date.parse("2026-11-21T00:00:00Z") / 1000, MID = D21 + 86400;
const ctl = async (p, method = "POST") => (await fetch(MOCK + p, { method })).json();
const mockNow = async () => (await ctl("/ctl/stats", "GET")).now / 1000;
const until = async (t) => { while ((await mockNow()) < t) await sleep(250); };
const hms = (t) => new Date(t * 1000).toISOString().slice(11, 19);
let bad = 0;

const b = await launch();
const t0 = Date.now();
await b.send("Page.navigate", { url: `${APP}/?symbol=BTCUSDT&tf=1m&panes=vol,delta,cvd&cvd=day&fp=1&row=auto&imb=3&bub=1&bf=auto&bs=low&vw=1&vwm=session&vwb=12&pf=1&pt=dv&pp=day.vis&pva=70&prow=auto&pnp=1&live=1&ld=0&lfh=4` });
const st = async () => JSON.parse(await b.ev(`const o=window.orderflow,r=o.replay;if(!r||!r.engine)return '{}';return JSON.stringify({base:r.engine.base,now:r.engine.now,n:o.candles?.t.length,conn:r.status?.connected,disc:r.status?.disconnects,notice:r.status?.notice,state:document.getElementById('lv-state-text')?.textContent??document.querySelector('.lv-state')?.textContent,left:r.status?.fill.left,split:r.splitOrders,minutes:r.minutesOnly(),overlay:!document.getElementById('overlay').classList.contains('hidden')})`));
for (;;) { await sleep(300); let s; try { s = await st(); } catch { continue; } if (s.n && !s.overlay) { console.log(`chart shown after ${((Date.now() - t0) / 1000).toFixed(1)} s at ${hms(await mockNow())}`, JSON.stringify(s)); break; } }
await b.shot("mock_start");

// --- a minute without connection
await until(MID - 240);
console.log("outage for 60 s starting", hms(await mockNow()));
await ctl("/ctl/outage?secs=60");
for (let i = 0; i < 8; i++) { await sleep(1000); }
const during = await st(); console.log("during the outage:", JSON.stringify({ conn: during.conn, notice: during.notice, state: during.state }));
await b.shot("mock_outage");
for (let i = 0; i < 120; i++) { await sleep(1000); const s = await st(); if (s.conn && i > 50) { console.log(`connected again at ${hms(await mockNow())}`, JSON.stringify({ disc: s.disc, split: s.split })); break; } }

// --- midnight
await until(MID + 20);
await b.shot("mock_midnight");
let s = await st(); console.log("20 s after midnight:", JSON.stringify({ base: s.base, now: hms(s.now), n: s.n, minutes: s.minutes, split: s.split }));
await until(MID + 75);

// --- what the browser holds vs the raw trades (an independent path: straight from the stand-in, no app server)
const W0 = MID - 900, W1 = MID + 60;
const { digest: browser, candles } = JSON.parse(await b.ev(`const digest=${digest.toString()};const r=window.orderflow.replay;const v=r.engine.feedView(${W0},${W1}).feed;const c=window.orderflow.candles;return JSON.stringify({digest:digest(v,${W0},${W1}),candles:{t:c.t,o:c.o,h:c.h,l:c.l,c:c.c,v:c.v,bv:c.bv}})`));
const trades = []; let from = null;
for (let a = W0 * 1000; ;) {
  const rows = await (await fetch(`${MOCK}/fapi/v1/aggTrades?symbol=BTCUSDT&limit=1000&${from === null ? `startTime=${a}&endTime=${W1 * 1000 - 1}` : `fromId=${from}`}`)).json();
  let done = !rows.length;
  for (const x of rows) { if (x.T >= W1 * 1000) { done = true; break; } trades.push({ ms: x.T, p: Math.round(+x.p * 10), q: Math.round(+x.q * 1000), sell: x.m }); from = x.a + 1; }
  if (done || rows.length < 1000 && from === null) break;
}
bad += compare(`browser vs raw trades ${hms(W0)}-${hms(W1)} (outage and midnight inside)`, browser, digest(slicesFromTrades(trades, 0, 10), W0, W1));

// --- the archive of 11-21 arrives
console.log("archive of 2026-11-21 released at", hms(await mockNow()), JSON.stringify(await ctl("/ctl/release?day=2026-11-21")));
const tr = Date.now();
for (let i = 0; i < 240; i++) { await sleep(500); s = await st(); if (s.base === MID) break; }
console.log(`browser switched 2026-11-21 to the archive after ${((Date.now() - tr) / 1000).toFixed(1)} s:`, JSON.stringify({ base: s.base, n: s.n, conn: s.conn, minutes: s.minutes }));
await sleep(3000);
await b.shot("mock_archived");
const after = JSON.parse(await b.ev(`const c=window.orderflow.candles;return JSON.stringify({t:c.t,o:c.o,h:c.h,l:c.l,c:c.c,v:c.v,bv:c.bv})`));
// candles of 11-21 from 20:00 on: live-built (before) = archive-built (after)
let cb = 0, cn = 0;
for (let i = 0; i < candles.t.length; i++) {
  const t = candles.t[i]; if (t < MID - 4 * 3600 || t >= MID) continue;
  const j = after.t.indexOf(t); cn++;
  if (j < 0 || ["o", "h", "l", "c", "v", "bv"].some((k) => Math.abs(after[k][j] - candles[k][i]) > 1e-6)) { if (cb++ < 3) console.log("  candle differs", hms(t), j); }
}
console.log(`${cb ? "FAIL" : "ok  "} 1m candles 20:00-24:00 built live = built from the archive (${cn} candles)`); bad += cb ? 1 : 0;
// and the archive's own feed vs what the browser had
const info = await (await fetch(`${APP}/api/feed_info?symbol=BTCUSDT&start=2026-11-21&end=2026-11-21`)).json();
const af = decodeFeed(await (await fetch(`${APP}/api/feed?symbol=BTCUSDT&start=2026-11-21&end=2026-11-21&dp=${info.dp}&dq=${info.dq}&t_from=${W0}&t_to=${MID}`)).arrayBuffer(), info.dp, info.dq);
const bx = { secs: browser.secs.filter((x) => +x.split(" ")[0] < MID), orders: browser.orders.filter((x) => +x.split(" ")[0] < MID * 1000) };
bad += compare(`browser (live) vs archive ${hms(W0)}-24:00`, bx, digest(af, W0, MID), true);
const fs = await import("node:fs");
console.log("live folder of 2026-11-21 deleted:", !fs.existsSync(`${process.env.APP_DIR}/data/live/BTCUSDT/2026-11-21`), "; 2026-11-22 runs:", fs.readFileSync(`${process.env.APP_DIR}/data/live/BTCUSDT/2026-11-22/runs.json`, "utf8"));
console.log("stand-in stats:", JSON.stringify(await ctl("/ctl/stats", "GET")));
console.log("page errors:", b.errors.slice(0, 3));
console.log(bad ? `${bad} FAILURES` : "ALL OK");
b.close(); setTimeout(() => process.exit(0), 1500);
