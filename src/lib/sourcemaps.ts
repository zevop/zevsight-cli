import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { gzip as gzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import { assertSafeTransport, USER_AGENT } from './api.js';

const gzip = promisify(gzipCb);

/** The engine's limit per map, after decompression (engine ADR 0011). */
export const MAX_MAP_BYTES = 32 << 20;

export interface FoundMap {
  /** Absolute path of the .map file. */
  path: string;
  /** The built file it belongs to, as served: assets/index-D1x.js. */
  file: string;
}

/**
 * Every .map file under dir, with the built file each belongs to: the
 * map's path without ".map", relative to dir, behind urlPrefix (for a dir
 * that is served under a sub-path, e.g. "assets/" or "static/js/").
 */
export async function findMaps(dir: string, urlPrefix = ''): Promise<FoundMap[]> {
  let prefix = urlPrefix.trim();
  if (prefix.includes('://')) prefix = new URL(prefix).pathname;
  prefix = prefix.replace(/^\/+|\/+$/g, '');
  if (prefix) prefix += '/';
  const out: FoundMap[] = [];
  async function walk(d: string): Promise<void> {
    for (const ent of await readdir(d, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      const p = join(d, ent.name);
      if (ent.isDirectory()) await walk(p);
      else if (ent.isFile() && ent.name.endsWith('.map')) {
        const rel = relative(dir, p).split(sep).join('/');
        out.push({ path: p, file: prefix + rel.slice(0, -'.map'.length) });
      }
    }
  }
  await walk(dir);
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

export interface UploadOptions {
  endpoint: string;
  key: string;
  release: string;
  dist?: string;
  /** Uploads at once (default 3; the engine takes 4 per gateway). */
  concurrency?: number;
  maxRetries?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface UploadResult {
  file: string;
  ok: boolean;
  bytes?: number;
  sourcesContent?: boolean;
  error?: string;
  /** 401/403: the key is wrong; no point uploading the rest. */
  fatal?: boolean;
}

/** One map to POST /v1/sourcemaps, retrying 429 and 5xx with backoff. */
export async function uploadMap(m: FoundMap, o: UploadOptions): Promise<UploadResult> {
  const f = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const size = (await stat(m.path)).size;
  if (size > MAX_MAP_BYTES) return { file: m.file, ok: false, error: `over 32 MiB (${Math.round(size / 1048576)} MiB)` };
  const body = await gzip(await readFile(m.path));
  const url = new URL(`${o.endpoint}/v1/sourcemaps`);
  url.searchParams.set('release', o.release);
  url.searchParams.set('file', m.file);
  if (o.dist) url.searchParams.set('dist', o.dist);
  assertSafeTransport(url, true, 'ZEVSIGHT_ENDPOINT');
  const retries = o.maxRetries ?? 4;
  let last = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: Response;
    try {
      res = await f(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${o.key}`, 'content-type': 'application/json', 'content-encoding': 'gzip', 'user-agent': USER_AGENT },
        body,
        signal: AbortSignal.timeout(o.timeoutMs ?? 60_000),
      });
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
      await sleep(backoff(attempt));
      continue;
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* not JSON */
    }
    if (res.status === 201) {
      return { file: m.file, ok: true, bytes: Number(json.bytes ?? size), sourcesContent: json.sources_content === true };
    }
    last = typeof json.message === 'string' ? json.message : `HTTP ${res.status}`;
    if (res.status === 429 || res.status >= 500 || res.status === 408) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : backoff(attempt));
      continue;
    }
    return { file: m.file, ok: false, error: last, fatal: res.status === 401 || res.status === 403 };
  }
  return { file: m.file, ok: false, error: last || 'no answer' };
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 8000) * (0.5 + Math.random() / 2);
}

/** Uploads every map, a few at a time; stops early on a bad key. */
export async function uploadMaps(maps: FoundMap[], o: UploadOptions, onResult?: (r: UploadResult) => void): Promise<UploadResult[]> {
  const results: UploadResult[] = [];
  let next = 0;
  let stop = false;
  async function worker(): Promise<void> {
    while (!stop && next < maps.length) {
      const r = await uploadMap(maps[next++]!, o);
      results.push(r);
      onResult?.(r);
      if (r.fatal) stop = true;
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 3, maps.length)) }, worker));
  return results;
}

/** Deletes the given maps, so they are never served with the site. */
export async function deleteMaps(maps: FoundMap[]): Promise<void> {
  await Promise.all(maps.map((m) => unlink(m.path).catch(() => undefined)));
}

/** The release from CI when none is given: the commit being built. */
export function releaseFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (env.ZEVSIGHT_RELEASE || env.VERCEL_GIT_COMMIT_SHA || env.GITHUB_SHA || env.CF_PAGES_COMMIT_SHA || env.COMMIT_REF || env.SOURCE_COMMIT || '').trim() || undefined;
}
