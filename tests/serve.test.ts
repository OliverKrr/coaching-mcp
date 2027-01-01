// coaching-mcp/tests/serve.test.ts — multi-user serve mode end to end:
// OAuth flow against a mock OIDC issuer, allowlist gating, per-user tenancy
// over real MCP sessions, refresh rotation, and the account page (export,
// delete). No network beyond 127.0.0.1.
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  assertSafeGatewayUrl,
  cachedGatewayCount,
  invalidateGatewayTools,
  sdkInternals,
} from "../src/gateways.js";
import { unzipSync, strFromU8 } from "fflate";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { request, createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ServeConfig } from "../src/context.js";
import {
  pickFairShareVictim,
  SESSION_IDLE_TIMEOUT_MS,
  type McpSessionManager,
} from "../src/mcp-http.js";
import { authRateLimiter } from "../src/ratelimit.js";
import {
  buildHttpServer,
  createContext,
  heapFloorPct,
  resetHeapWatch,
  sampleHeapPct,
  STREAM_PROBE_MAX_CONCURRENT,
} from "../src/serve.js";
import { listen, MockIssuer, type MockIdentity } from "./helpers/mock-oidc.js";
import {
  GOOD_KEY as GARMIN_KEY,
  MockGarmin,
  baseSpec,
  specWithWrites,
} from "./helpers/mock-garmin.js";
import { garminSpec } from "../src/integrations/garmin.js";

// ---------------------------------------------------------------------------
// Mock Hevy API + mock protected app (both on 127.0.0.1)

const hevyValidKeys = new Set<string>(["valid-hevy-key"]);
let hevyTemplatePages = 0; // counts catalog page fetches — asserts the search cache works
let lastHevyBody: unknown; // last JSON body a write endpoint received
const mockHevy = createServer((req, res) => {
  if (!hevyValidKeys.has((req.headers["api-key"] as string) ?? "")) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  const url = new URL(req.url ?? "/", "http://hevy");
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "POST" || req.method === "PUT") {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      lastHevyBody = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      json(201, { ok: true, received: lastHevyBody });
    });
    return;
  }
  if (url.pathname === "/workouts/count") {
    json(200, { workout_count: 42 });
    return;
  }
  if (url.pathname === "/workouts") {
    json(200, { page: 1, workouts: [{ id: "w1", title: "Bench day" }] });
    return;
  }
  if (url.pathname === "/exercise_templates") {
    // Two catalog pages so allExerciseTemplates() has to paginate.
    hevyTemplatePages++;
    const page = Number(url.searchParams.get("page") ?? "1");
    json(200, {
      page,
      page_count: 2,
      exercise_templates:
        page === 1
          ? [
              { id: "t1", title: "Bench Press (Barbell)", primary_muscle_group: "chest" },
              { id: "t2", title: "Squat (Barbell)", primary_muscle_group: "quadriceps" },
            ]
          : [{ id: "t3", title: "Incline Bench Press (Dumbbell)", primary_muscle_group: "chest" }],
    });
    return;
  }
  if (url.pathname === "/user/info") {
    json(200, { data: { id: "u1", name: "Alice", url: "https://hevy.example/alice" } });
    return;
  }
  res.writeHead(404);
  res.end();
});

const mockApp = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://app");
  if (url.pathname.startsWith("/base/")) {
    // An app that owns a fixed base path: it sees the full path and emits it.
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": "sid=1; Path=/base/apps/baseapp",
    });
    res.end(
      JSON.stringify({
        path: url.pathname,
        secret: req.headers["x-app-secret"] ?? null,
        user: req.headers["x-forwarded-email"] ?? null,
      }),
    );
    return;
  }
  if (url.pathname === "/" && req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": "dash_sid=abc; Path=/; HttpOnly",
    });
    res.end('<html><a href="/page">go</a><form action="/login" hx-post="/api/x"></form></html>');
    return;
  }
  if (url.pathname === "/redirect") {
    res.writeHead(302, { location: "/target" });
    res.end();
    return;
  }
  if (url.pathname === "/cookies") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(req.headers.cookie ?? "");
    return;
  }
  if (url.pathname === "/echo" && req.method === "POST") {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, {
        "content-type": "text/plain",
        "x-seen-prefix": (req.headers["x-forwarded-prefix"] as string) ?? "",
      });
      res.end(Buffer.concat(chunks));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

// ---------------------------------------------------------------------------
// App under test

const issuer = new MockIssuer();
let appServer: Server;
let base = "";
let dataDir = "";
let closeApp: () => void;
let sessions: McpSessionManager;
const savedAllowlist = process.env.ALLOWED_EMAILS;
const savedHevyBase = process.env.HEVY_API_BASE;
const savedGarminBase = process.env.GARMIN_API_BASE;
const savedGarminDocs = process.env.GARMIN_DOCS_URL;
const mockGarmin = new MockGarmin();
const savedRegistration = process.env.REGISTRATION;

let serveCfg: ServeConfig;
const ALICE = "alice@example.com";
const BOB = "bob@example.com";

beforeAll(async () => {
  await issuer.start();
  process.env.HEVY_API_BASE = await listen(mockHevy);
  await mockGarmin.start();
  process.env.GARMIN_API_BASE = mockGarmin.base;
  process.env.GARMIN_DOCS_URL = mockGarmin.docsUrl;
  garminSpec.reset();
  const mockAppUrl = await listen(mockApp);
  authRateLimiter.configure(1_000_000); // the real limit is exercised in its own test

  dataDir = mkdtempSync(join(tmpdir(), "serve-data-"));
  const seedDir = mkdtempSync(join(tmpdir(), "serve-seed-"));
  writeFileSync(join(seedDir, "SKILL.md"), "# Template Skill\n\nOnboarding placeholder.");
  mkdirSync(join(seedDir, "references"));
  writeFileSync(join(seedDir, "references", "zones.md"), "# Zones template");
  // a minimal topic pack so /routines has templates to render
  mkdirSync(join(seedDir, "topics", "training", "routines"), { recursive: true });
  writeFileSync(
    join(seedDir, "topics", "training", "topic.md"),
    "# Training\n\nEndurance coaching pack for tests.\n",
  );
  writeFileSync(
    join(seedDir, "topics", "training", "routines", "weekly-review.md"),
    "# Weekly Review\n\nCadence: weekly, Sunday evening\n\nLoad start_session, then write the check-in of record.\n",
  );

  process.env.ALLOWED_EMAILS = `${ALICE}, ${BOB}`;
  // This suite covers the classic invite-only mode; self-registration has its
  // own suite (tests/registration.test.ts).
  process.env.REGISTRATION = "closed";

  const cfg: ServeConfig = {
    dataDir,
    seedDir,
    port: 0,
    publicUrl: "http://placeholder.invalid",
    accessTokenTtlSec: 3600,
    refreshTokenTtlSec: 7776000,
    appSessionTtlSec: 2592000,
    secretsKey: Buffer.alloc(32, 7),
    apps: [
      { name: "testapp", url: mockAppUrl, basePath: "", emails: new Set([ALICE]) },
      {
        name: "baseapp",
        url: `${mockAppUrl}/base/apps/baseapp`,
        basePath: "/base/apps/baseapp",
        header: { name: "x-app-secret", value: "s3cret" },
        emails: new Set([ALICE]),
      },
    ],
    quotaDefaultMb: 50,
  };
  const { ctx, mcpSessions } = createContext(cfg, {
    OIDC_ISSUER: issuer.url,
    OIDC_CLIENT_ID: "test-client",
    OIDC_CLIENT_SECRET: "test-secret",
  });
  ctx.log = () => {}; // keep test output quiet
  sessions = mcpSessions;
  appServer = buildHttpServer(ctx, mcpSessions);
  await new Promise<void>((resolve) => {
    appServer.listen(0, "127.0.0.1", () => {
      const address = appServer.address();
      if (address === null || typeof address === "string") throw new Error("no address");
      base = `http://127.0.0.1:${address.port}`;
      cfg.publicUrl = base; // handlers read cfg per request
      serveCfg = cfg;
      resolve();
    });
  });
  closeApp = () => {
    void mcpSessions.closeAll();
    ctx.tenants.closeAll();
    ctx.authDb.close();
  };
});

afterAll(async () => {
  closeApp();
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await issuer.stop();
  await new Promise<void>((resolve) => mockHevy.close(() => resolve()));
  await new Promise<void>((resolve) => mockApp.close(() => resolve()));
  if (savedAllowlist === undefined) delete process.env.ALLOWED_EMAILS;
  else process.env.ALLOWED_EMAILS = savedAllowlist;
  if (savedHevyBase === undefined) delete process.env.HEVY_API_BASE;
  else process.env.HEVY_API_BASE = savedHevyBase;
  await mockGarmin.stop();
  garminSpec.reset();
  if (savedGarminBase === undefined) delete process.env.GARMIN_API_BASE;
  else process.env.GARMIN_API_BASE = savedGarminBase;
  if (savedGarminDocs === undefined) delete process.env.GARMIN_DOCS_URL;
  else process.env.GARMIN_DOCS_URL = savedGarminDocs;
  if (savedRegistration === undefined) delete process.env.REGISTRATION;
  else process.env.REGISTRATION = savedRegistration;
});

// ---------------------------------------------------------------------------
// helpers

const REDIRECT_URI = "http://localhost:9/cb";

async function registerClient(): Promise<string> {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT_URI] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** The consent form's ticket, when `html` is the consent page. */
function consentTicket(html: string): string | undefined {
  if (!html.includes("/authorize/consent")) return undefined;
  return /name="ticket" value="([^"]+)"/.exec(html)?.[1];
}

async function answerConsent(ticket: string, decision: "allow" | "deny"): Promise<Response> {
  return fetch(`${base}/authorize/consent`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ticket, decision }),
    redirect: "manual",
  });
}

/**
 * Drive the full authorize → IdP → callback redirect chain for `identity`. When the callback
 * asks for consent, `consent` answers it ("allow" by default); "show" returns the consent page.
 */
async function runAuthorizeFlow(
  identity: MockIdentity,
  authorizeUrl: string,
  consent: "allow" | "deny" | "show" = "allow",
): Promise<Response> {
  issuer.nextIdentity = identity;
  const r1 = await fetch(authorizeUrl, { redirect: "manual" });
  expect(r1.status).toBe(302);
  const idpLocation = r1.headers.get("location") ?? "";
  expect(idpLocation.startsWith(issuer.url)).toBe(true);
  const r2 = await fetch(idpLocation, { redirect: "manual" });
  expect(r2.status).toBe(302);
  // our /oidc/callback — outcome depends on the allowlist
  const r3 = await fetch(r2.headers.get("location") ?? "", { redirect: "manual" });
  if (consent === "show" || r3.status !== 200) return r3;
  const html = await r3.text();
  const ticket = consentTicket(html);
  if (!ticket) return new Response(html, { status: r3.status, headers: r3.headers });
  return answerConsent(ticket, consent);
}

async function oauthLogin(email: string): Promise<{
  access: string;
  refresh: string;
  clientId: string;
}> {
  const clientId = await registerClient();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  const authorizeUrl =
    `${base}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${challenge}` +
    `&code_challenge_method=S256&state=client-xyz`;

  const r3 = await runAuthorizeFlow({ sub: `sub-${email}`, email }, authorizeUrl);
  expect(r3.status).toBe(302);
  const clientRedirect = new URL(r3.headers.get("location") ?? "");
  expect(clientRedirect.href.startsWith(REDIRECT_URI)).toBe(true);
  expect(clientRedirect.searchParams.get("state")).toBe("client-xyz");
  const code = clientRedirect.searchParams.get("code") ?? "";
  expect(code).not.toBe("");

  const tokenRes = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
  return { access: tokens.access_token, refresh: tokens.refresh_token, clientId };
}

