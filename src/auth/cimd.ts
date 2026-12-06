import type { ServeContext } from "../context.js";
import { assertSafeGatewayUrl } from "../gateways.js";
import { getClient, upsertMetadataClient, type StoredClient } from "./db.js";
import { redirectUriProblem } from "./redirect-uri.js";

/**
 * OAuth Client ID Metadata Documents (CIMD): instead of registering, a client
 * uses an https URL as its client_id, and that URL serves a JSON document with
 * its redirect URIs and name. MCP clients such as ChatGPT prefer this over
 * dynamic registration when the authorization server advertises it. The
 * document is fetched through the same SSRF guard as user-attached gateways,
 * cached in the clients table, and re-fetched after an hour.
 */

const REFRESH_AFTER_SEC = 60 * 60;
/** A cached document still serves when a refresh fails, for this long. */
const STALE_GRACE_SEC = 24 * 60 * 60;
const MAX_DOCUMENT_BYTES = 10 * 1024;

/** Whether a client_id is a metadata-document URL rather than a registered id. */
export function isMetadataClientId(clientId: string): boolean {
  return /^https?:\/\//i.test(clientId);
}

function allowsInsecure(): boolean {
  return process.env.GATEWAY_ALLOW_INSECURE === "1";
}

function shortText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** Validate a fetched document; returns the stored shape or a reason. */
export function parseMetadataDocument(
  clientId: string,
  doc: unknown,
): { redirectUris: string[]; clientName?: string; clientUri?: string } | string {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return "the document is not a JSON object";
  }
  const d = doc as Record<string, unknown>;
  if (d.client_id !== clientId) return "its client_id does not equal the URL it was fetched from";
  const redirectUris = Array.isArray(d.redirect_uris)
    ? d.redirect_uris.filter((u): u is string => typeof u === "string" && u.length > 0)
    : [];
  if (redirectUris.length === 0) return "it lists no redirect_uris";
  for (const uri of redirectUris) {
    const problem = redirectUriProblem(uri);
    if (problem) return `redirect URI ${uri.slice(0, 200)}: ${problem}`;
  }
  // This server issues public-client tokens only ("none" + PKCE). A client
  // that cannot use "none" must not be accepted on a weaker method.
  // The list of methods a client can use is published as
  // `token_endpoint_auth_methods_supported` (ChatGPT's document) or
  // `token_endpoint_auth_methods`; the singular field is only a preference.
  const listed = d.token_endpoint_auth_methods_supported ?? d.token_endpoint_auth_methods;
  const plural = Array.isArray(listed) ? listed.map(String) : undefined;
  const singular =
    typeof d.token_endpoint_auth_method === "string" ? d.token_endpoint_auth_method : undefined;
  const methods = plural ?? (singular ? [singular] : ["none"]);
  if (!methods.includes("none")) {
    return `it supports no token_endpoint_auth_method this server offers (only "none")`;
  }
  return {
    redirectUris,
    clientName: shortText(d.client_name, 100),
    clientUri: shortText(d.client_uri, 300),
  };
}

function checkClientIdUrl(clientId: string): string | undefined {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return "the client_id is not a valid URL";
  }
  if (url.protocol !== "https:" && !(allowsInsecure() && url.protocol === "http:")) {
    return "a metadata-document client_id must be an https URL";
  }
  if (url.hash || url.username || url.password) {
    return "a metadata-document client_id must not carry a fragment or credentials";
  }
  if (url.pathname === "/" || url.pathname === "") {
    return "a metadata-document client_id must have a path";
  }
  return undefined;
}

async function fetchDocument(clientId: string): Promise<unknown> {
  await assertSafeGatewayUrl(clientId);
  const res = await fetch(clientId, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`the document URL answered ${res.status}`);
  const length = Number(res.headers.get("content-length") ?? "0");
  if (length > MAX_DOCUMENT_BYTES) throw new Error("the document is too large");
  const body = await res.text();
  if (body.length > MAX_DOCUMENT_BYTES) throw new Error("the document is too large");
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new Error("the document is not valid JSON");
  }
}

/**
 * The stored client for a metadata-document client_id, fetching or
 * refreshing the document as needed. A string is the reason it was refused.
 */
export async function resolveMetadataClient(
  ctx: ServeContext,
  clientId: string,
): Promise<StoredClient | string> {
  const bad = checkClientIdUrl(clientId);
  if (bad) return bad;
  const cached = getClient(ctx.authDb, clientId);
  const age = cached?.fetchedAt ? Date.now() / 1000 - cached.fetchedAt : Infinity;
  if (cached?.kind === "cimd" && age < REFRESH_AFTER_SEC) return cached;
  try {
    const parsed = parseMetadataDocument(clientId, await fetchDocument(clientId));
    if (typeof parsed === "string") return parsed;
    upsertMetadataClient(ctx.authDb, clientId, parsed.redirectUris, parsed);
    return getClient(ctx.authDb, clientId) ?? "the client could not be stored";
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    ctx.log(`client metadata document fetch failed for ${clientId}: ${reason}`);
    if (cached?.kind === "cimd" && age < STALE_GRACE_SEC) return cached;
    return `the client metadata document could not be fetched (${reason})`;
  }
}
