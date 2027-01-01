import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage } from "node:http";
import { parseCookies } from "../http-util.js";

/**
 * Whether the reader hid the menu on the left of the data pages. Like the
 * language, `?menu=` wins and is persisted to a cookie by the router.
 */

const MENU_COOKIE = "side_menu";

type Choice = { hidden: boolean; query: string };
const choice = new AsyncLocalStorage<Choice>();

function asked(url: URL): "on" | "off" | undefined {
  const value = url.searchParams.get("menu");
  return value === "on" || value === "off" ? value : undefined;
}

/** Render with the reader's choice at hand, so that not every page has to pass it on. */
export function withSideMenu<T>(req: IncomingMessage, url: URL, render: () => T): T {
  const value = asked(url) ?? parseCookies(req.headers.cookie)[MENU_COOKIE];
  const rest = new URLSearchParams(url.searchParams);
  rest.delete("menu");
  return choice.run({ hidden: value === "off", query: rest.toString() }, render);
}

export function sideMenuHidden(): boolean {
  return choice.getStore()?.hidden ?? false;
}

/** The same page with the menu on or off; the value is ready for an href attribute. */
export function sideMenuHref(value: "on" | "off"): string {
  const query = choice.getStore()?.query;
  return `?${query ? `${query.replaceAll("&", "&amp;")}&amp;` : ""}menu=${value}`;
}

/** Set-Cookie value persisting an explicit `?menu=` choice for a year; undefined otherwise. */
export function sideMenuCookieHeader(url: URL): string | undefined {
  const value = asked(url);
  if (!value) return undefined;
  return `${MENU_COOKIE}=${value}; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax`;
}