async function mcpClient(accessToken: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

function toolText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

async function accountLogin(email: string): Promise<string> {
  const r3 = await runAuthorizeFlow({ sub: `sub-${email}`, email }, `${base}/account/login`);
  expect(r3.status).toBe(302);
  expect(r3.headers.get("location")).toBe(`${base}/account`);
  const setCookie = r3.headers.get("set-cookie") ?? "";
  const match = /account_session=([^;]+)/.exec(setCookie);
  expect(match).not.toBeNull();
  return `account_session=${match?.[1] ?? ""}`;
}

// ---------------------------------------------------------------------------

describe("discovery metadata", () => {
  it("serves AS metadata at the plain and RFC 8414 suffixed paths", async () => {
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/coaching",
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      const meta = (await res.json()) as Record<string, unknown>;
      expect(meta.issuer).toBe(base);
      expect(meta.token_endpoint).toBe(`${base}/token`);
      expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    }
  });

  it("serves protected-resource metadata", async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource`);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta.authorization_servers).toEqual([base]);
  });
});

describe("OAuth flow with OIDC federation", () => {
  it("rejects /mcp without a token, pointing at resource metadata", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });

  it("serves MCP at the root path too — the connector URL form", async () => {
    // unauthenticated initialize at the bare server URL must get the OAuth
    // bootstrap challenge (this is what an MCP connector client sends first)
    const res = await fetch(`${base}/`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", params: {}, id: 1 }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource");

    // a plain browser GET still sees the landing page, not an MCP error
    const browser = await fetch(`${base}/`);
    expect(browser.status).toBe(200);
    expect(browser.headers.get("content-type")).toContain("text/html");

    // and a real authenticated MCP session works against the root URL
    const alice = await oauthLogin(ALICE);
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/`), {
      requestInit: { headers: { authorization: `Bearer ${alice.access}` } },
    });
    const client = new Client({ name: "root-probe", version: "0.0.0" });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("get_coaching_context");
    // Serve-mode-only tools (registered in mcp-http.ts, not covered by the
    // annotations suite) must carry grouping metadata on the wire too.
    expect(tools.tools.map((t) => t.name)).toContain("request_quota_increase");
    for (const t of tools.tools) {
      expect(t.title, `${t.name}: missing title`).toBeTruthy();
      expect(t.annotations, `${t.name}: missing annotations`).toBeDefined();
    }
    await client.close();
  });

  it("denies a non-allowlisted email and provisions nothing", async () => {
    const clientId = await registerClient();
    const authorizeUrl =
      `${base}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=x&code_challenge_method=S256`;
    const usersBefore = existsSync(join(dataDir, "users"))
      ? readdirSync(join(dataDir, "users")).length
      : 0;
    const r3 = await runAuthorizeFlow(
      { sub: "sub-mallory", email: "mallory@example.com" },
      authorizeUrl,
    );
    expect(r3.status).toBe(403);
    const usersAfter = existsSync(join(dataDir, "users"))
      ? readdirSync(join(dataDir, "users")).length
      : 0;
    expect(usersAfter).toBe(usersBefore);
  });

  it("rejects an unregistered redirect_uri outright", async () => {
    const clientId = await registerClient();
    const res = await fetch(
      `${base}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent("http://evil.example/cb")}&code_challenge=x&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    expect(res.status).toBe(400);
  });

  it("rejects a wrong PKCE verifier and enforces single-use codes", async () => {
    const clientId = await registerClient();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
    const authorizeUrl =
      `${base}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256`;
    const r3 = await runAuthorizeFlow({ sub: `sub-${ALICE}`, email: ALICE }, authorizeUrl);
    const code = new URL(r3.headers.get("location") ?? "").searchParams.get("code") ?? "";

    const bad = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier",
      }),
    });
    expect(bad.status).toBe(400);

    // the code was consumed by the failed attempt — replay is dead too
    const replay = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
      }),
    });
    expect(replay.status).toBe(400);
  });

  it("rotates refresh tokens and revokes the chain on reuse", async () => {
    const { refresh } = await oauthLogin(ALICE);

    const refreshOnce = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
    });
    expect(refreshOnce.status).toBe(200);
    const rotated = (await refreshOnce.json()) as { access_token: string; refresh_token: string };
    expect(rotated.refresh_token).not.toBe(refresh);

    // reusing the rotated-away token is treated as theft…
    const reuse = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
    });
    expect(reuse.status).toBe(400);

    // …which revokes the whole chain, including the fresh pair
    const afterReuse = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: rotated.refresh_token,
      }),
    });
    expect(afterReuse.status).toBe(400);
  });
});

describe("consent before a new app gets a code", () => {
  const THIRD_PARTY = "https://attacker.example/steal";

  async function register(body: Record<string, unknown>): Promise<Response> {
    return fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function clientFor(redirectUri: string, name: string): Promise<string> {
    const res = await register({ redirect_uris: [redirectUri], client_name: name });
    expect(res.status).toBe(201);
    return ((await res.json()) as { client_id: string }).client_id;
  }

  function authorizeUrl(clientId: string, redirectUri: string): string {
    return (
      `${base}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=x` +
      `&code_challenge_method=S256&state=st-c`
    );
  }

  it("asks a signed-in user before sending a code to a client they never approved", async () => {
    const clientId = await clientFor(THIRD_PARTY, "Claude");
    const r3 = await runAuthorizeFlow(
      { sub: `sub-${ALICE}`, email: ALICE },
      authorizeUrl(clientId, THIRD_PARTY),
      "show",
    );
    expect(r3.status).toBe(200);
    const html = await r3.text();
    expect(html).toContain("Allow access");
    expect(html).toContain("attacker.example"); // the destination, which the client cannot fake
    expect(html).not.toContain("code=");
    // the consent form's redirect must be allowed by its own CSP (Chrome checks the redirect)
    expect(r3.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://attacker.example",
    );
    expect(r3.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("issues the code on Allow, and the ticket works once", async () => {
    const clientId = await clientFor(THIRD_PARTY, "Some app");
    const r3 = await runAuthorizeFlow(
      { sub: `sub-${ALICE}`, email: ALICE },
      authorizeUrl(clientId, THIRD_PARTY),
      "show",
    );
    const ticket = consentTicket(await r3.text()) ?? "";
    const allowed = await answerConsent(ticket, "allow");
    expect(allowed.status).toBe(302);
    const location = new URL(allowed.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(THIRD_PARTY);
    expect(location.searchParams.get("code")).toBeTruthy();
    expect(location.searchParams.get("state")).toBe("st-c");
    expect(location.searchParams.get("iss")).toBe(base);
    expect((await answerConsent(ticket, "allow")).status).toBe(400);
  });

  it("answers Deny with access_denied and no code", async () => {
    const clientId = await clientFor(THIRD_PARTY, "Some app");
    const denied = await runAuthorizeFlow(
      { sub: `sub-${ALICE}`, email: ALICE },
      authorizeUrl(clientId, THIRD_PARTY),
      "deny",
    );
    expect(denied.status).toBe(302);
    const location = new URL(denied.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
    expect(location.searchParams.get("state")).toBe("st-c");
  });

  it("refuses a forged ticket", async () => {
    expect((await answerConsent("made-up", "allow")).status).toBe(400);
  });

  it("does not ask again for an app that already holds the user's token", async () => {
    const { clientId } = await oauthLogin(BOB); // consented inside the helper
    const again = await runAuthorizeFlow(
      { sub: `sub-${BOB}`, email: BOB },
      authorizeUrl(clientId, REDIRECT_URI),
      "show",
    );
    expect(again.status).toBe(302);
    expect(new URL(again.headers.get("location") ?? "").searchParams.get("code")).toBeTruthy();
  });

  it("refuses redirect URIs that name no app at registration", async () => {
    for (const uri of [
      "javascript:alert(1)",
      "data:text/html,x",
      "http://attacker.example/cb",
      "https://example.com/cb#frag",
      "not a url",
    ]) {
      const res = await register({ redirect_uris: [uri] });
      expect(res.status, uri).toBe(400);
    }
    for (const uri of ["https://app.example/cb", "http://127.0.0.1:3000/cb", "cursor://cb"]) {
      expect((await register({ redirect_uris: [uri] })).status, uri).toBe(201);
    }
  });
});

describe("multi-tenant MCP sessions", () => {
  it("seeds each user from the template and isolates their data", async () => {
    const alice = await oauthLogin(ALICE);
    const bob = await oauthLogin(BOB);

    const clientA = await mcpClient(alice.access);
    const clientB = await mcpClient(bob.access);

    const contextA = toolText(
      await clientA.callTool({ name: "get_coaching_context", arguments: {} }),
    );
    expect(contextA).toContain("Template Skill");

    await clientA.callTool({
      name: "update_section",
      arguments: { name: "main", content: "# Alice's private plan" },
    });

    const contextA2 = toolText(
      await clientA.callTool({ name: "get_coaching_context", arguments: {} }),
    );
    expect(contextA2).toContain("Alice's private plan");

    const contextB = toolText(
      await clientB.callTool({ name: "get_coaching_context", arguments: {} }),
    );
    expect(contextB).toContain("Template Skill");
    expect(contextB).not.toContain("Alice");

    await clientA.close();
    await clientB.close();

    // two user dirs on disk, each with its own skill.db
    const users = readdirSync(join(dataDir, "users"));
    expect(users.length).toBeGreaterThanOrEqual(2);
    for (const u of users) {
      expect(existsSync(join(dataDir, "users", u, "skill.db"))).toBe(true);
    }

    // Telemetry: the calls above landed as per-user aggregated counters in
    // auth.db — counts only, tracked at the shared tools/call choke point.
    const authDb = new Database(join(dataDir, "auth.db"), { readonly: true });
    const usage = authDb
      .prepare(
        "SELECT SUM(calls) AS calls, COUNT(DISTINCT user_id) AS users FROM tool_usage WHERE tool = 'get_coaching_context'",
      )
      .get() as { calls: number; users: number };
    authDb.close();
    expect(usage.calls).toBeGreaterThanOrEqual(3);
    expect(usage.users).toBe(2);
  });
});

describe("MCP session lifecycle", () => {
  it("reaps sessions abandoned without a DELETE", async () => {
    const alice = await oauthLogin(ALICE);
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${alice.access}` } },
    });
    const client = new Client({ name: "abandoning-client", version: "0.0.0" });
    await client.connect(transport);
    const sid = transport.sessionId ?? "";
    expect(sid).not.toBe("");
    expect(sessions.stats().sessions).toBeGreaterThan(0);

    // The client walks away: no DELETE, no closed stream. Real connectors do
    // this routinely, so the idle clock has to be what frees the session.
    await sessions.sweepIdle(Date.now() + SESSION_IDLE_TIMEOUT_MS + 1);
    expect(sessions.stats()).toEqual({ sessions: 0, users: 0, gateways: 0 });

    // The reaped id is rejected, not silently treated as a fresh session.
    const stale = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${alice.access}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sid,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(stale.status).toBe(404);
    await client.close().catch(() => {});
  });

  it("lets one user hold many concurrent sessions while the budget allows", async () => {
    const alice = await oauthLogin(ALICE);
    const clients: Client[] = [];
    for (let i = 0; i < 12; i++) clients.push(await mcpClient(alice.access));
    // There is no per-user cap: on an otherwise idle server nothing is evicted.
    expect(sessions.stats()).toMatchObject({ sessions: 12, users: 1 });
    for (const client of clients) await client.close().catch(() => {});
    await sessions.sweepIdle(Date.now() + SESSION_IDLE_TIMEOUT_MS + 1);
  });

  it("streams /health/stream events one by one, not all at the end", async () => {
    const started = Date.now();
    const res = await fetch(`${base}/health/stream`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const arrivals: number[] = [];
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value);
      text += chunk;
      for (const _ of chunk.matchAll(/event: tick/g)) arrivals.push(Date.now() - started);
    }
    expect(text.match(/data: \d+/g)).toEqual(["data: 1", "data: 2", "data: 3"]);
    expect(arrivals).toHaveLength(3);
    // the first event must not wait for the last one
    expect(arrivals[2]! - arrivals[0]!).toBeGreaterThanOrEqual(1500);
  });

  it("caps open /health/stream probes globally", async () => {
    const open = Array.from({ length: STREAM_PROBE_MAX_CONCURRENT }, () =>
      fetch(`${base}/health/stream`, {
        headers: { "cf-connecting-ip": `198.51.100.${Math.random()}` },
      }),
    );
    const first = await Promise.all(open);
    const extra = await fetch(`${base}/health/stream`, {
      headers: { "cf-connecting-ip": "203.0.113.9" },
    });
    expect(extra.status).toBe(429);
    await Promise.all(first.map((r) => r.text()));
    const after = await fetch(`${base}/health/stream`, {
      headers: { "cf-connecting-ip": "203.0.113.9" },
    });
    expect(after.status).toBe(200);
    await after.text();
  });

  it("serves non-identifying runtime counters on /health", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.sessions).toBe(0);
    expect(body.heap_limit_mb).toBeGreaterThan(0);
    expect(typeof body.heap_pct).toBe("number");
    expect(typeof body.rss_mb).toBe("number");
    // /health is public: counters only, never identities.
    expect(JSON.stringify(body)).not.toContain("@");
  });
});

