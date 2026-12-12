/**
 * Indicator panes under the price chart: buy/sell volume, delta, CVD.
 * Each pane can be switched on/off; the set of visible panes is kept in the URL.
 */
import {
  CandlestickSeries, HistogramSeries,
  type CandlestickData, type HistogramData, type IChartApi, type ISeriesApi, type UTCTimestamp,
  type AutoscaleInfo,
} from "lightweight-charts";
import { ui, withRoom } from "./ui";
import type { Candles } from "./api";

export type PaneId = "vol" | "delta" | "cvd";
export const PANE_IDS: PaneId[] = ["vol", "delta", "cvd"];
export const PANE_NAMES: Record<PaneId, string> = { vol: "Volume", delta: "Delta", cvd: "CVD" };

const C = {
  buy: "rgba(38, 166, 154, 0.85)",
  sell: "rgba(239, 83, 80, 0.85)",
  up: "#26a69a",
  down: "#ef5350",
};

export const fmtVol = (v: number) => {
  const a = Math.abs(v);
  const s = a >= 1e6 ? (a / 1e6).toFixed(2) + "M" : a >= 1e3 ? (a / 1e3).toFixed(2) + "K" : a >= 100 ? a.toFixed(1) : a.toFixed(3);
  return (v < 0 ? "-" : "") + s;
};
const volumeFormat = { type: "custom" as const, formatter: fmtVol, minMove: 0.001 };

interface PaneSeries {
  id: PaneId;
  series: ISeriesApi<"Histogram" | "Candlestick">[];
  label: HTMLDivElement;
}

/** Room at the top of a pane for its legend line (it grows with the text size). */
/** Room above for the pane's legend, and a little above and below so the price labels at the pane's edges are not cut. */
const room = (base: () => AutoscaleInfo | null) => withRoom(base(), Math.round(6 * ui.ts), Math.round(9 * ui.ts)) as AutoscaleInfo | null;

export class IndicatorPanes {
  private active: PaneSeries[] = [];
  private data: Candles | null = null;
  private resizeObs = new ResizeObserver(() => this.layoutLabels());

  constructor(private chart: IChartApi, private host: HTMLElement) {
    this.resizeObs.observe(host);
  }

  /** (Re)create the panes in the given order. Pane 0 is the price chart. */
  setPanes(ids: PaneId[]) {
    for (const p of this.active) {
      for (const s of p.series) this.chart.removeSeries(s);
      p.label.remove();
    }
    this.active = [];
    while (this.chart.panes().length > 1) this.chart.removePane(this.chart.panes().length - 1);

    ids.forEach((id, k) => {
      const paneIndex = k + 1;
      const series: PaneSeries["series"] = [];
      if (id === "vol") {
        // "stacked" look: total volume in sell colour, buy volume drawn on top from zero
        series.push(this.chart.addSeries(HistogramSeries, { color: C.sell, priceFormat: volumeFormat, priceLineVisible: false, lastValueVisible: false, autoscaleInfoProvider: room }, paneIndex));
        series.push(this.chart.addSeries(HistogramSeries, { color: C.buy, priceFormat: volumeFormat, priceLineVisible: false, lastValueVisible: false, autoscaleInfoProvider: room }, paneIndex));
      } else if (id === "delta") {
        series.push(this.chart.addSeries(HistogramSeries, { priceFormat: volumeFormat, priceLineVisible: false, lastValueVisible: false, autoscaleInfoProvider: room }, paneIndex));
      } else {
        series.push(this.chart.addSeries(CandlestickSeries, {
          autoscaleInfoProvider: room,
          upColor: C.up, downColor: C.down, borderUpColor: C.up, borderDownColor: C.down,
          wickUpColor: C.up, wickDownColor: C.down, priceFormat: volumeFormat, priceLineVisible: false,
        }, paneIndex));
      }
      const label = document.createElement("div");
      label.className = "legend pane-legend";
      this.host.appendChild(label);
      this.active.push({ id, series, label });
    });

    const panes = this.chart.panes();
    panes[0]?.setStretchFactor(3);
    for (let i = 1; i < panes.length; i++) panes[i].setStretchFactor(1);
    for (const p of panes) {
      const el = p.getHTMLElement();
      if (el) this.resizeObs.observe(el);
    }
    if (this.data) this.setData(this.data);
    requestAnimationFrame(() => this.layoutLabels());
  }

