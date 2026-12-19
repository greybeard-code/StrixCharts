import { dayStartOf, setSessionDays, sessionDays } from "./session";
import "./style.css";
import {
  CandlestickSeries, ColorType, CrosshairMode, createChart,
  type CandlestickData, type ISeriesApi, type Logical, type MouseEventParams, type SeriesType, type Time, type UTCTimestamp,
  type AutoscaleInfo,
} from "lightweight-charts";
import {
  getBigTrades, getCandles, getJob, getMarks, getMeta, getVwap, getVwapSeconds, prepare, type Candles, type Meta, type VwapData,
} from "./api";
import { CandleView, VwapView, emptyCandles, type VwapHistory } from "./engine";
import { Replay, SPEEDS } from "./replay";
import { Live } from "./live";
import { Countdown, FeedMarkLayer, IncompleteMarks } from "./marks";
import { cancelReplayFill, getAfterRange, prepareReplay, setLiveFill, type LiveStatus, type ReplayPlan } from "./api";
import { BubbleLayer, fmtSize, type Strength } from "./bubbles";
import { VwapLayer } from "./vwap";
import { ProfileLayer, type Period, type ProfileType } from "./profiles";
import { FootprintController, FootprintSeriesView, fmtCell, toFPBars } from "./footprint";
import { IndicatorPanes, PANE_IDS, PANE_NAMES, type PaneId } from "./panes";
import { readUrl, writeUrl, type ViewState } from "./urlState";
import { TEXT_SIZE_NAMES, loadTextSize, setTextSize, ui, withRoom, type TextSize } from "./ui";
import { Ladder, groupings } from "./ladder";
import { BookFeed } from "./bookfeed";
import type { OrderBook } from "./book";
import { DEFAULT_MAS, MaLayer, type MaSpec } from "./ma";
import { Drawings, type Tool } from "./drawings";
import { Heatmap } from "./heatmap";
import { initLocalDialog } from "./localData";
import { TIME_ZONES, fromWall, loadTimeZone, setTimeZone, timeZone, wallIso, wallIsoMs, zoneName } from "./tz";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
  toolbar: document.querySelector<HTMLElement>(".toolbar")!,
  tbMore: $<HTMLButtonElement>("tb-more"),
  symbol: $<HTMLSelectElement>("symbol"),
  start: $<HTMLInputElement>("start"),
  end: $<HTMLInputElement>("end"),
  load: $<HTMLButtonElement>("load"),
  tfs: $("timeframes"),
  paneToggles: $("pane-toggles"),
  cvdMode: $("cvd-mode"),
  fpToggle: $<HTMLButtonElement>("fp-toggle"),
  bubToggle: $<HTMLButtonElement>("bub-toggle"),
  bubMode: $("bub-mode"),
  bubStrength: $("bub-strength"),
  bubAutoRow: $("bub-auto-row"),
  bubManualRow: $("bub-manual-row"),
  bubMin: $<HTMLInputElement>("bub-min"),
  bubMax: $<HTMLInputElement>("bub-max"),
  bubText: $<HTMLInputElement>("bub-text"),
  bubInfo: $("bub-info"),
  vwToggle: $<HTMLButtonElement>("vw-toggle"),
  vwMode: $("vw-mode"),
  vwWindowRow: $("vw-window-row"),
  vwN: $<HTMLInputElement>("vw-n"),
  vwU: $<HTMLSelectElement>("vw-u"),
  vwInfo: $("vw-info"),
  pfToggle: $<HTMLButtonElement>("pf-toggle"),
  pfDraw: $<HTMLButtonElement>("pf-draw"),
  pfDraw2: $<HTMLButtonElement>("pf-draw2"),
  pfUndo: $<HTMLButtonElement>("pf-undo"),
  pfClear: $<HTMLButtonElement>("pf-clear"),
  pfType: $("pf-type"),
  pfPeriods: $("pf-periods"),
  pfCustomCount: $("pf-custom-count"),
  pfVa: $<HTMLInputElement>("pf-va"),
  pfRow: $<HTMLSelectElement>("pf-row"),
  pfNaked: $<HTMLInputElement>("pf-naked"),
  fpRow: $<HTMLSelectElement>("fp-row"),
  fpImb: $<HTMLSelectElement>("fp-imb"),
  rpToggle: $<HTMLButtonElement>("rp-toggle"),
  rpBar: $("replay-bar"),
  lvToggle: $<HTMLButtonElement>("lv-toggle"),
  lvBar: $("live-bar"),
  lvState: $("lv-state"),
  lvStateText: $("lv-state-text"),
  lvDelay: $("lv-delay"),
  lvClock: $("lv-clock"),
  lvDays: $<HTMLSelectElement>("lv-days"),
  lvFill: $<HTMLSelectElement>("lv-fill"),
  lvProgress: $("lv-progress-bar"),
  lvFillText: $("lv-fill-text"),
  lvNotice: $("lv-notice"),
  lvExit: $<HTMLButtonElement>("lv-exit"),
  lvLatest: $<HTMLButtonElement>("lv-latest"),
  rpReset: $<HTMLButtonElement>("rp-reset"),
  rpPlay: $<HTMLButtonElement>("rp-play"),
  rpStep: $<HTMLButtonElement>("rp-step"),
  rpSpeed: $<HTMLSelectElement>("rp-speed"),
  rpStart: $<HTMLInputElement>("rp-start"),
  rpGo: $<HTMLButtonElement>("rp-go"),
  rpPick: $<HTMLButtonElement>("rp-pick"),
  rpClock: $("rp-clock"),
  rpExit: $<HTMLButtonElement>("rp-exit"),
  rpLive: $<HTMLButtonElement>("rp-live"),
  autoScale: $<HTMLButtonElement>("auto-scale"),
  textSize: $<HTMLSelectElement>("text-size"),
  domToggle: $<HTMLButtonElement>("dom-toggle"),
  hmToggle: $<HTMLButtonElement>("hm-toggle"),
  hmLc: $<HTMLInputElement>("hm-lc"),
  hmTc: $<HTMLInputElement>("hm-tc"),
  maToggle: $<HTMLButtonElement>("ma-toggle"),
  maRows: $("ma-rows"),
  domPanel: $("dom"),
  domGroup: $<HTMLSelectElement>("dom-group"),
  domWindow: $<HTMLSelectElement>("dom-window"),
  domClose: $<HTMLButtonElement>("dom-close"),
  lvStripes: $("lv-stripes"),
  lvFillGroup: $("lv-fill-group"),
  lvComplete: $("lv-complete"),
  lvFillInfo: $("lv-fill-info"),
  lvPanel: $("lv-panel"),
  lvPanelGrid: $("lv-panel-grid"),
  overlayCancel: $<HTMLButtonElement>("overlay-cancel"),
  status: $("status"),
  legend: $("legend"),
  overlay: $("overlay"),
  overlayText: $("overlay-text"),
  overlayBar: $("overlay-bar"),
};

const COLORS = { up: "#26a69a", down: "#ef5350", grid: "#161b22", text: "#8b949e", border: "#222a35" };
/** A fresh start shows the candles only: every feature is off until switched on (a saved link keeps its own). */
const DEFAULT_PANES: PaneId[] = [];

// ------------------------------------------------------------------ chart
// ------------------------------------------------------------------ dates in one format: 10 Oct 2025 (UTC)
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2025-10-10" -> "10 Oct 2025" */
function fmtDay(iso: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : iso;
}
/** UTC seconds -> "10 Oct 2025 21:00:00" (or without seconds), in the time zone chosen in the settings */
function fmtStamp(t: number, seconds = true) {
  const d = wallIso(t);
  return `${fmtDay(d.slice(0, 10))} ${d.slice(11, seconds ? 19 : 16)}`;
}
/** "10 Oct 2025 21:00:00", "10 Oct 2025 21:00", "2025-10-10 21:00:00" or "2025-10-10T21:00:00", in the time zone chosen
 * in the settings -> UTC seconds */
