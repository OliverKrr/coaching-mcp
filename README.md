# <img src="docs/icon.png" width="40" alt=""> coaching-mcp

[![ci](https://github.com/OliverKrr/coaching-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/OliverKrr/coaching-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/OliverKrr/coaching-mcp?sort=semver)](https://github.com/OliverKrr/coaching-mcp/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A526-brightgreen)
![Web UI](https://img.shields.io/badge/web%20UI-zero%20JavaScript-8A2BE2)

Multi-user coaching MCP server for AI assistants (Claude, ChatGPT, Gemini, Le Chat or any MCP client with remote-server OAuth support), backed by SQLite + FTS5. Serves a `SKILL.md`
coaching knowledge base with full-text search, reference documents, a session journal, open
items, and stored scheduled routines — one isolated database per user, with a **built-in OAuth
2.1 authorization server** that federates login to an OIDC identity provider (Google by
default). Coaching is **topic-based**: the server ships installable topic packs (endurance
training, nutrition/meal planning, or any custom topic), and each user picks one or several
during a conversational onboarding. Users connect from their own AI app via its standard
custom-connector flow, and can connect several apps to the same account at once; nobody handles
tokens or secrets.

![Your chat app talks to coaching-mcp, which keeps a record of your own](docs/flow.svg)

The same with pictures, and what goes well with it: [oliverkrr.de/projects/coaching-mcp](https://oliverkrr.de/projects/coaching-mcp/)

> Coaching one athlete in Claude Code, on a machine of your own? [coachctl](https://github.com/OliverKrr/coachctl)
> is the single-user alternative: the record as plain files in a git workspace, a CLI instead of a
> server, and an importer for snapshots of this server. This server stays the choice for claude.ai
> chat, several users, or coaching without a machine of your own.

The same container serves a small human-facing site — setup guide, routines, and a full
self-service account area — server-rendered, bilingual (English/German), dark-mode aware, and
with **zero JavaScript** (`script-src 'none'`):

| The setup guide every user starts from                    | Self-service account page (dark mode)                              |
| --------------------------------------------------------- | ------------------------------------------------------------------ |
| ![Setup guide landing page](docs/screenshots/landing.png) | ![Account page in dark mode](docs/screenshots/account-dark.png)    |
| **Routines — designed in chat, run as scheduled tasks**   | **Every document editable in the browser**                         |
| ![Routines page](docs/screenshots/routines.png)           | ![A reference document in the editor](docs/screenshots/editor.png) |

```
AI app — Claude, ChatGPT, Gemini, … (per-user MCP connector, OAuth 2.1 + PKCE)
   │
   ▼
coaching-mcp serve (one container)
   ├── /mcp          Streamable HTTP MCP endpoint
   ├── /authorize …  built-in OAuth AS → OIDC login (e.g. Google) → membership check
   ├── /account      self-service page: export all data, delete account
   ├── /admin        operator page: approve registrations, quotas, users
   └── /data/users/<id>/skill.db   one coaching DB per user
```

## Tools

Sessions get tools to start a session with the coaching context, search the whole record, read
and edit sections and references, keep the journal, open items and metrics, store routines and
install topic packs. The full list is in [docs/tools.md](docs/tools.md).

## Quick start (multi-user, Docker Compose)

```yaml
services:
  coaching_mcp:
    build: . # or: image: ghcr.io/oliverkrr/coaching-mcp:main
    ports:
      - "8000:8000"
    environment:
      PUBLIC_URL: "https://coaching.example.com" # external URL (may include a path prefix)
      OIDC_CLIENT_ID: "${OIDC_CLIENT_ID}"
      OIDC_CLIENT_SECRET: "${OIDC_CLIENT_SECRET}"
      ADMIN_EMAILS: "you@example.com" # always allowed; other users self-register
    volumes:
      - coaching_data:/data

volumes:
  coaching_data:
```

Then each user adds `https://coaching.example.com` as a custom connector (remote MCP server) in
their AI app, as that app's current documentation describes, and signs in with the identity
provider. `PUBLIC_URL/ai-setup.md` lets their assistant check the requirements and guide them. Admins
are in immediately; everyone else lands as a pending request the admin approves (see [who can log in](docs/operating.md#who-can-log-in)). A user's database is created on first successful login, seeded from the built-in
[template](docs/topics-and-routines.md).

### Identity provider setup (Google example)

1. Google Cloud Console → APIs & Services → OAuth consent screen: External, publish (only the
   `openid email profile` scopes are used — no verification review needed).
2. Credentials → Create OAuth client ID → Web application → authorized redirect URI:
   `<PUBLIC_URL>/oidc/callback`.
3. Put the client id/secret into `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET`.

Any OIDC-discoverable issuer works — set `OIDC_ISSUER` to override the Google default.

## AI apps: any MCP client, several at once

The server is not tied to one assistant. Its OAuth 2.1 authorization server offers what remote
MCP clients negotiate: dynamic client registration (RFC 7591, with `client_name` stored for
display), **client ID metadata documents** (an https `client_id` serving the client's redirect
URIs and name, fetched through the same SSRF guard as gateways and cached for an hour), PKCE
with S256, protected-resource metadata (RFC 9728) and the `iss` parameter on every
authorization response (RFC 9207). Any app that adds remote MCP servers with OAuth connects
through that flow: chat apps such as Claude, ChatGPT, Gemini or Le Chat and developer tools such
as Cursor or VS Code. Where an app hides the option (a plan, a developer mode, an admin) is the
app's business and changes often, so this README and the setup pages point to the app's own
documentation instead of naming menus.

Before connecting, a person can hand their assistant `PUBLIC_URL/ai-setup.md`: a Markdown
guide written for AI assistants (requirements, live server facts such as the sign-in provider,
access mode and enabled features, notes per app, setup steps, troubleshooting, and where to get
help: `OPERATOR_CONTACT` if set, and this repository's issues). `PUBLIC_URL/llms.txt` points to
it, and the setup page offers the sentence to paste into the assistant.

The first time an app connects, the user is asked after signing in whether to allow it; the
page names where the access will be sent, since an app's name is its own claim. An app that
already holds the user's tokens is not asked again. Redirect URIs must be https, loopback http,
or a native app's own scheme.

Each app registers as its own client with its own tokens, so one user can coach from several
assistants at the same time on one record. The account page lists them under **Connected AI
apps** (name, connected since, last used) with a per-app disconnect, which revokes that app's
tokens and leaves the others' sessions running. The server instructions tell every assistant
that it may share the record with others (re-read before rewriting, prefer exact edits, log
decisions in the journal) and to map Claude-flavoured examples (projects, scheduled tasks,
code execution) onto its own platform's features.

## On the watch (optional)

The assistant can put its word for the day on a Garmin watch: the open-source app
[Coach Glance](https://github.com/OliverKrr/garmin-connectiq/tree/main/apps/coach-glance) shows one note
per day from the user's Intervals.icu calendar. Hand your assistant its
[setup guide](https://github.com/OliverKrr/garmin-connectiq/blob/main/apps/coach-glance/COACH_SETUP.md);
[docs/integrations.md](docs/integrations.md#the-daily-note-on-a-garmin-watch) says what it needs.
To speak a note into the watch and read it later as text, there is
[Voice Notes](https://github.com/OliverKrr/garmin-connectiq/tree/main/apps/voice-notes) with its own
[server](https://github.com/OliverKrr/voice-notes).

## Security posture

Per-user isolation is structural (one SQLite file per user; per-session MCP servers; tools never
see identity). All HTML pages ship a strict CSP (`script-src 'none'` — the pages contain no
JavaScript at all), `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`. OAuth tokens
and codes are stored hashed; refresh tokens rotate with reuse-theft revocation; user secrets are
encrypted at rest; the auth endpoints are rate-limited per client IP. Logs carry ids and events,
never content or secrets.

## Documentation

- [docs/operating.md](docs/operating.md): who can log in, notifications, quotas, proxies, the
  account page, protected apps, stdio mode, `coaching-cli`, snapshot and restore
- [docs/configuration.md](docs/configuration.md): every environment variable
- [docs/tools.md](docs/tools.md): the MCP tools
- [docs/integrations.md](docs/integrations.md): Hevy, Intervals.icu, Garmin Connect, and further
  MCP servers behind the one connector
- [docs/topics-and-routines.md](docs/topics-and-routines.md): the seed template, topic packs,
  scheduled routines and the Claude Code workspace
- [docs/design-decisions.md](docs/design-decisions.md): why the non-obvious mechanisms work as
  they do

## Releases

Versions are tagged (`vX.Y.Z`) with notes on
[GitHub Releases](https://github.com/OliverKrr/coaching-mcp/releases). `just release X.Y.Z`
runs the whole sequence — version stamp, quality gate, commit, tag, push, release — see
[RELEASING.md](RELEASING.md).

## Feedback & contributions

Issues and pull requests are welcome at
[github.com/OliverKrr/coaching-mcp](https://github.com/OliverKrr/coaching-mcp). The server
actively advertises this channel to its users: the MCP server instructions and the seeded
`SKILL.md` tell each user's assistant that it may offer to file feature requests, bug reports,
or PRs upstream on the user's behalf — described generically, and **never containing personal or
coaching data, e-mail addresses, deployment URLs, or API keys** (issues and PRs are public).

## Related projects

![You speak into the watch, your server writes it down, the AI coach decides, your calendar gets the note, and the watch shows it](docs/together.svg)

This is how they play together. Each also works alone: **[oliverkrr.de](https://oliverkrr.de/)** shows them all with pictures and helps you pick the parts you need.

- [**coachctl**](https://github.com/OliverKrr/coachctl): the single-user coaching CLI for coding agents, with the record as plain files
- [**Coach Glance**](https://github.com/OliverKrr/garmin-connectiq/tree/main/apps/coach-glance) ([Connect IQ Store](https://apps.garmin.com/apps/89c26703-facc-46fc-81ab-c012d02f5a10)): shows the coach's daily note on a Garmin watch
- [**garmin-connectiq**](https://github.com/OliverKrr/garmin-connectiq): all the Garmin watch apps, also Run Cockpit (a full-screen running page) and Sauna Cockpit (a sauna timer with heart rate)
- [**voice-notes**](https://github.com/OliverKrr/voice-notes): speak a note into the watch; it arrives transcribed, also in an agent's inbox folder
- [**hevy2garmin**](https://github.com/OliverKrr/hevy2garmin): puts Hevy gym workouts on Garmin Connect with exercises, sets and weights

**Need a hand?** Give your AI assistant the link to this repository and ask it to help you run it or connect your app:
https://github.com/OliverKrr/coaching-mcp

## Support

coaching-mcp is free. If it is useful to you, you can
[leave a tip on Ko-fi](https://ko-fi.com/oliverkrr). It is optional and unlocks nothing.

## License

MIT — see [LICENSE](LICENSE).
