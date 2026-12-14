#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { Command, Option } from 'commander';
import { ApiError } from './lib/api.js';
import { CliError, ctx } from './lib/context.js';
import { c, printJson } from './lib/output.js';
import { fetchLatest, installedVersion, maybeNotifyUpdate, newer, updateArgs, updateCommand } from './lib/update-check.js';
import { VERSION } from './lib/version.js';
import { loginCommand, logoutCommand, statusCommand, tokenCommand, whoamiCommand } from './commands/auth.js';
import { projectListCommand, projectUseCommand, workspaceListCommand, workspaceUseCommand } from './commands/workspace.js';
import { logsContextCommand, logsSearchCommand } from './commands/logs.js';
import { tailCommand } from './commands/tail.js';
import { sendCommand } from './commands/send.js';
import { sourcemapsUploadCommand } from './commands/sourcemaps.js';
import { heartbeatPingCommand, heartbeatRunCommand, heartbeatsStatusCommand } from './commands/heartbeat.js';
import { alertActionCommand, alertsListCommand, incidentNoteCommand } from './commands/alerts.js';
import { checksStatusCommand } from './commands/checks.js';

// `zevsight -v` / `--version` only as the whole command.
if (process.argv.length === 3 && ['-v', '--version'].includes(process.argv[2]!)) {
  console.log(VERSION);
  process.exit(0);
}

maybeNotifyUpdate();

const program = new Command();
program
  .name('zevsight')
  .description('ZevSight from the command line: search and tail logs, send lines, ping heartbeats, act on alerts.')
  .option('--json', 'Print JSON instead of text (for scripts and agents)')
  .option('-w, --workspace <name>', 'Use this logged-in workspace for one command')
  .showHelpAfterError('(add --help for usage)')
  .configureOutput({ outputError: (s, write) => write(c.red(s)) })
  .exitOverride((err) => {
    // Bad usage exits 2, like most CLIs; --help and --version exit 0.
    process.exit(err.exitCode === 0 ? 0 : 2);
  })
  .addHelpText(
    'after',
    `
Examples:
  $ zevsight login
  $ zevsight tail --service api --env production --level warn
  $ zevsight logs search '"connection reset"' --since 2h --service checkout
  $ some-job | ZEVSIGHT_INGEST_KEY=zsi_… zevsight send --service jobs
  $ zevsight sourcemaps upload dist --release "$GITHUB_SHA" --delete
  $ zevsight heartbeat run hb_… -- ./nightly-backup.sh
  $ zevsight heartbeats status --late
  $ zevsight alerts list
  $ zevsight alerts ack 0193a4e8

Environment:
  ZEVSIGHT_API_KEY      use this API key instead of a saved login (CI, agents)
  ZEVSIGHT_INGEST_KEY   ingest token for \`zevsight send\` and \`sourcemaps upload\`
  ZEVSIGHT_RELEASE      release for \`sourcemaps upload\` (default: the CI commit)
  ZEVSIGHT_ENDPOINT     ingest host (default https://ingest.zevsight.com)
  ZEVSIGHT_ENGINE_URL   query and tail host (default: the key's region, e.g. https://eu.zevsight.com)
  ZEVSIGHT_API_URL      control-plane API (default https://api.zevsight.com)
  NO_COLOR              plain output

Docs: https://docs.zevsight.com/tools/cli`,
  );
program.hook('preAction', (_cmd, action) => {
  const o = action.optsWithGlobals();
  ctx.json = !!o.json;
  ctx.workspace = o.workspace;
});

// ── log in ──
const loginOptions = (cmd: Command) =>
  cmd
    .option('--with-token', 'Read the API key from stdin (or a hidden prompt) instead of opening the dashboard')
    .option('--no-web', 'Print the dashboard link instead of opening the browser')
    .addOption(new Option('--api-url <url>', 'Use another control-plane API').hideHelp())
    .addOption(new Option('--engine-url <url>', 'Use another engine for this login').hideHelp());
