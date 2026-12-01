import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomBytes } from "node:crypto";
import { unzipSync } from "fflate";
import { z } from "zod";
import { toolError, toolText } from "../utils/errors.js";

/**
 * Opt-in Garmin Connect Personal API integration: a spec-driven passthrough,
 * not a hand-written client. Garmin publishes the API as an OpenAPI document
 * (embedded in its Swagger docs page); the server loads that document live,
 * caches it, and forwards exactly the operations it lists. When Garmin adds,
 * changes or removes an endpoint, the tools follow on the next spec refresh
 * with no code change here.
 *
 * Each user connects their own Personal API key (made in Garmin Connect on the
 * web, for their own data only). The key buys a short-lived bearer token; the
 * client exchanges it on first use and again when Garmin answers 401.
 *
 * Output discipline matches the other integrations: JSON comes back verbatim
 * for the code-execution sandbox, and anything that cannot be shown inline
 * (files such as the zipped activity original, or a result past the connector
 * clients' ~150k-char cap) is parked as a short-lived download behind the
 * user's own account login instead of being dumped into the conversation.
 */

const DEFAULT_API_BASE = "https://personal.connectapi.garmin.com";
const DEFAULT_DOCS_URL = "https://developer.garmin.com/gc-developer-program/personal/swagger-docs/";

/** The key → token exchange. Never callable through the passthrough tools. */
export const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const TOKEN_SERVICE_PREFIX = "/personalapitoken-service/";

/** Refuse inline text beyond this — stays inline in connector clients (~150k cap). */
export const RESULT_MAX_CHARS = 140_000;

/** Garmin documents a 24 h token; renew a little early. */
const TOKEN_TTL_MS = 23 * 60 * 60 * 1000;
/** Larger upstream responses are refused rather than buffered. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;
const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
type WriteMethod = (typeof WRITE_METHODS)[number];

export class GarminAuthError extends Error {}

function apiBase(): string {
  return process.env.GARMIN_API_BASE ?? DEFAULT_API_BASE;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// -- the spec ---------------------------------------------------------------

type Json = Record<string, unknown>;

export type GarminOperation = {
  /** Upper-case HTTP method. */
  method: string;
  /** Path template as published, e.g. `/hrv-service/hrv/daily/{fromDate}/{toDate}`. */
  path: string;
  pattern: RegExp;
  summary: string;
  tags: string[];
  /** Path-level and operation-level parameters, merged. */
  parameters: Json[];
  op: Json;
};

export type LoadedSpec = {
  spec: Json;
  operations: GarminOperation[];
  fetchedAt: Date;
  source: string;
};

/**
 * Decode the body of a JavaScript single-quoted string literal (the text
 * between the quotes). Garmin ships the spec as `JSON.parse('…')` inside a
 * bundle, so this is the only unescaping step between the page and the JSON.
 */
export function decodeJsSingleQuoted(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = body[++i];
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "v":
        out += "\v";
        break;
      case "0":
        out += "\0";
        break;
      case "x": {
        out += String.fromCharCode(Number.parseInt(body.slice(i + 1, i + 3), 16));
        i += 2;
        break;
      }
      case "u": {
        if (body[i + 1] === "{") {
          const close = body.indexOf("}", i);
          out += String.fromCodePoint(Number.parseInt(body.slice(i + 2, close), 16));
          i = close;
        } else {
          out += String.fromCharCode(Number.parseInt(body.slice(i + 1, i + 5), 16));
          i += 4;
        }
        break;
      }
      case "\n":
        break; // line continuation
      case undefined:
        break;
      default:
        out += next; // \' \" \\ and any identity escape
    }
  }
  return out;
}

/** The OpenAPI document embedded as `JSON.parse('{"openapi"…')` in a JS bundle. */
export function extractEmbeddedSpec(bundle: string): Json {
  const marker = 'JSON.parse(\'{"openapi"';
  const at = bundle.indexOf(marker);
  if (at < 0) throw new Error("no embedded OpenAPI document in the docs bundle");
  const start = at + "JSON.parse('".length;
  let end = start;
  while (end < bundle.length && bundle[end] !== "'") {
    end += bundle[end] === "\\" ? 2 : 1;
  }
  if (end >= bundle.length) throw new Error("unterminated OpenAPI literal in the docs bundle");
  const spec = JSON.parse(decodeJsSingleQuoted(bundle.slice(start, end))) as Json;
  if (typeof spec.paths !== "object" || spec.paths === null) {
    throw new Error("embedded OpenAPI document has no paths");
  }
  return spec;
}

