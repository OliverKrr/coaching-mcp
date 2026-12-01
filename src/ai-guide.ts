import type { ServerResponse } from "node:http";
import { registrationOpen } from "./auth/allowlist.js";
import type { ServeContext } from "./context.js";
import { projectInstructions } from "./landing.js";
import { REPO_URL, VERSION } from "./version.js";

/**
 * The setup guide written for AI assistants, served as plain Markdown at
 * /ai-setup.md (with /llms.txt as the conventional entry point). A person can
 * hand their assistant this URL before connecting anything: the assistant
 * reads what the server needs, checks that against its own capabilities, and
 * walks the person through the setup. The "server facts" are rendered from the
 * live configuration, so the guide never promises a feature this deployment
 * has switched off. Public page: configuration only, never identities.
 */

const GUIDE_DATE = "2026-12-01";

function identityProvider(issuer: string | undefined): string {
  if (!issuer) return "the server's identity provider";
  try {
    const host = new URL(issuer).hostname;
    if (host === "accounts.google.com") return "Google";
    if (host.endsWith("microsoftonline.com")) return "Microsoft";
    return `the identity provider at ${host}`;
  } catch {
    return "the server's identity provider";
  }
}

function contactLine(contact: string | undefined): string {
  if (!contact) {
    return "- **Access, approval or account questions:** ask the person who gave you this server's address; they know its operator.";
  }
  const isMail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact);
  return `- **Access, approval or account questions, or a problem you cannot solve:** the operator of this server, ${isMail ? `by email: ${contact}` : contact}.`;
}

