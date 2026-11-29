import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Against a running stack (npm run test:integration), never in CI:
 *
 *   ZS_IT_API_KEY      a read key with the respond permission (zsr_…)
 *   ZS_IT_INGEST_KEY   an ingest token for a project that key reads (zsi_…)
 *   ZS_IT_API_URL      backend (default http://localhost:3080)
 *   ZS_IT_ENGINE_URL   engine query host (default http://localhost:3082)
 *   ZS_IT_INGEST_URL   engine ingest host (default http://localhost:3081)
 */
const run = process.env.ZS_INTEGRATION === '1' && !!process.env.ZS_IT_API_KEY && !!process.env.ZS_IT_INGEST_KEY;
const API = process.env.ZS_IT_API_URL ?? 'http://localhost:3080';
const ENGINE = process.env.ZS_IT_ENGINE_URL ?? 'http://localhost:3082';
const INGEST = process.env.ZS_IT_INGEST_URL ?? 'http://localhost:3081';
const dir = mkdtempSync(join(tmpdir(), 'zevsight-it-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function zs(args: string[], stdin = '', env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(__dirname, '../dist/index.js'), ...args], {
      env: { ...process.env, ZEVSIGHT_API_URL: API, ZEVSIGHT_CONFIG_DIR: dir, NO_COLOR: '1', ZEVSIGHT_API_KEY: '', ZEVSIGHT_NO_UPDATE_NOTIFIER: '1', ...env },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(stdin);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.runIf(run)('against the local stack', () => {
  const marker = `cli-it-${Date.now().toString(36)}`;
  const ingest = { ZEVSIGHT_INGEST_KEY: process.env.ZS_IT_INGEST_KEY!, ZEVSIGHT_ENDPOINT: INGEST };

  it('logs in with --with-token', async () => {
    const r = await zs(['login', '--with-token', '--engine-url', ENGINE], process.env.ZS_IT_API_KEY!);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Logged in to /);
  });

  it('sends lines from stdin and finds them with logs search', async () => {
    const lines = [`plain ${marker}`, JSON.stringify({ level: 50, msg: `json ${marker}`, route: '/it' })].join('\n');
    const sent = await zs(['send', '--service', 'cli-it', '--env', 'staging'], lines, ingest);
    expect(sent.code, sent.err).toBe(0);
    let found: any[] = [];
    for (let i = 0; i < 20 && found.length < 2; i++) {
      await sleep(500);
      found = JSON.parse((await zs(['--json', 'logs', 'search', marker, '--since', '10m', '--service', 'cli-it'])).out).events;
    }
    expect(found.map((e) => e.body.message).sort()).toEqual([`json ${marker}`, `plain ${marker}`]);
    expect(found.find((e) => e.body.message.startsWith('json')).severity).toBe('error');
    const ctx = await zs(['--json', 'logs', 'context', found[0].id]);
    expect(JSON.parse(ctx.out).anchor.id).toBe(found[0].id);
  });

  it('tails for a few seconds and sees new lines', async () => {
    const tail = zs(['--json', 'tail', '--service', 'cli-it', '--for', '6s', marker]);
    await sleep(2000);
    for (let i = 0; i < 3; i++) await zs(['send', '--service', 'cli-it', '--env', 'staging', `tail ${i} ${marker}`], '', ingest);
    const r = await tail;
    expect(r.code, r.err).toBe(0);
    const got = r.out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).body.message);
    expect(got).toEqual([0, 1, 2].map((i) => `tail ${i} ${marker}`));
  });
});
