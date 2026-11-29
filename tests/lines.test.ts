import { describe, expect, it } from 'vitest';
import { lineToEvent, slug } from '../src/lib/lines.js';

const d = { service: 'jobs', environment: 'production' };
const now = new Date('2026-11-29T12:00:00Z');

describe('stdin lines to events', () => {
  it('sends text as the message, with the defaults', () => {
    const ev = lineToEvent('backup finished in 42s\r', { ...d, severity: 'info' }, now)!;
    expect(ev).toMatchObject({ type: 'log', service: 'jobs', environment: 'production', ts: now.toISOString(), severity: 'info', body: { message: 'backup finished in 42s' } });
    expect(ev.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(lineToEvent('   ', d, now)).toBeNull();
  });
  it('maps a pino line like the Node SDK transport', () => {
    const ev = lineToEvent(
      JSON.stringify({ level: 50, time: 1795867200000, pid: 42, hostname: 'web-1', msg: 'payment failed', route: '/v1/pay', req: { method: 'POST', headers: { a: 1 } }, err: { message: 'boom', stack: 's' }, trace_id: '4bf92f3577b34da6a3ce929d0e0e4736' }),
      d,
      now,
    )!;
    expect(ev.severity).toBe('error');
    expect(ev.ts).toBe(new Date(1795867200000).toISOString());
    expect(ev.body.message).toBe('payment failed');
    expect(ev.attrs).toEqual({ route: '/v1/pay', 'req.method': 'POST' });
    expect(ev.body.fields).toEqual({ req: { headers: { a: 1 } }, err: { message: 'boom', stack: 's' } });
    expect(ev.resource).toEqual({ 'host.name': 'web-1', 'process.pid': '42' });
    expect(ev.trace_id).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
  });
  it('reads level names, keeps unknown ones, falls back to --level', () => {
    expect(lineToEvent('{"level":"warning","message":"slow"}', d, now)!.severity).toBe('warn');
    const odd = lineToEvent('{"level":"loud","msg":"x"}', { ...d, severity: 'info' }, now)!;
    expect(odd.severity).toBe('info');
    expect(odd.attrs).toEqual({ level: 'loud' });
    expect(lineToEvent('{"msg":"x","time":1795867200}', d, now)!.ts).toBe(new Date(1795867200000).toISOString());
  });
  it('uses the error message when there is no msg; --text keeps JSON as text', () => {
    expect(lineToEvent('{"err":{"message":"boom"}}', d, now)!.body.message).toBe('boom');
    expect(lineToEvent('{"msg":"x"}', { ...d, parseJson: false }, now)!.body.message).toBe('{"msg":"x"}');
    expect(lineToEvent('{not json', d, now)!.body.message).toBe('{not json');
    expect(lineToEvent('[1,2]', d, now)!.body.message).toBe('[1,2]');
  });
  it('slugs service names', () => {
    expect(slug('Checkout Service', 'x')).toBe('checkout-service');
    expect(slug('!!!', 'unknown')).toBe('unknown');
  });
});
