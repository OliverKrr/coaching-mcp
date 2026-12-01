// Mock of the Garmin Connect Personal API and its Swagger docs page, on
// 127.0.0.1 (tests never touch the network). The docs page links a JS bundle
// that embeds the OpenAPI document as JSON.parse('…'), the way Garmin ships it.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { strToU8, zipSync } from "fflate";

export const GOOD_KEY = "good-garmin-key";
export const BUNDLE_PATH =
  "/component---src-pages-gc-developer-program-personal-swagger-docs-js-0123abcd.js";

type Json = Record<string, unknown>;

/** A spec shaped like Garmin's: tags, path and query params, $refs, a zip download. */
export function baseSpec(): Json {
  return {
    openapi: "3.0.1",
    info: { title: "Garmin Connect Personal API", version: "1.0" },
    servers: [{ url: "https://personal.connectapi.example" }],
    tags: [{ name: "HRV" }, { name: "Activities" }],
    paths: {
      "/hrv-service/hrv/daily/{fromDate}/{toDate}": {
        parameters: [
          { name: "fromDate", in: "path", required: true, schema: { type: "string" } },
          { name: "toDate", in: "path", required: true, schema: { type: "string" } },
        ],
        get: {
          tags: ["HRV"],
          summary: "HRV per night",
          description: 'Max range 28 days. Athlete\'s own nights — "wake-up" date.\nSecond line.',
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/HrvSummaries" } },
              },
            },
          },
        },
      },
      "/activity-service/activity/{activityId}": {
        get: {
          tags: ["Activities"],
          summary: "One activity",
          parameters: [
            { name: "activityId", in: "path", required: true, schema: { type: "integer" } },
          ],
          responses: { "200": { description: "ok" } },
        },
      },
      "/activity-service/activity/activityTypes/simple": {
        get: {
          tags: ["Activities"],
          summary: "Activity types",
          responses: { "200": { description: "ok" } },
        },
      },
      "/activitylist-service/activities/search/activities": {
        get: {
          tags: ["Activities"],
          summary: "Search activities",
          parameters: [
            { name: "limit", in: "query", schema: { type: "integer" } },
            { name: "activityType", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "ok" } },
        },
      },
      "/download-service/files/activity/{activityId}": {
        get: {
          tags: ["Activities"],
          summary: "Original activity file",
          parameters: [{ name: "activityId", in: "path", required: true }],
          responses: {
            "200": { description: "zip", content: { "application/x-zip-compressed": {} } },
          },
        },
      },
      "/usersummary-service/v2/dailysummaries": {
        get: {
          tags: ["Summaries"],
          summary: "Daily summaries",
          parameters: [
            { name: "startDate", in: "query", required: true },
            { name: "endDate", in: "query", required: true },
          ],
          responses: { "200": { description: "ok" } },
        },
      },
    },
    components: {
      schemas: {
        HrvSummaries: {
          type: "object",
          properties: {
            hrvSummaries: { type: "array", items: { $ref: "#/components/schemas/HrvNight" } },
          },
        },
        HrvNight: {
          type: "object",
          properties: {
            calendarDate: { type: "string" },
            lastNightAvg: { type: "integer" },
            previous: { $ref: "#/components/schemas/HrvNight" },
          },
        },
      },
    },
  };
}

/** The spec plus a write operation, as Garmin might add one. */
export function specWithWrites(): Json {
  const spec = baseSpec();
  (spec.paths as Json)["/workout-service/workout"] = {
    post: {
      tags: ["Workouts"],
      summary: "Create a workout",
      requestBody: {
        content: { "application/json": { schema: { type: "object" } } },
      },
      responses: { "200": { description: "ok" } },
    },
  };
  (spec.paths as Json)["/workout-service/workout/{workoutId}"] = {
    delete: {
      tags: ["Workouts"],
      summary: "Delete a workout",
      parameters: [{ name: "workoutId", in: "path", required: true }],
      responses: { "204": { description: "deleted" } },
    },
  };
  return spec;
}

/** Encode a spec as Garmin's bundle does: a JSON text inside a JS single-quoted literal. */
export function bundleFor(spec: Json): string {
  const literal = JSON.stringify(spec).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  return `"use strict";(self.webpackChunk=self.webpackChunk||[]).push([[42],{7:function(e){e.exports=JSON.parse('${literal}')}}]);`;
}

export type Recorded = { method: string; url: string; auth?: string; body: string };

