import { activeWorkspaceId, findWorkspace, listWorkspaces, setActive, updateWorkspace } from '../lib/config.js';
import { CliError, currentLogin } from '../lib/context.js';
import { c, out, success } from '../lib/output.js';
import { resolveProjects } from '../lib/query.js';

export function workspaceListCommand(): void {
  const list = listWorkspaces();
  out(
    list.map(({ key: _k, ...w }) => ({ ...w, active: w.id === activeWorkspaceId() })),
    (rows) => {
      if (!rows.length) return console.log('Not logged in to any workspace. Run `zevsight login`.');
      for (const w of rows) {
        console.log(
          `${w.active ? c.green('●') : c.dim('○')} ${w.name}  ${c.dim(`${w.slug} · key “${w.keyName}” ${w.keyDisplay} · ${w.permission}${w.defaultProject ? ` · default project ${w.defaultProject}` : ''}`)}`,
        );
      }
    },
  );
}

export function workspaceUseCommand(ref: string): void {
  const w = findWorkspace(ref);
  if (!w) throw new CliError(`You’re not logged in to "${ref}".`, 'Run `zevsight login` with a key from that workspace.', 3);
  setActive(w.id);
  success(`Now using ${c.bold(w.name)}`);
}

export function projectListCommand(): void {
  const { entry } = currentLogin();
  const projects = entry?.projects ?? [];
  out(projects, (rows) => {
    if (!entry) return console.log('Using ZEVSIGHT_API_KEY: run `zevsight whoami` to see its projects.');
    if (!rows.length) return console.log('This key reads no projects.');
    for (const p of rows) console.log(`${entry.defaultProject === p.id ? c.green('●') : c.dim('○')} ${p.name}  ${c.dim(p.id)}`);
    console.log(c.dim('\nSaved at login; `zevsight whoami` refreshes it.'));
  });
}

export function projectUseCommand(ref: string): void {
  const { entry } = currentLogin();
  if (!entry) throw new CliError('A default project is saved with a login; ZEVSIGHT_API_KEY has none.', 'Pass --project instead.');
  if (ref === 'all') {
    updateWorkspace(entry.id, { defaultProject: undefined });
    return success('Commands now cover every project this key reads');
  }
  const [id] = resolveProjects(ref, entry);
  updateWorkspace(entry.id, { defaultProject: id });
  success(`Default project: ${entry.projects.find((p) => p.id === id)?.name ?? id}`);
}