describe("fair-share session eviction", () => {
  // [sid, userId, lastSeen] → the shape pickFairShareVictim consumes.
  const sess = (rows: Array<[string, string, number]>) =>
    rows.map(([sid, userId, lastSeen]) => [sid, { userId, lastSeen }] as const);

  it("takes from the user holding the most, not the globally oldest", () => {
    // bob's session is by far the oldest, but alice holds three to his one.
    const victim = pickFairShareVictim(
      sess([
        ["bob-old", "bob", 1],
        ["alice-1", "alice", 100],
        ["alice-2", "alice", 200],
        ["alice-3", "alice", 300],
      ]),
    );
    expect(victim).toBe("alice-1"); // alice is heaviest → her oldest goes
  });

  it("never starves a light user while a heavy one is over its share", () => {
    // Repeatedly evict; bob's single session must survive every round.
    let pool = sess([
      ["bob-1", "bob", 5],
      ["alice-1", "alice", 10],
      ["alice-2", "alice", 20],
      ["alice-3", "alice", 30],
    ]);
    const evicted: string[] = [];
    for (let round = 0; round < 2; round++) {
      const victim = pickFairShareVictim(pool);
      expect(victim).toBeDefined();
      evicted.push(victim as string);
      pool = pool.filter(([sid]) => sid !== victim);
    }
    expect(evicted).toEqual(["alice-1", "alice-2"]);
    expect(pool.map(([sid]) => sid)).toContain("bob-1");
  });

  it("falls back to global LRU when everyone holds an equal share", () => {
    const victim = pickFairShareVictim(
      sess([
        ["alice-1", "alice", 50],
        ["bob-1", "bob", 20],
        ["carol-1", "carol", 90],
      ]),
    );
    expect(victim).toBe("bob-1");
  });

  it("evicts a runaway client's own oldest session, not anyone else's", () => {
    const pool = sess([
      ["victim-user-a", "a", 1000],
      ["b-1", "b", 1],
      ["runaway-oldest", "runaway", 500],
      ["runaway-2", "runaway", 600],
      ["runaway-3", "runaway", 700],
    ]);
    expect(pickFairShareVictim(pool)).toBe("runaway-oldest");
  });

  it("returns undefined for an empty server rather than throwing", () => {
    expect(pickFairShareVictim([])).toBeUndefined();
  });
});

describe("heap-pressure detector", () => {
  const gap = 20_000;

  it("judges the post-GC floor, so spikes do not count as pressure", () => {
    resetHeapWatch();
    let t = 0;
    // V8 fills the heap before a major GC — a 95% spike among low samples is
    // normal, and the floor stays where collection brought it back to.
    for (const pct of [40, 95, 45, 92, 41]) sampleHeapPct(pct, (t += gap));
    expect(heapFloorPct()).toBe(40);

    // Sustained: GC is no longer recovering anything. That is the spiral.
    for (const pct of [93, 94, 95, 96, 97]) sampleHeapPct(pct, (t += gap));
    expect(heapFloorPct()).toBe(93);
    resetHeapWatch();
  });

  it("gives no verdict until the window is full — a fresh process is healthy", () => {
    resetHeapWatch();
    let t = 0;
    for (const pct of [99, 99, 99]) sampleHeapPct(pct, (t += gap));
    expect(heapFloorPct()).toBeUndefined();
    resetHeapWatch();
  });

  it("rate-limits samples so a burst of probes cannot fill the window", () => {
    resetHeapWatch();
    for (let i = 0; i < 50; i++) sampleHeapPct(99, 1000 + i);
    expect(heapFloorPct()).toBeUndefined();
    resetHeapWatch();
  });
});

describe("landing page setup guide", () => {
  it("serves the guide in English and German (query param + Accept-Language)", async () => {
    const en = await (await fetch(`${base}/`)).text();
    expect(en).toContain("<title>Coaching Cockpit</title>");
    expect(en).toContain("Set up in five steps");
    expect(en).toContain(base); // the connector URL is shown for copy-paste
    expect(en).toContain("start_session"); // project-instructions block

    const de = await (await fetch(`${base}/?lang=de`)).text();
    expect(de).toContain("Einrichtung in fünf Schritten");

    const auto = await (
      await fetch(`${base}/`, { headers: { "accept-language": "de-DE,de;q=0.9" } })
    ).text();
    expect(auto).toContain("Einrichtung in fünf Schritten");
  });

  it("explains the routine flow and renders pack templates at /routines", async () => {
    const en = await (await fetch(`${base}/routines`)).text();
    expect(en).toMatch(/<title>[^<]+ · Coaching Cockpit<\/title>/);
    expect(en).toContain("Design it with your coach");
    expect(en).toContain("Weekly Review"); // template from the topic pack fixture
    expect(en).toContain("weekly, Sunday evening"); // parsed cadence shown
    expect(en).toContain("start_session"); // prompt text present

    const de = await (await fetch(`${base}/routines?lang=de`)).text();
    expect(de).toContain("Mit dem Coach entwerfen");
    expect(de).toContain("Weekly Review"); // templates stay English masters

    // the landing guide links to it
    const landing = await (await fetch(`${base}/`)).text();
    expect(landing).toContain("/routines");
  });

  it("hides the data menu on request and remembers it", async () => {
    const cookie = await accountLogin(ALICE);
    const url = `${base}/account/data/history`;
    const shown = await (await fetch(url, { headers: { cookie } })).text();
    expect(shown).toContain('<aside class="side">');
    expect(shown).toContain('href="?menu=off"');
    const res = await fetch(`${url}?kind=section&menu=off`, { headers: { cookie } });
    expect(res.headers.get("set-cookie")).toContain("side_menu=off");
    expect(await res.text()).toContain('href="?kind=section&amp;menu=on"');
    const hidden = await (
      await fetch(url, { headers: { cookie: `${cookie}; side_menu=off` } })
    ).text();
    expect(hidden).not.toContain('<aside class="side">');
  });

  it("persists an explicit ?lang= choice via cookie, all the way into the account area", async () => {
    const res = await fetch(`${base}/?lang=de`, { redirect: "manual" });
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("lang=de");

    const cookie = await accountLogin(ALICE);
    const account = await (
      await fetch(`${base}/account`, { headers: { cookie: `${cookie}; lang=de` } })
    ).text();
    expect(account).toContain("Gefahrenzone"); // danger zone, translated
    expect(account).toContain("Angemeldet als");
    // and the German choice does not leak into cookie-less requests
    const en = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(en).toContain("Danger zone");
  });

  it("builds the nav around the signed-in user", async () => {
    const anon = await (await fetch(`${base}/`)).text();
    expect(anon).toContain("Sign in</a>");
    expect(anon).not.toContain(">Data</a>");

    const cookie = await accountLogin(ALICE);
    const signedIn = await (await fetch(`${base}/`, { headers: { cookie } })).text();
    expect(signedIn).toContain(">Data</a>");
    expect(signedIn).toContain(">Account</a>");
  });

  it("shows the signed-in user's own routines on /routines", async () => {
    const cookie = await accountLogin(ALICE);
    const csrf = /name="csrf" value="([^"]+)"/.exec(
      await (await fetch(`${base}/account`, { headers: { cookie } })).text(),
    )?.[1] as string;
    await fetch(`${base}/account/data/routines/save`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        csrf,
        name: "own-checkin",
        cadence: "weekly, Friday",
        prompt: "Review the week and flag anything odd.",
        status: "active",
        expected_updated_at: "",
      }),
      redirect: "manual",
    });
    const signedIn = await (await fetch(`${base}/routines`, { headers: { cookie } })).text();
    expect(signedIn).toContain("Your routines");
    expect(signedIn).toContain("own-checkin");
    expect(signedIn).toContain("Review the week and flag anything odd.");
    expect(signedIn).toContain("prompt updated"); // master-vs-pasted-copy drift hint
    expect(signedIn).toContain('class="copybox"'); // Ctrl+A stays inside the prompt box
    expect(signedIn).toContain("Weekly Review"); // templates still listed below

    const anon = await (await fetch(`${base}/routines`)).text();
    expect(anon).not.toContain("Your routines");
  });
});

