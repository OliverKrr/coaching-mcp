/**
 * What a client may register as a redirect URI, and how the consent page names it.
 *
 * The redirect URI is the one thing on the consent page an attacker cannot fake: a client picks
 * its own name, but the code goes to the redirect it registered. So the page shows where the
 * user will be sent, and registration refuses targets that name no app at all.
 */

/** Schemes that can never be an app's callback (RFC 8252 private-use schemes are allowed). */
const REFUSED_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
  "filesystem:",
  "ftp:",
  "ws:",
  "wss:",
]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why `uri` cannot be registered, or undefined when it can. */
export function redirectUriProblem(uri: string): string | undefined {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "not an absolute URL";
  }
  if (url.hash) return "has a fragment";
  if (url.protocol === "https:")
    return url.username || url.password ? "carries credentials" : undefined;
  if (url.protocol === "http:") {
    return LOOPBACK_HOSTS.has(url.hostname) ? undefined : "plain http is only allowed to loopback";
  }
  if (REFUSED_SCHEMES.has(url.protocol)) return `the ${url.protocol} scheme is not allowed`;
  return undefined;
}

/**
 * How the consent page describes the redirect target, and the CSP form-action source that lets
 * the consent form's redirect reach it (Chrome applies form-action to the redirect after a POST).
 */
export function redirectTarget(uri: string): { label: string; formAction: string } {
  const url = new URL(uri);
  if (url.protocol === "https:" || url.protocol === "http:") {
    const label = LOOPBACK_HOSTS.has(url.hostname)
      ? `an app on this computer (${url.host})`
      : url.host;
    return { label, formAction: url.origin };
  }
  return { label: `the app that handles ${url.protocol}// links`, formAction: url.protocol };
}
