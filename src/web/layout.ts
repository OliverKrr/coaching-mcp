import { htmlEscape } from "../http-util.js";
import { REPO_URL, VERSION } from "../version.js";
import { ICON } from "./icon.js";

/**
 * The page shell for every server-rendered page: document skeleton, design
 * tokens (light + dark via prefers-color-scheme), and the optional site
 * header. Pages stay plain HTML strings — no template engine, and strictly no
 * JavaScript (script-src 'none' is enforced by http-util's CSP headers).
 *
 * Pages that pass `nav` get the site header (brand + Guide/Routines/Account);
 * pages that don't — OAuth-flow and error pages — stay chrome-light on
 * purpose: mid-flow, navigation is a distraction.
 */

export type NavOpts = {
  /** PUBLIC_URL — nav links must be absolute (prefix-stripping reverse proxy). */
  base: string;
  active?: "guide" | "routines" | "data" | "account" | "admin";
  lang?: "en" | "de";
  /** Signed-in users get the Data item and "Account" instead of "Sign in". */
  signedIn?: boolean;
  /** Admins additionally get the Admin item. */
  admin?: boolean;
  /**
   * Current path + query relative to base (e.g. "/routines", "/account?preset=x") —
   * the DE/EN toggle links back to it. Omit to hide the toggle.
   */
  path?: string;
};

export type PageOpts = { wide?: boolean; nav?: NavOpts };

const NAV_LABELS = {
  en: {
    guide: "Guide",
    routines: "Routines",
    data: "Data",
    account: "Account",
    admin: "Admin",
    signIn: "Sign in",
  },
  de: {
    guide: "Anleitung",
    routines: "Routinen",
    data: "Daten",
    account: "Account",
    admin: "Admin",
    signIn: "Anmelden",
  },
} as const;

const CSS = `*{box-sizing:border-box}
:root{color-scheme:light dark;
--bg:#f4f4f1;--surface:#fff;--fg:#1c1c1a;--muted:#5f5f5a;--border:#e1e1dc;--link:#1f5fd6;
--accent:#a31fc4;--accent-fg:#fff;--danger:#b3261e;--ok:#17703a;--warn:#8a5a00;--code-bg:#efefeb}
@media (prefers-color-scheme:dark){:root{
--bg:#161615;--surface:#21211f;--fg:#ececea;--muted:#a3a39d;--border:#363633;--link:#8ab4ff;
--accent:#d966ff;--accent-fg:#0e1726;--danger:#ff8a80;--ok:#5fd38a;--warn:#f5c04a;--code-bg:#2b2b29}}
body{margin:0;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--fg)}
header.site{border-bottom:1px solid var(--border);background:var(--bg)}
header.site .inner{max-width:680px;margin:0 auto;padding:10px 14px 8px}
header.site .top{display:flex;align-items:center;justify-content:space-between;gap:8px}
header.site .inner.wide,main.wide{max-width:min(1500px,95vw)}
.brand{display:flex;align-items:center;gap:8px;font-size:1.15rem;font-weight:700;white-space:nowrap;color:var(--fg);text-decoration:none}
.brand img{width:28px;height:28px;border-radius:7px}
header.site nav{display:flex;gap:6px;overflow-x:auto;margin-top:8px;padding-bottom:2px;scrollbar-width:none}
header.site nav a{flex:none;color:var(--fg);text-decoration:none;padding:5px 12px;border-radius:999px;font-size:.88rem;background:var(--code-bg);border:1px solid var(--border)}
header.site nav a:hover{border-color:var(--accent)}
header.site nav a[aria-current]{color:var(--accent-fg);background:var(--accent);border-color:var(--accent)}
@media (max-width:430px){header.site nav{gap:4px}header.site nav a{padding:6px 9px;font-size:.8rem}}
.langs{display:flex;gap:2px}
.langs a{color:var(--muted);text-decoration:none;font-size:.85rem;padding:4px 7px}
.langs a[aria-current]{color:var(--fg);font-weight:600}
main{max-width:680px;margin:0 auto;padding:1.4rem 14px 3.5rem}
h1{font-size:1.55rem;line-height:1.25;margin:1rem 0 .6rem}
h2{font-size:1.15rem;line-height:1.3}
a{color:var(--link);text-underline-offset:2px}
table{border-collapse:collapse;width:100%;margin:1rem 0}
td,th{text-align:left;padding:.4rem .6rem;border-bottom:1px solid var(--border);vertical-align:top}
th{color:var(--muted);font-weight:600}
td form{margin:.25rem 0}
button{min-height:40px;padding:.45rem 1rem;font:inherit;font-weight:600;cursor:pointer;background:var(--accent);color:var(--accent-fg);border:1px solid var(--accent);border-radius:10px;white-space:nowrap}
button:hover{filter:brightness(1.08)}
button.danger{background:transparent;color:var(--danger);border:1px solid var(--danger)}
button.quiet{background:transparent;color:var(--muted);border:1px solid var(--border)}
input,select,textarea{font:inherit;color:var(--fg);background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:.45rem .6rem}
input[type=text],input[type=email],input[type=password],input[type=url]{width:100%}
form{margin:1rem 0}
.card{border:1px solid var(--border);border-radius:12px;padding:1rem 1.25rem;margin:1.1rem 0;background:var(--surface)}
.card.danger{border-color:color-mix(in srgb,var(--danger) 45%,var(--border))}
.muted{color:var(--muted);font-size:.92rem}
.scroll{overflow-x:auto}
summary{cursor:pointer}
.withside{display:flex;gap:1.75rem;align-items:flex-start}
.withside>.content{flex:1;min-width:0}
aside.side{flex:0 0 175px;position:sticky;top:1rem;display:flex;flex-direction:column;gap:.15rem;padding-top:.35rem}
aside.side a{color:var(--muted);text-decoration:none;padding:.3rem .6rem;border-radius:6px;font-size:.95rem}
aside.side a:hover{color:var(--fg)}
aside.side a[aria-current]{color:var(--fg);font-weight:600;background:color-mix(in srgb,var(--accent) 12%,transparent)}
@media (max-width:700px){.withside{flex-direction:column;gap:.5rem}aside.side{position:static;flex-direction:row;flex-wrap:wrap;align-items:flex-start;padding:0}aside.side a.fold{order:1}}
a.fold{color:var(--muted);text-decoration:none;font-size:.85rem}
a.fold:hover{color:var(--fg)}
footer.site{text-align:center;color:var(--muted);font-size:.85rem;padding:0 1.25rem 2rem}
footer.site a{color:var(--muted)}
code{background:var(--code-bg);padding:.1rem .35rem;border-radius:4px;font-size:.88em}
pre{background:var(--code-bg);padding:.75rem .9rem;border-radius:8px;overflow-x:auto}
pre code{background:none;padding:0}
pre.snippet{font-size:.85rem;white-space:pre-wrap}
.badge{display:inline-block;padding:.05rem .55rem;border-radius:99px;font-size:.8rem;font-weight:600}
.badge.ok{color:var(--ok);background:color-mix(in srgb,var(--ok) 14%,transparent)}
.badge.warn{color:var(--warn);background:color-mix(in srgb,var(--warn) 16%,transparent)}
.badge.err{color:var(--danger);background:color-mix(in srgb,var(--danger) 14%,transparent)}
.badge.muted{color:var(--muted);background:color-mix(in srgb,var(--muted) 15%,transparent)}
.split{display:flex;gap:1.5rem;align-items:flex-start;flex-wrap:wrap}
.split>div{flex:1 1 480px;min-width:0}
textarea.editor{height:74vh;width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9rem}
textarea.editor.short{height:50vh}
textarea.mono{width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9rem}
textarea.copybox{display:block;width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.85rem;line-height:1.45;background:var(--code-bg);border:1px solid var(--border);border-radius:8px;padding:.75rem .9rem;resize:vertical}
.selectall{user-select:all}
.preview{border:1px solid var(--border);border-radius:8px;padding:.25rem 1.25rem;background:var(--surface);overflow-wrap:break-word}
.preview h1{font-size:1.35rem}
.preview h2{font-size:1.15rem}
.preview h3{font-size:1rem}
.preview blockquote{border-left:3px solid var(--border);margin:.5rem 0;padding:.1rem 1rem;color:var(--muted)}`;

