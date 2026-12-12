/**
 * Drawing tools: trend line, horizontal line, horizontal ray, rectangle, measure, long / short position and text note.
 *
 * Drawings belong to a symbol and are kept at their prices and times (UTC seconds), so they stay put on every
 * timeframe and in history, replay and live. They are saved on the server (data/drawings/<SYMBOL>.json), with
 * their style.
 *
 * Mouse: pick a tool, click to place (lines and rectangles: two clicks, or drag). With the pointer tool: drag a
 * drawing to move it, drag a handle to reshape it, Delete removes the selected one, Esc deselects / cancels.
 * A selected drawing shows a small style bar (colour, thickness, line style; fill and its opacity for rectangles; size and
 * bold for notes). A new drawing gets the style last used for its tool.
 *
 * Measure: two clicks (or a drag) span a box that says how far the second point is from the first: in price, %, ticks,
 * candles and time, and how much volume and delta traded in the candles between them (of the candles on the chart).
 *
 * Long / short position: one click places it at the entry, with a target and a stop. Drag it to move it; drag the
 * handles (or the target / stop edge) to set the target, stop, entry and how far it reaches to the right. It shows the
 * distance to target and stop (price, %, ticks, money for the quantity) and the reward : risk ratio.
 *
 * Magnet (can be switched off): a point goes to the middle of the candle under the mouse (where the wick is) and,
 * when it is within a few pixels of it, to that candle's open, high, low or close.
 */
import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesType, Time } from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import { ui } from "./ui";

export type Tool = "select" | "trend" | "hline" | "hray" | "rect" | "measure" | "long" | "short" | "text";
export type Kind = Exclude<Tool, "select">;
export interface Pt { t: number; p: number }
export type Dash = "solid" | "dashed" | "dotted" | "none";
export interface Style {
  color: string;      // line / border / text colour
  width: number;      // 1..4 px
  dash: Dash;         // "none" only for rectangle borders
  fill: string;       // rectangles; positions: the profit zone; measure: up
  fill2: string;      // positions: the loss zone; measure: down
  fillOpacity: number;
  size: number;       // notes: font size (px at Normal text size)
  bold: boolean;
}
/** Positions: a = entry (left edge), b = right edge time and target price, stop = stop price, qty = contracts / coins. */
export interface Drawing { id: string; kind: Kind; a: Pt; b?: Pt; text?: string; color: string; style?: Partial<Style>; stop?: number; qty?: number }
type Part = "a" | "b" | "body" | "target" | "stop" | "end";
const isPos = (d: Drawing) => d.kind === "long" || d.kind === "short";

export const COLORS: Record<Kind, string> = {
  trend: "#58a6ff", hline: "#e3b341", hray: "#d2a8ff", rect: "#3fb950", text: "#e6edf3", long: "#8b949e", short: "#8b949e", measure: "#2f81f7",
};

const BASE: Style = { color: "#58a6ff", width: 2, dash: "solid", fill: "#3fb950", fill2: "#ef5350", fillOpacity: 0.12, size: 12, bold: false };
const POS: Style = { ...BASE, color: COLORS.long, width: 1, fill: "#26a69a", fill2: "#ef5350", fillOpacity: 0.2 };
export const DEFAULT_STYLE: Record<Kind, Style> = {
  trend: { ...BASE, color: COLORS.trend },
  hline: { ...BASE, color: COLORS.hline },
  hray: { ...BASE, color: COLORS.hray },
  rect: { ...BASE, color: COLORS.rect, width: 1, fill: COLORS.rect },
  text: { ...BASE, color: COLORS.text },
  long: { ...POS },
  short: { ...POS },
  measure: { ...BASE, color: COLORS.measure, width: 1, fill: "#2f81f7", fill2: "#ef5350", fillOpacity: 0.2 },
};

/** A drawing's full style (drawings saved before m18 have only a colour). */
export function styleOf(d: Drawing): Style {
  return { ...DEFAULT_STYLE[d.kind], color: d.color, ...d.style };
}

const STYLE_KEY = "orderflow.drawStyle";

/** What the drawings need from the chart (all in CSS pixels of the price pane). */
export interface DrawingHost {
  x(t: number): number | null;
  y(p: number): number | null;
  t(x: number): number | null;
  p(y: number): number | null;
  /** the candle at time t (the one whose time span holds t): [open time, open, high, low, close, length in s] */
  candleAt(t: number): [number, number, number, number, number, number] | null;
  paneHeight(): number;
  symbol(): string;
  /** the symbol's smallest price step (position targets and stops sit on it) */
  tick(): number;
  /** the candles on the chart from the one at t0 to the one at t1: how many, their volume and their delta */
  stats(t0: number, t1: number): { bars: number; volume: number; delta: number } | null;
  /** money for a price distance of `points` on `qty` contracts / coins, as text */
  money(points: number, qty: number): string;
}

type Drag = { id: string; part: Part; from: { x: number; y: number }; orig: Drawing } | null;

export class Drawings {
  items: Drawing[] = [];
  tool: Tool = "select";
  magnet = true;
  selected: string | null = null;
  /** the style last used per tool (a new drawing starts with it); remembered in this browser */
  lastStyle: Record<Kind, Style>;
  private drag: Drag = null;
  private pending: Drawing | null = null;      // a line / rectangle waiting for its second point
  private prim: DrawPrimitive;
  private saveTimer: number | undefined;
  private loadedFor = "";
  private undo: Drawing[] | null = null;
  private bar: StyleBar;
  onChange: () => void = () => {};             // toolbar state (selected tool, undo button)