loginOptions(program.command('login').description('Log in with an API key: create one in the dashboard and paste it (or --with-token)')).action(loginCommand);
program.command('logout').description('Forget the current workspace’s key on this computer').option('--all', 'Every saved workspace').action(logoutCommand);
program.command('whoami').description('Which workspace, key, permission and projects you are using').action(whoamiCommand);

const auth = program.command('auth').description('Log in, check and log out (also as top-level commands)');
loginOptions(auth.command('login').description('Same as `zevsight login`')).action(loginCommand);
auth.command('status').description('Your saved logins and whether their keys still work').action(statusCommand);
auth.command('logout').description('Same as `zevsight logout`').option('--all', 'Every saved workspace').action(logoutCommand);
auth.command('token').description('Print the current API key (for scripts)').action(tokenCommand);

// ── workspaces and projects ──
const ws = program.command('workspace').alias('ws').description('Switch between logged-in workspaces');
ws.command('list').alias('ls').description('Your logged-in workspaces').action(workspaceListCommand);
ws.command('use <name>').description('Make a workspace the default (name, address or id)').action(workspaceUseCommand);
const project = program.command('project').description('Projects the key reads');
project.command('list').alias('ls').description('Projects, as of login (refresh with whoami)').action(projectListCommand);
project.command('use <project>').description('Default project for this workspace (a name, prj_… id, or all)').action(projectUseCommand);

// ── logs ──
const filterOptions = (cmd: Command) =>
  cmd
    .option('-s, --service <services>', 'Only these services (comma separated)')
    .option('-e, --env <environments>', 'Only these environments (comma separated)')
    .option('-l, --level <level>', 'warn = warn and above; error,fatal = exactly those')
    .option('-p, --project <projects>', 'Project names or prj_… ids (comma separated), or all (default)');

const logs = program.command('logs').description('Search logs and read the lines around one');
filterOptions(
  logs
    .command('search [query...]')
    .description('Search, with the same syntax as the explorer (e.g. "connection reset" attrs.route:/v1/*)')
    .option('--since <duration>', 'How far back: 15m, 2h, 7d (default 1h)')
    .option('--from <time>', 'Start: a duration ago, a date or an RFC 3339 time')
    .option('--to <time>', 'End (default now)')
    .option('-n, --limit <n>', 'How many lines (default 100, up to 10000)')
    .option('--ids', 'Show each line’s id (for `logs context`)')
    .option('--no-attrs', 'Hide attributes')
    .option('--newest-first', 'Newest line first (default: oldest first, like tail)'),
).action(logsSearchCommand);
logs
  .command('context <id>')
  .description('The lines around one event (same service and environment)')
  .option('-p, --project <project>', 'The event’s project, if the key reads several (default all)')
  .option('-B, --before <n>', 'Lines before (default 20)')
  .option('-A, --after <n>', 'Lines after (default 20)')
  .option('--no-attrs', 'Hide attributes')
  .action(logsContextCommand);

filterOptions(
  program
    .command('tail [query...]')
    .description('Live tail: lines as they arrive. Reconnects and resumes by itself; Ctrl-C to stop')
    .option('--ids', 'Show each line’s id')
    .option('--no-attrs', 'Hide attributes')
    .option('--for <duration>', 'Stop after this long (e.g. 30s)'),
).action(tailCommand);

program
  .command('send [message...]')
  .description('Send lines from stdin (NDJSON or text), or the message given, with ZEVSIGHT_INGEST_KEY')
  .option('-s, --service <service>', 'Service (default ZEVSIGHT_SERVICE or unknown)')
  .option('-e, --env <environment>', 'Environment (default ZEVSIGHT_ENVIRONMENT or production)')
  .option('-l, --level <level>', 'Level for lines that don’t carry one')
  .option('--text', 'Send every line as written, even JSON')
  .option('--tee', 'Also print each line to stdout')
  .addOption(new Option('--endpoint <url>', 'Ingest host (default ZEVSIGHT_ENDPOINT or https://ingest.zevsight.com)'))
  .addOption(new Option('--region <region>', 'Data region of the ingest token (default eu)').hideHelp())
  .action(sendCommand);

