import { masFromUrl, masToUrl, type MaSpec } from "./ma";
/**
 * The current view lives in the page URL so a reload (or a bookmark) restores it exactly:
 *   ?symbol=BTCUSDT&start=2025-10-10&end=2025-10-10&tf=1m&panes=vol,delta,cvd&cvd=none&fp=1&row=auto&imb=3&from=...&to=...
 * from/to are the visible time window in UTC seconds.
 */
export interface ViewState {
  symbol: string;
  start: string;
  end: string;
  tf: string;
  panes: string[];      // visible indicator panes, top to bottom
  cvd: "none" | "day";  // CVD anchor
  fp: boolean;          // footprint on/off
  row: string;          // footprint row size: "auto" or a price step
  imb: number;          // imbalance ratio (3 = 300%)
  bub: boolean;         // big trade bubbles on/off
  bf: "auto" | "manual";
  bs: "low" | "medium" | "strong";
  bmin: number;
  bmax: number | null;
  btxt: boolean;
  vw: boolean;          // VWAP on/off
  vwm: "session" | "rolling";
  vwn: number;
  vwu: "m" | "h" | "d";
  vwb: number[];        // enabled standard deviation bands
  pf: boolean;          // profiles on/off
  pt: "vol" | "ba" | "delta" | "dv";
  pp: string[];         // periods: day, vis
  pva: number;          // value area %
  prow: string;         // "auto" or a row size
  pnp: boolean;         // extend untested POCs
  pc: [number, number][]; // custom profile ranges (UTC seconds)
  rp?: number;          // replay start (UTC seconds); undefined = no replay
  rs: number;           // replay speed
  live: boolean;        // live mode
  ld: number;           // live: days of history before today
  lfh: number | null;   // live: hours to fill with single trades (null = the whole gap)
  dom: boolean;         // order book ladder shown (live mode)
  dg?: number;          // ladder price grouping (undefined = the symbol's default)
  dw: number;           // ladder: seconds of the Sells / Buys columns
  mao: boolean;         // moving averages shown
  hm: boolean;          // liquidity heatmap shown (live mode)
  hlc: number;          // heatmap liquidity contrast 0-100
  htc: number;          // heatmap top contrast 0-100
  ma?: MaSpec[];        // the 4 moving averages (on/off, type, period, colour)
  from?: number;
  to?: number;
}