  constructor(private chart: IChartApi, private wrap: HTMLElement, private host: DrawingHost) {
    this.prim = new DrawPrimitive(this);
    wrap.addEventListener("pointerdown", this.down, true);
    wrap.addEventListener("pointermove", this.move, true);
    wrap.addEventListener("pointerup", this.up, true);
    wrap.addEventListener("dblclick", this.dbl, true);
    window.addEventListener("keydown", this.key);
    this.lastStyle = { ...DEFAULT_STYLE };
    try {
      const saved = JSON.parse(localStorage.getItem(STYLE_KEY) ?? "{}");
      for (const k of Object.keys(DEFAULT_STYLE) as Kind[]) if (saved[k]) this.lastStyle[k] = { ...DEFAULT_STYLE[k], ...saved[k] };
    } catch { /* defaults */ }
    this.bar = new StyleBar(wrap, (patch) => this.restyle(patch), {
      flip: () => this.flip(),
      qty: (q) => { const d = this.items.find((z) => z.id === this.selected); if (d && isPos(d) && q > 0) { d.qty = q; this.changed(); } },
    });
  }

  /** The drawings ride on the candle series that is shown (plain candles or footprint), so they are drawn on top
   * of it: drawn on the pane they would end up under the footprint cells. */
  private carrier: ISeriesApi<SeriesType, Time> | null = null;
  setCarrier(series: ISeriesApi<SeriesType, Time>) {
    if (series === this.carrier) return;
    this.carrier?.detachPrimitive(this.prim);
    this.carrier = series;
    series.attachPrimitive(this.prim);
  }
  redraw() { this.prim.requestUpdate(); }

  // ---------------------------------------------------------------- saving (per symbol, on the server)
  async load(symbol: string) {
    if (symbol === this.loadedFor) return;
    this.loadedFor = symbol;
    this.items = [];
    this.select(null);
    this.undo = null;
    try {
      const r = await fetch(`/api/drawings?${new URLSearchParams({ symbol })}`);
      if (r.ok && this.loadedFor === symbol) this.items = await r.json();
    } catch { /* none */ }
    this.redraw();
    this.onChange();
  }

