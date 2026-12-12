// Replay of today while trades must be fetched, against the stand-in at Binance's real limit (MOCK_LIMIT=2400):
//  A. coming from live: Cancel during the fetch brings live back as it was;
//  B. coming from history: Binance fails halfway through the fetch, the replay still gets every trade exactly,
//     and exiting brings the history view back.
// Start the stand-in with run.sh (MOCK_LIMIT=2400, clock 2026-11-22T06:00), then: node fetch_cases.mjs
import { launch, sleep } from "./cdp.mjs";
import { digest, compare } from "./digest.mjs";
import { slicesFromTrades } from "../../frontend/src/engine.ts";
const APP = "http://localhost:8780", MOCK = "http://127.0.0.1:8790";
const ctl = async (p, method = "POST") => (await fetch(MOCK + p, { method })).json();
const now = (await ctl("/ctl/stats", "GET")).now / 1000, today = Math.floor(now / 86400) * 86400, day = new Date(today * 1000).toISOString().slice(0, 10);
const hms = (t) => new Date(t * 1000).toISOString().slice(11, 19);
const b = await launch();
const S = () => b.ev(`const o=window.orderflow,r=o.replay,c=o.candles,lr=o.chart.timeScale().getVisibleLogicalRange();const ov=document.getElementById('overlay');
  return JSON.stringify({mode:r?(r.status?'live':'replay'):'history',url:location.search.replace(/&(panes|cvd|fp|row|imb|bub|bf|bs|bmin|bmax|btxt|vw|vwm|vwn|vwu|vwb|pf|pt|pp|pva|prow|pnp|pc)=[^&]*/g,''),
  status:document.getElementById('status').textContent,n:c?.t.length,from:lr&&c.t[Math.max(0,Math.round(lr.from))],to:lr&&c.t[Math.min(c.t.length-1,Math.round(lr.to))],
  overlay:ov.classList.contains('hidden')?null:document.getElementById('overlay-text').textContent,cancel:!document.getElementById('overlay-cancel').classList.contains('hidden'),
  fillTotal:r?.status?.fill?.total,now:r?.engine?.now,caught:r?.caughtUp})`).then(JSON.parse);
const ready = async () => { for (let i = 0; i < 1200; i++) { await sleep(500); try { const s = await S(); if (s.n && !s.overlay) return s; } catch { } } };
let bad = 0;
const check = (ok, text) => { console.log(`${ok ? "ok  " : "FAIL"} ${text}`); if (!ok) bad++; };

// ---------------------------------------------------------------- A. from live: Cancel
await b.send("Page.navigate", { url: `${APP}/?symbol=BTCUSDT&tf=1m&pf=1&live=1&ld=0&lfh=1` });
let s = await ready(); await sleep(3000);
const live0 = await S();
await b.ev("document.getElementById('rp-toggle').click();return 1"); await sleep(800);
const x = await b.ev(`return window.orderflow.chart.timeScale().timeToCoordinate(${live0.to - 1800 - (live0.to % 60)})`);
await b.click(x, 300);
for (let i = 0; i < 60; i++) { await sleep(500); s = await S(); if (s.overlay && /Fetching/.test(s.overlay)) break; }
console.log(`fetching for the replay: "${s.overlay}", Cancel button shown: ${s.cancel}`);
await sleep(4000); await b.shot("standin_fetch_cancel_before");
await b.ev("document.getElementById('overlay-cancel').click();return 1");
s = await ready(); await sleep(3000); s = await S();
check(s.mode === "live" && s.url === live0.url.replace(/&from=\d+&to=\d+/, s.url.match(/&from=\d+&to=\d+/)?.[0] ?? "") && Math.abs(s.from - live0.from) <= 60,
  `Cancel -> back in live as before (${s.mode}, view from ${hms(s.from)}, before ${hms(live0.from)}), status "${s.status}"`);
check(s.fillTotal <= 3600 * 1000 + 120000, `after Cancel the server fills only what Fill last asks for again (${(s.fillTotal / 60000).toFixed(0)} min)`);
await b.shot("standin_fetch_cancel_after");

// ---------------------------------------------------------------- B. from history: failure halfway
await ctl("/ctl/release?day=" + new Date((today - 86400) * 1000).toISOString().slice(0, 10));
const yday = new Date((today - 86400) * 1000).toISOString().slice(0, 10);
await b.send("Page.navigate", { url: `${APP}/?symbol=BTCUSDT&start=${yday}&end=${yday}&tf=5m&pf=1` });
s = await ready(); await sleep(2000);
const hist0 = await S();
await b.ev("document.getElementById('rp-toggle').click();return 1"); await sleep(500);
await b.ev(`const i=document.getElementById('rp-start');i.value='${day}T03:00:00';document.getElementById('rp-go').click();return 1`);
for (let i = 0; i < 60; i++) { await sleep(500); s = await S(); if (s.overlay && /Fetching/.test(s.overlay)) break; }
await ctl("/ctl/fail?after=10&secs=30");
let sawNotice = false;
for (let i = 0; i < 1200; i++) {
  await sleep(500); s = await S();
  if (s.overlay && /did not answer/.test(s.overlay) && !sawNotice) { sawNotice = true; console.log(`while Binance fails: "${s.overlay}"`); await b.shot("standin_fetch_failing"); }
  if (s.mode === "replay" && !s.overlay) break;
}
const st = await ctl("/ctl/stats", "GET");
check(sawNotice && st.failed > 0, `Binance failed ${st.failed} requests halfway; the progress window said so and the fetch carried on`);
await b.ev("document.getElementById('rp-speed').value='300';document.getElementById('rp-speed').dispatchEvent(new Event('change'));document.getElementById('rp-play').click();return 1");
for (let i = 0; i < 600; i++) { await sleep(1000); s = await S(); if (s.caught) break; }
const z = Math.floor(s.now), a = today;
const mine = JSON.parse(await b.ev(`const digest=${digest.toString()};const r=window.orderflow.replay;return JSON.stringify({dp:r.info.dp,d:digest(r.engine.feedView(${a},${z}).feed,${a},${z})})`));
const raw = await (await fetch(`${MOCK}/ctl/trades?start=${a * 1000}&end=${z * 1000}`)).json();
const k = 10 ** (mine.dp - raw.dp), trades = raw.T.map((t, i) => ({ ms: t, p: raw.p[i] * k, q: raw.q[i] * 10 ** (3 - raw.dq), sell: raw.m[i] }));
bad += compare(`replayed trades ${hms(a)}-${hms(z)} (fetched through the failure) vs raw trades`, mine.d, digest(slicesFromTrades(trades, 0, 10 ** mine.dp), a, z));
await b.ev("document.getElementById('rp-exit').click();return 1");
s = await ready(); await sleep(2000); s = await S();
check(s.mode === "history" && s.url === hist0.url && s.from === hist0.from && s.to === hist0.to, `exit -> history ${yday} with the same timeframe and view (${s.url.match(/start=[^&]*&end=[^&]*&tf=[^&]*/)})`);
await b.shot("standin_fetch_back_history");
console.log("page errors:", b.errors.slice(0, 3)); console.log(bad ? `${bad} FAILURES` : "ALL OK");
b.close(); setTimeout(() => process.exit(0), 1500);
