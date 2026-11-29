import Conf from 'conf';
import { createRequire } from 'node:module';
import { c } from './output.js';

/**
 * "Is there a newer zevsight on npm?" for people and agents.
 *
 *   - Checks the npm registry at most once a day, in the background; the
 *     answer is cached, so a command never waits for it.
 *   - When a newer version is known, one line goes to stderr after the
 *     command: people see it in the terminal, agents see it in stderr while
 *     stdout (tables or --json) stays clean.
 *   - Quiet in CI, or with ZEVSIGHT_NO_UPDATE_NOTIFIER=1.
 *   - `zevsight version` checks right now and says how to update.
 */
export const PACKAGE = '@zevsight/cli';
const REGISTRY = `https://registry.npmjs.org/${PACKAGE}/latest`;
const DAY_MS = 24 * 60 * 60 * 1000;

const cache = new Conf<{ latest?: string; checkedAt?: number }>({
  projectName: 'zevsight',
  projectSuffix: '',
  configName: 'update-check',
  ...(process.env.ZEVSIGHT_CONFIG_DIR ? { cwd: process.env.ZEVSIGHT_CONFIG_DIR } : {}),
});

export function installedVersion(): string {
  return (createRequire(import.meta.url)('../../package.json') as { version: string }).version;
}

/** True when a is a newer x.y.z than b (no pre-release tags). */
export function newer(a: string, b: string): boolean {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

export async function fetchLatest(timeoutMs = 3000): Promise<string | null> {
  try {
    const res = await fetch(REGISTRY, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const v = ((await res.json()) as { version?: string }).version;
    if (!v || !/^\d+\.\d+\.\d+$/.test(v)) return null;
    cache.set('latest', v);
    cache.set('checkedAt', Date.now());
    return v;
  } catch {
    return null;
  }
}

/** How zevsight was installed, from where its files live, so `zevsight update` uses the same tool. */
export function installer(scriptPath = process.argv[1] ?? ''): 'npm' | 'pnpm' | 'yarn' | 'bun' {
  const p = scriptPath.replace(/\\/g, '/').toLowerCase();
  if (p.includes('/.bun/') || p.includes('/bun/install/')) return 'bun';
  if (p.includes('/pnpm/') || p.includes('/.pnpm/')) return 'pnpm';
  if (p.includes('/yarn/') || p.includes('/.yarn/')) return 'yarn';
  return 'npm';
}

export function updateArgs(tool = installer()): [string, string[]] {
  switch (tool) {
    case 'pnpm':
      return ['pnpm', ['add', '-g', `${PACKAGE}@latest`]];
    case 'yarn':
      return ['yarn', ['global', 'add', `${PACKAGE}@latest`]];
    case 'bun':
      return ['bun', ['add', '-g', `${PACKAGE}@latest`]];
    default:
      return ['npm', ['install', '-g', `${PACKAGE}@latest`]];
  }
}

export const updateCommand = (() => {
  const [cmd, args] = updateArgs();
  return `${cmd} ${args.join(' ')}`;
})();

export function maybeNotifyUpdate(): void {
  if (process.env.CI || process.env.ZEVSIGHT_NO_UPDATE_NOTIFIER === '1') return;
  const installed = installedVersion();
  const latest = cache.get('latest');
  if (latest && newer(latest, installed)) {
    process.on('exit', () => {
      process.stderr.write(
        process.stderr.isTTY
          ? `\n${c.yellow('A new zevsight is available:')} ${installed} → ${latest}\n${c.dim(`Update with: ${updateCommand}`)}\n`
          : `zevsight: update available ${installed} -> ${latest}. Update with: ${updateCommand}\n`,
      );
    });
  }
  if (Date.now() - (cache.get('checkedAt') ?? 0) > DAY_MS) {
    // Background: lands for this run if quick, otherwise the next one.
    setImmediate(() => void fetchLatest());
  }
}
