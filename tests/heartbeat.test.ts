import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exitCodeOf, pingBase, runWithHeartbeat } from '../src/lib/heartbeat.js';

const TOKEN = `hb_${'a'.repeat(32)}`;
let server: Server;
let base: string;
const pings: Array<{ path: string; method: string; body: string }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      pings.push({ path: req.url!, method: req.method!, body });
      if (req.url!.includes('missing')) return res.writeHead(404, { 'content-type': 'application/json' }).end('{"code":"NOT_FOUND","message":"No heartbeat monitor has this URL."}');
      res.writeHead(200, { 'content-type': 'text/plain' }).end('OK');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

describe('ping URLs', () => {
  it('builds from a token, or takes a full URL with or without /start or /fail', () => {
    expect(pingBase(TOKEN, 'https://ingest.zevsight.com/')).toBe(`https://ingest.zevsight.com/h/${TOKEN}`);
    expect(pingBase(`https://ingest.zevsight.com/h/${TOKEN}/fail`, 'x')).toBe(`https://ingest.zevsight.com/h/${TOKEN}`);
    expect(() => pingBase('zsr_notatoken', 'https://x')).toThrow(/heartbeat token/);
    expect(() => pingBase('https://example.com/elsewhere', 'https://x')).toThrow(/ping URL/);
    expect(() => pingBase(`http://example.com/h/${TOKEN}`, 'x')).toThrow(/Refusing/);
  });
});

describe('heartbeat run', () => {
  const node = process.execPath;
  const run = (script: string, extra: Partial<Parameters<typeof runWithHeartbeat>[0]> = {}) =>
    runWithHeartbeat({ base: `${base}/h/${TOKEN}`, command: node, args: ['-e', script], ...extra });

  it('pings start then ok, and exits 0', async () => {
    pings.length = 0;
    const r = await run('process.stdout.write("done")');
    expect(r.exitCode).toBe(0);
    expect(pings.map((p) => p.path)).toEqual([`/h/${TOKEN}/start`, `/h/${TOKEN}`]);
  });

  it('keeps the exit code and sends it with the end of the output as the fail note', async () => {
    pings.length = 0;
    const r = await run('console.error("disk full"); process.exit(3)');
    expect(r.exitCode).toBe(3);
    expect(pings.at(-1)).toMatchObject({ path: `/h/${TOKEN}/fail`, method: 'POST' });
    expect(pings.at(-1)!.body).toMatch(/^exit 3 after [\d.]+ s\n\ndisk full$/);
  });

  it('a signal is 128 + its number; a missing command is 127; a timeout fails the job', async () => {
    expect(exitCodeOf(null, 'SIGTERM')).toBe(143);
    expect(exitCodeOf(null, 'SIGKILL')).toBe(137);
    const missing = await runWithHeartbeat({ base: `${base}/h/${TOKEN}`, command: 'definitely-not-a-command-zs', args: [], start: false });
    expect(missing.exitCode).toBe(127);
    pings.length = 0;
    const slow = await run('setTimeout(() => {}, 10000)', { timeoutMs: 200, start: false });
    expect(slow.exitCode).toBe(143);
    expect(pings.map((p) => p.path)).toEqual([`/h/${TOKEN}/fail`]);
    expect(pings[0]!.body).toMatch(/^timed out after 0 s/);
  });

  it('a ping that fails never changes the exit code', async () => {
    const warnings: string[] = [];
    const r = await runWithHeartbeat({ base: `${base}/h/missing`, command: node, args: ['-e', 'process.exit(0)'], onWarn: (m) => warnings.push(m) });
    expect(r.exitCode).toBe(0);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/start ping: No heartbeat monitor has this URL\. Running/);
    const bad = await runWithHeartbeat({ base: `${base}/h/missing`, command: node, args: ['-e', 'process.exit(9)'], start: false });
    expect(bad.exitCode).toBe(9);
  });
});
