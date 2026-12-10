import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Drives the real `zevsight` binary against a stand-in for the backend's
 * GET /v1/key and notes, and the engine's query and alerts routes.
 */
const KEY_A = `zsr_${'a'.repeat(40)}`;
const KEY_B = `zsr_${'b'.repeat(40)}`;
const ALERT = '01937a4e-8c2f-7d3a-9b1e-4f6a2c8d0e5b';
const info = (key: string) => {
  const a = key === KEY_A;
  return {
    key: { id: a ? 'key_a' : 'key_b', name: a ? 'laptop' : 'ops', kind: 'read', display: `${key.slice(0, 12)}…`, reach: a ? 'projects' : 'workspace', permission: a ? 'read' : 'respond', used_by: 'cli', created_by: 'Ada Obi', created_at: '2026-11-01T00:00:00Z', expires_at: null, needs_review: false },
    workspace: a ? { id: 'org_acme', name: 'Acme', slug: 'acme' } : { id: 'org_globex', name: 'Globex', slug: 'globex' },
    region: { key: 'eu', name: 'European Union', api_host: 'eu.zevsight.com', ingest_host: 'ingest.zevsight.com' },
    projects: [{ id: a ? 'prj_shop' : 'prj_ops', name: a ? 'Shop' : 'Ops' }],
    targets: null,
  };
};
const EVENT = (id: string, msg: string, ts: string) => ({ id, project: 'prj_shop', service: 'api', environment: 'production', type: 'log', ts, received_at: ts, severity: 'error', body: { message: msg }, attrs: { route: '/v1/pay' } });
const seen: Array<{ method: string; path: string; query: Record<string, string>; auth: string | null; body: any }> = [];
let server: Server;
let base: string;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'zevsight-cli-test-'));
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const auth = req.headers.authorization ?? null;
      seen.push({ method: req.method!, path: url.pathname, query: Object.fromEntries(url.searchParams), auth, body: body ? JSON.parse(body) : null });
      const send = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      const key = auth?.replace(/^Bearer /, '');
      if (url.pathname === '/v1/key') {
        if (key === KEY_A || key === KEY_B) return send(200, info(key));
        return send(401, { error: { code: 'unauthenticated', message: 'This key is not valid. It may have been revoked or have expired.' } });
      }
      if (key !== KEY_A && key !== KEY_B) return send(401, { code: 'UNAUTHENTICATED', message: 'This credential is not valid.' });
      if (url.pathname === '/v1/query/logs') {
        // Two pages: newest first, the cursor leads to the older one.
        if (!url.searchParams.get('cursor')) return send(200, { events: [EVENT('e3', 'third', '2026-11-29T10:00:03Z'), EVENT('e2', 'second', '2026-11-29T10:00:02Z')], next_cursor: 'c2', stats: { rows_scanned: 10, elapsed_ms: 4, truncated: false } });
        return send(200, { events: [EVENT('e1', 'first', '2026-11-29T10:00:01Z')], next_cursor: null, stats: { rows_scanned: 10, elapsed_ms: 3, truncated: false } });
      }
      if (url.pathname === '/v1/alerts' && req.method === 'GET') return send(200, { alerts: [{ id: ALERT, state: 'firing', rule: { id: 'rule_1', name: 'Checkout errors', kind: 'log' }, severity: 'sev2', project: 'prj_ops', started_at: '2026-11-29T09:58:00Z', cause: '5xx > 2%', targets: [{ service: 'checkout', environment: 'production' }] }] });
      if (url.pathname === `/v1/alerts/${ALERT}/acknowledge`) {
        if (key === KEY_A) return send(403, { code: 'FORBIDDEN', message: 'Create a key with the respond permission.' });
        return send(200, { alert: { id: ALERT, state: 'acknowledged', rule: { name: 'Checkout errors' } } });
      }
      if (url.pathname === `/v1/alerts/${ALERT}/snooze`) return send(200, { alert: { id: ALERT, state: 'firing', rule: { name: 'Checkout errors' }, snoozed_until: '2026-11-29T11:00:00Z' } });
      if (url.pathname === '/v1/incidents/inc_42/notes') return send(201, { id: 'iev_1', incident_id: 'inc_42', alert_id: ALERT, at: '2026-11-29T10:00:00Z', author: 'API key · ops (created by Ada Obi)' });
      if (url.pathname === '/v1/checks/status')
        return send(200, { checks: [{ check_id: 'chk_api', name: 'Checkout API', kind: 'http', target: 'https://api.shop.test/health', service: 'api', environment: 'production', state: 'degraded', since: '2026-11-29T09:00:00Z', regions: {}, uptime: { '24h': 99.5 }, latency: { p50_ms: 80, p95_ms: 200 }, last_result_at: null }] });
      if (url.pathname === '/v1/heartbeats/status')
        return send(200, {
          heartbeats: [
            { heartbeat_id: 'hb_ok', name: 'Hourly sync', service: 'sync', environment: 'production', state: 'up', last_ping_at: new Date(Date.now() - 600_000).toISOString(), last_ping_status: 'ok', next_expected_at: new Date(Date.now() + 3_000_000).toISOString(), expected_interval_s: 3600, grace_s: 300 },
            { heartbeat_id: 'hb_late', name: 'Nightly backup', service: 'backup', environment: 'production', state: 'late', last_ping_at: '2026-11-27T02:00:00Z', last_ping_status: 'ok', next_expected_at: '2026-11-28T02:00:00Z', expected_interval_s: 86400, grace_s: 600 },
          ],
        });
      send(404, { code: 'NOT_FOUND', message: 'nope' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function zs(args: string[], opts: { stdin?: string; env?: Record<string, string> } = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(__dirname, '../dist/index.js'), ...args], {
      env: { ...process.env, ZEVSIGHT_API_URL: base, ZEVSIGHT_ENGINE_URL: base, ZEVSIGHT_CONFIG_DIR: dir, NO_COLOR: '1', ZEVSIGHT_API_KEY: '', ZEVSIGHT_NO_UPDATE_NOTIFIER: '1', ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(opts.stdin ?? '');
  });
}

describe('zevsight CLI', () => {
  it('login --with-token reads the key from stdin, checks it, saves it 0600', async () => {
    const r = await zs(['login', '--with-token'], { stdin: `${KEY_A}\n` });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Logged in to Acme with key “laptop” \(read, 1 project\)/);
    const call = seen.findLast((s) => s.path === '/v1/key')!;
    expect(call.auth).toBe(`Bearer ${KEY_A}`);
    const file = join(dir, 'config.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, 'utf8')).workspaces[0]).toMatchObject({ id: 'org_acme', name: 'Acme', keyId: 'key_a', region: 'eu', apiHost: 'eu.zevsight.com' });
  });

  it('keeps one login per workspace; workspace use switches; -w picks one for a command', async () => {
    expect((await zs(['login', '--with-token'], { stdin: KEY_B })).code).toBe(0);
    const list = JSON.parse((await zs(['--json', 'workspace', 'list'])).out);
    expect(list.map((w: any) => [w.name, w.active])).toEqual([
      ['Acme', false],
      ['Globex', true],
    ]);
    expect(JSON.stringify(list)).not.toContain(KEY_A); // no secrets in the list
    expect((await zs(['workspace', 'use', 'acme'])).out).toMatch(/Now using Acme/);
    const who = JSON.parse((await zs(['--json', '-w', 'globex', 'whoami'])).out);
    expect(who.workspace.name).toBe('Globex');
    expect((await zs(['workspace', 'use', 'nope'])).code).toBe(3);
  });

  it('a bad key is refused with exit 4, and an ingest token is explained', async () => {
    const bad = await zs(['login', '--with-token'], { stdin: `zsr_${'c'.repeat(40)}` });
    expect(bad.code).toBe(4);
    expect(bad.err).toMatch(/That key didn't work: This key is not valid/);
    const ingest = await zs(['login', '--with-token'], { stdin: `zsi_${'c'.repeat(40)}` });
    expect(ingest.code).toBe(4);
    expect(ingest.err).toMatch(/ingest token/);
    expect(seen.filter((s) => s.auth?.includes('zsi_'))).toHaveLength(0); // never sent anywhere
  });

  it('logs search builds the query, follows the cursor, prints oldest first', async () => {
    const r = await zs(['logs', 'search', '"connection reset"', '--service', 'api', '--level', 'error', '--env', 'production', '--since', '2h', '-p', 'shop']);
    expect(r.code, r.err).toBe(0);
    const lines = r.out.trim().split('\n');
    expect(lines.map((l) => l.split('  ').at(-2))).toEqual(['first', 'second', 'third']);
    expect(lines[0]).toMatch(/ERROR {2}api\/production {2}first {2}route=\/v1\/pay$/);
    const calls = seen.filter((s) => s.path === '/v1/query/logs');
    expect(calls.at(-2)!.query).toMatchObject({ project: 'prj_shop', q: 'service:api level:>=error "connection reset"', env: 'production', limit: '100' });
    expect(calls.at(-1)!.query.cursor).toBe('c2');
    const span = Date.parse(calls.at(-2)!.query.from!);
    expect(Math.abs(Date.now() - 2 * 3600_000 - span)).toBeLessThan(60_000);
    expect(r.err).toMatch(/3 lines/);
  });

  it('--json prints the events for scripts', async () => {
    const r = await zs(['--json', 'logs', 'search', 'x', '-n', '2']);
    const data = JSON.parse(r.out);
    expect(data.events.map((e: any) => e.id)).toEqual(['e3', 'e2']);
    expect(data.next_cursor).toBe('c2');
  });

  it('respond actions need a respond key; ids can be shortened', async () => {
    const readOnly = await zs(['alerts', 'ack', ALERT.slice(0, 8)]);
    expect(readOnly.code).toBe(1);
    expect(readOnly.err).toMatch(/respond permission/);
    const ok = await zs(['-w', 'globex', 'alerts', 'ack', ALERT.slice(0, 8)]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toMatch(/Acknowledged: Checkout errors/);
    const snooze = await zs(['-w', 'globex', 'alerts', 'snooze', ALERT, '--for', '1h']);
    expect(snooze.code, snooze.err).toBe(0);
    expect(seen.findLast((s) => s.path.endsWith('/snooze'))!.body).toEqual({ minutes: 60 });
    const list = await zs(['-w', 'globex', 'alerts', 'list']);
    expect(list.out).toMatch(/01937a4e\tfiring\tsev2\t.+\tOps\tcheckout\/production\tCheckout errors · 5xx > 2%/);
  });

  it('checks status names each check and its target', async () => {
    const r = await zs(['checks', 'status']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/chk_api\tCheckout API\thttps:\/\/api\.shop\.test\/health\tdegraded/);
  });

  it('heartbeats status: worst first, exits 1 when one is late', async () => {
    const r = await zs(['heartbeats', 'status']);
    expect(r.code).toBe(1);
    expect(r.out.split('\n')[0]).toMatch(/^hb_late\tNightly backup\tlate/);
    expect(r.out).toMatch(/hb_ok\tHourly sync\tup\t10m ago/);
    const late = await zs(['--json', 'hb', 'status', '--late']);
    expect(JSON.parse(late.out).heartbeats.map((h: any) => h.heartbeat_id)).toEqual(['hb_late']);
    expect(seen.findLast((s) => s.path === '/v1/heartbeats/status')).toBeTruthy();
  });

  it('incidents note posts Markdown to the backend', async () => {
    const r = await zs(['-w', 'globex', 'incidents', 'note', 'inc_42', 'Rolled', 'back', 'the', 'deploy']);
    expect(r.code, r.err).toBe(0);
    expect(seen.findLast((s) => s.path === '/v1/incidents/inc_42/notes')!.body).toEqual({ text: 'Rolled back the deploy' });
    const empty = await zs(['-w', 'globex', 'incidents', 'note', 'inc_42']);
    expect(empty.code).toBe(2);
  });

  it('ZEVSIGHT_API_KEY overrides saved logins; a bad one exits 4; JSON errors on stderr', async () => {
    const r = await zs(['--json', 'logs', 'search', 'x'], { env: { ZEVSIGHT_API_KEY: `zsr_${'d'.repeat(40)}` } });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.err).error.message).toMatch(/not valid/);
  });

  it('usage errors exit 2', async () => {
    expect((await zs(['logs', 'search', 'x', '--since', 'soon'])).code).toBe(2);
    expect((await zs(['nope'])).code).toBe(2);
    expect((await zs(['--help'])).code).toBe(0);
  });

  it('logout forgets the login here', async () => {
    const r = await zs(['logout']);
    expect(r.out).toMatch(/Logged out of Acme/);
    expect(r.err).toMatch(/still works until revoked/);
    expect((await zs(['--json', 'workspace', 'list'])).out).toContain('Globex');
    await zs(['logout', '--all']);
    const after = await zs(['logs', 'search', 'x']);
    expect(after.code).toBe(4);
    expect(after.err).toMatch(/not logged in/);
  });
});
