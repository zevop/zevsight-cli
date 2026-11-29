import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { assertSafeTransport, USER_AGENT } from './api.js';
import { CliError } from './context.js';

export type PingKind = 'ok' | 'start' | 'fail';

const NOTE_MAX = 8192;
const TOKEN = /^hb_[A-Za-z0-9]{20,64}$/;

/**
 * The ping URL from what was given: a full ping URL (as the dashboard shows
 * it, `https://ingest.zevsight.com/h/hb_…`, with or without /start or
 * /fail), or the token alone with the ingest host.
 */
export function pingBase(tokenOrUrl: string, ingest: string): string {
  const v = tokenOrUrl.trim();
  if (/^https?:\/\//i.test(v)) {
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      throw new CliError(`"${v}" isn't a URL.`, undefined, 2);
    }
    assertSafeTransport(u, true);
    const path = u.pathname.replace(/\/+$/, '').replace(/\/(start|fail)$/, '');
    if (!/\/h\/[^/]+$/.test(path)) throw new CliError('That URL isn’t a heartbeat ping URL (…/h/<token>).', 'Copy it from the heartbeat in ZevSight.', 2);
    return `${u.origin}${path}`;
  }
  if (!TOKEN.test(v)) throw new CliError('That isn’t a heartbeat token (hb_…) or ping URL.', 'Copy the ping URL from the heartbeat in ZevSight.', 2);
  return `${ingest.replace(/\/+$/, '')}/h/${v}`;
}

export function truncateNote(note: string): string {
  if (Buffer.byteLength(note) <= NOTE_MAX) return note;
  let s = note.slice(0, NOTE_MAX);
  while (Buffer.byteLength(s) > NOTE_MAX) s = s.slice(0, -1);
  return s;
}

export interface PingResult {
  ok: boolean;
  status?: number;
  message?: string;
}

/**
 * One ping. Retries network errors and 5xx twice; never throws, because a
 * monitoring outage must not fail the job.
 */
export async function ping(base: string, kind: PingKind, note?: string, opts: { fetch?: typeof fetch; timeoutMs?: number; retries?: number } = {}): Promise<PingResult> {
  const url = base + (kind === 'ok' ? '' : `/${kind}`);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const retries = opts.retries ?? 2;
  let last: PingResult = { ok: false };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: note ? 'POST' : 'GET',
        headers: { 'user-agent': USER_AGENT, ...(note ? { 'content-type': 'text/plain; charset=utf-8' } : {}) },
        body: note ? truncateNote(note) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      if (res.ok) return { ok: true, status: res.status };
      let message = `HTTP ${res.status}`;
      try {
        const j = JSON.parse(await res.text());
        if (typeof j?.message === 'string') message = j.message;
      } catch {
        /* plain text */
      }
      last = { ok: false, status: res.status, message };
      if (res.status < 500) return last; // unknown token, wrong region: a retry won't help
    } catch (err) {
      last = { ok: false, message: (err as Error).message };
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
  }
  return last;
}

export interface RunOptions {
  base: string;
  command: string;
  args: string[];
  /** Skip the start ping (the run is then not timed). */
  start?: boolean;
  /** Kill the command after this long and report a failure. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Where ping problems are reported; they never change the exit code. */
  onWarn?: (m: string) => void;
}

export interface RunResult {
  /** What to exit with: the command's own code, 128+n for a signal, 127 when it couldn't start. */
  exitCode: number;
  durationMs: number;
  pinged: { start?: PingResult; end: PingResult };
}

/** The last bytes of the command's output, kept for the fail note. */
class Tail {
  private buf = Buffer.alloc(0);
  private cut = false;
  constructor(private readonly max: number) {}
  push(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (this.buf.length > this.max) {
      this.buf = this.buf.subarray(this.buf.length - this.max);
      this.cut = true;
    }
  }
  /** Starts at a whole line when the start was cut off. */
  text(): string {
    const s = this.buf.toString('utf8');
    return this.cut && s.includes('\n') ? s.slice(s.indexOf('\n') + 1) : s;
  }
}

export function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal) return 128 + ((osConstants.signals as Record<string, number>)[signal] ?? 1);
  return 1;
}

/**
 * `zevsight heartbeat run <token> -- <command>`: ping start, run the command
 * with its output passed through, then ping ok (exit 0) or fail with the
 * exit code and the end of its output as the note. Exits with the command's
 * exit code, whatever happened to the pings.
 */
export async function runWithHeartbeat(o: RunOptions): Promise<RunResult> {
  const warn = o.onWarn ?? (() => {});
  const pinged: RunResult['pinged'] = { end: { ok: false } };
  if (o.start !== false) {
    pinged.start = await ping(o.base, 'start', undefined, { fetch: o.fetch });
    if (!pinged.start.ok) warn(`Couldn't send the start ping: ${(pinged.start.message ?? 'no answer').replace(/\.$/, '')}. Running the command anyway.`);
  }
  const started = Date.now();
  const tail = new Tail(4000);
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error; timedOut: boolean }>((resolve) => {
    let timedOut = false;
    const child = spawn(o.command, o.args, { stdio: ['inherit', 'pipe', 'pipe'] });
    child.stdout!.on('data', (d: Buffer) => {
      process.stdout.write(d);
      tail.push(d);
    });
    child.stderr!.on('data', (d: Buffer) => {
      process.stderr.write(d);
      tail.push(d);
    });
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 5000).unref();
        }, o.timeoutMs)
      : null;
    // Pass Ctrl-C and termination on to the job, and report what it does.
    const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
    const onInt = forward('SIGINT');
    const onTerm = forward('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    const done = (r: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => {
      if (timer) clearTimeout(timer);
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      resolve({ ...r, timedOut });
    };
    child.on('error', (error) => done({ code: null, signal: null, error }));
    child.on('close', (code, signal) => done({ code, signal }));
  });
  const durationMs = Date.now() - started;

  let exitCode: number;
  let note: string | undefined;
  if (outcome.error) {
    exitCode = (outcome.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 126;
    note = `Couldn't start ${o.command}: ${outcome.error.message}`;
  } else {
    exitCode = exitCodeOf(outcome.code, outcome.signal);
    if (exitCode !== 0) {
      const why = outcome.timedOut ? `timed out after ${Math.round((o.timeoutMs ?? 0) / 1000)} s` : outcome.signal ? `killed by ${outcome.signal}` : `exit ${exitCode}`;
      const out = tail.text().trim();
      note = `${why} after ${(durationMs / 1000).toFixed(1)} s${out ? `\n\n${out}` : ''}`;
    }
  }
  pinged.end = exitCode === 0 ? await ping(o.base, 'ok', undefined, { fetch: o.fetch }) : await ping(o.base, 'fail', note, { fetch: o.fetch });
  if (!pinged.end.ok) warn(`Couldn't send the ${exitCode === 0 ? 'success' : 'failure'} ping: ${(pinged.end.message ?? 'no answer').replace(/\.$/, '')}.`);
  if (outcome.error) warn(note!);
  return { exitCode, durationMs, pinged };
}
