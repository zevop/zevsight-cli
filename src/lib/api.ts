import { CliError } from './context.js';
import { VERSION } from './version.js';

/** An answer from ZevSight that isn't a success, with its own code and message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** The engine reads the family from this (internal/auth/keyuse.go: "ZevSight CLI"). */
export const USER_AGENT = `zevsight-cli/${VERSION} (node ${process.version}; ${process.platform})`;

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** A bearer credential, or nothing. */
  token?: string | null;
  timeoutMs?: number;
  /** Which setting names the address, for the "couldn't reach" hint. */
  hostSetting?: string;
}

/**
 * One call to ZevSight. The engine answers errors as `{code, message, …}`
 * and the backend as `{error: {code, message}}`; both become ApiError.
 */
export async function request<T = any>(base: string, method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const url = new URL(base.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`));
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  assertSafeTransport(url, !!opts.token, opts.hostSetting);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': USER_AGENT,
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
  } catch (err) {
    throw unreachable(url, err, opts.hostSetting);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw toApiError(res.status, data, res.headers.get('retry-after'));
  return data as T;
}

export function toApiError(status: number, data: any, retryAfter?: string | null): ApiError {
  const e = data && typeof data === 'object' ? (data.error && typeof data.error === 'object' ? data.error : data) : {};
  const { code, message, ...details } = e as { code?: string; message?: string } & Record<string, unknown>;
  if (retryAfter) details.retryAfter = retryAfter;
  return new ApiError(status, typeof code === 'string' ? code : `http_${status}`, typeof message === 'string' ? message : `ZevSight answered ${status}.`, details);
}

export function unreachable(url: URL, err: unknown, hostSetting?: string): CliError {
  const e = err as Error & { cause?: { code?: string } };
  if (process.env.ZEVSIGHT_DEBUG) console.error(e);
  const check = hostSetting ? `Check your connection, or ${hostSetting}.` : 'Check your connection.';
  const why = e.name === 'TimeoutError' ? 'The request timed out.' : e.cause?.code ? `${e.cause.code}. ${check}` : check;
  return new CliError(`Couldn't reach ${url.origin}.`, why);
}

export const enc = encodeURIComponent;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host);
}

/** Keys only travel over HTTPS (plain HTTP only to this machine, for development). */
export function assertSafeTransport(url: URL, sendsSecret: boolean, hostSetting?: string): void {
  if (url.protocol === 'https:' || url.protocol === 'wss:') return;
  if ((url.protocol === 'http:' || url.protocol === 'ws:') && LOOPBACK.has(url.hostname)) return;
  if ((url.protocol === 'http:' || url.protocol === 'ws:') && !sendsSecret && process.env.ZEVSIGHT_ALLOW_INSECURE === '1') return;
  throw new CliError(
    `Refusing to talk to ${url.origin} over ${url.protocol.replace(':', '')}.`,
    `Addresses must use https:// (http:// only for localhost).${hostSetting ? ` Check ${hostSetting}.` : ''}`,
  );
}

/** Links are only opened when they're https (or localhost). */
export function safeLink(link: string): boolean {
  try {
    const u = new URL(link);
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
  } catch {
    return false;
  }
}

/** "eu.zevsight.com" or a full URL, to a base URL without a trailing slash. */
export function hostToUrl(host: string): string {
  const h = host.trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(h) ? h : `https://${h}`;
}