export function readUrl(): Partial<ViewState> {
  const p = new URLSearchParams(location.search);
  const num = (k: string) => {
    const v = Number(p.get(k));
    return p.has(k) && Number.isFinite(v) ? v : undefined;
  };
  const out: Partial<ViewState> = {};
  for (const k of ["symbol", "start", "end", "tf"] as const) {
    const v = p.get(k);
    if (v) out[k] = v;
  }
  if (p.has("panes")) out.panes = (p.get("panes") ?? "").split(",").filter(Boolean);
  const cvd = p.get("cvd");
  if (cvd === "none" || cvd === "day") out.cvd = cvd;
  if (p.has("fp")) out.fp = p.get("fp") === "1";
  const row = p.get("row");
  if (row && (row === "auto" || Number(row) > 0)) out.row = row;
  const imb = num("imb");
  if (imb && imb > 1) out.imb = imb;
  if (p.has("bub")) out.bub = p.get("bub") === "1";
  const bf = p.get("bf");
  if (bf === "auto" || bf === "manual") out.bf = bf;
  const bs = p.get("bs");
  if (bs === "low" || bs === "medium" || bs === "strong") out.bs = bs;
  const bmin = num("bmin");
  if (bmin !== undefined && bmin >= 0) out.bmin = bmin;
  if (p.has("bmax")) { const v = num("bmax"); out.bmax = v !== undefined && v > 0 ? v : null; }
  if (p.has("btxt")) out.btxt = p.get("btxt") === "1";
  if (p.has("vw")) out.vw = p.get("vw") === "1";
  const vwm = p.get("vwm");
  if (vwm === "session" || vwm === "rolling") out.vwm = vwm;
  const vwn = num("vwn");
  if (vwn !== undefined && vwn > 0) out.vwn = vwn;
  const vwu = p.get("vwu");
  if (vwu === "m" || vwu === "h" || vwu === "d") out.vwu = vwu;
  if (p.has("vwb")) out.vwb = (p.get("vwb") ?? "").split("").map(Number).filter((k) => k >= 1 && k <= 3);
  if (p.has("pf")) out.pf = p.get("pf") === "1";
  const pt = p.get("pt");
  if (pt === "vol" || pt === "ba" || pt === "delta" || pt === "dv") out.pt = pt;
  if (p.has("pp")) out.pp = (p.get("pp") ?? "").split(".").filter((x) => x === "day" || x === "vis");
  const pva = num("pva");
  if (pva !== undefined && pva >= 30 && pva <= 99) out.pva = pva;
  const prow = p.get("prow");
  if (prow && (prow === "auto" || Number(prow) > 0)) out.prow = prow;
  if (p.has("pnp")) out.pnp = p.get("pnp") === "1";
  if (p.has("pc")) {
    out.pc = (p.get("pc") ?? "").split(".").map((r) => r.split("-").map(Number) as [number, number])
      .filter((r) => r.length === 2 && r[1] > r[0] && r[0] > 0);
  }
  if (p.get("live") === "1") out.live = true;
  if (p.has("dom")) out.dom = p.get("dom") === "1";
  if (p.has("mao")) out.mao = p.get("mao") === "1";
  if (p.has("hm")) out.hm = p.get("hm") === "1";
  const hlc = num("hlc"), htc = num("htc");
  if (hlc !== undefined && hlc >= 0 && hlc <= 100) out.hlc = Math.round(hlc);
  if (htc !== undefined && htc >= 0 && htc <= 100) out.htc = Math.round(htc);
  const ma = masFromUrl(p.get("ma"));
  if (ma) out.ma = ma;
  const dg = num("dg");
  if (dg !== undefined && dg > 0) out.dg = dg;
  const dw = num("dw");
  if (dw !== undefined && [60, 300, 900, 3600].includes(dw)) out.dw = dw;
  const ld = num("ld");
  if (ld !== undefined && ld >= 0 && ld <= 30) out.ld = Math.round(ld);
  if (p.has("lfh")) { const v = p.get("lfh"); out.lfh = v === "all" ? null : Math.max(0, Math.min(48, Number(v) || 4)); }
  const rp = num("rp");
  if (rp !== undefined && rp > 0) out.rp = rp;
  const rs = num("rs");
  if (rs !== undefined && rs > 0) out.rs = rs;
  out.from = num("from");
  out.to = num("to");
  return out;
}

export function writeUrl(s: ViewState): void {
  const p = new URLSearchParams({
    symbol: s.symbol, start: s.start, end: s.end, tf: s.tf, panes: s.panes.join(","), cvd: s.cvd,
    fp: s.fp ? "1" : "0", row: s.row, imb: String(s.imb),
    bub: s.bub ? "1" : "0", bf: s.bf, bs: s.bs, bmin: String(s.bmin), bmax: s.bmax === null ? "" : String(s.bmax),
    btxt: s.btxt ? "1" : "0",
    vw: s.vw ? "1" : "0", vwm: s.vwm, vwn: String(s.vwn), vwu: s.vwu, vwb: s.vwb.join(""),
    pf: s.pf ? "1" : "0", pt: s.pt, pp: s.pp.join("."), pva: String(s.pva), prow: s.prow, pnp: s.pnp ? "1" : "0",
    pc: s.pc.map(([a, b]) => `${a}-${b}`).join("."),
    dom: s.dom ? "1" : "0", dw: String(s.dw),
    mao: s.mao ? "1" : "0", ma: masToUrl(s.ma ?? []),
    hm: s.hm ? "1" : "0", hlc: String(s.hlc), htc: String(s.htc),
  });
  if (s.dg !== undefined) p.set("dg", String(s.dg));
  if (s.live) {
    p.set("live", "1");
    p.set("ld", String(s.ld));
    p.set("lfh", s.lfh === null ? "all" : String(s.lfh));
  }
  if (s.rp !== undefined) {
    p.set("rp", String(s.rp));
    p.set("rs", String(s.rs));
  }
  if (s.from !== undefined && s.to !== undefined) {
    p.set("from", String(Math.round(s.from)));
    p.set("to", String(Math.round(s.to)));
  }
  const url = `${location.pathname}?${p}`;
  if (url !== location.pathname + location.search) history.replaceState(null, "", url);
}
