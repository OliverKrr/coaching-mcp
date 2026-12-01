// coaching-mcp/src/tools/routines.ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type Database from "better-sqlite3";
import { z } from "zod";
import { ROUTINE_STATUSES, type Routine } from "../db.js";
import { logReplace } from "../history.js";
import { checkWrite, ENTRY_MAX_BYTES, usageWarning, type WriteLimits } from "../quota.js";
import { toolError, toolText, withErrorHandling } from "../utils/errors.js";

/**
 * Scheduled routines as per-user documents. The server stores the routine
 * prompt/cadence; the user pastes the prompt into a scheduled task in their
 * own AI app (the server never initiates conversations, and scheduled
 * tasks cannot be created programmatically from a connector). `status` is
 * bookkeeping maintained in conversation: 'active' = scheduled in the user's AI app,
 * 'paused'/'retired' = not.
 */
export function registerRoutineTools(
  server: McpServer,
  db: Database.Database,
  limits?: WriteLimits,
): void {
  server.registerTool(
    "list_routines",
    {
      title: "List routines",
      description:
        "List the user's stored scheduled routines (name, cadence, status). Routines are " +
        "check-in prompts the user runs as scheduled tasks in their own AI app (Claude, ChatGPT or whichever assistant they use); the " +
        "stored copy here is the editable source they paste from.",
      inputSchema: {
        status: z.enum(ROUTINE_STATUSES).optional().describe("Filter by status. Omit to list all."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ status }) =>
      withErrorHandling("list_routines", () => {
        const rows = (
          status === undefined
            ? db
                .prepare(
                  "SELECT name, cadence, status, updated_at FROM routines ORDER BY (status != 'active'), name",
                )
                .all()
            : db
                .prepare(
                  "SELECT name, cadence, status, updated_at FROM routines WHERE status = ? ORDER BY name",
                )
                .all(status)
        ) as Array<Pick<Routine, "name" | "cadence" | "status" | "updated_at">>;
        if (rows.length === 0) {
          return toolText(
            `No ${status ?? ""} routines stored yet.`.replace("  ", " ") +
              " To design one, load get_reference('routine-design') and work through it with the user.",
          );
        }
        return toolText(
          rows
            .map((r) => `- **${r.name}** [${r.status}] — ${r.cadence} (updated ${r.updated_at})`)
            .join("\n"),
        );
      }),
  );

  server.registerTool(
    "get_routine",
    {
      title: "Get routine",
      description:
        "Get a stored routine by name: cadence, status, and the full prompt text the user " +
        "pastes into a scheduled task in their AI app.",
      inputSchema: {
        name: z.string().min(1).describe("Routine name"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name }) =>
      withErrorHandling("get_routine", () => {
        const row = db.prepare("SELECT * FROM routines WHERE name = ?").get(name) as
          | Routine
          | undefined;
        if (!row) {
          const available = (
            db.prepare("SELECT name FROM routines ORDER BY name").all() as Array<{ name: string }>
          )
            .map((r) => r.name)
            .join(", ");
          return toolText(`Routine '${name}' not found. Available: ${available || "none"}`);
        }
        return toolText(
          `# ${row.name}\n\nStatus: ${row.status}\nCadence: ${row.cadence}\nUpdated: ${row.updated_at}\n\n## Prompt\n\n${row.prompt}`,
        );
      }),
  );

  server.registerTool(
    "save_routine",
    {
      title: "Save routine",
      description:
        "Create or update a stored routine. Design it first with the user per the " +
        "'routine-design' reference (goal, timeframe, cadence, silence conditions, review point) " +
        "and write the prompt in the user's preferred language. After saving, remind the user to " +
        "create/update the matching scheduled task in their AI app (the prompt is also " +
        "copyable from their account page).",
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        name: z
          .string()
          .min(1)
          .max(128)
          .describe("Routine name — short kebab-case slug, e.g. 'weekly-review'"),
        cadence: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Human-readable schedule (+ where it runs), e.g. 'weekly, Sunday ~19:00'. " +
              "Required when creating; existing cadence is kept when omitted.",
          ),
        prompt: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Full prompt for the scheduled task, in the user's preferred language. Required " +
              "when creating. OMIT for metadata-only updates (cadence/status) — retyping a " +
              "long prompt to change one line is how silent drift gets introduced.",
          ),
        status: z
          .enum(ROUTINE_STATUSES)
          .optional()
          .describe(
            "'active' once scheduled in their AI app, 'paused'/'retired' otherwise. " +
              "Defaults to 'active' for new routines; existing status is kept when omitted.",
          ),
      },
    },
    ({ name, cadence, prompt, status }) =>
      withErrorHandling("save_routine", () => {
        const existing = db
          .prepare("SELECT prompt, cadence FROM routines WHERE name = ?")
          .get(name) as { prompt: string; cadence: string } | undefined;
        if (!existing && (prompt === undefined || cadence === undefined)) {
          return toolError(
            `routine '${name}' does not exist yet — creating one requires both cadence and prompt`,
          );
        }
        const effectivePrompt = prompt ?? existing?.prompt ?? "";
        const effectiveCadence = cadence ?? existing?.cadence ?? "";
        const refused = checkWrite(db, limits, {
          docBytes: effectivePrompt.length,
          docMax: ENTRY_MAX_BYTES,
          deltaBytes: effectivePrompt.length - (existing?.prompt.length ?? 0),
        });
        if (refused) return toolError(refused);
        db.transaction(() => {
          db.prepare(
            "INSERT INTO routines(name, cadence, prompt, status) VALUES (?, ?, ?, COALESCE(?, 'active'))" +
              " ON CONFLICT(name) DO UPDATE SET cadence=excluded.cadence, prompt=excluded.prompt," +
              " status=COALESCE(?, routines.status), updated_at=datetime('now')",
          ).run(name, effectiveCadence, effectivePrompt, status ?? null, status ?? null);
          if (existing !== undefined && effectivePrompt !== existing.prompt) {
            logReplace(db, "routine", name, existing.prompt, effectivePrompt, "mcp");
          }
        })();
        const kept =
          existing !== undefined && prompt === undefined ? " (prompt kept unchanged)" : "";
        return toolText(
          `Routine '${name}' saved${kept}. Remind the user to update the matching scheduled task (${effectiveCadence}) — the prompt is also on their account page under Routines.${usageWarning(db, limits)}`,
        );
      }),
  );

  server.registerTool(
    "delete_routine",
    {
      title: "Delete routine",
      description:
        "Delete a stored routine. Requires confirm=true. Prefer status='retired' via " +
        "save_routine to keep it visible; delete only on explicit user request. The deleted " +
        "routine stays recoverable in change history (list_changes) for a limited retention " +
        "window. The user must remove the matching scheduled task in their AI app themselves.",
      inputSchema: {
        name: z.string().min(1).describe("Routine name to delete"),
        confirm: z.literal(true).describe("Must be true to confirm destructive operation"),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ name }) =>
      withErrorHandling("delete_routine", () => {
        const result = db.prepare("DELETE FROM routines WHERE name = ?").run(name);
        if (result.changes === 0) {
          return toolText(`Routine '${name}' not found.`);
        }
        return toolText(
          `Routine '${name}' deleted. Remind the user to remove the matching scheduled task in their AI app.`,
        );
      }),
  );
}