// ── source maps ──
const sm = program.command('sourcemaps').description('Upload source maps so errors show the original code');
sm.command('upload <dir>')
  .description('Upload every .map in a build folder for one release, with ZEVSIGHT_INGEST_KEY')
  .option('-r, --release <release>', 'The release your app sends with its errors (default ZEVSIGHT_RELEASE or the CI commit)')
  .option('--dist <dist>', 'Tells builds of one release apart (iOS and Android)')
  .option('--url-prefix <path>', 'Where the folder is served, when not at the site root (e.g. assets/)')
  .option('--delete', 'Delete the maps after uploading, so they are never deployed')
  .addOption(new Option('--endpoint <url>', 'Ingest host (default ZEVSIGHT_ENDPOINT or https://ingest.zevsight.com)'))
  .addOption(new Option('--region <region>', 'Data region of the ingest token (default eu)').hideHelp())
  .addHelpText('after', `
Example (after the build, before deploying):
  $ ZEVSIGHT_INGEST_KEY=zsi_… zevsight sourcemaps upload dist --release "$GITHUB_SHA" --delete`)
  .action(sourcemapsUploadCommand);

// ── heartbeats ──
const hb = program
  .command('heartbeat')
  .aliases(['hb', 'heartbeats'])
  .description('Ping a heartbeat from cron jobs and scripts (no login needed); see their state');
const pingCmd = (name: 'ping' | 'start' | 'fail', kind: 'ok' | 'start' | 'fail', what: string) =>
  hb
    .command(`${name} <token-or-url>`)
    .description(what)
    .option('-m, --message <note>', 'A note stored with the ping (up to 8 KiB)')
    .option('--stdin', 'Read the note from stdin')
    .addOption(new Option('--endpoint <url>', 'Ingest host for a bare token').hideHelp())
    .addOption(new Option('--region <region>').hideHelp())
    .action((t: string, o) => heartbeatPingCommand(kind, t, o));
pingCmd('ping', 'ok', 'The job finished well');
pingCmd('start', 'start', 'The job started (the next ping records how long it ran)');
pingCmd('fail', 'fail', 'The job failed: alerts at once');
hb.command('run <token-or-url> <command...>')
  .description('Run a command between start and ok/fail pings; exits with its exit code. Put the command after --')
  .option('--no-start', 'Don’t send the start ping')
  .option('--timeout <duration>', 'Kill the command after this long and report a failure')
  .addOption(new Option('--endpoint <url>', 'Ingest host for a bare token').hideHelp())
  .addOption(new Option('--region <region>').hideHelp())
  .action(heartbeatRunCommand);
hb.command('status')
  .description('State, last ping and next expected ping of every heartbeat (exits 1 if any is late or failed)')
  .option('-p, --project <projects>')
  .option('-e, --env <environments>')
  .option('--late', 'Only heartbeats that are late or failed')
  .action(heartbeatsStatusCommand);

// ── alerts and incidents ──
const alerts = program.command('alerts').alias('alert').description('Open alerts; acknowledge, resolve and snooze (respond keys)');
alerts.command('list').alias('ls').description('Open alerts, newest first').option('-a, --all', 'Also each rule’s last resolved alert').option('-p, --project <projects>').action(alertsListCommand);
alerts.command('ack <id>').alias('acknowledge').description('Stop escalation').action((id: string) => alertActionCommand('acknowledge', id, {}));
alerts.command('resolve <id>').description('Resolve now').action((id: string) => alertActionCommand('resolve', id, {}));
alerts
  .command('snooze <id>')
  .description('Pause reminders and escalation')
  .option('--for <duration>', '5m to 24h (default 30m)')
  .action((id: string, o: { for?: string }) => alertActionCommand('snooze', id, o));
