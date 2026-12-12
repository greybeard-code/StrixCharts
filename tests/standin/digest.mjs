// Per-second fingerprint of a Feed (slices of the same second merged), plus its orders. Self-contained: it is also
// sent into the browser as source text.
export function digest(f, t0, t1) {
  const secs = new Map();
  let cell = 0;
  for (let i = 0; i < f.ts.length; i++) {
    const n = f.cells[i], t = f.ts[i];
    if (t < t0 || t >= t1) { cell += n; continue; }
    let s = secs.get(t);
    const d = f.bv[i] - f.sv[i];
    if (!s) secs.set(t, s = { o: f.o[i], h: f.h[i], l: f.l[i], c: f.c[i], bv: 0, sv: 0, n: 0, no: 0, dhi: f.dhi[i], dlo: f.dlo[i], d: 0, rows: new Map(), flag: f.flag ? f.flag[i] : 0 });
    else { s.h = Math.max(s.h, f.h[i]); s.l = Math.min(s.l, f.l[i]); s.c = f.c[i]; s.dhi = Math.max(s.dhi, s.d + f.dhi[i]); s.dlo = Math.min(s.dlo, s.d + f.dlo[i]); }
    s.bv += f.bv[i]; s.sv += f.sv[i]; s.n += f.n[i]; s.no += f.no[i]; s.d += d;
    for (let k = cell; k < cell + n; k++) {
      const r = s.rows.get(f.cp[k]) ?? [0, 0];
      r[0] += f.cb[k]; r[1] += f.cs[k];
      s.rows.set(f.cp[k], r);
    }
    cell += n;
  }
  const out = [];
  for (const [t, s] of [...secs].sort((a, b) => a[0] - b[0])) {
    const rows = [...s.rows].filter(([, r]) => r[0] || r[1]).sort((a, b) => a[0] - b[0]).map(([p, r]) => `${p}:${r[0]}:${r[1]}`).join(";");
    out.push(`${t} ${s.o} ${s.h} ${s.l} ${s.c} ${s.bv} ${s.sv} ${s.n} ${s.no} ${s.dhi} ${s.dlo}${s.flag ? " F" : ""} | ${rows}`);
  }
  const ords = [];
  for (let i = 0; i < f.bigMs.length; i++) {
    if (f.bigMs[i] < t0 * 1000 || f.bigMs[i] >= t1 * 1000) continue;
    ords.push(`${f.bigMs[i]} ${f.bigSell[i]} ${+f.bigQ[i].toPrecision(12)} ${f.bigN[i]} ${f.bigPmin[i]} ${f.bigPmax[i]} ${+f.bigVwap[i].toPrecision(10)}`);
  }
  ords.sort();
  return { secs: out, orders: ords };
}

/** Compare two digests; `subset`: every order of b must be in a (a holds all orders, b only the big ones). */
export function compare(label, a, b, subset = false) {
  let bad = 0;
  const n = Math.max(a.secs.length, b.secs.length);
  if (a.secs.length !== b.secs.length) { console.log(`  ${label}: ${a.secs.length} vs ${b.secs.length} seconds with trades`); bad++; }
  for (let i = 0; i < n && bad < 6; i++) if (a.secs[i] !== b.secs[i]) { bad++; console.log(`  ${label} differs:\n    ${(a.secs[i] ?? "-").slice(0, 160)}\n    ${(b.secs[i] ?? "-").slice(0, 160)}`); }
  // orders: everything exact except the average fill price (a float: sums added in another order differ in the
  // last digits), which must agree to 1e-9
  const split = (o) => { const i = o.lastIndexOf(" "); return [o.slice(0, i), +o.slice(i + 1)]; };
  const A = new Map(a.orders.map((o) => split(o)));
  const missing = b.orders.filter((o) => { const [k, v] = split(o); const w = A.get(k); return w === undefined || Math.abs(w - v) > 1e-9 * v; });
  if (!subset && a.orders.length !== b.orders.length) { bad++; console.log(`  ${label}: ${a.orders.length} vs ${b.orders.length} orders`); }
  if (missing.length) { bad++; console.log(`  ${label}: ${missing.length} orders differ, e.g. ${missing[0]}`); }
  console.log(`${bad ? "FAIL" : "ok  "} ${label}: ${b.secs.length} seconds, ${a.orders.length}${subset ? ` orders (archive's ${b.orders.length} big ones all present)` : " orders"}`);
  return bad;
}
