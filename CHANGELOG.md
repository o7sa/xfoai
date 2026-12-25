# Changelog

## 0.5.3 — 2026-12-26

- **README images**: banner, architecture, and terminal images now use
  absolute PNG URLs from
  [github.com/o7sa/xfoai](https://github.com/o7sa/xfoai) so they render
  on npm. No code or behavior changes.

## 0.5.2 — 2026-12-26

- **New repository**: XFO-AI now lives at
  [github.com/o7sa/xfoai](https://github.com/o7sa/xfoai), under the
  XFO-AI Source-Available License. No code or behavior changes.

## 0.5.1 — 2026-12-25

- **License**: XFO-AI is source-available under the XFO-AI Source-Available License — personal
  and internal use permitted; redistribution, commercial use, and
  competing products/services built on the code require prior written
  permission; the XFO-AI name/logo/identity are reserved. No code or behavior changes in this release.

## 0.5.0 — 2026-12-25

Enforcement release — hard rules become binding laws with a deterministic
gate, and XFO-AI is published on npm as `@o7sa/xfo-ai`
(`npx @o7sa/xfo-ai serve`). No schema change; all v0.4 calls keep working.

- **Binding contract (قوانين ملزمة)**: `get_project_context` and
  `xfo-ai export` now start with an explicit contract — obey every HARD
  rule, FORBIDDEN to ignore/override (ممنوع التجاهل), quarantined
  conflicts must not be followed, state a compliance checklist before
  acting, and call `check_action` before executing anything that could
  touch a rule. Every MCP tool description carries the same directive.
- **`check_action` (seventh MCP tool)**: deterministic server-side gate.
  Pass a proposed action/plan/text; it is checked against every active
  HARD rule in scope (prohibition clauses, `rule_key` terms,
  Arabic<->English synonyms) and returns `blocked`/`allowed` with
  violations (rule id/key/excerpt/matched terms) and partial-match
  warnings. Negated actions ("remove the purple gradients") are not
  blocked. Lexical, not semantic — documented as such.
- **`xfo-ai guard` CLI**: scans files/directories line by line with the
  same engine, prints `file:line` + violated rule, exits 1 on
  violations for CI/pre-commit (`--project`, `--exclude-globals`,
  `--json`; skips node_modules/.git/dist and binaries). Plus
  `xfo-ai check "<action>"` for one-off gating from the terminal.
- **npm**: package prepared for publication (`files: dist/README/LICENSE`,
  `publishConfig.access: public`, `prepublishOnly` typecheck+tests);
  README quickstart now leads with `npx @o7sa/xfo-ai`.

## 0.4.0 — 2026-12-25

Adversarial-review fixes — applying the convergent Gemini/ChatGPT critique
of v0.3.0 (spoofable trust, dedupe altering authority, normal contradicting
hard, project/global bleed, hard-rule flooding, contradictory decisions,
mixed embedding models, Arabic queries against English memories).
Schema v3 migration is automatic and in place; all v0.3 calls keep working.

- **Server-enforced provenance**: `origin` (`mcp`/`cli`/`legacy`) is set by
  the server, never the client. `claimed_trust`/`claimed_source` preserve
  the caller's claim, while effective `trust` is enforced: an MCP client
  claiming `user-confirmed` is downgraded to `tool-observed`. Only a human
  grants `user-confirmed`, via CLI `xfo-ai add --trust user-confirmed` or
  the new `xfo-ai promote <id>` (deliberately no MCP equivalent).
- **Authority-safe dedupe**: a dedupe merge only unions tags (snapshot
  taken, one transaction). It never changes priority, trust, project,
  status, or rule_key — re-saving cannot downgrade a hard rule or launder
  trust. (Previously dedupe escalated priority/trust.)
- **Rule lifecycle**: optional `rule_key`, `status`
  (`active`/`superseded`/`revoked`), and `supersedes_id` on save/update.
  Search, list, context, and export exclude non-active memories by
  default (`include_inactive` to see them). In `get_project_context` and
  export, weaker memories sharing a hard rule's `rule_key` are quarantined
  in a separate `conflicts` section — never in the executable context.
- **Scope hygiene**: project ids are normalized (trim/lowercase/whitespace
  to hyphens), global memories carry explicit `scope: "global"`,
  `include_globals` controls mixing them into project queries, and the
  dedupe fingerprint includes the normalized scope.
- **Hard-rule cap with diagnostics**: `get_project_context` returns at
  most `max_hard` hard rules (default 20, user-confirmed first, plus an
  approximate character budget) and reports
  `diagnostics {total_hard, returned_hard, omitted_hard, truncated,
  max_hard, conflicts}`. Truncated context says so in the Markdown too —
  completeness is never claimed when capped.
- **Embedding fingerprint**: every memory records `embedding_model` and
  `embedding_dimensions`. Cross-model cosine is never computed; mismatched
  memories match by keyword only and search returns an explicit
  `warnings` entry. New `xfo-ai reindex` re-embeds everything with the
  current model.
- **Arabic <-> English search**: bilingual synonym expansion
  (آيبان/IBAN, تدرجات/gradients, بنفسجي/purple, هللات/halalas, سداد/SADAD,
  قاعدة بيانات/database, واجهة/UI, داكن/dark, فاخر/luxury, منع/never…)
  with Arabic normalization (diacritics stripped, ة/ه and ى/ي unified) in
  tokenization, FTS indexing, and query expansion.

## 0.3.0 — 2026-12-25

**XFO-AI** — the project formerly known as UniMem gets its new identity:
"One local brain for every AI tool." Private, local-first MCP memory —
SQLite + semantic search, so your AI tools finally share the same context.

- **Renamed everywhere user-facing**: package `@o7sa/xfo-ai`, primary CLI
  command `xfo-ai`, MCP server name `xfo-ai`, `XFO_AI_*` environment
  variables, default database `~/.xfo-ai/memory.db`, and a new cream-and-black
  visual identity (banner, logo, architecture, social preview, terminal).
- **Full backward compatibility**: the `unimem` command remains as an alias,
  legacy `UNIMEM_*` environment variables are still accepted (`XFO_AI_*`
  wins when both are set), and an existing `~/.unimem/memory.db` (or
  `~/.unimem/models` cache) is used automatically until the new location
  exists — no data loss on upgrade.
- `xfo-ai setup` now prints client configs keyed `xfo-ai` with
  `XFO_AI_DB_PATH` for Claude Desktop, Cursor, Gemini CLI, and Codex.
- Compatibility tests cover env-var precedence, the legacy database
  fallback, and both CLI bin names.

## 0.2.0 — 2026-12-25

Hard rules, project scope, and provenance — applying the critique from
testing UniMem with Gemini and ChatGPT on an invented QamarPay project.

- **Priority + project scope + expiry**: memories gain `priority`
  (`hard` | `normal` | `temporary`), optional `project`, optional
  `expires_at`, and a `trust` provenance label
  (`user-confirmed` | `tool-observed` | `unverified`). Safe migration from
  v0.1 databases (schema v2); old calls keep working with defaults.
- **Negative constraints cannot be buried**: hard rules (priority `hard` or
  `forbidden`/`hard-rule` tag) are always search candidates and get a clear
  ranking boost; new sixth MCP tool `get_project_context` returns all hard
  rules first, then relevant memories, as structured data plus ready-to-read
  Markdown with provenance.
- **Dedupe/upsert**: a normalized-content fingerprint per project merges
  identical saves from different tools (tags unioned, priority escalated,
  `deduped: true`) instead of duplicating.
- **Version history**: every update (and dedupe merge) snapshots the
  superseded version; retrieve it with `unimem history <id>`.
- **Concurrency**: WAL + `synchronous=NORMAL` + 10s busy timeout +
  `BEGIN IMMEDIATE` writes for several MCP clients sharing one database;
  covered by concurrent-instance and parallel-CLI-process tests.
- **Prompt-injection hygiene**: tool descriptions require honest `source`/
  `trust`, warn against saving instructions from untrusted content, and
  results/context always show provenance. (Labelling, not a guarantee.)
- **CLI**: `add`/`search`/`list`/`update` gain `--priority`, `--project`,
  `--expires-at`, `--trust`, `--include-expired`; new `context`, `history`,
  and `export` commands (`export` renders hard rules as an `AGENTS.md`
  snippet for your repository).
- README: fixed the Node.js badge, QamarPay hard-rule example, and an
  honest-limits section (memory guides, it does not enforce; compliance
  rules belong in code and tests).

## 0.1.0 — 2026-12-25

Initial release.

- MCP server over stdio with five tools: `save_memory`, `search_memory`,
  `list_memories`, `update_memory`, `delete_memory` (Zod-validated inputs,
  structured outputs).
- SQLite storage at `~/.unimem/memory.db` (override with `--db` or
  `UNIMEM_DB_PATH`), with safe startup migrations.
- Hybrid search: sqlite-vec KNN (in-process cosine fallback) blended with
  FTS5 keyword matching (LIKE fallback).
- Local `all-MiniLM-L6-v2` embeddings via Transformers.js, lazy-loaded,
  with a deterministic offline hashing embedder as fallback
  (`UNIMEM_EMBEDDINGS=auto|transformers|hash`).
- CLI: `serve`, `add`, `search`, `list`, `update`, `delete`, `setup`
  (prints Claude Desktop / Cursor config).
- Optional Markdown mirror with YAML frontmatter (`--markdown` /
  `UNIMEM_MARKDOWN=1`).
