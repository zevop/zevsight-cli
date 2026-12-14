import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { deleteMaps, findMaps, releaseFromEnv, uploadMap, uploadMaps } from '../src/lib/sourcemaps.js';

const MAP = '{"version":3,"sources":["../src/a.ts"],"sourcesContent":["x"],"mappings":"AAAA"}';

function build(): string {
  const d = mkdtempSync(join(tmpdir(), 'zs-maps-'));
  mkdirSync(join(d, 'assets'));
  mkdirSync(join(d, 'node_modules'));
  writeFileSync(join(d, 'assets', 'index-D1x.js'), 'x');
  writeFileSync(join(d, 'assets', 'index-D1x.js.map'), MAP);
  writeFileSync(join(d, 'assets', 'vendor-A1.js.map'), MAP);
  writeFileSync(join(d, 'node_modules', 'skip.js.map'), MAP);
  return d;
}

const opts = { endpoint: 'https://ingest.example.com', key: 'zsi_test', release: 'abc123', sleep: async () => {} };

describe('findMaps', () => {
  it('finds every map with the file it belongs to', async () => {
    const d = build();
    expect((await findMaps(d)).map((m) => m.file)).toEqual(['assets/index-D1x.js', 'assets/vendor-A1.js']);
    expect((await findMaps(join(d, 'assets'), '/assets/')).map((m) => m.file)).toEqual(['assets/index-D1x.js', 'assets/vendor-A1.js']);
    expect((await findMaps(join(d, 'assets'), 'https://cdn.example.com/static')).map((m) => m.file)[0]).toBe('static/index-D1x.js');
  });

  it('deletes them', async () => {
    const d = build();
    const maps = await findMaps(d);
    await deleteMaps(maps);
    expect(existsSync(maps[0]!.path)).toBe(false);
    expect(existsSync(join(d, 'assets', 'index-D1x.js'))).toBe(true);
  });
});

describe('uploadMap', () => {
  it('posts the gzipped map with release and file', async () => {
    const [m] = await findMaps(build());
    let seen: { url: string; init: RequestInit } | undefined;
    const fetch = (async (url: URL, init: RequestInit) => {
      seen = { url: String(url), init };
      return new Response(JSON.stringify({ bytes: MAP.length, sources_content: true }), { status: 201 });
    }) as unknown as typeof globalThis.fetch;
    const r = await uploadMap(m!, { ...opts, dist: 'web', fetch });
    expect(r).toMatchObject({ ok: true, sourcesContent: true });
    expect(seen!.url).toBe('https://ingest.example.com/v1/sourcemaps?release=abc123&file=assets%2Findex-D1x.js&dist=web');
    const h = seen!.init.headers as Record<string, string>;
    expect(h.authorization).toBe('Bearer zsi_test');
    expect(gunzipSync(seen!.init.body as Buffer).toString()).toBe(MAP);
  });

  it('retries 429 and 5xx, stops on a bad key', async () => {
    const [m] = await findMaps(build());
    const codes = [429, 503, 201];
    const fetch = (async () => new Response('{}', { status: codes.shift()!, headers: { 'retry-after': '1' } })) as unknown as typeof globalThis.fetch;
    expect((await uploadMap(m!, { ...opts, fetch })).ok).toBe(true);

    const refused = (async () => new Response('{"message":"Invalid credential."}', { status: 401 })) as unknown as typeof globalThis.fetch;
    const maps = await findMaps(build());
    const results = await uploadMaps(maps, { ...opts, fetch: refused, concurrency: 1 });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ ok: false, fatal: true, error: 'Invalid credential.' });
  });

  it('refuses plain http to another host', async () => {
    const [m] = await findMaps(build());
    await expect(uploadMap(m!, { ...opts, endpoint: 'http://ingest.example.com' })).rejects.toThrow(/Refusing/);
  });
});

describe('releaseFromEnv', () => {
  it('takes the CI commit', () => {
    expect(releaseFromEnv({ VERCEL_GIT_COMMIT_SHA: 'v1' })).toBe('v1');
    expect(releaseFromEnv({ ZEVSIGHT_RELEASE: 'r', GITHUB_SHA: 'g' })).toBe('r');
    expect(releaseFromEnv({})).toBeUndefined();
  });
});