/** Same-origin script URLs a docs page loads, the Swagger page's own chunk first. */
export function bundleUrls(page: string, pageUrl: string): string[] {
  const origin = new URL(pageUrl).origin;
  const urls = new Set<string>();
  for (const m of page.matchAll(/["'(]([^"'()\s]*swagger[^"'()\s]*\.js)["')]/gi)) {
    urls.add(m[1] as string);
  }
  for (const m of page.matchAll(/<script[^>]+src=["']([^"']+\.js)["']/gi)) {
    urls.add(m[1] as string);
  }
  const resolved: string[] = [];
  for (const u of urls) {
    try {
      const abs = new URL(u, pageUrl);
      if (abs.origin === origin) resolved.push(abs.toString());
    } catch {
      // not a URL — skip
    }
  }
  return resolved;
}

/** The summary, or else the first sentence of the description (Garmin fills mostly the latter). */
function shortSummary(op: Json): string {
  const raw =
    typeof op.summary === "string" && op.summary.trim()
      ? op.summary
      : typeof op.description === "string"
        ? op.description
        : "";
  const first = (raw.trim().split("\n")[0] ?? "").trim();
  return first.length > 140 ? `${first.slice(0, 137)}…` : first;
}

function pathPattern(template: string): RegExp {
  const parts = template.split(/\{[^}]+\}/).map((p) => p.replace(/[.*+?^$()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join("[^/]+")}$`);
}

/** Flatten an OpenAPI document into its operations, sorted by path then method. */
export function indexOperations(spec: Json): GarminOperation[] {
  const ops: GarminOperation[] = [];
  const paths = (spec.paths ?? {}) as Record<string, Json>;
  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith("/") || typeof item !== "object" || item === null) continue;
    const shared = Array.isArray(item.parameters) ? (item.parameters as Json[]) : [];
    for (const method of HTTP_METHODS) {
      const op = item[method] as Json | undefined;
      if (!op || typeof op !== "object") continue;
      const own = Array.isArray(op.parameters) ? (op.parameters as Json[]) : [];
      const ownKeys = new Set(own.map((p) => `${String(p.in)}:${String(p.name)}`));
      ops.push({
        method: method.toUpperCase(),
        path,
        pattern: pathPattern(path),
        summary: shortSummary(op),
        tags: Array.isArray(op.tags) ? op.tags.map(String) : [],
        parameters: [
          ...shared.filter((p) => !ownKeys.has(`${String(p.in)}:${String(p.name)}`)),
          ...own,
        ],
        op,
      });
    }
  }
  return ops.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

/**
 * The operation a concrete request falls under. A literal path segment beats
 * a template parameter, so `/activity/activityTypes/simple` never resolves to
 * `/activity/{activityId}`.
 */
export function matchOperation(
  ops: GarminOperation[],
  method: string,
  path: string,
): GarminOperation | undefined {
  const upper = method.toUpperCase();
  const hits = ops.filter((o) => o.method === upper && o.pattern.test(path));
  const params = (o: GarminOperation) => (o.path.match(/\{/g) ?? []).length;
  return hits.sort((a, b) => params(a) - params(b))[0];
}

type FetchText = (url: string) => Promise<string>;

async function defaultFetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { accept: "text/html,application/javascript,*/*" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

/**
 * Loads Garmin's published spec and keeps the last good copy. A failed refresh
 * keeps serving the previous copy and retries after `retryMs`, so an outage of
 * Garmin's docs site never takes the passthrough down once it has loaded.
 */
export class GarminSpecSource {
  private current: LoadedSpec | undefined;
  private inflight: Promise<LoadedSpec | undefined> | undefined;
  private lastFailureAt = 0;
  lastError: string | undefined;

  constructor(
    private readonly opts: {
      docsUrl?: () => string;
      fetchText?: FetchText;
      ttlMs?: number;
      retryMs?: number;
    } = {},
  ) {}

  private get docsUrl(): string {
    return this.opts.docsUrl?.() ?? process.env.GARMIN_DOCS_URL ?? DEFAULT_DOCS_URL;
  }

  /** The spec as loaded so far, without triggering a fetch. */
  cached(): LoadedSpec | undefined {
    return this.current;
  }

  /** A fresh-enough spec, fetching when stale; undefined only if it never loaded. */
  async get(): Promise<LoadedSpec | undefined> {
    const now = Date.now();
    const ttl = this.opts.ttlMs ?? 6 * 60 * 60 * 1000;
    if (this.current && now - this.current.fetchedAt.getTime() < ttl) return this.current;
    if (now - this.lastFailureAt < (this.opts.retryMs ?? 5 * 60 * 1000)) return this.current;
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /** Forget everything (tests). */
  reset(): void {
    this.current = undefined;
    this.inflight = undefined;
    this.lastFailureAt = 0;
    this.lastError = undefined;
  }

  private async refresh(): Promise<LoadedSpec | undefined> {
    const fetchText = this.opts.fetchText ?? defaultFetchText;
    const docsUrl = this.docsUrl;
    try {
      const page = await fetchText(docsUrl);
      let spec: Json | undefined;
      let source = docsUrl;
      if (page.includes('JSON.parse(\'{"openapi"')) {
        spec = extractEmbeddedSpec(page);
      } else if (page.trimStart().startsWith("{")) {
        spec = JSON.parse(page) as Json; // a plain OpenAPI JSON document
      } else {
        const failures: string[] = [];
        for (const url of bundleUrls(page, docsUrl)) {
          try {
            const bundle = await fetchText(url);
            if (!bundle.includes('JSON.parse(\'{"openapi"')) continue;
            spec = extractEmbeddedSpec(bundle);
            source = url;
            break;
          } catch (err) {
            failures.push(errorMessage(err));
          }
        }
        if (!spec) {
          throw new Error(
            `no OpenAPI document found on ${docsUrl}${failures.length ? ` (${failures.join("; ")})` : ""}`,
          );
        }
      }
      const operations = indexOperations(spec);
      if (operations.length === 0) throw new Error("the published spec lists no operations");
      this.current = { spec, operations, fetchedAt: new Date(), source };
      this.lastError = undefined;
    } catch (err) {
      this.lastFailureAt = Date.now();
      this.lastError = errorMessage(err);
    }
    return this.current;
  }
}

/** Process-wide spec cache shared by every session. */
export const garminSpec = new GarminSpecSource();

// -- describing operations ---------------------------------------------------

function resolveRefs(spec: Json, node: unknown, depth: number, seen: Set<string>): unknown {
  if (Array.isArray(node)) return node.map((n) => resolveRefs(spec, n, depth, seen));
  if (typeof node !== "object" || node === null) return node;
  const obj = node as Json;
  if (typeof obj.$ref === "string") {
    const ref = obj.$ref;
    const name = ref.split("/").pop() ?? ref;
    if (seen.has(ref)) return { $ref: `${name} (recursive)` };
    if (depth <= 0) return { $ref: `${name} (not expanded: schema too deep to show)` };
    if (!ref.startsWith("#/")) return { $ref: ref };
    let target: unknown = spec;
    for (const part of ref.slice(2).split("/")) {
      target = (target as Json | undefined)?.[part.replaceAll("~1", "/").replaceAll("~0", "~")];
    }
    if (target === undefined) return { $ref: `${name} (missing in spec)` };
    const resolved = resolveRefs(spec, target, depth - 1, new Set([...seen, ref]));
    return typeof resolved === "object" && resolved !== null && !Array.isArray(resolved)
      ? { title: name, ...(resolved as Json) }
      : resolved;
  }
  const out: Json = {};
  for (const [k, v] of Object.entries(obj)) out[k] = resolveRefs(spec, v, depth, seen);
  return out;
}

/** One operation with every `$ref` expanded, as compact JSON within the inline cap. */
/** Detail answers stay well below the inline cap; deeper schemas are cut instead. */
const DESCRIBE_MAX_CHARS = 60_000;

export function describeOperation(spec: Json, op: GarminOperation, maxDepth = 8): string {
  for (let depth = maxDepth; depth >= 0; depth--) {
    const seen = new Set<string>();
    const doc = {
      method: op.method,
      path: op.path,
      summary: op.op.summary,
      description: op.op.description,
      tags: op.tags.length ? op.tags : undefined,
      parameters: resolveRefs(spec, op.parameters, depth, seen),
      requestBody: resolveRefs(spec, op.op.requestBody, depth, seen),
      responses: resolveRefs(spec, op.op.responses, depth, seen),
    };
    const text = JSON.stringify(doc, null, 1);
    if (text.length <= DESCRIBE_MAX_CHARS) return text;
  }
  return JSON.stringify({ method: op.method, path: op.path, summary: op.summary });
}

function paramList(op: GarminOperation): string {
  const by = (where: string) =>
    op.parameters
      .filter((p) => p.in === where)
      .map((p) => `${String(p.name)}${p.required === true ? "*" : ""}`);
  const parts: string[] = [];
  const path = by("path");
  const query = by("query");
  if (path.length) parts.push(`path: ${path.join(", ")}`);
  if (query.length) parts.push(`query: ${query.join(", ")}`);
  if (op.op.requestBody) parts.push("body");
  return parts.length ? ` (${parts.join("; ")})` : "";
}

/** The endpoint index: one line per operation, grouped by tag. */
export function listOperations(loaded: LoadedSpec, search?: string): string {
  const needle = search?.trim().toLowerCase();
  const ops = needle
    ? loaded.operations.filter((o) =>
        [
          o.method,
          o.path,
          o.summary,
          String(o.op.description ?? ""),
          ...o.tags,
          ...o.parameters.map((p) => String(p.name)),
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle),
      )
    : loaded.operations;
  const info = (loaded.spec.info ?? {}) as Json;
  const writes = loaded.operations.some((o) => o.method !== "GET");
  const lines = [
    `Garmin Connect Personal API (published spec: ${String(info.title ?? "untitled")} ${String(info.version ?? "")})`.replace(
      " )",
      ")",
    ),
    `Live spec loaded ${loaded.fetchedAt.toISOString()} from ${loaded.source}; ${loaded.operations.length} operations${needle ? `, ${ops.length} matching "${search}"` : ""}.`,
    `Call GET operations with garmin_api_get${writes ? ", every other method with garmin_api_request" : ""}. Fill path parameters into the path; query parameters go in \`query\`. * = required.`,
    'Pass `operation` (e.g. "GET /path/{param}") for full parameter and response schemas before the first call of an operation.',
    "",
  ];
  const groups = new Map<string, GarminOperation[]>();
  for (const o of ops) {
    const tag = o.tags[0] ?? "other";
    groups.set(tag, [...(groups.get(tag) ?? []), o]);
  }
  for (const [tag, group] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`[${tag}]`);
    for (const o of group) {
      lines.push(`${o.method} ${o.path}${o.summary ? ` — ${o.summary}` : ""}${paramList(o)}`);
    }
    lines.push("");
  }
  if (ops.length === 0) lines.push("No operation matches; call again without `search`.");
  return lines.join("\n").trimEnd();
}

