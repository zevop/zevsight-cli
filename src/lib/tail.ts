import WebSocket from 'ws';
import { assertSafeTransport, USER_AGENT } from './api.js';
import type { EventOut } from './query.js';
import { backoff } from './sender.js';

export const TAIL_PROTOCOL = 'zevsight.tail.v1';

export interface TailSubscription {
  projects: string[];
  q?: string;
  environments?: string[];
}

export type TailNotice =
  | { kind: 'connected'; attempt: number }
  | { kind: 'caught_up' }
  | { kind: 'lagging'; skipped: number }
  | { kind: 'reconnecting'; inMs: number; code?: number; reason?: string }
  | { kind: 'unavailable'; message: string };

export interface TailOptions {
  engineUrl: string;
  token: string;
  sub: TailSubscription;
  onLine: (ev: EventOut) => void;
  onNotice?: (n: TailNotice) => void;
  /** For tests: a WebSocket constructor. */
  WebSocketImpl?: typeof WebSocket;
  /** Longest wait between reconnects. Default 30 s. */
  maxBackoffMs?: number;
}

/** Close codes that a reconnect won't fix (engine api/openapi.yaml, tail). */
export const FATAL_CLOSE: Record<number, { message: string; exitCode: number }> = {
  4400: { message: 'The engine refused the filter.', exitCode: 2 },
  4401: { message: 'The key is not valid (revoked, expired, or not a read key).', exitCode: 4 },
  4403: { message: 'This key can’t read one of those projects.', exitCode: 3 },
  4429: { message: 'Too many live tails are open for this workspace.', exitCode: 1 },
};

export class TailEnded extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** Ids already printed, so the catch-up overlap after a reconnect isn't shown twice. */
export class SeenIds {
  private set = new Set<string>();
  private order: string[] = [];
  constructor(private readonly max = 20_000) {}
  /** True the first time an id is seen. */
  add(id: string): boolean {
    if (this.set.has(id)) return false;
    this.set.add(id);
    this.order.push(id);
    if (this.order.length > this.max) this.set.delete(this.order.shift()!);
    return true;
  }
}

export function tailUrl(engineUrl: string): string {
  const u = new URL(`${engineUrl.replace(/\/+$/, '')}/v1/tail`);
  u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
  assertSafeTransport(u, true, 'ZEVSIGHT_ENGINE_URL');
  return u.toString();
}

/**
 * Live tail over the engine's WebSocket (/v1/tail, subprotocol
 * zevsight.tail.v1). Sends the key in the first frame (never in the URL),
 * subscribes, and on a dropped connection reconnects with backoff and
 * `resume_from` = the newest `received_at` shown, so nothing is missed; the
 * overlap the engine sends is dropped by id. Resolves on `stop()`, rejects
 * with TailEnded on a close a reconnect won't fix.
 */
export class TailClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private lastReceivedAt: string | undefined;
  private readonly seen = new SeenIds();
  private finish!: (err?: Error) => void;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** How many connections were opened (tests). */
  connections = 0;

  constructor(private readonly o: TailOptions) {}

  run(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.finish = (err) => (err ? reject(err) : resolve());
      this.connect();
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try {
      this.ws?.close(1000, 'bye');
    } catch {
      /* already closed */
    }
    this.finish();
  }

  private connect(): void {
    if (this.stopped) return;
    const WS = this.o.WebSocketImpl ?? WebSocket;
    const ws = new WS(tailUrl(this.o.engineUrl), TAIL_PROTOCOL, { headers: { 'user-agent': USER_AGENT }, handshakeTimeout: 15_000 });
    this.ws = ws;
    let opened = false;
    ws.on('open', () => {
      opened = true;
      this.connections++;
      ws.send(JSON.stringify({ type: 'auth', token: this.o.token }));
      ws.send(
        JSON.stringify({
          type: 'subscribe',
          projects: this.o.sub.projects,
          ...(this.o.sub.q ? { q: this.o.sub.q } : {}),
          ...(this.o.sub.environments?.length ? { environments: this.o.sub.environments } : {}),
          ...(this.lastReceivedAt ? { resume_from: this.lastReceivedAt } : {}),
        }),
      );
      this.o.onNotice?.({ kind: 'connected', attempt: this.attempt });
    });
    ws.on('message', (data) => {
      let f: any;
      try {
        f = JSON.parse(String(data));
      } catch {
        return;
      }
      // A frame that arrives means the connection works: reset the backoff.
      this.attempt = 0;
      switch (f?.type) {
        case 'lines':
          for (const ev of (f.lines ?? []) as EventOut[]) {
            if (!ev?.id || !this.seen.add(ev.id)) continue;
            if (ev.received_at && (!this.lastReceivedAt || ev.received_at > this.lastReceivedAt)) this.lastReceivedAt = ev.received_at;
            this.o.onLine(ev);
          }
          break;
        case 'caught_up':
          this.o.onNotice?.({ kind: 'caught_up' });
          break;
        case 'lagging':
          if (typeof f.resume_from === 'string' && (!this.lastReceivedAt || f.resume_from > this.lastReceivedAt)) this.lastReceivedAt = f.resume_from;
          this.o.onNotice?.({ kind: 'lagging', skipped: Number(f.skipped ?? 0) });
          break;
        case 'error':
          if (f.error?.code === 'UNAVAILABLE') this.o.onNotice?.({ kind: 'unavailable', message: String(f.error.message ?? 'Catch-up failed') });
          break;
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      // An HTTP answer instead of an upgrade: 426, 503, a proxy's 404…
      const status = res.statusCode ?? 0;
      res.resume();
      if (this.ws === ws) this.ws = null; // the close that follows is handled here
      ws.terminate();
      if (status === 401 || status === 403 || status === 404 || status === 426) {
        this.end(new TailEnded(`The engine refused the live tail (HTTP ${status}).`, status === 401 ? 4 : 1));
      } else this.retry(undefined, `HTTP ${status}`);
    });
    ws.on('error', () => {
      /* 'close' follows and decides */
    });
    ws.on('close', (code, reasonBuf) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      const reason = reasonBuf?.toString() || undefined;
      const fatal = FATAL_CLOSE[code];
      if (fatal) return this.end(new TailEnded(reason ? `${fatal.message} (${reason})` : fatal.message, fatal.exitCode, code));
      this.retry(opened ? code : undefined, reason);
    });
  }

  private retry(code?: number, reason?: string): void {
    if (this.stopped || this.reconnectTimer) return;
    const inMs = backoff(this.attempt++, this.o.maxBackoffMs ?? 30_000);
    this.o.onNotice?.({ kind: 'reconnecting', inMs, code, reason });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, inMs);
  }

  private end(err: TailEnded): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.finish(err);
  }
}
