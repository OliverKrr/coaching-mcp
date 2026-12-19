# Tools

The MCP tools every coaching session gets. Integration tools appear only for users who connected
that service; see [integrations.md](integrations.md). Back to the [README](../README.md).

| Tool                                             | Description                                                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `start_session`                                  | Session start: context + items + journal (items + journal capped at 12 KB); `scope` picks a slice                             |
| `get_coaching_context`                           | Returns the full `SKILL.md` content                                                                                           |
| `search_knowledge`                               | FTS5 full-text search (relevance-ranked) across sections, references, journal, and routines                                   |
| `get_section` / `list_sections`                  | One knowledge section / all sections with metadata                                                                            |
| `section_outline`                                | Heading-level outline of a section with per-heading byte counts — picks what to offload when over budget                      |
| `get_reference` / `list_references`              | One reference document / all references with metadata                                                                         |
| `get_journal`                                    | Journal entries newest-first: by count, date range, specific ids, full or one-line headlines                                  |
| `update_section`                                 | Upserts a knowledge section                                                                                                   |
| `update_reference`                               | Upserts a reference document                                                                                                  |
| `edit_section` / `edit_reference`                | Replaces one exact passage in a section / reference; the rest of the document can't change. The preferred way to edit         |
| `append_journal`                                 | Appends a coaching journal entry                                                                                              |
| `correct_journal`                                | Attaches a correction to an entry — original text untouched, both returned by every read                                      |
| `archive_journal`                                | Flags entries as archived: headlines at session start, full text still via `ids`, search unaffected                           |
| `delete_section` / `delete_reference`            | Deletes a document (confirm required; `main` protected)                                                                       |
| `list_changes` / `get_change`                    | Change history: what each edit, overwrite or delete removed, so lost content can be found and re-applied                      |
| `add_open_item`                                  | Records a commitment (if-then next action) or a de-duplicated flag                                                            |
| `list_open_items`                                | Lists commitments/flags with OVERDUE markers — bounded (`limit`), `headlines` format for cheap scans                          |
| `resolve_open_item`                              | Closes an open item (done/dismissed); the note is stored beside the preserved content                                         |
| `record_metric` / `get_metrics`                  | Numeric series: 'event' kinds accumulate, 'state' kinds supersede via validity windows (`as_of` history)                      |
| `delete_metric`                                  | Removes one mistyped data point (confirm required)                                                                            |
| `list_topic_packs`                               | Lists installable coaching topics (training, nutrition, custom, …)                                                            |
| `get_topic_pack`                                 | Full pack: interview, section/reference skeletons, routine templates                                                          |
| `get_seed_updates` / `mark_seed_updates_applied` | Operator's pending seed-template improvements for this user, and marking them merged (only when the seed has an `UPDATES.md`) |
| `list_routines` / `get_routine`                  | The user's stored scheduled-routine prompts                                                                                   |
| `save_routine`                                   | Upserts a routine; partial updates keep the stored prompt — no retyping to change cadence/status                              |
| `delete_routine`                                 | Deletes a stored routine (confirm required)                                                                                   |
| `request_quota_increase`                         | Asks the operator for more storage, with a reason (multi-user mode)                                                           |
| `notify_user`                                    | Sends the user a Telegram message — e.g. a routine's check-in summary (only for users who linked Telegram)                    |
| `refresh_connected_servers`                      | Re-reads the tool lists of the user's connected gateway servers, bypassing the cache                                          |
| `get_version`                                    | Build info + per-table statistics incl. storage usage vs. quota                                                               |
