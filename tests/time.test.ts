import { describe, expect, it } from 'vitest';
import { parseDuration, parseTime, snoozeMinutes, timeRange } from '../src/lib/time.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');

describe('durations', () => {
  it('reads units and combinations', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('30m')).toBe(1_800_000);
    expect(parseDuration('1h30m')).toBe(5_400_000);
    expect(parseDuration('2d')).toBe(172_800_000);
    expect(parseDuration('1w')).toBe(604_800_000);
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('1.5h')).toBe(5_400_000);
    expect(parseDuration('10 min')).toBe(600_000);
  });
  it('refuses junk and bare numbers unless a unit is implied', () => {
    expect(() => parseDuration('5q')).toThrow(/isn't a duration/);
    expect(() => parseDuration('1h and a bit')).toThrow();
    expect(() => parseDuration('30')).toThrow(/needs a unit/);
    expect(parseDuration('30', 'm')).toBe(1_800_000);
  });
});

describe('times and ranges', () => {
  it('reads durations ago, now, dates and RFC 3339', () => {
    expect(parseTime('15m', NOW).toISOString()).toBe('2026-11-29T11:45:00.000Z');
    expect(parseTime('now', NOW).getTime()).toBe(NOW);
    expect(parseTime('2026-11-01', NOW).toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(parseTime('2026-11-29T09:30:00+01:00', NOW).toISOString()).toBe('2026-11-29T08:30:00.000Z');
    expect(() => parseTime('yesterday', NOW)).toThrow(/isn't a time/);
  });
  it('--since wins, defaults to an hour, and checks the order', () => {
    expect(timeRange({}, '1h', NOW)).toEqual({ from: '2026-11-29T11:00:00.000Z' });
    expect(timeRange({ since: '2h', from: '2026-01-01' }, '1h', NOW)).toEqual({ from: '2026-11-29T10:00:00.000Z' });
    expect(timeRange({ from: '3h', to: '1h' }, '1h', NOW)).toEqual({ from: '2026-11-29T09:00:00.000Z', to: '2026-11-29T11:00:00.000Z' });
    // --since counts back from --to.
    expect(timeRange({ since: '30m', to: '2026-11-29T10:00:00Z' }, '1h', NOW).from).toBe('2026-11-29T09:30:00.000Z');
    expect(() => timeRange({ from: '1h', to: '2h' }, '1h', NOW)).toThrow(/before its end/);
  });
  it('snoozes 5 minutes to 24 hours, bare numbers in minutes', () => {
    expect(snoozeMinutes('30m')).toBe(30);
    expect(snoozeMinutes('2h')).toBe(120);
    expect(snoozeMinutes('45')).toBe(45);
    expect(() => snoozeMinutes('2m')).toThrow(/between 5 minutes and 24 hours/);
    expect(() => snoozeMinutes('25h')).toThrow();
  });
});
