import { ApiError, hostToUrl, request, type RequestOptions } from './api.js';
import { apiUrl, type ProjectRef, type WorkspaceEntry } from './config.js';
import { CliError, credentialKind, currentLogin, ENV_KEY } from './context.js';

/** GET /v1/key on api.zevsight.com (zevsight-backend, KeyInfoController). */
export interface KeyInfo {
  key: {
    id: string;
    name: string;
    kind: string;
    display: string;
    reach: 'workspace' | 'projects' | 'targets';
    permission: 'read' | 'respond';
    used_by: string | null;
    created_by: string | null;
    created_at: string;
    expires_at: string | null;
    needs_review: boolean;
  };
  workspace: { id: string; name: string; slug: string };
  region: { key: string; name: string; api_host: string; ingest_host: string };
  projects: ProjectRef[];
  targets: Array<{ project: string; service: string | null; environment: string | null }> | null;
}

/** Ask the backend what a key is. A bad key exits 4 with the reason. */
export async function fetchKeyInfo(key: string): Promise<KeyInfo> {
  const kind = credentialKind(key);
  if (kind === 'ingest') {
    throw new CliError(
      'That is an ingest token (zsi_…): it sends logs and can’t read them.',
      'Use it with `zevsight send` (ZEVSIGHT_INGEST_KEY). To log in, create an API key (zsr_…) in API keys.',
      4,
    );
  }
  if (kind === 'heartbeat') {
    throw new CliError('That is a heartbeat ping token (hb_…), not an API key.', 'Use it with `zevsight heartbeat ping <token>`.', 4);
  }
  try {
    return await request<KeyInfo>(apiUrl(), 'GET', '/v1/key', { token: key, hostSetting: 'ZEVSIGHT_API_URL' });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) throw new CliError(`That key didn't work: ${err.message}`, 'Check it in API keys, or create a new one.', 4);
    throw err;
  }
}

export function entryFromInfo(key: string, info: KeyInfo, engineUrl?: string): WorkspaceEntry {
  return {
    id: info.workspace.id,
    name: info.workspace.name,
    slug: info.workspace.slug,
    key,
    keyId: info.key.id,
    keyName: info.key.name,
    keyDisplay: info.key.display,
    kind: info.key.kind,
    permission: info.key.permission,
    reach: info.key.reach,
    region: info.region.key,
    apiHost: info.region.api_host,
    ingestHost: info.region.ingest_host,
    ...(engineUrl ? { engineUrl } : {}),
    projects: info.projects,
    expiresAt: info.key.expires_at,
    addedAt: new Date().toISOString(),
  };
}

export interface Session {
  key: string;
  /** The saved login, or one built from GET /v1/key for ZEVSIGHT_API_KEY. */
  entry: WorkspaceEntry | null;
  fromEnv: boolean;
  /** The region's engine: query, live tail, checks and alerts. */
  engineUrl: string;
}

let cached: Session | null = null;

/** Region default hosts, used when the backend can't be asked. */
export function regionEngineUrl(region: string | undefined): string {
  const r = (region ?? 'eu').trim().toLowerCase();
  return `https://${r || 'eu'}.zevsight.com`;
}

/**
 * The credential and engine address a command uses. The engine is the key's
 * region's (`eu.zevsight.com`), or ZEVSIGHT_ENGINE_URL, or the address saved
 * with `login --engine-url`. With ZEVSIGHT_API_KEY the backend is asked once
 * which region the key lives in (unless ZEVSIGHT_ENGINE_URL says).
 */
export async function session(): Promise<Session> {
  if (cached) return cached;
  const login = currentLogin();
  const envEngine = process.env.ZEVSIGHT_ENGINE_URL?.trim();
  let entry = login.entry;
  if (login.fromEnv && !envEngine) {
    entry = entryFromInfo(login.key, await fetchKeyInfo(login.key));
  } else if (login.fromEnv && credentialKind(login.key) === 'ingest') {
    await fetchKeyInfo(login.key); // throws the "ingest token" explanation
  }
  const engineUrl = (envEngine || entry?.engineUrl || (entry ? hostToUrl(entry.apiHost) : regionEngineUrl(process.env.ZEVSIGHT_REGION))).replace(/\/+$/, '');
  cached = { key: login.key, entry, fromEnv: login.fromEnv, engineUrl };
  return cached;
}

/**
 * The engine's query host for the region an ingest endpoint names (the
 * engine's 421 WRONG_REGION carries the ingest host of the key's region):
 * `https://eu.ingest.zevsight.com` and `https://ingest.zevsight.com` (the
 * EU default) to `https://eu.zevsight.com`.
 */
export function queryHostFromIngest(endpoint: string): string | null {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== 'https:') return null;
    if (u.hostname === 'ingest.zevsight.com') return 'https://eu.zevsight.com';
    const m = /^([a-z0-9-]+)\.ingest\.zevsight\.com$/.exec(u.hostname);
    return m ? `https://${m[1]}.zevsight.com` : null;
  } catch {
    return null;
  }
}

/** A call to the region's engine with the API key; follows one WRONG_REGION. */
export async function engine<T = any>(method: string, path: string, opts: Omit<RequestOptions, 'token' | 'hostSetting'> = {}): Promise<T> {
  const s = await session();
  try {
    return await request<T>(s.engineUrl, method, path, { ...opts, token: s.key, hostSetting: 'ZEVSIGHT_ENGINE_URL' });
  } catch (err) {
    if (err instanceof ApiError && err.status === 421 && typeof err.details.endpoint === 'string') {
      const host = queryHostFromIngest(err.details.endpoint);
      if (host && host !== s.engineUrl) {
        s.engineUrl = host;
        return request<T>(host, method, path, { ...opts, token: s.key, hostSetting: 'ZEVSIGHT_ENGINE_URL' });
      }
    }
    throw err;
  }
}

/** A call to api.zevsight.com (incident notes) with the API key. */
export async function backend<T = any>(method: string, path: string, opts: Omit<RequestOptions, 'token' | 'hostSetting'> = {}): Promise<T> {
  const s = await session();
  return request<T>(apiUrl(), method, path, { ...opts, token: s.key, hostSetting: 'ZEVSIGHT_API_URL' });
}

/** For tests in one process. */
export function resetSession(): void {
  cached = null;
}

export { ENV_KEY };
