// Order book test against Binance. An independent book is built right here, Binance's own way: its REST snapshot
// (/fapi/v1/depth, 1000 levels) rolled forward with its depth stream. At several moments the browser's book must equal
// it level for level (top 20 a side) at the same update id. Also: a missed update at the server, a lost change on the
// way to the browser, and a symbol switch.
// Start the app with ORDERFLOW_TEST=1 (allows losing an update on purpose), then: node tests/book_check.mjs [app url]
import { launch, sleep } from "./standin/cdp.mjs";
const APP = process.argv[2] ?? "http://localhost:8765", REST = "https://fapi.binance.com";
let bad = 0;
const check = (ok, text) => { console.log(`${ok ? "ok  " : "FAIL"} ${text}`); if (!ok) bad++; };

/** Binance's book, built independently; remembers the top 20 a side for each update id of the last ~15 s. */
function referenceBook(symbol) {
  const ref = { bids: new Map(), asks: new Map(), u: 0, history: new Map(), ready: false, events: [], ws: null };
  const top = () => ({
    bids: [...ref.bids].sort((a, b) => b[0] - a[0]).slice(0, 20),
    asks: [...ref.asks].sort((a, b) => a[0] - b[0]).slice(0, 20),
  });
  const apply = (ev) => {
    for (const [k, side] of [["b", ref.bids], ["a", ref.asks]]) for (const [p, q] of ev[k]) { if (+q) side.set(+p, +q); else side.delete(+p); }
    ref.u = ev.u;
    ref.history.set(ev.u, top());
    if (ref.history.size > 200) ref.history.delete(ref.history.keys().next().value);
  };
  ref.ws = new WebSocket(`wss://fstream.binance.com/public/ws/${symbol.toLowerCase()}@depth@100ms`);
  // Binance's rule: buffer events, take the snapshot (L), drop events with u < L, the first used has U <= L <= u,
  // then every event's pu must be the previous event's u
  ref.L = null;
  const take = (ev) => {
    if (ref.ready) {
      if (ev.pu !== ref.u) { console.log("  (reference book missed an update: rebuilding it)"); ref.ready = false; ref.L = null; ref.events = [ev]; start(); return; }
      apply(ev); return;
    }
    if (ref.L === null) { ref.events.push(ev); return; }
    if (ev.u < ref.L) return;
    if (ev.U > ref.L) { ref.L = null; ref.events = [ev]; start(); return; }  // snapshot too old: again
    apply(ev); ref.ready = true;
  };
  ref.ws.onmessage = (m) => take(JSON.parse(m.data));
  const start = async () => {
    await sleep(1500);
    const snap = await (await fetch(`${REST}/fapi/v1/depth?symbol=${symbol}&limit=1000`)).json();
    ref.bids = new Map(snap.bids.map(([p, q]) => [+p, +q]));
    ref.asks = new Map(snap.asks.map(([p, q]) => [+p, +q]));
    ref.u = snap.lastUpdateId;
    ref.L = snap.lastUpdateId;
    const evs = ref.events;
    ref.events = [];
    for (const e of evs) take(e);  // (the rest arrive through take)
  };
  start();
  return ref;
}

/** The browser's book (top 20 a side, real prices) and its update id. */
const browserBook = (b) => b.ev(`const l=window.orderflow.ladder,bk=l.feed&&l.feed.book;if(!bk||!bk.valid)return JSON.stringify(null);
  const P=10**bk.dp,Q=10**bk.dq,f=(s)=>bk.top(s,20).map(([p,q])=>[p/P,q/Q]);return JSON.stringify({u:bk.u,bids:f('bids'),asks:f('asks'),gaps:bk.gaps})`).then(JSON.parse);

async function compareMoments(b, ref, label, n, gap = 8000) {
  let same = 0, tried = 0;
  for (let i = 0; i < n; i++) {
    await sleep(gap);
    const mine = await browserBook(b);
    if (!mine) { console.log(`  ${label} moment ${i + 1}: book not ready`); continue; }
    for (let w = 0; w < 30 && !ref.history.has(mine.u); w++) await sleep(100); // (the reference may be a moment behind)
    const theirs = ref.history.get(mine.u);
    tried++;
    if (!theirs) { console.log(`  ${label} moment ${i + 1}: update ${mine.u} not in the reference's memory`); continue; }
    const eq = JSON.stringify(mine.bids) === JSON.stringify(theirs.bids) && JSON.stringify(mine.asks) === JSON.stringify(theirs.asks);
    if (eq) same++;
    else console.log(`  ${label} moment ${i + 1} differs at update ${mine.u}:\n    mine bids ${JSON.stringify(mine.bids.slice(0, 4))}\n    ref  bids ${JSON.stringify(theirs.bids.slice(0, 4))}`);
    // for information: Binance's REST book fetched now (a little later than the browser's moment)
    const rest = await (await fetch(`${REST}/fapi/v1/depth?symbol=${b.symbol}&limit=20`)).json();
    const restSame = [...rest.bids.map(([p, q], k) => mine.bids[k] && +p === mine.bids[k][0] && +q === mine.bids[k][1]), ...rest.asks.map(([p, q], k) => mine.asks[k] && +p === mine.asks[k][0] && +q === mine.asks[k][1])].filter(Boolean).length;
    console.log(`  ${label} moment ${i + 1}: update ${mine.u}: top 20 a side ${eq ? "identical" : "DIFFERENT"}; best bid ${mine.bids[0][0]} / ask ${mine.asks[0][0]}; (a fresh REST copy ${rest.lastUpdateId - mine.u} updates later agrees on ${restSame} of 40 levels)`);
  }
  return [same, tried];
}

