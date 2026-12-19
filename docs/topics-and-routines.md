# Seed template, topic packs and routines

How a new user's record starts, the topic packs the onboarding offers, scheduled routines, and
the Claude Code workspace a user can set up on their own machine. Back to the [README](../README.md).

## Default seed template & topic packs

If you don't mount your own seed data, the image ships a generic coaching template
(`seed-template/` in this repo, baked into `/seed`): a topic-agnostic core `SKILL.md`
(session-start protocol, snapshot, tiered auto-update policy, weekly review, routines) as
`[placeholder]`-marked skeletons, plus core reference stubs (`coaching-method`,
`routine-design`, `lifestyle`, `patterns`).

The template's first section is a **staged onboarding interview**: on the first conversation,
the connected assistant interviews the person (language, identity, coaching preference), then
offers the server's **topic packs** via `list_topic_packs` and instantiates each chosen topic —
its own interview, reference skeletons, and section skeleton, written through the normal MCP
write tools. So a brand-new user goes from empty database to a personalized, multi-topic
coaching setup in one conversation — no files to edit — and can add further topics in any later
session.

Shipped packs: **training** (endurance & strength: thresholds, zones, workout construction,
season planning + 7 references + 3 routine templates), **nutrition** (restriction-safe meal
coaching: dietary profile, recipes, meal planning + a weekly meal-planning routine), and
**custom** (a define-any-topic interview).

For the client side, `docs/project-instructions-template.md` has a small Claude-project
instructions template that bootstraps the assistant into this server at session start.

### Seed directory layout

```
seed/
├── SKILL.md          # Required — primary coaching context, loaded as section 'main'
├── references/       # Optional — core references, seeded for every new user
│   └── …
└── topics/           # Optional — topic packs, delivered on demand via MCP (not auto-seeded)
    └── <id>/
        ├── topic.md          # title, description, interview, section skeleton
        ├── references/*.md   # reference skeletons the assistant instantiates
        └── routines/*.md     # routine templates (`# Title` + `Cadence:` + prompt)
```

Each new user's database is seeded once, at first login. After that, all writes go through the
MCP tools. Operators can add or replace topic packs by mounting their own `/seed` — no code
change needed.

## Scheduled routines

Recurring check-ins (weekly review, meal planning, readiness checks) run as **scheduled tasks in
each user's own AI app** (Claude's scheduled tasks, for example) — the server never initiates
conversations. The assistant
designs a routine with the user (guided by the seeded `routine-design` reference: goal,
timeframe, cadence, silence conditions, review point), stores it via `save_routine` in the
user's language, and the user pastes the prompt into a scheduled task in their AI app — from the chat or
from `/account/data/routines`. Topic packs ship English master templates as raw material;
`<PUBLIC_URL>/routines` explains the flow and renders them.

## Claude Code workspace on the user's own machine

Besides claude.ai chat, a user can coach from **Claude Code** on a machine of their own: a git
workspace where sessions run real analyses (pandas, charts) while every coaching fact stays in this
server. On a machine that stays on, the same setup adds **Remote Control** (the Claude app on the
phone opens sessions there) and **scheduled routines** run headless from cron, which execute the
routines the user stored with `save_routine`.

The server ships the whole setup, so the user needs nothing but Claude Code connected to it:

- the MCP resource **`coaching://workspace-setup`**, which Claude Code reads on its own when the
  user asks it to set up the coaching workspace (the server instructions point there). This is
  the path for users who connect through a claude.ai connector: Claude Code passes such a
  connector's resources through, but not its prompts;
- the MCP prompt **`setup_workspace`**, the same text, for clients that list server prompts (in
  Claude Code with a directly added server: `/mcp__<server>__setup_workspace`).

Both return an agent-facing guide (preconditions, the questions to ask, what needs the user's
approval, verification) followed by the template files: the workspace's `CLAUDE.md`, a `capture`
skill, the routine runner `scripts/run_routine.sh`, and for Linux hosts a Remote Control systemd
unit, an autosave script and a crontab example. Sources: `workspace-template/` in this repo; the
guide always matches the server version that serves it.
