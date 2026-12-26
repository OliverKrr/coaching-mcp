# Configuration

Environment variables of `coaching-mcp serve`. The single-user stdio mode reads only `DATA_DIR`,
`SEED_DIR`, the `HISTORY_*` variables and `INDEX_BUDGET_BYTES`. Back to the [README](../README.md).

| Variable                      | Default                       | Description                                                                                               |
| ----------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`                  | — (required)                  | External base URL incl. any path prefix; OAuth issuer identity                                            |
| `OIDC_CLIENT_ID`              | — (required)                  | OAuth client registered at the identity provider                                                          |
| `OIDC_CLIENT_SECRET`          | — (required)                  | …and its secret                                                                                           |
| `OIDC_ISSUER`                 | `https://accounts.google.com` | Any OIDC-discoverable issuer                                                                              |
| `ADMIN_EMAILS`                | —                             | Comma-separated admins: implicitly allowed, gate `/admin`                                                 |
| `REGISTRATION`                | `open`                        | `closed` disables self-registration (invite-only mode)                                                    |
| `ALLOWED_EMAILS`              | —                             | Comma-separated bootstrap allowlist (skips approval)                                                      |
| `ALLOWED_EMAILS_FILE`         | —                             | Newline-separated allowlist file; merged, hot-reloaded                                                    |
| `TELEGRAM_BOT_TOKEN`          | —                             | Bot token (BotFather) — enables Telegram notifications + chat actions                                     |
| `TELEGRAM_ADMIN_CHAT_ID`      | —                             | Operator's chat id — the only chat allowed to drive membership actions                                    |
| `NOTIFY_URL`                  | —                             | Send-only webhook: plain-text POST per signup/quota request                                               |
| `QUOTA_DEFAULT_MB`            | `50`                          | Default per-user storage quota (admins can override per user)                                             |
| `OPERATOR_CONTACT`            | —                             | Public email or URL for setup questions, shown in `/ai-setup.md`                                          |
| `DATA_DIR`                    | `/data`                       | auth.db + per-user DBs (persistent volume)                                                                |
| `SEED_DIR`                    | `/seed`                       | Seed template for new users                                                                               |
| `PORT`                        | `8000`                        | HTTP listen port                                                                                          |
| `ACCESS_TOKEN_TTL`            | `3600`                        | Access-token lifetime (seconds)                                                                           |
| `REFRESH_TOKEN_TTL`           | `7776000`                     | Refresh-token lifetime (seconds, rotated on use)                                                          |
| `SECRETS_KEY`                 | —                             | 32-byte base64 master key for per-user secrets (`openssl rand -base64 32`); unset → integrations disabled |
| `PROTECTED_APPS`              | —                             | `name=http://host:port[/base],…` internal tools served at `/apps/<name>/` behind the login                |
| `PROTECTED_APP_<NAME>_EMAILS` | —                             | Per-app email allowlist (required for anyone to reach the app)                                            |
| `PROTECTED_APP_<NAME>_HEADER` | —                             | `Name: value` header added to every request forwarded to that app (a client-sent copy is replaced)        |
| `APP_SESSION_TTL`             | `86400`                       | Web session lifetime (seconds) after a sign-in that started at a protected app                            |
| `HEVY_API_BASE`               | `https://api.hevyapp.com/v1`  | Hevy API base (override for tests)                                                                        |
| `GARMIN_API_BASE`             | Garmin's API host             | Garmin Personal API base (override for tests)                                                             |
| `GARMIN_DOCS_URL`             | Garmin's Swagger page         | Garmin spec source: docs page or plain OpenAPI JSON URL (override for tests)                              |
| `GATEWAY_ALLOW_INSECURE`      | —                             | `1` relaxes the gateway SSRF policy (http + private hosts) — tests only, never production                 |
| `INDEX_BUDGET_BYTES`          | `30000`                       | Size 'main' should stay under; session starts warn when over (never a hard cap)                           |
| `TOOL_USAGE_MAX_AGE_DAYS`     | `180`                         | Retention for the aggregated per-tool usage counters shown on `/admin` (counts only, no payloads)         |
| `HISTORY_MAX_AGE_DAYS`        | `90`                          | Change-history retention: entries older than this are pruned                                              |
| `HISTORY_MAX_PER_DOC`         | `40`                          | Change-history entries kept per document                                                                  |
| `HISTORY_MAX_BYTES`           | `10485760`                    | Total change-history size per user DB (10 MiB)                                                            |
