// The multi-user server with a stand-in login, for the README's screenshots (scripts/screenshots.py)
// and for looking at a page by hand. Everybody who signs in is the made-up alex@example.com, so it
// listens on 127.0.0.1 only and keeps its data in the directory given as the first argument.
import { buildHttpServer, createContext, loadServeConfig } from "../src/serve.js";
import { MockIssuer } from "../tests/helpers/mock-oidc.js";

const [dataDir, port = "18791"] = process.argv.slice(2);
if (!dataDir) throw new Error("usage: demo-server.ts <scratch data dir> [port]");

const issuer = new MockIssuer();
issuer.nextIdentity = { sub: "demo", email: "alex@example.com", name: "Alex" };
await issuer.start();
Object.assign(process.env, {
  DATA_DIR: dataDir,
  SEED_DIR: "seed-template",
  PORT: port,
  PUBLIC_URL: `http://127.0.0.1:${port}`,
  OIDC_ISSUER: issuer.url,
  OIDC_CLIENT_ID: "test-client",
  OIDC_CLIENT_SECRET: "test-secret",
  ALLOWED_EMAILS: "alex@example.com",
  SECRETS_KEY: Buffer.alloc(32).toString("base64"),
});
const { ctx, mcpSessions } = createContext(loadServeConfig());
buildHttpServer(ctx, mcpSessions).listen(Number(port), "127.0.0.1", () => console.log("ready"));