function parseStamp(text: string): number | null {
  const wall = parseWall(text);
  return wall === null ? null : fromWall(wall);
}
function parseWall(text: string): number | null {
  const v = text.trim();
  let m = /^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (m) {
    const mo = MONTHS.findIndex((x) => x.toLowerCase() === m![2].toLowerCase());
    if (mo < 0) return null;
    const t = Date.UTC(Number(m[3]), mo, Number(m[1]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
    return Number.isFinite(t) ? t / 1000 : null;
  }
  m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (m) {
    const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
    return Number.isFinite(t) ? t / 1000 : null;
  }
  return null;
}
/** The From / To buttons show their (hidden) date fields in the app's format. */
function syncDateButtons() {
  for (const b of document.querySelectorAll<HTMLButtonElement>(".date-btn")) {
    const input = $<HTMLInputElement>(b.dataset.for!);
    b.textContent = input.value ? fmtDay(input.value) : "Pick a day";
  }
}

setTimeZone(loadTimeZone());
/** Labels of the time axis in the chosen time zone (UTC: the chart's own labels). The chart decides in UTC which
 * marks are days, months or years, so the label says what that moment is in the zone: a day at its midnight,
 * otherwise the time. */
function tickMark(time: Time, type: number): string | null {
  if (timeZone() === "UTC") return null;
  const d = wallIso(time as number), day = Number(d.slice(8, 10)), mon = MONTHS[Number(d.slice(5, 7)) - 1];
  if (d.slice(11, 19) !== "00:00:00") return type === 4 ? d.slice(11, 19) : d.slice(11, 16);
  if (type === 0 || (day === 1 && mon === "Jan")) return d.slice(0, 4);
  if (type === 1 || day === 1) return mon;
  return `${day} ${mon}`;
}

const chart = createChart($("chart"), {
  autoSize: true,
  hoveredSeriesOnTop: false, // candles keep their place when the mouse passes over a line
  layout: {
    background: { type: ColorType.Solid, color: "#0b0e13" },
    textColor: COLORS.text,
    fontFamily: "Inter, Segoe UI, system-ui, sans-serif",
    fontSize: 11,
    attributionLogo: true, // required by the Lightweight Charts licence
    panes: { separatorColor: "#222a35", separatorHoverColor: "#2f81f733", enableResize: true },
  },
  grid: { vertLines: { color: COLORS.grid }, horzLines: { color: COLORS.grid } },
  crosshair: {
    mode: CrosshairMode.Normal,
    vertLine: { color: "#3a4554", labelBackgroundColor: "#263042" },
    horzLine: { color: "#3a4554", labelBackgroundColor: "#263042" },
  },
  rightPriceScale: { borderColor: COLORS.border, scaleMargins: { top: 0.04, bottom: 0.06 }, minimumWidth: 72 },
  timeScale: { borderColor: COLORS.border, timeVisible: true, secondsVisible: false, rightOffset: 6, tickMarkFormatter: tickMark },
  localization: { timeFormatter: (t: Time) => fmtStamp(t as number, false) },
});

// Volume / delta profiles: created before the price series so they are painted underneath it.
const profiles = new ProfileLayer(chart);

const candleSeries: ISeriesApi<"Candlestick"> = chart.addSeries(CandlestickSeries, {
  autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => withRoom(base()) as AutoscaleInfo | null,
  upColor: COLORS.up, downColor: COLORS.down,
  borderUpColor: COLORS.up, borderDownColor: COLORS.down,
  wickUpColor: COLORS.up, wickDownColor: COLORS.down,
});

// Moving averages (lines over the candles)
const maLayer = new MaLayer(chart);

// Footprint: a custom series drawn by footprint.ts, shown instead of the candles when switched on.
const fpCtrl = new FootprintController(chart, (msg, err) => setStatus(msg, err));
const fpSeries = chart.addCustomSeries(new FootprintSeriesView(fpCtrl), {
  // footprint rows reach past the high and low by up to a row: keep them clear of the legend and the bottom
  autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => withRoom(base(), fpCtrl.lastRowPx, fpCtrl.lastRowPx) as AutoscaleInfo | null,
  visible: false, color: "#8b949e", priceLineVisible: true, lastValueVisible: true,
});
fpCtrl.attach(fpSeries);
fpCtrl.onRowChange = () => updateRowLabel();

// Big trade bubbles: drawn on whichever price series is visible (candles or footprint).
const bubbles = new BubbleLayer(chart);
bubbles.attachTo(candleSeries as unknown as ISeriesApi<SeriesType, Time>);
bubbles.attachTo(fpSeries as unknown as ISeriesApi<SeriesType, Time>);
bubbles.subtle = () => state?.fp === true && chart.timeScale().options().barSpacing >= 45;

// VWAP + bands (line series on the price pane, created after the price series so they draw on top)
const vwapLayer = new VwapLayer(chart);

profiles.setPriceSeries(candleSeries as unknown as ISeriesApi<SeriesType, Time>);
profiles.onStatus = (msg, err) => setStatus(msg, err);
profiles.onRowChange = () => updateProfileRowLabel();

// handle for debugging from the browser console
(window as unknown as { orderflow: unknown }).orderflow = { get replay() { return replay; }, get ladder() { return ladder; }, get candles() { return candles; }, get vwap() { return vwapView; }, get maLayer() { return maLayer; }, get drawings() { return drawings; }, get heatmap() { return heatmap; }, chart, candleSeries, fpSeries, fpCtrl, bubbles, vwapLayer, profiles };

const panes = new IndicatorPanes(chart, document.querySelector<HTMLElement>(".chart-wrap")!);

// ------------------------------------------------------------------ state
let meta: Meta;
let state: ViewState;
let candles: Candles | null = null;
let candlesTf = 60; // timeframe (seconds) of the candles on screen
let loadedKey = ""; // symbol|start|end currently on screen
let shownRange = ""; // symbol|start|end of the last thing shown (for auto scale)

/** Another symbol or date range on screen: the price axis goes back to auto scale. */
function setLoadedKey(k: string) {
  const range = k.split("|").slice(0, 3).join("|");
  if (range !== shownRange) { shownRange = range; setAutoScale(true); }
  loadedKey = k;
}

// ---- auto scale: the price axis fits the candles in view. Dragging the axis turns it off (chart library),
// double-clicking the axis or the Auto button turns it on again.
function setAutoScale(on: boolean) {
  chart.priceScale("right").applyOptions({ autoScale: on });
  syncAutoScale();
}
function syncAutoScale() {
  const ps = chart.priceScale("right"), on = ps.options().autoScale;
  const btn = els.autoScale, pane = chart.panes()[0];
  btn.classList.toggle("active", !!on);
  btn.title = on ? "Auto scale is on: the price axis fits the candles in view (click to turn off)"
    : "Auto scale is off since you dragged the price axis (click, or double-click the price axis, to turn it on)";
  const w = ps.width();
  if (w > 0) els.legend.style.maxWidth = `calc(100% - ${Math.round(w) + 14}px)`; // (a narrow chart: the legend wraps before the price axis)
  if (pane && w > 0) {
    btn.style.width = `${w - 8}px`;
    btn.style.top = `${pane.getHeight() - (btn.offsetHeight || 20) - 3}px`; // (its height grows with the text size)
    btn.classList.remove("hidden");
  }
}
let urlSyncEnabled = false; // off while restoring a view, so we don't overwrite the URL
let bigKey = "";  // range whose big trades are loaded
let vwapKey = ""; // range|tf|mode|window whose VWAP is loaded
let lastCrosshair: MouseEventParams | null = null;

// bar replay: the engine plays, these turn its data into candles / VWAP for the current timeframe
let replay: Replay | Live | null = null; // the engine session: a replay, or live data
const isLive = (r: unknown): r is Live => r instanceof Live;
let replayOpening = 0;            // token: a newer start/exit cancels an older one still loading
let candleView: CandleView | null = null;
let vwapView: VwapView | null = null;
let shownBars = 0;                // candles already on the chart
// The chart library touches every bar on each update, so a replay keeps only recent bars on the chart and
// brings older ones back when the view reaches them. `candles` is that part; candleView.out holds everything.
let barOffset = 0;                // index of the first bar on the chart
let chartVwap: VwapData | null = null;
let updateEnd = 0, updateCost = 0;
const BARS_KEPT = 2500, BARS_MAX = 5500;
let replayWindow: { from: number; to: number } | undefined; // what was visible at the start point (kept in the URL)
let viewToken = 0;

const ROW_STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2500, 5000];

function tfSeconds(tf: string): number {
  const n = parseInt(tf, 10);
  return n * ({ s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[tf.slice(-1)];
}

function yesterdayUtc(): string {
  const d = new Date(Date.now() - 86_400_000);
  return d.toISOString().slice(0, 10);
}

function setStatus(msg: string, error = false) {
  els.status.textContent = msg;
  els.status.classList.toggle("error", error);
  els.status.title = msg;
}

/** Keep an open popover inside the window: move it sideways if it sticks out, and cap its height (it then scrolls).
 *  Its bar is zoomed by the text size, so screen pixels are turned into the popover's own CSS pixels. */
function fitPopover(pop: HTMLElement) {
  pop.style.translate = "";
  pop.style.maxHeight = "";
  const r = pop.getBoundingClientRect();
  if (!r.width || !pop.offsetWidth) return; // (not shown)
  const zoom = r.width / pop.offsetWidth, m = 8;
  let dx = 0;
  if (r.right > innerWidth - m) dx = innerWidth - m - r.right;
  if (r.left + dx < m) dx = m - r.left;
  if (dx) pop.style.translate = `${dx / zoom}px 0`;
  const room = innerHeight - r.top - m;
  if (r.height > room) pop.style.maxHeight = `${Math.max(120, room) / zoom}px`;
}

let overlayCancel: (() => void) | null = null;
/** `onCancel`: show a Cancel button (for long waits). */
function showOverlay(text: string, frac: number | null, onCancel: (() => void) | null = null) {
  overlayCancel = onCancel;
  els.overlayCancel.classList.toggle("hidden", !onCancel);
  els.overlay.classList.remove("hidden");
  els.overlayText.textContent = text;
  els.overlayBar.classList.toggle("indeterminate", frac === null);
  els.overlayBar.style.width = frac === null ? "" : `${Math.round(frac * 100)}%`;
}
const hideOverlay = () => els.overlay.classList.add("hidden");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ UI setup
function buildTimeframeButtons() {
  els.tfs.innerHTML = "";
  for (const tf of meta.timeframes) {
    const b = document.createElement("button");
    b.className = "btn";
    b.textContent = tf;
    b.dataset.tf = tf;
    b.onclick = () => changeTimeframe(tf);
    els.tfs.appendChild(b);
  }
}

function buildPaneToggles() {
  els.paneToggles.innerHTML = "";
  for (const id of PANE_IDS) {
    const b = document.createElement("button");
    b.className = "btn";
    b.textContent = PANE_NAMES[id];
    b.dataset.pane = id;
    b.onclick = () => togglePane(id);
    els.paneToggles.appendChild(b);
    if (id === "cvd") { // its settings, like the other features: a small caret next to it
      const c = document.createElement("button");
      c.className = "btn caret";
      c.dataset.pop = "cvd-pop";
      c.title = "CVD settings";
      c.innerHTML = "&#9662;";
      els.paneToggles.appendChild(c);
    }
  }
}

function syncControls() {
  els.symbol.value = state.symbol;
  syncSymbolFeatures();
  els.start.value = state.start;
  els.end.value = state.end;
  syncDateButtons();
  setSeg(els.cvdMode, state.cvd);
  els.fpToggle.classList.toggle("active", state.fp);
  els.bubToggle.classList.toggle("active", state.bub);
  setSeg(els.bubMode, state.bf);
  setSeg(els.bubStrength, state.bs);
  els.bubAutoRow.classList.toggle("hidden", state.bf !== "auto");
  els.bubManualRow.classList.toggle("hidden", state.bf !== "manual");
  if (document.activeElement !== els.bubMin) els.bubMin.value = String(state.bmin);
  if (document.activeElement !== els.bubMax) els.bubMax.value = state.bmax === null ? "" : String(state.bmax);
  els.bubText.checked = state.btxt;
  els.vwToggle.classList.toggle("active", state.vw);
  setSeg(els.vwMode, state.vwm);
  els.vwWindowRow.classList.toggle("hidden", state.vwm !== "rolling");
  if (document.activeElement !== els.vwN) els.vwN.value = String(state.vwn);
  els.vwU.value = state.vwu;
  for (const cb of document.querySelectorAll<HTMLInputElement>("#vw-pop input[data-band]")) {
    cb.checked = state.vwb.includes(Number(cb.dataset.band));
  }
  updateBubbleInfo();
  els.pfToggle.classList.toggle("active", state.pf);
  setSeg(els.pfType, state.pt);
  for (const cb of els.pfPeriods.querySelectorAll<HTMLInputElement>("input[data-period]")) {
    cb.checked = state.pp.includes(cb.dataset.period!);
  }
  els.pfCustomCount.textContent = state.pc.length ? `${state.pc.length} drawn` : "none";
  els.pfUndo.disabled = els.pfClear.disabled = state.pc.length === 0;
  if (document.activeElement !== els.pfVa) els.pfVa.value = String(state.pva);
  els.pfNaked.checked = state.pnp;
  els.fpImb.value = String(state.imb);
  for (const b of els.tfs.querySelectorAll<HTMLButtonElement>("button")) {
    b.classList.toggle("active", b.dataset.tf === state.tf);
  }
  for (const b of els.paneToggles.querySelectorAll<HTMLButtonElement>("button")) {
    b.classList.toggle("active", state.panes.includes(b.dataset.pane!));
  }
}

function applySymbolFormat() {
  const info = meta.symbols[state.symbol];
  const priceFormat = { type: "price" as const, precision: info.precision, minMove: info.tick };
  candleSeries.applyOptions({ priceFormat });
  fpSeries.applyOptions({ priceFormat });
  buildRowOptions();
  buildProfileRowOptions();
}

// ------------------------------------------------------------------ footprint controls
function buildRowOptions() {
  const info = meta.symbols[state.symbol];
  els.fpRow.innerHTML = "";
  els.fpRow.add(new Option("Auto", "auto"));
  const values = ROW_STEPS.map((m) => Number((m * info.tick).toFixed(info.precision)));
  if (state.row !== "auto" && !values.includes(Number(state.row))) values.push(Number(state.row));
  for (const v of values.sort((a, b) => a - b)) els.fpRow.add(new Option(v.toFixed(info.precision), String(v)));
  els.fpRow.value = state.row === "auto" ? "auto" : String(Number(state.row));
  updateRowLabel();
}

function updateRowLabel() {
  const auto = els.fpRow.options[0];
  if (!auto || !meta) return;
  const p = meta.symbols[state.symbol].precision;
  auto.textContent = state.row === "auto" && fpCtrl.row > 0 ? `Auto (${fpCtrl.row.toFixed(p)})` : "Auto";
}

function setFootprint(on: boolean) {
  state.fp = on;
  candleSeries.applyOptions({ visible: !on });
  fpSeries.applyOptions({ visible: on });
  drawings.setCarrier(on ? fpSeries : candleSeries); // (drawings on top of the candles shown)
  if (on) fpCtrl.scheduleFetch(0);
  syncControls();
  saveUrl();
}

// ------------------------------------------------------------------ bubbles + VWAP
function setSeg(seg: HTMLElement, value: string) {
  for (const b of seg.querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("active", b.dataset.v === value);
}

function baseAsset() { return meta?.symbols[state.symbol]?.unit ?? state.symbol.replace(/USDT$/, ""); }

/** From trade files on this computer: history and replay (no live, nothing asked from Binance). */
function isLocal(symbol: string = state.symbol) { return meta?.symbols[symbol]?.source === "local"; }
/** Futures tick files read in place (history and replay; the DOM and heatmap work in a replay when depth files exist). */
const isFutures = (symbol: string) => meta?.symbols[symbol]?.source === "futures";
/** Any symbol that comes from files on this computer: no live mode, no Binance. */
const fromFiles = (symbol: string = state.symbol) => isLocal(symbol) || isFutures(symbol);
const LOCAL_ONLY = "comes from files on this computer: history and replay only, no live mode";

/** Futures: a "day" is a trading session (18:00 US/Eastern to 18:00), for the session VWAP, daily CVD and day profiles. */
function useSessionFor(symbol: string) {
  const on = meta?.symbols[symbol]?.session === "et18";
  setSessionDays(on);
  document.querySelector<HTMLElement>("#vw-pop [data-v=session]")!.title =
    on ? "Resets at the start of each trading session (18:00 US/Eastern)" : "Resets every day at 00:00 UTC";
  document.querySelector<HTMLElement>("[data-v=day]")!.title =
    on ? "Back to zero at the start of each trading session (18:00 US/Eastern)" : "Back to zero at 00:00 UTC every day";
}

/** A symbol without live data (your own files): the DOM and Heatmap buttons show only when depth files make a replay book possible. */
function syncSymbolFeatures() {
  const info = meta?.symbols[els.symbol.value || state.symbol];
  const live = info?.live !== false && info?.source !== "local";
  $("dom-toggle").classList.toggle("hidden", !live && !info?.book);
  $("hm-split").classList.toggle("hidden", !live && !info?.book);
}

function applyBubbleSettings() {
  bubbles.update({ mode: state.bf, strength: state.bs, min: state.bmin, max: state.bmax, text: state.btxt });
  bubbles.setEnabled(state.bub);
  updateBubbleInfo();
}

function updateBubbleInfo() {
  const d = bubbles.lastDay();
  if (!d || !state.bub) { els.bubInfo.textContent = state.bub ? "Loading..." : "Turn on to load big trades."; return; }
  const a = baseAsset();
  const shown = bubbles.count().toLocaleString();
  const lo = bubbles.minSize();
  els.bubInfo.innerHTML =
    `Showing <b>${shown}</b> orders${replay ? " so far" : " in the loaded range"}. On ${new Date(d.t * 1000).toISOString().slice(0, 10)}` +
    `${replay ? " so far" : ""}: ${Number.isFinite(lo) ? fmtSize(lo) : "-"} ${a} or more.<br>` +
    (d.orders ? `Automatic sizes that day${replay ? " so far" : ""}: low ${fmtSize(d.thresholds.low)}, medium ${fmtSize(d.thresholds.medium)}, strong ${fmtSize(d.thresholds.strong)} ${a}.` : "") +
    (state.bf === "manual" && state.bmin < d.floor
      ? `<br>Orders under ${fmtSize(d.floor)} ${a} are not stored (only each day's biggest 0.1% are kept).` : "");
}

function applyVwapSettings() {
  vwapLayer.update({ mode: state.vwm, n: state.vwn, unit: state.vwu, bands: state.vwb });
  vwapLayer.setEnabled(state.vw);
}

/** Fetch big trades / VWAP for the loaded range when they are switched on (each cached by its inputs). */
async function loadOverlays() {
  if (!candles) return;
  if (replay) return loadReplayView(currentWindow());
  const { symbol, start, end, tf } = state;
  const rangeKey = `${symbol}|${start}|${end}`;
  try {
    if (state.bub && bigKey !== rangeKey) {
      bigKey = rangeKey;
      bubbles.setData(null);
      const big = await getBigTrades(symbol, start, end);
      if (bigKey === rangeKey && !replay) { bubbles.setData(big); updateBubbleInfo(); }
    }
    const win = vwapLayer.windowSeconds();
    const vKey = `${rangeKey}|${tf}|${state.vwm}|${win}`;
    if (state.vw && vwapKey !== vKey) {
      vwapKey = vKey;
      const d = await getVwap(symbol, start, end, tf, state.vwm, win);
      if (vwapKey === vKey && !replay) {
        vwapLayer.setData(d);
        const firstFull = d.t.find((t) => t >= d.full_from);
        els.vwInfo.textContent = state.vwm === "rolling" && d.full_from > d.t[0]
          ? `The first ${state.vwn}${state.vwu} of the loaded range are left blank: the window needs that much history. Load an earlier start date to fill it.`
          : "";
        if (firstFull === undefined) els.vwInfo.textContent = "The rolling window is longer than the loaded range.";
      }
    }
  } catch (e) {
    setStatus((e as Error).message, true);
  }
}

// ------------------------------------------------------------------ profiles
function applyProfileSettings() {
  profiles.update({
    type: state.pt, periods: state.pp as Period[], row: state.prow === "auto" ? "auto" : Number(state.prow),
    naked: state.pnp, custom: state.pc, va: state.pva,
  });
  profiles.setEnabled(state.pf);
}

function buildProfileRowOptions() {
  const info = meta.symbols[state.symbol];
  els.pfRow.innerHTML = "";
  els.pfRow.add(new Option("Auto", "auto"));
  const values = ROW_STEPS.map((m) => Number((m * info.tick).toFixed(info.precision)));
  if (state.prow !== "auto" && !values.includes(Number(state.prow))) values.push(Number(state.prow));
  for (const v of values.sort((a, b) => a - b)) els.pfRow.add(new Option(v.toFixed(info.precision), String(v)));
  els.pfRow.value = state.prow === "auto" ? "auto" : String(Number(state.prow));
  updateProfileRowLabel();
}

function updateProfileRowLabel() {
  const auto = els.pfRow.options[0];
  if (!auto || !meta) return;
  const p = meta.symbols[state.symbol].precision;
  auto.textContent = state.prow === "auto" && profiles.row > 0 ? `Auto (~${Number(profiles.row.toPrecision(3)).toFixed(Math.min(p, profiles.row >= 10 ? 0 : p))})` : "Auto";
}

// Drawing a custom profile: press the pencil, then drag across the chart.
let drawing = false;
let dragStartX: number | null = null;
const chartEl = $("chart");
const wrapEl = document.querySelector<HTMLElement>(".chart-wrap")!;

function setDrawing(on: boolean) {
  drawing = on;
  dragStartX = null;
  profiles.dragging = null;
  chart.applyOptions({ handleScroll: !on, handleScale: !on });
  wrapEl.classList.toggle("drawing", on);
  els.pfDraw.classList.toggle("drawing", on);
  els.pfDraw2.classList.toggle("drawing", on);
  if (on) setStatus("Drag across the chart to draw a profile (Esc cancels)");
  profiles.redraw();
}

function paneX(e: MouseEvent) { return e.clientX - chartEl.getBoundingClientRect().left; }

chartEl.addEventListener("mousedown", (e) => {
  if (!drawing || e.button !== 0) return;
  dragStartX = paneX(e);
  profiles.dragging = { x0: dragStartX, x1: dragStartX };
  profiles.redraw();
});
window.addEventListener("mousemove", (e) => {
  if (!drawing || dragStartX === null) return;
  profiles.dragging = { x0: dragStartX, x1: paneX(e) };
  profiles.redraw();
});
window.addEventListener("mouseup", (e) => {
  if (!drawing || dragStartX === null) return;
  const a = Math.min(dragStartX, paneX(e)), b = Math.max(dragStartX, paneX(e));
  const t0 = profiles.timeAtX(a, "start"), t1 = profiles.timeAtX(b, "end");
  setDrawing(false);
  if (t0 === null || t1 === null || t1 <= t0) return;
  state.pc = [...state.pc, [t0, t1]];
  state.pf = true;
  applyProfileSettings();
  syncControls();
  saveUrl();
  setStatus("Custom profile added");
});
window.addEventListener("keydown", (e) => { if (e.key === "Escape" && drawing) { setDrawing(false); setStatus(""); } });

// ------------------------------------------------------------------ data flow
async function ensurePrepared(symbol: string, start: string, end: string) {
  let job = await prepare(symbol, start, end);
  while (job.state === "running") {
    const overall = job.days > 0 ? (job.day_index + (job.day_progress ?? 0)) / job.days : null;
    const dayLabel = job.days > 1 ? ` (day ${Math.min(job.day_index + 1, job.days)} of ${job.days})` : "";
    showOverlay(job.message + dayLabel, job.day_progress === null && job.days <= 1 ? null : overall);
    await sleep(400);
    job = await getJob(job.id);
  }
  if (job.state === "error") throw new Error(job.message);
  emptyDays = job.empty_days ?? [];
}
/** Local data: the days of the loaded range without trades (weekend, holiday, no file), for the status line. */
let emptyDays: string[] = [];
function emptyDaysNote() {
  if (!emptyDays.length) return "";
  const short = (iso: string) => fmtDay(iso).replace(/ \d{4}$/, "");
  return ` · no trades on ${emptyDays.slice(0, 4).map(short).join(", ")}${emptyDays.length > 4 ? ` and ${emptyDays.length - 4} more days` : ""}`;
}

function toSeriesData(c: Candles): CandlestickData<UTCTimestamp>[] {
  const out = new Array(c.t.length);
  for (let i = 0; i < c.t.length; i++) {
    out[i] = { time: c.t[i] as UTCTimestamp, open: c.o[i], high: c.h[i], low: c.l[i], close: c.c[i] };
  }
  return out;
}

/** Put a full set of candles on the chart and tell every layer about it. */
function showCandles(c: Candles, all: Candles = c) {
  $("welcome").classList.add("hidden"); // (the first-start message, until something is on the chart)
  const { symbol, start, end, tf } = state;
  candles = c;
  candlesTf = tfSeconds(tf);
  applySymbolFormat();
  syncSource(); // (Load may have switched between a Binance and a local symbol)
  chart.applyOptions({ timeScale: { secondsVisible: tf.endsWith("s") } });
  candleSeries.setData(toSeriesData(c));
  fpSeries.setData(toFPBars(c));
  const tick = meta.symbols[symbol].tick;
  fpCtrl.setContext({ symbol, start, end, tf, tfSeconds: candlesTf, tick }, c.t);
  panes.setData(c);
  maLayer.setData(all, all.t.length - c.t.length);
  drawings.load(symbol);
  drawings.redraw();
  bubbles.setCandles(c.t, candlesTf);
  profiles.setContext({ symbol, start, end, tfSeconds: candlesTf, tick, precision: meta.symbols[symbol].precision }, c, all);
}

/** Load (or reload) data for the current state, then restore a visible window if given. */
async function loadView(view?: { from: number; to: number }) {
  if (replay) return loadReplayView(view);
  if (state.live) return; // live is starting: it shows the chart with the current settings when it is ready
  const { symbol, start, end, tf } = state;
  if (!start || !end) return setStatus("Choose a date range", true);
  if (end < start) return setStatus("'To' date is before 'From' date", true);

  const token = ++viewToken;
  urlSyncEnabled = false;
  els.load.disabled = true;
  setStatus("");
  try {
    const key = `${symbol}|${start}|${end}`;
    if (key !== loadedKey) await ensurePrepared(symbol, start, end);
    showOverlay(`Building ${tf} candles...`, null);
    const t0 = performance.now();
    const c = await getCandles(symbol, start, end, tf, state.cvd);
    if (token !== viewToken) return;
    showCandles(c);
    if (key !== loadedKey) { bigKey = ""; bubbles.setData(null); }
    vwapLayer.setData(null);
    vwapKey = "";
    setLoadedKey(key);
    loadFeedMarks(symbol, start, end);
    loadOverlays();
    profiles.setAfter(null);
    loadAfter(symbol, end, token);

    if (view && view.to > view.from) {
      showWindow(view);
    } else if (state.pf && state.pt === "dv") {
      // leave room on the left for the first day's delta bars
      const n = c.t.length, w = Math.max(400, chart.timeScale().width());
      const room = (n * 170) / (w - 240);
      chart.timeScale().setVisibleLogicalRange({ from: -room, to: n + (n * 60) / (w - 240) });
    } else {
      chart.timeScale().fitContent();
    }
    const ms = Math.round(performance.now() - t0);
    if (state.fp) fpCtrl.scheduleFetch(0);
    setStatus(`${symbol} · ${fmtDay(start)}${end !== start ? " → " + fmtDay(end) : ""} · ${tf} · ${c.t.length.toLocaleString()} candles${isLocal(symbol) ? emptyDaysNote() : ""}`);
    els.status.title = `${els.status.title} (shown in ${ms} ms)`;
    updateLegend(null);
  } catch (e) {
    setStatus((e as Error).message, true);
  } finally {
    if (token === viewToken) {
      hideOverlay();
      els.load.disabled = false;
      // let the chart settle before URL syncing resumes
      requestAnimationFrame(() => { urlSyncEnabled = true; saveUrl(); });
    }
  }
}

// ------------------------------------------------------------------ live
const marks = new IncompleteMarks(chart);
marks.timeToX = (t) => timeToX(t);
// futures data marks (gaps, contract steps): shown in history and replay; a replay shows only what its clock has reached
const feedMarks = new FeedMarkLayer(chart);
feedMarks.timeToX = (t) => timeToX(t);
feedMarks.until = () => (replay && !isLive(replay) ? (replay as Replay).now : Infinity);
feedMarks.attach();
let feedMarksKey = "";
/** The market after the loaded range, for the untested-POC check. Futures: the server reads its files in turns, so ask again while it says `partial`. */
function loadAfter(symbol: string, end: string, token: number, tries = 0) {
  getAfterRange(symbol, end).then((a) => {
    if (token !== viewToken || replay) return;
    profiles.setAfter(a);
    if (a.partial && tries < 60) setTimeout(() => loadAfter(symbol, end, token, tries + 1), 1000);
  }).catch(() => {});
}

/** Fetch the marks of the loaded futures range (other symbols have none). */
function loadFeedMarks(symbol: string, start: string, end: string) {
  const key = `${symbol}|${start}|${end}`;
  if (meta?.symbols[symbol]?.source !== "futures") { feedMarksKey = ""; feedMarks.set(null); return; }
  if (key === feedMarksKey) return;
  feedMarksKey = key;
  getMarks(symbol, start, end)
    .then((m) => { if (feedMarksKey === key) feedMarks.set(m); })
    .catch(() => { if (feedMarksKey === key) feedMarks.set(null); });
}
const countdowns = [candleSeries, fpSeries].map((s) => {
  const c = new Countdown(s as unknown as ISeriesApi<SeriesType, Time>);
  (s as unknown as ISeriesApi<SeriesType, Time>).attachPrimitive(c);
  return c;
});

/** x of a time (seconds) on the chart, also between and beyond the candles on it. */
function timeToX(t: number): number | null {
  if (!candles || candles.t.length === 0) return null;
  const ts = chart.timeScale(), sp = ts.options().barSpacing, c = candles.t, n = c.length;
  let l: number;
  if (t <= c[0]) l = (t - c[0]) / candlesTf;
  else if (t >= c[n - 1]) l = n - 1 + (t - c[n - 1]) / candlesTf;
  else { const i = candleIndexAt(t); l = i + Math.min(1, (t - c[i]) / candlesTf); }
  const b = Math.floor(l), x = ts.logicalToCoordinate(b as Logical);
  return x === null ? null : x + (l - b) * sp - sp / 2;
}

async function startLive(view?: { from: number; to: number }) {
  const token = ++replayOpening;
  feedMarks.set(null); // (futures marks never belong to a live chart)
  feedMarksKey = "";
  ++viewToken;
  setPicking(false);
  replay?.close();
  replay = null;
  urlSyncEnabled = false;
  els.load.disabled = true;
  els.rpBar.classList.add("hidden");
  state.rp = undefined;
  state.live = true;
  replayStarting = false;
  syncModeSwitch();
  const symbol = state.symbol = els.symbol.value || state.symbol;
  useSessionFor(symbol);
  let start = "";
  try {
    showOverlay("Connecting to Binance...", null);
    const r = new Live({
      onAdvance: () => {
        if (replay !== r || (performance.now() - updateEnd < updateCost * 1.5)) return;
        const t = performance.now();
        advanceReplay();
        updateEnd = performance.now();
        updateCost = updateEnd - t;
      },
      onStatus: (s) => { if (replay === r) showLiveStatus(s); },
      onRebuilt: async () => {
        if (replay !== r) return;
        const big = await historyBig(symbol, start, r.base); // (an archive may have arrived: history grew)
        if (replay !== r) return;
        attachEngine(big);
        await loadReplayView(currentWindow(), false, true);
      },
      onError: (msg) => setStatus(msg, true),
      onFailure: (what, err) => { if (replay === r) recoverLive(what, err); },
    });
    r.onTrades((t) => { if (replay === r && !els.domPanel.classList.contains("hidden")) ladder.trades(t); });
    await r.open(symbol, state.ld, (msg, f) => showOverlay(msg, f));
    if (token !== replayOpening) { r.close(); return; }
    const plan = r.plan;
    start = plan.start;
    state.start = start;
    state.end = isoDay(plan.today / 1000);
    syncControls();
    // the archived days must be prepared like any history range
    const archived = plan.days.filter((d) => d.archived);
    if (archived.length) await ensurePrepared(symbol, archived[0].day, archived[archived.length - 1].day);
    if (token !== replayOpening) { r.close(); return; }
    const big = await historyBig(symbol, start, r.base);
    if (token !== replayOpening) { r.close(); return; }
    replay = r;
    setLoadedKey(`${symbol}|${start}|${state.end}|live`);
    candleView = null;
    attachEngine(big);
    els.lvBar.classList.remove("hidden");
    els.lvDays.value = String(state.ld);
    els.lvFill.value = state.lfh === null ? "all" : String(state.lfh);
    await setLiveFill(symbol, state.lfh).catch(() => null);
    await loadReplayView(view, true);
    marks.attach();
    showLiveStatus(r.status!);
  } catch (e) {
    if (token !== replayOpening) return;
    state.live = false;
    // say why in the live bar (it stays up), and show history behind it
    const msg = (e as Error).message;
    setStatus(msg, true);
    els.lvBar.classList.remove("hidden");
    els.lvState.className = "lv-state off";
    els.lvStateText.textContent = "Live not available";
    els.lvFillGroup.classList.remove("hidden");
    els.lvComplete.classList.add("hidden");
    els.lvDays.value = String(state.ld);
    els.lvFill.value = state.lfh === null ? "all" : String(state.lfh);
    els.lvDelay.textContent = els.lvClock.textContent = els.lvFillText.textContent = "";
    els.lvProgress.style.width = "0%";
    els.lvNotice.textContent = msg;
    els.lvNotice.classList.add("bad");
    state.end = lastArchiveDay();
    if (!state.start || state.start > state.end) state.start = state.end;
    syncControls();
    hideOverlay();
    loadView();
  } finally {
    if (token === replayOpening) {
      hideOverlay();
      els.load.disabled = false;
      syncReplay();
      requestAnimationFrame(() => { urlSyncEnabled = true; saveUrl(); });
    }
  }
}

const fmtMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const fmtDur = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.max(1, Math.round(s / 60))} min`);

function showLiveStatus(s: LiveStatus) {
  const r = replay;
  if (!isLive(r)) return;
  const on = s.connected && !s.error;
  els.lvState.className = `lv-state ${s.error ? "off" : on ? "on" : "wait"}`;
  els.lvStateText.textContent = s.error ? "Not connected" : on ? `Live · ${state.symbol}` : "Reconnecting";
  els.lvDelay.textContent = s.delay !== null && on ? `delay ${fmtMs(Math.max(0, s.delay))}` : "";
  const f = s.fill;
  const done = f.total ? Math.min(1, (f.done ?? f.total - f.left) / f.total) : 1;
  els.lvProgress.style.width = `${(done * 100).toFixed(1)}%`;
  const hrs = (ms: number) => (ms / 3600000).toFixed(ms < 36000000 ? 1 : 0);
  els.lvFillText.textContent = f.left > 0
    ? `${hrs(f.done ?? 0)} of ${hrs(f.total)} h${f.speed > 0 ? ` · ${fmtSpeed(f.speed)}` : ""}`
    : r.minutesOnly().length ? "older time not filled" : "";
  fillDetails(s);
  els.lvNotice.textContent = s.error ?? (Date.now() < recoveryNote.until ? recoveryNote.text : s.notice ?? "");
  els.lvNotice.classList.toggle("bad", !!s.error);
  marks.ranges = r.minutesOnly();
  // everything since the newest archive is here: the filling controls make way for a check mark
  const complete = !s.error && f.left === 0 && marks.ranges.length === 0;
  els.lvFillGroup.classList.toggle("hidden", complete);
  els.lvComplete.classList.toggle("hidden", !complete);
  marks.label = "Striped area: only 1-minute candles so far. Footprints, big trades, profiles, VWAP bands and CVD wicks are incomplete here (being filled in)";
  if (complete) { els.lvPanel.classList.add("hidden"); els.lvFillInfo.classList.remove("pinned"); }
  marks.shortLabel = "Striped: 1-minute candles only, still filling";
  els.lvStripes.classList.toggle("hidden", !marks.ranges.length);
  marks.redraw();
}

const fmtSpeed = (x: number) => `${x >= 10 ? Math.round(x) : x.toFixed(1)}× real time`;
const fmtSoon = (s: number) => (s < 60 ? `${Math.max(1, Math.round(s))} s` : fmtDur(s));
const hhmm = (ms: number) => wallIsoMs(ms).slice(11, 16);

/** The filling panel (hover or click the fill line): what is being fetched, how far, how fast, the last hour. */
function fillDetails(s: LiveStatus) {
  const f = s.fill, rows: [string, string][] = [];
  const dur = (ms: number) => fmtDur(ms / 1000);
  if (f.left > 0) {
    if (f.task) rows.push(["Fetching now", `${hhmm(f.task[0])}–${hhmm(f.task[1])} ${zoneName()} · ${Math.round((f.piece ?? 0) * 100)}%`]);
    rows.push(["Done", `${dur(f.done ?? 0)} of ${dur(f.total)} (${Math.round(((f.done ?? 0) / Math.max(1, f.total)) * 100)}%)`]);
    rows.push(["Speed", f.speed > 0 ? `${fmtSpeed(f.speed)} (1 hour of trading in ${fmtSoon(3600 / f.speed)})` : "measuring..."]);
    rows.push(["Time left", f.eta ? `about ${fmtSoon(f.eta)}` : "measuring..."]);
  } else {
    rows.push(["Filled", f.total ? `${dur(f.total)} (Fill last: ${f.hours === null ? "whole gap" : `${f.hours} h`})` : "nothing to fill"]);
  }
  const lh = f.last_hour;
  rows.push(["Last hour's footprints", !lh ? "–" : lh.missing === 0 ? "ready" : lh.eta ? `in about ${fmtSoon(lh.eta)}` : "waiting"]);
  rows.push(["Requests", `${s.weight.used.toLocaleString()} of ${s.weight.limit.toLocaleString()} this minute (Binance's count, other programs included)${s.weight.paused > 0 ? ` · paused ${Math.ceil(s.weight.paused)} s` : ""}`]);
  if (s.notice) rows.push(["Note", s.notice]);
  els.lvPanelGrid.innerHTML = rows.map(([k, v]) => `<span>${k}</span><b>${v.replace(/</g, "&lt;")}</b>`).join("");
}

/** Four times a second: Binance clock, countdown to the candle close, "Latest" button. */
function tickLive() {
  const r = replay;
  if (!isLive(r) || !candles || !candles.t.length) return;
  const now = r.binanceNow();
  els.lvClock.textContent = wallIsoMs(now).slice(11, 19);
  const today = new Date(now).toISOString().slice(0, 10);
  if (today > state.end && r.now * 1000 >= Date.parse(today)) { state.end = today; els.end.value = today; syncDateButtons(); } // past midnight
  const n = candles.t.length, close = (candles.t[n - 1] + candlesTf) * 1000, left = Math.max(0, close - now);
  const sec = Math.ceil(left / 1000);
  const text = candlesTf >= 3600 ? `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`
    : `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
  for (const c of countdowns) {
    c.text = text; c.price = candles.c[n - 1]; c.up = candles.c[n - 1] >= candles.o[n - 1];
    c.requestUpdate();
  }
  const lr = chart.timeScale().getVisibleLogicalRange();
  els.lvLatest.classList.toggle("hidden", !lr || lr.to >= n - 1);
}

/** The newest day whose archive is normally out (they appear around 07:00-08:30 UTC). */
function lastArchiveDay() {
  const last = meta?.symbols[els.symbol.value || state.symbol]?.last_day; // (futures: the newest day in the data folder)
  if (last) return last;
  const now = Date.now() / 1000;
  return isoDay(Math.floor(now / 86400) * 86400 - (now % 86400 < 9 * 3600 ? 2 : 1) * 86400);
}

// ------------------------------------------------------------------ drawing tools
/** Time (UTC seconds) at x on the chart: the inverse of timeToX, also between and beyond the candles. */
function xToTime(x: number): number | null {
  if (!candles || !candles.t.length) return null;
  // (coordinateToLogical gives whole candles: add how far x is past that candle's centre)
  const ts = chart.timeScale(), li = ts.coordinateToLogical(x);
  if (li === null) return null;
  const xc = ts.logicalToCoordinate(li), sp = ts.options().barSpacing;
  const l0 = xc === null ? li : li + (x - xc) / sp;
  const l = l0 + 0.5, c = candles.t, n = c.length, b = Math.floor(l);
  if (b < 0) return c[0] + l * candlesTf;
  if (b >= n - 1) return c[n - 1] + (l - (n - 1)) * candlesTf;
  return c[b] + (l - b) * Math.min(candlesTf, c[b + 1] - c[b]);
}

const drawings = new Drawings(chart, wrapEl, {
  x: (t) => timeToX(t),
  y: (p) => candleSeries.priceToCoordinate(p),
  t: (x) => xToTime(x),
  p: (y) => candleSeries.coordinateToPrice(y),
  candleAt: (t) => {
    // the candle whose span holds t (xToTime: a candle's box runs from its open time to the next candle)
    if (!candles || !candles.t.length) return null;
    const c = candles, n = c.t.length;
    let lo = 0, hi = n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (c.t[m] <= t) lo = m; else hi = m - 1; }
    const len = lo + 1 < n ? Math.min(candlesTf, c.t[lo + 1] - c.t[lo]) : candlesTf;
    return [c.t[lo], c.o[lo], c.h[lo], c.l[lo], c.c[lo], len];
  },
  paneHeight: () => chart.panes()[0]?.getHeight() ?? 0,
  symbol: () => state.symbol,
  tick: () => meta?.symbols[state.symbol]?.tick ?? 0.01,
  stats: (t0, t1) => {
    // (a replay keeps only the newest bars on the chart: count all it has played)
    const c = replay && candleView ? candleView.out : candles;
    if (!c || !c.t.length) return null;
    let lo = 0, hi = c.t.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (c.t[m] <= t0) lo = m; else hi = m - 1; }
    if (c.t[lo] + candlesTf <= t0) lo++; // (t0 lies in a gap after that candle)
    const out = { bars: 0, volume: 0, delta: 0 };
    for (let i = lo; i < c.t.length && c.t[i] <= t1; i++) { out.bars++; out.volume += c.v[i]; out.delta += c.bv[i] - c.sv[i]; }
    return out;
  },
  money: (points, qty) => {
    const v = points * qty * (meta?.symbols[state.symbol]?.point_value ?? 1);
    const text = v.toLocaleString("en-US", { maximumFractionDigits: v >= 100 ? 0 : 2 });
    return fromFiles() ? `$${text}` : `${text} USDT`;
  },
});
drawings.fmt = (p) => p.toFixed(meta?.symbols[state.symbol]?.precision ?? 2);
let undoTimer: number | undefined;
function syncDrawBar() {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#draw-bar [data-tool]")) b.classList.toggle("active", b.dataset.tool === drawings.tool);
  $("draw-magnet").classList.toggle("active", drawings.magnet);
  $("draw-undo").classList.toggle("hidden", !drawings.canUndo());
}
drawings.onChange = syncDrawBar;

// ------------------------------------------------------------------ order book ladder (DOM)
const ladder = new Ladder(els.domPanel);
let domSymbol = "";

/** The book a ladder in a replay shows (futures with depth files), for the replay it was made for. */
let histBook: { feed: BookFeed; r: Replay; hmAt: number } | null = null;

function closeHistBook() {
  histBook?.feed.close();
  histBook = null;
}

/** Where the ladder can run: live mode (Binance's book), or a replay of a symbol with depth files. */
function domMode(): "live" | "replay" | null {
  const r = replay;
  if (!r || !r.engine) return null;
  if (isLive(r)) return "live";
  return meta?.symbols[state.symbol]?.book ? "replay" : null;
}

/** The replay moved: the book as of now, and the last price. */
function stepBook(r: Replay) {
  if (!histBook || histBook.r !== r) return;
  histBook.feed.update(r.now);
  stepHeat();
  const e = r.engine, n = e.c.len;
  ladder.setLast(n ? e.c.a[n - 1] : NaN);
}

/** The heatmap takes in every second the replay has played since last time (the book of each second, from the stored rows). */
function stepHeat() {
  const h = histBook;
  if (!h || !heatmap.enabled) return;
  const t = Math.floor(h.r.now) - 1;
  if (t < h.hmAt || t - h.hmAt > 900) h.hmAt = t - 1; // (went back, or a long jump ahead: from here)
  h.hmAt = h.feed.eachSecond(h.hmAt, t, (b, sec) => heatmap.push(b, sec));
  heatmap.redraw();
}

/** Show the ladder when it is switched on and it can run (live mode, or a replay with depth files). */
function syncDom() {
  const r = replay, mode = domMode(), live = mode === "live", avail = mode !== null;
  const hasBook = !!meta?.symbols[state.symbol]?.book;
  els.domToggle.classList.toggle("off", !avail);
  $("hm-split").classList.toggle("off", !avail);
  els.domToggle.classList.toggle("active", state.dom && avail);
  els.domToggle.classList.toggle("unavailable", !avail);
  els.domToggle.title = avail ? "Order book ladder (DOM): resting orders, trades and volume per price"
    : hasBook ? "Order book ladder (DOM): in a replay (press Replay and start somewhere)"
    : "Order book ladder (DOM): live mode only. Binance does not provide order book history for free.";
  const on = state.dom && avail;
  els.domPanel.classList.toggle("hidden", !on);
  syncHeatmapButton(avail);
  const m = meta?.symbols[state.symbol];
  const hmOn = state.hm && avail && !!m;
  if (!on) ladder.detach();
  if (!((on || hmOn) && mode === "replay") || (histBook && histBook.r !== r)) closeHistBook();
  if (!on && !hmOn) {
    heatmap.detach();
    if (isLive(r)) r.followBook(false);
    return;
  }
  if (!m) return;
  const g = groupings(state.symbol, m.tick);
  let book: OrderBook;
  if (mode === "live") {
    book = (r as Live).followBook(true)!;
    heatmap.enabled = hmOn;
    heatmap.attach(book, g.def, book.dp); // (the same book: keeps what it has)
    heatmap.redraw();
  } else {
    const rp = r as Replay;
    if (!histBook) {
      const feed = new BookFeed(state.symbol, rp.engine.dp, rp.engine.dq);
      feed.onLoaded = () => stepHeat();
      histBook = { feed, r: rp, hmAt: Math.floor(rp.now) - 2 };
    }
    book = histBook.feed.book;
    heatmap.enabled = hmOn;
    heatmap.attach(book, g.def, book.dp, true); // (a new replay: a new book, so it starts empty)
    heatmap.redraw();
    stepBook(rp);
  }
  if (!on) return;
  if (domSymbol !== state.symbol) {
    if (domSymbol) state.dg = undefined; // another symbol: its own default grouping
    domSymbol = state.symbol;
    els.domGroup.innerHTML = "";
    for (const v of g.list) els.domGroup.add(new Option(String(v), String(v)));
  }
  const group = state.dg !== undefined && g.list.includes(state.dg) ? state.dg : g.def;
  els.domGroup.value = String(group);
  els.domWindow.value = String(state.dw);
  ladder.group = group;
  ladder.window = state.dw;
  if (ladder.feed?.book !== book) ladder.attach({ book, engine: () => r!.engine, tick: m.tick, precision: m.precision });
}

// ------------------------------------------------------------------ liquidity heatmap (live, or a replay with depth files)
const heatmap = new Heatmap(chart, {
  t: (x) => xToTime(x),
  x: (t) => timeToX(t),
  p: (y) => candleSeries.coordinateToPrice(y),
});

function syncHeatmapButton(avail: boolean) {
  const live = isLive(replay);
  els.hmToggle.classList.toggle("active", state.hm && avail);
  els.hmToggle.classList.toggle("unavailable", !avail);
  els.hmToggle.title = live ? "Liquidity heatmap (beta): resting orders over time, since live started"
    : avail ? "Liquidity heatmap (beta): resting orders over time, from where the replay started"
    : meta?.symbols[state.symbol]?.book ? "Liquidity heatmap (beta): in a replay (press Replay and start somewhere)"
    : "Liquidity heatmap (beta): live mode only. Binance does not provide order book history for free.";
  heatmap.liquidity = state.hlc;
  heatmap.top = state.htc;
  els.hmLc.value = String(state.hlc); $("hm-lc-v").textContent = String(state.hlc);
  els.hmTc.value = String(state.htc); $("hm-tc-v").textContent = String(state.htc);
}

function heatmapInfo() {
  const s = heatmap.stats();
  $("hm-info").textContent = s.since === null ? "Not running (press Live, or play a replay)."
    : `Since ${new Date(s.since * 1000).toISOString().slice(11, 16)} UTC, one column per ${s.period} s, ${(s.bytes / 1048576).toFixed(1)} MB.`;
}

// ------------------------------------------------------------------ text size
/** All text together: the page (CSS), the chart's axes and the text drawn on the chart. */
function applyTextSize(size: TextSize) {
  setTextSize(size);
  chart.applyOptions({
    layout: { fontSize: Math.round(11 * ui.ts) },
    // (the legend at the top grows with the text: keep the candles clear of it)
    rightPriceScale: { minimumWidth: Math.round(72 * ui.ts) }, // (room for the legend: see withRoom)
  });
  for (const p of chart.panes().slice(1)) p.priceScale("right").applyOptions({ minimumWidth: Math.round(72 * ui.ts) });
  fpCtrl.redraw();
  profiles.redraw();
  bubbles.refresh();
  marks.redraw();
  ladder.invalidate();
  drawings.redraw();
  heatmap.redraw();
  window.dispatchEvent(new Event("resize")); // (labels laid out from element sizes)
}
applyTextSize(loadTextSize());

// ------------------------------------------------------------------ when something fails
/**
 * Nothing may fail silently. A failure is said in plain words (status line, and the live bar while live), written to
 * the server's log file (data/client_errors.log) and, where possible, repaired: live mode starts over with the same
 * view; a broken chart reloads its data. If the same keeps failing (3 times in 5 minutes) it stops and says so.
 */
let recoveryNote = { text: "", until: 0 };
const recoveries: number[] = [];
const describe = (err: unknown) => (err instanceof Error ? err.message : String(err ?? "unknown error"));

function logProblem(what: string, err: unknown) {
  console.error(what, err);
  fetch("/api/client_error", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ what, message: describe(err), stack: (err as Error)?.stack ?? "", view: location.search }),
  }).catch(() => {});
}

function tooOften() {
  const now = Date.now();
  while (recoveries.length && now - recoveries[0] > 300000) recoveries.shift();
  if (recoveries.length >= 3) return true;
  recoveries.push(now);
  return false;
}

/** Live mode could not go on: say what failed and start live over (same symbol, days and view). */
function recoverLive(what: string, err: unknown) {
  logProblem(what, err);
  const text = `${what} failed (${describe(err)}).`;
  if (tooOften()) {
    exitReplay(false);
    setStatus(`${text} This keeps happening, so live mode stopped. Press Live to try again.`, true);
    return;
  }
  recoveryNote = { text: `${text} Live data was reloaded, nothing is missing.`, until: Date.now() + 60000 };
  setStatus(`${text} Reloading live data...`, true);
  startLive(currentWindow() ?? undefined);
}

/** A failure outside live mode (or anywhere, caught by the browser): say it, and reload the chart's data once. */
let lastProblemAt = 0;
function reportProblem(what: string, err: unknown) {
  if (isLive(replay)) return recoverLive(what, err);
  logProblem(what, err);
  const text = `${what} failed (${describe(err)}).`;
  if (Date.now() - lastProblemAt < 5000 || tooOften()) { setStatus(text, true); return; }
  lastProblemAt = Date.now();
  setStatus(`${text} Reloading the chart...`, true);
  const w = currentWindow();
  setTimeout(() => { (replay ? loadReplayView(w) : loadView(w)).catch(() => {}); }, 300);
}

window.addEventListener("error", (e) => { if (e.error || e.message) reportProblem("Drawing the chart", e.error ?? e.message); });
window.addEventListener("unhandledrejection", (e) => reportProblem("Updating the chart", e.reason));

// ------------------------------------------------------------------ bar replay
const isoDay = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** Start (or restart) a replay at UTC second t0. */
/** A replay is being opened (it may be fetching today's missing trades for minutes): leaving counts as leaving it. */
let replayStarting = false;

async function startReplay(t0: number, view?: { from: number; to: number }) {
  const token = ++replayOpening;
  replayStarting = true;
  ++viewToken; // a normal load still under way must not draw over the replay
  setPicking(false);
  // what to come back to: the view as it is now, when the start is picked (no replay running yet)
  if (beforeReplay && (!replay || isLive(replay))) beforeReplay = snapshotBefore();
  if (isLive(replay)) { leaveLiveUi(); state.live = false; }
  replay?.close();
  replay = null;
  urlSyncEnabled = false;
  els.load.disabled = true;
  t0 = Math.floor(t0);
  const day = isoDay(t0);
  if (day < state.start || day > state.end) { state.start = state.end = day; syncControls(); }
  try {
    const { symbol, start, end } = state;
    showOverlay("Preparing replay...", null);
    const plan = await prepareRecent(symbol, start, end, token);
    if (token !== replayOpening) return;
    const r = new Replay({
      onAdvance: () => {
        // if an update was slow, the next one waits a little: scrolling and zooming come first
        if (replay !== r || (r.playing && performance.now() - updateEnd < updateCost * 1.5)) return;
        const t = performance.now();
        advanceReplay();
        stepBook(r);
        updateEnd = performance.now();
        updateCost = updateEnd - t;
      },
      onState: () => { if (replay === r) syncReplay(); },
      onError: (msg) => setStatus(msg, true),
    });
    r.speed = state.rs;
    await r.open(symbol, start, end, t0, (f) => showOverlay(`Loading replay data for ${day}...`, f), plan ?? undefined);
    if (token !== replayOpening) { r.close(); return; }
    const big = await historyBig(symbol, start, r.base);
    if (token !== replayOpening) { r.close(); return; }
    replay = r;
    state.rp = t0;
    state.live = false;
    setLoadedKey(`${symbol}|${start}|${end}`);
    loadFeedMarks(symbol, start, end);
    candleView = null;
    attachEngine(big);
    els.rpBar.classList.remove("hidden");
    await loadReplayView(view, true);
    replayWindow = currentWindow();
  } catch (e) {
    if (token !== replayOpening) return;
    state.rp = undefined;
    if ((e as Error).message === REPLAY_CANCELLED) {
      // as if Replay had never been pressed (live comes back if that is where it started)
      hideOverlay();
      els.load.disabled = false;
      exitReplay();
      setStatus("Replay cancelled");
      return;
    }
    setStatus((e as Error).message, true);
  } finally {
    if (token === replayOpening) {
      replayStarting = false;
      hideOverlay();
      els.load.disabled = false;
      syncReplay();
      requestAnimationFrame(() => { urlSyncEnabled = true; saveUrl(); });
    }
  }
}

/**
 * Days of a replay range: archives are prepared as usual; days without an archive yet (today) come from the trades
 * live mode saved, and whatever is missing is fetched from Binance first (with progress, can be cancelled).
 * Returns null when every day has an archive.
 */
const REPLAY_CANCELLED = "Replay cancelled";

async function prepareRecent(symbol: string, start: string, end: string, token: number): Promise<ReplayPlan | null> {
  if (isFutures(symbol)) { await ensurePrepared(symbol, start, end); return null; } // (no live trades to add)
  const yesterday = isoDay(Math.floor(Date.now() / 86400000) * 86400 - 86400);
  if (end < yesterday || isLocal(symbol)) { await ensurePrepared(symbol, start, end); return null; }
  showOverlay("Connecting to Binance...", null);
  let plan = await prepareReplay(symbol, start, end);
  const archived = plan.days.filter((d) => d.kind !== "live");
  if (archived.length) await ensurePrepared(symbol, archived[0].day, archived[archived.length - 1].day);
  if (plan.live_from === null) return null;
  let cancelled = false;
  while (plan.left > 0) {
    if (cancelled || token !== replayOpening) {
      cancelReplayFill(symbol).catch(() => {});
      throw new Error(REPLAY_CANCELLED);
    }
    if (plan.error) throw new Error(plan.error);
    const left = plan.left / 1000, eta = plan.rate > 0 ? ` · about ${fmtDur(left / plan.rate)}` : "";
    showOverlay(`Fetching today's missing trades from Binance (${fmtDur(left)} of trading left${eta})${plan.notice ? `. ${plan.notice}` : ""}`,
      plan.total ? 1 - plan.left / plan.total : null, () => { cancelled = true; });
    await sleep(1000);
    plan = await prepareReplay(symbol, start, end);
  }
  return plan;
}

/** Replay caught up with the present: carry on live with the same range and view. */
function replayToLive() {
  const r = replay;
  if (!r || isLive(r)) return;
  const today = Math.floor(Date.now() / 86400000) * 86400;
  state.ld = Math.max(0, Math.round((today - Date.parse(state.start + "T00:00:00Z") / 1000) / 86400));
  const w = currentWindow();
  beforeReplay = null;
  startLive(w ?? undefined);
}

let replayHistory: Parameters<typeof bubbles.setLive>[1] = null;

/** Big trades of the finished days before the engine's base. */
async function historyBig(symbol: string, start: string, base: number) {
  const histEnd = isoDay(base - 86400);
  return histEnd < start ? null : getBigTrades(symbol, start, histEnd);
}

function attachEngine(big: typeof replayHistory) {
  replayHistory = big;
  const e = replay!.engine;
  bubbles.setLive(e, big);
  fpCtrl.setLive(e);
  profiles.setLive(e);
}

/** Candles + VWAP of the current timeframe: finished days from the server, the rest from the engine. */
/** `rethrow`: a failure goes to the caller (live mode starts over) instead of only into the status line. */
async function loadReplayView(view?: { from: number; to: number }, fresh = false, rethrow = false) {
  const r = replay!;
  const token = ++viewToken;
  const { symbol, start, tf, cvd } = state;
  const sec = tfSeconds(tf), histEnd = isoDay(r.engine.base - 86400), none = histEnd < start;
  const mode = state.vwm, win = vwapLayer.windowSeconds();
  urlSyncEnabled = false;
  r.hold++; // the clock waits, so nothing is missed while this loads
  try {
    const t0 = performance.now();
    const startS = Date.parse(start + "T00:00:00Z") / 1000;
    const [c, v, sums] = await Promise.all([
      none ? emptyCandles() : getCandles(symbol, start, histEnd, tf, cvd),
      !state.vw ? null : none ? { t: [], vwap: [], sd: [], full_from: startS + (mode === "rolling" ? win : 0) } as VwapData
        : getVwap(symbol, start, histEnd, tf, mode, win),
      // (futures: a session that began before the base, 22:00/23:00 UTC the evening before, needs that part's sums too)
      state.vw && !none && mode === "rolling" ? rollingHistory(symbol, start, r, win)
        : state.vw && !none && mode === "session" && sessionDays() ? rollingHistory(symbol, start, r, r.engine.base - dayStartOf(r.engine.base - 1) + 1) : null,
    ]);
    if (token !== viewToken || replay !== r) return;
    const hist = c.t.length;
    candleView = new CandleView(r.engine, sec, cvd, c);
    candleView.update();
    vwapView = v ? new VwapView(r.engine, sec, mode, win, v, sums) : null;
    vwapView?.update(candleView.out.t, hist);
    const all = candleView.out.t;
    let want = all.length - BARS_KEPT;
    if (view) { // the bars the view needs
      let k = 0;
      while (k < all.length && all[k] < view.from) k++;
      want = Math.min(want, k - 600);
    }
    showBars(want);
    vwapKey = "";
    els.vwInfo.textContent = "";
    bubbles.refresh();
    if (view && view.to > view.from) showWindow(view);
    else if (fresh) {
      const n = candles!.t.length;
      chart.timeScale().setVisibleLogicalRange({ from: n - 130, to: n + 20 });
    }
    if (state.fp) fpCtrl.scheduleFetch(0);
    setStatus(`${isLive(r) ? "Live" : "Replay"} · ${symbol} · ${tf}`);
    els.status.title = `${els.status.title} (shown in ${Math.round(performance.now() - t0)} ms)`;
    updateBubbleInfo();
    updateLegend(lastCrosshair);
  } catch (e) {
    if (rethrow) throw e;
    reportProblem(isLive(r) ? "Showing the live chart" : "Showing the replay", e);
  } finally {
    r.hold--;
    if (token === viewToken) requestAnimationFrame(() => { urlSyncEnabled = true; saveUrl(); });
  }
}

/** Per-second VWAP sums of the finished days a rolling window reaches back into. */
async function rollingHistory(symbol: string, start: string, r: Replay | Live, win: number): Promise<VwapHistory | null> {
  if (Number.isNaN(r.engine.pRef)) { // replay starts at midnight, no trade seen yet: centre the sums on the previous close
    r.engine.pRef = (await getCandles(symbol, start, isoDay(r.engine.base - 86400), "1d", "none")).c.at(-1)
      ?? (await getCandles(symbol, start, state.end, "1d", "none")).o[0]; // (local data: no day before it, the first price)
  }
  const ref = r.engine.pRef, base = r.engine.base;
  const days: string[] = [];
  for (let d = Math.floor((base - win - 1) / 86400) * 86400; d < base; d += 86400) if (isoDay(d) >= start) days.push(isoDay(d));
  const parts = await Promise.all(days.map((d) => getVwapSeconds(symbol, d, ref)));
  const n = parts.reduce((x, a) => x + a.length / 4, 0);
  const out = { ts: new Float64Array(n), v: new Float64Array(n), pv: new Float64Array(n), pv2: new Float64Array(n) };
  let k = 0, V = 0, P = 0, Q = 0;
  for (const a of parts) {
    const m = a.length / 4;
    for (let i = 0; i < m; i++, k++) {
      out.ts[k] = a[i];
      out.v[k] = V += a[m + i];
      out.pv[k] = P += a[2 * m + i];
      out.pv2[k] = Q += a[3 * m + i];
    }
  }
  return out;
}

const MAX_CELLS = 15_000_000; // about five busy days in memory, then finished days go back to the server

/** Put the bars from index `from` on onto the chart. */
function showBars(from: number) {
  const all = candleView!.out, v = vwapView?.out ?? null;
  barOffset = Math.max(0, from);
  const part = Object.fromEntries(Object.entries(all).map(([k, a]) => [k, (a as number[]).slice(barOffset)])) as unknown as Candles;
  showCandles(part, all);
  chartVwap = v && { t: v.t.slice(barOffset), vwap: v.vwap.slice(barOffset), sd: v.sd.slice(barOffset), full_from: v.full_from };
  vwapLayer.setData(chartVwap);
  shownBars = all.t.length;
}

/** Scrolled or zoomed to the left end of the bars on the chart: bring older ones back. Far from it: let go of many. */
function adjustBars() {
  if (!replay || !candleView || !candles) return;
  const lr = chart.timeScale().getVisibleLogicalRange();
  if (!lr) return;
  let to = barOffset;
  if (barOffset > 0 && lr.from < 150) to = Math.max(0, Math.floor(barOffset + Math.min(0, lr.from) - Math.max(1500, lr.to - lr.from)));
  else if (candles.t.length > BARS_MAX && lr.from > BARS_MAX - BARS_KEPT + 600) to = barOffset + Math.floor(Math.min(lr.from - 1200, candles.t.length - BARS_KEPT));
  if (to === barOffset) return;
  const shift = barOffset - to;
  showBars(to);
  chart.timeScale().setVisibleLogicalRange({ from: lr.from + shift, to: lr.to + shift });
}

/** The engine took in new data: update every feature on the chart. */
function advanceReplay() {
  const r = replay!, view = candleView;
  if (!view) return;
  const first = view.update();
  const c = view.out, n = c.t.length, from = Math.max(0, Math.min(first < 0 ? n - 1 : first, shownBars - 1));
  vwapView?.update(c.t, from);
  if (n === 0) { syncClock(); return; }
  // (the library does hover work on every single update, so from a few bars on one replacement is cheaper)
  if (shownBars === 0 || n - from > 3) {
    const lr = chart.timeScale().getVisibleLogicalRange(), old = shownBars;
    const last = old - barOffset - 1, follow = lr && old && lr.from <= last && lr.to >= last; // latest bar in view: keep following it
    showBars(shownBars === 0 ? n - BARS_KEPT : barOffset);
    if (lr && old) {
      const d = follow ? n - old : 0;
      chart.timeScale().setVisibleLogicalRange({ from: lr.from + d, to: lr.to + d });
    }
  } else {
    const part = candles as unknown as Record<string, number[]>;
    for (const [k, a] of Object.entries(c) as [string, number[]][]) for (let i = from; i < n; i++) part[k][i - barOffset] = a[i];
    for (let i = from; i < n; i++) {
      const bar = { time: c.t[i] as UTCTimestamp, open: c.o[i], high: c.h[i], low: c.l[i], close: c.c[i] };
      candleSeries.update(bar); // also while hidden: other layers read their price scale from it
      fpSeries.update(bar);
    }
    panes.updateFrom(from - barOffset);
    maLayer.updateFrom(c, from, barOffset);
    if (vwapView && chartVwap) {
      for (let i = from; i < n; i++) {
        chartVwap.t[i - barOffset] = vwapView.out.t[i];
        chartVwap.vwap[i - barOffset] = vwapView.out.vwap[i];
        chartVwap.sd[i - barOffset] = vwapView.out.sd[i];
      }
      vwapLayer.updateFrom(from - barOffset);
    }
  }
  shownBars = n;
  adjustBars();
  bubbles.refresh();
  queueLegend();
  syncClock();
  if (!els.bubInfo.closest(".popover")!.classList.contains("hidden")) updateBubbleInfo();

  const today = Math.floor((r.engine.now - 1) / 86400) * 86400;
  if (r.engine.cellCount > MAX_CELLS && today > r.engine.base) {
    view.dropped(r.engine.dropBefore(today));
    fpCtrl.setLive(r.engine);
    profiles.setLive(r.engine);
    loadReplayView(currentWindow());
  }
}

async function resetReplay() {
  const r = replay;
  if (!r) return;
  r.hold++;
  candleView = null;
  await r.reset();
  r.hold--;
  if (replay !== r) return;
  attachEngine(replayHistory);
  await loadReplayView(replayWindow, true);
  syncReplay();
}

/** What was on screen when Replay was pressed: leaving the replay brings exactly that back. */
interface BeforeReplay { live: boolean; ld: number; lfh: number | null; start: string; end: string; tf: string; view?: { from: number; to: number } }
let beforeReplay: BeforeReplay | null = null;

/** Replay button: remember the current view and wait for a candle to be clicked. Nothing else changes yet. */
function snapshotBefore(): BeforeReplay {
  return { live: isLive(replay), ld: state.ld, lfh: state.lfh, start: state.start, end: state.end, tf: state.tf, view: currentWindow() };
}

function openReplayPicker() {
  beforeReplay = snapshotBefore();
  els.rpBar.classList.remove("hidden");
  const w = currentWindow();
  if (w && !els.rpStart.value) els.rpStart.value = fmtStamp(Math.floor((w.from + w.to) / 120) * 60);
  setPicking(true);
  syncReplay();
}

/** Esc / Exit before a start was picked: as if Replay had never been pressed. */
function cancelReplayPicker() {
  setPicking(false);
  setStatus("");
  els.rpBar.classList.add("hidden");
  beforeReplay = null;
  syncReplay();
}

/** Live mode's own bar and marks go away (live data stops). */
function leaveLiveUi() {
  els.lvBar.classList.add("hidden");
  els.lvLatest.classList.add("hidden");
  marks.ranges = [];
  marks.redraw();
  for (const c of countdowns) { c.text = ""; c.requestUpdate(); }
}

function exitReplay(reload = true) {
  ++replayOpening;
  if (replayStarting) { replayStarting = false; hideOverlay(); els.load.disabled = false; } // (left while still opening)
  const wasLive = isLive(replay);
  const before = wasLive ? null : beforeReplay;
  beforeReplay = null;
  const livePlan = wasLive ? (replay as Live).plan : null;
  replay?.close();
  replay = null;
  candleView = null;
  vwapView = null;
  state.rp = undefined;
  if (before) {
    // back to exactly what was there before Replay was pressed
    Object.assign(state, { start: before.start, end: before.end, tf: before.tf, ld: before.ld, lfh: before.lfh });
  } else if (wasLive) {
    // back to history: the range ends with the newest archived day
    const archived = livePlan?.days.filter((d) => d.archived).map((d) => d.day) ?? [];
    state.end = archived.at(-1) ?? lastArchiveDay();
    if (state.start > state.end) state.start = state.end;
  } else if (state.end > lastArchiveDay()) {
    // a replay of today: history only has finished days with an archive
    state.end = lastArchiveDay();
    if (state.start > state.end) state.start = state.end;
  }
  state.live = false;
  leaveLiveUi();
  syncControls();
  bubbles.setLive(null, null);
  bubbles.setData(null);
  bigKey = "";
  fpCtrl.setLive(null);
  profiles.setLive(null);
  els.rpBar.classList.add("hidden");
  setPicking(false);
  syncReplay();
  if (before?.live) { startLive(before.view); return; }
  if (reload) loadView(before ? before.view : currentWindow());
}

let picking = false;
function setPicking(on: boolean) {
  picking = on;
  els.rpPick.classList.toggle("active", on);
  wrapEl.classList.toggle("picking", on);
  if (on) setStatus("Click a candle: the replay starts at its open (Esc cancels)");
}

function syncClock() {
  const r = replay;
  if (!r || isLive(r)) { els.rpClock.innerHTML = ""; return; }
  els.rpClock.innerHTML = `${fmtStamp(r.now)}<small>${zoneName()} · ${r.ended ? "end of data" : r.playing ? `${r.speed}x` : "paused"}</small>`;
}

// ------------------------------------------------------------------ History | Replay | Live
type Mode = "history" | "replay" | "live";
/** The replay bar is open (picking a start, or a replay running) = replay; live running or starting = live. */
function currentMode(): Mode {
  if (!els.rpBar.classList.contains("hidden")) return "replay";
  if (isLive(replay) || state.live) return "live";
  return "history";
}
function syncModeSwitch() {
  const m = currentMode();
  const local = fromFiles(els.symbol.value || state.symbol);
  for (const b of document.querySelectorAll<HTMLButtonElement>("#mode-switch [data-mode]")) {
    b.classList.toggle("active", b.dataset.mode === m);
    b.dataset.title ??= b.title;
    b.disabled = local && b.dataset.mode === "live";
    b.title = b.disabled ? `${els.symbol.value} ${LOCAL_ONLY}` : b.dataset.title;
  }
}
/** The switch only uses the routes the separate buttons used before (Replay, Live, Exit replay, Exit live, Go live). */
function switchMode(target: Mode) {
  const m = currentMode(), r = replay;
  if (target === m) return;
  if (target === "live" && fromFiles(els.symbol.value || state.symbol)) return setStatus(`${els.symbol.value} ${LOCAL_ONLY}`, true);
  if (target === "history") {
    if (m === "live") return exitReplay();                       // = Exit live
    if ((r && !isLive(r)) || replayStarting) {                   // a replay running or still opening: = Exit replay ...
      if (beforeReplay?.live) beforeReplay = null;               // ... but to history, also when it came from live
      return exitReplay();
    }
    cancelReplayPicker();                                        // only the picker was open
    if (isLive(replay)) exitReplay();                            // (over live: leave live too)
    return;
  }
  if (target === "replay") return openReplayPicker();            // = Replay, from history or from live
  // live
  if (m === "replay") {
    if (r && !isLive(r) && r.hasLive && r.caughtUp) return replayToLive(); // = Go live
    if (isLive(r)) return cancelReplayPicker();                  // the picker was open over live: back to it
  }
  startLive();                                                   // = Live, from history or from a replay
}

/** The footer's line on where the data on the chart comes from. */
function syncSource() {
  document.getElementById("source")!.textContent = isLive(replay)
    ? "Live · Binance USDT-M futures (fstream.binance.com), finished days from data.binance.vision"
    : isLocal() ? `Historical · ${state.symbol} from local files (${meta.symbols[state.symbol].folder ?? ""})`
    : isFutures(state.symbol) ? `Historical · ${state.symbol} tick data from your own files${meta.symbols[state.symbol].last_day ? `, ${meta.symbols[state.symbol].first_day} to ${meta.symbols[state.symbol].last_day}` : ""}`
    : "Historical · Binance USDT-M futures (data.binance.vision)";
}

function syncReplay() {
  syncDom();
  syncModeSwitch();
  els.lvToggle.classList.toggle("active", isLive(replay));
  syncSource();
  syncSymbolFeatures();
  const r = isLive(replay) ? null : (replay as Replay | null);
  els.rpToggle.classList.toggle("active", !!r || !els.rpBar.classList.contains("hidden"));
  for (const b of [els.rpReset, els.rpPlay, els.rpStep]) b.disabled = !r || (b !== els.rpReset && r.ended && !r.playing);
  els.rpPlay.innerHTML = r?.playing ? "&#9208;&#xFE0E; Pause" : "&#9654;&#xFE0E; Play";
  els.rpLive.classList.toggle("hidden", !(r?.hasLive && r.caughtUp));
  els.rpSpeed.value = String(state.rs);
  if (r && document.activeElement !== els.rpStart) els.rpStart.value = fmtStamp(r.start);
  syncClock();
  saveUrl();
}

/** Candle index (fractional, may be outside the data) <-> UTC seconds, for the candles on screen. */
function timeToLogical(t: number): number {
  const ts = candles!.t, n = ts.length;
  if (t <= ts[0]) return (t - ts[0]) / candlesTf;
  if (t >= ts[n - 1]) return n - 1 + (t - ts[n - 1]) / candlesTf;
  const i = candleIndexAt(t);
  return i + Math.min(1, (t - ts[i]) / (ts[i + 1] - ts[i]));
}

function logicalToTime(l: number): number {
  const ts = candles!.t, n = ts.length;
  if (l <= 0) return ts[0] + l * candlesTf;
  if (l >= n - 1) return ts[n - 1] + (l - (n - 1)) * candlesTf;
  const i = Math.floor(l);
  return ts[i] + (l - i) * (ts[i + 1] - ts[i]);
}

/** The visible time window (UTC seconds), exact even beyond the first/last candle. */
function currentWindow() {
  const r = chart.timeScale().getVisibleLogicalRange();
  if (!r || !candles || candles.t.length === 0) return undefined;
  return { from: logicalToTime(r.from), to: logicalToTime(r.to) };
}

function showWindow(w: { from: number; to: number }) {
  if (!candles || candles.t.length === 0) return;
  chart.timeScale().setVisibleLogicalRange({ from: timeToLogical(w.from), to: timeToLogical(w.to) });
}

function saveUrl() {
  // While loading (or after a failed load) leave the URL alone, so the saved window isn't lost.
  if (!urlSyncEnabled || !candles) return;
  let w = currentWindow();
  if (replay && !isLive(replay)) {
    // remember the view at the start point, so the same link films the same replay again
    if (replay.now === replay.start) replayWindow = w;
    w = replayWindow;
  }
  writeUrl({ ...state, from: w?.from, to: w?.to });
}

/** Re-fetch candles for the loaded range (timeframe or CVD mode changed), keeping the window. */
function refetch() {
  syncControls();
  if (candles) loadView(currentWindow());
  else writeUrl(state);
}

function changeTimeframe(tf: string) {
  if (tf === state.tf) return;
  state.tf = tf;
  refetch();
}

function togglePane(id: PaneId) {
  const on = new Set(state.panes);
  if (on.has(id)) on.delete(id); else on.add(id);
  state.panes = PANE_IDS.filter((p) => on.has(p)); // keep a fixed top-to-bottom order
  const w = currentWindow();
  panes.setPanes(state.panes as PaneId[]);
  feedMarks.attach();
  if (isLive(replay)) marks.attach();
  syncControls();
  if (w) showWindow(w);
  saveUrl();
}

// ------------------------------------------------------------------ legend
function candleIndexAt(t: number): number {
  const ts = candles!.t;
  let lo = 0, hi = ts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ts[mid] <= t) lo = mid; else hi = mid - 1; }
  return lo;
}