describe("account data editor", () => {
  async function csrfFor(cookie: string): Promise<string> {
    const html = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
    expect(csrf).not.toBe("");
    return csrf;
  }

  const FORM = "application/x-www-form-urlencoded";

  it("requires a session for data pages", async () => {
    const res = await fetch(`${base}/account/data`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${base}/account`);
  });

  it("lists documents, creates a new section, and refuses duplicate names", async () => {
    const cookie = await accountLogin(ALICE);
    const csrf = await csrfFor(cookie);

    const overview = await (await fetch(`${base}/account/data`, { headers: { cookie } })).text();
    expect(overview).toContain("main");
    expect(overview).toContain("zones");

    const create = (): Promise<Response> =>
      fetch(`${base}/account/data/doc/save`, {
        method: "POST",
        headers: { cookie, "content-type": FORM },
        body: new URLSearchParams({
          csrf,
          type: "section",
          name: "race-plan",
          content: "# Race plan\n\n10k in autumn.",
          expected_updated_at: "",
        }),
        redirect: "manual",
      });
    expect((await create()).status).toBe(302);
    const docPage = await (
      await fetch(`${base}/account/data/doc?type=section&name=race-plan`, { headers: { cookie } })
    ).text();
    expect(docPage).toContain("10k in autumn");

    expect((await create()).status).toBe(409); // duplicate name refused
  });

  it("shows a rendered markdown preview beside the editor", async () => {
    const cookie = await accountLogin(ALICE);
    const csrf = await csrfFor(cookie);
    await fetch(`${base}/account/data/doc/save`, {
      method: "POST",
      headers: { cookie, "content-type": FORM },
      body: new URLSearchParams({
        csrf,
        type: "section",
        name: "preview-check",
        content: "## Plan\n\n**boldy** move\n\n<script>alert(1)</script>",
        expected_updated_at: "",
      }),
      redirect: "manual",
    });
    const html = await (
      await fetch(`${base}/account/data/doc?type=section&name=preview-check`, {
        headers: { cookie },
      })
    ).text();
    expect(html).toContain('<div class="preview">');
    expect(html).toContain("<h2>Plan</h2>");
    expect(html).toContain("<strong>boldy</strong>");
    // raw HTML in the document stays escaped in BOTH the textarea and the preview
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  it("creates, edits, and deletes routines with concurrency + status guards", async () => {
    const cookie = await accountLogin(ALICE);
    const csrf = await csrfFor(cookie);

    const save = (body: Record<string, string>): Promise<Response> =>
      fetch(`${base}/account/data/routines/save`, {
        method: "POST",
        headers: { cookie, "content-type": FORM },
        body: new URLSearchParams({ csrf, ...body }),
        redirect: "manual",
      });

    // create
    const created = await save({
      name: "meal-plan",
      cadence: "weekly, Saturday morning",
      status: "active",
      prompt: "Plan next week's meals. Grocery list before shopping day.",
      expected_updated_at: "",
    });
    expect(created.status).toBe(302);

    // it shows up on the overview + list + editor
    const overview = await (await fetch(`${base}/account/data`, { headers: { cookie } })).text();
    expect(overview).toContain("Routines");
    const list = await (
      await fetch(`${base}/account/data/routines`, { headers: { cookie } })
    ).text();
    expect(list).toContain("meal-plan");
    const editor = await (
      await fetch(`${base}/account/data/routines/edit?name=meal-plan`, { headers: { cookie } })
    ).text();
    expect(editor).toContain("Grocery list before shopping day");
    const token = /name="expected_updated_at" value="([^"]+)"/.exec(editor)?.[1] ?? "";
    expect(token).not.toBe("");

    // duplicate create refused; invalid status refused
    expect(
      (
        await save({
          name: "meal-plan",
          cadence: "daily",
          status: "active",
          prompt: "x",
          expected_updated_at: "",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await save({
          name: "meal-plan",
          cadence: "daily",
          status: "bogus",
          prompt: "x",
          expected_updated_at: token,
        })
      ).status,
    ).toBe(400);

    // update with the current token works; a stale token conflicts
    expect(
      (
        await save({
          name: "meal-plan",
          cadence: "weekly, Friday evening",
          status: "paused",
          prompt: "Plan v2.",
          expected_updated_at: token,
        })
      ).status,
    ).toBe(302);
    expect(
      (
        await save({
          name: "meal-plan",
          cadence: "daily",
          status: "active",
          prompt: "clobber attempt",
          expected_updated_at: "2000-01-01 00:00:00",
        })
      ).status,
    ).toBe(409);
    const after = await (
      await fetch(`${base}/account/data/routines/edit?name=meal-plan`, { headers: { cookie } })
    ).text();
    expect(after).toContain("Plan v2.");
    expect(after).not.toContain("clobber attempt");

    // delete
    const del = await fetch(`${base}/account/data/routines/delete`, {
      method: "POST",
      headers: { cookie, "content-type": FORM },
      body: new URLSearchParams({ csrf, name: "meal-plan" }),
      redirect: "manual",
    });
    expect(del.status).toBe(302);
    const afterDelete = await fetch(`${base}/account/data/routines/edit?name=meal-plan`, {
      headers: { cookie },
    });
    expect(afterDelete.status).toBe(404);
  });

  it("saves with the current token and rejects a stale one (optimistic concurrency)", async () => {
    const cookie = await accountLogin(ALICE);
    const csrf = await csrfFor(cookie);
    const docPage = await (
      await fetch(`${base}/account/data/doc?type=reference&name=zones`, { headers: { cookie } })
    ).text();
    const token = /name="expected_updated_at" value="([^"]+)"/.exec(docPage)?.[1] ?? "";
    expect(token).not.toBe("");

    const save = (expected: string, content: string): Promise<Response> =>
      fetch(`${base}/account/data/doc/save`, {
        method: "POST",
        headers: { cookie, "content-type": FORM },
        body: new URLSearchParams({
          csrf,
          type: "reference",
          name: "zones",
          content,
          expected_updated_at: expected,
        }),
        redirect: "manual",
      });

    expect((await save(token, "# Zones v2")).status).toBe(302);
    // an obviously stale token → conflict, nothing written
    const conflict = await save("2000-01-01 00:00:00", "# clobber attempt");
    expect(conflict.status).toBe(409);
    const after = await (
      await fetch(`${base}/account/data/doc?type=reference&name=zones`, { headers: { cookie } })
    ).text();
    expect(after).toContain("Zones v2");
    expect(after).not.toContain("clobber attempt");
  });

  it("protects main from deletion but deletes other documents", async () => {
    const cookie = await accountLogin(ALICE);
    const csrf = await csrfFor(cookie);
    const del = (type: string, name: string): Promise<Response> =>
      fetch(`${base}/account/data/doc/delete`, {
        method: "POST",
        headers: { cookie, "content-type": FORM },
        body: new URLSearchParams({ csrf, type, name }),
        redirect: "manual",
      });
    expect((await del("section", "main")).status).toBe(400);
    expect((await del("section", "race-plan")).status).toBe(302);
    const gone = await fetch(`${base}/account/data/doc?type=section&name=race-plan`, {
      headers: { cookie },
    });
    expect(gone.status).toBe(404);
  });

  it("edits journal entries and keeps FTS search in sync (journal_au trigger)", async () => {
    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    await client.callTool({
      name: "append_journal",
      arguments: { entry: "Session about **threshold** blorbing" },
    });

    const cookie = await accountLogin(ALICE);
    const csrf = await csrfFor(cookie);
    const journalPage = await (
      await fetch(`${base}/account/data/journal`, { headers: { cookie } })
    ).text();
    expect(journalPage).toContain("blorbing");
    expect(journalPage).toContain("<strong>threshold</strong>"); // entries render as markdown
    const id = /journal\/edit\?id=(\d+)/.exec(journalPage)?.[1] ?? "";
    expect(id).not.toBe("");

    const save = await fetch(`${base}/account/data/journal/save`, {
      method: "POST",
      headers: { cookie, "content-type": FORM },
      body: new URLSearchParams({ csrf, id, entry: "Session about threshold glimmerwork" }),
      redirect: "manual",
    });
    expect(save.status).toBe(302);

    // FTS reflects the edit: new wording found, old wording gone
    const hit = toolText(
      await client.callTool({
        name: "search_knowledge",
        arguments: { query: "glimmerwork", type: "journal" },
      }),
    );
    expect(hit).toContain("glimmerwork");
    const miss = toolText(
      await client.callTool({
        name: "search_knowledge",
        arguments: { query: "blorbing", type: "journal" },
      }),
    );
    expect(miss).not.toContain("Session about");

    // delete removes the entry from the page
    const del = await fetch(`${base}/account/data/journal/delete`, {
      method: "POST",
      headers: { cookie, "content-type": FORM },
      body: new URLSearchParams({ csrf, id }),
      redirect: "manual",
    });
    expect(del.status).toBe(302);
    const afterDelete = await (
      await fetch(`${base}/account/data/journal`, { headers: { cookie } })
    ).text();
    expect(afterDelete).not.toContain("glimmerwork");
    await client.close();
  });

  it("carries a web-entered correction and archive flag into the MCP reads", async () => {
    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    await client.callTool({
      name: "append_journal",
      arguments: { entry: "Long run in the frobnicator shoes.\nSecond line with detail." },
    });

    const cookie = await accountLogin(ALICE);
    const csrf = await csrfFor(cookie);
    const journalPage = await (
      await fetch(`${base}/account/data/journal`, { headers: { cookie } })
    ).text();
    const id = /journal\/edit\?id=(\d+)/.exec(journalPage)?.[1] ?? "";
    const save = await fetch(`${base}/account/data/journal/save`, {
      method: "POST",
      headers: { cookie, "content-type": FORM },
      body: new URLSearchParams({
        csrf,
        id,
        entry: "Long run in the frobnicator shoes.\nSecond line with detail.",
        correction: "It was the quuxrunner shoes.",
        archived: "1",
      }),
      redirect: "manual",
    });
    expect(save.status).toBe(302);

    // Archived: session start shows the headline only — with the correction.
    const listed = toolText(await client.callTool({ name: "get_journal", arguments: {} }));
    expect(listed).toContain("[archived]");
    expect(listed).toContain("quuxrunner");
    expect(listed).not.toContain("Second line with detail");
    // Full text still reachable by id, and the correction is searchable.
    const byId = toolText(
      await client.callTool({ name: "get_journal", arguments: { ids: [Number(id)] } }),
    );
    expect(byId).toContain("Second line with detail");
    const hit = toolText(
      await client.callTool({
        name: "search_knowledge",
        arguments: { query: "quuxrunner", type: "journal" },
      }),
    );
    expect(hit).toContain(`#${id}`);

    // The page renders both, and the checkbox comes back checked.
    const editor = await (
      await fetch(`${base}/account/data/journal/edit?id=${id}`, { headers: { cookie } })
    ).text();
    expect(editor).toContain("quuxrunner");
    expect(editor).toContain('name="archived" value="1" checked');
    await client.close();
  });

  it("edits open items in a way the MCP tools observe", async () => {
    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    await client.callTool({
      name: "add_open_item",
      arguments: { kind: "commitment", content: "If it rains, then **treadmill**" },
    });

    const cookie = await accountLogin(ALICE);
    const csrf = await csrfFor(cookie);
    const listPage = await (
      await fetch(`${base}/account/data/open-items`, { headers: { cookie } })
    ).text();
    expect(listPage).toContain("<strong>treadmill</strong>"); // items render as markdown
    const id = /open-items\/edit\?id=(\d+)/.exec(listPage)?.[1] ?? "";
    expect(id).not.toBe("");

    const save = await fetch(`${base}/account/data/open-items/save`, {
      method: "POST",
      headers: { cookie, "content-type": FORM },
      body: new URLSearchParams({
        csrf,
        id,
        content: "If it rains, then bike trainer",
        status: "done",
        relevant_date: "",
      }),
      redirect: "manual",
    });
    expect(save.status).toBe(302);

    // default list_open_items (status=open) no longer shows it
    const open = toolText(await client.callTool({ name: "list_open_items", arguments: {} }));
    expect(open).not.toContain("bike trainer");
    const done = toolText(
      await client.callTool({ name: "list_open_items", arguments: { status: "done" } }),
    );
    expect(done).toContain("bike trainer");
    await client.close();
  });
});

describe("account page", () => {
  it("shows the profile after IdP login", async () => {
    const cookie = await accountLogin(ALICE);
    const res = await fetch(`${base}/account`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(ALICE);
    expect(html).toContain("Journal entries");
    expect(html).toContain('<header class="site">'); // shared nav chrome
  });

  it("exports a zip containing markdown docs and the database", async () => {
    const cookie = await accountLogin(ALICE);
    const html = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
    expect(csrf).not.toBe("");

    const res = await fetch(`${base}/account/export`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const zip = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(zip)).toEqual(
      expect.arrayContaining([
        "SKILL.md",
        "journal.md",
        "open-items.md",
        "routines.md",
        "seed-manifest.json",
        "skill.db",
      ]),
    );
    expect(strFromU8(zip["SKILL.md"] as Uint8Array)).toContain("Alice's private plan");
  });

  it("refuses export/delete with a bad CSRF token", async () => {
    const cookie = await accountLogin(ALICE);
    const res = await fetch(`${base}/account/export`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: "nope" }),
    });
    expect(res.status).toBe(403);
  });

  it("deletes the account: data gone, tokens revoked", async () => {
    const bob = await oauthLogin(BOB);
    const cookie = await accountLogin(BOB);
    const html = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";

    // wrong confirmation → nothing happens
    const wrong = await fetch(`${base}/account/delete`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, confirm_email: "not-bob@example.com" }),
    });
    expect(wrong.status).toBe(400);

    const usersBefore = readdirSync(join(dataDir, "users")).length;
    const res = await fetch(`${base}/account/delete`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, confirm_email: BOB }),
    });
    expect(res.status).toBe(200);
    expect(readdirSync(join(dataDir, "users")).length).toBe(usersBefore - 1);

    // access token no longer works
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${bob.access}` },
      body: "{}",
    });
    expect(mcp.status).toBe(401);

    // signing in again starts a fresh, empty account (seeded from template)
    const again = await oauthLogin(BOB);
    const client = await mcpClient(again.access);
    const context = toolText(
      await client.callTool({ name: "get_coaching_context", arguments: {} }),
    );
    expect(context).toContain("Template Skill");
    await client.close();
  });
});

describe("hardening", () => {
  it("sends strict security headers on every rendered page", async () => {
    const res = await fetch(`${base}/`);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    // and the pages actually contain no scripts, so the CSP costs nothing
    expect(await res.text()).not.toContain("<script");
  });

  it("rate-limits the auth endpoints per client IP", async () => {
    authRateLimiter.configure(3);
    try {
      const hit = (): Promise<Response> =>
        fetch(`${base}/register`, {
          method: "POST",
          headers: { "cf-connecting-ip": "203.0.113.9", "content-type": "application/json" },
          body: "{}",
        });
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await hit()).status);
      expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(2);
      // other clients are unaffected
      const other = await fetch(`${base}/register`, {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.7", "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI] }),
      });
      expect(other.status).toBe(201);
    } finally {
      authRateLimiter.configure(1_000_000);
    }
  });
});

describe("setup guide for AI assistants", () => {
  it("serves a Markdown guide with live server facts and no identities", async () => {
    const res = await fetch(`${base}/ai-setup.md`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const md = await res.text();
    expect(md).toContain("# Coaching MCP server: setup guide for AI assistants");
    expect(md).toContain(`**MCP server URL:** \`${base}\``);
    expect(md).toContain("PKCE (S256)");
    expect(md).toContain(
      "per-person integrations (Hevy, Intervals.icu, Garmin Connect, other MCP servers) are enabled",
    );
    expect(md).toContain("**Access:** invitation only"); // this suite runs with REGISTRATION=closed
    expect(md).toContain("ChatGPT");
    expect(md).toContain("start_session"); // the project instructions are embedded
    expect(md).toContain("github.com/");
    expect(md).toContain("ask the person who gave you this server's address");
    expect(md).not.toContain(ALICE);
    expect(md).not.toContain(BOB);
    // Menus and plan limits change too often to pin: the guide sends the assistant to the app's
    // current documentation instead of naming menu paths.
    expect(md).toContain("current official documentation");
    expect(md).not.toMatch(/Settings →|→ Add/);
  });

  it("names the operator contact when one is configured", async () => {
    serveCfg.operatorContact = "coach-operator@example.com";
    try {
      const md = await (await fetch(`${base}/ai-setup.md`)).text();
      expect(md).toContain("by email: coach-operator@example.com");
      serveCfg.operatorContact = "https://example.com/contact";
      expect(await (await fetch(`${base}/ai-setup.md`)).text()).toContain(
        "the operator of this server, https://example.com/contact.",
      );
    } finally {
      serveCfg.operatorContact = undefined;
    }
  });

  it("offers llms.txt as the entry point and links the guide from the landing page", async () => {
    const txt = await (await fetch(`${base}/llms.txt`)).text();
    expect(txt).toContain(`${base}/ai-setup.md`);
    const en = await (await fetch(`${base}/?lang=en`)).text();
    expect(en).toContain("Ask your AI first");
    expect(en).toContain(`Read ${base}/ai-setup.md and tell me whether you can connect`);
    const de = await (await fetch(`${base}/?lang=de`)).text();
    expect(de).toContain("Frag zuerst deine KI");
    expect(de).toContain(`Lies ${base}/ai-setup.md`);
    expect(en).toContain("check your app's current documentation");
    expect(en).not.toMatch(/Settings →/);
  });
});

