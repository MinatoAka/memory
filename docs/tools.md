# Referensi tool terdaftar (generate)

> FILE INI DIGENERATE — jangan edit manual.
> Sumber kebenaran: registrasi tool di `src/index.ts` (`editor.add`).
> Regenerasi: `npm run docs:gen`. Pemeriksaan drift di CI: `npm run docs:check`.

Total tool terdaftar: 12.

## Daftar

| Tool | Deskripsi |
|---|---|
| `memory_record` | Save one atomic piece of durable project knowledge under a slug key (decision, convention, gotcha). Secrets-looking content is rejected. |
| `memory_recall` | Recall the most relevant stored memories for a query (keyword-scored snippets only, never the whole bank). Returned entries are marked used. |
| `memory_handoff` | Save a structured session handoff: goal, done, decisions with reasons, touched files, next steps, and pitfalls — for the next session to res… |
| `memory_context` | Build a compact context pack: the latest handoff plus the memories most relevant to a query (or the handoff goal) — the cheap substitute for… |
| `memory_budget` | Report the estimated context size of this session (measured by the context hook) against the configured budgetTokens option. |
| `memory_prune` | List stale (older than maxAgeDays since last use/update) and duplicate-content memories; with confirm:true, delete exactly those candidates.… |
| `memory_blocks` | Render named memory blocks (entries tagged block:<name>, e.g. block:persona) within a fixed character budget, the same rendering auto-recall… |
| `memory_health` | One-shot read-only health report for the memory banks (project + global): entry counts, corrupt JSONL lines, exact-duplicate content groups,… |
| `memory_storage` | Read-only report of the OpenCode session database: file/WAL sizes, freelist bytes, row counts, compaction rows by status per top sessions, o… |
| `memory_maintenance` | Safe one-call database housekeeping (dry-run by default): reports orphan rows and superseded/failed compaction rows; with confirm:true it ba… |
| `memory_db_inspect` | Read-only SQLite inspection (URI mode=ro, never writes): inspect a table's schema, row count, and a capped row sample, or run a capped SELEC… |
| `memory_catalog` | Compact cheat-sheet of tool signatures across the local plugin ecosystem (builder/deployer/reviewer/memory/otf/ollama-nothink/writer), parse… |

## `memory_record`

Save one atomic piece of durable project knowledge under a slug key (decision, convention, gotcha). Secrets-looking content is rejected.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `key` | string | ya | Slug key, e.g. deploy-flow or db-choice |
| `content` | string | ya | The knowledge, max 2000 chars |
| `tags` | array<string> |  |  |
| `scope` | project \| global |  | project (default, in this repo) or global (shared across projects) |
| `sources` | array<string> |  | Project-relative source files this knowledge depends on; SHA-256 recorded now and stale_sources flagged on recall when they change |

Output (properti teratas): `ok`, `key`, `scope`, `replaced`, `total`, `error`

## `memory_recall`

Recall the most relevant stored memories for a query (keyword-scored snippets only, never the whole bank). Returned entries are marked used.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `query` | string | ya | What you need to know for the current task |
| `limit` | integer |  |  |
| `scope` | project \| global \| all |  | Which banks to search (default all; project entries win key ties) |

Output (properti teratas): `ok`, `total`, `results`, `error`

## `memory_handoff`

Save a structured session handoff: goal, done, decisions with reasons, touched files, next steps, and pitfalls — for the next session to resume from.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `goal` | string | ya |  |
| `done` | array<string> |  |  |
| `decisions` | array<string> |  |  |
| `files` | array<string> |  |  |
| `next` | array<string> |  |  |
| `pitfalls` | array<string> |  |  |

Output (properti teratas): `ok`, `saved_at`, `counts`, `error`

## `memory_context`

Build a compact context pack: the latest handoff plus the memories most relevant to a query (or the handoff goal) — the cheap substitute for rereading project history.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `query` | string |  | Optional task query (defaults to the handoff goal) |

Output (properti teratas): `ok`, `has_handoff`, `memories`, `pack`, `estimated_tokens`, `error`

## `memory_budget`

Report the estimated context size of this session (measured by the context hook) against the configured budgetTokens option.

Input: _(tanpa properti)_

Output (properti teratas): `ok`, `estimated_tokens`, `chars`, `messages`, `budget_tokens`, `over_budget`, `measured_at`, `error`

## `memory_prune`

