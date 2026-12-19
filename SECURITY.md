# Security

coaching-mcp holds one coaching database per user, signs them in through its own OAuth 2.1
authorization server and stores their integration keys, so a flaw can expose other users' data.

## Reporting a vulnerability

Report it privately through GitHub: the repo's **Security** tab, **Report a vulnerability**. Please
do not open a public issue for it, and never include a real user's data, tokens or a deployment's
URL. Include the endpoint or tool, what an attacker can do, and the conditions (configuration,
which login, which MCP client).

## Scope

In scope: the server (MCP endpoint, OAuth and OIDC flow, web pages, per-user gateway), the CLIs,
the Docker image published from this repo, and the defaults in `README.md`.

Out of scope: the identity provider, the AI apps that connect, Intervals.icu, Hevy, Telegram and
other connected services (report those upstream), and deployments that depart from the documented
defaults.

The defaults and their trade-offs are described in [README.md](README.md#security-posture).
