// coaching-mcp/tests/apps-proxy.test.ts — prefix rewriting for proxied apps.
// The proxy moves root-absolute URLs onto /apps/<name> so a dashboard that only
// emits href="/…" still works behind it. An app that reads the
// X-Forwarded-Prefix we send and prefixes its own URLs must not be prefixed a
// second time: /apps/x/apps/x/… breaks every link and redirect on the page.
import { describe, expect, it } from "vitest";
import {
  crossSiteWrite,
  isUnderPrefix,
  parseProtectedApps,
  rewriteHtmlPrefix,
  stripOwnCookies,
  upstreamRequest,
  withPrefix,
} from "../src/apps-proxy.js";

const PREFIX = "/apps/dashboard";

describe("isUnderPrefix", () => {
  it("accepts the prefix itself and paths below it", () => {
    expect(isUnderPrefix(PREFIX, PREFIX)).toBe(true);
    expect(isUnderPrefix(PREFIX, `${PREFIX}/settings`)).toBe(true);
    expect(isUnderPrefix(PREFIX, `${PREFIX}?page=2`)).toBe(true);
    expect(isUnderPrefix(PREFIX, `${PREFIX}#top`)).toBe(true);
  });

  it("requires a segment boundary, so a longer sibling does not count", () => {
    expect(isUnderPrefix("/apps", "/appstore/x")).toBe(false);
    expect(isUnderPrefix(PREFIX, `${PREFIX}-old/settings`)).toBe(false);
  });

  it("rejects unrelated roots", () => {
    expect(isUnderPrefix(PREFIX, "/settings")).toBe(false);
    expect(isUnderPrefix(PREFIX, "/")).toBe(false);
  });
});

describe("withPrefix", () => {
  it("prefixes an unprefixed URL", () => {
    expect(withPrefix(PREFIX, "/settings")).toBe(`${PREFIX}/settings`);
  });

  it("is idempotent", () => {
    const once = withPrefix(PREFIX, "/settings");
    expect(withPrefix(PREFIX, once)).toBe(once);
  });

  it("leaves an app's own already-prefixed redirect alone", () => {
    expect(withPrefix(PREFIX, `${PREFIX}/setup`)).toBe(`${PREFIX}/setup`);
  });
});

describe("rewriteHtmlPrefix", () => {
  it("prefixes navigation, assets, forms and htmx attributes", () => {
    const html = [
      '<link href="/static/app.css">',
      '<img src="/static/logo.svg">',
      '<a href="/settings">Settings</a>',
      '<form action="/logout">',
      '<button hx-post="/api/sync">',
    ].join("\n");
    const out = rewriteHtmlPrefix(html, PREFIX);
    expect(out).toContain(`href="${PREFIX}/static/app.css"`);
    expect(out).toContain(`src="${PREFIX}/static/logo.svg"`);
    expect(out).toContain(`href="${PREFIX}/settings"`);
    expect(out).toContain(`action="${PREFIX}/logout"`);
    expect(out).toContain(`hx-post="${PREFIX}/api/sync"`);
  });

  it("leaves an app's own prefixed output untouched", () => {
    const html = `<a href="${PREFIX}/settings">S</a><form action="${PREFIX}/login">`;
    expect(rewriteHtmlPrefix(html, PREFIX)).toBe(html);
  });

  it("is idempotent over a whole document", () => {
    const html = '<a href="/a">a</a><a href="/b">b</a><img src="/c.png">';
    const once = rewriteHtmlPrefix(html, PREFIX);
    expect(rewriteHtmlPrefix(once, PREFIX)).toBe(once);
  });

  it("does not touch absolute or protocol-relative URLs", () => {
    const html = '<a href="https://example.com/x">x</a><script src="//cdn.example.com/y.js">';
    expect(rewriteHtmlPrefix(html, PREFIX)).toBe(html);
  });

  it("does not touch fragments, queries or relative URLs", () => {
    const html = '<a href="#top">t</a><a href="?page=2">p</a><a href="sub/page">s</a>';
    expect(rewriteHtmlPrefix(html, PREFIX)).toBe(html);
  });

  it("rewrites every occurrence, not just the first", () => {
    const out = rewriteHtmlPrefix('<a href="/a"><a href="/b"><a href="/c">', PREFIX);
    expect(out.match(new RegExp(PREFIX, "g"))?.length).toBe(3);
  });
});

