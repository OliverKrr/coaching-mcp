import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type Database from "better-sqlite3";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { randomToken } from "./auth/db.js";
import {
  deleteUserSecret,
  getUserSecret,
  getUserSecretMeta,
  setUserSecret,
} from "./auth/secrets.js";
import type { ServeContext } from "./context.js";
import { VERSION } from "./version.js";

/**
 * Per-user MCP gateway: users attach upstream MCP servers (e.g. a fitness
 * analysis connector) on their account page, and their coaching sessions mount
 * those servers' tools alongside the native ones. This exists because
 * free-plan Claude accounts allow only ONE custom connector.
 *
 * Principles:
 * - Verbatim schemas, attributed names — upstream input schemas, annotations,
 *   and server instructions reach Claude untouched (that curated context is
 *   the upstream's value), while tool names carry a mandatory per-server
 *   prefix and descriptions/titles a "Server: " attribution so every tool
 *   stays traceable to its server.
 * - Every user authenticates to the upstream as themselves (own subscription,
 *   own OAuth grant); credentials live in the sealed per-user secret store.
 * - A dead or unauthorized upstream degrades to "tools absent + status on the
 *   account page" — it never breaks the coaching session.
 */

export type Gateway = {
  id: string;
  user_id: string;
  name: string;
  url: string;
  prefix: string;
  auth_kind: "none" | "bearer" | "oauth";
  status: "new" | "connected" | "needs_auth" | "error";
  last_error: string | null;
  created_at: string;
  last_connected_at: string | null;
};

export const MAX_GATEWAYS_PER_USER = 5;
export const MAX_GATEWAY_TOOLS = 200;

/**
 * Suggested servers shown on the account page — public MCP services users
 * commonly attach. Purely a form-prefill convenience: nothing here grants
 * access, the user still brings their own account with the service and pastes
 * their own URL. `id` is the value accepted by /account?preset=….
 */
export type SuggestedGateway = {
  id: string;
  name: string;
  prefix: string;
  website: string;
  /** Fixed server URL, prefilled; absent where each user has a personal URL. */
  url?: string;
  description: { en: string; de: string };
  urlHint: { en: string; de: string };
};

export const SUGGESTED_GATEWAYS: readonly SuggestedGateway[] = [
  {
    id: "intervals",
    name: "Intervals.icu",
    prefix: "intervals",
    website: "https://www.intervals.icu/connector/",
    url: "https://mcp.intervals.icu/mcp",
    description: {
      en: "the official Intervals MCP Connector: your intervals.icu activities, fitness, wellness, calendar and workout library, read and planned in coaching conversations (needs an Intervals.icu Supporter plan)",
      de: "der offizielle Intervals MCP Connector: deine intervals.icu-Aktivitäten, Fitness, Wellness, Kalender und Workout-Bibliothek, gelesen und geplant in deinen Coaching-Unterhaltungen (erfordert einen Intervals.icu-Supporter-Plan)",
    },
    urlHint: {
      en: "The URL is filled in and there is no key to copy: leave the token empty, add the server, then press Connect and sign in at intervals.icu.",
      de: "Die URL ist schon eingetragen, es gibt keinen Schlüssel zu kopieren: Token leer lassen, Server hinzufügen, dann Verbinden drücken und bei intervals.icu anmelden.",
    },
  },
  {
    id: "icusync",
    name: "IcuSync",
    prefix: "icusync",
    website: "https://icusync.icu/",
    description: {
      en: "brings your intervals.icu training data (activities, wellness, plans) into coaching conversations",
      de: "bringt deine intervals.icu-Trainingsdaten (Aktivitäten, Wellness, Pläne) in deine Coaching-Unterhaltungen",
    },
    urlHint: {
      en: "Copy the personal MCP URL from your IcuSync dashboard and paste it here — the access token embedded in it is stored encrypted.",
      de: "Kopiere die persönliche MCP-URL aus deinem IcuSync-Dashboard und füge sie hier ein — das darin enthaltene Zugriffstoken wird verschlüsselt gespeichert.",
    },
  },
];
const CONNECT_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 120_000;
const PENDING_TTL_SEC = 600;