let legendQueued = false;
function queueLegend() {
  if (legendQueued) return;
  legendQueued = true;
  requestAnimationFrame(() => { legendQueued = false; updateLegend(lastCrosshair); });
}

function updateLegend(param: MouseEventParams | null) {
  if (!candles || candles.t.length === 0) { els.legend.innerHTML = ""; panes.updateLegends(-1); return; }
  const i = param?.time !== undefined ? candleIndexAt(param.time as number) : candles.t.length - 1;
  const c = candles;
  const p = meta.symbols[state.symbol].precision;
  const cls = c.c[i] >= c.o[i] ? "up" : "down";
  const chg = ((c.c[i] - c.o[i]) / c.o[i]) * 100;
  els.legend.innerHTML =
    `<span class="sym">${state.symbol} · ${state.tf}</span>` +
    `<span>O <b class="${cls}">${c.o[i].toFixed(p)}</b></span>` +
    `<span>H <b class="${cls}">${c.h[i].toFixed(p)}</b></span>` +
    `<span>L <b class="${cls}">${c.l[i].toFixed(p)}</b></span>` +
    `<span>C <b class="${cls}">${c.c[i].toFixed(p)}</b></span>` +
    `<span><b class="${cls}">${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%</b></span>` +
    `<span>Trades <b>${c.n[i].toLocaleString()}</b></span>` +
    vwapText(c.t[i]) +
    maText(c.t[i]) +
    footprintCellText(param, c.t[i]) +
    bubbleText(param);
  panes.updateLegends(i);
}

