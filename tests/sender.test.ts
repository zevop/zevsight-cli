import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { lineToEvent } from '../src/lib/lines.js';
import { ingestEndpoint, retryAfterMs, Sender } from '../src/lib/sender.js';

type Call = { url: string; headers: Record<string, string>; events: any[] };

/** A fetch that records each request and answers from a script. */
function fakeFetch(answer: (call: Call, n: number) => { status: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const raw = init.body as Buffer | string;
    const text = headers['content-encoding'] === 'gzip' ? gunzipSync(raw as Buffer).toString() : String(raw);
    const call = { url, headers, events: JSON.parse(text).events };
    calls.push(call);
    const a = answer(call, calls.length);
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status, headers: a.headers });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

const ev = (i: number, pad = 0) => lineToEvent(`line ${i}${'x'.repeat(pad)}`, { service: 'jobs', environment: 'production' })!;
const ok = (c: Call) => ({ status: 202, body: { accepted: c.events.length } });

describe('batching like @zevsight/node', () => {
  it('sends a batch at 500 lines, then the rest on flush, in order, one request at a time', async () => {
    const f = fakeFetch(ok);
    const s = new Sender({ endpoint: 'https://ingest.example.com/', key: 'zsi_x', fetch: f.impl, flushIntervalMs: 60_000 });
    for (let i = 0; i < 1203; i++) await s.add(ev(i));
    const stats = await s.flush();
    expect(f.calls.map((c) => c.events.length)).toEqual([500, 500, 203]);
    expect(f.calls.flatMap((c) => c.events.map((e) => e.body.message))).toEqual(Array.from({ length: 1203 }, (_, i) => `line ${i}`));
    expect(stats).toMatchObject({ accepted: 1203, failed: 0, rejected: 0, batches: 3 });
    expect(f.calls[0]!.url).toBe('https://ingest.example.com/v1/ingest/events');
    expect(f.calls[0]!.headers.authorization).toBe('Bearer zsi_x');
    expect(f.calls[0]!.headers['user-agent']).toMatch(/^zevsight-cli\//);
    expect(f.calls[0]!.headers['content-encoding']).toBe('gzip');
    expect(new Set(f.calls.map((c) => c.headers['idempotency-key'])).size).toBe(3);
  });

  it('also cuts a batch at the byte limit, and flushes a slow trickle on a timer', async () => {
    const f = fakeFetch(ok);
    const s = new Sender({ endpoint: 'https://i.example.com', key: 'k', fetch: f.impl, maxBatchBytes: 10_000, flushIntervalMs: 20 });
    for (let i = 0; i < 6; i++) await s.add(ev(i, 3000));
    expect(f.calls.length).toBeGreaterThanOrEqual(1);
    await s.add(ev(99));
    await new Promise((r) => setTimeout(r, 80));
    const before = f.calls.length;
    expect(f.calls.at(-1)!.events.at(-1).body.message).toBe('line 99');
    await s.flush();
    expect(f.calls.length).toBe(before);
    expect(f.calls.every((c) => JSON.stringify(c.events).length < 20_000)).toBe(true);
  });

  it('retries 503 with the same Idempotency-Key and honours Retry-After', async () => {
    const f = fakeFetch((c, n) => (n < 3 ? { status: 503, body: { code: 'UNAVAILABLE', message: 'Queue full' }, headers: { 'retry-after': '0' } } : ok(c)));
    const s = new Sender({ endpoint: 'https://i.example.com', key: 'k', fetch: f.impl });
    await s.add(ev(1));
    const stats = await s.flush();
    expect(f.calls).toHaveLength(3);
    expect(new Set(f.calls.map((c) => c.headers['idempotency-key'])).size).toBe(1);
    expect(stats.accepted).toBe(1);
  });

  it('splits a batch on 413 and counts refused lines', async () => {
    const f = fakeFetch((c) => (c.events.length > 2 ? { status: 413 } : { status: 202, body: { accepted: c.events.length - 1, rejected: [{ index: 0, field: 'ts', message: 'Too old' }] } }));
    const s = new Sender({ endpoint: 'https://i.example.com', key: 'k', fetch: f.impl });
    for (let i = 0; i < 4; i++) await s.add(ev(i));
    const stats = await s.flush();
    expect(f.calls.map((c) => c.events.length)).toEqual([4, 2, 2]);
    expect(f.calls[1]!.headers['idempotency-key']).toMatch(/\.1$/);
    expect(stats).toMatchObject({ accepted: 2, rejected: 2, failed: 0 });
    expect(stats.reasons[0]).toBe('ts: Too old');
  });

  it('follows one WRONG_REGION to the endpoint it names', async () => {
    const f = fakeFetch((c) =>
      c.url.startsWith('https://ingest.zevsight.com') ? { status: 421, body: { code: 'WRONG_REGION', message: 'Other region', endpoint: 'https://us.ingest.zevsight.com' } } : ok(c),
    );
    const s = new Sender({ endpoint: 'https://ingest.zevsight.com', key: 'k', fetch: f.impl });
    await s.add(ev(1));
    const stats = await s.flush();
    expect(f.calls.map((c) => new URL(c.url).host)).toEqual(['ingest.zevsight.com', 'us.ingest.zevsight.com']);
    expect(stats.accepted).toBe(1);
  });

  it('stops on a refused key and reports what was lost', async () => {
    const f = fakeFetch(() => ({ status: 401, body: { code: 'UNAUTHENTICATED', message: 'This credential is not valid.' } }));
    const s = new Sender({ endpoint: 'https://i.example.com', key: 'k', fetch: f.impl });
    await s.add(ev(1));
    const stats = await s.flush();
    expect(s.fatal?.status).toBe(401);
    expect(stats).toMatchObject({ accepted: 0, failed: 1, lastError: 'This credential is not valid.' });
  });

  it('refuses to send a key over plain http except to localhost', () => {
    expect(() => new Sender({ endpoint: 'http://ingest.example.com', key: 'k' })).toThrow(/Refusing/);
    expect(() => new Sender({ endpoint: 'http://localhost:3081', key: 'k' })).not.toThrow();
  });
});

describe('ingest endpoint and Retry-After', () => {
  it('uses the flag, then the region, then the saved host', () => {
    expect(ingestEndpoint('http://localhost:3081/', undefined)).toBe('http://localhost:3081');
    expect(ingestEndpoint(undefined, 'eu')).toBe('https://ingest.zevsight.com');
    expect(ingestEndpoint(undefined, 'us')).toBe('https://us.ingest.zevsight.com');
    expect(ingestEndpoint(undefined, undefined, 'ingest.example.com')).toBe('https://ingest.example.com');
  });
  it('reads seconds and dates', () => {
    expect(retryAfterMs('3')).toBe(3000);
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(3000);
  });
});
