// Replay of today: prepare (fill what is missing, with progress), play until it catches up with the present,
// then "Go live". With a stand-in (MOCK set) the replayed trades are also compared with the raw trades.
// node replay_today.mjs <app url> <start "HH:MM"> <speed> [mock url]
import { launch, sleep } from "./cdp.mjs";
import { digest, compare } from "./digest.mjs";
import { slicesFromTrades } from "../../frontend/src/engine.ts";
const [APP, HM, SPEED, MOCK] = process.argv.slice(2);
const hms = (t) => new Date(t * 1000).toISOString().slice(11, 19);
const b = await launch();
const today = MOCK ? (await (await fetch(`${MOCK}/ctl/stats`)).json()).now / 1000 : Date.now() / 1000;
const day = new Date(today * 1000).toISOString().slice(0, 10);
const t0 = Date.parse(`${day}T${HM}:00Z`) / 1000;
const st = () => b.ev(`const r=window.orderflow.replay;const ov=document.getElementById('overlay');return JSON.stringify({kind:r?(r.status?'live':'replay'):null,now:r?.engine?.now,avail:r?.avail,caught:r?.caughtUp,playing:r?.playing,goLive:r&&!document.getElementById('rp-live').classList.contains('hidden'),overlay:ov.classList.contains('hidden')?null:document.getElementById('overlay-text').textContent,bar:document.getElementById('overlay-bar').style.width,status:document.getElementById('status').textContent,url:location.search.match(/rp=\\d+|live=1|end=[\\d-]+/g)})`).then(JSON.parse);
const tStart = Date.now();
await b.send("Page.navigate", { url: `${APP}/?symbol=BTCUSDT&start=${day}&end=${day}&tf=1m&fp=1&bub=1&vw=1&pf=1&rp=${t0}&rs=${SPEED}` });
let s, shotFill = false;
for (;;) {
  await sleep(1000);
  try { s = await st(); } catch { continue; }
  if (s.overlay && /Fetching/.test(s.overlay)) { if (!shotFill) { await b.shot("replay_fill"); shotFill = true; } if ((Date.now() - tStart) % 10000 < 1000) console.log(`  ${((Date.now() - tStart) / 1000).toFixed(0)} s: ${s.overlay} [${s.bar}]`); }
  if (s.kind === "replay" && !s.overlay) break;
  if (Date.now() - tStart > 1200000) { console.log("gave up", JSON.stringify(s)); process.exit(1); }
}
console.log(`replay ready after ${((Date.now() - tStart) / 1000).toFixed(1)} s at ${hms(s.now)} (live data up to ${hms(s.avail)}), URL ${s.url}`);
await b.shot("replay_today_start");
await b.ev("document.getElementById('rp-play').click();return 1");
const tp = Date.now();
for (;;) { await sleep(1000); s = await st(); if (s.goLive) break; if (Date.now() - tp > 900000) { console.log("did not catch up", JSON.stringify(s)); break; } }
console.log(`caught up with the present after ${((Date.now() - tp) / 1000).toFixed(0)} s of playing: replay at ${hms(s.now)}, live data up to ${hms(s.avail)}; Go live shown: ${s.goLive}`);
await sleep(4000);
const s2 = await st(); console.log(`4 s later the replay follows the present: ${hms(s2.now)} (${(s2.now - s.now).toFixed(0)} s on)`);
await b.shot("replay_caught_up");
let bad = 0;
if (MOCK) { // what the replay played vs the raw trades
  const a = Math.floor(today / 86400) * 86400, z = Math.floor(s2.now);
  const dp = await b.ev("return window.orderflow.replay.info.dp"); // (the chart's price decimals)
  const mine = JSON.parse(await b.ev(`const digest=${digest.toString()};const e=window.orderflow.replay.engine;return JSON.stringify(digest(e.feedView(${a},${z}).feed,${a},${z}))`));
  const trades = []; let from = null;
  for (;;) {
    const rows = await (await fetch(`${MOCK}/fapi/v1/aggTrades?symbol=BTCUSDT&limit=1000&${from === null ? `startTime=${a * 1000}&endTime=${z * 1000 - 1}` : `fromId=${from}`}`)).json();
    let done = !rows.length;
    for (const x of rows) { if (x.T >= z * 1000) { done = true; break; } trades.push({ ms: x.T, p: Math.round(+x.p * 10 ** dp), q: Math.round(+x.q * 1000), sell: x.m }); from = x.a + 1; }
    if (done) break;
  }
  bad += compare(`replayed trades ${hms(a)}-${hms(z)} vs raw trades`, mine, digest(slicesFromTrades(trades, 0, 10 ** dp), a, z));
}
await b.ev("document.getElementById('rp-live').click();return 1");
for (let i = 0; i < 60; i++) { await sleep(1000); s = await st(); if (s.kind === "live" && !s.overlay) break; }
await sleep(3000); s = await st();
console.log(`after Go live: mode ${s.kind}, URL ${s.url}`);
await b.shot("replay_to_live");
console.log("page errors:", b.errors.slice(0, 3)); console.log(bad || s.kind !== "live" ? "FAILED" : "ALL OK");
b.close(); setTimeout(() => process.exit(0), 1500);