function maText(time: number): string {
  const t = maLayer.times, p = meta.symbols[state.symbol].precision;
  let lo = 0, hi = t.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (t[m] <= time) lo = m; else hi = m - 1; }
  if (!t.length || t[lo] !== time) return "";
  return maLayer.at(lo).map((x) => `<span class="ma" style="color:${x.color}">${x.label} <b style="color:${x.color}">${Number.isFinite(x.value) ? x.value.toFixed(p) : "–"}</b></span>`).join("");
}

/** The moving averages' settings (popover rows) and the toggle. */
function syncMa() {
  maLayer.enabled = state.mao;
  maLayer.specs = state.ma!.map((x) => ({ ...x }));
  els.maToggle.classList.toggle("active", state.mao);
  if (!els.maRows.childElementCount) {
    state.ma!.forEach((_, i) => {
      const row = document.createElement("div");
      row.className = "ma-row";
      row.innerHTML = `<input type="checkbox" title="Show this average" /><select><option value="ema">EMA</option><option value="sma">SMA</option></select>` +
        `<input type="number" min="1" max="1000" step="1" title="Period (candles)" /><input type="color" title="Colour" />`;
      const [on, type, period, color] = row.querySelectorAll<HTMLInputElement & HTMLSelectElement>("input, select");
      const changed = () => {
        state.ma![i] = { on: on.checked, type: type.value as MaSpec["type"], period: Math.max(1, Math.min(1000, Math.round(Number(period.value) || 1))), color: color.value };
        syncMa();
        redrawMa();
        saveUrl();
      };
      for (const el of [on, type, period, color]) el.onchange = changed;
      els.maRows.appendChild(row);
    });
  }
  els.maRows.querySelectorAll(".ma-row").forEach((row, i) => {
    const [on, type, period, color] = row.querySelectorAll<HTMLInputElement & HTMLSelectElement>("input, select");
    const s = state.ma![i];
    on.checked = s.on; type.value = s.type; if (document.activeElement !== period) period.value = String(s.period); color.value = s.color;
  });
}

