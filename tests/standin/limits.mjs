// Request limit against the stand-in at Binance's real limit (2400 weight/minute): the app fills today's trades and
//  1. fills with up to 90% of the limit (95% stays for what the chart waits for), 2. slows down when other programs
//  use some, 3. stops completely while Binance
//  says "too many requests" and waits as long as it asks, 4. carries on after Binance failed for a while.
// Start the stand-in with MOCK_LIMIT=2400 (see run.sh), then: node limits.mjs
import { sleep } from "./cdp.mjs";
const APP = "http://localhost:8780", MOCK = "http://127.0.0.1:8790";
const ctl = async (p, method = "POST") => (await fetch(MOCK + p, { method })).json();
const stats = () => ctl("/ctl/stats", "GET");
const status = async () => (await (await fetch(`${APP}/api/live/upto?symbol=BTCUSDT`)).json());
const day = new Date((await stats()).now).toISOString().slice(0, 10);
const replay = () => fetch(`${APP}/api/live/replay`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol: "BTCUSDT", start: day, end: day }) }).then((r) => r.json());
let bad = 0;
const minuteOf = async () => Math.floor((await stats()).now / 60000);
const waitMinute = async () => { const m = await minuteOf(); while ((await minuteOf()) === m) await sleep(500); };
const weightOf = async (m) => (await stats()).weights[String(m)];

await replay(); // asks for every trade of today: the app fills as fast as it may
await waitMinute(); let m = await minuteOf(); await waitMinute();
let w = await weightOf(m);
console.log(`${w <= 2160 && w >= 2000 ? "ok  " : "FAIL"} a full minute of filling used ${w} of 2400 (filling may use 90% = 2160)`); if (!(w <= 2160 && w >= 2000)) bad++;

await ctl("/ctl/others?weight=800");
await waitMinute(); m = await minuteOf(); await waitMinute();
w = await weightOf(m);
console.log(`${w <= 2160 ? "ok  " : "FAIL"} with other programs using 800 per minute: ${w} in all (the app took ${w - 800})`); if (w > 2160) bad++;
await ctl("/ctl/others?weight=0");

const before = await stats();
await ctl("/ctl/429?after=2&secs=20");
let p; for (let i = 0; i < 20; i++) { await sleep(1000); p = await replay(); if (/slow down/.test(p.notice)) break; }
console.log("while paused, Replay shows:", JSON.stringify(p.notice));
await sleep(22000);
const after = await stats();
console.log(`${after.during_pause === 0 ? "ok  " : "FAIL"} after a "too many requests" with Retry-After 20 s: ${after.during_pause} requests during the pause, ` +
  `${after.rest - before.rest} requests in all since, ${after.over_limit} over the limit`); if (after.during_pause || after.over_limit) bad++;

const left0 = (await replay()).left, failed0 = (await stats()).failed;
await ctl("/ctl/fail?after=3&secs=25");
let seen = "";
for (let i = 0; i < 120 && !seen; i++) { await sleep(1000); p = await replay(); if (/did not answer/.test(p.notice)) seen = p.notice; }
console.log("while Binance fails, Replay shows:", JSON.stringify(seen));
await sleep(30000); // the failing stretch (25 s) is over
const tEnd = Date.now(); while (Date.now() - tEnd < 90000) { await sleep(3000); p = await replay(); if (!p.notice && p.left < left0) break; }
console.log(`${seen && p.left < left0 && !p.notice ? "ok  " : "FAIL"} after failing requests filling carries on (${(left0 / 60000).toFixed(0)} -> ${(p.left / 60000).toFixed(0)} min left, notice now "${p.notice}")`); if (!(seen && p.left < left0)) bad++;
const s = await stats();
console.log(`stand-in: ${s.rest} requests, ${s.failed} failed on purpose, ${s.over_limit} over the limit, highest minute ${s.max_weight_minute}`);
console.log(bad ? `${bad} FAILURES` : "ALL OK");
process.exit(0);
