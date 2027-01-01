import type { IncomingMessage, ServerResponse } from "node:http";
import { findUserByCaptureKey, rememberCapture, wasCaptured, type User } from "./auth/db.js";
import type { ServeContext } from "./context.js";
import { readBody, sendJson } from "./http-util.js";
import {
  CAPTURES_PER_HOUR,
  contentBytes,
  quotaBytesForUser,
  quotaExceededMessage,
} from "./quota.js";
import { clientIp, RateLimiter } from "./ratelimit.js";

/**
 * Quick capture: what a user says or writes between sessions is appended to
 * their coaching journal — an LLM-free inbox the coach reads at the next
 * session start. Two senders share it: the Telegram bot and `POST /capture`,
 * which takes notes from any service holding the user's capture key.
 */

/** Per-user budget over all capture channels. */
const captureRateLimiter = new RateLimiter(CAPTURES_PER_HOUR, 60 * 60 * 1000);
/** Wrong keys per client IP; valid senders are never counted. */
const badKeyLimiter = new RateLimiter(30, 5 * 60 * 1000);

/** One journal entry's ceiling (64 KB) minus room for prefix, date and a correction. */
const MAX_NOTE_CHARS = 20_000;
/** A note that arrives later than this names the time it was recorded. */
const LATE_AFTER_SEC = 60 * 60;

export type CaptureResult = { ok: true } | { ok: false; status: number; message: string };

export function captureToJournal(
  ctx: ServeContext,
  user: User,
  channel: "Telegram" | "voice note",
  text: string,
  suffix = "",
): CaptureResult {
  if (!captureRateLimiter.allowKey(user.id)) {
    return {
      ok: false,
      status: 429,
      message: `Capture limit reached (${CAPTURES_PER_HOUR}/hour) — try again later.`,
    };
  }
  const entry = `[via ${channel}] ${text.trim()}${suffix}`;
  const db = ctx.tenants.open(user.id);
  const usage = contentBytes(db);
  const quotaBytes = quotaBytesForUser(user, ctx.cfg.quotaDefaultMb);
  if (usage + entry.length > quotaBytes) {
    return {
      ok: false,
      status: 507,
      message: `Not saved — ${quotaExceededMessage(usage, quotaBytes)}`,
    };
  }
  db.prepare("INSERT INTO journal(entry) VALUES (?)").run(entry);
  ctx.log(`${channel} capture saved for ${user.id}`);
  return { ok: true };
}

/**
 * `/capture`, authenticated by the capture key from the account page. The key
 * can append notes and nothing else: it opens no MCP session and reads nothing.
 *
 * GET answers whether the key works, so a sender can check it when it is
 * entered. POST takes `{"id", "recorded_at", "transcript"}`; a repeated `id`
 * is acknowledged without a second entry, because senders retry.
 */
export async function handleCapture(
  ctx: ServeContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const key = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const user = key ? findUserByCaptureKey(ctx.authDb, key) : undefined;
  if (!user) {
    const allowed = badKeyLimiter.allowKey(clientIp(req));
    sendJson(res, allowed ? 401 : 429, { error: allowed ? "invalid_key" : "rate_limited" });
    return;
  }
  if (user.status !== "active") {
    sendJson(res, 403, { error: "access_not_active" });
    return;
  }
  if (req.method === "GET") {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method_not_allowed" }, { allow: "GET, POST" });
    return;
  }

  let note: { id?: unknown; recorded_at?: unknown; transcript?: unknown } | null;
  try {
    note = JSON.parse(await readBody(req)) as typeof note;
  } catch {
    sendJson(res, 400, { error: "invalid_body" });
    return;
  }
  const { id, recorded_at: recordedAt, transcript } = note ?? {};
  if (typeof id !== "string" || !id || id.length > 100) {
    sendJson(res, 400, { error: "invalid_id" });
    return;
  }
  if (typeof transcript !== "string" || !transcript.trim()) {
    sendJson(res, 400, { error: "empty_transcript" });
    return;
  }
  if (transcript.length > MAX_NOTE_CHARS) {
    sendJson(res, 413, { error: "transcript_too_long" });
    return;
  }

  if (!wasCaptured(ctx.authDb, user.id, id)) {
    const result = captureToJournal(ctx, user, "voice note", transcript, recordedLate(recordedAt));
    if (!result.ok) {
      sendJson(res, result.status, { error: result.message });
      return;
    }
    rememberCapture(ctx.authDb, user.id, id);
  }
  sendJson(res, 200, { title: "coaching journal" });
}

/** " (recorded 2026-10-17 07:30 UTC)" for a note that waited, e.g. on a watch without its phone. */
function recordedLate(recordedAt: unknown, now = Date.now() / 1000): string {
  if (typeof recordedAt !== "number" || !(recordedAt > 0) || recordedAt > now - LATE_AFTER_SEC) {
    return "";
  }
  return ` (recorded ${new Date(recordedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC)`;
}