const b = await launch();
b.symbol = "BTCUSDT";
let ref = referenceBook("BTCUSDT");
await b.go(`${APP}/?symbol=BTCUSDT&tf=1m&panes=vol,delta,cvd&fp=1&bub=1&vw=1&pf=1&live=1&ld=0&lfh=1&dom=1`);
for (let i = 0; i < 60 && !ref.ready; i++) await sleep(500);
let [same, tried] = await compareMoments(b, ref, "BTC", 6);
check(tried >= 5 && same === tried, `BTCUSDT: the browser's book equals Binance's (snapshot + stream) at ${same} of ${tried} moments, top 20 levels a side`);
await b.shot("dom_btc");

// a missed update at the server: it must rebuild from a new snapshot, and the browser follows
let st0 = await (await fetch(`${APP}/api/live/book_state?symbol=BTCUSDT&depth=1`)).json();
await fetch(`${APP}/api/test/book_drop?symbol=BTCUSDT&where=server`, { method: "POST" });
let sawNote = "";
for (let i = 0; i < 40; i++) { await sleep(100); const n = await b.ev("const e=document.querySelector('.dom-note');return e.classList.contains('hidden')?'':e.textContent"); if (n && !sawNote) sawNote = n; }
await sleep(3000);
let st1 = await (await fetch(`${APP}/api/live/book_state?symbol=BTCUSDT&depth=1`)).json();
check(st1.resyncs === st0.resyncs + 1 && st1.ready, `a missed update at the server: rebuilt from a new snapshot (rebuilds ${st0.resyncs} -> ${st1.resyncs}); server notice "${st1.notice}"`);
[same, tried] = await compareMoments(b, ref, "after the rebuild", 2, 4000);
check(tried >= 1 && same === tried, `after the rebuild the book equals Binance's again (${same} of ${tried})`);

// a change lost on the way to the browser: the browser notices and asks for a full copy
const g0 = (await browserBook(b)).gaps;
await fetch(`${APP}/api/test/book_drop?symbol=BTCUSDT&where=browser`, { method: "POST" });
await sleep(3000);
const after = await browserBook(b);
check(after && after.gaps === g0 + 1, `a change lost on the way to the browser: noticed (gaps ${g0} -> ${after?.gaps}), a full copy asked for and taken`);
[same, tried] = await compareMoments(b, ref, "after the full copy", 2, 4000);
check(tried >= 1 && same === tried, `after the full copy the book equals Binance's again (${same} of ${tried})`);
ref.ws.close();

// symbol switch: ETH (its own grouping), then back to BTC
await b.ev("const e=document.getElementById('symbol');e.value='ETHUSDT';e.dispatchEvent(new Event('change'));return 1");
b.symbol = "ETHUSDT";
ref = referenceBook("ETHUSDT");
for (let i = 0; i < 60; i++) { await sleep(500); const ok = await b.ev("const r=window.orderflow.replay,l=window.orderflow.ladder;return !!(r&&r.plan&&r.plan.symbol==='ETHUSDT'&&l.feed&&l.feed.book===r.book&&l.feed.book.valid)"); if (ok && ref.ready) break; }
const grp = await b.ev("return document.getElementById('dom-group').value");
[same, tried] = await compareMoments(b, ref, "ETH", 3, 5000);
check(tried >= 2 && same === tried && grp === "0.1", `after switching to ETHUSDT: grouping ${grp} (its default), book equals Binance's at ${same} of ${tried} moments`);
await b.shot("dom_eth");
ref.ws.close();
await b.ev("const e=document.getElementById('symbol');e.value='BTCUSDT';e.dispatchEvent(new Event('change'));return 1");
await sleep(6000);
const back = await b.ev("const r=window.orderflow.replay,l=window.orderflow.ladder;return JSON.stringify({sym:r.plan.symbol,valid:l.feed.book.valid,group:document.getElementById('dom-group').value,rows:l.shown.length})");
console.log("back to BTC:", back);
// history and replay: hidden, with the explanation
await b.ev("document.getElementById('lv-exit').click();return 1"); await sleep(4000);
const hist = await b.ev("return JSON.stringify({panel:!document.getElementById('dom').classList.contains('hidden'),title:document.getElementById('dom-toggle').title})");
await b.ev("document.getElementById('dom-toggle').click();return 1"); await sleep(500);
const msg = await b.ev("return document.getElementById('status').textContent");
check(!JSON.parse(hist).panel && /live mode only/.test(msg), `history: ladder hidden; pressing DOM says "${msg}"`);
await b.shot("dom_history");
console.log("page errors:", b.errors.slice(0, 3));
console.log(bad ? `${bad} FAILURES` : "ALL OK");
b.close(); setTimeout(() => process.exit(0), 1500);