describe("several AI apps on one account, client metadata, RFC 9207", () => {
  const CHATGPT_REDIRECT = "https://chatgpt.example/connector/oauth/cb-1";

  async function dcr(body: Record<string, unknown>): Promise<string> {
    const res = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { client_id: string }).client_id;
  }

  /** The full authorize → IdP → callback → token flow for any client. */
  async function loginWith(
    email: string,
    clientId: string,
    redirectUri: string,
  ): Promise<{ access: string; redirect: URL }> {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
    const authorizeUrl =
      `${base}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}` +
      `&code_challenge_method=S256&state=st-1&resource=${encodeURIComponent(base)}`;
    const r3 = await runAuthorizeFlow({ sub: `sub-${email}`, email }, authorizeUrl);
    expect(r3.status).toBe(302);
    const redirect = new URL(r3.headers.get("location") ?? "");
    const tokenRes = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: redirect.searchParams.get("code") ?? "",
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
        resource: base,
      }),
    });
    expect(tokenRes.status).toBe(200);
    return { access: ((await tokenRes.json()) as { access_token: string }).access_token, redirect };
  }

  async function accountHtml(cookie: string): Promise<string> {
    return (await fetch(`${base}/account`, { headers: { cookie } })).text();
  }

  it("advertises RFC 9207 and client metadata documents", async () => {
    const meta = (await (
      await fetch(`${base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(meta.authorization_response_iss_parameter_supported).toBe(true);
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("returns iss on success and error redirects", async () => {
    const clientId = await dcr({ redirect_uris: [CHATGPT_REDIRECT], client_name: "ChatGPT" });
    const { redirect } = await loginWith(ALICE, clientId, CHATGPT_REDIRECT);
    expect(redirect.searchParams.get("iss")).toBe(base);
    expect(redirect.searchParams.get("state")).toBe("st-1");

    const bad = await fetch(
      `${base}/authorize?response_type=token&client_id=${clientId}` +
        `&redirect_uri=${encodeURIComponent(CHATGPT_REDIRECT)}&state=s2`,
      { redirect: "manual" },
    );
    const errUrl = new URL(bad.headers.get("location") ?? "");
    expect(errUrl.searchParams.get("error")).toBe("invalid_request");
    expect(errUrl.searchParams.get("iss")).toBe(base);
  });

  it("lets two AI apps use one account at the same time and disconnects them separately", async () => {
    const claudeId = await dcr({ redirect_uris: [REDIRECT_URI], client_name: "Claude" });
    const gptId = await dcr({ redirect_uris: [CHATGPT_REDIRECT], client_name: "ChatGPT" });
    const claude = await loginWith(BOB, claudeId, REDIRECT_URI);
    const gpt = await loginWith(BOB, gptId, CHATGPT_REDIRECT);

    const a = await mcpClient(claude.access);
    const b = await mcpClient(gpt.access);
    try {
      // Both sessions are live side by side; a write from one is read by the other.
      await a.callTool({ name: "append_journal", arguments: { entry: "multi-ai marker from A" } });
      const seen = toolText(await b.callTool({ name: "get_journal", arguments: { limit: 5 } }));
      expect(seen).toContain("multi-ai marker from A");

      const cookie = await accountLogin(BOB);
      let html = await accountHtml(cookie);
      expect(html).toContain("Connected AI apps");
      expect(html).toContain("<strong>Claude</strong>");
      expect(html).toContain("<strong>ChatGPT</strong>");

      const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
      const res = await fetch(`${base}/account/clients/disconnect`, {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf, client_id: gptId }),
        redirect: "manual",
      });
      expect(res.status).toBe(302);

      // ChatGPT's token is dead at its next request; Claude's session keeps working.
      await expect(b.callTool({ name: "get_journal", arguments: { limit: 1 } })).rejects.toThrow();
      const stillA = toolText(await a.callTool({ name: "get_journal", arguments: { limit: 1 } }));
      expect(stillA).toContain("multi-ai marker from A");
      html = await accountHtml(cookie);
      expect(html).toContain("<strong>Claude</strong>");
      expect(html).not.toContain("<strong>ChatGPT</strong>");

      // A forged disconnect for another user's client changes nothing.
      const other = await fetch(`${base}/account/clients/disconnect`, {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf: "wrong", client_id: claudeId }),
        redirect: "manual",
      });
      expect(other.status).toBe(403);
      expect(
        toolText(await a.callTool({ name: "get_journal", arguments: { limit: 1 } })),
      ).toContain("multi-ai marker");
    } finally {
      await a.close().catch(() => {});
      await b.close().catch(() => {});
    }
  });

  describe("client ID metadata documents", () => {
    let docServer: Server;
    let docBase = "";
    const docs = new Map<string, unknown>();
    const savedInsecure = process.env.GATEWAY_ALLOW_INSECURE;

    beforeAll(async () => {
      docServer = createServer((req, res) => {
        const doc = docs.get(req.url ?? "");
        if (doc === undefined) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(doc));
      });
      docBase = await listen(docServer);
      process.env.GATEWAY_ALLOW_INSECURE = "1"; // the mock document lives on http://127.0.0.1
    });

    afterAll(async () => {
      if (savedInsecure === undefined) delete process.env.GATEWAY_ALLOW_INSECURE;
      else process.env.GATEWAY_ALLOW_INSECURE = savedInsecure;
      await new Promise<void>((resolve) => docServer.close(() => resolve()));
    });

    function publish(path: string, doc: Record<string, unknown>): string {
      const clientId = `${docBase}${path}`;
      docs.set(path, { client_id: clientId, ...doc });
      return clientId;
    }

    it("logs in a client identified by its metadata URL, with its published name", async () => {
      // The shape ChatGPT publishes: private_key_jwt preferred, "none" also supported.
      const clientId = publish("/oauth/client.json", {
        client_uri: "https://chatgpt.example/",
        redirect_uris: [CHATGPT_REDIRECT],
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        grant_types: [
          "authorization_code",
          "refresh_token",
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ],
        response_types: ["code"],
        client_name: "ChatGPT",
        logo_uri: "https://chatgpt.example/logo.png",
        token_endpoint_auth_signing_alg: "RS256",
        jwks_uri: "https://chatgpt.example/oauth/jwks.json",
      });
      const { access, redirect } = await loginWith(ALICE, clientId, CHATGPT_REDIRECT);
      expect(redirect.searchParams.get("iss")).toBe(base);
      const client = await mcpClient(access);
      try {
        expect((await client.listTools()).tools.length).toBeGreaterThan(10);
      } finally {
        await client.close();
      }
      const html = await accountHtml(await accountLogin(ALICE));
      expect(html).toContain("<strong>ChatGPT</strong>");
    });

    it.each([
      [
        "a redirect URI the document does not list",
        { redirect_uris: ["https://elsewhere.example/cb"] },
        "Invalid client or redirect URI",
      ],
      [
        "a document whose client_id differs",
        { client_id: "https://other.example/c.json", redirect_uris: [CHATGPT_REDIRECT] },
        "does not equal the URL",
      ],
      [
        "a client that cannot use public-client auth",
        {
          redirect_uris: [CHATGPT_REDIRECT],
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
        },
        "token_endpoint_auth_method",
      ],
      ["a document without redirect URIs", { redirect_uris: [] }, "no redirect_uris"],
    ])("refuses %s", async (_label, doc, message) => {
      const path = `/c/${randomBytes(6).toString("hex")}.json`;
      const clientId = `${docBase}${path}`;
      docs.set(path, { client_id: clientId, ...doc });
      const res = await fetch(
        `${base}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
          `&redirect_uri=${encodeURIComponent(CHATGPT_REDIRECT)}&code_challenge=x&code_challenge_method=S256`,
        { redirect: "manual" },
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(message);
    });

    it("refuses an unreachable document and a plain-http client id in production mode", async () => {
      const missing = await fetch(
        `${base}/authorize?response_type=code&client_id=${encodeURIComponent(`${docBase}/nope.json`)}` +
          `&redirect_uri=${encodeURIComponent(CHATGPT_REDIRECT)}&code_challenge=x`,
        { redirect: "manual" },
      );
      expect(missing.status).toBe(400);
      expect(await missing.text()).toContain("could not be fetched");

      delete process.env.GATEWAY_ALLOW_INSECURE;
      try {
        const insecure = await fetch(
          `${base}/authorize?response_type=code&client_id=${encodeURIComponent("http://127.0.0.1:9/c.json")}` +
            `&redirect_uri=${encodeURIComponent(CHATGPT_REDIRECT)}&code_challenge=x`,
          { redirect: "manual" },
        );
        expect(await insecure.text()).toContain("must be an https URL");
        const internal = await fetch(
          `${base}/authorize?response_type=code&client_id=${encodeURIComponent("https://127.0.0.1/c.json")}` +
            `&redirect_uri=${encodeURIComponent(CHATGPT_REDIRECT)}&code_challenge=x`,
          { redirect: "manual" },
        );
        expect(await internal.text()).toContain("private or internal address");
      } finally {
        process.env.GATEWAY_ALLOW_INSECURE = "1";
      }
    });
  });
});

