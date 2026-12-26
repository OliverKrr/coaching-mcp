import type Database from "better-sqlite3";
import type { OidcProvider } from "./auth/oidc.js";
import type { NotifyService } from "./notify.js";
import type { TenantManager } from "./tenancy.js";

export type ProtectedApp = {
  name: string;
  url: string;
  /** Path part of `url` ("" for none), put in front of every forwarded path. */
  basePath: string;
  /** Extra request header sent upstream on every request, e.g. a shared secret. */
  header?: { name: string; value: string };
  /** Lowercased emails allowed to reach this app — login alone is not enough. */
  emails: Set<string>;
};

export type ServeConfig = {
  dataDir: string;
  seedDir: string;
  port: number;
  /** External base URL including any reverse-proxy path prefix, no trailing slash. */
  publicUrl: string;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  /** Web session lifetime after a sign-in that started at a protected app. */
  appSessionTtlSec: number;
  /** Master key for the per-user secret store; absent → integrations disabled. */
  secretsKey?: Buffer;
  /** Internal web apps served behind the login at /apps/<name>/. */
  apps: ProtectedApp[];
  /** Default per-user storage quota in MB (users.quota_mb overrides). */
  quotaDefaultMb: number;
  /** Public contact for setup questions (an email or URL), shown in the AI setup guide. */
  operatorContact?: string;
  /** OIDC issuer URL, for naming the sign-in provider on public pages. */
  oidcIssuer?: string;
};

export type ServeContext = {
  cfg: ServeConfig;
  authDb: Database.Database;
  oidc: OidcProvider;
  tenants: TenantManager;
  notify: NotifyService;
  log: (msg: string) => void;
};
