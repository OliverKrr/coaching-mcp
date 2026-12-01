// coaching-mcp/tests/garmin.test.ts — the spec-driven Garmin passthrough,
// against a mock Garmin (docs page + API) on 127.0.0.1.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DownloadStore,
  GarminClient,
  GarminSpecSource,
  RESULT_MAX_CHARS,
  TOKEN_PATH,
  bundleUrls,
  checkPath,
  decodeJsSingleQuoted,
  describeOperation,
  downloadName,
  extractEmbeddedSpec,
  formatResponse,
  indexOperations,
  listOperations,
  matchOperation,
  registerGarminTools,
  type LoadedSpec,
  type Stash,
} from "../src/integrations/garmin.js";
import {
  BUNDLE_PATH,
  GOOD_KEY,
  MockGarmin,
  baseSpec,
  bundleFor,
  specWithWrites,
} from "./helpers/mock-garmin.js";

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type RegisteredTool = {
  handler: (args: unknown) => Promise<ToolResult>;
  inputSchema: unknown;
  annotations?: Record<string, unknown>;
};
type InternalServer = McpServer & {
  _registeredTools: Record<string, RegisteredTool>;
  validateToolInput(tool: RegisteredTool, args: unknown, name: string): Promise<unknown>;
  executeToolHandler(tool: RegisteredTool, args: unknown, extra: unknown): Promise<ToolResult>;
};

const mock = new MockGarmin();

beforeAll(async () => {
  await mock.start();
});

afterAll(async () => {
  await mock.stop();
});

beforeEach(() => {
  mock.spec = baseSpec();
  mock.validKeys = new Set([GOOD_KEY]);
  mock.expireTokens();
  mock.requests = [];
  mock.specFetches = 0;
  mock.tokenExchanges = 0;
});

function specSource(opts: { ttlMs?: number; retryMs?: number } = {}): GarminSpecSource {
  return new GarminSpecSource({ docsUrl: () => mock.docsUrl, ...opts });
}

function loadedFrom(spec: Record<string, unknown>): LoadedSpec {
  return { spec, operations: indexOperations(spec), fetchedAt: new Date(), source: "test" };
}

type Harness = {
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
  tools: Record<string, RegisteredTool>;
  stashed: Array<{ data: Buffer; filename: string; contentType: string }>;
};

function harness(
  opts: {
    key?: string;
    spec?: GarminSpecSource;
    writeTools?: boolean;
    stash?: Stash | null;
  } = {},
): Harness {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  const stashed: Harness["stashed"] = [];
  const stash: Stash | undefined =
    opts.stash === null
      ? undefined
      : (opts.stash ??
        ((data, filename, contentType) => {
          stashed.push({ data, filename, contentType });
          return `https://coach.example.com/account/garmin/downloads/id${stashed.length}`;
        }));
  registerGarminTools(server, new GarminClient(opts.key ?? GOOD_KEY, mock.base), {
    spec: opts.spec ?? specSource(),
    writeTools: opts.writeTools ?? false,
    stash,
  });
  const internal = server as unknown as InternalServer;
  return {
    tools: internal._registeredTools,
    stashed,
    call: async (name, args) => {
      const tool = internal._registeredTools[name];
      if (!tool) throw new Error(`Tool '${name}' not registered`);
      const validated = await internal.validateToolInput(tool, args, name);
      return internal.executeToolHandler(tool, validated, {});
    },
  };
}

const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");

// ---------------------------------------------------------------------------

