# zevsight

ZevSight from the command line. Search and tail logs, send lines from any program, ping heartbeats from cron, and acknowledge alerts, from your terminal, scripts and AI agents.

```sh
npm install -g @zevsight/cli     # or run it once: npx @zevsight/cli
zevsight login
zevsight tail --service api --env production --level warn
```

Node.js 20 or newer.

## Log in

`zevsight` uses a ZevSight API key. A key belongs to one workspace and can never do more than the person who created it.

```sh
zevsight login                 # opens API keys in the dashboard with "Used by: CLI" chosen; paste the key it shows
zevsight login --with-token    # paste a key at a hidden prompt, or pipe it: zevsight login --with-token < key.txt
zevsight whoami                # workspace, key, permission, reach, projects, expiry
zevsight auth status           # every saved login, and whether its key still works
zevsight logout                # forget the key on this computer (revoke it in API keys)
```

Choose **read** to search and tail, or **respond** to also acknowledge, resolve and snooze alerts and add incident notes. Keys are never taken from the command line, so they don't end up in your shell history.

Several workspaces: log in once with a key from each, then switch with `zevsight workspace use <name>`, or use `-w <name>` for one command. `zevsight workspace list` shows them.

## Logs

```sh
zevsight logs search '"connection reset"' --since 2h
zevsight logs search 'attrs.route:/v1/pay*' --service checkout --env production --level error
zevsight logs search timeout --from 2026-11-28 --to 2026-11-29T06:00:00Z -n 500 --ids
zevsight logs context 01937a4e-8c2f-7d3a-9b1e-4f6a2c8d0e5b    # the lines around one event
```

The query is the same search syntax as the explorer (`service:`, `env:`, `level:>=warn`, `attrs.key:value`, quoted phrases, `-` to negate). `--service`, `--env` and `--level` are shortcuts: `--level warn` is warn and above, `--level error,fatal` exactly those. Lines print oldest first, so the newest is at the bottom; `--newest-first` flips it. `--since` takes `15m`, `2h`, `7d`; `--from` and `--to` also take dates and RFC 3339 times.

`--project` (`-p`) takes project names or `prj_…` ids, comma separated; the default is every project the key reads. `zevsight project use <name>` sets a default for the workspace.

## Live tail

```sh
zevsight tail
zevsight tail --service api,worker --env production --level warn
zevsight tail 'attrs.user_id:42'
zevsight --json tail --service api | jq .body.message      # one event per line
zevsight tail --for 30s                                      # stop after a while (scripts)
```

If the connection drops, `zevsight tail` reconnects with backoff and resumes from the last line it showed, without showing a line twice. Ctrl-C stops it.

## Send lines