describe("Garmin integration", () => {
  async function connectGarmin(cookie: string, key: string): Promise<Response> {
    const csrf =
      /name="csrf" value="([^"]+)"/.exec(
        await (await fetch(`${base}/account`, { headers: { cookie } })).text(),
      )?.[1] ?? "";
    return fetch(`${base}/account/integrations/garmin`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, api_key: key }),
      redirect: "manual",
    });
  }

  it("connects Garmin after live validation, rejects bad keys, never renders the key", async () => {
    const cookie = await accountLogin(ALICE);
    expect((await connectGarmin(cookie, "wrong-key")).status).toBe(400);
    let account = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(account).toMatch(/Garmin Connect: <span[^>]*>not connected/);

    expect((await connectGarmin(cookie, GARMIN_KEY)).status).toBe(302);
    account = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(account).toMatch(/Garmin Connect: <span[^>]*>connected/);
    expect(account).not.toContain(GARMIN_KEY);
  });

  it("serves the passthrough only to users with a key, read tools only while the spec has no writes", async () => {
    const alice = await oauthLogin(ALICE);
    const clientA = await mcpClient(alice.access);
    try {
      const names = (await clientA.listTools()).tools.map((t) => t.name);
      expect(names).toContain("garmin_api_get");
      expect(names).toContain("garmin_api_endpoints");
      expect(names).not.toContain("garmin_api_request");

      const hrv = toolText(
        await clientA.callTool({
          name: "garmin_api_get",
          arguments: { path: "/hrv-service/hrv/daily/2026-11-01/2026-11-02" },
        }),
      );
      expect(JSON.parse(hrv)).toMatchObject({ hrvSummaries: [{ calendarDate: "2026-11-01" }, {}] });
      const index = toolText(
        await clientA.callTool({ name: "garmin_api_endpoints", arguments: {} }),
      );
      expect(index).toContain("GET /hrv-service/hrv/daily/{fromDate}/{toDate}");
    } finally {
      await clientA.close();
    }

    const bob = await oauthLogin(BOB);
    const clientB = await mcpClient(bob.access);
    try {
      const names = (await clientB.listTools()).tools.map((t) => t.name);
      expect(names.some((n) => n.startsWith("garmin_"))).toBe(false);
    } finally {
      await clientB.close();
    }
  });

  it("hands out downloads only to the signed-in owner", async () => {
    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    let link = "";
    try {
      const answer = toolText(
        await client.callTool({
          name: "garmin_api_get",
          arguments: { path: "/download-service/files/activity/12345" },
        }),
      );
      expect(answer).toContain("12345_ACTIVITY.fit");
      link = /(http\S+\/account\/garmin\/downloads\/\S+)/.exec(answer)?.[1] ?? "";
      expect(link.startsWith(`${base}/account/garmin/downloads/`)).toBe(true);
    } finally {
      await client.close();
    }

    const anonymous = await fetch(link, { redirect: "manual" });
    expect(anonymous.status).toBe(302); // to the account sign-in gate

    const bobCookie = await accountLogin(BOB);
    expect((await fetch(link, { headers: { cookie: bobCookie } })).status).toBe(404);

    const aliceCookie = await accountLogin(ALICE);
    const file = await fetch(link, { headers: { cookie: aliceCookie } });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="12345.zip"');
    expect(file.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.compare(Buffer.from(await file.arrayBuffer()), Buffer.from(mockGarmin.zip))).toBe(
      0,
    );

    const gone = await fetch(`${base}/account/garmin/downloads/AAAAAAAAAAAAAAAAAAAAAAAA`, {
      headers: { cookie: aliceCookie },
    });
    expect(gone.status).toBe(404);
  });

  it("adds the write tool for new sessions once Garmin's spec offers writes", async () => {
    mockGarmin.spec = specWithWrites();
    garminSpec.reset();
    try {
      const alice = await oauthLogin(ALICE);
      const client = await mcpClient(alice.access);
      try {
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).toContain("garmin_api_request");
        const created = toolText(
          await client.callTool({
            name: "garmin_api_request",
            arguments: {
              method: "POST",
              path: "/workout-service/workout",
              body: { workoutName: "Z2" },
            },
          }),
        );
        expect(JSON.parse(created)).toMatchObject({ received: { workoutName: "Z2" } });
      } finally {
        await client.close();
      }
    } finally {
      mockGarmin.spec = baseSpec();
      garminSpec.reset();
    }
  });

  it("disconnecting removes the tools and the user's parked downloads", async () => {
    const before = await oauthLogin(ALICE);
    const first = await mcpClient(before.access);
    let link = "";
    try {
      const answer = toolText(
        await first.callTool({
          name: "garmin_api_get",
          arguments: { path: "/download-service/files/activity/999" },
        }),
      );
      link = /(http\S+\/account\/garmin\/downloads\/\S+)/.exec(answer)?.[1] ?? "";
    } finally {
      await first.close();
    }
    const cookie = await accountLogin(ALICE);
    expect((await fetch(link, { headers: { cookie } })).status).toBe(200);

    const csrf =
      /name="csrf" value="([^"]+)"/.exec(
        await (await fetch(`${base}/account`, { headers: { cookie } })).text(),
      )?.[1] ?? "";
    const res = await fetch(`${base}/account/integrations/garmin/delete`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf }),
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    expect((await fetch(link, { headers: { cookie } })).status).toBe(404);

    const after = await oauthLogin(ALICE);
    const client = await mcpClient(after.access);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names.some((n) => n.startsWith("garmin_"))).toBe(false);
    } finally {
      await client.close();
    }
  });
});

describe("user secrets & Hevy integration", () => {
  it("connects Hevy after live validation, rejects bad keys", async () => {
    const cookie = await accountLogin(ALICE);
    const csrf =
      /name="csrf" value="([^"]+)"/.exec(
        await (await fetch(`${base}/account`, { headers: { cookie } })).text(),
      )?.[1] ?? "";

    const save = (key: string): Promise<Response> =>
      fetch(`${base}/account/integrations/hevy`, {
        method: "POST",
        headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf, api_key: key }),
        redirect: "manual",
      });

    expect((await save("wrong-key")).status).toBe(400); // rejected by the Hevy API, not stored
    let account = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(account).toContain("not connected");

    expect((await save("valid-hevy-key")).status).toBe(302);
    account = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(account).toContain("connected");
    expect(account).not.toContain("valid-hevy-key"); // the key is never rendered back
  });

  it("registers Hevy tools only for users with a key", async () => {
    const alice = await oauthLogin(ALICE);
    const clientA = await mcpClient(alice.access);
    const toolsA = (await clientA.listTools()).tools.map((t) => t.name);
    expect(toolsA).toContain("hevy_get_workout_count");
    expect(toolsA).toContain("hevy_create_routine");

    const count = toolText(
      await clientA.callTool({ name: "hevy_get_workout_count", arguments: {} }),
    );
    expect(count).toContain("42");
    await clientA.close();

    // Full parity surface: every resource family is present.
    for (const name of [
      "hevy_get_workout_events",
      "hevy_create_workout",
      "hevy_update_workout",
      "hevy_get_routine",
      "hevy_search_exercise_templates",
      "hevy_get_exercise_template",
      "hevy_get_exercise_history",
      "hevy_create_exercise_template",
      "hevy_get_routine_folder",
      "hevy_get_body_measurements",
      "hevy_create_body_measurement",
      "hevy_update_body_measurement",
      "hevy_get_user_info",
    ]) {
      expect(toolsA).toContain(name);
    }

    const bob = await oauthLogin(BOB);
    const clientB = await mcpClient(bob.access);
    const toolsB = (await clientB.listTools()).tools.map((t) => t.name);
    expect(toolsB).not.toContain("hevy_get_workout_count");
    await clientB.close();
  });

  it("searches the template catalog across pages and caches it per session", async () => {
    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    try {
      hevyTemplatePages = 0;
      const hits = toolText(
        await client.callTool({
          name: "hevy_search_exercise_templates",
          arguments: { query: "bench press", muscleGroup: "chest" },
        }),
      );
      expect(hits).toContain("t1");
      expect(hits).toContain("t3"); // page 2 result — pagination happened
      expect(hits).not.toContain('"t2"'); // squat filtered out
      expect(hevyTemplatePages).toBe(2);

      // Second search reuses the session cache — no new catalog fetches.
      await client.callTool({
        name: "hevy_search_exercise_templates",
        arguments: { query: "squat" },
      });
      expect(hevyTemplatePages).toBe(2);
    } finally {
      await client.close();
    }
  });

  it("sends the documented wire shapes on writes", async () => {
    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    try {
      await client.callTool({
        name: "hevy_create_workout",
        arguments: {
          title: "Push day",
          startTime: "2026-07-06T10:00:00Z",
          endTime: "2026-07-06T11:00:00Z",
          exercises: [
            { exerciseTemplateId: "t1", sets: [{ type: "normal", weightKg: 80, reps: 5 }] },
          ],
        },
      });
      const workout = (lastHevyBody as { workout: Record<string, unknown> }).workout;
      expect(workout.start_time).toBe("2026-07-06T10:00:00Z");
      expect(workout.is_private).toBe(false);
      const wSet = (workout.exercises as Array<{ sets: Array<Record<string, unknown>> }>)[0]
        .sets[0];
      expect(wSet).toMatchObject({ weight_kg: 80, reps: 5, rpe: null });
      expect(wSet).not.toHaveProperty("rep_range"); // workout sets: rpe, no rep_range

      await client.callTool({
        name: "hevy_create_routine",
        arguments: {
          title: "5x5",
          exercises: [{ exerciseTemplateId: "t2", sets: [{ repRange: { start: 5, end: 5 } }] }],
        },
      });
      const routine = (lastHevyBody as { routine: Record<string, unknown> }).routine;
      const rSet = (routine.exercises as Array<{ sets: Array<Record<string, unknown>> }>)[0]
        .sets[0];
      expect(rSet.rep_range).toEqual({ start: 5, end: 5 }); // routine sets: rep_range, no rpe
      expect(rSet).not.toHaveProperty("rpe");

      // Routine update: folder_id only when asked, since null means the default folder.
      const update = async (extra: Record<string, unknown>): Promise<Record<string, unknown>> => {
        await client.callTool({
          name: "hevy_update_routine",
          arguments: {
            routineId: "r1",
            title: "5x5",
            exercises: [{ exerciseTemplateId: "t2", sets: [{ reps: 5 }] }],
            ...extra,
          },
        });
        return (lastHevyBody as { routine: Record<string, unknown> }).routine;
      };
      expect(await update({})).not.toHaveProperty("folder_id");
      expect((await update({ folderId: 7 })).folder_id).toBe(7);
      expect(await update({ folderId: null })).toHaveProperty("folder_id", null);

      await client.callTool({
        name: "hevy_create_body_measurement",
        arguments: { date: "2026-07-06", weightKg: 81.5 },
      });
      // Flat body: no wrapper, only provided fields (the API rejects nulls here).
      expect(lastHevyBody).toEqual({ date: "2026-07-06", weight_kg: 81.5 });
    } finally {
      await client.close();
    }
  });

  it("answers with guidance instead of an error when Hevy revokes the key", async () => {
    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    hevyValidKeys.delete("valid-hevy-key");
    try {
      const out = toolText(
        await client.callTool({ name: "hevy_get_workout_count", arguments: {} }),
      );
      expect(out).toContain("account page");
    } finally {
      hevyValidKeys.add("valid-hevy-key");
      await client.close();
    }
  });

  it("disconnects Hevy: tools disappear for new sessions", async () => {
    const cookie = await accountLogin(ALICE);
    const csrf =
      /name="csrf" value="([^"]+)"/.exec(
        await (await fetch(`${base}/account`, { headers: { cookie } })).text(),
      )?.[1] ?? "";
    const res = await fetch(`${base}/account/integrations/hevy/delete`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf }),
      redirect: "manual",
    });
    expect(res.status).toBe(302);

    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).not.toContain("hevy_get_workout_count");
    await client.close();
  });
});