describe("spec extraction", () => {
  it("decodes every JS string escape", () => {
    expect(decodeJsSingleQuoted(String.raw`a\'b\"c\\d\ne\tf\x41é\u{1F600}`)).toBe(
      "a'b\"c\\d\ne\tfAé😀",
    );
  });

  it("round-trips a spec through a Garmin-style bundle, quotes and newlines included", () => {
    const spec = baseSpec();
    const out = extractEmbeddedSpec(bundleFor(spec));
    expect(out).toEqual(spec);
    const desc = (out.paths as Record<string, Record<string, Record<string, unknown>>>)[
      "/hrv-service/hrv/daily/{fromDate}/{toDate}"
    ]?.get?.description;
    expect(desc).toContain("Athlete's own nights");
    expect(desc).toContain('"wake-up"');
    expect(desc).toContain("\nSecond line.");
  });

  it("fails clearly when the bundle carries no spec", () => {
    expect(() => extractEmbeddedSpec("console.log(1)")).toThrow(/no embedded OpenAPI/);
    expect(() => extractEmbeddedSpec('JSON.parse(\'{"openapi":1')).toThrow(/unterminated/);
    expect(() => extractEmbeddedSpec('JSON.parse(\'{"openapi":"3"}\')')).toThrow(/no paths/);
  });

  it("finds same-origin bundles on the docs page and drops foreign ones", () => {
    const page = `<script src="https://cdn.other.example/a.js"></script><link href="${BUNDLE_PATH}"><script src="/app-123.js"></script>`;
    const urls = bundleUrls(page, "https://docs.example.com/x/swagger-docs/");
    expect(urls[0]).toBe(`https://docs.example.com${BUNDLE_PATH}`);
    expect(urls).toContain("https://docs.example.com/app-123.js");
    expect(urls.some((u) => u.includes("other.example"))).toBe(false);
  });
});

describe("operation index", () => {
  const ops = indexOperations(specWithWrites());

  it("flattens every method and merges path-level parameters", () => {
    expect(ops.map((o) => `${o.method} ${o.path}`)).toContain("POST /workout-service/workout");
    expect(ops.map((o) => `${o.method} ${o.path}`)).toContain(
      "DELETE /workout-service/workout/{workoutId}",
    );
    const hrv = ops.find((o) => o.path.startsWith("/hrv-service"));
    expect(hrv?.parameters.map((p) => p.name)).toEqual(["fromDate", "toDate"]);
  });

  it("prefers a literal path over a template and respects the method", () => {
    expect(
      matchOperation(ops, "GET", "/activity-service/activity/activityTypes/simple")?.path,
    ).toBe("/activity-service/activity/activityTypes/simple");
    expect(matchOperation(ops, "get", "/activity-service/activity/123")?.path).toBe(
      "/activity-service/activity/{activityId}",
    );
    expect(matchOperation(ops, "POST", "/activity-service/activity/123")).toBeUndefined();
    expect(matchOperation(ops, "GET", "/activity-service/activity/1/extra")).toBeUndefined();
  });

  it("describes an operation with $refs expanded and recursion cut", () => {
    const op = ops.find((o) => o.path.startsWith("/hrv-service"));
    if (!op) throw new Error("missing op");
    const doc = describeOperation(specWithWrites(), op);
    expect(doc).toContain('"title": "HrvSummaries"');
    expect(doc).toContain("lastNightAvg");
    expect(doc).toContain("HrvNight (recursive)");
    expect(doc).toContain("Max range 28 days");
  });

  it("lists operations by tag and filters by search", () => {
    const loaded = loadedFrom(baseSpec());
    const index = listOperations(loaded);
    expect(index).toContain("[HRV]");
    expect(index).toContain(
      "GET /hrv-service/hrv/daily/{fromDate}/{toDate} — HRV per night (path: fromDate*, toDate*)",
    );
    expect(index).toContain("6 operations");
    expect(index).not.toContain("garmin_api_request"); // no writes in this spec
    const filtered = listOperations(loaded, "activity");
    expect(filtered).toContain("Search activities");
    expect(filtered).not.toContain("HRV per night");
    expect(listOperations(loaded, "nothing-like-this")).toContain("No operation matches");
    expect(listOperations(loadedFrom(specWithWrites()))).toContain("garmin_api_request");
  });
});