`zevsight send` sends stdin to ZevSight with an **ingest token** (`zsi_…`, from a service's **Connect** panel), batched like the Node.js SDK: up to 500 lines or 1 MiB a request, gzip, retries with backoff, and an Idempotency-Key so a retry never stores a line twice.

```sh
export ZEVSIGHT_INGEST_KEY=zsi_…
./nightly-export.sh 2>&1 | zevsight send --service exports --env production
node server.js | zevsight send --service api --tee           # pino NDJSON, and still see it
tail -F /var/log/app.log | zevsight send --service app --level info
zevsight send --service deploys --level warn "Rolled back 2.4.1"
```

A line that is a JSON object (pino, bunyan, winston and most JSON loggers) is mapped field by field: `msg`/`message` is the message, `level` (a name or pino's number) the severity, `time`/`ts`/`timestamp` the time, `trace_id` and `span_id` the trace, other flat values become attributes and objects become fields. Anything else is sent as written; `--text` sends JSON lines as text too. `--level` sets the level for lines that don't carry one.

`zevsight send` exits 1 if any line wasn't stored, and says why.

## Source maps

Upload a build's source maps so errors from the browser show the original file, function and line, with the code around it. Run it after the build and before deploying, with the same release your app sends:

```sh
ZEVSIGHT_INGEST_KEY=zsi_… zevsight sourcemaps upload dist --release "$GITHUB_SHA" --delete
```

Every `.map` under the folder is uploaded for the built file next to it (`dist/assets/index-D1x.js.map` is `assets/index-D1x.js`). `--url-prefix` names where the folder is served when it isn't the site root. `--delete` removes the maps afterwards, so they are never deployed. The release defaults to `ZEVSIGHT_RELEASE`, then the commit your CI builds (Vercel, GitHub Actions, Cloudflare Pages, Netlify). Use an ingest token kept as a CI secret, never a client key (`zsc_…`). With Vite, the plugin in `@zevsight/browser/vite` does all of this during the build.

## Heartbeats from cron

The heartbeat's token (or its whole ping URL) is the credential, so these need no login.

```sh
zevsight heartbeat ping hb_…                       # success
zevsight heartbeat ping hb_… -m "exported 4,210 rows"
zevsight heartbeat start hb_…                      # the next ping records how long it ran
zevsight heartbeat fail hb_… -m "disk full"        # alerts at once
```

`heartbeat run` wraps a command: it pings start, runs the command with its output passed through, then pings success, or failure with the exit code and the end of the output as the note. It exits with the command's own exit code (128 + n for a signal, 127 if it couldn't start), whatever happens to the pings.

```sh
# m h dom mon dow  command
0 3 * * *  zevsight heartbeat run hb_… -- /usr/local/bin/backup.sh --full
zevsight heartbeat run hb_… --timeout 2h -- ./long-job.sh
```

## Alerts and incidents

```sh
zevsight alerts list                         # open alerts
zevsight alerts list --all                   # and each rule's last resolved one
zevsight alerts ack 0193a4e8                 # the id, or its start as the list shows it
zevsight alerts snooze 0193a4e8 --for 1h     # 5m to 24h
zevsight alerts resolve 0193a4e8
zevsight incidents note inc_9KqP2mX7vN4bR8tW3yZ6c "Rolled back; error rate is normal again"
zevsight alerts note 0193a4e8 -F notes.md    # a note on the alert's incident, from a file (- for stdin)
```

Acting on alerts needs a key with the **respond** permission; a read key gets a clear refusal.

## Uptime checks

```sh
zevsight checks status            # name, target, state, 24h/7d/30d uptime, p95 latency and regions, worst first
zevsight checks status --down     # only checks that are down or degraded; exits 1 if any is down
```

## Heartbeat state

```sh
zevsight heartbeats status        # state, last ping and next expected ping, worst first
zevsight heartbeats status --late # only late or failed; exits 1 if any is
```

A read key is enough. States: `up`, `late` (no ping within the interval plus grace), `failed` (the last ping was a fail), `new` (never pinged), `paused`.

## For scripts and AI agents

- `--json` on any command prints JSON; `zevsight --json tail` prints one event per line.
- `ZEVSIGHT_API_KEY` uses a key without logging in (CI, containers, agents).
- Errors go to stderr. With `--json` they're JSON too: `{ "error": { "code", "message", … } }`.
- Exit codes: `0` done, `1` refused or failed, `2` bad usage, `3` not found, `4` not logged in or the key doesn't work. `heartbeat run` exits with the command's code.

## Environment

| Variable | |
|---|---|
| `ZEVSIGHT_API_KEY` | Use this API key instead of a saved login |
| `ZEVSIGHT_INGEST_KEY` | Ingest token for `zevsight send` and `zevsight sourcemaps upload` |
| `ZEVSIGHT_RELEASE` | Release for `sourcemaps upload` (default: the CI commit) |
| `ZEVSIGHT_SERVICE`, `ZEVSIGHT_ENVIRONMENT` | Defaults for `send --service` and `--env` |
| `ZEVSIGHT_ENDPOINT` | Ingest host (default `https://ingest.zevsight.com`) |
| `ZEVSIGHT_ENGINE_URL` | Query and live tail host (default: the key's region, `https://eu.zevsight.com`) |
| `ZEVSIGHT_API_URL` | Control-plane API (default `https://api.zevsight.com`) |
| `ZEVSIGHT_APP_URL` | Dashboard, for the login link (default `https://app.zevsight.com`) |
| `ZEVSIGHT_CONFIG_DIR` | Keep logins in another folder |
| `ZEVSIGHT_NO_UPDATE_NOTIFIER` | `1` turns off the once-a-day update notice |
| `ZEVSIGHT_DEBUG` | Print network errors in full |
| `NO_COLOR` | Plain output |

## Update

```sh
zevsight update            # with the tool you installed it with (npm, pnpm, yarn or bun)
zevsight update --check
zevsight version
```

## Security

- Keys are stored in your user config folder, readable only by you (folder `0700`, file `0600`). `zevsight auth status` shows where.
- Keys only travel over HTTPS (plain HTTP only to `localhost`), and live tail sends the key in its first message, never in the URL.
- `login --with-token` reads from stdin or a hidden prompt, never from the command line.
- `zevsight logout` forgets the key here; revoke it in **API keys** to stop it everywhere.

## Developing

```sh
npm install
npm test                    # builds, then unit tests and the real binary against a stand-in API
npm run typecheck && npm run lint
ZEVSIGHT_API_URL=http://localhost:3080 node dist/index.js login --with-token --engine-url http://localhost:3082
ZS_INTEGRATION=1 ZS_IT_API_KEY=zsr_… ZS_IT_INGEST_KEY=zsi_… npm run test:integration    # against the local stack
```

Releasing: [RELEASING.md](RELEASING.md). Docs: https://docs.zevsight.com/tools/cli
