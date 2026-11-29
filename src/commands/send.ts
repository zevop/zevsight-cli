import { createInterface } from 'node:readline';
import { CliError, ctx, currentLogin } from '../lib/context.js';
import { parseSeverity, SEVERITIES } from '../lib/levels.js';
import { lineToEvent, slug } from '../lib/lines.js';
import { c, printJson, warn } from '../lib/output.js';
import { ingestEndpoint, Sender } from '../lib/sender.js';

export interface SendOptions {
  service?: string;
  env?: string;
  level?: string;
  endpoint?: string;
  region?: string;
  /** --text: every line is the message as written, even if it looks like JSON. */
  text?: boolean;
  /** Also print each line to stdout (tee). */
  tee?: boolean;
}

/** The saved login's ingest host, when there is one (never required). */
function savedIngestHost(): string | undefined {
  try {
    return currentLogin().entry?.ingestHost;
  } catch {
    return undefined;
  }
}

/**
 * `zevsight send`: lines from stdin (or the words given) to ZevSight with
 * an ingest token. NDJSON from a JSON logger is mapped field by field;
 * anything else is sent as the message. Exits 1 if any line wasn't stored.
 */
export async function sendCommand(words: string[], o: SendOptions): Promise<void> {
  const key = process.env.ZEVSIGHT_INGEST_KEY?.trim();
  if (!key) {
    throw new CliError(
      'Set ZEVSIGHT_INGEST_KEY to an ingest token (zsi_…).',
      'Create one on the service in ZevSight: Services › your service › Connect.',
      4,
    );
  }
  if (!key.startsWith('zsi_')) {
    throw new CliError('ZEVSIGHT_INGEST_KEY must be an ingest token (zsi_…).', 'API keys (zsr_…) read; only ingest tokens send.', 4);
  }
  const severity = o.level ? parseSeverity(o.level) : undefined;
  if (o.level && !severity) throw new CliError(`"${o.level}" isn't a level.`, `Use one of ${SEVERITIES.join(', ')}.`, 2);
  const service = slug(o.service ?? process.env.ZEVSIGHT_SERVICE, 'unknown');
  const environment = slug(o.env ?? process.env.ZEVSIGHT_ENVIRONMENT, 'production');
  if (o.service && service === 'unknown') throw new CliError(`"${o.service}" can't be a service name.`, 'Use lower-case letters, digits, dots, dashes and underscores.', 2);

  const sender = new Sender({
    endpoint: ingestEndpoint(o.endpoint, o.region, savedIngestHost()),
    key,
    onWarn: (m) => warn(m),
  });
  const defaults = { service, environment, severity, parseJson: !o.text };
  let read = 0;

  if (words.length) {
    const ev = lineToEvent(words.join(' '), defaults);
    if (ev) {
      read++;
      await sender.add(ev);
    }
  } else {
    if (process.stdin.isTTY) console.error(c.dim('Reading lines from the terminal; Ctrl-D to send and finish.'));
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      if (o.tee) process.stdout.write(`${line}\n`);
      const ev = lineToEvent(line, defaults);
      if (!ev) continue;
      read++;
      await sender.add(ev);
      if (sender.fatal) break;
    }
  }
  const stats = await sender.flush();
  const lost = stats.failed + stats.rejected;
  if (ctx.json) printJson({ lines: read, accepted: stats.accepted, rejected: stats.rejected, failed: stats.failed, batches: stats.batches, endpoint: sender.endpoint, service, environment, reasons: stats.reasons, error: stats.lastError ?? null, quota: stats.quota ?? null });
  else if (!o.tee || lost) {
    const where = c.dim(`${service}/${environment}`);
    if (!lost) console.error(`${c.green('✓')} Sent ${stats.accepted} line${stats.accepted === 1 ? '' : 's'} to ${where}`);
    else {
      console.error(`${c.red('✗')} ${stats.accepted} of ${read} line${read === 1 ? '' : 's'} stored in ${where}; ${stats.rejected ? `${stats.rejected} refused` : ''}${stats.rejected && stats.failed ? ', ' : ''}${stats.failed ? `${stats.failed} not delivered` : ''}.`);
      for (const r of stats.reasons) console.error(c.dim(`  ${r}`));
      if (stats.lastError) console.error(c.dim(`  ${stats.lastError}`));
    }
    if (stats.quota && stats.quota.state !== 'warning') warn(`This project is ${stats.quota.state === 'over' ? 'over' : 'near'} its monthly ingest (${Math.round(stats.quota.used_ratio * 100)}%).`);
  }
  if (sender.fatal) throw new CliError(sender.fatal.message, sender.fatal.status === 401 ? 'Check ZEVSIGHT_INGEST_KEY.' : undefined, sender.fatal.status === 401 ? 4 : 1);
  if (lost) process.exitCode = 1;
}
