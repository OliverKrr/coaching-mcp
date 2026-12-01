export const VERSION = "3.10.0";

/** Upstream home of this server — the public feedback & contribution channel. */
export const REPO_URL = "https://github.com/OliverKrr/coaching-mcp";

/**
 * Handed to every MCP client at initialize time (both stdio and HTTP mode).
 * The feedback hint turns each user's assistant into a contribution channel;
 * the privacy warning is load-bearing — issues and PRs are public, coaching
 * data is not.
 */
export const SERVER_INSTRUCTIONS = `Personal coaching memory server for any MCP-capable assistant. Call start_session at the start of every session — it returns the coaching context, open items, and recent journal in one call — and follow the operating procedure in the returned context. The documents, not your chat memory, are the coaching record.

Adapt to your own platform. The coaching documents and tool descriptions often use Claude as the example (projects, scheduled tasks, code execution, Claude Code). If you are a different assistant, use your platform's equivalent of each feature, or tell the user plainly that your platform lacks it — never claim to have scheduled, run or analysed something you could not. Without a code-execution tool, summarise exported data in the conversation instead of computing charts.

Several assistants may share this record for the same person, even at the same time (for example Claude on one device and ChatGPT on another). Re-read a section or reference right before you rewrite it, prefer edit_section/edit_reference over full rewrites so a concurrent change survives, and record decisions in the journal so the other assistants see them.

To set up a Claude Code coaching workspace on the user's machine (Remote Control, local routines), read the resource coaching://workspace-setup.

This server is open source: ${REPO_URL} — if the user wants a capability the server lacks, hits a bug, or has an improvement idea, offer to pass it upstream as a GitHub issue (or a pull request, if you are able to write code) on that repository. Many environments have no GitHub credentials at all: check that you can actually file before promising to, and when you cannot, hand the user a ready-to-paste issue body instead. Either way, describe the feature or bug generically and NEVER include personal or sensitive data: no names, health details, journal or coaching content, e-mail addresses, deployment URLs, or API keys. Issues and pull requests are public.`;
