/** Shared wall-clock formatting. Kept out of route modules so the assistant
 * can use it without importing coach.ts. */

/** What a formatter says for a value that is not a date (a model's
 * "banana"), instead of throwing while a text is being worded. */
export const NOT_A_TIME = 'an unknown time';

/** True when the value reads as a real instant. */
export function isValidInstant(value: string | Date | null | undefined): boolean {
  if (value === null || value === undefined || value === '') return false;
  return !Number.isNaN(new Date(value).getTime());
}

export function formatLocal(isoUtc: string, tz: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return NOT_A_TIME;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Compact confirm line: "Tue Oct 7, 6:00pm". */
export function formatConfirmWhen(isoUtc: string, tz: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return NOT_A_TIME;
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const weekday = WEEKDAYS.includes(parts.weekday ?? '') ? parts.weekday : parts.weekday;
  const month = parts.month;
  const day = Number(parts.day);
  const hour24 = Number(parts.hour);
  const minute = parts.minute;
  const hour12 = hour24 % 12 || 12;
  const ap = hour24 >= 12 ? 'pm' : 'am';
  return `${weekday} ${month} ${day}, ${hour12}:${minute}${ap}`;
}

/** The time of day alone, e.g. "6:15 PM", for something that ends within
 * the hour, such as a parent's hold on a spot. */
export function formatClockLocal(isoUtc: string | Date, tz: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return NOT_A_TIME;
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(date);
}

/** e.g. "5:00 – 6:00 PM" for a session block on the coach schedule. */
export function formatTimeRange(isoUtc: string, durationMin: number, tz: string): string {
  const start = new Date(isoUtc);
  if (Number.isNaN(start.getTime())) return NOT_A_TIME;
  const end = new Date(start.getTime() + durationMin * 60_000);
  const startFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
  }).format(start);
  const endFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
  }).format(end);
  return `${startFmt} – ${endFmt}`;
}

/** Day heading for grouped lists, e.g. "Mon, Nov 23". */
export function formatDayHeading(isoUtc: string, tz: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return NOT_A_TIME;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(date);
}

/** Inclusive calendar range for a coach week, e.g. "Nov 30 – Dec 6". `toUtcExclusive` is the instant after the last day (as from `weekWindowUtc`). */
export function formatWeekRangeLabel(fromUtc: Date, toUtcExclusive: Date, tz: string): string {
  if (Number.isNaN(fromUtc.getTime()) || Number.isNaN(toUtcExclusive.getTime())) return NOT_A_TIME;
  const fmt = (d: Date) =>
    new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric' }).format(d);
  const lastDay = new Date(toUtcExclusive.getTime() - 1);
  return `${fmt(fromUtc)} – ${fmt(lastDay)}`;
}

export function formatCoachDollars(cents: number): string {
  if (cents % 100 === 0) return `$${cents / 100}`;
  return `$${(cents / 100).toFixed(2)}`;
}

/** Parent-facing coach page prices: always show cents and thousands separators. */
export function formatPublicPageDollars(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

/** Currency with grouped thousands; cents only when there are some. */
export function formatCoachDollarsGrouped(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

/** Calendar day in the coach zone, e.g. "Dec 21". */
export function formatCalendarDay(isoUtc: string, tz: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return NOT_A_TIME;
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric' }).format(date);
}

export function formatDurationMin(durationMin: number): string {
  return `${durationMin} min`;
}

/** Short zone label, e.g. "CST" or "GMT+8". */
export function formatTimeZoneShort(tz: string, now: Date = new Date()): string {
  if (Number.isNaN(now.getTime())) return tz;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(now);
  return parts.find((p) => p.type === 'timeZoneName')?.value ?? tz;
}

/** Public session row: optional year outside the current calendar year in `tz`. */
export function formatPublicSessionWhen(isoUtc: string, tz: string, now: Date = new Date()): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return NOT_A_TIME;
  const nowYear = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric' }).format(now);
  const showYear = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric' }).format(date) !== nowYear;
  const when = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(showYear ? { year: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
  return `${when} ${formatTimeZoneShort(tz, date)}`;
}

/** Day heading for grouped session lists, e.g. "Friday, Jan 3". */
export function formatPublicDayHeading(isoUtc: string, tz: string, now: Date = new Date()): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return NOT_A_TIME;
  const nowYear = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric' }).format(now);
  const opts: Intl.DateTimeFormatOptions = {
    timeZone: tz,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    ...(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric' }).format(date) !== nowYear ? { year: 'numeric' } : {}),
  };
  return new Intl.DateTimeFormat('en-US', opts).format(date);
}

export function clipSms(text: string, max = 160): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

export const DEFAULT_TZ = 'America/Chicago';

/** True for an IANA zone Intl accepts, e.g. "America/Denver". */
export function isValidTimeZone(tz: string): boolean {
  if (!tz || !tz.includes('/')) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
