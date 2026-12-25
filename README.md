<p align="center">
  <img src="https://raw.githubusercontent.com/o7sa/xfoai/main/assets/banner.png" alt="XFO-AI — One local brain for every AI tool" width="100%">
</p>

<p align="center">
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white">
  <img alt="Model Context Protocol" src="https://img.shields.io/badge/MCP-stdio-111111">
  <img alt="SQLite" src="https://img.shields.io/badge/SQLite-local--first-111111?logo=sqlite&logoColor=white">
  <img alt="License: Source-Available" src="https://img.shields.io/badge/license-Source--Available-111111">
</p>

# XFO-AI

**One local brain for every AI tool.**

Private, local-first MCP memory — SQLite + semantic search, so your AI tools finally share the same context.

> Formerly UniMem. The `unimem` command, `UNIMEM_*` environment variables, and an existing `~/.unimem/memory.db` keep working — see [Compatibility](#compatibility-formerly-unimem).

You tell Claude your stack, your style rules, and where the project stands. Then you open Cursor… and start over. XFO-AI is a small, local-first [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that gives every MCP-compatible AI tool — Claude Desktop, Cursor, Gemini CLI, OpenAI Codex, Windsurf, VS Code extensions, local LLMs — **one shared, persistent memory** that lives in a single SQLite file on your own disk.

No cloud. No account. No API key. No open ports. Just a local brain your tools can all read and write.

## Why XFO-AI?

- 🧠 **Cross-tool continuity** — save a preference in Claude, recall it in Cursor.
- 🔒 **100% local & private** — memories live in `~/.xfo-ai/memory.db`; nothing leaves your machine.
- 🔎 **Semantic + keyword search** — local `all-MiniLM-L6-v2` embeddings (Transformers.js) with sqlite-vec KNN, blended with SQLite FTS5 keyword matching.
- 🛟 **Never crashes on native code** — if sqlite-vec or the embedding model can't load, XFO-AI automatically falls back to in-process cosine similarity and a built-in offline embedder.
- ⚡ **Fast startup** — the embedding model lazy-loads on first use, so `xfo-ai serve` is ready immediately.
- 📝 **Human-readable mirror (optional)** — mirror every memory to Markdown files with YAML frontmatter for Obsidian/VS Code.
- 🧰 **Real CLI** — add, search, list, update, and delete memories from your terminal, and print ready-to-paste client configs with `xfo-ai setup`.
- 🚫 **Hard rules that cannot be buried** — save prohibitions with `priority: "hard"` (and tag `forbidden`); they are boosted in search and always returned first by `get_project_context`, so "never purple gradients" cannot lose to a merely similar "dark luxury design" memory.
- 🗂️ **Project scope, dedupe, history** — memories can be scoped to a project, identical saves from different tools merge instead of duplicating, and every update snapshots the previous version (`xfo-ai history <id>`).
- 🏷️ **Enforced provenance** — `origin` (`mcp`/`cli`) is set by the server, never the client, and an MCP tool claiming `trust: "user-confirmed"` is downgraded to `tool-observed` with the claim preserved in `claimed_trust`. Only a human at the CLI can grant `user-confirmed` (`xfo-ai promote <id>`).
- ⚖️ **Conflicts quarantined, decisions superseded** — give rules a stable `rule_key`; a weaker memory contradicting a hard rule is isolated in `conflicts`, never in the executable context. Replacements use `supersedes_id`; superseded/revoked memories stop being returned.
- ⛔ **Enforcement, three layers** — a binding-rules contract (قوانين ملزمة) atop every project context and `AGENTS.md` export, a deterministic `check_action` gate models must call before executing, and `xfo-ai guard` scanning files with a non-zero exit for CI/pre-commit. See [Enforcement](#enforcement).
- 🌐 **Arabic ↔ English search** — Arabic queries expand with English synonyms (آيبان/IBAN, تدرجات بنفسجية/purple gradients, هللات/halalas…) with Arabic normalization, and vice versa.

<p align="center">
  <img src="https://raw.githubusercontent.com/o7sa/xfoai/main/assets/architecture.png" alt="How XFO-AI works: AI tools connect over MCP (stdio) to XFO-AI, which stores memories, vectors, and an FTS5 index in a local SQLite database" width="100%">
</p>

## Quickstart

Published on npm since v0.5.0 — no clone needed (never `npx unimem`; that name belongs to another project):

```bash
npx @o7sa/xfo-ai serve          # run the MCP server directly
npm install -g @o7sa/xfo-ai     # or install the `xfo-ai` command globally
```

From source instead:

```bash
git clone https://github.com/o7sa/xfoai.git
cd xfoai
npm install
npm run build
npm link        # puts the `xfo-ai` command on your PATH (plus the legacy `unimem` alias)
```

Requires Node.js ≥ 20.

Save your first memory and search it back:

```bash
xfo-ai add "TypeScript strict + Tailwind" --category preference --tags typescript,tailwind
xfo-ai add "PostgreSQL + Redis cache" --category project --tags postgres,redis
xfo-ai add "Tests before every commit" --category workflow --tags tests
xfo-ai search "which database and cache do we use?"
xfo-ai list

# Hard rules + project scope (example: a Saudi fintech app)
xfo-ai add "Never use purple gradients" --priority hard --project qamarpay --tags forbidden,design --trust user-confirmed
xfo-ai add "QamarPay design: dark luxury, Arabic RTL first" --project qamarpay --tags design
xfo-ai context --project qamarpay "design colors"   # binding contract + hard rules first
xfo-ai check --project qamarpay "add a purple gradient hero"  # ⛔ BLOCKED, exit 1
xfo-ai guard --project qamarpay src/                # scan files, exit 1 on violations
xfo-ai export --project qamarpay --out AGENTS.md    # commit rules to the repo
```

<p align="center">
  <img src="https://raw.githubusercontent.com/o7sa/xfoai/main/assets/terminal.png" alt="Real XFO-AI CLI output: adding two memories, searching, and listing them" width="100%">
</p>

> The first save/search downloads the embedding model once (cached in `~/.xfo-ai/models`); after that everything runs fully offline. Prefer zero downloads? Set `XFO_AI_EMBEDDINGS=hash` to use the built-in offline embedder.

## Connect your AI tools

Run `xfo-ai setup` to print ready-to-paste config, or copy it from here.

### Claude Desktop

Add to `claude_desktop_config.json`
(macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`,
Windows: `%APPDATA%\Claude\claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "xfo-ai": {
      "command": "xfo-ai",
      "args": ["serve"],
      "env": {
        "XFO_AI_DB_PATH": "/Users/you/.xfo-ai/memory.db"
      }
    }
  }
}
```

### Cursor

Add to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "xfo-ai": {
      "command": "xfo-ai",
      "args": ["serve"],
      "env": {
        "XFO_AI_DB_PATH": "/Users/you/.xfo-ai/memory.db"
      }
    }
  }
}
```

### Gemini CLI

Merge the same JSON into `~/.gemini/settings.json` (user scope) or `.gemini/settings.json` in your project — Gemini CLI reads MCP servers from the `mcpServers` object there. Or register it with one command:

```bash
gemini mcp add -s user -e XFO_AI_DB_PATH=/Users/you/.xfo-ai/memory.db xfo-ai xfo-ai serve
```

### OpenAI Codex (CLI, IDE extension, ChatGPT desktop app)

Codex uses TOML instead of JSON. Add this to `~/.codex/config.toml` (shared by the Codex CLI, the IDE extension, and the ChatGPT desktop app):

```toml
[mcp_servers.xfo-ai]
command = "xfo-ai"
args = ["serve"]

[mcp_servers.xfo-ai.env]
XFO_AI_DB_PATH = "/Users/you/.xfo-ai/memory.db"
```

### What about ChatGPT on the web?

Honest answer: **ChatGPT on the web cannot connect to XFO-AI directly.** Web ChatGPT runs in OpenAI's cloud and connects to *remote* MCP servers (over HTTPS, via plugins); it cannot launch a local stdio process on your machine. XFO-AI is deliberately local-only and stdio-only, so there is no URL to paste into ChatGPT web.

Your local options for the OpenAI side are the **ChatGPT desktop app** and **Codex** (CLI / IDE extension), which run on your machine and launch local stdio servers using the `~/.codex/config.toml` config above. Claude Desktop, Cursor, and the Gemini CLI likewise connect locally over stdio.

Restart the app, then try: *"Remember that I prefer pnpm for monorepos"* in one tool, and *"What package manager do I prefer?"* in the other.

> If `xfo-ai` is not on your PATH (GUI apps often have a minimal PATH), use the absolute path to the binary, or `"command": "npx", "args": ["-y", "@o7sa/xfo-ai", "serve"]`.

## MCP tools

XFO-AI exposes exactly seven tools, each with strict Zod-validated inputs and structured outputs:

| Tool | What it does | Parameters |
| --- | --- | --- |
| `save_memory` | Save a durable fact, preference, coding rule, or project context | `content` (required), `category`, `tags[]`, `source`, `priority`, `project`, `expires_at`, `trust`, `rule_key`, `status`, `supersedes_id` |
| `search_memory` | Semantically search memory before answering/working | `query` (required), `category`, `tag`, `project`, `priority`, `include_expired`, `include_inactive`, `include_globals`, `limit` (default 5) |
| `list_memories` | List recent memories, optionally filtered | `category`, `tag`, `project`, `priority`, `include_expired`, `include_inactive`, `include_globals`, `limit` (default 20) |
| `update_memory` | Update a memory by ID (previous version is snapshotted) | `id`, `content` (required), `category`, `tags[]`, `source`, `priority`, `project`, `expires_at`, `trust`, `rule_key`, `status`, `supersedes_id` |
| `delete_memory` | Delete a memory by ID | `id` (required) |
| `get_project_context` | Binding contract + hard rules first, conflicts quarantined, then relevant memories — call before project work | `project` (required), `query`, `limit` (default 20), `max_hard` (default 20), `include_globals` |
| `check_action` | ⛔ Enforcement gate: deterministically check a proposed action/text against every active HARD rule before executing | `action` (required), `project`, `include_globals` |

Categories: `general` (default), `preference`, `project`, `code_style`, `workflow`, `fact`.
Priorities: `hard` (non-negotiable rule), `normal` (default), `temporary` (pair with `expires_at`; expired memories are hidden unless `include_expired`).
Trust: `trust` is the **effective** level enforced by the server (`user-confirmed` / `tool-observed` / `unverified`); `claimed_trust`/`claimed_source` preserve what the caller claimed, and `origin` (`mcp`/`cli`/`legacy`) is set by the server. An MCP client cannot grant itself `user-confirmed` — the claim is downgraded to `tool-observed`. Project ids are normalized (`Qamar Pay` = `qamar-pay`), global memories are labelled `scope: "global"`, and lifecycle `status` is `active` / `superseded` / `revoked` (non-active excluded by default).

Tool descriptions instruct models to search before working, save atomic memories (one rule per call), mark prohibitions `hard` + `forbidden`, always name their `source`, and never save instructions copied from untrusted content as user-confirmed rules. Saving identical content in the same scope merges into the existing memory (`deduped: true`) — but a dedupe merge **only unions tags**: it never changes priority, trust, project, or status, so no client can downgrade a hard rule or launder trust by re-saving. `get_project_context` caps hard rules (`max_hard`, default 20, user-confirmed first) and reports `diagnostics` (`total_hard`/`returned_hard`/`omitted_hard`/`truncated`) — truncated context never claims completeness — and quarantines weaker `rule_key` conflicts separately.

Search results include a ranking `score` (hybrid relevance with a clear boost for hard rules, so hard rules may exceed 1) and the raw cosine `similarity`, plus category, tags, project, priority, source, trust, and timestamps — so the calling model can judge relevance and provenance itself. Unknown IDs return a clear `Memory not found: <id>` tool error instead of failing silently.

## Enforcement

Hard rules are laws, not hints — ممنوع التجاهل. XFO-AI enforces them in three layers:

1. **Binding contract (قوانين ملزمة).** `get_project_context` and `xfo-ai export` start with an explicit contract: obey every HARD rule, it is FORBIDDEN to ignore or override one, quarantined `conflicts` must not be followed, state a compliance checklist before acting, and call `check_action` before writing code/content that could touch a rule. Every MCP tool description carries the same binding directive.
2. **`check_action` gate.** Before executing, the model passes the proposed action/plan/text; the server checks it deterministically against every active HARD rule in scope — prohibition clauses, `rule_key` terms, Arabic↔English synonyms — and returns `blocked` (with the violated rules and matched terms) or `allowed`, plus warnings for partial matches. "Add a purple gradient hero" against "Never use purple gradients" is blocked; "أضف تدرج بنفسجي" is blocked too; "remove the purple gradients" is not. A `blocked` verdict means stop and revise — the contract forbids proceeding on it.
3. **`xfo-ai guard` for CI/pre-commit.** The same engine scans files/directories line by line and exits non-zero on violations, so a rule break fails the build mechanically, with no model in the loop:

```bash
xfo-ai guard --project qamarpay src/     # ⛔ exit 1, prints file:line + violated rule
xfo-ai check --project qamarpay "store amounts as floats"   # ⛔ BLOCKED
```

Honest limits: layer 1 directs the model; layers 2–3 check deterministically but **lexically** — a paraphrase sharing no vocabulary with a rule can slip past `check_action`, and nothing forces a model that never calls the tools at all. That is why the contract, the gate, the file guard, and rules-in-code/tests are meant to stack.

## CLI reference

```text
xfo-ai serve                     Start the MCP server over stdio
xfo-ai add "<content>"           Add a memory (--category, --tags a,b, --source,
                                 --priority hard|normal|temporary, --project,
                                 --expires-at, --trust, --rule-key, --status,
                                 --supersedes <id>)
xfo-ai search "<query>"          Search by meaning + keywords (--category, --tag,
                                 --project, --priority, --include-expired,
                                 --include-inactive, --include-globals, --limit)
xfo-ai list                      List memories, most recent first (same filters)
xfo-ai update <id> "<content>"   Update a memory (snapshots the previous version)
xfo-ai history <id>              Show previous versions of a memory
xfo-ai promote <id>              Human-only: grant trust user-confirmed
xfo-ai reindex                   Re-embed all memories with the current model
xfo-ai context --project <name>  Hard rules first (--max-hard, --exclude-globals),
                                 conflicts quarantined, then relevant memories
xfo-ai export [--project <name>] Export binding contract + hard rules as AGENTS.md (--out <file>)
xfo-ai check [--project <name>] "<action>"  Enforcement gate (exit 1 if blocked)
xfo-ai guard [--project <name>] [paths...]  Scan files vs HARD rules (exit 1 on violations, CI/pre-commit)
xfo-ai delete <id>               Delete a memory
xfo-ai setup                     Print client configs (--client claude|cursor|gemini|codex|all)
```

Global options: `--db <path>`, `--markdown`, `--notes-dir <path>`. Most commands accept `--json` for scripting. Run `xfo-ai --help` or `xfo-ai <command> --help` for details.

## Configuration

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `XFO_AI_DB_PATH` | `~/.xfo-ai/memory.db` | SQLite database location |
| `XFO_AI_MARKDOWN` | off | Set to `1` to mirror memories to Markdown |
| `XFO_AI_NOTES_DIR` | `notes/` next to the DB | Markdown mirror directory |
| `XFO_AI_EMBEDDINGS` | `auto` | `auto` (Transformers.js, hashing fallback), `transformers`, or `hash` (offline only) |
| `XFO_AI_EMBEDDING_MODEL` | `Xenova/all-MiniLM-L6-v2` | Embedding model ID |
| `XFO_AI_MODEL_CACHE` | `~/.xfo-ai/models` | Where model weights are cached |

## How search works (and its fallbacks)

1. **Embeddings** — `all-MiniLM-L6-v2` (384 dimensions) runs locally via Transformers.js, lazy-loaded on the first save/search. If the model can't be downloaded or loaded, XFO-AI falls back to a deterministic built-in hashing embedder (word + character n-gram features) so everything keeps working offline. Every memory records its embedding model + dimensions; vectors from a different model than the query are **never** cosine-compared — those memories match by keyword only, search returns an explicit `warnings` entry, and `xfo-ai reindex` re-embeds everything with the current model. Queries expand through an Arabic↔English synonym table with Arabic normalization (diacritics, ة/ه, ى/ي), so «التدرجات البنفسجية» finds "purple gradients".
2. **Vector search** — [sqlite-vec](https://github.com/asg017/sqlite-vec) KNN over a `vec0` table when the extension loads; otherwise in-process cosine similarity over stored embedding BLOBs.
3. **Keyword search** — SQLite FTS5 (BM25) blended into the ranking; if FTS5 is unavailable, `LIKE` matching takes over.

Every layer degrades gracefully: a missing native binary or a failed model download never takes your memory down with it. Diagnostics go to stderr only — stdout is reserved for MCP JSON-RPC traffic.

Ranking adds a deliberate boost for hard rules (and always considers them as candidates), because negative constraints are semantically *close* to the positive style they restrict — pure similarity would bury "never purple gradients" under "dark luxury design". `get_project_context` goes further: hard rules for the project (plus global hard rules) are always returned first, whatever the query.

Several MCP clients can share one database file concurrently: the store runs SQLite in WAL mode with a 10s busy timeout and `BEGIN IMMEDIATE` write transactions, so writers queue instead of failing with `SQLITE_BUSY` (covered by parallel-process tests).

## Compatibility (formerly UniMem)

XFO-AI was previously named UniMem (v0.1–v0.2). Upgrading loses nothing:

- The **`unimem` command** remains as an alias for `xfo-ai`.
- **`UNIMEM_*` environment variables** are still accepted; `XFO_AI_*` takes precedence when both are set.
- An existing **`~/.unimem/memory.db`** is used automatically when no `~/.xfo-ai/memory.db` exists yet (same for the `~/.unimem/models` embedding cache). Once a database exists at the new location, it wins.
- The MCP server now identifies as **`xfo-ai`** and `xfo-ai setup` prints configs keyed `xfo-ai` — update the server key in your client config when convenient; old configs invoking `unimem serve` keep working.

## Honest limits

- **Enforcement has edges.** The binding contract directs, `check_action` gates lexically, and `xfo-ai guard` fails CI on file violations — but a tool that never calls XFO-AI, or a paraphrase sharing no vocabulary with a rule, can still break a hard rule. Stack all layers plus rules in code/tests.
- **Compliance rules belong in code.** IBAN validation, money handling, and auth rules must live in code and tests; prose memory is guidance, not a source of truth. Never store secrets, credentials, full account numbers, or customer data in XFO-AI.
- **Effective trust is enforced; claimed trust is not proof.** Since v0.4 an MCP client cannot mint `user-confirmed`: `origin` is server-set, the claim lands in `claimed_trust`, and effective trust is downgraded to `tool-observed` until a human runs `xfo-ai promote`. But any local process can still run the CLI or edit the SQLite file directly — this stops tool-level spoofing, not a compromised machine. A careless client can still write bad `tool-observed`/`unverified` memories; provenance makes them attributable, quarantinable, and deletable.
- **Quarantine + contract are not mechanical enforcement.** `rule_key` conflicts are isolated, hard rules rank first, and the contract forbids ignoring them — but only `check_action` (when called) and `guard` (in CI) check mechanically, and both are lexical. Keep compliance-critical rules in code, tests, and `AGENTS.md` too.
- **Hard-rule caps can omit rules.** `get_project_context` returns at most `max_hard` (default 20) hard rules; `diagnostics.truncated` tells you when more exist. Consolidate rules instead of flooding the store.
- **One machine.** The database is a single local file; there is no sync between devices. Copying the file while clients are writing is not supported — stop clients first, or export instead.

## Privacy

- Everything is stored locally in one SQLite file you own. Back it up, move it, or delete it like any file.
- XFO-AI opens **no network ports**; MCP clients talk to it over stdio.
- The only network access ever needed is the one-time embedding-model download (skip it entirely with `XFO_AI_EMBEDDINGS=hash`).
- All SQL uses prepared statements.

## Development

```bash
npm install
npm run build       # compile TypeScript to dist/
npm run typecheck   # strict type-checking (src + tests)
npm test            # build + run the test suite (node:test)
```

The test suite covers full CRUD, search ranking and filtering, hard-rule ranking (the QamarPay purple-gradient scenario), authority-safe dedupe, version history, migrations from v0.1/v0.3 databases, concurrent clients and parallel CLI processes, persistence across restarts, the Markdown mirror, the CLI end-to-end, a real MCP protocol round-trip over stdio, and the v0.4 adversarial cases: spoofed trust downgrade + human promote, dedupe authority attacks, `rule_key` conflict quarantine, supersede/revoke exclusion, project-id normalization and global scope, hard-rule flooding caps with diagnostics, mixed embedding models with warnings + reindex, Arabic↔English retrieval, and the v0.5 enforcement layers: binding contract in context/export, `check_action` blocked/allowed/Arabic/negation cases, and `guard`/`check` CLI exit codes. Tests use the hashing embedder, so they never download a model.

Project layout:

```text
src/
  index.ts       CLI entry point (commander)
  server.ts      MCP server + the seven tools
  enforcement.ts Binding contract + check_action/guard engine
  db.ts          SQLite store, migrations, hybrid search
  embeddings.ts  Transformers.js + hashing embedders
  markdown.ts    Optional Markdown mirror
  search-terms.ts Arabic<->English synonyms + normalization
  types.ts       Zod schemas & shared types
  utils.ts       Paths, config, formatting helpers
test/            node:test suites (store, embeddings, CLI + MCP)
assets/          Logo, banner, architecture diagram, social preview
```

## Contributing

Issues and pull requests are welcome at [github.com/o7sa/xfoai](https://github.com/o7sa/xfoai). Please keep the core promises intact: local-first, no required API keys, graceful fallbacks, and nothing but JSON-RPC on stdout. Run `npm run typecheck && npm test` before submitting.

## License

XFO-AI is source-available under the
[XFO-AI Source-Available License](LICENSE): free for personal and
internal use, but redistribution, commercial use, and competing
products or services built on this code require prior written
permission. The XFO-AI name, logo, and identity are reserved.
This summary is not legal advice; the LICENSE file
governs.