function langToggle(nav: NavOpts): string {
  if (nav.path === undefined) return "";
  const target = (code: "de" | "en"): string =>
    `${nav.base}${nav.path || "/"}${nav.path?.includes("?") ? "&" : "?"}lang=${code}`;
  const link = (code: "de" | "en", label: string): string =>
    `<a href="${htmlEscape(target(code))}"${(nav.lang ?? "en") === code ? ' aria-current="true"' : ""} hreflang="${code}">${label}</a>`;
  return `<span class="langs">${link("de", "DE")}${link("en", "EN")}</span>`;
}

function renderNav(nav: NavOpts, wide: boolean): string {
  const labels = NAV_LABELS[nav.lang ?? "en"];
  const item = (key: NonNullable<NavOpts["active"]>, href: string, label: string): string =>
    `<a href="${href}"${nav.active === key ? ' aria-current="page"' : ""}>${label}</a>`;
  return `<header class="site"><div class="inner${wide ? " wide" : ""}">
<div class="top"><a class="brand" href="${nav.base}/"><img src="${ICON}" alt="">${APP_NAME}</a>${langToggle(nav)}</div>
<nav>${item("guide", `${nav.base}/`, labels.guide)}${item("routines", `${nav.base}/routines`, labels.routines)}${nav.signedIn ? item("data", `${nav.base}/account/data`, labels.data) : ""}${item("account", `${nav.base}/account`, nav.signedIn ? labels.account : labels.signIn)}${nav.admin ? item("admin", `${nav.base}/admin`, labels.admin) : ""}</nav>
</div></header>`;
}

const APP_NAME = "Coaching Cockpit";

/** The browser tab, and the name a bookmark gets: the start page is the app itself. */
function tabTitle(title: string, nav?: NavOpts): string {
  return nav?.active === "guide" ? APP_NAME : `${title} · ${APP_NAME}`;
}

export function page(title: string, body: string, opts: PageOpts = {}): string {
  const wide = opts.wide === true;
  return `<!DOCTYPE html>
<html lang="${opts.nav?.lang ?? "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f4f4f1">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#161615">
<link rel="icon" href="${ICON}">
<title>${htmlEscape(tabTitle(title, opts.nav))}</title>
<style>${CSS}</style>
</head>
<body>
${opts.nav ? renderNav(opts.nav, wide) : ""}
<main${wide ? ' class="wide"' : ""}>
${body}
</main>
${opts.nav ? `<footer class="site">coaching-mcp v${VERSION} · <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">open source on GitHub</a></footer>` : ""}
</body>
</html>`;
}
