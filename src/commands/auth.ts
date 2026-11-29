import { hostname } from 'node:os';
import { createInterface } from 'node:readline';
import open from 'open';
import { safeLink } from '../lib/api.js';
import { activeWorkspaceId, apiUrl, appUrl, clearAll, configPath, listWorkspaces, removeWorkspace, saveWorkspace, setApiUrl } from '../lib/config.js';
import { CliError, ENV_KEY, credentialKind, currentLogin } from '../lib/context.js';
import { ago, c, info, kv, out, success, warn } from '../lib/output.js';
import { entryFromInfo, fetchKeyInfo, type KeyInfo } from '../lib/session.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const ch of process.stdin) chunks.push(ch as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** A question on stderr. With `secret`, what is typed is never echoed (or recorded on screen). */
export async function prompt(question: string, opts: { secret?: boolean } = {}): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  if (opts.secret) {
    const r = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WritableStream };
    r._writeToOutput = (s: string) => {
      if (s.includes(question)) r.output.write(s);
      else if (s.includes('\n') || s.includes('\r')) r.output.write('\n');
    };
  }
  return new Promise((resolve) => rl.question(question, (a) => (rl.close(), resolve(a.trim()))));
}

/** The dashboard page that creates a CLI key: API keys, with "Used by: CLI" chosen. */
export function newKeyLink(): string {
  const name = `CLI on ${hostname().replace(/\.local$/, '').slice(0, 40)}`;
  return `${appUrl()}/keys?new=1&for=cli&name=${encodeURIComponent(name)}`;
}

/** Check a key with the backend, then save it as the login for its workspace. */
async function saveKey(key: string, engineUrl?: string): Promise<KeyInfo> {
  const me = await fetchKeyInfo(key);
  const replaced = saveWorkspace(entryFromInfo(key, me, engineUrl));
  if (replaced && replaced.key !== key) info(`Replaced the key saved for ${me.workspace.name} (${replaced.keyName}).`);
  return me;
}

function loggedIn(i: KeyInfo): void {
  out(
    { workspace: i.workspace, key: { id: i.key.id, name: i.key.name, permission: i.key.permission, reach: i.key.reach, expires_at: i.key.expires_at }, region: i.region.key, configPath: configPath() },
    () => {
      success(`Logged in to ${c.bold(i.workspace.name)} with key “${i.key.name}” (${i.key.permission}, ${reachText(i)})`);
      if (i.key.expires_at) info(`The key expires ${new Date(i.key.expires_at).toLocaleDateString()}.`);
      info(`Saved in ${configPath()}`);
    },
  );
}

function reachText(i: Pick<KeyInfo, 'key' | 'projects' | 'targets'>): string {
  if (i.key.reach === 'workspace') return 'every project';
  if (i.key.reach === 'targets') return `${i.targets?.length ?? 0} service environment${i.targets?.length === 1 ? '' : 's'}`;
  return `${i.projects.length} project${i.projects.length === 1 ? '' : 's'}`;
}

export async function loginCommand(opts: { withToken?: boolean; apiUrl?: string; engineUrl?: string; web?: boolean }): Promise<void> {
  if (opts.apiUrl) setApiUrl(opts.apiUrl);
  const engineUrl = opts.engineUrl?.replace(/\/+$/, '');

  // --with-token, or a key piped in: read it, never from the command line.
  if (opts.withToken || !process.stdin.isTTY) {
    const key = process.stdin.isTTY ? await prompt('Paste your API key (zsr_…): ', { secret: true }) : await readStdin();
    if (!key) throw new CliError('No key given.', 'Pipe it in (`zevsight login --with-token < key.txt`) or paste it at the prompt.', 2);
    return loggedIn(await saveKey(key, engineUrl));
  }

  // The browser step: API keys opens with "Used by: CLI" chosen. Create a
  // key there, copy it, paste it here.
  const link = newKeyLink();
  console.error(`${c.bold('Log in to ZevSight')}`);
  console.error(c.dim('Create an API key for this computer in the dashboard, then paste it here.'));
  console.error(c.dim('Choose read for searching and tailing, or respond to also acknowledge and resolve alerts.\n'));
  if (opts.web !== false && safeLink(link)) {
    await prompt(`${c.dim('Press Enter to open')} ${link} ${c.dim('in your browser…')}`);
    await open(link).catch(() => console.error(`Open this link: ${link}`));
  } else {
    console.error(`Open this link: ${link}`);
  }
  for (let tries = 0; tries < 3; tries++) {
    const key = await prompt('Paste the key (zsr_…): ', { secret: true });
    if (!key) throw new CliError('No key given.', 'Run `zevsight login` again when you have one.', 2);
    try {
      return loggedIn(await saveKey(key, engineUrl));
    } catch (err) {
      if (!(err instanceof CliError) || err.exitCode !== 4 || tries === 2) throw err;
      warn(err.message);
      if (credentialKind(key) === 'unknown') info('API keys start with zsr_ (or zsa_ for agent keys).');
    }
  }
}

