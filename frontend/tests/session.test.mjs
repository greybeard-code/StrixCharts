/**
 * Session-day tests (no server needed):  node tests/session.test.mjs   (Node with TypeScript support, or bundle first)
 * The 18:00 US/Eastern boundary computed by src/session.ts must be what the system's own time zone data says,
 * for every minute-ish sample over ten years, including all clock changes.
 */
import { dayKey, dayStartOf, nextDayStart, sessionStart, setSessionDays } from "../src/session.ts";

const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
const local = (t) => Object.fromEntries(fmt.formatToParts(new Date(t * 1000)).map((p) => [p.type, Number(p.value)]));
let fails = 0, n = 0;
const bad = (msg) => { if (fails++ < 10) console.log("  FAIL " + msg); };

for (let t = Date.UTC(2018, 0, 1) / 1000; t < Date.UTC(2028, 0, 1) / 1000; t += 1799) {
  n++;
  const s = sessionStart(t), l = local(s);
  if (!(s <= t && t - s < 25 * 3600)) bad(`${new Date(t * 1000).toISOString()}: start ${new Date(s * 1000).toISOString()} is not within 25 h before`);
  if (l.hour !== 18 || l.minute !== 0 || l.second !== 0) bad(`${new Date(t * 1000).toISOString()}: start is ${l.hour}:${l.minute} Eastern, not 18:00`);
  if (sessionStart(s) !== s) bad(`${new Date(s * 1000).toISOString()}: not a fixed point`);
  if (sessionStart(t) !== sessionStart(t - 1) && t !== s) bad("start changed without reaching 18:00");
}
// the boundary is 22:00Z in summer time and 23:00Z in winter
const hourZ = (t) => new Date(sessionStart(t) * 1000).getUTCHours();
if (hourZ(Date.UTC(2026, 6, 14, 12) / 1000) !== 22 || hourZ(Date.UTC(2026, 0, 13, 12) / 1000) !== 23) bad("summer / winter boundary hour");
// clock-change weekends: Sunday evening starts Monday's session, 24 h long
for (const [y, mo, d] of [[2026, 2, 9], [2026, 10, 2], [2025, 2, 10], [2025, 10, 3]]) {
  const mon = Date.UTC(y, mo, d, 12) / 1000, s = sessionStart(mon);
  if (nextDayStart(s) - s !== 86400) bad(`session of ${y}-${mo + 1}-${d} is ${(nextDayStart(s) - s) / 3600} h`);
}
// the switch: UTC days when off, sessions when on
setSessionDays(false);
if (dayStartOf(86400 * 5 + 100) !== 86400 * 5 || dayKey(86400 * 5 + 100) !== 5 || nextDayStart(86400 * 5) !== 86400 * 6) bad("UTC days when off");
setSessionDays(true);
if (dayStartOf(Date.UTC(2026, 6, 14, 22) / 1000) !== Date.UTC(2026, 6, 14, 22) / 1000) bad("session day starts at 22:00Z in July");
console.log(`${n.toLocaleString()} samples, ${fails} failures`);
process.exit(fails ? 1 : 0);