List stale (older than maxAgeDays since last use/update) and duplicate-content memories; with confirm:true, delete exactly those candidates. With mode:'consolidate', instead proposes deterministic merges of strongly overlapping entries (shared key/tag tokens) into one canonical entry carrying provenance; confirm:true applies them.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `maxAgeDays` | integer |  | Staleness threshold in days (default 90) |
| `confirm` | boolean |  | Actually delete/merge the candidates (default false: report only) |
| `scope` | project \| global \| all |  | Which banks to prune (default project) |
| `mode` | consolidate |  | Optional consolidation (DREAM) mode instead of stale/duplicate deletion |

Output (properti teratas): `ok`, `total`, `candidates`, `removed`, `error`

## `memory_blocks`

Render named memory blocks (entries tagged block:<name>, e.g. block:persona) within a fixed character budget, the same rendering auto-recall injects when the blocks option is on. Read-only; with blocks off it still renders so you can preview.

Input: _(tanpa properti)_

Output (properti teratas): `ok`

## `memory_health`

One-shot read-only health report for the memory banks (project + global): entry counts, corrupt JSONL lines, exact-duplicate content groups, contradictory duplicate keys, stale-source entries (project scope), and handoff completeness. Bounded single pass, writes nothing, retries nothing — fixes go through the normal record/prune tools afterwards.

Input: _(tanpa properti)_

Output (properti teratas): `ok`, `banks`, `handoff`, `issues`

## `memory_storage`

Read-only report of the OpenCode session database: file/WAL sizes, freelist bytes, row counts, compaction rows by status per top sessions, orphan counts, and sessions over a size threshold. Aggregation is done server-side in one call.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `dbPath` | string |  | Database path (default: ~/.local/share/opencode/opencode.db) |
| `limit` | integer |  | Top sessions to list (default 20) |
| `warnSessionMB` | number |  | Flag sessions larger than this as oversized (default 10) |

Output (properti teratas): `ok`, `db_path`, `sizes`, `freelist_bytes`, `counts`, `integrity`, `top_sessions`, `oversized_sessions`, `error`

## `memory_maintenance`

Safe one-call database housekeeping (dry-run by default): reports orphan rows and superseded/failed compaction rows; with confirm:true it backs up the DB first, deletes those rows (keeping the latest completed compaction per session), checkpoints the WAL, vacuums when freelist exceeds the threshold, and verifies integrity. Returns before/after sizes and deleted counts.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `confirm` | boolean |  | Actually delete + checkpoint/vacuum (default false: report only) |
| `vacuumThresholdMB` | number |  | Vacuum when freelist reaches this many MB (default 10) |
| `dbPath` | string |  | Database path (default: ~/.local/share/opencode/opencode.db) |

Output (properti teratas): `ok`, `dry_run`, `db_path`, `backup_path`, `deleted`, `counts_before`, `counts_after`, `sizes_before`, `sizes_after`, `freelist_before`, `freelist_after`, `checkpoint_busy`, `integrity`, `vacuum_done`, `vacuum_error`, `counts`, `sizes`, `freelist_bytes`, `error`

## `memory_db_inspect`

Read-only SQLite inspection (URI mode=ro, never writes): inspect a table's schema, row count, and a capped row sample, or run a capped SELECT/WITH query (EXPLAIN optionally). Multi-statement and write queries are rejected; rows and cell values are truncated.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `dbPath` | string |  | Database path (default: ~/.local/share/opencode/opencode.db) |
| `table` | string |  | Table to inspect: schema + row count + capped sample |
| `query` | string |  | Single read-only SELECT/WITH/EXPLAIN query (semicolon-separated multi-statements rejected) |
| `explain` | boolean |  | Prefix the query with EXPLAIN QUERY PLAN |
| `limit` | integer |  | Max rows returned (default 20) |

Output (properti teratas): `ok`, `db_path`, `table`, `schema_sql`, `columns`, `row_count`, `rows`, `truncated`, `explain`, `error`

## `memory_catalog`

Compact cheat-sheet of tool signatures across the local plugin ecosystem (builder/deployer/reviewer/memory/otf/ollama-nothink/writer), parsed from their registrations and cached in-process until a plugin file changes — call once per session instead of rediscovering signatures with search() every task.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `plugins` | string |  | Comma-separated plugin folder names to include (default: all found) |
| `catalogDirs` | array<string> |  | Plugin directories to scan (default: the standard ecosystem folders that exist) |

Output (properti teratas): `ok`, `cached`, `catalog`, `plugins`, `error`
