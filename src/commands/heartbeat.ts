import { CliError, ctx, currentLogin } from '../lib/context.js';
import { pingBase, ping, runWithHeartbeat, type PingKind } from '../lib/heartbeat.js';
import { c, printJson, warn } from '../lib/output.js';
import { ingestEndpoint } from '../lib/sender.js';
import { parseDuration } from '../lib/time.js';

function ingestHost(o: { endpoint?: string; region?: string }): string {
  let saved: string | undefined;
  try {
    saved = currentLogin().entry?.ingestHost;
  } catch {
    saved = undefined;
  }
  return ingestEndpoint(o.endpoint, o.region, saved);
}

async function readStdinIfPiped(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const ch of process.stdin) chunks.push(ch as Buffer);
  const s = Buffer.concat(chunks).toString('utf8').trim();
  return s || undefined;
}

/**
 * `zevsight heartbeat ping|start|fail <token-or-url>`: one ping. The
 * token (or ping URL) is the credential, so no login is needed. Exits 1
 * when the ping wasn't recorded (a cron line can `|| true` it).
 */
export async function heartbeatPingCommand(kind: PingKind, tokenOrUrl: string, o: { message?: string; stdin?: boolean; endpoint?: string; region?: string }): Promise<void> {
  const base = pingBase(tokenOrUrl, ingestHost(o));
  const note = o.message ?? (o.stdin ? await readStdinIfPiped() : undefined) ?? (kind === 'fail' ? 'failed' : undefined);
  const r = await ping(base, kind, note);
  if (ctx.json) printJson({ ok: r.ok, kind, status: r.status ?? null, message: r.message ?? null });
  else if (r.ok) console.error(`${c.green('✓')} ${kind === 'ok' ? 'Success' : kind === 'start' ? 'Start' : 'Failure'} ping recorded`);
  if (!r.ok) {
    if (r.status === 404) throw new CliError('No heartbeat has this token. It may have been rotated or deleted.', 'Copy the ping URL from the heartbeat in ZevSight.', 3);
    throw new CliError(`The ping wasn't recorded: ${(r.message ?? 'no answer').replace(/\.$/, '')}.`);
  }
}

/**
 * `zevsight heartbeat run <token> -- <command…>`: start, run, then ok or
 * fail with the exit code and the end of the output. Exits with the
 * command's own exit code, so cron and CI see what the job did.
 */
export async function heartbeatRunCommand(tokenOrUrl: string, command: string[], o: { start?: boolean; timeout?: string; endpoint?: string; region?: string }): Promise<void> {
  if (!command.length) throw new CliError('Give the command to run after --.', 'zevsight heartbeat run hb_… -- ./backup.sh --full', 2);
  const base = pingBase(tokenOrUrl, ingestHost(o));
  const r = await runWithHeartbeat({
    base,
    command: command[0]!,
    args: command.slice(1),
    start: o.start !== false,
    timeoutMs: o.timeout ? parseDuration(o.timeout) : undefined,
    onWarn: (m) => warn(m),
  });
  if (ctx.json) process.stderr.write(`${JSON.stringify({ exitCode: r.exitCode, durationMs: r.durationMs, pinged: r.pinged })}\n`);
  process.exitCode = r.exitCode;
}
