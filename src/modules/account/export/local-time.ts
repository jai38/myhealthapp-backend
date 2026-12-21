/**
 * Local times for the export. JSON and CSV keep the instant in UTC (`...Z`) and add the same instant as wall-clock time in
 * the account's time zone with its offset ("2026-12-21T15:30:00+05:30"), so an 8:00 AM dose does not read as 02:30 UTC.
 */
export const DEFAULT_EXPORT_TIME_ZONE = 'Asia/Kolkata';

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function toLocalIso(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  const offsetMin = Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** A Date column kept as a calendar day (`@db.Date`) arrives as midnight UTC; it has no time of day to convert. */
const isDateOnly = (d: Date) => d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;

/**
 * Adds `<key>Local` next to every timestamp (a Date, or an ISO-8601 UTC string) in plain objects and arrays. Calendar days
 * (midnight-UTC dates and `YYYY-MM-DD` strings) are left alone. Returns a copy; the input is not changed.
 */
export function withLocalTimes<T>(value: T, timeZone: string): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return v; // Decimal and other class instances stay as they are
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = walk(x);
        if (x instanceof Date && !isNaN(x.getTime()) && !isDateOnly(x)) out[`${k}Local`] = toLocalIso(x, timeZone);
        else if (typeof x === 'string' && ISO_INSTANT.test(x)) out[`${k}Local`] = toLocalIso(new Date(x), timeZone);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}