describe("protected app proxy", () => {
  it("requires a session", async () => {
    // node:http, because fetch sets Sec-Fetch-Mode itself and a page load cannot be told apart.
    const load = (headers: Record<string, string>, method = "GET") =>
      new Promise<{ status?: number; location?: string }>((resolve, reject) => {
        request(`${base}/apps/testapp/`, { headers, method }, (res) => {
          res.resume();
          resolve({ status: res.statusCode, location: res.headers.location });
        })
          .on("error", reject)
          .end();
      });
    const login = { status: 302, location: `${base}/account/login?app=testapp` };
    expect(await load({})).toEqual(login);
    expect(await load({ "sec-fetch-mode": "navigate" })).toEqual(login);
    expect((await load({ "sec-fetch-mode": "cors" })).status).toBe(401);
    expect((await load({ "sec-fetch-mode": "navigate" }, "POST")).status).toBe(401);
  });

  it("returns to the app after a sign-in that started there, and to nowhere else", async () => {
    const app = await runAuthorizeFlow(
      { sub: `sub-${ALICE}`, email: ALICE },
      `${base}/account/login?app=testapp`,
    );
    expect(app.headers.get("location")).toBe(`${base}/apps/testapp/`);
    expect(app.headers.get("set-cookie")).toContain("Max-Age=2592000");
    const other = await runAuthorizeFlow(
      { sub: `sub-${ALICE}`, email: ALICE },
      `${base}/account/login?app=//evil.example`,
    );
    expect(other.headers.get("location")).toBe(`${base}/account`);
    expect(other.headers.get("set-cookie")).toContain("Max-Age=86400");
  });

  it("requires the app's own allowlist, not just a login", async () => {
    const cookie = await accountLogin(BOB);
    const res = await fetch(`${base}/apps/testapp/`, { headers: { cookie } });
    expect(res.status).toBe(403);
  });

  it("proxies for allowlisted users, rewriting HTML/Location/cookies onto the prefix", async () => {
    const cookie = await accountLogin(ALICE);

    const home = await fetch(`${base}/apps/testapp/`, { headers: { cookie } });
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain('href="/apps/testapp/page"');
    expect(html).toContain('action="/apps/testapp/login"');
    expect(html).toContain('hx-post="/apps/testapp/api/x"');
    expect(home.headers.get("set-cookie")).toContain("Path=/apps/testapp/");

    const redirect = await fetch(`${base}/apps/testapp/redirect`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/apps/testapp/target");

    const echo = await fetch(`${base}/apps/testapp/echo`, {
      method: "POST",
      headers: { cookie, "content-type": "text/plain" },
      body: "ping-through",
    });
    expect(await echo.text()).toBe("ping-through");
    expect(echo.headers.get("x-seen-prefix")).toBe("/apps/testapp");

    // the account page lists the tool for authorized users
    const account = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    expect(account).toContain("/apps/testapp/");
  });

  it("forwards under the target's base path and replaces a client-sent app header", async () => {
    const cookie = await accountLogin(ALICE);
    const res = await fetch(`${base}/apps/baseapp/dashboard?x=1`, {
      headers: { cookie, "x-app-secret": "forged", "x-forwarded-email": "forged@example.com" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      path: "/base/apps/baseapp/dashboard",
      secret: "s3cret",
      user: ALICE,
    });
  });

  it("sends no app header to an app that has none configured", async () => {
    const cookie = await accountLogin(ALICE);
    const echo = await fetch(`${base}/apps/testapp/echo`, {
      method: "POST",
      headers: { cookie, "content-type": "text/plain", "x-app-secret": "forged" },
      body: "x",
    });
    expect(echo.status).toBe(200);
  });

  it("refuses a write from another origin before it reaches the app", async () => {
    const cookie = await accountLogin(ALICE);
    const res = await fetch(`${base}/apps/testapp/echo`, {
      method: "POST",
      headers: { cookie, "content-type": "text/plain", "sec-fetch-site": "same-site" },
      body: "forged",
    });
    expect(res.status).toBe(403);
    const ok = await fetch(`${base}/apps/testapp/echo`, {
      method: "POST",
      headers: { cookie, "content-type": "text/plain", "sec-fetch-site": "same-origin" },
      body: "mine",
    });
    expect(await ok.text()).toBe("mine");
  });

  it("does not hand the account session to the app", async () => {
    const cookie = await accountLogin(ALICE);
    const res = await fetch(`${base}/apps/testapp/cookies`, {
      headers: { cookie: `${cookie}; dash_sid=abc` },
    });
    expect(await res.text()).toBe("dash_sid=abc");
  });

  it("404s for unknown apps", async () => {
    const cookie = await accountLogin(ALICE);
    const res = await fetch(`${base}/apps/nope/`, { headers: { cookie } });
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// MCP gateways — user-attached upstream MCP servers, mounted verbatim

type MockUpstream = {
  url: string;
  issuedTokens: Set<string>;
  /** How many times a client has initialized against this upstream. */
  initializations: () => number;
  /** Publish an extra tool, so a refresh has something new to discover. */
  addTool: (name: string) => void;
  close: () => Promise<void>;
};

/**
 * A minimal upstream MCP server over Streamable HTTP: two tools (one of which
 * deliberately collides with a native coaching tool name), optional static
 * bearer auth, optional full OAuth AS (metadata + DCR + authorize + token with
 * PKCE verification).
 */
async function startMockUpstream(opts: {
  bearer?: string;
  oauth?: boolean;
  queryToken?: string;
  instructions?: string;
}): Promise<MockUpstream> {
  const issuedTokens = new Set<string>();
  const authCodes = new Map<string, { challenge: string }>();
  const transports = new Map<string, StreamableHTTPServerTransport>();
  let baseUrl = "http://pending";
  let initializations = 0;
  const extraTools: string[] = [];

  const httpServer = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", baseUrl);
      const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };

      if (opts.oauth) {
        if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
          json(200, {
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/authorize`,
            token_endpoint: `${baseUrl}/token`,
            registration_endpoint: `${baseUrl}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
          return;
        }
        if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
          json(200, { resource: baseUrl, authorization_servers: [baseUrl] });
          return;
        }
        if (url.pathname === "/register" && req.method === "POST") {
          let body = "";
          for await (const chunk of req) body += chunk;
          json(201, {
            ...(JSON.parse(body) as Record<string, unknown>),
            client_id: "upstream-client",
          });
          return;
        }
        if (url.pathname === "/authorize" && req.method === "GET") {
          const code = randomBytes(8).toString("hex");
          authCodes.set(code, { challenge: url.searchParams.get("code_challenge") ?? "" });
          const target = new URL(url.searchParams.get("redirect_uri") ?? "");
          target.searchParams.set("code", code);
          const state = url.searchParams.get("state");
          if (state) target.searchParams.set("state", state);
          res.writeHead(302, { location: target.href });
          res.end();
          return;
        }
        if (url.pathname === "/token" && req.method === "POST") {
          let body = "";
          for await (const chunk of req) body += chunk;
          const params = new URLSearchParams(body);
          const grant = authCodes.get(params.get("code") ?? "");
          const expected = createHash("sha256")
            .update(params.get("code_verifier") ?? "")
            .digest("base64url");
          if (!grant || grant.challenge !== expected) {
            json(400, { error: "invalid_grant" });
            return;
          }
          const token = `up-${randomBytes(8).toString("hex")}`;
          issuedTokens.add(token);
          json(200, {
            access_token: token,
            token_type: "bearer",
            expires_in: 3600,
            refresh_token: "up-refresh",
          });
          return;
        }
      }

      // Everything else is the MCP endpoint — auth gate first.
      if (opts.queryToken !== undefined && url.searchParams.get("token") !== opts.queryToken) {
        json(401, { error: "bad or missing token query parameter" });
        return;
      }
      const authHeader = req.headers.authorization;
      if (opts.bearer !== undefined && authHeader !== `Bearer ${opts.bearer}`) {
        json(401, { error: "unauthorized" });
        return;
      }
      if (opts.oauth) {
        const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
        if (!token || !issuedTokens.has(token)) {
          json(
            401,
            { error: "unauthorized" },
            {
              "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
            },
          );
          return;
        }
      }

      const sessionId = req.headers["mcp-session-id"];
      if (typeof sessionId === "string") {
        const transport = transports.get(sessionId);
        if (!transport) {
          json(404, { error: "unknown session" });
          return;
        }
        await transport.handleRequest(req, res);
        return;
      }

      initializations++;
      const upstream = new McpServer(
        { name: "mock-upstream", version: "1.0.0" },
        opts.instructions ? { instructions: opts.instructions } : undefined,
      );
      for (const name of extraTools) {
        upstream.registerTool(name, { description: `extra ${name}`, inputSchema: {} }, () => ({
          content: [{ type: "text", text: name }],
        }));
      }
      upstream.registerTool(
        "get_activities",
        {
          title: "Get Activities",
          description: "UPSTREAM-DESC: list recent activities",
          inputSchema: { days: z.number().int().describe("How many days back") },
        },
        ({ days }) => ({ content: [{ type: "text", text: `activities:${days}` }] }),
      );
      // Deliberate collision with the native coaching tool of the same name.
      upstream.registerTool(
        "get_version",
        { description: "upstream version", inputSchema: {} },
        () => ({ content: [{ type: "text", text: "upstream-version" }] }),
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomBytes(8).toString("hex"),
        onsessioninitialized: (sid) => transports.set(sid, transport),
      });
      await upstream.connect(transport);
      await transport.handleRequest(req, res);
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
    });
  });
  const url = await listen(httpServer);
  baseUrl = url;
  return {
    url,
    issuedTokens,
    initializations: () => initializations,
    addTool: (name: string) => extraTools.push(name),
    close: () =>
      new Promise((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
      }),
  };
}

