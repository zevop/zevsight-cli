import { ctx } from '../lib/context.js';
import { ago, c, printJson, table } from '../lib/output.js';
import { envList, resolveProjects } from '../lib/query.js';
import { engine, session } from '../lib/session.js';

interface CheckStatus {
  check_id: string;
  /** Older engines leave these out. */
  name?: string;
  kind?: string;
  target?: string;
  state: 'up' | 'degraded' | 'down' | 'unknown' | 'paused';
  since: string | null;
  regions: Record<string, { status: string; at: string; latency_ms: number; error: string | null }>;
  uptime: Record<string, number | null>;
  latency: { p50_ms: number | null; p95_ms: number | null };
  last_result_at: string | null;
}

const STATE: Record<string, (s: string) => string> = {
  up: (s) => c.green(s),
  degraded: (s) => c.yellow(s),
  down: (s) => c.red(s),
  unknown: (s) => c.dim(s),
  paused: (s) => c.dim(s),
};

/** The engine sends uptime as a percentage, rounded to 3 decimals. */
const pct = (v: number | null | undefined) => (v == null ? '–' : `${Number(v.toFixed(3))}%`);
const ms = (v: number | null | undefined) => (v == null ? '–' : `${Math.round(v)} ms`);

/** `zevsight checks status`: every uptime check the key reads, worst first. */
export async function checksStatusCommand(o: { project?: string; env?: string; down?: boolean }): Promise<void> {
  const s = await session();
  const r = await engine<{ checks: CheckStatus[] }>('GET', '/v1/checks/status', {
    query: { project: resolveProjects(o.project, s.entry).join(','), env: envList(o.env).join(',') },
  });
  const order = { down: 0, degraded: 1, unknown: 2, up: 3, paused: 4 };
  const checks = [...r.checks].filter((x) => !o.down || x.state === 'down' || x.state === 'degraded').sort((a, b) => order[a.state] - order[b.state]);
  if (ctx.json) return printJson({ checks });
  if (!checks.length) return console.log(o.down ? `${c.green('✓')} Every check is up.` : 'No uptime checks for this key.');
  table(
    ['CHECK', 'NAME', 'TARGET', 'STATE', 'SINCE', '24H', '7D', '30D', 'P95', 'REGIONS'],
    checks.map((x) => [
      x.check_id,
      x.name ?? '',
      c.dim(x.target ?? ''),
      (STATE[x.state] ?? String)(x.state),
      ago(x.since),
      pct(x.uptime['24h']),
      pct(x.uptime['7d']),
      pct(x.uptime['30d']),
      ms(x.latency.p95_ms),
      Object.entries(x.regions)
        .map(([k, v]) => `${k}:${(STATE[v.status] ?? String)(v.status)}${v.error ? c.dim(` ${v.error}`) : ''}`)
        .join(' '),
    ]),
  );
  const down = checks.filter((x) => x.state === 'down').length;
  if (down) process.exitCode = 1;
}