  setData(c: Candles) {
    this.data = c;
    const n = c.t.length;
    for (const p of this.active) {
      if (p.id === "vol") {
        const total: HistogramData<UTCTimestamp>[] = new Array(n);
        const buy: HistogramData<UTCTimestamp>[] = new Array(n);
        for (let i = 0; i < n; i++) {
          const time = c.t[i] as UTCTimestamp;
          total[i] = { time, value: c.v[i] };
          buy[i] = { time, value: c.bv[i] };
        }
        p.series[0].setData(total);
        p.series[1].setData(buy);
      } else if (p.id === "delta") {
        const d: HistogramData<UTCTimestamp>[] = new Array(n);
        for (let i = 0; i < n; i++) {
          const value = c.bv[i] - c.sv[i];
          d[i] = { time: c.t[i] as UTCTimestamp, value, color: value >= 0 ? C.buy : C.sell };
        }
        p.series[0].setData(d);
      } else {
        const d: CandlestickData<UTCTimestamp>[] = new Array(n);
        for (let i = 0; i < n; i++) {
          d[i] = { time: c.t[i] as UTCTimestamp, open: c.cvd_o[i], high: c.cvd_h[i], low: c.cvd_l[i], close: c.cvd_c[i] };
        }
        p.series[0].setData(d);
      }
    }
    this.updateLegends(n - 1);
  }

  /** Candles from index i0 on changed or were added (replay / live). */
  updateFrom(i0: number) {
    const c = this.data;
    if (!c) return;
    for (const p of this.active) {
      for (let i = i0; i < c.t.length; i++) {
        const time = c.t[i] as UTCTimestamp;
        if (p.id === "vol") {
          p.series[0].update({ time, value: c.v[i] });
          p.series[1].update({ time, value: c.bv[i] });
        } else if (p.id === "delta") {
          const value = c.bv[i] - c.sv[i];
          p.series[0].update({ time, value, color: value >= 0 ? C.buy : C.sell });
        } else {
          p.series[0].update({ time, open: c.cvd_o[i], high: c.cvd_h[i], low: c.cvd_l[i], close: c.cvd_c[i] });
        }
      }
    }
  }

  /** Values for candle index i (crosshair position, or the last bar). */
  updateLegends(i: number) {
    const c = this.data;
    for (const p of this.active) {
      if (!c || i < 0 || i >= c.t.length) { p.label.innerHTML = ""; continue; }
      const name = `<span class="pane-name">${PANE_NAMES[p.id]}</span>`;
      if (p.id === "vol") {
        const buyPct = c.v[i] > 0 ? Math.round((c.bv[i] / c.v[i]) * 100) : 0;
        p.label.innerHTML = `${name}<span>Total <b>${fmtVol(c.v[i])}</b></span>` +
          `<span>Buy <b class="up">${fmtVol(c.bv[i])}</b></span>` +
          `<span>Sell <b class="down">${fmtVol(c.sv[i])}</b></span>` +
          `<span>Buy% <b>${buyPct}%</b></span>`;
      } else if (p.id === "delta") {
        const d = c.bv[i] - c.sv[i];
        p.label.innerHTML = `${name}<span><b class="${d >= 0 ? "up" : "down"}">${d >= 0 ? "+" : ""}${fmtVol(d)}</b></span>`;
      } else {
        const cls = c.cvd_c[i] >= c.cvd_o[i] ? "up" : "down";
        p.label.innerHTML = `${name}<span>O <b class="${cls}">${fmtVol(c.cvd_o[i])}</b></span>` +
          `<span>H <b class="${cls}">${fmtVol(c.cvd_h[i])}</b></span>` +
          `<span>L <b class="${cls}">${fmtVol(c.cvd_l[i])}</b></span>` +
          `<span>C <b class="${cls}">${fmtVol(c.cvd_c[i])}</b></span>`;
      }
    }
  }

  /** Put each label in the top-left corner of its pane. */
  private layoutLabels() {
    const panes = this.chart.panes();
    const top0 = this.host.getBoundingClientRect().top;
    this.active.forEach((p, k) => {
      const el = panes[k + 1]?.getHTMLElement();
      if (!el) return;
      p.label.style.top = `${el.getBoundingClientRect().top - top0 + 4}px`;
    });
  }
}