describe("path safety", () => {
  it.each([
    ["hrv-service/hrv", /single '\/'/],
    ["//evil.example/x", /single '\/'/],
    ["/a?b=1", /query/],
    ["/a#frag", /query/],
    ["/a/../b", /'\.\.'/],
    ["/a/./b", /'\.'/],
    ["/a/%2e%2e/b", /encoded/],
    ["/a%2Fb", /encoded/],
    ["/a\\b", /backslash/],
    ["/a b", /whitespace/],
    ["/a\u0000b", /control/],
    [TOKEN_PATH, /token service/],
  ])("refuses %j", (path, why) => {
    expect(checkPath(path)).toMatch(why);
  });

  it("accepts ordinary API paths", () => {
    expect(checkPath("/hrv-service/hrv/daily/2026-11-01/2026-11-28")).toBeUndefined();
    expect(checkPath("/download-service/files/activity/12345")).toBeUndefined();
  });

  it("keeps requests on the API host", () => {
    const client = new GarminClient(GOOD_KEY, "https://api.example.com");
    expect(client.buildUrl("/x", { a: [1, 2], b: true }).toString()).toBe(
      "https://api.example.com/x?a=1&a=2&b=true",
    );
  });
});

describe("downloads", () => {
  it("names files safely", () => {
    expect(downloadName("/x/1", "application/zip", 'attachment; filename="123.zip"')).toBe(
      "123.zip",
    );
    expect(downloadName("/x/1", "", 'attachment; filename="../../etc/passwd"')).toBe(
      "etc_passwd.bin",
    );
    expect(
      downloadName("/download-service/files/activity/42", "application/x-zip-compressed"),
    ).toBe("garmin-activity-42.zip");
    expect(downloadName("/usersummary-service/v2/dailysummaries", "application/json")).toBe(
      "garmin-v2-dailysummaries.json",
    );
  });

  it("binds files to their user and expires them", async () => {
    const store = new DownloadStore(50, 1000);
    const id = store.put("u1", Buffer.from("abc"), "a.bin", "application/octet-stream");
    if (!id) throw new Error("not stored");
    expect(id.length).toBeGreaterThanOrEqual(32);
    expect(store.get(id, "u1")?.data.toString()).toBe("abc");
    expect(store.get(id, "u2")).toBeUndefined();
    await new Promise((r) => setTimeout(r, 70));
    expect(store.get(id, "u1")).toBeUndefined();
  });

  it("evicts the oldest files past the byte budget and refuses oversize ones", () => {
    const store = new DownloadStore(60_000, 10);
    const a = store.put("u1", Buffer.alloc(6), "a", "x");
    const b = store.put("u1", Buffer.alloc(6), "b", "x");
    expect(store.get(a ?? "", "u1")).toBeUndefined();
    expect(store.get(b ?? "", "u1")).toBeDefined();
    expect(store.put("u1", Buffer.alloc(11), "c", "x")).toBeUndefined();
    store.put("u2", Buffer.alloc(1), "d", "x");
    store.deleteUser("u1");
    expect(store.size).toBe(1);
  });
});

