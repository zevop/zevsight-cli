import { CliError } from './context.js';

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  sec: 1000,
  m: 60_000,
  min: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/**
 * "90s", "30m", "1h", "2d", "1w", "1h30m" to milliseconds. A bare number
 * is minutes when `bareUnit` says so (snooze), otherwise refused.
 */
export function parseDuration(input: string, bareUnit?: 'm' | 's'): number {
  const s = input.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) {
    if (!bareUnit) throw new CliError(`"${input}" needs a unit, like 30m, 1h or 2d.`, undefined, 2);
    return Math.round(Number(s) * UNIT_MS[bareUnit]!);
  }
  const re = /(\d+(?:\.\d+)?)\s*(ms|sec|min|hr|s|m|h|d|w)/g;
  let total = 0;
  let consumed = 0;
  for (const m of s.matchAll(re)) {
    total += Number(m[1]) * UNIT_MS[m[2]!]!;
    consumed += m[0].replace(/\s+/g, "").length;
  }
  if (!total || consumed !== s.replace(/\s+/g, '').length) {
    throw new CliError(`"${input}" isn't a duration.`, 'Use a number and a unit: 90s, 30m, 1h, 2d, 1w (or 1h30m).', 2);
  }
  return Math.round(total);
}

/**
 * A point in time: "now", a duration meaning that long ago ("15m", "2d"),
 * an RFC 3339 time, or a date (YYYY-MM-DD, midnight UTC).
 */
export function parseTime(input: string, now: number = Date.now()): Date {
  const s = input.trim();
  if (s.toLowerCase() === 'now') return new Date(now);
  if (/^\d+(\.\d+)?\s*(ms|sec|min|hr|s|m|h|d|w)/i.test(s) && !/^\d{4}-/.test(s)) {
    return new Date(now - parseDuration(s));
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00Z`);
  const d = new Date(s);
  if (Number.isNaN(d.getTime()) || !/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    throw new CliError(`"${input}" isn't a time.`, 'Use a duration ago (15m, 2h, 7d), now, a date (2026-11-29) or an RFC 3339 time (2026-11-29T09:00:00Z).', 2);
  }
  return d;
}

/** --since, --from and --to to the query's from/to. `since` wins over `from`. */
export function timeRange(o: { since?: string; from?: string; to?: string }, defaultSince = '1h', now: number = Date.now()): { from: string; to?: string } {
  const to = o.to ? parseTime(o.to, now) : undefined;
  const from = o.since ? new Date((to?.getTime() ?? now) - parseDuration(o.since)) : o.from ? parseTime(o.from, now) : new Date(now - parseDuration(defaultSince));
  if (to && from.getTime() >= to.getTime()) throw new CliError('The start of the range must be before its end.', undefined, 2);
  return { from: from.toISOString(), ...(to ? { to: to.toISOString() } : {}) };
}

/** Whole minutes for a snooze: 5 to 1440 (the engine's limits). */
export function snoozeMinutes(input: string): number {
  const mins = Math.round(parseDuration(input, 'm') / 60_000);
  if (mins < 5 || mins > 1440) throw new CliError('A snooze is between 5 minutes and 24 hours.', `Got ${input}.`, 2);
  return mins;
}