export class MockGarmin {
  server: Server;
  base = "";
  spec: Json | "broken" = baseSpec();
  validKeys = new Set([GOOD_KEY]);
  /** Tokens the data endpoints accept. */
  validTokens = new Set<string>();
  tokenExchanges = 0;
  specFetches = 0;
  requests: Recorded[] = [];
  zip = zipSync({ "12345_ACTIVITY.fit": strToU8("FIT-BYTES-".repeat(50)) });

  constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => this.handle(req, res, Buffer.concat(chunks).toString()));
    });
  }

  get docsUrl(): string {
    return `${this.base}/docs/swagger-docs/`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const addr = this.server.address();
    if (addr === null || typeof addr === "string") throw new Error("no port");
    this.base = `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Invalidate every issued token, as an expiry would. */
  expireTokens(): void {
    this.validTokens.clear();
  }

  dataRequests(): Recorded[] {
    return this.requests.filter(
      (r) =>
        !r.url.startsWith("/docs/") &&
        !r.url.startsWith("/component---") &&
        !r.url.includes("personalapitoken"),
    );
  }

  private handle(req: IncomingMessage, res: ServerResponse, body: string): void {
    const url = new URL(req.url ?? "/", "http://garmin");
    const method = req.method ?? "GET";
    this.requests.push({ method, url: req.url ?? "/", auth: req.headers.authorization, body });
    const json = (status: number, value: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

    if (url.pathname === "/docs/swagger-docs/") {
      this.specFetches++;
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(
          `<!doctype html><html><head><script src="https://cdn.elsewhere.example/x.js"></script>` +
            `<link as="script" rel="preload" href="${BUNDLE_PATH}"/></head><body>Swagger</body></html>`,
        );
      return;
    }
    if (url.pathname === BUNDLE_PATH) {
      if (this.spec === "broken") {
        res.writeHead(200, { "content-type": "application/javascript" }).end("console.log(1)");
        return;
      }
      res.writeHead(200, { "content-type": "application/javascript" }).end(bundleFor(this.spec));
      return;
    }
    if (url.pathname === "/personalapitoken-service/personal-api/personal-api-key/token") {
      const key = /^ApiKey (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (method !== "POST" || !this.validKeys.has(key)) {
        res.writeHead(401).end("invalid key");
        return;
      }
      this.tokenExchanges++;
      const token = `tok-${this.tokenExchanges}`;
      this.validTokens.add(token);
      res.writeHead(200, { "content-type": "text/plain" }).end(`${token}\n`);
      return;
    }

    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (!this.validTokens.has(bearer)) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const p = url.pathname;
    let m: RegExpExecArray | null;
    if (method === "GET" && (m = /^\/hrv-service\/hrv\/daily\/([^/]+)\/([^/]+)$/.exec(p))) {
      json(200, {
        hrvSummaries: [
          { calendarDate: m[1], lastNightAvg: 61 },
          { calendarDate: m[2], lastNightAvg: 58 },
        ],
      });
    } else if (method === "GET" && p === "/activity-service/activity/activityTypes/simple") {
      json(200, [{ typeKey: "running" }]);
    } else if (method === "GET" && (m = /^\/activity-service\/activity\/(\d+)$/.exec(p))) {
      if (m[1] === "404") json(404, { message: "Activity not found" });
      else json(200, { activityId: Number(m[1]), activityName: "Morning Run" });
    } else if (method === "GET" && p === "/activitylist-service/activities/search/activities") {
      json(200, { query: [...url.searchParams.entries()] });
    } else if (method === "GET" && (m = /^\/download-service\/files\/activity\/(\d+)$/.exec(p))) {
      res
        .writeHead(200, {
          "content-type": "application/x-zip-compressed",
          "content-disposition": `attachment; filename="${m[1]}.zip"`,
        })
        .end(Buffer.from(this.zip));
    } else if (method === "GET" && p === "/usersummary-service/v2/dailysummaries") {
      const days = Number(url.searchParams.get("days") ?? "1");
      if (days > 90) {
        res.writeHead(500).end("Internal Server Error");
        return;
      }
      json(200, {
        data: Array.from({ length: days }, (_, i) => ({ day: i, filler: "x".repeat(2000) })),
      });
    } else if (method === "POST" && p === "/workout-service/workout") {
      json(200, { workoutId: 777, received: JSON.parse(body || "null") as unknown });
    } else if (method === "DELETE" && /^\/workout-service\/workout\/\d+$/.test(p)) {
      res.writeHead(204).end();
    } else {
      res.writeHead(404).end("no such endpoint");
    }
  }
}