// -- requests ---------------------------------------------------------------

export type GarminResponse = {
  status: number;
  contentType: string;
  body: Buffer;
  contentDisposition?: string;
};

export type QueryValue = string | number | boolean | Array<string | number | boolean>;

/**
 * A request path must be a plain absolute path on the API host: no scheme or
 * authority, no traversal, no query or fragment (those go through `query`),
 * and never the token exchange.
 */
export function checkPath(path: string): string | undefined {
  if (!path.startsWith("/") || path.startsWith("//")) {
    return "path must be an absolute API path starting with a single '/'";
  }
  if (/[?#]/.test(path)) return "put query parameters in `query`, not in the path";
  if (/[\s\\]/.test(path) || /\p{Cc}/u.test(path)) {
    return "path contains whitespace, backslashes or control characters";
  }
  if (/%(2e|2f|5c)/i.test(path)) return "path contains an encoded '.', '/' or '\\'";
  if (path.split("/").some((seg) => seg === "." || seg === "..")) {
    return "path contains a '.' or '..' segment";
  }
  if (path.startsWith(TOKEN_SERVICE_PREFIX))
    return "the token service is not part of the passthrough";
  return undefined;
}

export class GarminClient {
  private token: { value: string; expiresAt: number } | undefined;

  constructor(
    private readonly apiKey: string,
    private readonly base: string = apiBase(),
  ) {}

  private async exchange(): Promise<string> {
    const res = await fetch(`${this.base}${TOKEN_PATH}`, {
      method: "POST",
      headers: { authorization: `ApiKey ${this.apiKey}`, accept: "*/*" },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new GarminAuthError("Garmin rejected the Personal API key");
    }
    if (!res.ok) {
      throw new Error(`Garmin token exchange ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const text = (await res.text()).trim();
    let value = text;
    if (text.startsWith("{")) {
      const parsed = JSON.parse(text) as Json;
      value = String(parsed.access_token ?? parsed.accessToken ?? parsed.token ?? "");
    } else if (text.startsWith('"')) {
      value = JSON.parse(text) as string;
    }
    if (!value) throw new Error("Garmin token exchange returned no token");
    this.token = { value, expiresAt: Date.now() + TOKEN_TTL_MS };
    return value;
  }

  private async bearer(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;
    return this.exchange();
  }

  /** Cheap validity probe used before storing a key: the key → token exchange. */
  async validateKey(): Promise<boolean> {
    try {
      await this.exchange();
      return true;
    } catch (err) {
      if (err instanceof GarminAuthError) return false;
      throw err;
    }
  }

  buildUrl(path: string, query?: Record<string, QueryValue>): URL {
    const url = new URL(`${this.base}${path}`);
    if (url.origin !== new URL(this.base).origin) throw new Error("path leaves the API host");
    for (const [key, value] of Object.entries(query ?? {})) {
      for (const v of Array.isArray(value) ? value : [value])
        url.searchParams.append(key, String(v));
    }
    return url;
  }

  async request(
    method: string,
    path: string,
    query?: Record<string, QueryValue>,
    body?: unknown,
  ): Promise<GarminResponse> {
    const problem = checkPath(path);
    if (problem) throw new Error(problem);
    const url = this.buildUrl(path, query);
    const send = async (token: string) =>
      fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, */*;q=0.8",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
        redirect: "error",
      });
    let res = await send(await this.bearer());
    if (res.status === 401) {
      this.token = undefined; // expired or revoked token: one fresh exchange
      res = await send(await this.bearer());
      if (res.status === 401) throw new GarminAuthError("Garmin rejected the token");
    }
    const length = Number(res.headers.get("content-length") ?? "0");
    if (length > MAX_RESPONSE_BYTES) {
      await res.body?.cancel();
      throw new Error(`response of ${length} bytes exceeds the ${MAX_RESPONSE_BYTES}-byte limit`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_RESPONSE_BYTES) {
      throw new Error(
        `response of ${buf.length} bytes exceeds the ${MAX_RESPONSE_BYTES}-byte limit`,
      );
    }
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      body: buf,
      contentDisposition: res.headers.get("content-disposition") ?? undefined,
    };
  }
}

// -- downloads --------------------------------------------------------------

export type StoredDownload = {
  userId: string;
  data: Buffer;
  filename: string;
  contentType: string;
  expiresAt: number;
};

/**
 * Short-lived in-memory parking for results that cannot be shown inline.
 * Entries are bound to the user who fetched them and served only to that
 * user's own account login; they never touch disk and vanish on restart.
 */
export class DownloadStore {
  private readonly items = new Map<string, StoredDownload>();

  constructor(
    private readonly ttlMs = 30 * 60 * 1000,
    private readonly maxTotalBytes = 128 * 1024 * 1024,
  ) {}

  private totalBytes(): number {
    let n = 0;
    for (const item of this.items.values()) n += item.data.length;
    return n;
  }

  private prune(now: number): void {
    for (const [id, item] of this.items) if (item.expiresAt <= now) this.items.delete(id);
  }

  /** Park a file; returns its id, or undefined if it alone exceeds the store. */
  put(userId: string, data: Buffer, filename: string, contentType: string): string | undefined {
    const now = Date.now();
    this.prune(now);
    if (data.length > this.maxTotalBytes) return undefined;
    // Map iteration order is insertion order: evict the oldest first.
    for (const id of this.items.keys()) {
      if (this.totalBytes() + data.length <= this.maxTotalBytes) break;
      this.items.delete(id);
    }
    const id = randomBytes(24).toString("base64url");
    this.items.set(id, { userId, data, filename, contentType, expiresAt: now + this.ttlMs });
    return id;
  }

  /** The file, if it exists, has not expired and belongs to this user. */
  get(id: string, userId: string): StoredDownload | undefined {
    this.prune(Date.now());
    const item = this.items.get(id);
    return item && item.userId === userId ? item : undefined;
  }

  deleteUser(userId: string): void {
    for (const [id, item] of this.items) if (item.userId === userId) this.items.delete(id);
  }

  get size(): number {
    return this.items.size;
  }
}

export const garminDownloads = new DownloadStore();

// -- shaping responses ------------------------------------------------------

/** Parks a file and returns the URL the user opens (signed in) to fetch it. */
export type Stash = (data: Buffer, filename: string, contentType: string) => string | undefined;

function isTextual(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return (
    ct === "" ||
    ct.startsWith("text/") ||
    ct.includes("json") ||
    ct.includes("xml") ||
    ct.includes("csv") ||
    ct.includes("javascript")
  );
}

function isZip(contentType: string, body: Buffer): boolean {
  return /zip/i.test(contentType) || (body.length > 3 && body.readUInt32LE(0) === 0x04034b50);
}

const EXTENSIONS: Array<[RegExp, string]> = [
  [/zip/i, ".zip"],
  [/json/i, ".json"],
  [/fit/i, ".fit"],
  [/gpx/i, ".gpx"],
  [/tcx/i, ".tcx"],
  [/csv/i, ".csv"],
  [/xml/i, ".xml"],
  [/text\//i, ".txt"],
];

/** A safe download file name: Garmin's own if given, else built from the path. */
export function downloadName(path: string, contentType: string, disposition?: string): string {
  const fromHeader = disposition
    ? /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1]
    : undefined;
  const raw =
    (fromHeader ? decodeURIComponent(fromHeader) : undefined) ??
    `garmin-${path.split("/").filter(Boolean).slice(-2).join("-")}`;
  let name =
    raw
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^[._]+/, "")
      .slice(0, 120) || "garmin";
  if (!/\.[A-Za-z0-9]{1,5}$/.test(name)) {
    name += EXTENSIONS.find(([re]) => re.test(contentType))?.[1] ?? ".bin";
  }
  return name;
}

function zipListing(body: Buffer): string[] {
  try {
    const lines: string[] = [];
    unzipSync(body, {
      filter: (file) => {
        lines.push(`  ${file.name} (${file.originalSize} bytes)`);
        return false; // list only, inflate nothing
      },
    });
    return lines;
  } catch {
    return ["  (could not read the archive listing)"];
  }
}

/** Shape a JSON value's outline for the "too large" message. */
function jsonOutline(text: string): string {
  try {
    const value = JSON.parse(text) as unknown;
    if (Array.isArray(value)) return `a JSON array of ${value.length} items`;
    if (value && typeof value === "object") {
      const parts = Object.entries(value as Json).map(([k, v]) =>
        Array.isArray(v) ? `${k}[${v.length}]` : k,
      );
      return `a JSON object with keys ${parts.slice(0, 30).join(", ")}${parts.length > 30 ? ", …" : ""}`;
    }
  } catch {
    // not JSON
  }
  return "text";
}

type ToolResponse = ReturnType<typeof toolText>;

export function formatResponse(
  method: string,
  path: string,
  res: GarminResponse,
  stash: Stash | undefined,
): ToolResponse {
  const head = `Garmin ${method} ${path} → HTTP ${res.status}`;
  if (res.status >= 400) {
    const text = res.body.toString("utf8").slice(0, 600);
    const hint =
      res.status === 404
        ? " Check the path parameters, or that the id belongs to this user."
        : res.status >= 500
          ? " Range endpoints have a maximum span per request (see the operation's description); split a long date range into smaller requests."
          : res.status === 403
            ? " The key may lack access to this data, or Garmin restricts the operation."
            : "";
    return toolError(`${head}: ${text || "(empty body)"}${hint}`);
  }
  if (res.body.length === 0) return toolText(`${head}, no content.`);

  const filename = downloadName(path, res.contentType, res.contentDisposition);
  const offer = (why: string, details: string[]): ToolResponse => {
    const url = stash?.(res.body, filename, res.contentType || "application/octet-stream");
    const lines = [
      `${head}: ${why}`,
      `Content-Type: ${res.contentType || "unknown"}, ${res.body.length} bytes, file name ${filename}.`,
      ...details,
      url
        ? `Download (valid 30 minutes, opens only for this user signed in to their account page): ${url}`
        : "No download link is available on this server.",
    ];
    return toolText(lines.join("\n"));
  };

  if (isTextual(res.contentType) && !isZip(res.contentType, res.body)) {
    const text = res.body.toString("utf8");
    if (text.length <= RESULT_MAX_CHARS) {
      return toolText(res.status === 200 ? text : `${head}\n${text}`);
    }
    return offer(
      `the result is too large to show inline (${text.length} chars, ${jsonOutline(text)}).`,
      ["Narrow the request instead where you can (a shorter date range, a smaller `limit`)."],
    );
  }
  return offer(
    "a file, not inline text.",
    isZip(res.contentType, res.body) ? ["Archive contents:", ...zipListing(res.body)] : [],
  );
}

// -- tools ------------------------------------------------------------------

const KEY_GUIDANCE =
  "Garmin rejected the stored Personal API key (keys expire after the period chosen when they " +
  "were made). Ask the user to create a new key in Garmin Connect on the web and reconnect " +
  "Garmin on their account page (Integrations), then try again.";

const queryArg = z
  .record(
    z.string(),
    z.union([
      z.string(),
      z.number(),
      z.boolean(),
      z.array(z.union([z.string(), z.number(), z.boolean()])),
    ]),
  )
  .optional()
  .describe(
    'Query parameters as an object, e.g. {"startDate":"2026-11-01","endDate":"2026-11-28"}',
  );

const pathArg = z
  .string()
  .min(1)
  .max(2000)
  .describe(
    "API path with path parameters filled in, exactly as listed by garmin_api_endpoints, e.g. " +
      "/hrv-service/hrv/daily/2026-11-01/2026-11-28 — no host, no query string",
  );

export type GarminToolOptions = {
  spec: GarminSpecSource;
  /** Register garmin_api_request (non-GET methods) — only when the spec lists such operations. */
  writeTools: boolean;
  stash?: Stash;
};

async function run(context: string, fn: () => Promise<ToolResponse>): Promise<ToolResponse> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof GarminAuthError) return toolText(KEY_GUIDANCE);
    return toolError(`${context}: ${errorMessage(err)}`);
  }
}

/** Resolve a request against the live spec; an error text when it is not offered. */
async function admit(
  spec: GarminSpecSource,
  method: string,
  path: string,
): Promise<string | undefined> {
  const problem = checkPath(path);
  if (problem) return problem;
  const loaded = await spec.get();
  if (!loaded) {
    // Never loaded: reads still pass through (the host and token bound them);
    // writes need the spec to say the operation exists.
    if (method === "GET") return undefined;
    return `Garmin's API spec is unavailable right now (${spec.lastError ?? "not loaded"}), so ${method} requests are refused until it loads.`;
  }
  if (matchOperation(loaded.operations, method, path)) return undefined;
  const samePath = loaded.operations.filter((o) => o.pattern.test(path)).map((o) => o.method);
  if (samePath.length) {
    return `${method} is not offered for ${path}; Garmin's spec lists ${samePath.join(", ")} there.`;
  }
  const first = path.split("/")[1] ?? "";
  const near = loaded.operations
    .filter((o) => o.path.split("/")[1] === first)
    .slice(0, 12)
    .map((o) => `${o.method} ${o.path}`);
  return (
    `${method} ${path} is not an operation in Garmin's current spec.` +
    (near.length ? ` Operations under /${first}: ${near.join("; ")}.` : "") +
    " Look it up with garmin_api_endpoints."
  );
}

export function registerGarminTools(
  server: McpServer,
  client: GarminClient,
  opts: GarminToolOptions,
): void {
  const { spec, stash } = opts;

  server.registerTool(
    "garmin_api_endpoints",
    {
      title: "Garmin: API endpoints (live spec)",
      description:
        "Documentation of the Garmin Connect Personal API, read live from Garmin's published " +
        "OpenAPI spec, so it always matches what garmin_api_get can call today. Without " +
        "arguments: every operation, one line each (method, path, summary, parameters). " +
        "`search` filters by word (e.g. sleep, hrv, stress, vo2, activity). `operation` " +
        '("GET /path/{param}" or a concrete path) returns that operation\'s full parameters, ' +
        "date-range limits and response schema. Read it before calling an operation for the " +
        "first time in a conversation; Garmin changes endpoints and field names over time.",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        search: z.string().max(200).optional().describe("Filter word(s) for the index"),
        operation: z
          .string()
          .max(2000)
          .optional()
          .describe('One operation, e.g. "GET /hrv-service/hrv/daily/{fromDate}/{toDate}"'),
      },
    },
    ({ search, operation }) =>
      run("garmin_api_endpoints", async () => {
        const loaded = await spec.get();
        if (!loaded) {
          return toolError(
            `Garmin's API spec could not be loaded (${spec.lastError ?? "unknown error"}). ` +
              "garmin_api_get still forwards GET requests unchecked; retry the documentation later.",
          );
        }
        if (operation) {
          const m = /^\s*(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(\/\S*)\s*$/i.exec(operation);
          if (!m) return toolError('operation must look like "GET /path" or "/path"');
          const method = (m[1] ?? "").toUpperCase();
          const path = m[2] as string;
          const candidates = loaded.operations.filter(
            (o) => (!method || o.method === method) && (o.path === path || o.pattern.test(path)),
          );
          if (candidates.length === 0) {
            return toolError(
              `No operation ${method ? `${method} ` : ""}${path} in Garmin's current spec. ` +
                "Call garmin_api_endpoints without `operation` (or with `search`) for the index.",
            );
          }
          const exact = candidates.filter((o) => o.path === path);
          const chosen = exact.length ? exact : candidates;
          return toolText(chosen.map((o) => describeOperation(loaded.spec, o)).join("\n\n"));
        }
        return toolText(listOperations(loaded, search));
      }),
  );

  server.registerTool(
    "garmin_api_get",
    {
      title: "Garmin: API request (GET)",
      description:
        "Read the user's own Garmin Connect data through the Garmin Connect Personal API, " +
        "with their own key: any GET operation in Garmin's current spec, forwarded 1:1 (sleep " +
        "and sleep stages, HRV, Body Battery, stress, daily summaries, heart rate, activities " +
        "with Training Effect and load, VO2max, weight, the original activity file, …). Look " +
        "the operation up with garmin_api_endpoints first. JSON comes back verbatim — write " +
        "it into the code-execution sandbox for analysis. Files (e.g. the zipped original " +
        "activity) and results too large to show inline come back as a short-lived download " +
        "link for the user. Range endpoints cap the span per request; split long ranges.",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { path: pathArg, query: queryArg },
    },
    ({ path, query }) =>
      run("garmin_api_get", async () => {
        const refused = await admit(spec, "GET", path);
        if (refused) return toolError(refused);
        return formatResponse("GET", path, await client.request("GET", path, query), stash);
      }),
  );

  if (!opts.writeTools) return;

  server.registerTool(
    "garmin_api_request",
    {
      title: "Garmin: API request (write)",
      description:
        "Send a POST, PUT, PATCH or DELETE request to the Garmin Connect Personal API as the " +
        "user — only operations Garmin's current spec lists (check with " +
        "garmin_api_endpoints, including the request body schema). These change or delete " +
        "the user's Garmin data, so confirm with the user before calling. Reads go through " +
        "garmin_api_get.",
      annotations: { destructiveHint: true, openWorldHint: true },
      inputSchema: {
        method: z.enum(WRITE_METHODS).describe("HTTP method"),
        path: pathArg,
        query: queryArg,
        body: z.unknown().optional().describe("JSON request body, as the operation's schema says"),
      },
    },
    ({ method, path, query, body }) =>
      run("garmin_api_request", async () => {
        const m = method as WriteMethod;
        const refused = await admit(spec, m, path);
        if (refused) return toolError(refused);
        return formatResponse(m, path, await client.request(m, path, query, body), stash);
      }),
  );
}
