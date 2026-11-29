import { activeWorkspaceId, findWorkspace, listWorkspaces, type WorkspaceEntry } from './config.js';

/** Global flags, set once in index.ts before a command runs. */
export const ctx = {
  json: false,
  workspace: undefined as string | undefined,
};

/**
 * An error for people: a sentence, an optional hint, and the exit code.
 * Exit codes: 1 refused or failed, 2 bad usage, 3 not found, 4 not logged
 * in or the key doesn't work.
 */
export class CliError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export const ENV_KEY = 'ZEVSIGHT_API_KEY';

/** Which login a command uses: ZEVSIGHT_API_KEY, then --workspace, then the active one. */
export function currentLogin(): { key: string; entry: WorkspaceEntry | null; fromEnv: boolean } {
  const env = process.env[ENV_KEY]?.trim();
  if (env) return { key: env, entry: null, fromEnv: true };
  if (ctx.workspace) {
    const w = findWorkspace(ctx.workspace);
    if (!w) {
      const names = listWorkspaces().map((x) => x.name);
      throw new CliError(
        `You're not logged in to a workspace called "${ctx.workspace}".`,
        names.length ? `Logged in to: ${names.join(', ')}` : 'Run `zevsight login`.',
        4,
      );
    }
    return { key: w.key, entry: w, fromEnv: false };
  }
  const id = activeWorkspaceId();
  const w = id ? listWorkspaces().find((x) => x.id === id) : undefined;
  if (!w) throw new CliError('You are not logged in.', `Run \`zevsight login\`, or set ${ENV_KEY}.`, 4);
  return { key: w.key, entry: w, fromEnv: false };
}

/** What kind of credential a string looks like, from its prefix. */
export function credentialKind(s: string): 'read' | 'agent' | 'ingest' | 'heartbeat' | 'unknown' {
  if (s.startsWith('zsr_')) return 'read';
  if (s.startsWith('zsa_')) return 'agent';
  if (s.startsWith('zsi_')) return 'ingest';
  if (s.startsWith('hb_')) return 'heartbeat';
  return 'unknown';
}