// ---------------------------------------------------------------------------
// SSRF guard — users enter URLs this server will fetch.

/** Test-only escape hatch: allows http:// and private addresses (127.0.0.1 mock upstreams). */
function insecureAllowed(): boolean {
  return process.env.GATEWAY_ALLOW_INSECURE === "1";
}

function isPrivateV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 || // multicast and reserved
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** The 16 bytes of an IPv6 address in any notation (compressed, embedded dotted quad). */
function ipv6Bytes(ip: string): number[] | undefined {
  let text = ip.toLowerCase().split("%")[0] as string;
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (quad) {
    const v4 = (quad[1] as string).split(".").map(Number);
    if (v4.some((n) => n > 255)) return undefined;
    text = `${text.slice(0, quad.index)}${(((v4[0] as number) << 8) | (v4[1] as number)).toString(16)}:${(((v4[2] as number) << 8) | (v4[3] as number)).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? (halves[0] as string).split(":") : [];
  const tail = halves.length === 2 && halves[1] ? (halves[1] as string).split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 0xff]);
}

const v4At = (b: number[], i: number): string => b.slice(i, i + 4).join(".");

/**
 * Whether an address is private, internal or otherwise no place for a gateway. IPv6 forms that
 * carry an IPv4 address (mapped, compatible, NAT64 64:ff9b::/96, 6to4 2002::/16) are judged by
 * that IPv4 address, whatever their notation; unparseable input counts as private.
 */
export function isPrivateAddress(ip: string): boolean {
  if (!ip.includes(":")) return isPrivateV4(ip);
  const b = ipv6Bytes(ip);
  if (!b) return true;
  const zeroTo = (n: number) => b.slice(0, n).every((x) => x === 0);
  if (zeroTo(10) && b[10] === 0xff && b[11] === 0xff) return isPrivateV4(v4At(b, 12)); // mapped
  if (zeroTo(12)) return true; // ::, ::1 and the deprecated IPv4-compatible form
  if (
    b[0] === 0x00 &&
    b[1] === 0x64 &&
    b[2] === 0xff &&
    b[3] === 0x9b &&
    b.slice(4, 12).every((x) => x === 0)
  ) {
    return isPrivateV4(v4At(b, 12)); // NAT64
  }
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateV4(v4At(b, 2)); // 6to4
  const first = b[0] as number;
  const second = b[1] as number;
  if ((first & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (first === 0xfe && (second & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (first === 0xff) return true; // multicast
  return false;
}

/**
 * https-only + no private/internal targets. DNS-rebinding after this check is
 * neutralized by TLS itself: a hostile name pointing at an internal IP cannot
 * complete a handshake because internal services hold no valid cert for it.
 */
export async function assertSafeGatewayUrl(raw: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("invalid URL");
  }
  if (insecureAllowed()) return;
  if (url.protocol !== "https:") throw new Error("gateway URLs must use https");
  if (url.username || url.password) throw new Error("credentials in the URL are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  if (addresses.length === 0) throw new Error("gateway host does not resolve");
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      throw new Error("gateway host resolves to a private or internal address");
    }
  }
}

/** Transport fetch: re-validates every hop so redirects cannot escape the policy. */
async function guardedFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  let url = new URL(String(input));
  for (let hop = 0; hop < 4; hop++) {
    await assertSafeGatewayUrl(url.href);
    const res = await fetch(url, { ...init, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    return res;
  }
  throw new Error("gateway: too many redirects");
}

// ---------------------------------------------------------------------------
// Storage (rows in auth.db; credentials in the sealed per-user secret store)

export function listGateways(db: Database.Database, userId: string): Gateway[] {
  return db
    .prepare("SELECT * FROM gateways WHERE user_id = ? ORDER BY created_at, id")
    .all(userId) as Gateway[];
}

export function getGateway(db: Database.Database, userId: string, id: string): Gateway | undefined {
  return db.prepare("SELECT * FROM gateways WHERE id = ? AND user_id = ?").get(id, userId) as
    | Gateway
    | undefined;
}

/** Name → usable tool prefix: "IcuSync" → "icusync". Empty when nothing survives. */
export function slugifyPrefix(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 16)
    .replace(/_+$/g, "");
}

/**
 * Every gateway's tools are mounted as `<prefix>_<name>` — mandatory, so the
 * user (and the assistant) can always tell which server a tool belongs to,
 * and different servers' similar tool names can never shadow each other.
 * Pre-prefix rows (empty column) derive theirs from the gateway name.
 */
export function toolPrefix(gw: Gateway): string {
  return gw.prefix || slugifyPrefix(gw.name) || "server";
}

export function createGateway(
  ctx: ServeContext,
  userId: string,
  input: { name: string; url: string; prefix: string; bearer: string },
): Gateway {
  const name = input.name.trim();
  if (!name || name.length > 40) throw new Error("name must be 1–40 characters");
  let prefix = input.prefix.trim();
  if (!/^[a-z0-9_]{0,16}$/.test(prefix)) {
    throw new Error("prefix must match [a-z0-9_]{1,16}");
  }
  if (!prefix) prefix = slugifyPrefix(name);
  if (!prefix) {
    throw new Error("set a tool prefix — the name yields no usable characters (a–z, 0–9, _)");
  }
  const existing = listGateways(ctx.authDb, userId);
  if (existing.length >= MAX_GATEWAYS_PER_USER) {
    throw new Error(`at most ${MAX_GATEWAYS_PER_USER} connected servers per account`);
  }
  const clash = existing.find((g) => toolPrefix(g) === prefix);
  if (clash) {
    throw new Error(`tool prefix '${prefix}' is already used by '${clash.name}' — choose another`);
  }
  // Split any query string off the URL and seal it: services like fitness
  // connectors hand out URLs with an embedded access token (…/mcp?token=…).
  // The stored/displayed URL must never contain that credential.
  let parsed: URL;
  try {
    parsed = new URL(input.url.trim());
  } catch {
    throw new Error("invalid URL");
  }
  const query = parsed.search;
  parsed.search = "";
  parsed.hash = "";

  const bearer = input.bearer.trim();
  const id = `gw_${randomToken(6)}`;
  ctx.authDb
    .prepare(
      "INSERT INTO gateways (id, user_id, name, url, prefix, auth_kind) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(id, userId, name, parsed.href, prefix, bearer ? "bearer" : "none");
  const key = ctx.cfg.secretsKey;
  if (key) {
    if (bearer) setUserSecret(ctx.authDb, key, userId, `gateway:${id}:bearer`, bearer);
    if (query) setUserSecret(ctx.authDb, key, userId, `gateway:${id}:query`, query);
  }
  return getGateway(ctx.authDb, userId, id) as Gateway;
}

/** True when the gateway's URL carries sealed embedded query parameters (e.g. ?token=…). */
export function hasSealedQuery(db: Database.Database, gw: Gateway): boolean {
  return getUserSecretMeta(db, gw.user_id, `gateway:${gw.id}:query`) !== undefined;
}

/** The connect-time URL: stored base URL + re-attached sealed query parameters. */
function gatewayUrl(ctx: ServeContext, gw: Gateway): URL {
  const url = new URL(gw.url);
  const key = requireKey(ctx);
  const query = getUserSecret(ctx.authDb, key, gw.user_id, `gateway:${gw.id}:query`);
  if (query) {
    const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
    for (const [name, value] of params) url.searchParams.append(name, value);
  }
  return url;
}

export function deleteGateway(ctx: ServeContext, userId: string, id: string): void {
  invalidateGatewayTools(id);
  ctx.authDb.prepare("DELETE FROM gateways WHERE id = ? AND user_id = ?").run(id, userId);
  ctx.authDb
    .prepare("DELETE FROM gateway_pending WHERE gateway_id = ? AND user_id = ?")
    .run(id, userId);
  for (const slot of ["bearer", "tokens", "client", "query"]) {
    deleteUserSecret(ctx.authDb, userId, `gateway:${id}:${slot}`);
  }
}

/** Account deletion: drop every gateway row + pending state (sealed slots go via deleteAllUserSecrets). */
export function deleteUserGateways(db: Database.Database, userId: string): void {
  db.prepare("DELETE FROM gateways WHERE user_id = ?").run(userId);
  db.prepare("DELETE FROM gateway_pending WHERE user_id = ?").run(userId);
}

function markStatus(
  db: Database.Database,
  id: string,
  status: Gateway["status"],
  lastError: string | null,
): void {
  if (status === "connected") {
    db.prepare(
      "UPDATE gateways SET status = 'connected', last_error = NULL, last_connected_at = datetime('now') WHERE id = ?",
    ).run(id);
  } else {
    db.prepare("UPDATE gateways SET status = ?, last_error = ? WHERE id = ?").run(
      status,
      lastError,
      id,
    );
  }
}

// ---------------------------------------------------------------------------
// Upstream OAuth (SDK client auth): DCR + PKCE, credentials sealed per user

class GatewayAuthProvider implements OAuthClientProvider {
  /** Captured instead of actually redirecting — the HTTP layer 302s the browser. */
  authorizationUrl?: URL;

  constructor(
    private readonly authDb: Database.Database,
    private readonly secretsKey: Buffer,
    private readonly gw: Gateway,
    private readonly publicUrl: string,
    private readonly flowState?: string,
  ) {}

  private slot(name: string): string {
    return `gateway:${this.gw.id}:${name}`;
  }
  private readJson<T>(name: string): T | undefined {
    const raw = getUserSecret(this.authDb, this.secretsKey, this.gw.user_id, this.slot(name));
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }
  private writeJson(name: string, value: unknown): void {
    setUserSecret(
      this.authDb,
      this.secretsKey,
      this.gw.user_id,
      this.slot(name),
      JSON.stringify(value),
    );
  }

  get redirectUrl(): string {
    return `${this.publicUrl}/account/gateways/callback`;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "coaching-mcp gateway",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state(): string {
    if (!this.flowState)
      throw new UnauthorizedError("authorization must start from the account page");
    return this.flowState;
  }
  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.readJson("client");
  }
  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.writeJson("client", info);
  }
  tokens(): OAuthTokens | undefined {
    return this.readJson("tokens");
  }
  saveTokens(tokens: OAuthTokens): void {
    this.writeJson("tokens", tokens);
  }
  redirectToAuthorization(authorizationUrl: URL): void {
    this.authorizationUrl = authorizationUrl;
  }
  saveCodeVerifier(codeVerifier: string): void {
    if (!this.flowState)
      throw new UnauthorizedError("authorization must start from the account page");
    this.authDb
      .prepare(
        `INSERT INTO gateway_pending (state, gateway_id, user_id, code_verifier, expires_at)
			 VALUES (?, ?, ?, ?, unixepoch() + ${PENDING_TTL_SEC})
			 ON CONFLICT(state) DO UPDATE SET code_verifier = excluded.code_verifier, expires_at = excluded.expires_at`,
      )
      .run(this.flowState, this.gw.id, this.gw.user_id, codeVerifier);
  }
  codeVerifier(): string {
    const row = this.authDb
      .prepare("SELECT code_verifier FROM gateway_pending WHERE state = ?")
      .get(this.flowState ?? "") as { code_verifier: string | null } | undefined;
    if (!row?.code_verifier)
      throw new UnauthorizedError("authorization state expired — reconnect from the account page");
    return row.code_verifier;
  }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "tokens") {
      deleteUserSecret(this.authDb, this.gw.user_id, this.slot("tokens"));
    }
    if (scope === "all" || scope === "client") {
      deleteUserSecret(this.authDb, this.gw.user_id, this.slot("client"));
    }
  }
}

// ---------------------------------------------------------------------------
// Connecting

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`gateway ${what} timed out`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function requireKey(ctx: ServeContext): Buffer {
  const key = ctx.cfg.secretsKey;
  if (!key) throw new Error("SECRETS_KEY is not configured — gateways are disabled");
  return key;
}

function makeTransport(
  ctx: ServeContext,
  gw: Gateway,
  flowState?: string,
): { transport: StreamableHTTPClientTransport; provider?: GatewayAuthProvider } {
  const key = requireKey(ctx);
  const url = gatewayUrl(ctx, gw);
  if (gw.auth_kind === "bearer") {
    const bearer = getUserSecret(ctx.authDb, key, gw.user_id, `gateway:${gw.id}:bearer`);
    return {
      transport: new StreamableHTTPClientTransport(url, {
        fetch: guardedFetch,
        requestInit: bearer ? { headers: { authorization: `Bearer ${bearer}` } } : undefined,
      }),
    };
  }
  const provider = new GatewayAuthProvider(ctx.authDb, key, gw, ctx.cfg.publicUrl, flowState);
  return {
    transport: new StreamableHTTPClientTransport(url, {
      fetch: guardedFetch,
      authProvider: provider,
    }),
    provider,
  };
}

async function connectClient(
  ctx: ServeContext,
  gw: Gateway,
  flowState?: string,
): Promise<{ client: Client; provider?: GatewayAuthProvider }> {
  await assertSafeGatewayUrl(gw.url);
  const { transport, provider } = makeTransport(ctx, gw, flowState);
  const client = new Client({ name: "coaching-mcp-gateway", version: VERSION });
  try {
    await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, "connect");
  } catch (err) {
    await transport.close().catch(() => {});
    throw Object.assign(err as Error, { gatewayProvider: provider });
  }
  return { client, provider };
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const result = await withTimeout(
      client.listTools(cursor ? { cursor } : undefined),
      CONNECT_TIMEOUT_MS,
      "tools/list",
    );
    tools.push(...result.tools);
    cursor = result.nextCursor;
  } while (cursor && tools.length < MAX_GATEWAY_TOOLS);
  return tools.slice(0, MAX_GATEWAY_TOOLS);
}

export type ConnectOutcome =
  | { kind: "connected"; toolCount: number }
  | { kind: "redirect"; url: string };

/**
 * Account-page "Connect": try existing/no credentials; a 401 upstream starts
 * the OAuth dance (discovery + DCR + PKCE via the SDK) and yields the
 * authorize URL for the browser.
 */
export async function startGatewayConnect(ctx: ServeContext, gw: Gateway): Promise<ConnectOutcome> {
  const state = randomToken(24);
  try {
    const { client } = await connectClient(ctx, gw, state);
    try {
      const tools = await listAllTools(client);
      // A manual Connect is the user asserting "this upstream changed" — take
      // the fresh list rather than leaving a stale cache to shadow it.
      toolsCache.set(gw.id, {
        tools,
        instructions: client.getInstructions(),
        fetchedAt: Date.now(),
      });
      markStatus(ctx.authDb, gw.id, "connected", null);
      return { kind: "connected", toolCount: tools.length };
    } finally {
      await client.close().catch(() => {});
    }
  } catch (err) {
    const provider = (err as { gatewayProvider?: GatewayAuthProvider }).gatewayProvider;
    if (err instanceof UnauthorizedError && provider?.authorizationUrl) {
      if (gw.auth_kind === "none") {
        ctx.authDb.prepare("UPDATE gateways SET auth_kind = 'oauth' WHERE id = ?").run(gw.id);
      }
      markStatus(ctx.authDb, gw.id, "needs_auth", null);
      return { kind: "redirect", url: provider.authorizationUrl.href };
    }
    markStatus(ctx.authDb, gw.id, "error", trimError(err));
    throw err;
  }
}

/** OAuth callback: exchange the code (PKCE verifier from gateway_pending), then verify by mounting once. */
export async function finishGatewayConnect(
  ctx: ServeContext,
  userId: string,
  state: string,
  code: string,
): Promise<{ gateway: Gateway; toolCount: number }> {
  const pending = ctx.authDb
    .prepare(
      "SELECT gateway_id, user_id, expires_at FROM gateway_pending WHERE state = ? AND expires_at > unixepoch()",
    )
    .get(state) as { gateway_id: string; user_id: string } | undefined;
  if (!pending || pending.user_id !== userId) {
    throw new Error("unknown or expired authorization state — reconnect from the account page");
  }
  const gw = getGateway(ctx.authDb, userId, pending.gateway_id);
  if (!gw) throw new Error("connected server no longer exists");

  await assertSafeGatewayUrl(gw.url);
  const key = requireKey(ctx);
  const provider = new GatewayAuthProvider(ctx.authDb, key, gw, ctx.cfg.publicUrl, state);
  const transport = new StreamableHTTPClientTransport(gatewayUrl(ctx, gw), {
    fetch: guardedFetch,
    authProvider: provider,
  });
  try {
    await withTimeout(transport.finishAuth(code), CONNECT_TIMEOUT_MS, "token exchange");
  } finally {
    await transport.close().catch(() => {});
    ctx.authDb.prepare("DELETE FROM gateway_pending WHERE state = ?").run(state);
  }

  const { client } = await connectClient(ctx, gw);
  try {
    const tools = await listAllTools(client);
    markStatus(ctx.authDb, gw.id, "connected", null);
    return { gateway: gw, toolCount: tools.length };
  } finally {
    await client.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Session mounting

export type MountedGateway = {
  gateway: Gateway;
  tools: Tool[];
  instructions?: string;
  /**
   * Opens the upstream connection on first use and memoizes it. Only a
   * `tools/call` needs it — `tools/list` is served from `tools` above — so a
   * session that never invokes an upstream tool never opens a socket.
   */
  getClient: () => Promise<Client>;
  /** Closes the upstream if one was ever opened. Safe to call unconditionally. */
  close: () => Promise<void>;
};

function trimError(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

// ---------------------------------------------------------------------------
// Tool-list cache.
//
// Mounting used to connect to every upstream and page through tools/list on
// EVERY new session, synchronously, before the session could be used. Measured
// on a live deployment that cost ~4 s of the session's own initialize — paid
// again for each of ~29 concurrent sessions — for data that changes when an
// upstream ships a release, i.e. approximately never.
//
// So the tool list is cached per gateway and the connection is deferred until a
// call actually needs it. Correctness rests on that split: a stale tool LIST
// costs at worst one confusing tool description until the TTL lapses, whereas a
// stale CONNECTION would break calls — and connections are never cached.

type CachedTools = { tools: Tool[]; instructions?: string; fetchedAt: number };

/** Long on purpose: upstream tool sets change on releases, not on sessions. */
export const GATEWAY_TOOLS_TTL_MS = 12 * 60 * 60 * 1000;

const toolsCache = new Map<string, CachedTools>();

/**
 * Drop cached tools. Call after anything that can change what an upstream
 * exposes — URL edits, credential changes, removal — and on explicit refresh.
 * Omit the id to clear everything (tests).
 */
export function invalidateGatewayTools(gatewayId?: string): void {
  if (gatewayId === undefined) toolsCache.clear();
  else toolsCache.delete(gatewayId);
}

/** Test seam: how many gateways currently have cached tools. */
export function cachedGatewayCount(): number {
  return toolsCache.size;
}

function mountLazily(
  ctx: ServeContext,
  gateway: Gateway,
  tools: Tool[],
  instructions: string | undefined,
  alreadyOpen?: Client,
): MountedGateway {
  let open: Client | undefined = alreadyOpen;
  let opening: Promise<Client> | undefined;
  return {
    gateway,
    tools,
    instructions,
    getClient: () => {
      if (open) return Promise.resolve(open);
      // Memoize the in-flight connect so parallel tool calls share one socket,
      // but clear it on failure so a later call can retry rather than inherit
      // a permanently rejected promise.
      opening ??= connectClient(ctx, gateway)
        .then(({ client }) => {
          open = client;
          markStatus(ctx.authDb, gateway.id, "connected", null);
          return client;
        })
        .catch((err: unknown) => {
          opening = undefined;
          const needsAuth = err instanceof UnauthorizedError;
          markStatus(ctx.authDb, gateway.id, needsAuth ? "needs_auth" : "error", trimError(err));
          throw err;
        });
      return opening;
    },
    close: async () => {
      const client = open;
      open = undefined;
      opening = undefined;
      if (client) await client.close().catch(() => {});
    },
  };
}

/**
 * Prepare every configured upstream for one user's new MCP session. Cached tool
 * lists mount without touching the network; a cache miss (or `force`) connects,
 * pages through tools/list and repopulates. Failures are recorded on the
 * gateway row (surfaced on the account page) and skipped.
 */
export async function mountUserGateways(
  ctx: ServeContext,
  userId: string,
  opts: { force?: boolean } = {},
): Promise<MountedGateway[]> {
  if (!ctx.cfg.secretsKey) return [];
  const rows = listGateways(ctx.authDb, userId);
  if (rows.length === 0) return [];
  const now = Date.now();
  const mounted = await Promise.all(
    rows.map(async (gw): Promise<MountedGateway | undefined> => {
      const cached = opts.force ? undefined : toolsCache.get(gw.id);
      if (cached && now - cached.fetchedAt < GATEWAY_TOOLS_TTL_MS) {
        return mountLazily(ctx, gw, cached.tools, cached.instructions);
      }
      try {
        const { client } = await connectClient(ctx, gw);
        const tools = await listAllTools(client);
        const instructions = client.getInstructions();
        toolsCache.set(gw.id, { tools, instructions, fetchedAt: now });
        markStatus(ctx.authDb, gw.id, "connected", null);
        return mountLazily(ctx, gw, tools, instructions, client);
      } catch (err) {
        const needsAuth = err instanceof UnauthorizedError;
        markStatus(ctx.authDb, gw.id, needsAuth ? "needs_auth" : "error", trimError(err));
        ctx.log(`gateway ${gw.id} (${gw.name}) skipped for session: ${trimError(err)}`);
        return undefined;
      }
    }),
  );
  return mounted.filter((m): m is MountedGateway => m !== undefined);
}

export async function closeMountedGateways(mounted: MountedGateway[]): Promise<void> {
  for (const m of mounted) {
    await m.close();
  }
}

type StoredHandler = (request: unknown, extra: unknown) => Promise<unknown>;
type ServerInternals = { _requestHandlers: Map<string, StoredHandler> };
type McpServerInternals = { _registeredTools: Record<string, unknown> };

/**
 * Pinned-SDK internals check (@modelcontextprotocol/sdk, see package.json): verbatim
 * passthrough needs the underlying Server's stored tools/list + tools/call
 * handlers and the McpServer's registered-tool names. A unit test calls this
 * so an SDK upgrade that moves these fails loudly, not silently.
 */
export function sdkInternals(server: McpServer): {
  handlers: Map<string, StoredHandler>;
  nativeNames: Set<string>;
} {
  const handlers = (server.server as unknown as ServerInternals)._requestHandlers;
  const registered = (server as unknown as McpServerInternals)._registeredTools;
  if (!(handlers instanceof Map) || typeof registered !== "object" || registered === null) {
    throw new Error("MCP SDK internals changed — gateway passthrough needs updating");
  }
  return { handlers, nativeNames: new Set(Object.keys(registered)) };
}

/**
 * Merge upstream tools into the session at the protocol layer: tools/list
 * appends the upstream Tool objects VERBATIM (registerTool would re-serialize
 * schemas through zod and lose the upstream's exact shape), tools/call routes
 * by name and forwards untouched. Collisions with native or earlier-gateway
 * tools are skipped and reported.
 */
export function attachGatewayTools(
  server: McpServer,
  mounted: MountedGateway[],
  log: (msg: string) => void,
): { mountedTools: number; skipped: string[]; rebuild: (next: MountedGateway[]) => number } {
  const { handlers, nativeNames } = sdkInternals(server);
  const nativeList = handlers.get("tools/list");
  const nativeCall = handlers.get("tools/call");
  if (!nativeList || !nativeCall) {
    throw new Error("MCP SDK internals changed — native tools handlers not found");
  }

  // Mutable so a refresh can swap the exposed set in place: the request
  // handlers below close over these, and re-registering handlers mid-session
  // is not something the SDK supports.
  let routes = new Map<
    string,
    { getClient: () => Promise<Client>; upstreamName: string; gatewayName: string }
  >();
  let extraTools: Tool[] = [];

  const build = (list: MountedGateway[]): string[] => {
    const nextRoutes = new Map<
      string,
      { getClient: () => Promise<Client>; upstreamName: string; gatewayName: string }
    >();
    const nextTools: Tool[] = [];
    const skipped: string[] = [];
    for (const m of list) {
      const prefix = toolPrefix(m.gateway);
      for (const tool of m.tools) {
        const exposed = `${prefix}_${tool.name}`;
        if (nativeNames.has(exposed) || nextRoutes.has(exposed)) {
          skipped.push(`${m.gateway.name}: ${exposed}`);
          continue;
        }
        if (nextTools.length >= MAX_GATEWAY_TOOLS) {
          skipped.push(`${m.gateway.name}: ${exposed} (tool cap reached)`);
          continue;
        }
        nextRoutes.set(exposed, {
          getClient: m.getClient,
          upstreamName: tool.name,
          gatewayName: m.gateway.name,
        });
        // Attribution: prefix name + server name in description AND title —
        // permission UIs render titles, so the title must carry the source too.
        nextTools.push({
          ...tool,
          name: exposed,
          description: tool.description
            ? `${m.gateway.name}: ${tool.description}`
            : `Tool from the connected server "${m.gateway.name}".`,
          ...(tool.title ? { title: `${m.gateway.name}: ${tool.title}` } : {}),
          ...(tool.annotations?.title
            ? {
                annotations: {
                  ...tool.annotations,
                  title: `${m.gateway.name}: ${tool.annotations.title}`,
                },
              }
            : {}),
        });
      }
    }
    routes = nextRoutes;
    extraTools = nextTools;
    return skipped;
  };

  const skipped = build(mounted);
  if (skipped.length > 0) log(`gateway tools skipped (name collision/cap): ${skipped.join(", ")}`);

  server.server.setRequestHandler(ListToolsRequestSchema, async (req, extra) => {
    const base = (await nativeList(req, extra)) as { tools: Tool[] };
    return { ...base, tools: [...base.tools, ...extraTools] };
  });
  server.server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const route = routes.get(req.params.name);
    if (!route) return (await nativeCall(req, extra)) as CallToolResult;
    try {
      // First call to this upstream in the session pays the connect; the rest
      // reuse it. A connect failure lands in the same catch as a call failure,
      // which is what we want — either way the tool did not run.
      const client = await route.getClient();
      return (await client.callTool(
        { name: route.upstreamName, arguments: req.params.arguments ?? {} },
        undefined,
        { timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true },
      )) as CallToolResult;
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `Connected server '${route.gatewayName}' failed: ${trimError(err)}. The user can check it on their account page.`,
          },
        ],
        isError: true,
      };
    }
  });

  return {
    mountedTools: extraTools.length,
    skipped,
    /**
     * Swap the exposed upstream tools for a freshly mounted set and report the
     * new count. The caller is responsible for notifying the client
     * (`tools/list_changed`) — the SDK will not infer it from a handler swap.
     */
    rebuild: (next: MountedGateway[]): number => {
      const dropped = build(next);
      if (dropped.length > 0) log(`gateway tools skipped on refresh: ${dropped.join(", ")}`);
      return extraTools.length;
    },
  };
}
