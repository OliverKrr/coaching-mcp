# Running a server

What an operator needs after the [quick start](../README.md#quick-start-multi-user-docker-compose):
who can log in, notifications, quotas, proxies, the account page, protected apps, the other
binaries, and backups. Every variable is listed in [configuration.md](configuration.md).

## Who can log in

Authentication proves identity; **membership** decides access — and it lives in the server's own
database, managed at runtime:

- **Admins** (`ADMIN_EMAILS`, comma-separated) are always allowed and get the `/admin` page:
  pending access requests, quota requests, and the user list with disable/enable/delete and
  per-user quota controls.
- **Self-registration** (default): any verified login that isn't known yet becomes a _pending
  request_ — the visitor sees a "request received" page, the operator gets a notification (see
  below) and approves or rejects on `/admin` or straight from Telegram. Nothing is provisioned
  until approval. Set `REGISTRATION=closed` to turn this off.
- **Bootstrap allowlist** (optional): addresses in `ALLOWED_EMAILS` and/or an
  `ALLOWED_EMAILS_FILE` (one per line, `#` comments, hot-reloaded) skip the approval step —
  useful for seeding a deployment and as lockout recovery.

Rejected or disabled users get a neutral denial page; disabling revokes all tokens immediately.

## Operator notifications (optional)

Two channels, both best-effort and independent:

- **Telegram** (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_ADMIN_CHAT_ID`): signup and quota requests
  arrive as bot messages with inline **Approve/Reject/Grant** buttons — routine admin actions
  happen from chat, and the edited message doubles as an audit trail. The server registers its
  webhook itself on boot (`<PUBLIC_URL>/telegram/webhook`, secret-token verified; actions are
  additionally restricted to the admin chat id). Create the bot with @BotFather; the chat id is
  in `getUpdates` after you message the bot once.
- **Plain webhook** (`NOTIFY_URL`): fire-and-forget text `POST` per event — works with any
  push service or chat incoming webhook. Send-only.

## User-side Telegram (opt-in, per user)

Users may connect the same bot via a `t.me` deep link on the pending page and on `/account`
(bots cannot message anyone who hasn't started them, so this is strictly opt-in; disconnect
anytime). Once linked, three things work:

- **Notifications**: approval and quota changes reach them as push messages.
- **Coach pushes**: their sessions gain a `notify_user` tool, so a scheduled routine run can
  deliver its final check-in or summary straight to the phone (budgeted per user per day). The
  seeded coaching-method reference tells the assistant to mirror routine pushes there when the
  tool is present.
- **Quick capture**: any plain text they send the bot is appended to their coaching journal as
  `[via Telegram] …` (LLM-free, quota-checked, rate-limited) — the coach reads it at the next
  session start.

## Storage quotas

Each user gets a storage quota (default 50 MB of stored content — generous for coaching
knowledge, hard against misuse as free file storage). Per-document caps: 1 MB per
section/reference, 64 KB per journal entry (text plus any attached correction), routine, or open
item; writes are also budgeted at 60/min per user. The connected assistant sees the quota: write responses and the session-start
context carry a warning from 80% usage, `get_version` reports usage, an over-quota write returns
a self-describing error, and the `request_quota_increase` tool lets the assistant ask the
operator for more (with a reason) — grantable from Telegram or `/admin`. Admins can set
per-user quotas anytime; `QUOTA_DEFAULT_MB` changes the default.

## Reverse proxies / path prefixes

`PUBLIC_URL` may include a path prefix (e.g. `https://example.com/coaching`). The server mounts
its routes at `/` and builds all advertised URLs from `PUBLIC_URL`, so put it behind a
prefix-stripping proxy location and everything (metadata discovery, OIDC callback, account page)
lines up. RFC 8414 suffixed discovery paths (`/.well-known/oauth-authorization-server/<suffix>`)
are handled.

## Account page — view, edit, export & delete

`<PUBLIC_URL>/account` lets every user self-serve their data rights:

- **View & edit** (`/account/data`): browse every document the server stores — knowledge
  sections, reference documents, journal entries, open items, stored routines — and edit them
  directly in the browser: fix a section the assistant got wrong, create or delete documents
  (the `main` SKILL.md section is edit-only), edit a journal entry along with its correction and
  archive flag (or remove it), change an open item's content or status, copy a routine prompt
  into a Claude scheduled task.
  Section/reference/routine saves are guarded by an optimistic-concurrency check, so a save
  never silently overwrites a change a coaching session made in the meantime.
- **Export**: one click downloads a zip with every document as markdown (`SKILL.md`,
  `sections/`, `references/`, `journal.md`, `open-items.md`, `routines.md`,
  `seed-manifest.json`) plus a restorable binary copy of their `skill.db`.
- **Delete account**: type-your-email confirmation, then the user's database directory is
  removed and all tokens revoked — immediate and irreversible on the server. Operator backups
  expire on the deployment's own retention schedule.

Privacy baseline: user isolation is structural (one SQLite file per user; the tool layer only
ever sees a DB handle), logs carry user ids and event names but never content, and no per-user
password exists anywhere — identity comes from the IdP, authorization from the membership state.

## Protected apps (operator)

`PROTECTED_APPS="name=http://host:port,…"` serves internal web tools at `/apps/<name>/` behind
the same Google login — with a **per-app email allowlist**
(`PROTECTED_APP_<NAME>_EMAILS`), because login alone must not expose personal dashboards to
every coached user. HTML responses get root-absolute references (`href/src/action/hx-*`),
`Location` headers, and cookie paths rewritten onto the prefix so small dashboards work
unmodified; other content streams through untouched. Authorized users see their tools linked on
the account page. WebSockets are not supported.

An app built for a fixed base path (a framework `basePath`) takes it as the path of its target:
`name=http://host:port/base` forwards `/apps/<name>/x` as `/base/x`. Build the app with the
same public path it is served under, and its own prefixed URLs pass through unchanged.
`PROTECTED_APP_<NAME>_HEADER="Name: value"` adds one header to every forwarded request, for
example a shared secret that lets the app refuse clients that bypass the proxy. A client-sent
header of that name is replaced. Every forwarded request also carries `X-Forwarded-Email`, the
address of the signed-in user, so one app can serve several people and keep their data apart.

Opening an app signed out goes straight to the login and back to the app. The session then lasts
`APP_SESSION_TTL`; raise it for apps installed on a phone. Someone who only uses an app still needs
an active account here: list the address in `ALLOWED_EMAILS` or approve the request.

## Single-user stdio mode

The bare `coaching-mcp` command is the classic single-user stdio server (database at
`DATA_DIR/skill.db`, seeded once from `SEED_DIR`) — for local use or MCP clients that spawn a
subprocess. It needs none of the auth configuration.

## Local CLI (`coaching-cli`)

For shell-native callers — scripts, cron jobs, coding agents — `coaching-cli` gives direct
access to a coaching database with no server, no OAuth, and no MCP session: it builds the same
tool set in-process, so every write keeps full-text search, change history, and seed semantics.

```sh
coaching-cli --db ./mycoach tools                 # discover: name — purpose
coaching-cli --db ./mycoach tool record_metric    # one tool's description + JSON schema
coaching-cli --db ./mycoach context               # session start (start_session)
coaching-cli --db ./mycoach search "calf" journal
coaching-cli --db ./mycoach call append_journal '{"entry":"Easy 10k, calf fine."}'
```

`--db` takes the directory containing `skill.db` (or the file itself) and defaults to
`$DATA_DIR`; `--seed` optionally seeds a fresh database. Exit codes: 0 ok, 1 tool error,
2 usage error. The database uses WAL, so pointing the CLI at a live server's per-user DB is
safe.

## Snapshot & recovery

`coaching-mcp-snapshot` dumps a SQLite database to a local directory — a lossless,
WAL-safe binary copy for recovery plus human-readable markdown for inspection. It operates
on a **local DB file path** (in multi-user mode: `DATA_DIR/users/<id>/skill.db`); how you reach
the file (locally, `docker exec`, etc.) is up to your deployment.

```sh
just snapshot                 # → ./snapshots (gitignored)
just snapshot /path/to/out    # custom output dir
# or directly:
node dist/snapshot-cli.js ./snapshots --db /data/users/<id>/skill.db
```

Output (full mode):

| File                   | What                                                                                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skill.db`             | Lossless online backup — the recovery artifact (FTS, triggers, timestamps, journal).                                                                     |
| `SKILL.md`             | The `main` knowledge section.                                                                                                                            |
| `sections/<name>.md`   | Other sections.                                                                                                                                          |
| `references/<name>.md` | Reference documents.                                                                                                                                     |
| `journal.md`           | All journal entries, newest first, with timestamps (inspection only).                                                                                    |
| `open-items.md`        | All open items with kind/status (inspection only).                                                                                                       |
| `routines.md`          | All stored routines with cadence/status (inspection only).                                                                                               |
| `records.json`         | Journal, open items, metric series and points, routines with ids and raw timestamps: the machine-readable export for migrating a record to another tool. |

`--seed-only` emits just `SKILL.md` + `references/*.md` (the files the seed loader reads).

### Apply / restore (files → DB)

`coaching-mcp-restore` is the inverse of snapshot: it upserts the `sections` and `refs` tables
from a seed directory into a **live** DB. This is how edited seed files (`SKILL.md`,
`sections/*.md`, `references/*.md`) reach a DB that has already been seeded — `seedFromDirectory()`
only loads when the DB is empty, so editing seed files alone never updates a running DB.

```sh
node dist/restore-cli.js /seed --db /data/users/<id>/skill.db --dry-run  # preview only
node dist/restore-cli.js /seed --db /data/users/<id>/skill.db           # apply for real
```

It reads each seed file, compares it to the existing row, and upserts only when the content
actually differs (so `updated_at` is bumped only on real changes and the FTS index stays in
sync via triggers). The `journal` and `open_items` tables are never touched, so live coaching
history is preserved. A `seed-manifest.json` written by snapshot arms the **clobber guard**:
content changes where the live doc is newer than the manifest timestamp are conflicts that abort
the write unless `--force` is passed; `--dry-run` reports them as `STALE SEED` warnings.

**Recovery** (any deployment): stop the server, replace the target `skill.db` with the backed-up
copy (delete any `-wal`/`-shm` sidecars), start the server.