describe("response shaping", () => {
  const ok = (body: string | Buffer, contentType = "application/json", status = 200) => ({
    status,
    contentType,
    body: Buffer.isBuffer(body) ? body : Buffer.from(body),
  });

  it("returns JSON verbatim", () => {
    const r = formatResponse("GET", "/a", ok('{"x":1}'), undefined);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toBe('{"x":1}');
  });

  it("turns HTTP errors into tool errors with a hint", () => {
    const notFound = formatResponse("GET", "/a/1", ok("nope", "text/plain", 404), undefined);
    expect(notFound.isError).toBe(true);
    expect(text(notFound)).toMatch(/HTTP 404: nope.*path parameters/);
    const server = formatResponse("GET", "/a", ok("", "text/plain", 500), undefined);
    expect(text(server)).toMatch(/\(empty body\).*split a long date range/);
  });

  it("parks oversized text and binaries as downloads", () => {
    const stashed: string[] = [];
    const stash: Stash = (_d, filename) => {
      stashed.push(filename);
      return "https://coach.example.com/dl/1";
    };
    const big = JSON.stringify({ data: Array.from({ length: 100 }, () => "y".repeat(2000)) });
    expect(big.length).toBeGreaterThan(RESULT_MAX_CHARS);
    const r = formatResponse("GET", "/usersummary-service/v2/dailysummaries", ok(big), stash);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain("too large to show inline");
    expect(text(r)).toContain("data[100]");
    expect(text(r)).toContain("https://coach.example.com/dl/1");
    expect(stashed).toEqual(["garmin-v2-dailysummaries.json"]);

    const bin = formatResponse(
      "GET",
      "/f/1",
      ok(Buffer.from([1, 2, 3]), "application/octet-stream"),
      undefined,
    );
    expect(text(bin)).toContain("a file, not inline text");
    expect(text(bin)).toContain("No download link");
  });

  it("reports an empty success", () => {
    expect(text(formatResponse("DELETE", "/w/1", ok("", "", 204), undefined))).toContain(
      "HTTP 204, no content",
    );
  });
});

describe("spec source", () => {
  it("loads the spec from the docs page's bundle and caches it", async () => {
    const source = specSource();
    const loaded = await source.get();
    expect(loaded?.operations.length).toBe(6);
    expect(loaded?.source).toContain(BUNDLE_PATH);
    await source.get();
    expect(mock.specFetches).toBe(1);
  });

  it("follows Garmin's changes on refresh — a new endpoint needs no code change", async () => {
    const source = specSource({ ttlMs: 0 });
    expect(
      matchOperation((await source.get())?.operations ?? [], "GET", "/new-service/x"),
    ).toBeUndefined();
    const spec = baseSpec();
    (spec.paths as Record<string, unknown>)["/new-service/x"] = {
      get: { summary: "Brand new", responses: {} },
    };
    mock.spec = spec;
    expect(
      matchOperation((await source.get())?.operations ?? [], "GET", "/new-service/x")?.summary,
    ).toBe("Brand new");
  });

  it("keeps the last good spec when a refresh fails, and backs off", async () => {
    const source = specSource({ ttlMs: 0, retryMs: 60_000 });
    expect(await source.get()).toBeDefined();
    mock.spec = "broken";
    const again = await source.get();
    expect(again?.operations.length).toBe(6);
    expect(source.lastError).toMatch(/no OpenAPI document/);
    const fetches = mock.specFetches;
    await source.get(); // within the back-off window: no new fetch
    expect(mock.specFetches).toBe(fetches);
  });

  it("returns undefined with a reason when it never loaded", async () => {
    mock.spec = "broken";
    const source = specSource();
    expect(await source.get()).toBeUndefined();
    expect(source.lastError).toBeTruthy();
  });

  it("accepts a plain OpenAPI JSON document as the docs URL", async () => {
    const source = new GarminSpecSource({
      docsUrl: () => "https://docs.example.com/openapi.json",
      fetchText: async () => JSON.stringify(baseSpec()),
    });
    expect((await source.get())?.operations.length).toBe(6);
  });

  it("shares one in-flight fetch between concurrent callers", async () => {
    const source = specSource();
    await Promise.all([source.get(), source.get(), source.get()]);
    expect(mock.specFetches).toBe(1);
  });
});

describe("client", () => {
  it("validates keys through the token exchange", async () => {
    expect(await new GarminClient(GOOD_KEY, mock.base).validateKey()).toBe(true);
    expect(await new GarminClient("wrong", mock.base).validateKey()).toBe(false);
  });

  it("propagates an unreachable Garmin as an error, not as a rejected key", async () => {
    await expect(new GarminClient(GOOD_KEY, "http://127.0.0.1:1").validateKey()).rejects.toThrow();
  });
});