/** Recompute the averages over the candles on the chart (history, or the engine's in a replay / live). */
function redrawMa() {
  const all = replay && candleView ? candleView.out : candles;
  if (all && candles) maLayer.setData(all, all.t.length - candles.t.length);
  updateLegend(lastCrosshair);
}

function vwapText(time: number): string {
  if (!state.vw) return "";
  const v = vwapLayer.valuesAt(time);
  if (!v) return "";
  const p = meta.symbols[state.symbol].precision;
  return `<span class="vw">${vwapLayer.label()} <b class="vw">${v.vwap.toFixed(p)}</b> σ ${v.sd.toFixed(p)}</span>`;
}

function bubbleText(param: MouseEventParams | null): string {
  if (!state.bub || !param?.point || !bubbles.data) return "";
  const i = bubbles.hitTest(param.point.x, param.point.y);
  if (i === undefined) return "";
  const d = bubbles.data;
  const p = meta.symbols[state.symbol].precision;
  const side = d.sell[i] ? "sell" : "buy";
  const when = wallIsoMs(d.t[i]).slice(11, 23);
  const fills = d.n[i] <= 1 ? "one fill"
    : `${d.n[i]} fills, ${d.pmin[i].toFixed(p)}–${d.pmax[i].toFixed(p)}`;
  return `<span class="bub-${side}">Big ${side} <b class="bub-${side}">${fmtSize(d.q[i])} ${baseAsset()}</b>` +
    ` @ ${d.p[i].toFixed(p)} · ${fills} · ${when}</span>`;
}