describe("parseProtectedApps", () => {
  it("takes no base path and no header by default", () => {
    const [app] = parseProtectedApps({ PROTECTED_APPS: "dash=http://dash:8080/" });
    expect(app).toMatchObject({ name: "dash", url: "http://dash:8080", basePath: "" });
    expect(app?.header).toBeUndefined();
  });

  it("reads a base path from the target URL", () => {
    const [app] = parseProtectedApps({ PROTECTED_APPS: "dash=http://dash:8080/tools/dash/" });
    expect(app?.basePath).toBe("/tools/dash");
  });

  it("rejects a query or fragment on the target", () => {
    expect(() => parseProtectedApps({ PROTECTED_APPS: "dash=http://dash:8080/x?y=1" })).toThrow();
  });

  it("reads the per-app header, lowercasing its name", () => {
    const [app] = parseProtectedApps({
      PROTECTED_APPS: "my-dash=http://dash:8080",
      PROTECTED_APP_MY_DASH_HEADER: "X-Proxy-Secret: a:b c",
    });
    expect(app?.header).toEqual({ name: "x-proxy-secret", value: "a:b c" });
  });

  it("refuses headers it must control itself, and malformed ones", () => {
    for (const bad of [
      "Host: x",
      "X-Forwarded-Prefix: /x",
      "Connection: close",
      "no-colon",
      "X-A:",
    ]) {
      expect(() =>
        parseProtectedApps({ PROTECTED_APPS: "d=http://d:1", PROTECTED_APP_D_HEADER: bad }),
      ).toThrow();
    }
  });
});

describe("upstreamRequest", () => {
  const app = {
    name: "d",
    url: "http://d:1/base",
    basePath: "/base",
    header: { name: "x-proxy-secret", value: "real" },
    emails: new Set<string>(),
  };

  it("prepends the base path and sets the prefix", () => {
    const { path, headers } = upstreamRequest(app, "/apps/d", "/x?q=1", {}, "a@example.com");
    expect(path).toBe("/base/x?q=1");
    expect(headers["x-forwarded-prefix"]).toBe("/apps/d");
    expect(headers.host).toBe("d:1");
  });

  it("forwards the app's root as the bare base path, so a trailing-slash redirect cannot loop", () => {
    expect(upstreamRequest(app, "/apps/d", "/", {}, "a@example.com").path).toBe("/base");
    expect(upstreamRequest(app, "/apps/d", "/?x=1", {}, "a@example.com").path).toBe("/base?x=1");
    expect(
      upstreamRequest({ ...app, basePath: "" }, "/apps/d", "/", {}, "a@example.com").path,
    ).toBe("/");
  });

  it("replaces a client-sent copy of the app header", () => {
    const { headers } = upstreamRequest(
      app,
      "/apps/d",
      "/",
      { "x-proxy-secret": "forged" },
      "a@example.com",
    );
    expect(headers["x-proxy-secret"]).toBe("real");
  });

  it("names the signed-in user and drops a client-sent name", () => {
    const { headers } = upstreamRequest(
      app,
      "/apps/d",
      "/",
      { "x-forwarded-email": "forged@example.com" },
      "Alice@Example.com",
    );
    expect(headers["x-forwarded-email"]).toBe("alice@example.com");
  });

  it("forwards the app's cookies but never this server's own", () => {
    const { headers } = upstreamRequest(
      app,
      "/apps/d",
      "/",
      {
        cookie: "account_session=secret; dash_sid=abc; lang=de",
      },
      "a@example.com",
    );
    expect(headers.cookie).toBe("dash_sid=abc");
    const none = upstreamRequest(
      app,
      "/apps/d",
      "/",
      { cookie: "account_session=secret" },
      "a@example.com",
    );
    expect(none.headers.cookie).toBeUndefined();
  });
});

describe("stripOwnCookies", () => {
  it("keeps other cookies, including ones whose name merely contains an own name", () => {
    expect(stripOwnCookies("my_account_session=1; account_session=2")).toBe("my_account_session=1");
    expect(stripOwnCookies(" lang = de ;x=1")).toBe("x=1");
    expect(stripOwnCookies(undefined)).toBeUndefined();
    expect(stripOwnCookies("flag")).toBe("flag");
  });
});

describe("crossSiteWrite", () => {
  it("refuses a browser write from any other origin, sibling subdomains included", () => {
    expect(crossSiteWrite("POST", "same-site")).toBe(true);
    expect(crossSiteWrite("DELETE", "cross-site")).toBe(true);
    expect(crossSiteWrite("POST", "none")).toBe(true);
  });

  it("allows same-origin writes, reads from anywhere, and clients without the header", () => {
    expect(crossSiteWrite("POST", "same-origin")).toBe(false);
    expect(crossSiteWrite("GET", "cross-site")).toBe(false);
    expect(crossSiteWrite("POST", undefined)).toBe(false);
  });
});
