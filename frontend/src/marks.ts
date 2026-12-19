/**
 * Live-mode chart marks:
 *   - hatched background over time that so far only has Binance's 1-minute candles (in every pane, with a label in
 *     the price pane): footprints, bubbles, profiles and VWAP bands are incomplete there;
 *   - the time left until the current candle closes, on the price axis right under the last price.
 */
import type {
  IChartApi, IPanePrimitive, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive,
  ISeriesPrimitiveAxisView, SeriesType, Time,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import type { FeedMarks } from "./api";
import { ui } from "./ui";

export class IncompleteMarks {
  /** Time ranges (seconds) with 1-minute candles only. */
  ranges: [number, number][] = [];
  label = "";
  shortLabel = "";
  timeToX: (t: number) => number | null = () => null;
  private prims: { pane: number; prim: BandPrimitive }[] = [];

  constructor(private chart: IChartApi) {}

  /** (Re)attach to every pane (call after panes were added or removed). */
  attach() {
    const panes = this.chart.panes();
    for (const x of this.prims) try { panes[x.pane]?.detachPrimitive(x.prim); } catch { /* pane already gone */ }
    this.prims = panes.map((p, i) => {
      const prim = new BandPrimitive(this, i === 0);
      p.attachPrimitive(prim);
      return { pane: i, prim };
    });
  }

  redraw() { for (const x of this.prims) x.prim.requestUpdate(); }

  /** A boxed note at the bottom of the striped area, saying it is about the striped area. */
  private drawLabel(ctx: CanvasRenderingContext2D, x0: number, x1: number, h: number, hr: number) {
    const width = x1 - x0, pad = Math.round(8 * hr * ui.ts);
    ctx.font = `600 ${Math.round(11 * hr * ui.ts)}px Inter, "Segoe UI", system-ui, sans-serif`;
    const text = [this.label, this.shortLabel].find((t) => ctx.measureText(t).width + 2 * pad + 8 * hr < width);
    if (!text) return;
    const tw = ctx.measureText(text).width, bh = Math.round(20 * hr * ui.ts);
    const cx = Math.max(x0 + tw / 2 + pad, Math.min((x0 + x1) / 2, x1 - tw / 2 - pad)), y = h - bh - Math.round(8 * hr);
    ctx.fillStyle = "rgba(13,17,23,0.92)";
    ctx.strokeStyle = STRIPE_EDGE;
    ctx.lineWidth = Math.max(1, Math.round(hr));
    ctx.beginPath();
    ctx.roundRect(Math.round(cx - tw / 2 - pad), y, Math.round(tw + 2 * pad), bh, Math.round(4 * hr));
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "rgba(225,232,245,0.95)";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, cx, y + bh / 2 + 0.5);
  }

  draw(target: CanvasRenderingTarget2D, withLabel: boolean) {
    if (!this.ranges.length) return;
    target.useBitmapCoordinateSpace(({ context: ctx, bitmapSize, horizontalPixelRatio: hr }) => {
      const w = bitmapSize.width, h = bitmapSize.height;
      for (const [a, b] of this.ranges) {
        const xa = this.timeToX(a), xb = this.timeToX(b);
        if (xa === null || xb === null) continue;
        const x0 = Math.max(0, Math.round(xa * hr)), x1 = Math.min(w, Math.round(xb * hr));
        if (x1 <= x0) continue;
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, 0, x1 - x0, h);
        ctx.clip();
        ctx.fillStyle = STRIPE_FILL;
        ctx.fillRect(x0, 0, x1 - x0, h);
        ctx.strokeStyle = STRIPE_LINE;
        ctx.lineWidth = Math.max(1, Math.round(1.5 * hr));
        const step = Math.round(9 * hr);
        ctx.beginPath();
        for (let x = x0 - h - (x0 % step); x < x1; x += step) { ctx.moveTo(x, h); ctx.lineTo(x + h, 0); }
        ctx.stroke();
        ctx.restore();
        // edges: where the striped area starts and ends
        ctx.fillStyle = STRIPE_EDGE;
        for (const x of [x0, x1 - Math.max(1, Math.round(hr))]) if (x > 0 && x < w - 1) ctx.fillRect(x, 0, Math.max(1, Math.round(hr)), h);
        if (withLabel) this.drawLabel(ctx, x0, x1, h, hr);
      }
    });
  }
}

