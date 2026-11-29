import { CliError, ctx } from '../lib/context.js';
import { c, info, warn } from '../lib/output.js';
import { buildQuery, envList, formatEvent, resolveProjects, type FilterFlags } from '../lib/query.js';
import { session } from '../lib/session.js';
import { TailClient, TailEnded } from '../lib/tail.js';
import { parseDuration } from '../lib/time.js';

export interface TailOptions extends FilterFlags {
  project?: string;
  ids?: boolean;
  attrs?: boolean;
  /** Stop after this long (scripts, CI). */
  for?: string;
}

/**
 * `zevsight tail [query…]`: live lines as they arrive. Ctrl-C stops it;
 * a dropped connection reconnects and resumes from the last line shown.
 * With --json, one event per line (NDJSON) for piping.
 */
export async function tailCommand(words: string[], o: TailOptions): Promise<void> {
  const s = await session();
  const projects = resolveProjects(o.project, s.entry);
  const q = buildQuery(o, words);
  const stopAfter = o.for ? parseDuration(o.for) : undefined;
  let lines = 0;
  let connectedOnce = false;
  const client = new TailClient({
    engineUrl: s.engineUrl,
    token: s.key,
    sub: { projects, q: q || undefined, environments: envList(o.env) },
    onLine: (ev) => {
      lines++;
      if (ctx.json) process.stdout.write(`${JSON.stringify(ev)}\n`);
      else console.log(formatEvent(ev, { ids: o.ids, attrs: o.attrs }));
    },
    onNotice: (n) => {
      if (ctx.json && n.kind !== 'reconnecting') return;
      switch (n.kind) {
        case 'connected':
          if (!connectedOnce) info(`Tailing ${projects.includes('all') ? 'every project' : projects.join(', ')}${q ? ` · ${q}` : ''}${o.env ? ` · env ${o.env}` : ''}. Ctrl-C to stop.`);
          else info('Reconnected; catching up from the last line shown…');
          connectedOnce = true;
          break;
        case 'caught_up':
          break;
        case 'lagging':
          if (n.skipped < 0) warn('More than 10,000 lines matched while disconnected; use `zevsight logs search` for the gap.');
          else if (n.skipped > 0) warn(`Skipped ${n.skipped} lines to keep up. Narrow the filter to see them all.`);
          break;
        case 'reconnecting':
          console.error(c.dim(`Connection lost${n.code ? ` (${n.code}${n.reason ? ` ${n.reason}` : ''})` : n.reason ? ` (${n.reason})` : ''}; reconnecting in ${(n.inMs / 1000).toFixed(1)} s…`));
          break;
        case 'unavailable':
          warn(`Couldn't fetch the lines missed while disconnected (${n.message}); showing new lines.`);
          break;
      }
    },
  });
  const stop = () => client.stop();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const timer = stopAfter ? setTimeout(stop, stopAfter) : null;
  try {
    await client.run();
  } catch (err) {
    if (err instanceof TailEnded) throw new CliError(err.message, err.code === 4401 ? 'Check the key with `zevsight whoami`.' : undefined, err.exitCode);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  if (!ctx.json && stopAfter) info(`${lines} line${lines === 1 ? '' : 's'}.`);
}
