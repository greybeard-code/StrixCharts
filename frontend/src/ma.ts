/**
 * Moving averages of the close: up to 4 at once, simple or exponential, any period and colour, on any timeframe.
 * They are computed from the candles on the chart, so in a replay or live they only use what has happened so far.
 * (They do not take part in auto scale: a slow average far from the price must not squash the candles.)
 */
import { LineSeries, type IChartApi, type ISeriesApi, type LineData, type UTCTimestamp, type WhitespaceData } from "lightweight-charts";
import type { Candles } from "./api";

export interface MaSpec { on: boolean; type: "sma" | "ema"; period: number; color: string }

export const DEFAULT_MAS: MaSpec[] = [
  { on: true, type: "ema", period: 20, color: "#f0b429" },
  { on: true, type: "ema", period: 50, color: "#58a6ff" },
  { on: false, type: "sma", period: 100, color: "#d2a8ff" },
  { on: false, type: "sma", period: 200, color: "#ff7b72" },
];

/** URL form: "e20f0b429.e5058a6ff.-s100d2a8ff.-s200ff7b72" ("-" = off). */
export function masToUrl(m: MaSpec[]) {
  return m.map((x) => `${x.on ? "" : "-"}${x.type[0]}${x.period}${x.color.slice(1)}`).join(".");
}
export function masFromUrl(v: string | null): MaSpec[] | undefined {
  if (!v) return undefined;
  const out = v.split(".").slice(0, 4).map((s) => {
    const m = /^(-?)([se])(\d{1,4})([0-9a-fA-F]{6})$/.exec(s);
    return m ? { on: !m[1], type: m[2] === "s" ? "sma" : "ema", period: Math.max(1, Number(m[3])), color: `#${m[4]}` } as MaSpec : null;
  });
  if (out.some((x) => !x)) return undefined;
  while (out.length < 4) out.push({ ...DEFAULT_MAS[out.length], on: false });
  return out as MaSpec[];
}

export class MaLayer {
  specs: MaSpec[] = DEFAULT_MAS.map((x) => ({ ...x }));
  enabled = true;
  /** values over all candles (NaN until the period is complete) */
  values: Float64Array[] = [];
  private series: ISeriesApi<"Line">[];
  times: number[] = [];

  constructor(chart: IChartApi) {
    this.series = DEFAULT_MAS.map(() => chart.addSeries(LineSeries, {
      lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
      autoscaleInfoProvider: () => null,
    }, 0));
  }

  private shown(i: number) { return this.enabled && this.specs[i].on; }

  /** All candles (`all`), of which those from `offset` on are on the chart. */
  setData(all: Candles, offset: number) {
    this.times = all.t;
    this.values = this.specs.map((s) => compute(s, all.c, 0, new Float64Array(all.c.length)));
    this.series.forEach((ser, i) => {
      ser.applyOptions({ color: this.specs[i].color, visible: this.shown(i) });
      ser.setData(this.shown(i) ? toData(all.t, this.values[i], offset) : []);
    });
  }

  /** Candles from index `from` on changed or were added (replay / live). */
  updateFrom(all: Candles, from: number, offset: number) {
    this.times = all.t;
    this.values = this.values.map((v, i) => {
      if (v.length < all.c.length) { const w = new Float64Array(Math.max(all.c.length, v.length * 2)); w.set(v); v = w; }
      return compute(this.specs[i], all.c, Math.max(0, from), v);
    });
    this.series.forEach((ser, i) => {
      if (!this.shown(i)) return;
      for (let k = Math.max(from, offset); k < all.t.length; k++) {
        const x = this.values[i][k];
        ser.update(Number.isFinite(x) ? { time: all.t[k] as UTCTimestamp, value: x } : { time: all.t[k] as UTCTimestamp });
      }
    });
  }

  /** Values at candle index i, for the legend. */
  at(i: number): { label: string; color: string; value: number }[] {
    const out = [];
    for (let k = 0; k < this.specs.length; k++) {
      if (!this.shown(k)) continue;
      const v = this.values[k]?.[i];
      out.push({ label: `${this.specs[k].type.toUpperCase()} ${this.specs[k].period}`, color: this.specs[k].color, value: v ?? NaN });
    }
    return out;
  }
}

/** Values from index `from` on (earlier ones are kept). EMA starts from the SMA of its first period. */
function compute(s: MaSpec, c: number[], from: number, out: Float64Array): Float64Array {
  const n = c.length, p = s.period;
  if (s.type === "sma") {
    let sum = 0;
    const i0 = Math.max(0, from - p + 1);
    for (let i = i0; i < n; i++) {
      sum += c[i];
      if (i - p >= i0) sum -= c[i - p];
      if (i >= from) out[i] = i >= p - 1 ? sum / p : NaN;
    }
  } else {
    const k = 2 / (p + 1);
    let i = from;
    if (from <= p - 1) {
      let sum = 0;
      for (let j = 0; j < Math.min(p, n); j++) { sum += c[j]; out[j] = NaN; }
      if (n >= p) out[p - 1] = sum / p;
      i = p;
    }
    for (; i < n; i++) out[i] = c[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

function toData(t: number[], v: Float64Array, offset: number): (LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>)[] {
  const out = new Array(Math.max(0, t.length - offset));
  for (let i = offset; i < t.length; i++) {
    out[i - offset] = Number.isFinite(v[i]) ? { time: t[i] as UTCTimestamp, value: v[i] } : { time: t[i] as UTCTimestamp };
  }
  return out;
}
