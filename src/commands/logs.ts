import { enc } from '../lib/api.js';
import { CliError, ctx } from '../lib/context.js';
import { c, info, printJson, warn } from '../lib/output.js';
import { buildQuery, envList, formatEvent, resolveProjects, type EventOut, type FilterFlags } from '../lib/query.js';
import { engine, session } from '../lib/session.js';
import { timeRange } from '../lib/time.js';

export interface SearchOptions extends FilterFlags {
  since?: string;
  from?: string;
  to?: string;
  limit?: string;
  project?: string;
  ids?: boolean;
  attrs?: boolean;
  newestFirst?: boolean;
}

const PAGE_MAX = 1000;

export function parseLimit(v: string | undefined, def: number, max: number): number {
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new CliError(`--limit is a whole number from 1 to ${max}.`, undefined, 2);
  return n;
}

/** `zevsight logs search <query…>`: GET /v1/query/logs, following the cursor up to --limit. */
export async function logsSearchCommand(words: string[], o: SearchOptions): Promise<void> {
  const limit = parseLimit(o.limit, 100, 10_000);
  const range = timeRange(o, '1h');
  const s = await session();
  const project = resolveProjects(o.project, s.entry).join(',');
  const q = buildQuery(o, words);
  const env = envList(o.env).join(',');
  const events: EventOut[] = [];
  let cursor: string | undefined;
  let next: string | null = null;
  let stats: any = null;
  let truncated = false;
  do {
    const page: any = await engine('GET', '/v1/query/logs', {
      query: { project, from: range.from, to: range.to, q, env, limit: Math.min(PAGE_MAX, limit - events.length), cursor },
    });
    events.push(...(page.events ?? []));
    next = page.next_cursor ?? null;
    cursor = next ?? undefined;
    stats = page.stats;
    truncated ||= !!page.stats?.truncated;
  } while (cursor && events.length < limit);

  if (ctx.json) return printJson({ events, next_cursor: next, stats: { ...stats, truncated }, query: { project, q, env: env || null, ...range } });
  if (!events.length) {
    console.error(c.dim(`No matching lines between ${new Date(range.from).toLocaleString()} and ${range.to ? new Date(range.to).toLocaleString() : 'now'}.`));
    if (truncated) warn('The search stopped at your plan’s scan limit; narrow the range or the query.');
    return;
  }
  // Oldest first, so the newest line is the last one on screen (like tail).
  const ordered = o.newestFirst ? events : [...events].reverse();
  for (const ev of ordered) console.log(formatEvent(ev, { withDate: true, ids: o.ids, attrs: o.attrs }));
  info(`${events.length} line${events.length === 1 ? '' : 's'}${next ? ' (more: raise --limit or narrow the range)' : ''}${stats?.elapsed_ms != null ? ` · ${stats.elapsed_ms} ms` : ''}`);
  if (truncated) warn('The search stopped at your plan’s scan limit; there may be more. Narrow the range or the query.');
}

/** `zevsight logs context <id>`: the lines around one event. */
export async function logsContextCommand(id: string, o: { project?: string; before?: string; after?: string; attrs?: boolean }): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new CliError('An event id is a UUID.', 'Get one with `zevsight logs search … --ids` (or --json).', 2);
  }
  const s = await session();
  const project = resolveProjects(o.project, s.entry).join(',');
  const r: any = await engine('GET', `/v1/query/logs/${enc(id)}/context`, {
    query: { project, before: parseLimit(o.before, 20, 500), after: parseLimit(o.after, 20, 500) },
  });
  if (ctx.json) return printJson(r);
  for (const ev of (r.events ?? []) as EventOut[]) {
    const line = formatEvent(ev, { withDate: true, attrs: o.attrs });
    console.log(ev.id === r.anchor?.id ? `${c.bold('›')} ${c.bold(line)}` : `  ${line}`);
  }
}