export async function statusCommand(): Promise<void> {
  const envKey = process.env[ENV_KEY]?.trim();
  const check = async (key: string) => {
    try {
      return { ok: true as const, me: await fetchKeyInfo(key) };
    } catch (err) {
      return { ok: false as const, error: (err as Error).message };
    }
  };
  const rows: any[] = [];
  if (envKey) rows.push({ source: ENV_KEY, active: true, ...(await check(envKey)) });
  for (const w of listWorkspaces()) {
    rows.push({ source: 'saved', workspace: w.name, workspaceId: w.id, key: w.keyDisplay, active: !envKey && w.id === activeWorkspaceId(), ...(await check(w.key)) });
  }
  out(
    { apiUrl: apiUrl(), configPath: configPath(), logins: rows.map(({ me, ...r }) => ({ ...r, keyInfo: me ? { workspace: me.workspace, key: me.key, region: me.region } : null })) },
    () => {
      console.log(c.dim(`${apiUrl()}  ·  ${configPath()}`));
      if (!rows.length) return console.log('Not logged in. Run `zevsight login`.');
      for (const r of rows) {
        const name = r.source === ENV_KEY ? `${r.me?.workspace.name ?? 'Unknown workspace'} ${c.dim(`(from ${ENV_KEY})`)}` : r.workspace;
        console.log(`\n${r.active ? c.green('●') : c.dim('○')} ${c.bold(name)}`);
        if (r.ok) {
          const m = r.me as KeyInfo;
          console.log(`  Key “${m.key.name}” ${c.dim(m.key.display)}, ${m.key.permission}, ${reachText(m)}${m.key.expires_at ? `, expires ${new Date(m.key.expires_at).toLocaleDateString()}` : ''}`);
          if (m.key.needs_review) console.log(`  ${c.yellow('!')} Needs review: its creator left or lost the role it needs.`);
        } else console.log(`  ${c.red('✗')} ${r.error}`);
      }
    },
  );
}

export async function logoutCommand(opts: { all?: boolean }): Promise<void> {
  const targets = opts.all
    ? listWorkspaces()
    : (() => {
        const l = currentLogin();
        if (l.fromEnv) throw new CliError(`You're using ${ENV_KEY}. Unset it to log out.`);
        return l.entry ? [l.entry] : [];
      })();
  for (const w of targets) {
    removeWorkspace(w.id);
    success(`Logged out of ${w.name}`);
  }
  if (opts.all) clearAll();
  if (!targets.length) return info('Nothing to log out of.');
  info(`The key${targets.length > 1 ? 's' : ''} still work${targets.length > 1 ? '' : 's'} until revoked: ${appUrl()}/keys`);
}

export function tokenCommand(): void {
  process.stdout.write(`${currentLogin().key}\n`);
}

export async function whoamiCommand(): Promise<void> {
  const login = currentLogin();
  const me = await fetchKeyInfo(login.key);
  // Keep the saved list of projects fresh (names work with --project).
  if (login.entry) saveWorkspace({ ...entryFromInfo(login.key, me, login.entry.engineUrl), addedAt: login.entry.addedAt }, login.entry.id === activeWorkspaceId() || !activeWorkspaceId());
  out(me, (m) => {
    console.log(`${c.bold(m.workspace.name)} ${c.dim(`(${m.workspace.slug}, ${m.workspace.id})`)}${login.fromEnv ? c.dim(`  from ${ENV_KEY}`) : ''}`);
    console.log();
    kv([
      ['Key', `${m.key.name}  ${c.dim(m.key.display)}`],
      ['Permission', m.key.permission === 'respond' ? 'respond: read, plus acknowledge, resolve, snooze and notes' : 'read: search, tail, checks and alerts'],
      ['Reach', reachText(m)],
      ['Region', `${m.region.name} (${m.region.key}) · ${m.region.api_host}`],
      ['Created', `${new Date(m.key.created_at).toLocaleDateString()}${m.key.created_by ? ` by ${m.key.created_by}` : ''}`],
      ['Expires', m.key.expires_at ? `${new Date(m.key.expires_at).toLocaleDateString()} (${ago(m.key.expires_at)})` : 'never'],
    ]);
    if (m.key.needs_review) console.log(`\n${c.yellow('!')} This key needs review: its creator left or lost the role it needs.`);
    if (m.projects.length) {
      console.log(`\n${c.dim('Projects')}`);
      for (const p of m.projects) console.log(`  ${p.name}  ${c.dim(p.id)}`);
    }
    if (m.targets?.length) {
      console.log(`\n${c.dim('Targets')}`);
      for (const t of m.targets) {
        const proj = m.projects.find((p) => p.id === t.project)?.name ?? t.project;
        console.log(`  ${proj} › ${t.environment ?? 'every environment'} › ${t.service ?? 'every service'}`);
      }
    }
  });
}