const STRIPE_FILL = "rgba(150,170,210,0.10)";
const STRIPE_LINE = "rgba(160,180,220,0.30)";
const STRIPE_EDGE = "rgba(170,190,230,0.55)";

class BandPrimitive implements IPanePrimitive<Time> {
  private req: (() => void) | null = null;
  private view: IPrimitivePaneView;
  constructor(owner: { draw(target: CanvasRenderingTarget2D, withLabel: boolean): void }, label: boolean) {
    const renderer: IPrimitivePaneRenderer = { draw: () => {}, drawBackground: (t) => owner.draw(t, label) };
    this.view = { zOrder: () => "bottom", renderer: () => renderer };
  }
  attached(p: { requestUpdate: () => void }) { this.req = p.requestUpdate; }
  detached() { this.req = null; }
  paneViews() { return [this.view]; }
  requestUpdate() { this.req?.(); }
}

/** "mm:ss" left of the current candle, as a label under the last price on the price axis. */
export class Countdown implements ISeriesPrimitive<Time> {
  text = "";
  price: number | null = null;
  up = true;
  private req: (() => void) | null = null;
  private series: ISeriesApi<SeriesType, Time>;
  private view: ISeriesPrimitiveAxisView;

  constructor(series: ISeriesApi<SeriesType, Time>) {
    this.series = series;
    this.view = {
      coordinate: () => (this.price === null ? -100 : (this.series.priceToCoordinate(this.price) ?? -100) + 19),
      text: () => this.text,
      textColor: () => "#ffffff",
      backColor: () => (this.up ? "#1f6f66" : "#9d3532"),
      visible: () => this.text !== "" && this.price !== null && this.series.options().visible,
      tickVisible: () => false,
    };
  }
  attached(p: { requestUpdate: () => void }) { this.req = p.requestUpdate; }
  detached() { this.req = null; }
  priceAxisViews() { return [this.view]; }
  requestUpdate() { this.req?.(); }
}

/**
 * Futures data marks, behind the candles in every pane:
 *   - a gap (no trades for 10 minutes or more, outside the market's own breaks): an amber band, with its length in the price pane;
 *   - a roll (the price steps where the data changes contract): a dashed line, with the step in the price pane.
 * In a replay only what the replay clock has reached is shown.
 */
export class FeedMarkLayer {
  data: FeedMarks = { gaps: [], rolls: [] };
  timeToX: (t: number) => number | null = () => null;
  /** Latest time (seconds) that may be shown: the replay clock, or Infinity. */
  until: () => number = () => Infinity;
  private prims: { pane: number; prim: BandPrimitive }[] = [];

  constructor(private chart: IChartApi) {}

  attach() {
    const panes = this.chart.panes();
    for (const x of this.prims) try { panes[x.pane]?.detachPrimitive(x.prim); } catch { /* pane already gone */ }
    this.prims = panes.map((p, i) => {
      const prim = new BandPrimitive(this, i === 0);
      p.attachPrimitive(prim);
      return { pane: i, prim };
    });
  }

  set(d: FeedMarks | null) { this.data = d ?? { gaps: [], rolls: [] }; this.redraw(); }
  redraw() { for (const x of this.prims) x.prim.requestUpdate(); }

