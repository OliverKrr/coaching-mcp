import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createToolUsageSchema, pruneToolUsage } from "../telemetry.js";

/**
 * Central auth database (DATA_DIR/auth.db): user registry, DCR clients,
 * in-flight authorization state, opaque token store, account-page sessions.
 *
 * Every secret handed to a client (auth codes, access/refresh tokens) is
 * stored only as a SHA-256 hash; web-session ids are random 256-bit values
 * stored server-side, so possession of the DB alone never yields a usable
 * credential.
 */

export type UserStatus = "active" | "pending" | "rejected" | "disabled";

export type User = {
  id: string;
  email: string;
  oidc_sub: string | null;
  /** Membership state — only 'active' users may log in and get a coaching DB. */
  status: UserStatus;
  /** Display name from the IdP profile, for the admin page. */
  name: string | null;
  /** Per-user storage quota override in MB; NULL = server default. */
  quota_mb: number | null;
  /** Telegram chat linked via the opt-in deep link; NULL = not linked. */
  telegram_chat_id: string | null;
  created_at: string;
  last_login_at: string | null;
};

export type QuotaRequest = {
  user_id: string;
  reason: string;
  usage_bytes: number;
  quota_mb: number;
  created_at: string;
};

export type IssuedTokens = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
};

export function openAuthDatabase(dataDir: string): Database.Database {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, "auth.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			email TEXT NOT NULL UNIQUE,
			oidc_sub TEXT UNIQUE,
			status TEXT NOT NULL DEFAULT 'active',
			name TEXT,
			quota_mb INTEGER,
			telegram_chat_id TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_login_at TEXT
		);
		CREATE TABLE IF NOT EXISTS clients (
			client_id TEXT PRIMARY KEY,
			redirect_uris TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE TABLE IF NOT EXISTS pending_auth (
			state TEXT PRIMARY KEY,
			payload TEXT NOT NULL,
			expires_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS auth_codes (
			code_hash TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			client_id TEXT NOT NULL,
			redirect_uri TEXT NOT NULL,
			code_challenge TEXT NOT NULL,
			expires_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS tokens (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id TEXT NOT NULL,
			client_id TEXT NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
			token_hash TEXT NOT NULL UNIQUE,
			expires_at INTEGER NOT NULL,
			revoked_at INTEGER,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_used_at TEXT
		);
		CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);
		CREATE TABLE IF NOT EXISTS web_sessions (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			csrf TEXT NOT NULL,
			expires_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS gateways (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			name TEXT NOT NULL,
			url TEXT NOT NULL,
			prefix TEXT NOT NULL DEFAULT '',
			auth_kind TEXT NOT NULL DEFAULT 'none' CHECK (auth_kind IN ('none','bearer','oauth')),
			status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','connected','needs_auth','error')),
			last_error TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			last_connected_at TEXT
		);
		CREATE INDEX IF NOT EXISTS gateways_user ON gateways(user_id);
		CREATE TABLE IF NOT EXISTS gateway_pending (
			state TEXT PRIMARY KEY,
			gateway_id TEXT NOT NULL,
			user_id TEXT NOT NULL,
			code_verifier TEXT,
			expires_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS telegram_links (
			token_hash TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			expires_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS quota_requests (
			user_id TEXT PRIMARY KEY,
			reason TEXT NOT NULL,
			usage_bytes INTEGER NOT NULL,
			quota_mb INTEGER NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE TABLE IF NOT EXISTS capture_keys (
			user_id TEXT PRIMARY KEY,
			key_hash TEXT NOT NULL UNIQUE,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE TABLE IF NOT EXISTS captured_notes (
			user_id TEXT NOT NULL,
			note_id TEXT NOT NULL,
			captured_at INTEGER NOT NULL,
			PRIMARY KEY (user_id, note_id)
		);
	`);
  migrateUsersTable(db);
  migrateClientsTable(db);
  createToolUsageSchema(db);
  pruneToolUsage(db);
  return db;
}

/**
 * Additive users-table migration: DBs created before the membership columns
 * gain them in place. DEFAULT 'active' deliberately grandfathers every
 * pre-existing user — they were allowlisted when the row was created.
 */
function migrateUsersTable(db: Database.Database): void {
  const existing = new Set(
    (db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  const wanted: Array<[string, string]> = [
    ["status", "TEXT NOT NULL DEFAULT 'active'"],
    ["name", "TEXT"],
    ["quota_mb", "INTEGER"],
    ["telegram_chat_id", "TEXT"],
  ];
  for (const [column, decl] of wanted) {
    if (!existing.has(column)) db.exec(`ALTER TABLE users ADD COLUMN ${column} ${decl}`);
  }
}

/**
 * Additive clients-table migration: the display name a client registered
 * with (DCR `client_name`, or the name in its metadata document) and where the
 * registration came from, so the account page can list connected AI apps.
 */
function migrateClientsTable(db: Database.Database): void {
  const existing = new Set(
    (db.prepare("PRAGMA table_info(clients)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  const wanted: Array<[string, string]> = [
    ["client_name", "TEXT"],
    ["client_uri", "TEXT"],
    ["kind", "TEXT NOT NULL DEFAULT 'dcr'"],
    ["fetched_at", "INTEGER"],
  ];
  for (const [column, decl] of wanted) {
    if (!existing.has(column)) db.exec(`ALTER TABLE clients ADD COLUMN ${column} ${decl}`);
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function newUserId(): string {
  return `u_${randomBytes(6).toString("hex")}`;
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function pruneExpired(db: Database.Database): void {
  const t = now();
  db.prepare("DELETE FROM pending_auth WHERE expires_at < ?").run(t);
  db.prepare("DELETE FROM auth_codes WHERE expires_at < ?").run(t);
  db.prepare("DELETE FROM web_sessions WHERE expires_at < ?").run(t);
  db.prepare("DELETE FROM gateway_pending WHERE expires_at < ?").run(t);
  db.prepare("DELETE FROM telegram_links WHERE expires_at < ?").run(t);
  // Expired/revoked tokens are kept 30 days for refresh-reuse detection, then dropped.
  db.prepare("DELETE FROM tokens WHERE expires_at < ? - 2592000").run(t);
}

// ---------------------------------------------------------------------------
// users

export function getUser(db: Database.Database, id: string): User | undefined {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) as User | undefined;
}

/**
 * Find-or-create on a verified IdP login. Matches by stable `sub` first (so an
 * email change at the IdP updates the row), then adopts a pre-created row by
 * email (import path: operator-created rows have no sub until first login).
 * Only called once membership is settled — it forces status to 'active'
 * (bootstrap-allowlisted and admin logins auto-approve a pending row).
 */
export function upsertUserOnLogin(
  db: Database.Database,
  { sub, email, name }: { sub: string; email: string; name?: string },
): User {
  const existing = findUserBySubOrEmail(db, sub, email);
  if (existing) {
    db.prepare(
      "UPDATE users SET email = ?, oidc_sub = ?, name = COALESCE(?, name), status = 'active', last_login_at = datetime('now') WHERE id = ?",
    ).run(email, sub, name ?? null, existing.id);
    return getUser(db, existing.id) as User;
  }
  const id = newUserId();
  db.prepare(
    "INSERT INTO users (id, email, oidc_sub, name, status, last_login_at) VALUES (?, ?, ?, ?, 'active', datetime('now'))",
  ).run(id, email, sub, name ?? null);
  return getUser(db, id) as User;
}

export function findUserBySubOrEmail(
  db: Database.Database,
  sub: string,
  email: string,
): User | undefined {
  const bySub = db.prepare("SELECT * FROM users WHERE oidc_sub = ?").get(sub) as User | undefined;
  return bySub ?? findUserByEmail(db, email);
}

/** A self-registration request: a user row that cannot log in yet. */
export function createPendingUser(
  db: Database.Database,
  { sub, email, name }: { sub: string; email: string; name?: string },
): User {
  const id = newUserId();
  db.prepare(
    "INSERT INTO users (id, email, oidc_sub, name, status) VALUES (?, ?, ?, ?, 'pending')",
  ).run(id, email, sub, name ?? null);
  return getUser(db, id) as User;
}

export function setUserStatus(db: Database.Database, id: string, status: UserStatus): void {
  db.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, id);
}

export function setUserQuota(db: Database.Database, id: string, quotaMb: number | null): void {
  db.prepare("UPDATE users SET quota_mb = ? WHERE id = ?").run(quotaMb, id);
}

export function setUserTelegramChat(
  db: Database.Database,
  id: string,
  chatId: string | null,
): void {
  db.prepare("UPDATE users SET telegram_chat_id = ? WHERE id = ?").run(chatId, id);
}

export function listUsers(db: Database.Database): User[] {
  return db
    .prepare("SELECT * FROM users ORDER BY (status != 'pending'), created_at DESC")
    .all() as User[];
}

export function countPendingUsers(db: Database.Database): number {
  return (
    db.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'").get() as { n: number }
  ).n;
}

/** Immediately sign the user out everywhere: tokens + web sessions (disable). */
export function revokeUserAccess(db: Database.Database, userId: string): void {
  db.transaction(() => {
    db.prepare("UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(
      now(),
      userId,
    );
    db.prepare("DELETE FROM web_sessions WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM auth_codes WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM capture_keys WHERE user_id = ?").run(userId);
  })();
}

export function findUserByEmail(db: Database.Database, email: string): User | undefined {
  return db.prepare("SELECT * FROM users WHERE email = ?").get(email) as User | undefined;
}

export function findUserByTelegramChat(db: Database.Database, chatId: string): User | undefined {
  return db.prepare("SELECT * FROM users WHERE telegram_chat_id = ?").get(chatId) as
    | User
    | undefined;
}

/** Remove the user row plus everything keyed to it (tokens, sessions). */
export function deleteUser(db: Database.Database, id: string): void {
  db.transaction(() => {
    db.prepare("DELETE FROM tokens WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM web_sessions WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM auth_codes WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM telegram_links WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM quota_requests WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM capture_keys WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM captured_notes WHERE user_id = ?").run(id);
    db.prepare("DELETE FROM users WHERE id = ?").run(id);
  })();
}

// ---------------------------------------------------------------------------
// quota-increase requests (at most one open request per user)

export function createQuotaRequest(
  db: Database.Database,
  userId: string,
  reason: string,
  usageBytes: number,
  quotaMb: number,
): boolean {
  try {
    db.prepare(
      "INSERT INTO quota_requests (user_id, reason, usage_bytes, quota_mb) VALUES (?, ?, ?, ?)",
    ).run(userId, reason, usageBytes, quotaMb);
    return true;
  } catch {
    return false; // one open request per user
  }
}

export function listQuotaRequests(db: Database.Database): QuotaRequest[] {
  return db.prepare("SELECT * FROM quota_requests ORDER BY created_at").all() as QuotaRequest[];
}

export function getQuotaRequest(db: Database.Database, userId: string): QuotaRequest | undefined {
  return db.prepare("SELECT * FROM quota_requests WHERE user_id = ?").get(userId) as
    | QuotaRequest
    | undefined;
}

export function deleteQuotaRequest(db: Database.Database, userId: string): void {
  db.prepare("DELETE FROM quota_requests WHERE user_id = ?").run(userId);
}

// ---------------------------------------------------------------------------
// Telegram opt-in deep-link tokens (stored hashed, single use)

export function createTelegramLinkToken(
  db: Database.Database,
  userId: string,
  ttlSec = 7 * 86400,
): string {
  pruneExpired(db);
  const token = randomToken();
  db.prepare("INSERT INTO telegram_links (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(
    sha256Hex(token),
    userId,
    now() + ttlSec,
  );
  return token;
}

/** Single use: the row is deleted whether or not it is still valid. */
export function consumeTelegramLinkToken(db: Database.Database, token: string): string | undefined {
  const hash = sha256Hex(token);
  const row = db
    .prepare("SELECT user_id, expires_at FROM telegram_links WHERE token_hash = ?")
    .get(hash) as { user_id: string; expires_at: number } | undefined;
  db.prepare("DELETE FROM telegram_links WHERE token_hash = ?").run(hash);
  if (!row || row.expires_at < now()) return undefined;
  return row.user_id;
}

// ---------------------------------------------------------------------------
// capture keys (`POST /capture`): one per user, stored hashed, append-only

/** Create the user's capture key, replacing an earlier one. Only this call ever returns it. */
export function createCaptureKey(db: Database.Database, userId: string): string {
  const key = `cap_${randomToken()}`;
  db.prepare(
    `INSERT INTO capture_keys (user_id, key_hash) VALUES (?, ?)
		 ON CONFLICT(user_id) DO UPDATE SET key_hash = excluded.key_hash, created_at = datetime('now')`,
  ).run(userId, sha256Hex(key));
  return key;
}

export function deleteCaptureKey(db: Database.Database, userId: string): void {
  db.prepare("DELETE FROM capture_keys WHERE user_id = ?").run(userId);
}

export function getCaptureKeyMeta(
  db: Database.Database,
  userId: string,
): { created_at: string } | undefined {
  return db.prepare("SELECT created_at FROM capture_keys WHERE user_id = ?").get(userId) as
    | { created_at: string }
    | undefined;
}

export function findUserByCaptureKey(db: Database.Database, key: string): User | undefined {
  return db
    .prepare(
      "SELECT users.* FROM users JOIN capture_keys ON capture_keys.user_id = users.id WHERE key_hash = ?",
    )
    .get(sha256Hex(key)) as User | undefined;
}

/** Long past any sender's retries. */
const CAPTURED_TTL_SEC = 90 * 86400;

export function wasCaptured(db: Database.Database, userId: string, noteId: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM captured_notes WHERE user_id = ? AND note_id = ?")
      .get(userId, noteId) !== undefined
  );
}

export function rememberCapture(db: Database.Database, userId: string, noteId: string): void {
  db.prepare("DELETE FROM captured_notes WHERE captured_at < ?").run(now() - CAPTURED_TTL_SEC);
  db.prepare(
    "INSERT OR IGNORE INTO captured_notes (user_id, note_id, captured_at) VALUES (?, ?, ?)",
  ).run(userId, noteId, now());
}

// ---------------------------------------------------------------------------
// dynamic client registration

export type ClientMeta = { clientName?: string; clientUri?: string };

export function registerClient(
  db: Database.Database,
  redirectUris: string[],
  meta: ClientMeta = {},
): string {
  const clientId = randomToken(16);
  db.prepare(
    "INSERT INTO clients (client_id, redirect_uris, client_name, client_uri) VALUES (?, ?, ?, ?)",
  ).run(clientId, JSON.stringify(redirectUris), meta.clientName ?? null, meta.clientUri ?? null);
  return clientId;
}

export type StoredClient = {
  clientId: string;
  redirectUris: string[];
  clientName: string | null;
  clientUri: string | null;
  kind: "dcr" | "cimd";
  /** Unix seconds of the last metadata-document fetch (CIMD clients only). */
  fetchedAt: number | null;
};

export function getClient(db: Database.Database, clientId: string): StoredClient | undefined {
  const row = db
    .prepare(
      "SELECT client_id, redirect_uris, client_name, client_uri, kind, fetched_at FROM clients WHERE client_id = ?",
    )
    .get(clientId) as
    | {
        client_id: string;
        redirect_uris: string;
        client_name: string | null;
        client_uri: string | null;
        kind: string;
        fetched_at: number | null;
      }
    | undefined;
  if (!row) return undefined;
  return {
    clientId: row.client_id,
    redirectUris: JSON.parse(row.redirect_uris) as string[],
    clientName: row.client_name,
    clientUri: row.client_uri,
    kind: row.kind === "cimd" ? "cimd" : "dcr",
    fetchedAt: row.fetched_at,
  };
}

/**
 * A client identified by its metadata-document URL (CIMD): the row caches the
 * document's redirect URIs and name, refreshed whenever the document is
 * fetched again. The URL itself is the client id, so no secret is involved.
 */
export function upsertMetadataClient(
  db: Database.Database,
  clientId: string,
  redirectUris: string[],
  meta: ClientMeta,
): void {
  db.prepare(
    `INSERT INTO clients (client_id, redirect_uris, client_name, client_uri, kind, fetched_at)
     VALUES (?, ?, ?, ?, 'cimd', ?)
     ON CONFLICT(client_id) DO UPDATE SET redirect_uris = excluded.redirect_uris,
       client_name = excluded.client_name, client_uri = excluded.client_uri,
       kind = 'cimd', fetched_at = excluded.fetched_at`,
  ).run(
    clientId,
    JSON.stringify(redirectUris),
    meta.clientName ?? null,
    meta.clientUri ?? null,
    now(),
  );
}

export type ConnectedClient = {
  clientId: string;
  clientName: string | null;
  clientUri: string | null;
  redirectUris: string[];
  connectedAt: string;
  lastUsedAt: string | null;
};

/**
 * The AI apps a user is connected through: every client holding a live
 * (unrevoked, unexpired) token for them. Each app registers as its own client,
 * so several assistants can share one coaching account side by side.
 */
export function listUserClients(db: Database.Database, userId: string): ConnectedClient[] {
  const rows = db
    .prepare(
      `SELECT t.client_id AS client_id, MIN(t.created_at) AS connected_at,
              MAX(t.last_used_at) AS last_used_at,
              c.client_name AS client_name, c.client_uri AS client_uri,
              c.redirect_uris AS redirect_uris
         FROM tokens t LEFT JOIN clients c ON c.client_id = t.client_id
        WHERE t.user_id = ? AND t.revoked_at IS NULL AND t.expires_at >= ?
        GROUP BY t.client_id
        ORDER BY COALESCE(MAX(t.last_used_at), MIN(t.created_at)) DESC`,
    )
    .all(userId, now()) as Array<{
    client_id: string;
    connected_at: string;
    last_used_at: string | null;
    client_name: string | null;
    client_uri: string | null;
    redirect_uris: string | null;
  }>;
  return rows.map((r) => ({
    clientId: r.client_id,
    clientName: r.client_name,
    clientUri: r.client_uri,
    redirectUris: r.redirect_uris ? (JSON.parse(r.redirect_uris) as string[]) : [],
    connectedAt: r.connected_at,
    lastUsedAt: r.last_used_at,
  }));
}

/**
 * Whether the user already holds a live token for this client: they approved it on the consent
 * page before, so a re-authorization (an expired refresh chain, a reconnect) needs no new prompt.
 * A client id the user never approved can hold no token of theirs.
 */
export function hasLiveClientToken(
  db: Database.Database,
  userId: string,
  clientId: string,
): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM tokens WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL AND expires_at >= ? LIMIT 1",
      )
      .get(userId, clientId, now()) !== undefined
  );
}

/** Disconnect one AI app: revoke its tokens for this user; other apps keep working. */
export function revokeUserClient(db: Database.Database, userId: string, clientId: string): number {
  return db
    .prepare(
      "UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL",
    )
    .run(now(), userId, clientId).changes;
}

export function getClientRedirectUris(
  db: Database.Database,
  clientId: string,
): string[] | undefined {
  const row = db.prepare("SELECT redirect_uris FROM clients WHERE client_id = ?").get(clientId) as
    | { redirect_uris: string }
    | undefined;
  return row ? (JSON.parse(row.redirect_uris) as string[]) : undefined;
}

// ---------------------------------------------------------------------------
// pending authorization (state across the IdP roundtrip)

export function createPendingAuth(db: Database.Database, payload: object, ttlSec = 600): string {
  pruneExpired(db);
  const state = randomToken();
  db.prepare("INSERT INTO pending_auth (state, payload, expires_at) VALUES (?, ?, ?)").run(
    state,
    JSON.stringify(payload),
    now() + ttlSec,
  );
  return state;
}

export function consumePendingAuth<T>(db: Database.Database, state: string): T | undefined {
  const row = db
    .prepare("SELECT payload, expires_at FROM pending_auth WHERE state = ?")
    .get(state) as { payload: string; expires_at: number } | undefined;
  db.prepare("DELETE FROM pending_auth WHERE state = ?").run(state);
  if (!row || row.expires_at < now()) return undefined;
  return JSON.parse(row.payload) as T;
}

// ---------------------------------------------------------------------------
// authorization codes

export type AuthCodeGrant = {
  user_id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
};

export function createAuthCode(db: Database.Database, grant: AuthCodeGrant, ttlSec = 300): string {
  const code = randomToken();
  db.prepare(
    `INSERT INTO auth_codes (code_hash, user_id, client_id, redirect_uri, code_challenge, expires_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    sha256Hex(code),
    grant.user_id,
    grant.client_id,
    grant.redirect_uri,
    grant.code_challenge,
    now() + ttlSec,
  );
  return code;
}

/** Single use: the row is deleted whether or not it is still valid. */
export function consumeAuthCode(db: Database.Database, code: string): AuthCodeGrant | undefined {
  const hash = sha256Hex(code);
  const row = db.prepare("SELECT * FROM auth_codes WHERE code_hash = ?").get(hash) as
    | (AuthCodeGrant & { expires_at: number })
    | undefined;
  db.prepare("DELETE FROM auth_codes WHERE code_hash = ?").run(hash);
  if (!row || row.expires_at < now()) return undefined;
  return row;
}

// ---------------------------------------------------------------------------
// opaque access/refresh tokens

export function issueTokens(
  db: Database.Database,
  userId: string,
  clientId: string,
  accessTtlSec: number,
  refreshTtlSec: number,
): IssuedTokens {
  pruneExpired(db);
  const accessToken = randomToken();
  const refreshToken = randomToken();
  const insert = db.prepare(
    "INSERT INTO tokens (user_id, client_id, kind, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    insert.run(userId, clientId, "access", sha256Hex(accessToken), now() + accessTtlSec);
    insert.run(userId, clientId, "refresh", sha256Hex(refreshToken), now() + refreshTtlSec);
  })();
  return { accessToken, refreshToken, expiresIn: accessTtlSec };
}

export function lookupAccessToken(
  db: Database.Database,
  token: string,
): { userId: string } | undefined {
  const row = db
    .prepare(
      "SELECT user_id FROM tokens WHERE token_hash = ? AND kind = 'access' AND revoked_at IS NULL AND expires_at >= ?",
    )
    .get(sha256Hex(token), now()) as { user_id: string } | undefined;
  if (!row) return undefined;
  db.prepare("UPDATE tokens SET last_used_at = datetime('now') WHERE token_hash = ?").run(
    sha256Hex(token),
  );
  return { userId: row.user_id };
}

/**
 * Refresh-token rotation with reuse detection: a valid token is revoked and a
 * fresh pair issued; presenting an already-rotated token is treated as theft
 * and revokes every token for that user+client.
 */
export function rotateRefreshToken(
  db: Database.Database,
  token: string,
  accessTtlSec: number,
  refreshTtlSec: number,
): IssuedTokens | "reused" | undefined {
  const hash = sha256Hex(token);
  const row = db
    .prepare("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'refresh'")
    .get(hash) as
    | { user_id: string; client_id: string; expires_at: number; revoked_at: number | null }
    | undefined;
  if (!row || row.expires_at < now()) return undefined;
  if (row.revoked_at !== null) {
    db.prepare("UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND client_id = ?").run(
      now(),
      row.user_id,
      row.client_id,
    );
    return "reused";
  }
  db.prepare("UPDATE tokens SET revoked_at = ? WHERE token_hash = ?").run(now(), hash);
  return issueTokens(db, row.user_id, row.client_id, accessTtlSec, refreshTtlSec);
}

// ---------------------------------------------------------------------------
// account-page web sessions

export function createWebSession(
  db: Database.Database,
  userId: string,
  ttlSec = 86400,
): { id: string; csrf: string } {
  pruneExpired(db);
  const id = randomToken();
  const csrf = randomToken(16);
  db.prepare("INSERT INTO web_sessions (id, user_id, csrf, expires_at) VALUES (?, ?, ?, ?)").run(
    id,
    userId,
    csrf,
    now() + ttlSec,
  );
  return { id, csrf };
}

export function getWebSession(
  db: Database.Database,
  id: string,
): { userId: string; csrf: string } | undefined {
  const row = db
    .prepare("SELECT user_id, csrf FROM web_sessions WHERE id = ? AND expires_at >= ?")
    .get(id, now()) as { user_id: string; csrf: string } | undefined;
  return row ? { userId: row.user_id, csrf: row.csrf } : undefined;
}

export function deleteWebSession(db: Database.Database, id: string): void {
  db.prepare("DELETE FROM web_sessions WHERE id = ?").run(id);
}
