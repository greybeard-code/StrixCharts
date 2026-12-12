// Bug of m09: an archived day stored with 2 price decimals in the range, live trades from Binance with 1.
// Every live trade in the browser must still equal the raw trades (compared in the chart's units).
import { launch, sleep } from "./cdp.mjs";
import { digest, compare } from "./digest.mjs";
import { slicesFromTrades } from "../../frontend/src/engine.ts";
const APP = "http://localhost:8780", MOCK = "http://127.0.0.1:8790";
const ctl = async (p, method = "POST") => (await fetch(MOCK + p, { method })).json();
console.log("archive of 2026-11-21 with one 2-decimal price:", JSON.stringify(await ctl("/ctl/release?day=2026-11-21&odd=1")));
// the archived day is on disk already (as on the user's computer)
const job = await (await fetch(`${APP}/api/prepare`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: "BTCUSDT", start: "2026-11-21", end: "2026-11-21" }) })).json();
for (;;) { await sleep(1000); const j = await (await fetch(`${APP}/api/jobs/${job.id}`)).json(); if (j.state !== "running") { console.log("prepared 2026-11-21:", j.state, j.message); break; } }
const b = await launch();
await b.go(`${APP}/?symbol=BTCUSDT&tf=1m&fp=1&bub=1&vw=1&pf=1&live=1&ld=1&lfh=1`);
await sleep(60000);
const r = JSON.parse(await b.ev(`const digest=${digest.toString()};const r=window.orderflow.replay,e=r.engine,c=window.orderflow.candles,n=c.t.length;const a=r.plan.upto/1000,z=Math.floor(e.now);return JSON.stringify({dp:r.plan.dp,a,z,d:digest(e.feedView(a,z).feed,a,z),last:c.c.slice(-3),err:document.getElementById('status').textContent})`));
console.log("chart units: price decimals", r.dp, "; last closes", r.last, "; status:", r.err);
const trades = []; let from = null;
for (;;) {
  const rows = await (await fetch(`${MOCK}/fapi/v1/aggTrades?symbol=BTCUSDT&limit=1000&${from === null ? `startTime=${r.a * 1000}&endTime=${r.z * 1000 - 1}` : `fromId=${from}`}`)).json();
  let done = !rows.length;
  for (const x of rows) { if (x.T >= r.z * 1000) { done = true; break; } trades.push({ ms: x.T, p: Math.round(+x.p * 10 ** r.dp), q: Math.round(+x.q * 1000), sell: x.m }); from = x.a + 1; }
  if (done) break;
}
let bad = r.dp === 2 ? 0 : 1; if (bad) console.log("FAIL the scenario needs 2 price decimals on the chart");
bad += compare(`live trades in the browser vs raw trades (${r.z - r.a} s)`, r.d, digest(slicesFromTrades(trades, 0, 10 ** r.dp), r.a, r.z));
await b.shot("units_test"); console.log("page errors:", b.errors.slice(0, 3)); console.log(bad ? "FAILED" : "ALL OK");
b.close(); setTimeout(() => process.exit(0), 1500);
