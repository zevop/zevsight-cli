import { readFileSync } from 'node:fs';
import { ApiError, enc } from '../lib/api.js';
import { CliError, ctx } from '../lib/context.js';
import { ago, c, out, printJson, success, table } from '../lib/output.js';
import { resolveProjects } from '../lib/query.js';
import { backend, engine, session } from '../lib/session.js';
import { snoozeMinutes } from '../lib/time.js';

export interface Alert {
  id: string;
  state: 'firing' | 'acknowledged' | 'resolved';
  rule: { id: string | null; name: string; kind: string };
  severity: string;
  project: string;
  service?: string;
  environment?: string;
  started_at: string;
  cause: string;
  acknowledged?: { by: string | null; via: string; at: string } | null;
  targets?: Array<{ service: string | null; environment: string | null }>;
  all?: boolean;
  resolved_at?: string;
  snoozed_until?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATE: Record<string, (s: string) => string> = {
  firing: (s) => c.red(s),
  acknowledged: (s) => c.yellow(s),
  resolved: (s) => c.green(s),
};
const SEV: Record<string, (s: string) => string> = {
  sev1: (s) => c.bgRed.white(s),
  sev2: (s) => c.red(s),
  sev3: (s) => c.yellow(s),
  sev4: (s) => c.dim(s),
};

function where(a: Alert): string {
  if (a.all) return 'whole project';
  const t = a.targets?.length ? a.targets : [{ service: a.service ?? null, environment: a.environment ?? null }];
  return t.map((x) => [x.service, x.environment].filter(Boolean).join('/') || 'whole project').join(', ');
}

export async function alertsListCommand(o: { all?: boolean; project?: string }): Promise<void> {
  const s = await session();
  const project = resolveProjects(o.project, s.entry).join(',');
  const r = await engine<{ alerts: Alert[] }>('GET', '/v1/alerts', { query: { project, state: o.all ? 'all' : 'open' } });
  const names = new Map((s.entry?.projects ?? []).map((p) => [p.id, p.name]));
  out(r, ({ alerts }) => {
    if (!alerts.length) return console.log(o.all ? 'No alerts.' : `${c.green('✓')} No open alerts.`);
    table(
      ['ID', 'STATE', 'SEV', 'STARTED', 'PROJECT', 'WHERE', 'ALERT'],
      alerts.map((a) => [
        a.id.slice(0, 8),
        (STATE[a.state] ?? String)(a.snoozed_until && new Date(a.snoozed_until) > new Date() ? `${a.state}, snoozed` : a.state),
        (SEV[a.severity] ?? String)(a.severity),
        ago(a.started_at),
        names.get(a.project) ?? a.project,
        where(a),
        `${a.rule.name}${a.cause && a.cause !== a.rule.name ? c.dim(` · ${a.cause}`) : ''}`,
      ]),
    );
    if (process.stdout.isTTY) console.log(c.dim('\nAct on one with its id (or the start of it): zevsight alerts ack <id>'));
  });
}

/** A full alert id, from a full UUID or the start of one (as `alerts list` shows). */
async function resolveAlertId(ref: string): Promise<string> {
  if (UUID.test(ref)) return ref.toLowerCase();
  if (!/^[0-9a-f-]{4,}$/i.test(ref)) throw new CliError(`"${ref}" isn't an alert id.`, 'Use the id from `zevsight alerts list`.', 2);
  const { alerts } = await engine<{ alerts: Alert[] }>('GET', '/v1/alerts', { query: { project: 'all', state: 'all' } });
  const hits = alerts.filter((a) => a.id.toLowerCase().startsWith(ref.toLowerCase()));
  if (hits.length === 1) return hits[0]!.id;
  if (!hits.length) throw new CliError(`No alert starting ${ref} that this key can see.`, 'Run `zevsight alerts list --all`.', 3);
  throw new CliError(`${hits.length} alerts start with ${ref}.`, 'Give more of the id.', 2);
}

function respondError(err: unknown): never {
  if (err instanceof ApiError && err.status === 403) {
    throw new CliError(err.message, 'This needs an API key with the respond permission. Create one in API keys and `zevsight login` with it.', 1);
  }
  if (err instanceof ApiError && err.status === 409) throw new CliError(err.message || 'That alert is already resolved.', undefined, 1);
  throw err;
}

export async function alertActionCommand(action: 'acknowledge' | 'resolve' | 'snooze', ref: string, o: { for?: string }): Promise<void> {
  const minutes = action === 'snooze' ? snoozeMinutes(o.for ?? '30m') : undefined;
  const id = await resolveAlertId(ref);
  let r: { alert: Alert };
  try {
    r = await engine('POST', `/v1/alerts/${enc(id)}/${action}`, { body: minutes ? { minutes } : {} });
  } catch (err) {
    respondError(err);
  }
  if (ctx.json) return printJson(r);
  const a = r.alert;
  const done = action === 'acknowledge' ? 'Acknowledged' : action === 'resolve' ? 'Resolved' : `Snoozed until ${new Date(a.snoozed_until ?? Date.now() + minutes! * 60_000).toLocaleTimeString()}`;
  success(`${done}: ${a.rule.name} ${c.dim(a.id.slice(0, 8))}`);
}

function noteText(text: string[], o: { file?: string }): string {
  let body: string;
  if (o.file) body = readFileSync(o.file === '-' ? 0 : o.file, 'utf8');
  else body = text.join(' ');
  body = body.trim();
  if (!body) throw new CliError('The note is empty.', 'zevsight incidents note inc_… "Rolled back the deploy"', 2);
  if (body.length > 20_000) throw new CliError('A note is at most 20,000 characters.', undefined, 2);
  return body;
}

/** POST /v1/incidents/{id}/notes on api.zevsight.com (respond keys). */
export async function incidentNoteCommand(ref: string, text: string[], o: { file?: string }): Promise<void> {
  const body = noteText(text, o);
  let path: string;
  if (/^inc_/.test(ref)) path = `/v1/incidents/${enc(ref)}/notes`;
  else if (UUID.test(ref) || /^[0-9a-f-]{4,}$/i.test(ref)) path = `/v1/alerts/${enc(await resolveAlertId(ref))}/notes`;
  else throw new CliError(`"${ref}" isn't an incident (inc_…) or alert id.`, undefined, 2);
  let r: any;
  try {
    r = await backend('POST', path, { body: { text: body } });
  } catch (err) {
    respondError(err);
  }
  out(r, (n) => success(`Note added to ${n.incident_id} ${c.dim(`as ${n.author}`)}`));
}