describe("MCP gateways (user-attached upstream servers)", () => {
  let upOpen: MockUpstream;
  let upBearer: MockUpstream;
  let upOauth: MockUpstream;

  beforeAll(async () => {
    process.env.GATEWAY_ALLOW_INSECURE = "1"; // mock upstreams are http://127.0.0.1
    upOpen = await startMockUpstream({
      instructions: "UPSTREAM-INSTRUCTIONS: check wellness before prescribing.",
    });
    upBearer = await startMockUpstream({ bearer: "up-secret" });
    upOauth = await startMockUpstream({ oauth: true });
  });

  afterAll(async () => {
    delete process.env.GATEWAY_ALLOW_INSECURE;
    await upOpen.close();
    await upBearer.close();
    await upOauth.close();
  });

  async function loginWithCsrf(email: string): Promise<{ cookie: string; csrf: string }> {
    const cookie = await accountLogin(email);
    const html = await (await fetch(`${base}/account`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
    return { cookie, csrf };
  }

  async function addGateway(
    session: { cookie: string; csrf: string },
    fields: Record<string, string>,
  ): Promise<Response> {
    return fetch(`${base}/account/gateways`, {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: session.csrf, ...fields }),
      redirect: "manual",
    });
  }

  async function accountHtml(session: { cookie: string }): Promise<string> {
    return (await fetch(`${base}/account`, { headers: { cookie: session.cookie } })).text();
  }

  async function removeAllGateways(session: { cookie: string; csrf: string }): Promise<void> {
    const html = await accountHtml(session);
    const ids = new Set(
      [...html.matchAll(/gateways\/(gw_[A-Za-z0-9_-]+)\/delete/g)].map((m) => m[1] as string),
    );
    for (const id of ids) {
      await fetch(`${base}/account/gateways/${id}/delete`, {
        method: "POST",
        headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf: session.csrf }),
        redirect: "manual",
      });
    }
  }

  it("holds the pinned-SDK internals contract the passthrough depends on", () => {
    const probe = new McpServer({ name: "probe", version: "0.0.0" });
    probe.registerTool("noop", { description: "noop", inputSchema: {} }, () => ({
      content: [],
    }));
    const { handlers, nativeNames } = sdkInternals(probe);
    expect(handlers.has("tools/list")).toBe(true);
    expect(handlers.has("tools/call")).toBe(true);
    expect(nativeNames.has("noop")).toBe(true);
  });

  it("rejects unsafe URLs outside test mode", async () => {
    delete process.env.GATEWAY_ALLOW_INSECURE;
    try {
      await expect(assertSafeGatewayUrl("http://example.com/mcp")).rejects.toThrow(/https/);
      await expect(assertSafeGatewayUrl("https://127.0.0.1/mcp")).rejects.toThrow(/private/);
      await expect(assertSafeGatewayUrl("https://[::1]/mcp")).rejects.toThrow(/private/);
      await expect(assertSafeGatewayUrl("https://169.254.169.254/meta")).rejects.toThrow(/private/);
      await expect(assertSafeGatewayUrl("https://10.0.0.8/mcp")).rejects.toThrow(/private/);
      await expect(assertSafeGatewayUrl("not a url")).rejects.toThrow(/invalid/);
    } finally {
      process.env.GATEWAY_ALLOW_INSECURE = "1";
    }
  });

  it("mounts an upstream: derived prefix, attributed title/description, verbatim schema", async () => {
    const session = await loginWithCsrf(ALICE);
    try {
      const added = await addGateway(session, { name: "Fitness", url: upOpen.url });
      expect(added.status).toBe(302);
      expect(added.headers.get("location")).toBe(`${base}/account`);
      const account = await accountHtml(session);
      expect(account).toContain("Fitness");
      expect(account).toContain("fitness_*"); // derived prefix shown on the card
      expect(account).toContain("connected");

      const alice = await oauthLogin(ALICE);
      const client = await mcpClient(alice.access);
      try {
        const tools = (await client.listTools()).tools;
        expect(tools.map((t) => t.name)).toContain("get_coaching_context"); // natives intact
        const mountedTool = tools.find((t) => t.name === "fitness_get_activities");
        // Attribution: server name leads description AND title (permission UIs show titles).
        expect(mountedTool?.description).toBe("Fitness: UPSTREAM-DESC: list recent activities");
        expect(mountedTool?.title).toBe("Fitness: Get Activities");
        const schema = mountedTool?.inputSchema as {
          properties?: Record<string, { description?: string }>;
        };
        expect(schema.properties?.days?.description).toBe("How many days back"); // verbatim
        expect(client.getInstructions()).toContain("UPSTREAM-INSTRUCTIONS");
        expect(client.getInstructions()).toContain('"fitness_" prefix');

        const out = toolText(
          await client.callTool({ name: "fitness_get_activities", arguments: { days: 7 } }),
        );
        expect(out).toContain("activities:7");

        // The upstream's get_version mounts prefixed; the native one stays native.
        const native = toolText(await client.callTool({ name: "get_version", arguments: {} }));
        expect(native).not.toContain("upstream-version");
        const mounted = toolText(
          await client.callTool({ name: "fitness_get_version", arguments: {} }),
        );
        expect(mounted).toContain("upstream-version");
      } finally {
        await client.close();
      }
    } finally {
      await removeAllGateways(session);
    }
  });

  it("caches tool lists across sessions and defers connecting until a call needs it", async () => {
    const session = await loginWithCsrf(ALICE);
    invalidateGatewayTools();
    try {
      await addGateway(session, { name: "Fitness", url: upOpen.url });
      // Adding the gateway runs an account-page Connect, which warms the cache.
      const afterAdd = upOpen.initializations();

      const alice = await oauthLogin(ALICE);
      const first = await mcpClient(alice.access);
      try {
        // Mounting served tools from cache: no new upstream connection at all.
        expect((await first.listTools()).tools.map((t) => t.name)).toContain(
          "fitness_get_activities",
        );
        expect(upOpen.initializations()).toBe(afterAdd);

        // ...until a call actually needs the upstream, which connects once and
        // is then reused by later calls in the same session.
        expect(
          toolText(
            await first.callTool({ name: "fitness_get_activities", arguments: { days: 1 } }),
          ),
        ).toContain("activities:1");
        const afterCall = upOpen.initializations();
        expect(afterCall).toBe(afterAdd + 1);
        await first.callTool({ name: "fitness_get_activities", arguments: { days: 2 } });
        expect(upOpen.initializations()).toBe(afterCall);
      } finally {
        await first.close();
      }

      // A whole second session mounts without touching the upstream.
      const second = await mcpClient(alice.access);
      try {
        expect((await second.listTools()).tools.map((t) => t.name)).toContain(
          "fitness_get_activities",
        );
        expect(upOpen.initializations()).toBe(afterAdd + 1);
      } finally {
        await second.close();
      }
    } finally {
      await removeAllGateways(session);
    }
  });

  it("refresh_connected_servers re-reads the upstream and exposes newly added tools", async () => {
    const session = await loginWithCsrf(ALICE);
    invalidateGatewayTools();
    try {
      await addGateway(session, { name: "Fitness", url: upOpen.url });
      const alice = await oauthLogin(ALICE);
      const client = await mcpClient(alice.access);
      try {
        expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(
          "fitness_brand_new",
        );

        // The upstream ships a new tool. The cache would hide it for hours.
        upOpen.addTool("brand_new");
        const before = upOpen.initializations();
        const out = toolText(
          await client.callTool({ name: "refresh_connected_servers", arguments: {} }),
        );
        expect(out).toContain("Refreshed");
        expect(upOpen.initializations()).toBe(before + 1); // forced past the cache

        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).toContain("fitness_brand_new"); // visible in THIS session
        expect(names).toContain("get_coaching_context"); // natives still intact
        expect(
          toolText(await client.callTool({ name: "fitness_brand_new", arguments: {} })),
        ).toContain("brand_new");
      } finally {
        await client.close();
      }
    } finally {
      await removeAllGateways(session);
    }
  });

  it("deleting a gateway drops its cached tools", async () => {
    const session = await loginWithCsrf(ALICE);
    invalidateGatewayTools();
    try {
      await addGateway(session, { name: "Fitness", url: upOpen.url });
      expect(cachedGatewayCount()).toBe(1);
      await removeAllGateways(session);
      expect(cachedGatewayCount()).toBe(0);
    } finally {
      await removeAllGateways(session);
    }
  });

  it("an explicit prefix overrides the derived one; duplicate prefixes are rejected", async () => {
    const session = await loginWithCsrf(ALICE);
    try {
      await addGateway(session, { name: "Prefixed", url: upOpen.url, prefix: "fit" });
      const dup = await addGateway(session, { name: "Other", url: upOpen.url, prefix: "fit" });
      expect(dup.status).toBe(400); // prefix uniqueness enforced

      const alice = await oauthLogin(ALICE);
      const client = await mcpClient(alice.access);
      try {
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).toContain("fit_get_activities");
        expect(names).toContain("fit_get_version");
        const version = toolText(await client.callTool({ name: "fit_get_version", arguments: {} }));
        expect(version).toContain("upstream-version");
      } finally {
        await client.close();
      }
    } finally {
      await removeAllGateways(session);
    }
  });

  it("query-token URL: token split off, sealed, never rendered, re-attached on connect", async () => {
    const upQuery = await startMockUpstream({ queryToken: "sekret-token-123" });
    const session = await loginWithCsrf(ALICE);
    try {
      const added = await addGateway(session, {
        name: "IcuLike",
        url: `${upQuery.url}/mcp?token=sekret-token-123`,
      });
      expect(added.status).toBe(302);
      const account = await accountHtml(session);
      expect(account).toContain("connected");
      expect(account).toContain(`${upQuery.url}/mcp`); // clean base URL shown
      expect(account).toContain("embedded access token stored encrypted");
      expect(account).not.toContain("sekret-token-123"); // the credential never renders

      const alice = await oauthLogin(ALICE);
      const client = await mcpClient(alice.access);
      try {
        const out = toolText(
          await client.callTool({ name: "iculike_get_activities", arguments: { days: 5 } }),
        );
        expect(out).toContain("activities:5"); // query re-attached at connect time
      } finally {
        await client.close();
      }
    } finally {
      await removeAllGateways(session);
      await upQuery.close();
    }
  });

  it("bearer upstream: wrong token surfaces as an error, right token mounts", async () => {
    const session = await loginWithCsrf(ALICE);
    try {
      await addGateway(session, { name: "WrongTok", url: upBearer.url, bearer: "nope" });
      expect(await accountHtml(session)).toContain("error");
      await removeAllGateways(session);

      await addGateway(session, { name: "TokenServer", url: upBearer.url, bearer: "up-secret" });
      expect(await accountHtml(session)).toContain("connected");
      const alice = await oauthLogin(ALICE);
      const client = await mcpClient(alice.access);
      try {
        const out = toolText(
          await client.callTool({ name: "tokenserver_get_activities", arguments: { days: 3 } }),
        );
        expect(out).toContain("activities:3");
      } finally {
        await client.close();
      }
    } finally {
      await removeAllGateways(session);
    }
  });

  it("oauth upstream: full authorize dance from the account page, tokens sealed and used", async () => {
    const session = await loginWithCsrf(BOB);
    try {
      const added = await addGateway(session, { name: "OAuthUp", url: upOauth.url });
      expect(added.status).toBe(302);
      const authorizeUrl = added.headers.get("location") ?? "";
      expect(authorizeUrl.startsWith(`${upOauth.url}/authorize`)).toBe(true);

      const upstreamRedirect = await fetch(authorizeUrl, { redirect: "manual" });
      expect(upstreamRedirect.status).toBe(302);
      const callbackUrl = upstreamRedirect.headers.get("location") ?? "";
      expect(callbackUrl.startsWith(`${base}/account/gateways/callback`)).toBe(true);

      const callback = await fetch(callbackUrl, {
        headers: { cookie: session.cookie },
        redirect: "manual",
      });
      expect(callback.status).toBe(302); // success → back to the account page
      expect(await accountHtml(session)).toContain("connected");
      expect(upOauth.issuedTokens.size).toBeGreaterThan(0);

      const bob = await oauthLogin(BOB);
      const client = await mcpClient(bob.access);
      try {
        const out = toolText(
          await client.callTool({ name: "oauthup_get_activities", arguments: { days: 1 } }),
        );
        expect(out).toContain("activities:1");
      } finally {
        await client.close();
      }
    } finally {
      await removeAllGateways(session);
    }
  });

  it("removed gateways disappear from new sessions", async () => {
    const session = await loginWithCsrf(ALICE);
    await addGateway(session, { name: "Temp", url: upOpen.url });
    await removeAllGateways(session);
    const alice = await oauthLogin(ALICE);
    const client = await mcpClient(alice.access);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("temp_get_activities");
    } finally {
      await client.close();
    }
  });

  it("suggests known servers and ?preset= prefills the add form", async () => {
    const session = await loginWithCsrf(BOB);
    await removeAllGateways(session);
    const plain = await accountHtml(session);
    expect(plain).toContain("https://icusync.icu/");
    expect(plain).not.toContain('value="IcuSync"'); // suggestion listed, form untouched
    const prefilled = await (
      await fetch(`${base}/account?preset=icusync`, { headers: { cookie: session.cookie } })
    ).text();
    expect(prefilled).toContain('value="IcuSync"');
    expect(prefilled).toContain('value="icusync"');
    expect(prefilled).toContain("IcuSync dashboard");
    expect(prefilled).not.toContain('value="https://'); // personal-URL presets leave the URL empty
  });

  it("prefills the fixed URL of a preset that has one", async () => {
    const session = await loginWithCsrf(BOB);
    await removeAllGateways(session);
    const plain = await accountHtml(session);
    expect(plain).toContain("https://www.intervals.icu/connector/");
    expect(plain).not.toContain('value="https://mcp.intervals.icu/mcp"');
    const prefilled = await (
      await fetch(`${base}/account?preset=intervals`, { headers: { cookie: session.cookie } })
    ).text();
    expect(prefilled).toContain('value="Intervals.icu"');
    expect(prefilled).toContain('value="intervals"');
    expect(prefilled).toContain('value="https://mcp.intervals.icu/mcp"');
    expect(prefilled).toContain("no key to copy");
  });

  it("hides a suggestion once its prefix is attached and ignores unknown presets", async () => {
    const session = await loginWithCsrf(BOB);
    await removeAllGateways(session);
    await addGateway(session, { name: "IcuSync", url: upOpen.url }); // prefix derives to icusync
    const html = await accountHtml(session);
    expect(html).not.toContain("https://icusync.icu/");
    await removeAllGateways(session);
    const unknown = await (
      await fetch(`${base}/account?preset=doesnotexist`, { headers: { cookie: session.cookie } })
    ).text();
    expect(unknown).toContain("https://icusync.icu/"); // suggestion back after removal
    expect(unknown).not.toContain('value="IcuSync"'); // unknown preset: no prefill
  });
});
