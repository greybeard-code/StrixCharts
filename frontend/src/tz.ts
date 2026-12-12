/**
 * The time zone times are SHOWN in (setting "Time zone", saved in this browser). Everything is still stored and
 * calculated in UTC: only the text on the time axis, the crosshair, hover boxes, clocks and the replay start box
 * changes. Days (1d candles, daily VWAP / CVD / profiles) still start at 00:00 UTC.
 */
export const TIME_ZONES: [string, string][] = [
  ["UTC", "UTC"],
  ["America/New_York", "New York"],
  ["America/Chicago", "Chicago"],
  ["America/Los_Angeles", "Los Angeles"],
  ["Europe/London", "London"],
  ["Europe/Berlin", "Frankfurt"],
  ["Asia/Dubai", "Dubai"],
  ["Asia/Kolkata", "Mumbai"],
  ["Asia/Singapore", "Singapore"],
  ["Asia/Tokyo", "Tokyo"],
  ["Australia/Sydney", "Sydney"],
  ["local", "This computer"],
];

const KEY = "orderflow.timeZone";
let zone = "UTC";
let fmt: Intl.DateTimeFormat | null = null;
const cache = new Map<number, number>(); // quarter hour (UTC) -> offset in seconds

export function loadTimeZone(): string {
  try {
    const v = localStorage.getItem(KEY);
    if (v && TIME_ZONES.some(([id]) => id === v)) return v;
  } catch { /* storage blocked: UTC */ }
  return "UTC";
}

export function setTimeZone(id: string) {
  zone = TIME_ZONES.some(([z]) => z === id) ? id : "UTC";
  cache.clear();
  fmt = null;
  if (zone !== "UTC") {
    try {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: zone === "local" ? undefined : zone, hourCycle: "h23",
        year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
      });
    } catch { zone = "UTC"; } // (a browser that does not know the zone)
  }
  try { localStorage.setItem(KEY, zone); } catch { /* not saved, still applied */ }
}

export const timeZone = () => zone;
/** "UTC", "New York", ... for labels */
export const zoneName = () => TIME_ZONES.find(([id]) => id === zone)?.[1] ?? "UTC";

/** Seconds the zone is ahead of UTC at UTC second t (daylight saving included). */
export function offsetAt(t: number): number {
  if (!fmt) return 0;
  const slot = Math.floor(t / 900);
  let off = cache.get(slot);
  if (off === undefined) {
    const p: Record<string, number> = {};
    for (const x of fmt.formatToParts(new Date(slot * 900_000))) if (x.type !== "literal") p[x.type] = Number(x.value);
    off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - slot * 900;
    if (cache.size > 20000) cache.clear();
    cache.set(slot, off);
  }
  return off;
}

/** UTC seconds -> the zone's clock as "2025-10-10T21:00:00.000Z"-style text (read the pieces, ignore the Z). */
export const wallIso = (t: number) => new Date((t + offsetAt(t)) * 1000).toISOString();
export const wallIsoMs = (ms: number) => new Date(ms + offsetAt(ms / 1000) * 1000).toISOString();

/** A clock time in the zone (as if it were UTC seconds) -> real UTC seconds. */
export function fromWall(wall: number): number {
  const t = wall - offsetAt(wall);
  return wall - offsetAt(t);
}
