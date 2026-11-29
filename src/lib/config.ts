import Conf from 'conf';
import { chmodSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Saved logins. A ZevSight API key belongs to one workspace, so someone in
 * several workspaces keeps one login per workspace and picks the active one
 * with `zevsight workspace use`. `--workspace` overrides it for one
 * command, and ZEVSIGHT_API_KEY (CI, agents) overrides everything.
 */
export interface ProjectRef {
  id: string;
  name: string;
}

export interface WorkspaceEntry {
  /** The workspace's public id, `org_…`. */
  id: string;
  name: string;
  slug: string;
  key: string;
  keyId: string;
  keyName: string;
  /** `zsr_4kQ2…`, for lists. */
  keyDisplay: string;
  kind: string;
  permission: string;
  reach: string;
  /** The data region the key lives in, and its engine hosts. */
  region: string;
  apiHost: string;
  ingestHost: string;
  /** An engine address chosen at login (`--engine-url`, local development). */
  engineUrl?: string;
  /** What the key could read when it was saved: names work with --project. */
  projects: ProjectRef[];
  /** Used when a command gets no --project (`zevsight project use`). */
  defaultProject?: string;
  expiresAt: string | null;
  addedAt: string;
}

interface Shape {
  apiUrl?: string;
  activeWorkspaceId?: string;
  workspaces?: WorkspaceEntry[];
}

export const DEFAULT_API_URL = 'https://api.zevsight.com';
export const DEFAULT_APP_URL = 'https://app.zevsight.com';

let storeInstance: Conf<Shape> | null = null;
function store(): Conf<Shape> {
  if (storeInstance) return storeInstance;
  storeInstance = new Conf<Shape>({
    projectName: 'zevsight',
    projectSuffix: '',
    // ZEVSIGHT_CONFIG_DIR: keep logins somewhere else (tests, several setups).
    ...(process.env.ZEVSIGHT_CONFIG_DIR ? { cwd: process.env.ZEVSIGHT_CONFIG_DIR } : {}),
    schema: {
      apiUrl: { type: 'string' },
      activeWorkspaceId: { type: 'string' },
      workspaces: { type: 'array' },
    },
  });
  lock();
  return storeInstance;
}

/** The file holds keys: owner read/write only (folder 0700, file 0600). */
function lock(): void {
  try {
    const path = storeInstance?.path;
    if (path && existsSync(path)) {
      chmodSync(dirname(path), 0o700);
      chmodSync(path, 0o600);
    }
  } catch {
    /* Windows or an odd filesystem */
  }
}

export function configPath(): string {
  return store().path;
}

const trim = (u: string) => u.replace(/\/+$/, '');

/** The control-plane API (api.zevsight.com): key info and incident notes. */
export function apiUrl(): string {
  return trim(process.env.ZEVSIGHT_API_URL || store().get('apiUrl') || DEFAULT_API_URL);
}

export function setApiUrl(url: string | undefined): void {
  if (url) store().set('apiUrl', trim(url));
  else store().delete('apiUrl');
  lock();
}

/** The dashboard, where keys are created. */
export function appUrl(): string {
  return trim(process.env.ZEVSIGHT_APP_URL || DEFAULT_APP_URL);
}

export function listWorkspaces(): WorkspaceEntry[] {
  return store().get('workspaces') ?? [];
}

export function activeWorkspaceId(): string | undefined {
  return store().get('activeWorkspaceId');
}

/** By id, slug, exact name, or a name prefix that matches one (case-insensitive). */
export function findWorkspace(ref: string): WorkspaceEntry | undefined {
  const list = listWorkspaces();
  const r = ref.toLowerCase();
  const prefixed = list.filter((w) => w.name.toLowerCase().startsWith(r));
  return (
    list.find((w) => w.id === ref) ??
    list.find((w) => w.slug === r) ??
    list.find((w) => w.name.toLowerCase() === r) ??
    (prefixed.length === 1 ? prefixed[0] : undefined)
  );
}

/** Saves (or replaces) the login for its workspace. Returns the one it replaced. */
export function saveWorkspace(entry: WorkspaceEntry, makeActive = true): WorkspaceEntry | undefined {
  const old = listWorkspaces().find((w) => w.id === entry.id);
  const list = listWorkspaces().filter((w) => w.id !== entry.id);
  list.push({ ...entry, defaultProject: entry.defaultProject ?? old?.defaultProject });
  store().set('workspaces', list);
  if (makeActive) store().set('activeWorkspaceId', entry.id);
  lock();
  return old;
}

export function updateWorkspace(id: string, patch: Partial<WorkspaceEntry>): void {
  store().set(
    'workspaces',
    listWorkspaces().map((w) => (w.id === id ? { ...w, ...patch } : w)),
  );
  lock();
}

export function removeWorkspace(id: string): void {
  const list = listWorkspaces().filter((w) => w.id !== id);
  store().set('workspaces', list);
  if (store().get('activeWorkspaceId') === id) {
    if (list[0]) store().set('activeWorkspaceId', list[0].id);
    else store().delete('activeWorkspaceId');
  }
  lock();
}

export function setActive(id: string): void {
  store().set('activeWorkspaceId', id);
}

export function clearAll(): void {
  store().delete('workspaces');
  store().delete('activeWorkspaceId');
}
