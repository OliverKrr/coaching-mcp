import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServeContext } from "../context.js";
import { htmlEscape, parseParams, readBody, redirect, sendHtml, sendJson } from "../http-util.js";
import { resolveLogin } from "../membership.js";
import { page } from "../web/layout.js";
import { emailText } from "../web/ui.js";
import { isMetadataClientId, resolveMetadataClient } from "./cimd.js";
import {
  consumeAuthCode,
  consumePendingAuth,
  createAuthCode,
  createPendingAuth,
  createTelegramLinkToken,
  createWebSession,
  getClient,
  getClientRedirectUris,
  getUser,
  hasLiveClientToken,
  issueTokens,
  lookupAccessToken,
  registerClient,
  rotateRefreshToken,
} from "./db.js";
import { redirectTarget, redirectUriProblem } from "./redirect-uri.js";

/**
 * Built-in OAuth 2.1 authorization server, federating the human login to an
 * OIDC identity provider. The endpoint surface (RFC 8414 metadata, RFC 7591
 * dynamic client registration, authorization_code + PKCE S256, refresh
 * rotation) is what MCP connector clients negotiate; the only human-visible
 * step is the IdP's own login page, gated by the operator's email allowlist.
 */

type PendingClient = {
  clientId: string;
  redirectUri: string;
  clientState: string;
  codeChallenge: string;
};

type PendingAuth = {
  purpose: "oauth" | "account";
  nonce: string;
  verifier: string;
  client?: PendingClient;
  app?: string;
};

/** A signed-in user's open consent question; the ticket is its pending_auth key. */
type PendingConsent = { purpose: "consent"; userId: string; client: PendingClient };

function oidcRedirectUri(ctx: ServeContext): string {
  return `${ctx.cfg.publicUrl}/oidc/callback`;
}

/** RFC 9207 `iss` for authorization responses: exactly the advertised issuer. */
function issParam(ctx: ServeContext): string {
  return `&iss=${encodeURIComponent(ctx.cfg.publicUrl)}`;
}

export function oauthMetadata(ctx: ServeContext): object {
  const base = ctx.cfg.publicUrl;
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [],
    // RFC 9207: every authorization response carries `iss`, so a client can
    // tell which server answered (ChatGPT then uses one stable redirect URI).
    authorization_response_iss_parameter_supported: true,
    // Clients may use an https URL serving their metadata as client_id
    // instead of registering (src/auth/cimd.ts).
    client_id_metadata_document_supported: true,
  };
}

export function protectedResourceMetadata(ctx: ServeContext): object {
  return {
    resource: ctx.cfg.publicUrl,
    authorization_servers: [ctx.cfg.publicUrl],
  };
}

