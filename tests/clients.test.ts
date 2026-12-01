// coaching-mcp/tests/clients.test.ts — naming connected AI apps and
// validating client metadata documents (no network).
import { describe, expect, it } from "vitest";
import { clientLabel } from "../src/account.js";
import { isMetadataClientId, parseMetadataDocument } from "../src/auth/cimd.js";

describe("clientLabel", () => {
  it("prefers the registered name", () => {
    expect(clientLabel({ clientId: "abc", clientName: "ChatGPT", redirectUris: [] })).toBe(
      "ChatGPT",
    );
  });

  it("falls back to the hosts the app returns to", () => {
    expect(
      clientLabel({
        clientId: "abc",
        clientName: null,
        redirectUris: ["https://claude.example/api/mcp/auth_callback", "https://claude.example/x"],
      }),
    ).toBe("claude.example");
    expect(
      clientLabel({
        clientId: "https://chatgpt.example/oauth/client.json",
        clientName: null,
        redirectUris: [],
      }),
    ).toBe("chatgpt.example");
  });

  it("is empty when nothing identifies the app", () => {
    expect(
      clientLabel({ clientId: "abc", clientName: null, redirectUris: ["cursor://callback"] }),
    ).toBe("");
  });
});

describe("client metadata documents", () => {
  const id = "https://app.example/oauth/client.json";

  it("recognises URL client ids", () => {
    expect(isMetadataClientId(id)).toBe(true);
    expect(isMetadataClientId("Zx81kq0")).toBe(false);
  });

  it("accepts a valid document and trims its name", () => {
    expect(
      parseMetadataDocument(id, {
        client_id: id,
        client_name: `  ${"N".repeat(150)}  `,
        redirect_uris: ["https://app.example/cb", 7],
      }),
    ).toEqual({
      redirectUris: ["https://app.example/cb"],
      clientName: "N".repeat(100),
      clientUri: undefined,
    });
  });

  it("accepts a singular auth method of none, refuses one without none", () => {
    const base = { client_id: id, redirect_uris: ["https://app.example/cb"] };
    expect(typeof parseMetadataDocument(id, { ...base, token_endpoint_auth_method: "none" })).toBe(
      "object",
    );
    expect(
      parseMetadataDocument(id, { ...base, token_endpoint_auth_method: "client_secret_basic" }),
    ).toMatch(/token_endpoint_auth_method/);
  });

  it("reads the supported-methods list, not just the preferred method", () => {
    const doc = {
      client_id: id,
      redirect_uris: ["https://app.example/cb"],
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    };
    expect(typeof parseMetadataDocument(id, doc)).toBe("object");
    expect(
      parseMetadataDocument(id, {
        ...doc,
        token_endpoint_auth_methods_supported: ["private_key_jwt"],
      }),
    ).toMatch(/token_endpoint_auth_method/);
  });

  it("refuses malformed documents", () => {
    expect(parseMetadataDocument(id, [])).toMatch(/not a JSON object/);
    expect(parseMetadataDocument(id, { client_id: id })).toMatch(/no redirect_uris/);
  });
});