function footprintCellText(param: MouseEventParams | null, time: number): string {
  if (!state.fp || !param?.point) return "";
  const price = fpSeries.coordinateToPrice(param.point.y);
  if (price === null) return "";
  const cell = fpCtrl.cellAt(time, price);
  if (!cell) return "";
  const p = meta.symbols[state.symbol].precision;
  return `<span class="cell">@ ${cell.price.toFixed(p)}–${(cell.price + cell.row).toFixed(p)}` +
    ` <b class="down">${fmtCell(cell.s)}</b> x <b class="up">${fmtCell(cell.b)}</b></span>`;
}

// ------------------------------------------------------------------ init
/** The Symbol list: Binance symbols, then the local ones. */
function fillSymbols() {
  const was = els.symbol.value;
  els.symbol.replaceChildren();
  const names = Object.keys(meta.symbols);
  for (const s of names.filter((n) => !isLocal(n))) els.symbol.add(new Option(s, s));
  const local = names.filter((n) => isLocal(n)).sort();
  if (local.length) {
    const g = document.createElement("optgroup");
    g.label = "Local data";
    for (const s of local) g.appendChild(new Option(s, s));
    els.symbol.appendChild(g);
  }
  if (meta.symbols[was]) els.symbol.value = was;
}

/** The date fields follow the chosen symbol: a local one can reach today, and when its files do not cover the days
 * shown (`force`: always), the dates go to the newest day its file names say. */