alerts
  .command('note <id> [text...]')
  .description('Add a note to the alert’s incident')
  .option('-F, --file <file>', 'The note from a file (- for stdin)')
  .action(incidentNoteCommand);
const incidents = program.command('incidents').alias('incident').description('Incident notes (respond keys)');
incidents
  .command('note <id> [text...]')
  .description('Add a Markdown note to an incident’s timeline (inc_… or an alert id)')
  .option('-F, --file <file>', 'The note from a file (- for stdin)')
  .action(incidentNoteCommand);

// ── checks ──
const checks = program.command('checks').alias('check').description('Uptime checks');
checks
  .command('status')
  .description('State, uptime and latency of every check (exits 1 if any is down)')
  .option('-p, --project <projects>')
  .option('-e, --env <environments>')
  .option('--down', 'Only checks that are down or degraded')
  .action(checksStatusCommand);

// ── version ──
program
  .command('version')
  .description('Installed version, the latest on npm, and how to update')
  .action(async () => {
    const latest = await fetchLatest();
    const updateAvailable = !!latest && newer(latest, installedVersion());
    if (ctx.json) return printJson({ installed: VERSION, latest, updateAvailable, update: updateAvailable ? updateCommand : null });
    console.log(`zevsight ${VERSION}`);
    if (!latest) console.log(c.dim('Couldn’t check npm for a newer version.'));
    else if (updateAvailable) console.log(`${c.yellow(`${latest} is available.`)} Update with: ${updateCommand}`);
    else console.log(c.dim('This is the latest version.'));
  });
program
  .command('update')
  .description('Update zevsight to the latest version')
  .option('--check', 'Only say whether an update is available')
  .action(async (o: { check?: boolean }) => {
    const latest = await fetchLatest(5000);
    if (!latest) throw new CliError('Couldn’t reach npm to check for a newer version.', `Update by hand with: ${updateCommand}`);
    if (!newer(latest, installedVersion())) {
      if (ctx.json) return printJson({ installed: VERSION, latest, updated: false });
      return console.log(`zevsight ${VERSION} is the latest version.`);
    }
    if (o.check) {
      if (ctx.json) return printJson({ installed: VERSION, latest, updateAvailable: true, update: updateCommand });
      return console.log(`${latest} is available (you have ${VERSION}). Update with: zevsight update`);
    }
    const [cmd, args] = updateArgs();
    console.error(c.dim(`Running: ${cmd} ${args.join(' ')}`));
    const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.status !== 0) throw new CliError('The update didn’t finish.', `Run it by hand: ${updateCommand}`);
    if (ctx.json) return printJson({ installed: latest, previous: VERSION, updated: true });
    console.log(`${c.green('✓')} Updated zevsight ${VERSION} → ${latest}`);
  });

function fail(err: unknown): never {
  if (err instanceof ApiError) {
    if (ctx.json) process.stderr.write(`${JSON.stringify({ error: { status: err.status, code: err.code, message: err.message, ...err.details } })}\n`);
    else {
      console.error(`${c.red('✗')} ${err.message}`);
      if (err.details.field) console.error(c.dim(`  Field: ${String(err.details.field)}`));
      if (err.details.reference) console.error(c.dim(`  Reference: ${String(err.details.reference)}`));
      if (err.details.retryAfter) console.error(c.dim(`  Try again in ${String(err.details.retryAfter)} s.`));
    }
    process.exit(err.status === 401 ? 4 : err.status === 404 ? 3 : err.status === 400 ? 2 : 1);
  }
  if (err instanceof CliError) {
    if (ctx.json) process.stderr.write(`${JSON.stringify({ error: { code: 'cli_error', message: err.message, hint: err.hint ?? null } })}\n`);
    else {
      console.error(`${c.red('✗')} ${err.message}`);
      if (err.hint) console.error(c.dim(`  ${err.hint}`));
    }
    process.exit(err.exitCode);
  }
  console.error(err);
  process.exit(1);
}

program.parseAsync(process.argv).catch(fail);