export function renderAiGuide(ctx: ServeContext): string {
  const base = ctx.cfg.publicUrl;
  const idp = identityProvider(ctx.cfg.oidcIssuer);
  const open = registrationOpen();
  const integrations = ctx.cfg.secretsKey !== undefined;
  const telegram = ctx.notify.telegram !== undefined;

  const facts = [
    `- **MCP server URL:** \`${base}\` (Streamable HTTP; \`${base}/mcp\` works too). Add exactly this as a remote MCP server or custom connector.`,
    "- **Authentication:** OAuth 2.1 with PKCE (S256), started by your app when the server answers 401. Dynamic client registration (RFC 7591) and client ID metadata documents are supported, protected-resource metadata (RFC 9728) is published, and every authorization response carries `iss` (RFC 9207). No API key, no client secret, nothing to paste except the URL.",
    `- **Sign-in:** the person signs in with ${idp} in the browser window your app opens.`,
    open
      ? "- **Access:** anyone may request access by signing in; the operator approves each new person. Until then the sign-in ends on a 'request received' page and the connection does not complete."
      : "- **Access:** invitation only. Only addresses the operator has added can sign in; everyone else sees an 'access not granted' page.",
    `- **Per-person data:** each person gets their own private coaching database. Several AI apps can be connected to the same person's account at the same time and share it.`,
    `- **Optional features on this server:** per-person integrations (Hevy, Intervals.icu, Garmin Connect, other MCP servers) ${integrations ? "are enabled" : "are switched off"}; the Telegram bot ${telegram ? "is enabled" : "is not set up"}.`,
    `- **Server version:** ${VERSION}. Human setup page: ${base}/ · Account page: ${base}/account`,
  ];

  return `# Coaching MCP server: setup guide for AI assistants

> You are reading this because a person wants to use this coaching server with you, or asked
> whether that works. This page is written for you, the assistant. Check the requirements below
> against what you can actually do, tell the person plainly whether it works with you, and then
> walk them through the setup in their own language, one step at a time. Describe what to look
> for in your app's settings rather than inventing exact menu paths you cannot see.

## What it is

A personal coaching memory reached over MCP: goals, plans, a coaching journal, open items,
metrics and scheduled check-in prompts, for training, nutrition or any topic the person picks.
The assistant (you) does the coaching; the server keeps the record between conversations and
across devices and apps. The first conversation is an onboarding interview that builds the
person's coaching documents. Everything is editable, exportable and deletable by the person at
${base}/account.

## Server facts (live)

${facts.join("\n")}

## Requirements: check these first

1. **You can add a remote MCP server by URL, with OAuth sign-in.** A local-only MCP setup
   (stdio, a command to run) cannot reach this server. If you can only use MCP servers that an
   administrator configured, the person needs that administrator.
2. **The person can sign in with ${idp}** and has access (see "Access" above).
3. **Nice to have, not required:**
   - Project or custom instructions (so every conversation starts with \`start_session\`).
   - Code execution (the integrations export CSV meant for analysis in a sandbox). Without it,
     summarise data in the conversation instead of promising charts.
   - Scheduled tasks that run with this connector attached (for the coaching routines). Without
     them, routines become prompts the person pastes in themselves.

## Notes per app (as of ${GUIDE_DATE}; menus and plan limits change)

- **Claude** (apps and claude.ai): Settings → Connectors → Add custom connector → the URL.
  Projects, scheduled tasks and code execution are all available, depending on the plan.
- **ChatGPT** (web): turn on developer mode in the settings, then add a custom MCP server /
  connector with the URL and OAuth. ChatGPT asks for confirmation before write tools.
- **Gemini** (gemini.google.com): Settings → Connected apps → Custom apps, where Google offers
  it (at the time of writing reported as US-only, personal accounts, English).
- **Le Chat / Mistral:** Connectors → add a custom MCP connector. MCP prompts and resources are
  not supported there; the tools are.
- **Microsoft Copilot:** the consumer app has no custom connectors; Copilot Studio (work
  accounts) can add MCP servers.
- **Developer tools** (Claude Code, Cursor, VS Code, Codex, Gemini CLI and similar): add a
  remote HTTP MCP server with the URL; they run the same OAuth flow.

## Setup, step by step

1. Add the MCP server URL in the app (see above).
2. The app opens a browser window: sign in with ${idp} and allow the connection.
3. ${open ? "New people: the first sign-in sends an access request to the operator. After approval, connect again." : "If the sign-in says access was not granted, the operator has to add the address first."}
4. Optional but recommended: create a project (or Gem, or whatever the app calls it) named
   "Coaching" and paste the project instructions below into its instructions.
5. Start a conversation there. You call \`start_session\` first; on a fresh account it starts
   the onboarding interview.
6. Optional, on the account page: connect integrations, Telegram, or further MCP servers.

### Project instructions (English; a German version is on the human setup page)

\`\`\`text
${projectInstructions("en")}
\`\`\`

## What the tools cover

- **Session and documents:** \`start_session\` (context, open items, recent journal in one
  call), reading, searching and editing the coaching documents and references, change history
  with recovery.
- **Journal, open items, metrics:** an append-only journal with corrections, commitments and
  flags, dated metric series.
- **Routines:** stored check-in prompts for scheduled tasks; topic packs with templates.
- **Per-person integrations** (only after the person connects them on the account page):
  Hevy (strength workouts and routines), Intervals.icu (CSV exports), Garmin Connect (the
  Personal API, passed through from Garmin's published spec), and other MCP servers whose tools
  are mounted into this one connector.
- **Notifications:** \`notify_user\` via Telegram, once the person linked the bot.

## Using it from several assistants

One account can be connected from several apps at once (for example Claude on the phone and
ChatGPT in the browser). They share one record: re-read a document right before rewriting it,
prefer exact edits, and write decisions into the journal so the other assistants see them.
Schedule each routine in only one app. The account page lists connected apps and disconnects
them one at a time.

## Troubleshooting

- **The app rejects the URL or finds no tools:** the app may support only local MCP servers or
  require developer mode; check requirement 1. Use the bare URL above, without extra paths.
- **The sign-in window ends on a 'request received' page:** the access request is waiting for
  the operator's approval; connect again once approved.
- **'Access not granted':** the signed-in address has no access; it may be a different account
  than intended.
- **Tools stopped working after a while:** the app was disconnected on the account page or its
  sign-in expired; remove and re-add the connector.
- **Integration tools are missing:** they appear only after the person connects that service
  on the account page, in new conversations.

## Help and feedback

${contactLine(ctx.cfg.operatorContact)}
- **Bugs, missing features, improvements:** the server is open source at ${REPO_URL}. Open an
  issue (or a pull request, if you can write code) there, or hand the person a ready-to-paste
  issue text if you cannot file it yourself. Describe the problem generically and never include
  personal data: no names, health details, coaching content, email addresses, deployment URLs
  or keys. Issues and pull requests are public.
`;
}

export function renderLlmsTxt(ctx: ServeContext): string {
  const base = ctx.cfg.publicUrl;
  return `# Coaching MCP server

> A personal coaching memory for AI assistants over MCP (remote, OAuth sign-in). Connect it by
> adding ${base} as a remote MCP server / custom connector.

- [Setup guide for AI assistants](${base}/ai-setup.md): requirements, per-app notes, setup steps, troubleshooting, contact
- [Setup page for people](${base}/): the same in English and German
- [Source code](${REPO_URL}): issues and pull requests
`;
}

export function sendAiGuide(ctx: ServeContext, res: ServerResponse, kind: "guide" | "index"): void {
  const body = kind === "guide" ? renderAiGuide(ctx) : renderLlmsTxt(ctx);
  res.writeHead(200, {
    "content-type": `${kind === "guide" ? "text/markdown" : "text/plain"}; charset=utf-8`,
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}