function syncLocalDates(force = false) {
  const s = meta.symbols[els.symbol.value];
  const local = s?.source === "local", own = local || s?.source === "futures";
  els.start.max = els.end.max = local ? new Date().toISOString().slice(0, 10) : yesterdayUtc();
  if (own && s.last_day && (force || els.end.value > s.last_day || els.end.value < els.start.value || (s.first_day && els.start.value < s.first_day))) {
    els.start.value = els.end.value = s.last_day;
  } else if (!local && els.end.value > yesterdayUtc()) {
    els.end.value = yesterdayUtc();
    if (els.start.value > els.end.value) els.start.value = els.end.value;
  }
  syncDateButtons();
}

async function init() {
  try {
    meta = await getMeta();
  } catch (e) {
    setStatus((e as Error).message, true);
    return;
  }
  $("version").textContent = meta.version;
  fillSymbols();
  buildTimeframeButtons();
  buildPaneToggles();

  const fromUrl = readUrl();
  const symbol0 = fromUrl.symbol && meta.symbols[fromUrl.symbol] ? fromUrl.symbol : "BTCUSDT";
  useSessionFor(symbol0);
  const y = meta.symbols[symbol0].last_day ?? yesterdayUtc();
  state = {
    symbol: symbol0,
    start: fromUrl.start ?? y,
    end: fromUrl.end ?? fromUrl.start ?? y,
    tf: fromUrl.tf && meta.timeframes.includes(fromUrl.tf) ? fromUrl.tf : "1m",
    panes: fromUrl.panes ? PANE_IDS.filter((p) => fromUrl.panes!.includes(p)) : [...DEFAULT_PANES],
    cvd: fromUrl.cvd ?? "none",
    fp: fromUrl.fp ?? false,
    row: fromUrl.row ?? "auto",
    imb: fromUrl.imb ?? 3,
    bub: fromUrl.bub ?? false,
    bf: fromUrl.bf ?? "auto",
    bs: fromUrl.bs ?? "medium",
    bmin: fromUrl.bmin ?? 10,
    bmax: fromUrl.bmax ?? null,
    btxt: fromUrl.btxt ?? false,
    vw: fromUrl.vw ?? false,
    vwm: fromUrl.vwm ?? "session",
    vwn: fromUrl.vwn ?? 4,
    vwu: fromUrl.vwu ?? "h",
    vwb: fromUrl.vwb ?? [1, 2],
    pf: fromUrl.pf ?? false,
    pt: fromUrl.pt ?? "vol",
    pp: fromUrl.pp ?? ["day", "vis"],
    pva: fromUrl.pva ?? 70,
    prow: fromUrl.prow ?? "auto",
    pnp: fromUrl.pnp ?? false,
    pc: fromUrl.pc ?? [],
    rs: fromUrl.rs ?? 50,
    live: fromUrl.live ?? false,
    ld: fromUrl.ld ?? 1,
    lfh: fromUrl.lfh === undefined ? 4 : fromUrl.lfh,
    dom: fromUrl.dom ?? false,
    mao: fromUrl.mao ?? false,
    hm: fromUrl.hm ?? false, // (beta: off until switched on)
    hlc: fromUrl.hlc ?? 50,
    htc: fromUrl.htc ?? 50,
    ma: fromUrl.ma ?? DEFAULT_MAS.map((x) => ({ ...x })),
    dg: fromUrl.dg,
    dw: fromUrl.dw ?? 300,
  };
  if (fromFiles()) { state.live = false; fromUrl.live = undefined; }
  for (let d = 0; d <= 30; d++) els.lvDays.add(new Option(d === 0 ? "today only" : `${d} day${d > 1 ? "s" : ""}`, String(d)));
  for (const x of SPEEDS.includes(state.rs) ? SPEEDS : [...SPEEDS, state.rs].sort((m, n) => m - n)) {
    els.rpSpeed.add(new Option(x === 1 ? "1x (real time)" : `${x}x`, String(x)));
  }
  syncReplay();
  applyProfileSettings();
  buildProfileRowOptions();
  applyBubbleSettings();
  applyVwapSettings();
  fpCtrl.rowSetting = state.row === "auto" ? "auto" : Number(state.row);
  fpCtrl.imbalanceRatio = state.imb;
  buildRowOptions();
  candleSeries.applyOptions({ visible: !state.fp });
  fpSeries.applyOptions({ visible: state.fp });
  drawings.setCarrier(state.fp ? fpSeries : candleSeries); // (drawings on top of the candles shown)
  els.start.max = els.end.max = isLocal() ? new Date().toISOString().slice(0, 10) : y;
  panes.setPanes(state.panes as PaneId[]);
  feedMarks.attach();
  syncControls();
  syncModeSwitch();

  // while live, another symbol switches right away (history waits for Load, as the dates may change too)
  els.symbol.onchange = () => {
    if (fromFiles(els.symbol.value)) {
      // files have no live mode: leave it, and go to the days they cover
      if (isLive(replay)) { beforeReplay = null; exitReplay(false); }
      state.live = false;
      syncLocalDates();
      syncModeSwitch();
      syncSymbolFeatures();
      return;
    }
    syncLocalDates();
    syncModeSwitch();
    syncSymbolFeatures();
    if (isLive(replay)) { state.symbol = els.symbol.value; useSessionFor(state.symbol); els.symbol.blur(); startLive(); }
  };
  const localDialog = initLocalDialog({
    symbols: () => meta.symbols,
    changed: (symbols, select) => {
      meta.symbols = symbols;
      const keep = select ?? (symbols[els.symbol.value] ? els.symbol.value : "BTCUSDT");
      fillSymbols();
      els.symbol.value = keep;
      if (!symbols[state.symbol]) setStatus(`${state.symbol} was removed. Pick a symbol and press Load.`);
      syncLocalDates(!!select);
      syncModeSwitch();
      syncSymbolFeatures();
    },
  });
  $("local-btn").onclick = () => { $("local-btn").blur(); localDialog.open(); };
  els.load.onclick = () => {
    if (isLive(replay) || state.live) {
      // in live mode Load restarts live with the chosen symbol and days back
      state.symbol = els.symbol.value;
      useSessionFor(state.symbol);
      const today = Math.floor(Date.now() / 86400000) * 86400;
      state.ld = Math.max(0, Math.round((today - Date.parse(els.start.value + "T00:00:00Z") / 1000) / 86400));
      startLive();
      return;
    }
    // what the toolbar says now (leaving a replay puts the replay's symbol and days back into it)
    const symbol = els.symbol.value, start = els.start.value, end = els.end.value;
    if (replay || state.rp !== undefined || !els.rpBar.classList.contains("hidden")) {
      // a replay running, still opening, or only the picker open: it ends here, and Load goes to history
      beforeReplay = null;
      exitReplay(false);
    }
    state.symbol = symbol;
    useSessionFor(symbol);
    state.start = start;
    state.end = isLocal(symbol) || end <= lastArchiveDay() ? end : lastArchiveDay(); // (a replay of today: history ends with the newest archive)
    if (state.start > state.end) state.start = state.end;
    loadedKey = loadedKey === `${state.symbol}|${state.start}|${state.end}` ? loadedKey : "";
    loadView();
  };
  for (const el of [els.start, els.end]) {
    el.addEventListener("keydown", (e) => { if (e.key === "Enter") els.load.click(); });
  }
  els.fpToggle.onclick = () => setFootprint(!state.fp);
  els.fpRow.onchange = () => {
    state.row = els.fpRow.value;
    fpCtrl.setRowSetting(state.row === "auto" ? "auto" : Number(state.row));
    updateRowLabel();
    saveUrl();
  };
  els.fpImb.onchange = () => {
    state.imb = Number(els.fpImb.value);
    fpCtrl.setImbalance(state.imb);
    saveUrl();
  };
  // ---- popovers: the small caret next to a toggle opens its settings
  for (const caret of document.querySelectorAll<HTMLButtonElement>(".btn.caret")) {
    caret.onclick = (e) => {
      e.stopPropagation();
      const pop = $(caret.dataset.pop!);
      const open = pop.classList.contains("hidden");
      for (const p of document.querySelectorAll(".popover:not(.lv-panel)")) p.classList.add("hidden");
      for (const c of document.querySelectorAll(".btn.caret")) c.classList.remove("open");
      pop.classList.toggle("hidden", !open);
      caret.classList.toggle("open", open);
      if (open) fitPopover(pop);
    };
  }
  window.addEventListener("resize", () => {
    for (const p of document.querySelectorAll<HTMLElement>(".popover:not(.hidden)")) fitPopover(p);
  });
  // ---- small screens: the second toolbar row (timeframes, features, panes) folds away
  els.tbMore.onclick = (e) => {
    e.stopPropagation();
    const open = els.toolbar.classList.toggle("more-open");
    els.tbMore.setAttribute("aria-expanded", String(open));
  };
  for (const pop of document.querySelectorAll<HTMLElement>(".popover")) pop.onclick = (e) => e.stopPropagation();
  document.addEventListener("click", () => {
    for (const p of document.querySelectorAll(".popover:not(.lv-panel)")) p.classList.add("hidden");
    for (const c of document.querySelectorAll(".btn.caret")) c.classList.remove("open");
  });

  // ---- big trades
  const bubChanged = () => { applyBubbleSettings(); syncControls(); saveUrl(); };
  els.bubToggle.onclick = () => { state.bub = !state.bub; bubChanged(); loadOverlays(); };
  for (const b of els.bubMode.querySelectorAll<HTMLButtonElement>("button")) {
    b.onclick = () => { state.bf = b.dataset.v as "auto" | "manual"; bubChanged(); };
  }
  for (const b of els.bubStrength.querySelectorAll<HTMLButtonElement>("button")) {
    b.onclick = () => { state.bs = b.dataset.v as Strength; bubChanged(); };
  }
  els.bubMin.oninput = () => {
    const v = Number(els.bubMin.value);
    if (els.bubMin.value !== "" && v >= 0) { state.bmin = v; bubChanged(); }
  };
  els.bubMax.oninput = () => {
    const v = Number(els.bubMax.value);
    state.bmax = els.bubMax.value === "" || !(v > 0) ? null : v;
    bubChanged();
  };
  els.bubText.onchange = () => { state.btxt = els.bubText.checked; bubChanged(); };

  // ---- VWAP
  const vwChanged = () => { applyVwapSettings(); syncControls(); saveUrl(); loadOverlays(); };
  els.vwToggle.onclick = () => { state.vw = !state.vw; vwChanged(); };
  for (const b of els.vwMode.querySelectorAll<HTMLButtonElement>("button")) {
    b.onclick = () => { state.vwm = b.dataset.v as "session" | "rolling"; vwChanged(); };
  }
  els.vwN.onchange = () => {
    const v = Math.round(Number(els.vwN.value));
    if (v >= 1) { state.vwn = v; vwChanged(); }
  };
  els.vwU.onchange = () => { state.vwu = els.vwU.value as "m" | "h" | "d"; vwChanged(); };
  for (const cb of document.querySelectorAll<HTMLInputElement>("#vw-pop input[data-band]")) {
    cb.onchange = () => {
      const k = Number(cb.dataset.band);
      state.vwb = [1, 2, 3].filter((b) => (b === k ? cb.checked : state.vwb.includes(b)));
      vwChanged();
    };
  }

  // ---- profiles
  const pfChanged = () => { applyProfileSettings(); syncControls(); saveUrl(); };
  els.pfToggle.onclick = () => { state.pf = !state.pf; pfChanged(); };
  els.pfDraw.onclick = (e) => { e.stopPropagation(); setDrawing(!drawing); };
  els.pfDraw2.onclick = (e) => {
    e.stopPropagation();
    for (const p of document.querySelectorAll(".popover:not(.lv-panel)")) p.classList.add("hidden");
    setDrawing(true);
  };
  els.pfUndo.onclick = () => { state.pc = state.pc.slice(0, -1); pfChanged(); };
  els.pfClear.onclick = () => { state.pc = []; pfChanged(); };
  for (const b of els.pfType.querySelectorAll<HTMLButtonElement>("button")) {
    b.onclick = () => { state.pt = b.dataset.v as ProfileType; pfChanged(); };
  }
  for (const cb of els.pfPeriods.querySelectorAll<HTMLInputElement>("input[data-period]")) {
    cb.onchange = () => {
      const k = cb.dataset.period!;
      state.pp = ["day", "vis"].filter((x) => (x === k ? cb.checked : state.pp.includes(x)));
      pfChanged();
    };
  }
  els.pfVa.onchange = () => {
    const v = Math.round(Number(els.pfVa.value));
    if (v >= 30 && v <= 99) { state.pva = v; pfChanged(); } else syncControls();
  };
  els.pfRow.onchange = () => { state.prow = els.pfRow.value; pfChanged(); updateProfileRowLabel(); };
  els.pfNaked.onchange = () => { state.pnp = els.pfNaked.checked; pfChanged(); };

  // ---- live
  els.lvToggle.onclick = () => { els.lvToggle.blur(); if (isLive(replay)) exitReplay(); else startLive(); };
  els.lvExit.onclick = () => exitReplay();
  els.lvLatest.onclick = () => { chart.timeScale().scrollToRealTime(); els.lvLatest.classList.add("hidden"); };
  els.lvDays.onchange = () => { state.ld = Number(els.lvDays.value); els.lvDays.blur(); startLive(); };
  els.lvFill.onchange = () => {
    state.lfh = els.lvFill.value === "all" ? null : Number(els.lvFill.value);
    els.lvFill.blur();
    if (isLive(replay)) setLiveFill(state.symbol, state.lfh).then(showLiveStatus).catch(() => {});
    saveUrl();
  };
  setInterval(tickLive, 250);
  setInterval(syncAutoScale, 200);
  for (const [k, name] of Object.entries(TEXT_SIZE_NAMES)) els.textSize.add(new Option(name, k));
  els.textSize.value = ui.size;
  els.textSize.onchange = () => { els.textSize.blur(); applyTextSize(els.textSize.value as TextSize); };
  const tzSel = $<HTMLSelectElement>("time-zone");
  for (const [id, name] of TIME_ZONES) tzSel.add(new Option(name, id));
  const showZone = () => {
    tzSel.value = timeZone();
    const z = zoneName(), utc = timeZone() === "UTC";
    $("tz-note").textContent = utc ? "Times in UTC" : `Times in ${z} time (days start at 00:00 UTC)`;
    $("rp-start-label").textContent = `Start (${z})`;
    els.lvClock.title = `Binance's clock (${z})`;
  };
  tzSel.onchange = () => {
    tzSel.blur();
    setTimeZone(tzSel.value);
    showZone();
    chart.applyOptions({ timeScale: { tickMarkFormatter: tickMark } }); // (draws the time axis again)
    if (replay && !isLive(replay) && document.activeElement !== els.rpStart) els.rpStart.value = fmtStamp(replay.start);
    else if (!replay) els.rpStart.value = "";
    updateLegend(null);
  };
  showZone();
  const panelShown = () => {
    const show = els.lvFillInfo.matches(":hover") || els.lvFillInfo.classList.contains("pinned");
    const was = !els.lvPanel.classList.contains("hidden");
    els.lvPanel.classList.toggle("hidden", !show);
    if (show && !was) fitPopover(els.lvPanel);
  };
  els.lvFillInfo.onmouseenter = panelShown;
  els.lvFillInfo.onmouseleave = panelShown;
  els.lvFillInfo.onclick = (e) => { if (els.lvPanel.contains(e.target as Node)) return; els.lvFillInfo.classList.toggle("pinned"); panelShown(); };
  document.addEventListener("click", (e) => { if (!els.lvFillInfo.contains(e.target as Node)) { els.lvFillInfo.classList.remove("pinned"); panelShown(); } });
  els.autoScale.onclick = () => { els.autoScale.blur(); setAutoScale(!chart.priceScale("right").options().autoScale); };

  // ---- bar replay
  els.rpToggle.onclick = () => {
    els.rpToggle.blur();
    if ((replay && !isLive(replay)) || replayStarting) return exitReplay();
    if (!els.rpBar.classList.contains("hidden")) return cancelReplayPicker();
    openReplayPicker();
  };
  els.rpExit.onclick = () => ((replay && !isLive(replay)) || replayStarting ? exitReplay() : cancelReplayPicker());
  for (const b of document.querySelectorAll<HTMLButtonElement>("#mode-switch [data-mode]")) {
    b.onclick = () => { b.blur(); switchMode(b.dataset.mode as Mode); };
  }
  // ---- dates: the From / To buttons open the browser's calendar of their hidden date field
  for (const b of document.querySelectorAll<HTMLButtonElement>(".date-btn")) {
    const input = $<HTMLInputElement>(b.dataset.for!);
    b.onclick = (e) => { e.preventDefault(); try { input.showPicker(); } catch { input.focus(); } };
    input.addEventListener("change", syncDateButtons);
    input.addEventListener("input", syncDateButtons);
  }
  // ---- drawing tools fold into one pencil button (remembered in this browser)
  const drawBar = $("draw-bar");
  const setFolded = (folded: boolean) => {
    drawBar.classList.toggle("folded", folded);
    try { localStorage.setItem("orderflow.drawOpen", folded ? "0" : "1"); } catch { /* not remembered */ }
    if (folded && drawings.tool !== "select") drawings.setTool("select");
  };
  let open = false;
  try { open = localStorage.getItem("orderflow.drawOpen") === "1"; } catch { /* folded */ }
  drawBar.classList.toggle("folded", !open);
  $("draw-fold").onclick = (e) => { (e.currentTarget as HTMLElement).blur(); setFolded(!drawBar.classList.contains("folded")); };
  els.rpLive.onclick = () => { els.rpLive.blur(); replayToLive(); };
  syncMa();
  redrawMa();
  for (const b of document.querySelectorAll<HTMLButtonElement>("#draw-bar [data-tool]")) {
    b.onclick = () => { b.blur(); drawings.setTool(b.dataset.tool as Tool); };
  }
  $("draw-magnet").onclick = () => {
    drawings.magnet = !drawings.magnet;
    try { localStorage.setItem("orderflow.magnet", drawings.magnet ? "1" : "0"); } catch { /* not saved */ }
    syncDrawBar();
  };
  try { drawings.magnet = localStorage.getItem("orderflow.magnet") !== "0"; } catch { /* default on */ }
  $("draw-clear").onclick = () => {
    drawings.clearAll();
    clearTimeout(undoTimer);
    undoTimer = window.setTimeout(() => drawings.forgetUndo(), 10000);
  };
  $("draw-undo").onclick = () => { clearTimeout(undoTimer); drawings.undoClear(); };
  syncDrawBar();
  els.maToggle.onclick = () => { els.maToggle.blur(); state.mao = !state.mao; syncMa(); redrawMa(); saveUrl(); };
  els.domToggle.onclick = () => {
    els.domToggle.blur();
    if (!domMode()) {
      // (nothing to show: the setting stays as it is for the next time it can run)
      setStatus(meta?.symbols[state.symbol]?.book
        ? "The order book ladder works in a replay: press Replay and start somewhere."
        : "The order book ladder works in live mode only: Binance does not provide order book history for free. Press Live to see it.");
      return;
    }
    state.dom = !state.dom;
    syncDom();
    saveUrl();
  };
  els.hmToggle.onclick = () => {
    els.hmToggle.blur();
    if (!domMode()) {
      setStatus(meta?.symbols[state.symbol]?.book
        ? "The liquidity heatmap (beta) works in a replay: press Replay and start somewhere."
        : "The liquidity heatmap (beta) works in live mode only: Binance does not provide order book history for free. Press Live to see it.");
      return;
    }
    state.hm = !state.hm;
    syncDom();
    saveUrl();
  };
  for (const [el, k] of [[els.hmLc, "hlc"], [els.hmTc, "htc"]] as const) {
    el.oninput = () => { state[k] = Number(el.value); syncHeatmapButton(domMode() !== null); heatmap.redraw(); };
    el.onchange = () => saveUrl();
  }
  document.querySelector<HTMLButtonElement>('[data-pop="hm-pop"]')!.addEventListener("click", heatmapInfo);
  els.domClose.onclick = () => { state.dom = false; syncDom(); saveUrl(); };
  els.domGroup.onchange = () => { state.dg = Number(els.domGroup.value); els.domGroup.blur(); ladder.setGroup(state.dg); saveUrl(); };
  els.domWindow.onchange = () => { state.dw = Number(els.domWindow.value); els.domWindow.blur(); ladder.window = state.dw; ladder.invalidate(); saveUrl(); };
  els.overlayCancel.onclick = () => overlayCancel?.();
  els.rpPlay.onclick = () => { els.rpPlay.blur(); if (replay?.playing) replay.pause(); else replay?.play(); };
  els.rpStep.onclick = () => { els.rpStep.blur(); replay?.step(candlesTf); };
  els.rpReset.onclick = () => { els.rpReset.blur(); resetReplay(); };
  els.rpSpeed.onchange = () => {
    state.rs = Number(els.rpSpeed.value);
    if (replay) replay.speed = state.rs;
    els.rpSpeed.blur();
    syncReplay();
  };
  els.rpGo.onclick = () => {
    const t = parseStamp(els.rpStart.value);
    if (t === null) return setStatus(`Type the start as 10 Oct 2025 21:00:00 (${zoneName()} time)`, true);
    els.rpGo.blur();
    startReplay(t);
  };
  els.rpPick.onclick = () => { els.rpPick.blur(); setPicking(!picking); };
  chart.subscribeClick((e) => {
    if (picking && e.time !== undefined) startReplay(e.time as number, currentWindow());
  });
  window.addEventListener("keydown", (e) => {
    if ((e.key === "c" || e.key === "C") && !e.ctrlKey && !e.metaKey && !/^(INPUT|SELECT|TEXTAREA)$/.test((e.target as HTMLElement).tagName)
      && !els.domPanel.classList.contains("hidden")) ladder.recentre();
    if (e.key === "Escape" && picking) {
      if (replay && !isLive(replay)) { setPicking(false); setStatus(""); } else cancelReplayPicker();
    }
    const el = e.target as HTMLElement;
    if (!replay || isLive(replay) || /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
    if (e.code === "Space") { e.preventDefault(); if (replay.playing) replay.pause(); else replay.play(); }
    if (e.key === "ArrowRight") { e.preventDefault(); replay.step(candlesTf); }
  });

  for (const b of els.cvdMode.querySelectorAll<HTMLButtonElement>("button")) {
    b.onclick = () => {
      if (state.cvd === b.dataset.v) return;
      state.cvd = b.dataset.v === "day" ? "day" : "none";
      setSeg(els.cvdMode, state.cvd);
      refetch();
    };
  }

  let urlTimer: number | undefined;
  chart.timeScale().subscribeVisibleTimeRangeChange(() => {
    clearTimeout(urlTimer);
    urlTimer = window.setTimeout(() => { saveUrl(); if (replay && !replay.playing) adjustBars(); }, 250);
    if (state.fp) fpCtrl.scheduleFetch();
  });
  chart.subscribeCrosshairMove((p) => {
    lastCrosshair = p.time === undefined ? null : p;
    queueLegend();
  });

  if (fromUrl.start) {
    // A shared/bookmarked view: load it straight away and restore the exact window.
    const w = fromUrl.from !== undefined && fromUrl.to !== undefined ? { from: fromUrl.from, to: fromUrl.to } : undefined;
    if (fromUrl.live) await startLive(w);
    else if (fromUrl.rp !== undefined) await startReplay(fromUrl.rp, w); // never shows what comes after the start point
    else await loadView(w);
  } else if (fromUrl.live) {
    await startLive();
  } else {
    writeUrl(state);
    setStatus("Pick a symbol and dates, then press Load");
  }
}

init();