  draw(target: CanvasRenderingTarget2D, withLabel: boolean) {
    const { gaps, rolls } = this.data;
    if (!gaps.length && !rolls.length) return;
    const until = this.until();
    target.useBitmapCoordinateSpace(({ context: ctx, bitmapSize, horizontalPixelRatio: hr }) => {
      const w = bitmapSize.width, h = bitmapSize.height, px = Math.max(1, Math.round(hr));
      const font = `600 ${Math.round(11 * hr * ui.ts)}px Inter, "Segoe UI", system-ui, sans-serif`;
      let gapRight = -1, rollRight = -1;  // (labels are left out where they would cover the one before)
      for (const [a, b] of gaps) {
        if (a >= until) continue;
        const xa = this.timeToX(a), xb = this.timeToX(Math.min(b, until));
        if (xa === null || xb === null) continue;
        const x0 = Math.max(0, Math.round(xa * hr)), x1 = Math.min(w, Math.max(Math.round(xb * hr), Math.round(xa * hr) + 3 * px));
        if (x1 <= x0) continue;
        ctx.fillStyle = GAP_FILL;
        ctx.fillRect(x0, 0, x1 - x0, h);
        ctx.fillStyle = GAP_EDGE;
        for (const x of [x0, x1 - px]) if (x > 0 && x < w - 1) ctx.fillRect(x, 0, px, h);
        if (withLabel && b <= until) {
          // (the chart has no empty time on its axis, so a gap is a line between two candles: its label sits beside it)
          ctx.font = font;
          const text = gapText(b - a), end = chip(ctx, text, x1 + Math.round(6 * hr), h - Math.round(70 * hr * ui.ts), hr, GAP_EDGE, "left", gapRight);
          if (end !== null) gapRight = end;
        }
      }
      for (const r of rolls) {
        if (r.t >= until) continue;
        const xr = this.timeToX(r.t);
        if (xr === null) continue;
        const x = Math.round(xr * hr);
        if (x < 0 || x > w) continue;
        ctx.strokeStyle = ROLL_LINE;
        ctx.lineWidth = px;
        ctx.setLineDash([Math.round(5 * hr), Math.round(4 * hr)]);
        ctx.beginPath();
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, h);
        ctx.stroke();
        ctx.setLineDash([]);
        if (withLabel) {
          ctx.font = font;
          const end = chip(ctx, rollText(r.from, r.to), x + Math.round(6 * hr), Math.round(34 * hr * ui.ts), hr, ROLL_LINE, "left", rollRight);
          if (end !== null) rollRight = end;
        }
      }
    });
  }
}

const GAP_FILL = "rgba(240,175,60,0.09)";
const GAP_EDGE = "rgba(240,175,60,0.55)";
const ROLL_LINE = "rgba(120,190,255,0.75)";

const dur = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.max(1, Math.round(s / 60))} min`);
export const gapText = (s: number) => `No trades for ${dur(s)}`;
export const rollText = (from: number, to: number) => {
  const d = to - from;
  return `Roll ${d >= 0 ? "+" : "-"}${Math.abs(d).toFixed(2)} (${d >= 0 ? "+" : "-"}${Math.abs(d / from * 100).toFixed(2)}%)`;
};

/** A small boxed label (`align`: x is its centre or its left edge), not drawn if it starts before `notBefore`; returns where it ends. */
function chip(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, hr: number, edge: string, align: "center" | "left",
              notBefore: number): number | null {
  const tw = ctx.measureText(text).width, pad = Math.round(6 * hr), bh = Math.round(18 * hr * ui.ts);
  const left = Math.round(align === "center" ? x - tw / 2 - pad : x);
  if (left < notBefore) return null;
  ctx.fillStyle = "rgba(13,17,23,0.92)";
  ctx.strokeStyle = edge;
  ctx.lineWidth = Math.max(1, Math.round(hr));
  ctx.beginPath();
  ctx.roundRect(left, y, Math.round(tw + 2 * pad), bh, Math.round(4 * hr));
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "rgba(225,232,245,0.95)";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(text, left + pad, y + bh / 2 + 0.5);
  return left + Math.round(tw + 2 * pad) + Math.round(4 * hr);
}
