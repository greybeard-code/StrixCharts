/**
 * VWAP with standard deviation bands, on the price chart.
 * Session = resets at 00:00 UTC; rolling = the last N minutes / hours / days.
 * Values come from the server (exact, from every traded price), one point per candle close.
 */
import { dayKey } from "./session";
import {
  LineSeries, LineStyle,
  type IChartApi, type ISeriesApi, type LineData, type Time, type UTCTimestamp, type WhitespaceData,
} from "lightweight-charts";
import type { VwapData } from "./api";

export interface VwapSettings {
  mode: "session" | "rolling";
  n: number;               // rolling window length
  unit: "m" | "h" | "d";   // rolling window unit
  bands: number[];         // which standard deviation bands are on (1, 2, 3)
}

const UNIT_S = { m: 60, h: 3600, d: 86400 };
const COLOR = "#c297ff";
const BAND_ALPHA = [0.75, 0.55, 0.38];

export class VwapLayer {
  enabled = false;
  settings: VwapSettings = { mode: "session", n: 4, unit: "h", bands: [1, 2] };
  private main: ISeriesApi<"Line">;
  private bands: { k: number; up: ISeriesApi<"Line">; dn: ISeriesApi<"Line"> }[] = [];
  private data: VwapData | null = null;
  private bandsShown = "";

  constructor(chart: IChartApi) {
    const common = {
      priceLineVisible: false,
      crosshairMarkerVisible: false,
      autoscaleInfoProvider: () => null, // bands never squash the price scale
      visible: false,
    };
    this.main = chart.addSeries(LineSeries, {
      ...common, color: COLOR, lineWidth: 2, lastValueVisible: true, title: "VWAP",
    });
    for (const k of [1, 2, 3]) {
      const opts = {
        ...common,
        color: `rgba(194,151,255,${BAND_ALPHA[k - 1]})`,
        lineWidth: 1 as const,
        lineStyle: LineStyle.Dashed,
        lastValueVisible: false,
      };
      this.bands.push({ k, up: chart.addSeries(LineSeries, opts), dn: chart.addSeries(LineSeries, opts) });
    }
  }

  windowSeconds() { return Math.max(60, Math.round(this.settings.n * UNIT_S[this.settings.unit])); }

  label() {
    const s = this.settings;
    return s.mode === "session" ? "VWAP" : `VWAP ${s.n}${s.unit}`;
  }

  setEnabled(on: boolean) { this.enabled = on; this.applyVisibility(); }

  update(s: Partial<VwapSettings>) { Object.assign(this.settings, s); this.applyVisibility(); }

  private applyVisibility() {
    const now = this.settings.bands.join();
    if (now !== this.bandsShown && this.data) { this.bandsShown = now; this.setData(this.data); } // a band came back: give it its data
    this.bandsShown = now;
    this.main.applyOptions({ visible: this.enabled, title: this.label() });
    for (const b of this.bands) {
      const on = this.enabled && this.settings.bands.includes(b.k);
      b.up.applyOptions({ visible: on });
      b.dn.applyOptions({ visible: on });
    }
  }

  setData(d: VwapData | null) {
    this.data = d;
    const empty: LineData<Time>[] = [];
    if (!d) {
      this.main.setData(empty);
      for (const b of this.bands) { b.up.setData(empty); b.dn.setData(empty); }
      return;
    }
    this.main.setData(this.points(d, 0, (i) => d.vwap[i]));
    for (const b of this.bands) {
      b.up.setData(this.points(d, 0, (i) => band(d, i, b.k)));
      b.dn.setData(this.points(d, 0, (i) => band(d, i, -b.k)));
    }
  }

  /** Points from index i0 on changed or were added (replay / live). */
  updateFrom(i0: number) {
    const d = this.data;
    if (!d) return;
    for (const x of this.points(d, i0, (i) => d.vwap[i])) this.main.update(x);
    for (const b of this.bands) {
      if (!this.settings.bands.includes(b.k)) continue;
      for (const x of this.points(d, i0, (i) => band(d, i, b.k))) b.up.update(x);
      for (const x of this.points(d, i0, (i) => band(d, i, -b.k))) b.dn.update(x);
    }
  }

  private points(d: VwapData, i0: number, f: (i: number) => number | null) {
    const session = this.settings.mode === "session";
    const out: (LineData<Time> | WhitespaceData<Time>)[] = [];
    for (let i = i0; i < d.t.length; i++) {
      const time = d.t[i] as UTCTimestamp;
      const v = d.t[i] < d.full_from ? null : f(i);
      if (v === null) { out.push({ time }); continue; }
      // last point of a session: a segment takes the colour of its starting point, so making this
      // point transparent hides the jump to the next day's VWAP
      const lastOfDay = session && i + 1 < d.t.length && dayKey(d.t[i]) !== dayKey(d.t[i + 1]);
      out.push(lastOfDay ? { time, value: v, color: "rgba(0,0,0,0)" } : { time, value: v });
    }
    return out;
  }

  /** Values at candle time t (for the legend). */
  valuesAt(t: number): { vwap: number; sd: number } | undefined {
    const d = this.data;
    if (!d || d.t.length === 0) return undefined;
    let lo = 0, hi = d.t.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (d.t[mid] <= t) lo = mid; else hi = mid - 1; }
    if (d.t[lo] !== t || d.vwap[lo] === null || d.t[lo] < d.full_from) return undefined;
    return { vwap: d.vwap[lo]!, sd: d.sd[lo] ?? 0 };
  }
}

const band = (d: VwapData, i: number, k: number) => {
  const v = d.vwap[i], sd = d.sd[i];
  return v === null || sd === null ? null : v + k * sd;
};
