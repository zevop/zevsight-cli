import { gzip as gzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import { assertSafeTransport, isLoopback, USER_AGENT } from './api.js';
import type { WireEvent } from './lines.js';
import { uuidv7 } from './uuidv7.js';

const gzip = promisify(gzipCb);

/** The engine's hard limit per request (engine ADR 0001). */
const SERVER_MAX_EVENTS = 5000;
/** Smaller bodies go uncompressed: gzip costs more than it saves. */
const GZIP_MIN_BYTES = 1024;

export interface SenderOptions {
  endpoint: string;
  key: string;
  /** Send when this many lines are waiting. Default 500, at most 5,000. */
  maxBatchEvents?: number;
  /** …or this many bytes. Default 1 MiB. */
  maxBatchBytes?: number;
  /** …or this long after the first waiting line. Default 1 s. */
  flushIntervalMs?: number;
  maxRetries?: number;
  /** Give up on a batch rather than wait longer than this for Retry-After. */
  maxRetryAfterMs?: number;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
  /** Called for problems worth a line on stderr. */
  onWarn?: (message: string) => void;
}

export interface SendStats {
  accepted: number;
  rejected: number;
  failed: number;
  batches: number;
  /** The last error that cost lines, for the summary. */
  lastError?: string;
  /** Rejected lines' reasons (first few). */
  reasons: string[];
  quota?: { used_ratio: number; state: string };
}

type Queued = { ev: WireEvent; bytes: number };
type Batch = { key: string; events: Queued[] };
type Attempt =
  | { kind: 'done' }
  | { kind: 'retry'; afterMs?: number; message: string }
  | { kind: 'split' }
  | { kind: 'redirect'; endpoint: string }
  | { kind: 'fail'; message: string; status?: number; code?: string };

/**
 * Batches lines to POST /v1/ingest/events the way @zevsight/node does: a
 * batch every second, or sooner at 500 lines or 1 MiB; one request at a
 * time so lines arrive in order; gzip over 1 KiB; every line has its
 * UUIDv7 and every batch an Idempotency-Key, so a retry stores nothing
 * twice. 408, 429 and 5xx retry with backoff (honouring Retry-After), 413
 * splits the batch, a WRONG_REGION 421 follows the endpoint it names once.
 *
 * Unlike the SDK, `add` waits while a full batch is being sent, so reading
 * a large file through stdin never buffers more than one batch ahead.
 */
export class Sender {
  endpoint: string;
  readonly stats: SendStats = { accepted: 0, rejected: 0, failed: 0, batches: 0, reasons: [] };
  private readonly key: string;
  private readonly o: Required<Omit<SenderOptions, 'endpoint' | 'key' | 'fetch' | 'onWarn'>>;
  private readonly fetchImpl: typeof fetch;
  private readonly onWarn: (m: string) => void;
  private queue: Queued[] = [];
  private queueBytes = 0;
  private draining: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private redirected = false;

  constructor(opts: SenderOptions) {
    this.endpoint = opts.endpoint.replace(/\/+$/, '');
    this.key = opts.key;
    this.o = {
      maxBatchEvents: Math.min(Math.max(opts.maxBatchEvents ?? 500, 1), SERVER_MAX_EVENTS),
      maxBatchBytes: opts.maxBatchBytes ?? 1 << 20,
      flushIntervalMs: opts.flushIntervalMs ?? 1000,
      maxRetries: opts.maxRetries ?? 10,
      maxRetryAfterMs: opts.maxRetryAfterMs ?? 5 * 60_000,
      requestTimeoutMs: opts.requestTimeoutMs ?? 15_000,
    };
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.onWarn = opts.onWarn ?? (() => {});
    assertSafeTransport(new URL(this.endpoint), true, 'ZEVSIGHT_ENDPOINT');
  }

  get pending(): number {
    return this.queue.length;
  }

  /** Queue one event. Resolves at once, or after a full batch has gone. */
  async add(ev: WireEvent): Promise<void> {
    const bytes = Buffer.byteLength(JSON.stringify(ev));
    this.queue.push({ ev, bytes });
    this.queueBytes += bytes;
    if (this.queue.length >= this.o.maxBatchEvents || this.queueBytes >= this.o.maxBatchBytes) {
      await this.kick();
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.kick();
      }, this.o.flushIntervalMs);
    }
  }

  /** Send everything queued. Resolves when it is delivered or given up. */
  async flush(): Promise<SendStats> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.queue.length > 0 || this.draining) await this.kick();
    return this.stats;
  }

  private kick(): Promise<void> {
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = null;
      });
    }
    return this.draining;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.take();
      await this.deliver(batch);
    }
  }

  private take(): Batch {
    const events: Queued[] = [];
    let bytes = 0;
    while (
      this.queue.length > 0 &&
      events.length < this.o.maxBatchEvents &&
      (events.length === 0 || bytes + this.queue[0]!.bytes <= this.o.maxBatchBytes)
    ) {
      const q = this.queue.shift()!;
      this.queueBytes -= q.bytes;
      bytes += q.bytes;
      events.push(q);
    }
    return { key: `zscli-${uuidv7()}`, events };
  }

  private async deliver(batch: Batch): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const r = await this.send(batch);
      switch (r.kind) {
        case 'done':
          return;
        case 'redirect':
          this.onWarn(`This key belongs to another region; sending to ${r.endpoint} instead.`);
          this.endpoint = r.endpoint;
          continue;
        case 'split': {
          if (batch.events.length < 2) {
            this.lose(1, 'A single line is larger than ZevSight accepts (5 MiB).');
            return;
          }
          const mid = Math.ceil(batch.events.length / 2);
          await this.deliver({ key: `${batch.key}.1`, events: batch.events.slice(0, mid) });
          await this.deliver({ key: `${batch.key}.2`, events: batch.events.slice(mid) });
          return;
        }
        case 'fail':
          this.lose(batch.events.length, r.message);
          // A credential problem won't get better for the next batch.
          if (r.status === 401 || r.status === 403 || r.status === 404) this.fatal = r;
          return;
        case 'retry': {
          if (r.afterMs !== undefined && r.afterMs > this.o.maxRetryAfterMs) {
            this.lose(batch.events.length, `${r.message} (asked to retry in ${Math.round(r.afterMs / 1000)} s; gave up)`);
            return;
          }
          if (attempt >= this.o.maxRetries) {
            this.lose(batch.events.length, `${r.message} (gave up after ${attempt + 1} attempts)`);
            return;
          }
          const delay = r.afterMs ?? backoff(attempt);
          this.onWarn(`${r.message}; retrying in ${(delay / 1000).toFixed(1)} s`);
          await new Promise((res) => setTimeout(res, delay));
        }
      }
    }
  }

  /** Set when the key itself was refused: the caller stops reading input. */
  fatal: { message: string; status?: number; code?: string } | null = null;

  private lose(n: number, message: string): void {
    this.stats.failed += n;
    this.stats.lastError = message;
  }

  private async send(batch: Batch): Promise<Attempt> {
    if (this.fatal) return { kind: 'fail', ...this.fatal };
    const json = JSON.stringify({ events: batch.events.map((q) => q.ev) });
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.key}`,
      'content-type': 'application/json',
      'idempotency-key': batch.key,
      'user-agent': USER_AGENT,
    };
    let body: BodyInit = json;
    if (json.length >= GZIP_MIN_BYTES) {
      body = (await gzip(json)) as unknown as BodyInit;
      headers['content-encoding'] = 'gzip';
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.endpoint}/v1/ingest/events`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(this.o.requestTimeoutMs),
      });
    } catch (err) {
      return { kind: 'retry', message: `Couldn't reach ${this.endpoint}: ${(err as Error).message}` };
    }
    const status = res.status;
    const parsed = await readJson(res);
    const code = typeof parsed?.code === 'string' ? parsed.code : undefined;
    const message = typeof parsed?.message === 'string' ? parsed.message : `HTTP ${status}`;

    if (status === 202 || status === 200) {
      this.stats.batches++;
      const rejected = Array.isArray(parsed?.rejected) ? parsed.rejected.length : 0;
      const accepted = typeof parsed?.accepted === 'number' ? parsed.accepted : batch.events.length - rejected;
      this.stats.accepted += accepted;
      this.noteRejected(parsed?.rejected);
      if (parsed?.quota && typeof parsed.quota.used_ratio === 'number') this.stats.quota = parsed.quota;
      return { kind: 'done' };
    }
    if (status === 400 && Array.isArray(parsed?.rejected)) {
      this.noteRejected(parsed.rejected);
      return { kind: 'done' };
    }
    if (status === 413) return { kind: 'split' };
    if (status === 421 && typeof parsed?.endpoint === 'string' && !this.redirected && followable(parsed.endpoint)) {
      this.redirected = true;
      return { kind: 'redirect', endpoint: parsed.endpoint.replace(/\/+$/, '') };
    }
    if (status === 408 || status === 429 || status >= 500) {
      return { kind: 'retry', afterMs: retryAfterMs(res.headers.get('retry-after')), message };
    }
    return { kind: 'fail', status, code, message };
  }

  private noteRejected(rejected: unknown): void {
    if (!Array.isArray(rejected)) return;
    this.stats.rejected += rejected.length;
    for (const r of rejected as Array<{ index?: number; field?: string; message?: string }>) {
      if (this.stats.reasons.length >= 5) break;
      this.stats.reasons.push(`${r.field ? `${r.field}: ` : ''}${r.message ?? 'refused'}`);
    }
  }
}

function followable(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname));
  } catch {
    return false;
  }
}

/** Exponential backoff with full jitter: 0.5 s, 1 s, 2 s … capped at 30 s. */
export function backoff(attempt: number, cap = 30_000): number {
  const max = Math.min(cap, 500 * 2 ** attempt);
  return Math.floor(max / 2 + Math.random() * (max / 2));
}

/** Retry-After as seconds or an HTTP date, in ms. */
export function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

async function readJson(res: Response): Promise<any> {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/** The ingest host: ZEVSIGHT_ENDPOINT, else the region's (EU keeps the plain host). */
export function ingestEndpoint(explicit: string | undefined, region: string | undefined, savedHost?: string): string {
  const e = explicit?.trim() || process.env.ZEVSIGHT_ENDPOINT?.trim();
  if (e) return e.replace(/\/+$/, '');
  const r = (region || process.env.ZEVSIGHT_REGION || '').trim().toLowerCase();
  if (r) return r === 'eu' ? 'https://ingest.zevsight.com' : `https://${r}.ingest.zevsight.com`;
  if (savedHost) return (/^https?:\/\//.test(savedHost) ? savedHost : `https://${savedHost}`).replace(/\/+$/, '');
  return 'https://ingest.zevsight.com';
}
