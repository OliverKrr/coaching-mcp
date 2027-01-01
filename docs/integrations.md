# Integrations and connected MCP servers

Per-user connections to Hevy, Intervals.icu and Garmin Connect, and the gateway that mounts
further MCP servers behind the one connector. Both need `SECRETS_KEY`. Back to the [README](../README.md).

## Integrations (optional, per user)

With `SECRETS_KEY` set, each user can connect third-party services on their account page —
**Hevy** (strength logging; requires the user's own Hevy Pro API key), **Intervals.icu**
(training analytics; the user's own athlete id + API key) and **Garmin Connect** (the user's own
Garmin Personal API key). Credentials are validated live
before being stored, sealed with AES-256-GCM under the server master key (a leaked database
alone yields nothing; the AAD binds every ciphertext to its user), never rendered back, and
removed with the account. Users without a stored credential see none of that service's tools;
if a service later rejects the credential, tools answer with plain guidance to update it on
the account page.

- **Hevy** (`hevy_*` tools): the full Hevy API surface — workouts (list/get/count/events,
  create, update), routines (list/get, create, update), exercise templates (search across the
  whole catalog, list/get, create custom, per-exercise history), routine folders (list/get,
  create), body measurements (list/get, create, update), and account info.
- **Intervals.icu** (`icu_*` tools): lean CSV exports built for sandbox-side analysis, not an
  API mirror — `icu_export_activities` (date range, selectable fields, type filter, optional
  short-distance exclusion), `icu_export_wellness` (daily fitness/recovery records), and
  `icu_export_weekly_summary` (server-side per-week × per-type aggregation with an ALL row).
  Results are compact CSV meant to be heredoc'd into the assistant's code-execution sandbox;
  oversized results are refused with guidance instead of being silently diverted out of the
  conversation.
- **Garmin Connect** (`garmin_api_*` tools): a passthrough to the Garmin Connect Personal API
  driven by Garmin's own published OpenAPI spec, which the server loads from Garmin's docs page
  (cached 6 h, last good copy kept if a refresh fails). `garmin_api_endpoints` documents the API
  from that spec (index, search, full schema of one operation); `garmin_api_get` forwards any GET
  operation the spec lists, with the user's key exchanged for a short-lived token; and
  `garmin_api_request` (POST/PUT/PATCH/DELETE) is registered only while the spec lists such an
  operation. Garmin's changes reach the tools on the next spec refresh with no server update.
  Requests outside the spec, unsafe paths and the token service are refused before anything is
  sent. JSON comes back verbatim. Files (the zipped original activity) and results past the inline
  cap are parked in memory for 30 minutes and offered as a download link that opens only for the
  same user, signed in to the account page.

## The daily note on a Garmin watch

[Coach Glance](https://github.com/OliverKrr/garmin-connectiq/tree/main/apps/coach-glance) is a Garmin
watch app that shows one coach note per day from the user's Intervals.icu calendar: a status, the
session's range from floor to ceiling, and why, next to fitness, fatigue and form. The assistant
writes the note, which takes a tool that can write the calendar: the `icu_*` tools above only read,
so connect an Intervals.icu MCP server (below, or directly in the AI app). The app's
[setup guide for AI assistants](https://github.com/OliverKrr/garmin-connectiq/blob/main/apps/coach-glance/COACH_SETUP.md)
has the format and the rules to keep; in this server they fit in a reference or in the prompt of a
morning routine.

## Voice notes into the journal

A note spoken on the go can reach the coach without opening the AI app. On the account page, under
"Voice notes", each user creates a **capture key**; a service that holds it appends notes to that
user's journal as `[via voice note] …`, and the coach reads them at the next session start. No
`SECRETS_KEY` is needed.

[voice-notes](https://github.com/OliverKrr/voice-notes), a self-hosted service, records on a Garmin
watch or in the browser, transcribes, and sends. Its operator sets `NOTES_COACH_URL` to
`<PUBLIC_URL>/capture`; each person pastes their key on its settings page. With it, "Talk to coach"
in Coach Glance (above) reaches this server from the watch.

Any other service can send the same request:

```sh
curl -X POST https://coach.example.com/capture \
  -H "Authorization: Bearer cap_…" -H "Content-Type: application/json" \
  -d '{"id": "note-1", "recorded_at": 1760686200, "transcript": "My calf is tight today."}'
```

- `id` makes a retry safe: a repeated one is acknowledged and not written again (remembered 90 days).
- `recorded_at` (unix seconds, optional) is named in the entry when the note arrives over an hour late.
- `transcript`: at most 20,000 characters; the storage quota applies, and 30 captures per hour per user
  (shared with Telegram).
- `GET` with the key answers 200 while it works, 401 once it was replaced or removed.

The key only appends: it opens no MCP session and reads nothing. It is stored as a hash, shown once,
and ends with the account or when an admin disables the user.

## Connected MCP servers — the per-user gateway

Some AI apps and plans (free Claude accounts, for example) allow only **one** custom MCP
connector. So each user can attach
further MCP servers on their account page ("Connected MCP servers"), and their coaching
sessions mount those servers' tools alongside the native ones — one connector carries
everything. Requires `SECRETS_KEY`.

- **Verbatim schemas, attributed names.** Upstream input schemas, annotations, and server
  instructions reach the assistant untouched — a curated upstream (rich per-endpoint guidance)
  keeps its full value. Tool names carry a mandatory per-server prefix (derived from the
  server's name unless set explicitly; unique per user), and descriptions/titles are prepended
  with the server name — so in tool lists and permission dialogs every tool is traceable to its
  server, and similar names from different servers can never be confused. The session
  instructions tell the assistant about each prefix, so upstream docs referencing original
  names still resolve.
- **Own account, own credentials.** OAuth upstreams get the standard dance (discovery, dynamic
  client registration, PKCE) started from the account page — the user authorizes with their own
  account and subscription there; static-token upstreams take a pasted token; URLs with an
  embedded access token (`…/mcp?token=…`) work as pasted — the query part is split off, sealed
  like any other credential, and re-attached only at connect time (the visible URL and logs
  never contain it). Credentials are sealed in the per-user secret store and removed with the
  account. This is a convenience
  gateway, not a way around an upstream's pricing: each user still needs their own access to
  the upstream service.
- **Failure-tolerant.** An unreachable or unauthorized upstream is skipped for that session and
  its status (with "Reconnect") shows on the account page — coaching never breaks.
- **SSRF-guarded.** Gateway URLs must be https and must not resolve to private/internal
  addresses (checked at save time and on every request, including redirects). DNS-rebinding is
  neutralized by TLS: internal services cannot present a valid certificate for a hostile name.
  Caps: 5 servers per user, 200 mounted tools per session.
