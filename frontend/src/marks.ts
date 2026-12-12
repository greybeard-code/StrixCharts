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
  constructor(owner: IncompleteMarks, label: boolean) {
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
