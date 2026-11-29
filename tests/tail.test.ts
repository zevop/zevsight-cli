import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { SeenIds, TAIL_PROTOCOL, TailClient, TailEnded, tailUrl } from '../src/lib/tail.js';

/** A stand-in for the engine's /v1/tail, driven by each test. */
async function engine(onConn: (ws: WebSocket, frames: any[], n: number) => void) {
  const wss = new WebSocketServer({ port: 0, handleProtocols: (p) => (p.has(TAIL_PROTOCOL) ? TAIL_PROTOCOL : false) });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const subs: any[] = [];
  let n = 0;
  wss.on('connection', (ws, req) => {
    n++;
    const frames: any[] = [];
    ws.on('message', (d) => {
      const f = JSON.parse(String(d));
      frames.push(f);
      if (f.type === 'subscribe') subs.push({ ...f, path: req.url, protocol: ws.protocol, ua: req.headers['user-agent'] });
    });
    onConn(ws, frames, n);
  });
  return { url: `http://127.0.0.1:${(wss.address() as { port: number }).port}`, subs, close: () => new Promise((r) => wss.close(r)) };
}

const line = (id: string, receivedAt: string) => ({ id, ts: receivedAt, received_at: receivedAt, service: 'api', environment: 'production', severity: 'info', body: { message: id } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanup) await f();
  cleanup = [];
});

describe('live tail', () => {
  it('authenticates in the first frame, subscribes, and reconnects with resume_from, dropping the overlap', async () => {
    const e = await engine((ws, frames, n) => {
      const go = () => {
        if (!frames.some((f) => f.type === 'subscribe')) return setTimeout(go, 5);
        if (n === 1) {
          ws.send(JSON.stringify({ type: 'lines', lines: [line('a', '2026-11-29T10:00:00.000Z'), line('b', '2026-11-29T10:00:01.000Z')] }));
          setTimeout(() => ws.terminate(), 20); // the connection drops
        } else {
          // The catch-up repeats b (2 s overlap), then a new line.
          ws.send(JSON.stringify({ type: 'lines', lines: [line('b', '2026-11-29T10:00:01.000Z'), line('c', '2026-11-29T10:00:02.000Z')] }));
          ws.send(JSON.stringify({ type: 'caught_up' }));
        }
      };
      go();
    });
    cleanup.push(e.close);
    const got: string[] = [];
    const notices: string[] = [];
    const client = new TailClient({
      engineUrl: e.url,
      token: 'zsr_key',
      sub: { projects: ['all'], q: 'level:>=warn', environments: ['production'] },
      onLine: (ev) => got.push(ev.id),
      onNotice: (n) => notices.push(n.kind),
      maxBackoffMs: 50,
    });
    const done = client.run();
    for (let i = 0; i < 100 && got.length < 3; i++) await wait(20);
    client.stop();
    await done;
    expect(got).toEqual(['a', 'b', 'c']);
    expect(client.connections).toBe(2);
    expect(e.subs[0]).toMatchObject({ path: '/v1/tail', protocol: TAIL_PROTOCOL, projects: ['all'], q: 'level:>=warn', environments: ['production'] });
    expect(e.subs[0].resume_from).toBeUndefined();
    expect(e.subs[0].ua).toMatch(/^zevsight-cli\//);
    expect(e.subs[1].resume_from).toBe('2026-11-29T10:00:01.000Z');
    expect(notices).toEqual(expect.arrayContaining(['connected', 'reconnecting', 'caught_up']));
  });

  it('sends the key only in the auth frame, never in the URL', async () => {
    let first: any;
    const e = await engine((ws, frames) => {
      ws.once('message', () => (first = frames[0]));
    });
    cleanup.push(e.close);
    const client = new TailClient({ engineUrl: e.url, token: 'zsr_secret', sub: { projects: ['all'] }, onLine: () => {} });
    const done = client.run();
    for (let i = 0; i < 50 && !first; i++) await wait(10);
    client.stop();
    await done;
    expect(first).toEqual({ type: 'auth', token: 'zsr_secret' });
    expect(tailUrl(e.url)).not.toContain('zsr_');
  });

  it('stops for good on 4401 (a key that no longer works)', async () => {
    const e = await engine((ws) => setTimeout(() => ws.close(4401, 'credential not valid'), 10));
    cleanup.push(e.close);
    const client = new TailClient({ engineUrl: e.url, token: 'zsr_bad', sub: { projects: ['all'] }, onLine: () => {}, maxBackoffMs: 10 });
    const err = await client.run().catch((x) => x);
    expect(err).toBeInstanceOf(TailEnded);
    expect(err.exitCode).toBe(4);
    expect(client.connections).toBe(1);
  });

  it('tail URLs are wss, or ws only to localhost', () => {
    expect(tailUrl('https://eu.zevsight.com')).toBe('wss://eu.zevsight.com/v1/tail');
    expect(tailUrl('http://localhost:3082/')).toBe('ws://localhost:3082/v1/tail');
    expect(() => tailUrl('http://eu.zevsight.com')).toThrow(/Refusing/);
  });

  it('remembers a bounded number of ids', () => {
    const s = new SeenIds(2);
    expect([s.add('a'), s.add('a'), s.add('b'), s.add('c'), s.add('a')]).toEqual([true, false, true, true, true]);
  });
});