  private save() {
    const symbol = this.loadedFor, body = JSON.stringify(this.items);
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      fetch(`/api/drawings?${new URLSearchParams({ symbol })}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body })
        .catch(() => {});
    }, 300);
  }

  private changed() { this.save(); this.redraw(); this.onChange(); this.syncBar(); }

  setTool(t: Tool) {
    this.tool = t;
    this.pending = null;
    this.wrap.classList.toggle("drawing-tool", t !== "select");
    this.redraw();
    this.onChange();
  }

  clearAll() {
    if (!this.items.length) return;
    this.undo = this.items;
    this.items = [];
    this.select(null);
    this.changed();
  }

  canUndo() { return this.undo !== null; }
  undoClear() { if (this.undo) { this.items = this.undo; this.undo = null; this.changed(); } }
  forgetUndo() { this.undo = null; this.onChange(); }

  remove(id: string) { this.items = this.items.filter((d) => d.id !== id); if (this.selected === id) this.select(null); this.changed(); }

  // ---------------------------------------------------------------- selection and style
  select(id: string | null) {
    this.selected = id;
    this.syncBar();
  }

  private syncBar() {
    const d = this.selected ? this.items.find((z) => z.id === this.selected) : undefined;
    this.bar.show(d && !this.drag ? d : null);
  }

  /** Change the selected drawing's style; it also becomes the style for the next drawing of that tool. */
  restyle(patch: Partial<Style>) {
    const d = this.items.find((z) => z.id === this.selected);
    if (!d) return;
    const s = { ...styleOf(d), ...patch };
    delete (s as Partial<Style> & { opacity?: number }).opacity; // (m18 had line opacity; lines are always opaque now)
    d.style = s;
    d.color = s.color;
    this.lastStyle[d.kind] = { ...s };
    try { localStorage.setItem(STYLE_KEY, JSON.stringify(this.lastStyle)); } catch { /* not remembered */ }
    this.changed();
  }

  // ---------------------------------------------------------------- long / short positions
  private snap(p: number) {
    const tick = this.host.tick() || 0.01;
    return Number((Math.round(p / tick) * tick).toFixed(8));
  }

  /** A new position at the entry point: stop 8% of the pane's height away, target twice that, 260 px wide. */
  private newPosition(kind: "long" | "short", entry: Pt, style: Style): Drawing | null {
    const h = this.host, k = ui.ts, x0 = h.x(entry.t), y0 = h.y(entry.p);
    if (x0 === null || y0 === null) return null;
    const up = kind === "long" ? -1 : 1, risk = Math.max(24 * k, h.paneHeight() * 0.08);
    const target = h.p(y0 + up * 2 * risk), stop = h.p(y0 - up * risk), t1 = h.t(x0 + 260 * k);
    if (target === null || stop === null || t1 === null || t1 <= entry.t) return null;
    const tick = h.tick() || 0.01, e = this.snap(entry.p), dir = kind === "long" ? 1 : -1;
    return {
      id: Math.random().toString(36).slice(2, 10), kind, color: style.color, style, qty: 1,
      a: { t: entry.t, p: e },
      b: { t: t1, p: dir * (this.snap(target) - e) >= tick ? this.snap(target) : this.snap(e + dir * 2 * tick) },
      stop: dir * (e - this.snap(stop)) >= tick ? this.snap(stop) : this.snap(e - dir * tick),
    };
  }

  private movePos(d: Drawing, x: number, y: number) {
    const drag = this.drag!, o = drag.orig, tick = this.host.tick() || 0.01, dir = d.kind === "long" ? 1 : -1;
    if (drag.part === "body") {
      // moved as a whole: the entry follows the mouse (on a tick), target and stop keep their distances
      const y0 = this.host.y(o.a.p), x0 = this.host.x(o.a.t), x1 = this.host.x(o.b!.t);
      const p = y0 === null ? null : this.host.p(y0 + y - drag.from.y);
      const ta = x0 === null ? null : this.host.t(x0 + x - drag.from.x), tb = x1 === null ? null : this.host.t(x1 + x - drag.from.x);
      const e = p === null ? o.a.p : this.snap(p), dp = e - o.a.p;
      d.a = { t: ta ?? o.a.t, p: e };
      d.b = { t: tb ?? o.b!.t, p: this.snap(o.b!.p + dp) };
      d.stop = this.snap(o.stop! + dp);
      if (d.b.t <= d.a.t) { d.a.t = o.a.t; d.b.t = o.b!.t; }
      return;
    }
    if (drag.part === "end") {
      const t = this.host.t(x);
      if (t !== null && t > d.a.t) d.b!.t = t;
      return;
    }
    const pt = this.point(x, y, drag.part !== "a");
    if (!pt) return;
    const p = this.snap(pt.p);
    if (drag.part === "target") d.b!.p = dir * (p - d.a.p) >= tick ? p : this.snap(d.a.p + dir * tick);
    else if (drag.part === "stop") d.stop = dir * (d.a.p - p) >= tick ? p : this.snap(d.a.p - dir * tick);
    else { // the entry: stays between stop and target
      const lo = Math.min(d.b!.p, d.stop!) + tick, hi = Math.max(d.b!.p, d.stop!) - tick;
      if (lo <= hi) d.a.p = this.snap(Math.min(hi, Math.max(lo, p)));
      if (pt.t < d.b!.t) d.a.t = pt.t;
    }
  }

  /** Long <-> short: target and stop swap sides of the entry, at the same distances. */
  private flip() {
    const d = this.items.find((z) => z.id === this.selected);
    if (!d || !isPos(d)) return;
    d.kind = d.kind === "long" ? "short" : "long";
    d.b!.p = this.snap(2 * d.a.p - d.b!.p);
    d.stop = this.snap(2 * d.a.p - d.stop!);
    this.changed();
  }

  private posGeom(d: Drawing) {
    const h = this.host, x0 = h.x(d.a.t), x1 = h.x(d.b!.t), yE = h.y(d.a.p), yT = h.y(d.b!.p), yS = h.y(d.stop!);
    return x0 === null || x1 === null || yE === null || yT === null || yS === null ? null : { x0, x1, yE, yT, yS };
  }

  private drawPos(ctx: CanvasRenderingContext2D, d: Drawing, s: Style, sel: boolean) {
    const g = this.posGeom(d);
    if (!g) return;
    const k = ui.ts, w = g.x1 - g.x0;
    ctx.setLineDash([]);
    ctx.globalAlpha = s.fillOpacity;
    ctx.fillStyle = s.fill;
    ctx.fillRect(g.x0, Math.min(g.yE, g.yT), w, Math.abs(g.yT - g.yE));
    ctx.fillStyle = s.fill2;
    ctx.fillRect(g.x0, Math.min(g.yE, g.yS), w, Math.abs(g.yS - g.yE));
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1;
    for (const [yy, col] of [[g.yT, s.fill], [g.yS, s.fill2]] as const) {
      ctx.strokeStyle = col;
      ctx.beginPath(); ctx.moveTo(g.x0, Math.round(yy) + 0.5); ctx.lineTo(g.x1, Math.round(yy) + 0.5); ctx.stroke();
    }
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width;
    ctx.beginPath(); ctx.moveTo(g.x0, g.yE); ctx.lineTo(g.x1, g.yE); ctx.stroke();

    // labels: outside the target and stop edges, and on the entry line
    const qty = d.qty ?? 1, tick = this.host.tick() || 0.01;
    const reward = Math.abs(d.b!.p - d.a.p), risk = Math.abs(d.a.p - d.stop!);
    const side = (name: string, price: number, dist: number) =>
      `${name} ${this.fmt(price)} · ${this.fmt(dist)} (${(dist / d.a.p * 100).toFixed(2)}%) · ${Math.round(dist / tick).toLocaleString()} ticks · ${this.host.money(dist, qty)}`;
    const fs = Math.round(11 * k), cx = g.x0 + w / 2, bh = fs + 7 * k, above = (yy: number, other: number) => yy < other;
    ctx.font = `600 ${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const label = (text: string, yy: number, bg: string) => {
      // centred on the position; on a narrow one it starts right of the handles instead of covering them
      const bw = ctx.measureText(text).width + 12 * k, lx = Math.max(cx - bw / 2, g.x0 + 9 * k);
      ctx.fillStyle = bg;
      ctx.beginPath(); ctx.roundRect(lx, yy - bh / 2, bw, bh, 3 * k); ctx.fill();
      ctx.fillStyle = readableOn(bg);
      ctx.fillText(text, lx + bw / 2, yy + 0.5);
    };
    label(side("Target", d.b!.p, reward), g.yT + (above(g.yT, g.yE) ? -1 : 1) * (bh / 2 + 3 * k), s.fill);
    label(side("Stop", d.stop!, risk), g.yS + (above(g.yS, g.yE) ? -1 : 1) * (bh / 2 + 3 * k), s.fill2);
    label(`${d.kind === "long" ? "Long" : "Short"} ${this.fmt(d.a.p)} · R:R ${risk > 0 ? (reward / risk).toFixed(2) : "-"} · Qty ${qty}`, g.yE, "#263042");

    if (sel) {
      ctx.lineWidth = 1.5 * k;
      ctx.fillStyle = "#0d1117";
      for (const [hx, hy, col] of [[g.x0, g.yE, s.color], [g.x0, g.yT, s.fill], [g.x0, g.yS, s.fill2], [g.x1, g.yE, s.color]] as const) {
        ctx.strokeStyle = col;
        ctx.beginPath(); ctx.arc(hx, hy, 4.5 * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
    }
  }

  private hitPos(d: Drawing, x: number, y: number, hr: number, tol: number): Part | null {
    const g = this.posGeom(d);
    if (!g) return null;
    const near = (hx: number, hy: number) => Math.hypot(x - hx, y - hy) <= hr;
    if (near(g.x1, g.yE)) return "end";
    if (near(g.x0, g.yT)) return "target";
    if (near(g.x0, g.yS)) return "stop";
    if (near(g.x0, g.yE)) return "a";
    if (x < g.x0 - tol || x > g.x1 + tol) return null;
    if (Math.abs(y - g.yT) <= tol) return "target";
    if (Math.abs(y - g.yS) <= tol) return "stop";
    return y >= Math.min(g.yT, g.yS) && y <= Math.max(g.yT, g.yS) ? "body" : null;
  }

  // ---------------------------------------------------------------- mouse
  private local(e: PointerEvent | MouseEvent) {
    const r = this.wrap.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** A point under the mouse. With the magnet: in the middle of the candle there (where its wick is), and on its
   * open, high, low or close when within a few pixels of one. `keepTime`: horizontal lines (only the price counts). */
  point(x: number, y: number, keepTime = false): Pt | null {
    const t = this.host.t(x), p = this.host.p(y);
    if (t === null || p === null) return null;
    if (!this.magnet) return { t, p };
    const c = this.host.candleAt(t);
    if (!c) return { t, p };
    const mid = keepTime ? t : c[0] + c[5] / 2;
    let best: Pt = { t: mid, p }, bestD = 12 * ui.ts;
    for (const v of c.slice(1, 5)) {
      const yy = this.host.y(v);
      if (yy !== null && Math.abs(yy - y) < bestD) { bestD = Math.abs(yy - y); best = { t: mid, p: v }; }
    }
    return best;
  }

  private capture(e: PointerEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.wrap.setPointerCapture(e.pointerId);
    this.chart.applyOptions({ handleScroll: false, handleScale: false });
  }

  private release() { this.chart.applyOptions({ handleScroll: true, handleScale: true }); }

  /** Picking a replay start or drawing a custom profile: those get the clicks, not the drawings. */
  private otherMode() { return this.wrap.classList.contains("picking") || this.wrap.classList.contains("drawing"); }

  private down = (e: PointerEvent) => {
    if (e.button !== 0 || (this.otherMode() && !this.pending)) return;
    const { x, y } = this.local(e);
    if (y > this.host.paneHeight() || (e.target as HTMLElement).closest(".draw-bar, .draw-style, .draw-input, .auto-scale, .lv-latest, .overlay")) return;
    if (this.tool !== "select") {
      const pt = this.point(x, y, this.tool === "hline");
      if (!pt) return;
      this.capture(e);
      if (this.pending) { // second click of a line / rectangle
        this.pending.b = pt;
        this.finishPending();
        return;
      }
      const kind = this.tool, style = { ...this.lastStyle[kind] };
      if (kind === "long" || kind === "short") {
        const pos = this.newPosition(kind, pt, style);
        this.release();
        if (!pos) return;
        this.items.push(pos);
        this.select(pos.id);
        this.setTool("select");
        this.changed();
        return;
      }
      const d: Drawing = { id: Math.random().toString(36).slice(2, 10), kind, a: pt, color: style.color, style };
      if (kind === "trend" || kind === "rect" || kind === "measure") {
        d.b = { ...pt };
        this.pending = d;
        this.drag = { id: d.id, part: "b", from: { x, y }, orig: d };
        this.items.push(d);
        this.redraw();
        return;
      }
      if (kind === "text") {
        this.items.push(d);
        this.select(d.id);
        this.setTool("select");
        this.editText(d, true);
        return;
      }
      this.items.push(d);
      this.select(d.id);
      this.setTool("select");
      this.changed();
      return;
    }
    const hit = this.hit(x, y);
    if (!hit) { if (this.selected) { this.select(null); this.redraw(); } return; }
    this.capture(e);
    this.selected = hit.id;
    const d = this.items.find((z) => z.id === hit.id)!;
    this.drag = { id: d.id, part: hit.part, from: { x, y }, orig: JSON.parse(JSON.stringify(d)) };
    this.syncBar();
    this.redraw();
  };

  private move = (e: PointerEvent) => {
    const { x, y } = this.local(e);
    if (this.pending && !this.drag) { // second point follows the mouse
      const pt = this.point(x, y);
      if (pt) { this.pending.b = pt; this.redraw(); }
      return;
    }
    if (!this.drag) {
      if (this.tool === "select") this.wrap.classList.toggle("over-drawing", !this.otherMode() && !!(y < this.host.paneHeight() && this.hit(x, y)));
      return;
    }
    e.stopPropagation();
    const d = this.items.find((z) => z.id === this.drag!.id);
    if (!d) return;
    if (isPos(d)) {
      this.movePos(d, x, y);
    } else if (this.drag.part === "body") {
      const o = this.drag.orig, dx = x - this.drag.from.x, dy = y - this.drag.from.y;
      const shift = (pt: Pt): Pt => {
        const xa = this.host.x(pt.t), ya = this.host.y(pt.p);
        const t = xa === null ? pt.t : this.host.t(xa + dx), p = ya === null ? pt.p : this.host.p(ya + dy);
        return { t: t ?? pt.t, p: p ?? pt.p };
      };
      d.a = shift(o.a);
      if (o.b) d.b = shift(o.b);
    } else {
      const pt = this.point(x, y, d.kind === "hline");
      if (pt) { if (this.drag.part === "a") d.a = pt; else d.b = pt; }
    }
    this.redraw();
  };

  private up = (e: PointerEvent) => {
    if (!this.drag) return;
    e.stopPropagation();
    const { x, y } = this.local(e);
    const moved = Math.hypot(x - this.drag.from.x, y - this.drag.from.y) > 4;
    this.drag = null;
    this.release();
    if (this.pending) {
      if (moved) this.finishPending(); // dragged out: done; else wait for the second click
      return;
    }
    this.changed();
  };

  private finishPending() {
    const d = this.pending!;
    this.pending = null;
    this.drag = null;
    this.release();
    const xa = this.host.x(d.a.t), xb = this.host.x(d.b!.t), ya = this.host.y(d.a.p), yb = this.host.y(d.b!.p);
    if (xa !== null && xb !== null && ya !== null && yb !== null && Math.hypot(xa - xb, ya - yb) < 3) {
      this.items = this.items.filter((z) => z !== d); // a click without a second point: nothing
    } else {
      this.selected = d.id;
    }
    this.setTool("select");
    this.changed();
  }

  private dbl = (e: MouseEvent) => {
    if (this.otherMode()) return;
    const { x, y } = this.local(e);
    const hit = this.hit(x, y);
    const d = hit && this.items.find((z) => z.id === hit.id);
    if (d?.kind === "text") { e.stopPropagation(); this.editText(d, false); }
  };

  private key = (e: KeyboardEvent) => {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test((e.target as HTMLElement).tagName)) return;
    if ((e.key === "Delete" || e.key === "Backspace") && this.selected) { e.preventDefault(); this.remove(this.selected); }
    if (e.key === "Escape") {
      if (this.pending) { this.items = this.items.filter((z) => z !== this.pending); this.pending = null; this.drag = null; this.release(); }
      this.select(null);
      if (this.tool !== "select") this.setTool("select"); else this.redraw();
    }
  };

  /** A small text box over the chart to type or change a note. */
  private editText(d: Drawing, isNew: boolean) {
    const x = this.host.x(d.a.t), y = this.host.y(d.a.p);
    if (x === null || y === null) return;
    const input = document.createElement("input");
    input.className = "draw-input";
    input.value = d.text ?? "";
    input.placeholder = "Note (Enter to place)";
    input.style.left = `${x}px`;
    input.style.top = `${y - 14 * ui.ts}px`;
    this.wrap.appendChild(input);
    // focus once the click that placed the note is over (the mouse press would take the focus away again)
    setTimeout(() => { input.focus(); input.onblur = () => finish(true); }, 0);
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      const text = input.value.trim();
      input.remove();
      if (keep && text) d.text = text;
      else if (isNew || (keep && !text)) { this.items = this.items.filter((z) => z !== d); this.select(null); }
      this.changed();
    };
    input.onkeydown = (ev) => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); if (ev.key === "Escape") finish(!isNew); };
  }

  // ---------------------------------------------------------------- geometry
  /** Screen geometry of a drawing (null if off screen in a way that cannot be drawn). */
  geom(d: Drawing) {
    const h = this.host;
    const xa = h.x(d.a.t), ya = h.y(d.a.p);
    const xb = d.b ? h.x(d.b.t) : null, yb = d.b ? h.y(d.b.p) : null;
    return { xa, ya, xb, yb };
  }

  private hit(x: number, y: number): { id: string; part: Part } | null {
    const hr = 7 * ui.ts;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const d = this.items[i], g = this.geom(d), tol = Math.max(6 * ui.ts, styleOf(d).width / 2 + 3);
      if (isPos(d)) {
        const part = this.hitPos(d, x, y, hr, tol);
        if (part) return { id: d.id, part };
        continue;
      }
      if (g.ya === null) continue;
      if (g.xa !== null && Math.hypot(x - g.xa, y - g.ya) <= hr && d.kind !== "hline") return { id: d.id, part: "a" };
      if (g.xb !== null && g.yb !== null && Math.hypot(x - g.xb, y - g.yb) <= hr) return { id: d.id, part: "b" };
      switch (d.kind) {
        case "hline": if (Math.abs(y - g.ya) <= tol) return { id: d.id, part: "body" }; break;
        case "hray": if (g.xa !== null && x >= g.xa - tol && Math.abs(y - g.ya) <= tol) return { id: d.id, part: "body" }; break;
        case "trend": if (g.xa !== null && g.xb !== null && g.yb !== null && segDist(x, y, g.xa, g.ya, g.xb, g.yb) <= tol) return { id: d.id, part: "body" }; break;
        case "rect": case "measure": {
          if (g.xa === null || g.xb === null || g.yb === null) break;
          const x0 = Math.min(g.xa, g.xb), x1 = Math.max(g.xa, g.xb), y0 = Math.min(g.ya, g.yb), y1 = Math.max(g.ya, g.yb);
          if (x >= x0 - tol && x <= x1 + tol && y >= y0 - tol && y <= y1 + tol) return { id: d.id, part: "body" };
          break;
        }
        case "text": {
          if (g.xa === null) break;
          const b = noteBox(d);
          if (x >= g.xa && x <= g.xa + b.w && y >= g.ya - b.h / 2 && y <= g.ya + b.h / 2) return { id: d.id, part: "body" };
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- drawing
  draw(target: CanvasRenderingTarget2D) {
    if (!this.items.length) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const W = mediaSize.width, k = ui.ts;
      ctx.save();
      for (const d of this.items) {
        const g = this.geom(d), sel = d.id === this.selected, s = styleOf(d);
        if (isPos(d)) { this.drawPos(ctx, d, s, sel); continue; }
        if (g.ya === null) continue;
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.width;
        ctx.globalAlpha = 1; // (lines and borders are always fully opaque)
        setDash(ctx, s.dash, s.width);
        ctx.beginPath();
        switch (d.kind) {
          case "hline": ctx.moveTo(0, g.ya); ctx.lineTo(W, g.ya); ctx.stroke(); this.priceTag(ctx, W, g.ya, d, s); break;
          case "hray": if (g.xa === null) break; ctx.moveTo(g.xa, g.ya); ctx.lineTo(W, g.ya); ctx.stroke(); this.priceTag(ctx, W, g.ya, d, s); break;
          case "trend": if (g.xa === null || g.xb === null || g.yb === null) break; ctx.moveTo(g.xa, g.ya); ctx.lineTo(g.xb, g.yb); ctx.stroke(); break;
          case "rect": {
            if (g.xa === null || g.xb === null || g.yb === null) break;
            const x0 = Math.min(g.xa, g.xb), y0 = Math.min(g.ya, g.yb), w = Math.abs(g.xb - g.xa), h = Math.abs(g.yb - g.ya);
            if (s.fillOpacity > 0) { ctx.globalAlpha = s.fillOpacity; ctx.fillStyle = s.fill; ctx.fillRect(x0, y0, w, h); }
            ctx.globalAlpha = 1;
            if (s.dash !== "none") ctx.strokeRect(x0, y0, w, h);
            else if (sel) { ctx.globalAlpha = 0.6; ctx.lineWidth = 1; ctx.strokeStyle = "#58a6ff"; ctx.setLineDash([3, 3]); ctx.strokeRect(x0, y0, w, h); }
            break;
          }
          case "measure": if (g.xa !== null && g.xb !== null && g.yb !== null) this.drawMeasure(ctx, d, s, g.xa, g.ya, g.xb, g.yb, mediaSize.height); break;
          case "text": {
            if (g.xa === null) break;
            const b = noteBox(d);
            ctx.globalAlpha = 1;
            ctx.setLineDash([]);
            ctx.fillStyle = "rgba(13,17,23,0.85)";
            ctx.strokeStyle = sel ? "#58a6ff" : "rgba(230,237,243,0.35)";
            ctx.lineWidth = Math.max(1, k);
            ctx.beginPath();
            ctx.roundRect(g.xa, g.ya - b.h / 2, b.w, b.h, 4 * k);
            ctx.fill(); ctx.stroke();
            ctx.fillStyle = s.color;
            ctx.font = b.font;
            ctx.textBaseline = "middle";
            ctx.textAlign = "left";
            ctx.fillText(d.text ?? "", g.xa + 6 * k, g.ya + 0.5);
            break;
          }
        }
        if (sel) { // handles
          ctx.globalAlpha = 1;
          ctx.setLineDash([]);
          ctx.lineWidth = 1.5 * k;
          ctx.fillStyle = "#0d1117";
          ctx.strokeStyle = s.color;
          for (const [hx, hy] of [[g.xa, g.ya], [g.xb, g.yb]] as const) {
            if (hx === null || hy === null || (d.kind === "hline")) continue;
            ctx.beginPath(); ctx.arc(hx, hy, 4.5 * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          }
          if (d.kind === "hline") { ctx.beginPath(); ctx.arc(W / 2, g.ya, 4.5 * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
        }
      }
      ctx.restore();
    });
  }

  /** The measure box: shaded from a to b, arrows through its middle showing the direction, and what lies between. */
  private drawMeasure(ctx: CanvasRenderingContext2D, d: Drawing, s: Style, xa: number, ya: number, xb: number, yb: number, H: number) {
    const k = ui.ts, b = d.b!, up = b.p >= d.a.p, col = up ? s.fill : s.fill2;
    const x0 = Math.min(xa, xb), x1 = Math.max(xa, xb), y0 = Math.min(ya, yb), y1 = Math.max(ya, yb), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    ctx.setLineDash([]);
    ctx.globalAlpha = s.fillOpacity;
    ctx.fillStyle = col;
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = col;
    ctx.lineWidth = Math.max(1, k);
    const arrow = (fx: number, fy: number, tx: number, ty: number) => {
      const len = Math.hypot(tx - fx, ty - fy), h = Math.min(6 * k, len / 2);
      if (len < 2) return;
      const ux = (tx - fx) / len, uy = (ty - fy) / len;
      ctx.beginPath();
      ctx.moveTo(fx, fy); ctx.lineTo(tx, ty);
      ctx.moveTo(tx - ux * h - uy * h * 0.6, ty - uy * h + ux * h * 0.6); ctx.lineTo(tx, ty);
      ctx.lineTo(tx - ux * h + uy * h * 0.6, ty - uy * h - ux * h * 0.6);
      ctx.stroke();
    };
    arrow(cx, ya, cx, yb);
    arrow(xa, cy, xb, cy);

    const dp = b.p - d.a.p, tick = this.host.tick() || 0.01, sign = dp > 0 ? "+" : dp < 0 ? "−" : "";
    const st = this.host.stats(Math.min(d.a.t, b.t), Math.max(d.a.t, b.t));
    const lines = [
      `${sign}${this.fmt(Math.abs(dp))} (${sign}${(Math.abs(dp) / d.a.p * 100).toFixed(2)}%) · ${Math.round(Math.abs(dp) / tick).toLocaleString()} ticks`,
      // (bars = candles from the first point's to the second's, as steps: 09:30 to 10:15 on 5m is 9 bars and 45m;
      //  volume and delta are of all the candles the box touches, both ends included)
      (st ? `${Math.max(0, st.bars - 1).toLocaleString()} bar${st.bars === 2 ? "" : "s"} · ` : "") + duration(Math.abs(b.t - d.a.t)),
    ];
    if (st) lines.push(`Vol ${compact(st.volume)} · Delta ${st.delta > 0 ? "+" : st.delta < 0 ? "−" : ""}${compact(Math.abs(st.delta))}`);
    const fs = Math.round(11 * k), lh = fs + 4 * k;
    ctx.font = `600 ${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
    const bw = Math.max(...lines.map((t) => ctx.measureText(t).width)) + 14 * k, bh = lines.length * lh + 8 * k;
    // past the end the measure points to (above when up, below when down); with no room there, inside the box at that end
    let by = up ? y0 - bh - 6 * k : y1 + 6 * k;
    if (by < 2) by = y0 + 6 * k;
    else if (by + bh > H - 2) by = y1 - bh - 6 * k;
    by = Math.max(2, Math.min(by, H - bh - 2));
    ctx.fillStyle = col;
    ctx.beginPath(); ctx.roundRect(cx - bw / 2, by, bw, bh, 4 * k); ctx.fill();
    ctx.fillStyle = readableOn(col);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    lines.forEach((t, i) => ctx.fillText(t, cx, by + 4 * k + lh * (i + 0.5) + 0.5));
  }

  private priceTag(ctx: CanvasRenderingContext2D, W: number, y: number, d: Drawing, s: Style) {
    const k = ui.ts, fs = Math.round(10.5 * k), text = this.fmt(d.a.p);
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.font = `600 ${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
    const w = ctx.measureText(text).width + 8 * k, h = 16 * k;
    ctx.fillStyle = s.color;
    ctx.fillRect(W - w - 2, y - h / 2, w, h);
    ctx.fillStyle = readableOn(s.color);
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(text, W - 6 * k, y + 0.5);
    ctx.restore();
  }

  fmt: (p: number) => string = (p) => p.toFixed(2);
}

/** Seconds as "45s", "12m", "2h 05m" or "3d 4h". */
function duration(s: number) {
  s = Math.round(s);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ""}`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

const compactFmt = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const compact = (v: number) => compactFmt.format(v);

function setDash(ctx: CanvasRenderingContext2D, dash: Dash, w: number) {
  ctx.lineCap = dash === "dotted" ? "round" : "butt";
  ctx.setLineDash(dash === "dashed" ? [4 * w + 2, 3 * w + 1] : dash === "dotted" ? [0.01, 2 * w + 2] : []);
}

/** Dark text on light colours, light text on dark ones (price tags). */
function readableOn(hex: string) {
  const n = parseInt(hex.slice(1), 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 140 ? "#0d1117" : "#f0f6fc";
}

/** A note's box: its font and size on screen (the font follows the note's size and the app's text size). */
function noteBox(d: Drawing) {
  const s = styleOf(d), k = ui.ts, fs = Math.round(s.size * k);
  const font = `${s.bold ? 700 : 400} ${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
  measure ??= document.createElement("canvas").getContext("2d");
  measure!.font = font;
  return { font, w: measure!.measureText(d.text ?? "").width + 12 * k, h: fs + 8 * k };
}
let measure: CanvasRenderingContext2D | null = null;

// ---------------------------------------------------------------- the style bar of the selected drawing
const FILL_OPACITY = [0, 0.06, 0.12, 0.2, 0.3, 0.5, 0.7];
const SIZES = [10, 12, 14, 16, 20, 24, 32];
const pct = (v: number) => `${Math.round(v * 100)}%`;

class StyleBar {
  private el: HTMLDivElement;
  private shownFor: Drawing | null = null;

  constructor(wrap: HTMLElement, private apply: (patch: Partial<Style>) => void,
              private pos: { flip: () => void; qty: (q: number) => void }) {
    this.el = document.createElement("div");
    this.el.className = "draw-style hidden";
    this.el.id = "draw-style";
    // (clicks and keys in the bar must not reach the chart)
    for (const ev of ["pointerdown", "mousedown", "wheel", "dblclick"]) this.el.addEventListener(ev, (e) => e.stopPropagation());
    wrap.appendChild(this.el);
  }

  show(d: Drawing | null) {
    if (!d) { this.el.classList.add("hidden"); this.shownFor = null; return; }
    const s = styleOf(d);
    if (this.shownFor !== d || this.el.dataset.kind !== d.kind) this.build(d.kind);
    this.shownFor = d;
    this.el.classList.remove("hidden");
    const set = (name: string, v: string) => { const e = this.el.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-k="${name}"]`); if (e && document.activeElement !== e) e.value = v; };
    set("color", s.color); set("width", String(s.width)); set("dash", s.dash);
    set("fill", s.fill); set("fill2", s.fill2); set("fillOpacity", String(s.fillOpacity)); set("size", String(s.size));
    set("qty", String(d.qty ?? 1));
    this.el.querySelector('[data-k="bold"]')?.classList.toggle("active", s.bold);
  }

  private build(kind: Kind) {
    const sel = (k: string, title: string, opts: [string, string][]) =>
      `<select data-k="${k}" title="${title}">${opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select>`;
    const color = (k: string, title: string) => `<input type="color" data-k="${k}" title="${title}" />`;
    const label = (t: string) => `<span class="ds-label">${t}</span>`;
    const widths = sel("width", "Thickness", [1, 2, 3, 4].map((w) => [String(w), `${w} px`]));
    const dashes: [string, string][] = [["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]];
    let html = "";
    if (kind === "rect") {
      html = label("Border") + color("color", "Border colour") + widths + sel("dash", "Border style", [...dashes, ["none", "No border"]]) +
        label("Fill") + color("fill", "Fill colour") + sel("fillOpacity", "Fill opacity", FILL_OPACITY.map((v) => [String(v), v ? pct(v) : "None"]));
    } else if (kind === "measure") {
      html = label("Up") + color("fill", "Colour when the second point is higher") + label("Down") + color("fill2", "Colour when the second point is lower") +
        sel("fillOpacity", "Fill opacity", FILL_OPACITY.filter((v) => v > 0).map((v) => [String(v), pct(v)]));
    } else if (kind === "long" || kind === "short") {
      html = label("Profit") + color("fill", "Profit zone colour") + label("Loss") + color("fill2", "Loss zone colour") +
        sel("fillOpacity", "Zone opacity", FILL_OPACITY.filter((v) => v > 0).map((v) => [String(v), pct(v)])) +
        label("Qty") + `<input type="number" class="ds-qty" data-k="qty" min="0" step="any" title="Quantity (contracts / coins): the money shown is for this many" />` +
        `<button class="btn small" data-k="flip" title="Turn it into a ${kind === "long" ? "short" : "long"} position">Flip</button>`;
    } else if (kind === "text") {
      html = color("color", "Text colour") + sel("size", "Font size", SIZES.map((v) => [String(v), `${v} px`])) +
        `<button class="btn small ds-bold" data-k="bold" title="Bold">B</button>`;
    } else {
      html = color("color", "Colour") + widths + sel("dash", "Line style", dashes);
    }
    this.el.innerHTML = html;
    this.el.dataset.kind = kind;
    for (const e of this.el.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-k]")) {
      const k = e.dataset.k as keyof Style;
      if (k === "bold") { e.addEventListener("click", () => this.apply({ bold: !(this.shownFor && styleOf(this.shownFor).bold) })); continue; }
      if ((k as string) === "flip") { e.addEventListener("click", () => this.pos.flip()); continue; }
      if ((k as string) === "qty") {
        e.addEventListener("change", () => this.pos.qty(Number(e.value)));
        e.addEventListener("keydown", (ev) => { ev.stopPropagation(); if ((ev as KeyboardEvent).key === "Enter") e.blur(); });
        continue;
      }
      const read = () => (k === "color" || k === "fill" || k === "fill2" || k === "dash" ? e.value : Number(e.value));
      e.addEventListener(e.type === "color" ? "input" : "change", () => { this.apply({ [k]: read() } as Partial<Style>); if (e.tagName === "SELECT") e.blur(); });
    }
  }
}

class DrawPrimitive implements ISeriesPrimitive<Time> {
  private req: (() => void) | null = null;
  private view: IPrimitivePaneView;
  constructor(owner: Drawings) {
    const renderer: IPrimitivePaneRenderer = { draw: (t) => owner.draw(t) };
    this.view = { zOrder: () => "top", renderer: () => renderer };
  }
  attached(p: { requestUpdate: () => void }) { this.req = p.requestUpdate; }
  detached() { this.req = null; }
  paneViews() { return [this.view]; }
  requestUpdate() { this.req?.(); }
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
