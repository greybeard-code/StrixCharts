// The safety net: make the chart fail once while live (as "Value is null" did) and check that the page says what
// failed in plain words and gets live going again by itself.  node inject.mjs [app url]
import { launch, sleep } from "./cdp.mjs";
const APP = process.argv[2] ?? "http://localhost:8780";
const b = await launch();
const st = () => b.ev("const r=window.orderflow.replay;return JSON.stringify({mode:r?(r.status?'live':'replay'):'none',status:document.getElementById('status').textContent,notice:document.getElementById('lv-notice').textContent,ov:!document.getElementById('overlay').classList.contains('hidden'),n:window.orderflow.candles?.t.length})").then(JSON.parse).catch(() => ({}));
await b.go(`${APP}/?symbol=BTCUSDT&tf=1m&panes=vol,delta,cvd&fp=1&live=1&ld=0&lfh=1`); await sleep(3000);
let bad = 0;
for (const [what, expect, code] of [
  ["a chart call fails while new trades come in", "Adding new trades", "const s=window.orderflow.candleSeries,u=s.update.bind(s);let once=true;s.update=(...a)=>{if(once){once=false;throw new Error('Value is null')}return u(...a)};"],
  ["a chart call fails while the chart is rebuilt", "Showing the live chart", "const s=window.orderflow.candleSeries,d=s.setData.bind(s);let once=true;s.setData=(...a)=>{if(once){once=false;throw new Error('Value is null')}return d(...a)};[...document.querySelectorAll('#timeframes button')].find(x=>x.dataset.tf==='5m').click();"],
]) {
  await b.ev(code + "return 1");
  let seen = "", back = false;
  const t = Date.now();
  for (let i = 0; i < 40; i++) {
    await sleep(500); const s = await st();
    for (const text of [s.status, s.notice]) if (!seen && text?.includes(expect) && /failed/.test(text)) seen = text;
    if (seen && s.mode === "live" && !s.ov) { back = true; await sleep(1500); break; }
  }
  const s = await st();
  const ok = !!seen && back;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}: said "${seen}"; live again after ${((Date.now() - t) / 1000).toFixed(1)} s; live bar now: "${s.notice}"`);
  if (!ok) bad++;
  await b.shot("inject_" + (bad ? "fail" : "ok"));
}
console.log(bad ? `${bad} FAILURES` : "ALL OK");
b.close(); setTimeout(() => process.exit(0), 1500);
