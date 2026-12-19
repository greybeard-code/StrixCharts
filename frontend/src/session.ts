/**
 * Trading-session days. For futures symbols a "day" is a session: 18:00 US/Eastern to 18:00 the next day (22:00 UTC in
 * winter, 23:00 UTC in summer), so the session VWAP, the daily CVD reset and the per-day profiles follow the session.
 * For other symbols a day is a UTC day, as before. The server does the same in server/session.py; the data itself stays
 * stored per UTC day.
 *
 * US clocks change on Sunday 02:00 local, when the market is closed, so every session that trades is exactly 24 hours.
 */
const H = 3600, DAY = 86400, START = 18 * H;

let sessions = false;
/** Switch for the symbol on the chart (call whenever the symbol changes). */
export function setSessionDays(on: boolean) { sessions = on; }
export const sessionDays = () => sessions;

const yearCache = new Map<number, [number, number]>();
/** [start, end) of US daylight saving time in the year, UTC seconds: second Sunday of March 07:00Z to first Sunday of November 06:00Z. */
function dst(year: number): [number, number] {
  let w = yearCache.get(year);
  if (!w) {
    const dow = (m: number) => new Date(Date.UTC(year, m, 1)).getUTCDay();
    const marchSecondSunday = 1 + ((7 - dow(2)) % 7) + 7;
    const novFirstSunday = 1 + ((7 - dow(10)) % 7);
    w = [Date.UTC(year, 2, marchSecondSunday, 7) / 1000, Date.UTC(year, 10, novFirstSunday, 6) / 1000];
    yearCache.set(year, w);
  }
  return w;
}

/** US/Eastern's offset from UTC at UTC time t, in seconds (-14400 in summer time, -18000 in winter). */
export function etOffset(t: number): number {
  const [a, b] = dst(new Date(t * 1000).getUTCFullYear());
  return t >= a && t < b ? -4 * H : -5 * H;
}

/** UTC seconds of the most recent 18:00 US/Eastern at or before t. */
export function sessionStart(t: number): number {
  const local = t + etOffset(t);
  const startLocal = Math.floor((local - START) / DAY) * DAY + START;
  return startLocal - etOffset(startLocal - etOffset(t));
}

/** Start of the day (session or UTC day) containing t. */
export const dayStartOf = (t: number) => (sessions ? sessionStart(t) : Math.floor(t / DAY) * DAY);
/** Same value for every time in one day, different for different days. */
export const dayKey = (t: number) => (sessions ? sessionStart(t) : Math.floor(t / DAY));
/** Start of the day after the one that starts at s. */
export const nextDayStart = (s: number) => (sessions ? sessionStart(s + 26 * H) : s + DAY);