export async function handleRegister(
  ctx: ServeContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let redirectUris: string[];
  let meta: { clientName?: string; clientUri?: string };
  try {
    const body = JSON.parse(await readBody(req)) as {
      redirect_uris?: unknown;
      client_name?: unknown;
      client_uri?: unknown;
    };
    redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string")
      : [];
    const text = (v: unknown, max: number) =>
      typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
    meta = { clientName: text(body.client_name, 100), clientUri: text(body.client_uri, 300) };
  } catch {
    sendJson(res, 400, { error: "invalid_client_metadata" });
    return;
  }
  if (redirectUris.length === 0) {
    sendJson(res, 400, { error: "invalid_redirect_uri" });
    return;
  }
  for (const uri of redirectUris) {
    const problem = redirectUriProblem(uri);
    if (problem) {
      sendJson(res, 400, {
        error: "invalid_redirect_uri",
        error_description: `${uri.slice(0, 200)}: ${problem}`,
      });
      return;
    }
  }
  const clientId = registerClient(ctx.authDb, redirectUris, meta);
  sendJson(res, 201, {
    client_id: clientId,
    redirect_uris: redirectUris,
    ...(meta.clientName ? { client_name: meta.clientName } : {}),
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
}

/** OAuth authorize: validate the client request, then bounce to the IdP. */
export async function handleAuthorize(
  ctx: ServeContext,
  url: URL,
  res: ServerResponse,
): Promise<void> {
  const q = url.searchParams;
  const clientId = q.get("client_id") ?? "";
  const redirectUri = q.get("redirect_uri") ?? "";
  let registered: string[] | undefined;
  if (isMetadataClientId(clientId)) {
    const resolved = await resolveMetadataClient(ctx, clientId);
    if (typeof resolved === "string") {
      sendHtml(
        res,
        400,
        page(
          "Invalid client",
          `<h1>This app could not be connected</h1><p>Its client metadata was refused: ${htmlEscape(resolved)}.</p>`,
        ),
      );
      return;
    }
    registered = resolved.redirectUris;
  } else {
    registered = getClientRedirectUris(ctx.authDb, clientId);
  }
  // Never redirect to an unvalidated URI — client/redirect problems get a page.
  if (!registered || !registered.includes(redirectUri)) {
    sendHtml(
      res,
      400,
      page(
        "Invalid request",
        "<h1>Invalid client or redirect URI</h1><p>Re-add the connector in your MCP client to re-register it.</p>",
      ),
    );
    return;
  }
  const clientState = q.get("state") ?? "";
  const errorRedirect = (error: string): void => {
    const sep = redirectUri.includes("?") ? "&" : "?";
    const state = clientState ? `&state=${encodeURIComponent(clientState)}` : "";
    redirect(res, `${redirectUri}${sep}error=${error}${state}${issParam(ctx)}`);
  };
  const codeChallenge = q.get("code_challenge") ?? "";
  if (q.get("response_type") !== "code" || !codeChallenge) {
    errorRedirect("invalid_request");
    return;
  }
  if ((q.get("code_challenge_method") ?? "S256") !== "S256") {
    errorRedirect("invalid_request");
    return;
  }
  await startIdpLogin(ctx, res, {
    purpose: "oauth",
    client: { clientId, redirectUri, clientState, codeChallenge },
  });
}

/** Account-page login: same IdP flow, but the destination is a web session. */
/** `app`: the protected app (/apps/<app>/) to return to; without it the account page. */
export async function startAccountLogin(
  ctx: ServeContext,
  res: ServerResponse,
  app?: string,
): Promise<void> {
  await startIdpLogin(ctx, res, { purpose: "account", ...(app ? { app } : {}) });
}

async function startIdpLogin(
  ctx: ServeContext,
  res: ServerResponse,
  pending: Omit<PendingAuth, "nonce" | "verifier">,
): Promise<void> {
  const nonce = ctx.oidc.randomNonce();
  const pkce = await ctx.oidc.newPkce();
  const state = createPendingAuth(ctx.authDb, {
    ...pending,
    nonce,
    verifier: pkce.verifier,
  } satisfies PendingAuth);
  const idpUrl = await ctx.oidc.authorizationUrl({
    redirectUri: oidcRedirectUri(ctx),
    state,
    nonce,
    codeChallenge: pkce.challenge,
  });
  redirect(res, idpUrl);
}

export async function handleOidcCallback(
  ctx: ServeContext,
  url: URL,
  res: ServerResponse,
): Promise<void> {
  const state = url.searchParams.get("state") ?? "";
  const pending = consumePendingAuth<PendingAuth>(ctx.authDb, state);
  if (!pending) {
    sendHtml(
      res,
      400,
      page(
        "Login expired",
        "<h1>Login expired</h1><p>This sign-in link is no longer valid. Start again from your MCP client or the account page.</p>",
      ),
    );
    return;
  }

  // Rebuild the callback URL on the public base: the reverse proxy strips the
  // path prefix, but the IdP validated the full registered redirect URI.
  const callbackUrl = new URL(oidcRedirectUri(ctx));
  callbackUrl.search = url.search;

  let identity;
  try {
    identity = await ctx.oidc.exchangeCode(callbackUrl, {
      state,
      nonce: pending.nonce,
      codeVerifier: pending.verifier,
    });
  } catch (err) {
    ctx.log(`oidc callback rejected: ${err instanceof Error ? err.message : String(err)}`);
    sendHtml(
      res,
      400,
      page(
        "Login failed",
        "<h1>Login failed</h1><p>The identity provider response could not be verified. Please try again.</p>",
      ),
    );
    return;
  }

  const decision = resolveLogin(ctx, identity);
  if (decision.kind !== "active") {
    switch (decision.kind) {
      case "pending": {
        if (decision.created) ctx.notify.signupRequest(decision.user);
        ctx.log(
          `login pending for ${identity.email} (${decision.created ? "request created" : "still awaiting approval"})`,
        );
        sendHtml(res, 200, pendingPage(ctx, decision.user.id, identity.email, decision.created));
        return;
      }
      case "closed": {
        ctx.log(`login denied for ${identity.email} (registration closed)`);
        sendHtml(
          res,
          403,
          page(
            "Registration closed",
            `<h1>Registration is closed</h1>
<p>This server is not accepting new access requests right now. Try again later or contact the operator.</p>`,
          ),
        );
        return;
      }
      default: {
        // rejected/disabled/unverified — deliberately one indistinct page
        ctx.log(`login denied for ${identity.email}`);
        sendHtml(
          res,
          403,
          page(
            "Access not granted",
            `<h1>Access not granted</h1>
<p>You signed in as <strong>${emailText(identity.email)}</strong>, but this address does not have access to this server.</p>`,
          ),
        );
        return;
      }
    }
  }

  const user = decision.user;
  ctx.tenants.open(user.id); // first login provisions + seeds the coaching DB
  ctx.log(`login ok: ${user.email} (${user.id})`);

  if (pending.purpose === "account") {
    const ttl = pending.app ? ctx.cfg.appSessionTtlSec : 86400;
    const session = createWebSession(ctx.authDb, user.id, ttl);
    res.writeHead(302, {
      location: `${ctx.cfg.publicUrl}/${pending.app ? `apps/${pending.app}/` : "account"}`,
      "set-cookie": `account_session=${encodeURIComponent(session.id)}; Max-Age=${ttl}; Path=/; HttpOnly; Secure; SameSite=Lax`,
    });
    res.end();
    return;
  }

  const client = pending.client;
  if (!client) {
    sendHtml(res, 400, page("Invalid request", "<h1>Invalid request</h1>"));
    return;
  }
  // An app the user approved before (it holds a live token of theirs) gets its code at once.
  // Any other client is asked about first: registration is open, so without this step one
  // crafted /authorize link would send a signed-in user's code to whoever registered it.
  if (hasLiveClientToken(ctx.authDb, user.id, client.clientId)) {
    redirectWithCode(ctx, res, user.id, client);
    return;
  }
  const ticket = createPendingAuth(ctx.authDb, {
    purpose: "consent",
    userId: user.id,
    client,
  } satisfies PendingConsent);
  const target = redirectTarget(client.redirectUri);
  sendHtml(res, 200, consentPage(ctx, ticket, client, user.email, target.label), {
    formAction: [target.formAction],
  });
}

function redirectWithCode(
  ctx: ServeContext,
  res: ServerResponse,
  userId: string,
  client: PendingClient,
): void {
  const code = createAuthCode(ctx.authDb, {
    user_id: userId,
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    code_challenge: client.codeChallenge,
  });
  const sep = client.redirectUri.includes("?") ? "&" : "?";
  const stateParam = client.clientState ? `&state=${encodeURIComponent(client.clientState)}` : "";
  redirect(
    res,
    `${client.redirectUri}${sep}code=${encodeURIComponent(code)}${stateParam}${issParam(ctx)}`,
  );
}

/**
 * The consent question. The app's name is whatever it registered, so the page leads with the
 * one fact it cannot choose: where the answer is sent. The ticket is single-use and only ever
 * rendered to the browser that just signed in, so it doubles as the form's CSRF token; the
 * page CSP forbids framing.
 */
function consentPage(
  ctx: ServeContext,
  ticket: string,
  client: PendingClient,
  email: string,
  targetLabel: string,
): string {
  const name = getClient(ctx.authDb, client.clientId)?.clientName ?? "An app";
  return page(
    "Allow access?",
    `<h1>Allow access to your coaching account?</h1>
<p><strong>${htmlEscape(name)}</strong> asks to read and change your coaching data, and to use the
services you connected here, on behalf of <strong>${emailText(email)}</strong>.</p>
<p>If you allow it, you are sent to <strong>${htmlEscape(targetLabel)}</strong>, and that app gets
the access. The app's name above is its own claim; the destination is what counts.</p>
<p>Only allow this if you just connected this server in an AI app yourself. If you followed a link
someone sent you, choose Deny.</p>
<form method="post" action="${ctx.cfg.publicUrl}/authorize/consent">
<input type="hidden" name="ticket" value="${htmlEscape(ticket)}">
<p><button name="decision" value="allow">Allow</button>
<button name="decision" value="deny" class="quiet">Deny</button></p>
</form>`,
  );
}

/** The consent form's answer: a code for the client on Allow, access_denied on Deny. */
export async function handleConsent(
  ctx: ServeContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let form: URLSearchParams;
  try {
    form = parseParams(await readBody(req), req.headers["content-type"]);
  } catch {
    sendHtml(res, 400, page("Invalid request", "<h1>Invalid request</h1>"));
    return;
  }
  const pending = consumePendingAuth<PendingConsent>(ctx.authDb, form.get("ticket") ?? "");
  if (!pending || pending.purpose !== "consent") {
    sendHtml(
      res,
      400,
      page(
        "Request expired",
        "<h1>This request has expired</h1><p>Start the connection again from your AI app.</p>",
      ),
    );
    return;
  }
  const { client } = pending;
  if (form.get("decision") !== "allow") {
    ctx.log(`consent denied by ${pending.userId} for client ${client.clientId}`);
    const sep = client.redirectUri.includes("?") ? "&" : "?";
    const state = client.clientState ? `&state=${encodeURIComponent(client.clientState)}` : "";
    redirect(res, `${client.redirectUri}${sep}error=access_denied${state}${issParam(ctx)}`);
    return;
  }
  // Disabled between the login and the click: no code.
  if (getUser(ctx.authDb, pending.userId)?.status !== "active") {
    sendHtml(res, 403, page("Access not granted", "<h1>Access not granted</h1>"));
    return;
  }
  ctx.log(`consent given by ${pending.userId} for client ${client.clientId}`);
  redirectWithCode(ctx, res, pending.userId, client);
}

/**
 * Shown to a self-registered user awaiting approval. When the Telegram bot is
 * configured, offers the opt-in deep link so approval can be pushed to them —
 * without it they simply retry later.
 */
function pendingPage(ctx: ServeContext, userId: string, email: string, created: boolean): string {
  const bot = ctx.notify.telegram;
  const link = bot?.deepLink(createTelegramLinkToken(ctx.authDb, userId));
  const telegramBlock = link
    ? `<p>Want a ping when you're in? <a href="${htmlEscape(link)}">Connect this bot on Telegram</a> and it will message you on approval. Otherwise, just try signing in again later.</p>`
    : `<p>Approval is manual — just try signing in again later.</p>`;
  return page(
    "Request received",
    `<h1>${created ? "Request received" : "Still awaiting approval"}</h1>
<p>You signed in as <strong>${emailText(email)}</strong>. ${
      created
        ? "The operator of this server has been asked to approve your access."
        : "Your access request is still waiting for the operator's approval."
    }</p>
${telegramBlock}`,
  );
}

export async function handleToken(
  ctx: ServeContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let params: URLSearchParams;
  try {
    params = parseParams(await readBody(req), req.headers["content-type"]);
  } catch {
    sendJson(res, 400, { error: "invalid_request" });
    return;
  }
  const grantType = params.get("grant_type");

  if (grantType === "authorization_code") {
    const code = params.get("code") ?? "";
    const verifier = params.get("code_verifier") ?? "";
    const grant = consumeAuthCode(ctx.authDb, code);
    if (!grant || !verifier) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
    if (challenge !== grant.code_challenge) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    const clientId = params.get("client_id");
    const redirectUri = params.get("redirect_uri");
    if (
      (clientId && clientId !== grant.client_id) ||
      (redirectUri && redirectUri !== grant.redirect_uri)
    ) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    const tokens = issueTokens(
      ctx.authDb,
      grant.user_id,
      grant.client_id,
      ctx.cfg.accessTokenTtlSec,
      ctx.cfg.refreshTokenTtlSec,
    );
    sendJson(res, 200, {
      access_token: tokens.accessToken,
      token_type: "bearer",
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
    });
    return;
  }

  if (grantType === "refresh_token") {
    const refreshToken = params.get("refresh_token") ?? "";
    const rotated = rotateRefreshToken(
      ctx.authDb,
      refreshToken,
      ctx.cfg.accessTokenTtlSec,
      ctx.cfg.refreshTokenTtlSec,
    );
    if (!rotated || rotated === "reused") {
      if (rotated === "reused") ctx.log("refresh token reuse detected — token chain revoked");
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    sendJson(res, 200, {
      access_token: rotated.accessToken,
      token_type: "bearer",
      expires_in: rotated.expiresIn,
      refresh_token: rotated.refreshToken,
    });
    return;
  }

  sendJson(res, 400, { error: "unsupported_grant_type" });
}

export function authenticateBearer(
  ctx: ServeContext,
  req: IncomingMessage,
): { userId: string } | undefined {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) return undefined;
  return lookupAccessToken(ctx.authDb, header.slice("Bearer ".length));
}

export function sendUnauthorized(ctx: ServeContext, res: ServerResponse): void {
  sendJson(
    res,
    401,
    { error: "unauthorized" },
    {
      "WWW-Authenticate": `Bearer resource_metadata="${ctx.cfg.publicUrl}/.well-known/oauth-protected-resource"`,
    },
  );
}
