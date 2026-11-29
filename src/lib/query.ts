import type { WorkspaceEntry } from './config.js';
import { CliError } from './context.js';
import { parseSeverity, SEVERITIES } from './levels.js';
import { c } from './output.js';

export interface FilterFlags {
  service?: string;
  env?: string;
  level?: string;
}

const PLAIN = /^[A-Za-z0-9._/*:-]+$/;

/** A value for a field term: bare when safe, else double-quoted (search grammar). */
export function termValue(v: string): string {
  return PLAIN.test(v) ? v : `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const list = (s: string | undefined) =>
  (s ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * `--level warn` is warn and above (`level:>=warn`); a list
 * (`--level error,fatal`) is exactly those levels.
 */
export function levelTerm(level: string): string {
  const names = list(level).map((l) => {
    const sev = parseSeverity(l);
    if (!sev) throw new CliError(`"${l}" isn't a level.`, `Use one of ${SEVERITIES.join(', ')}.`, 2);
    return sev;
  });
  if (names.length === 0) return '';
  return names.length === 1 ? `level:>=${names[0]}` : `level:${[...new Set(names)].join(',')}`;
}

/**
 * The search expression from the flags and the words typed: `--service`
 * becomes `service:a,b`, `--level` a level term; the rest is passed as is,
 * so the full search syntax works (docs: Search syntax).
 */
export function buildQuery(flags: FilterFlags, words: string[] = []): string {
  const parts: string[] = [];
  const services = list(flags.service);
  if (services.length) parts.push(`service:${services.map(termValue).join(',')}`);
  if (flags.level) parts.push(levelTerm(flags.level));
  const typed = words.join(' ').trim();
  if (typed) parts.push(typed);
  return parts.filter(Boolean).join(' ');
}

export function envList(env: string | undefined): string[] {
  return list(env);
}

/**
 * --project to the engine's `project` parameter: public ids (`prj_…`),
 * names the saved login knows, or `all` (every project the key reads).
 */
export function resolveProjects(flag: string | undefined, entry: WorkspaceEntry | null): string[] {
  const wanted = list(flag ?? entry?.defaultProject ?? 'all');
  if (wanted.length === 0 || wanted.includes('all')) return ['all'];
  return wanted.map((w) => {
    if (/^prj_/.test(w)) return w;
    const known = entry?.projects ?? [];
    const hit = known.find((p) => p.name.toLowerCase() === w.toLowerCase()) ?? known.find((p) => p.id === w);
    if (hit) return hit.id;
    throw new CliError(
      `No project called "${w}" for this key.`,
      known.length ? `Projects: ${known.map((p) => p.name).join(', ')} (or use a prj_… id, or all).` : 'Use a project id (prj_…), or all.',
      3,
    );
  });
}

// ── printing events ──

export interface EventOut {
  id: string;
  type?: string;
  project?: string;
  service?: string;
  environment?: string;
  ts: string;
  received_at?: string;
  severity?: string;
  attrs?: Record<string, string>;
  body?: any;
  trace_id?: string;
}

const LEVEL_STYLE: Record<string, (s: string) => string> = {
  trace: (s) => c.gray(s),
  debug: (s) => c.cyan(s),
  info: (s) => c.green(s),
  warn: (s) => c.yellow(s),
  error: (s) => c.red(s),
  fatal: (s) => c.bgRed.white(s),
};

export function levelLabel(sev: string | undefined): string {
  const name = (sev ?? '').toLowerCase();
  const label = (name || '-').toUpperCase().padEnd(5);
  return (LEVEL_STYLE[name] ?? ((s: string) => c.dim(s)))(label);
}

/** One line of text for an event, whatever its type. */
export function eventMessage(ev: EventOut): string {
  const b = ev.body ?? {};
  if (typeof b.message === 'string') return b.message;
  if (ev.type === 'heartbeat') return `heartbeat ${b.status ?? ''}${b.duration_ms != null ? ` after ${b.duration_ms} ms` : ''}${b.note ? ` · ${firstLine(String(b.note))}` : ''}`.trim();
  if (ev.type === 'check_result') return `check ${b.check_id ?? ''} ${b.status ?? ''} ${b.latency_ms != null ? `${b.latency_ms} ms` : ''} ${b.region ?? ''}${b.error ? ` · ${b.error}` : ''}`.replace(/\s+/g, ' ').trim();
  return JSON.stringify(b);
}

function firstLine(s: string): string {
  const t = s.trim();
  const i = t.indexOf('\n');
  return i < 0 ? t : `${t.slice(0, i)} …`;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Local time; with the date when asked (search spans days, tail doesn't). */
export function formatTs(iso: string, withDate: boolean): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const t = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  return withDate ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${t}` : t;
}

export interface LineOptions {
  withDate?: boolean;
  ids?: boolean;
  attrs?: boolean;
}

export function formatEvent(ev: EventOut, o: LineOptions = {}): string {
  const where = [ev.service, ev.environment].filter(Boolean).join('/');
  const parts = [c.dim(formatTs(ev.ts, !!o.withDate)), levelLabel(ev.severity), c.magenta(where), eventMessage(ev)];
  if (o.attrs !== false && ev.attrs && Object.keys(ev.attrs).length) {
    parts.push(
      c.dim(
        Object.entries(ev.attrs)
          .slice(0, 12)
          .map(([k, v]) => `${k}=${v.length > 80 ? `${v.slice(0, 79)}…` : v}`)
          .join(' '),
      ),
    );
  }
  if (o.ids) parts.unshift(c.dim(ev.id));
  return parts.join('  ');
}