describe("tools", () => {
  it("registers read tools only, with correct annotations, unless writes are offered", () => {
    const { tools } = harness();
    expect(Object.keys(tools).sort()).toEqual(["garmin_api_endpoints", "garmin_api_get"]);
    expect(tools.garmin_api_get?.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: true,
    });
    const withWrites = harness({ writeTools: true }).tools;
    expect(withWrites.garmin_api_request?.annotations).toMatchObject({
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it("forwards a GET with path and query, exchanging the key once", async () => {
    const h = harness();
    const r = await h.call("garmin_api_get", {
      path: "/hrv-service/hrv/daily/2026-11-01/2026-11-28",
    });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(text(r))).toEqual({
      hrvSummaries: [
        { calendarDate: "2026-11-01", lastNightAvg: 61 },
        { calendarDate: "2026-11-28", lastNightAvg: 58 },
      ],
    });
    const q = await h.call("garmin_api_get", {
      path: "/activitylist-service/activities/search/activities",
      query: { limit: 5, activityType: ["running", "cycling"] },
    });
    expect(JSON.parse(text(q))).toEqual({
      query: [
        ["limit", "5"],
        ["activityType", "running"],
        ["activityType", "cycling"],
      ],
    });
    expect(mock.tokenExchanges).toBe(1);
    expect(mock.dataRequests().every((r) => r.auth === "Bearer tok-1")).toBe(true);
  });

  it("re-exchanges the key once when the token expired", async () => {
    const h = harness();
    await h.call("garmin_api_get", { path: "/activity-service/activity/activityTypes/simple" });
    mock.expireTokens();
    const r = await h.call("garmin_api_get", { path: "/activity-service/activity/1" });
    expect(JSON.parse(text(r))).toMatchObject({ activityId: 1 });
    expect(mock.tokenExchanges).toBe(2);
  });

  it("answers with reconnect guidance when the key itself is revoked", async () => {
    const h = harness();
    await h.call("garmin_api_get", { path: "/activity-service/activity/1" });
    mock.expireTokens();
    mock.validKeys.clear();
    const r = await h.call("garmin_api_get", { path: "/activity-service/activity/1" });
    expect(r.isError).toBeUndefined();
    expect(text(r)).toMatch(/reconnect Garmin on their account page/);
  });

  it("refuses operations the spec does not list, without calling Garmin", async () => {
    const h = harness();
    const unknown = await h.call("garmin_api_get", { path: "/activity-service/secret/1" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toContain("not an operation in Garmin's current spec");
    expect(text(unknown)).toContain("GET /activity-service/activity/{activityId}");
    const unsafe = await h.call("garmin_api_get", { path: "/a/../personalapitoken-service/x" });
    expect(text(unsafe)).toContain("'..'");
    const token = await h.call("garmin_api_get", { path: TOKEN_PATH });
    expect(text(token)).toContain("token service");
    expect(mock.dataRequests()).toHaveLength(0);
    expect(mock.tokenExchanges).toBe(0);
  });

  it("passes Garmin's HTTP errors through as tool errors", async () => {
    const h = harness();
    const r = await h.call("garmin_api_get", { path: "/activity-service/activity/404" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("HTTP 404");
    expect(text(r)).toContain("Activity not found");
    const long = await h.call("garmin_api_get", {
      path: "/usersummary-service/v2/dailysummaries",
      query: { startDate: "2025-01-01", endDate: "2026-01-01", days: 365 },
    });
    expect(text(long)).toMatch(/HTTP 500.*split a long date range/);
  });

  it("parks the zipped activity original as a download and lists its contents", async () => {
    const h = harness();
    const r = await h.call("garmin_api_get", { path: "/download-service/files/activity/12345" });
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain("12345_ACTIVITY.fit (500 bytes)");
    expect(text(r)).toContain("https://coach.example.com/account/garmin/downloads/id1");
    expect(h.stashed[0]?.filename).toBe("12345.zip");
    expect(Buffer.compare(h.stashed[0]?.data ?? Buffer.alloc(0), Buffer.from(mock.zip))).toBe(0);
  });

  it("parks an oversized JSON result instead of flooding the conversation", async () => {
    const h = harness();
    const r = await h.call("garmin_api_get", {
      path: "/usersummary-service/v2/dailysummaries",
      query: { startDate: "2026-09-01", endDate: "2026-11-28", days: 89 },
    });
    expect(text(r)).toContain("too large to show inline");
    expect(h.stashed[0]?.contentType).toBe("application/json");
  });

  it("still forwards GETs when the spec never loaded, but refuses writes", async () => {
    mock.spec = "broken";
    const h = harness({ writeTools: true });
    const r = await h.call("garmin_api_get", { path: "/activity-service/activity/7" });
    expect(JSON.parse(text(r))).toMatchObject({ activityId: 7 });
    const w = await h.call("garmin_api_request", {
      method: "POST",
      path: "/workout-service/workout",
      body: {},
    });
    expect(w.isError).toBe(true);
    expect(text(w)).toContain("spec is unavailable");
    const docs = await h.call("garmin_api_endpoints", {});
    expect(docs.isError).toBe(true);
    expect(text(docs)).toContain("could not be loaded");
  });

  it("documents the API from the live spec", async () => {
    const h = harness();
    const index = text(await h.call("garmin_api_endpoints", {}));
    expect(index).toContain("Garmin Connect Personal API");
    expect(index).toContain("GET /download-service/files/activity/{activityId}");
    const search = text(await h.call("garmin_api_endpoints", { search: "hrv" }));
    expect(search).toContain("1 matching");
    const op = text(
      await h.call("garmin_api_endpoints", {
        operation: "GET /hrv-service/hrv/daily/2026-11-01/2026-11-07",
      }),
    );
    expect(op).toContain('"path": "/hrv-service/hrv/daily/{fromDate}/{toDate}"');
    expect(op).toContain("lastNightAvg");
    const literal = text(
      await h.call("garmin_api_endpoints", {
        operation: "/activity-service/activity/activityTypes/simple",
      }),
    );
    expect(literal).toContain("Activity types");
    expect(literal).not.toContain("One activity");
    const missing = await h.call("garmin_api_endpoints", { operation: "GET /nope" });
    expect(missing.isError).toBe(true);
    const malformed = await h.call("garmin_api_endpoints", { operation: "fetch everything" });
    expect(malformed.isError).toBe(true);
  });

  it("sends writes Garmin's spec offers, with a JSON body, and refuses the rest", async () => {
    mock.spec = specWithWrites();
    const h = harness({ writeTools: true });
    const created = await h.call("garmin_api_request", {
      method: "POST",
      path: "/workout-service/workout",
      body: { workoutName: "Tempo" },
    });
    expect(JSON.parse(text(created))).toEqual({
      workoutId: 777,
      received: { workoutName: "Tempo" },
    });
    const post = mock.requests.find(
      (r) => r.method === "POST" && r.url === "/workout-service/workout",
    );
    expect(post?.auth).toMatch(/^Bearer tok-/);

    const deleted = await h.call("garmin_api_request", {
      method: "DELETE",
      path: "/workout-service/workout/777",
    });
    expect(text(deleted)).toContain("HTTP 204, no content");

    const wrongMethod = await h.call("garmin_api_request", {
      method: "PUT",
      path: "/workout-service/workout",
      body: {},
    });
    expect(text(wrongMethod)).toContain("PUT is not offered for /workout-service/workout");
    const badMethod = await h
      .call("garmin_api_request", { method: "GET", path: "/workout-service/workout" })
      .catch((err: unknown) => ({ content: [{ type: "text", text: String(err) }], isError: true }));
    expect(badMethod.isError).toBe(true);
  });
});
