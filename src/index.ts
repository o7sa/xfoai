#!/usr/bin/env node
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import {
  analyzeHardRule,
  checkTextAgainstRules,
  type RuleViolation,
} from "./enforcement.js";
import { Command, InvalidArgumentError } from "commander";
import { MemoryStore } from "./db.js";
import { createEmbeddingProvider } from "./embeddings.js";
import { XFO_AI_VERSION, serveStdio } from "./server.js";
import {
  MEMORY_CATEGORIES,
  MEMORY_PRIORITIES,
  MEMORY_STATUSES,
  MemoryNotFoundError,
  TRUST_LEVELS,
  type Memory,
  type MemoryCategory,
  type MemoryPriority,
  type MemoryStatus,
  type SearchResult,
  type TrustLevel,
} from "./types.js";
import {
  buildClientConfig,
  buildCodexConfigToml,
  parseTagsArg,
  resolveDbPath,
  resolveMarkdownEnabled,
  resolveNotesDir,
  truncate,
} from "./utils.js";

interface GlobalOptions {
  db?: string;
  markdown?: boolean;
  notesDir?: string;
}

class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseCategory(value: string): MemoryCategory {
  if ((MEMORY_CATEGORIES as readonly string[]).includes(value)) {
    return value as MemoryCategory;
  }
  throw new InvalidArgumentError(
    `Invalid category "${value}". Use one of: ${MEMORY_CATEGORIES.join(", ")}.`,
  );
}

function parsePriority(value: string): MemoryPriority {
  if ((MEMORY_PRIORITIES as readonly string[]).includes(value)) {
    return value as MemoryPriority;
  }
  throw new InvalidArgumentError(
    `Invalid priority "${value}". Use one of: ${MEMORY_PRIORITIES.join(", ")}.`,
  );
}

function parseStatus(value: string): MemoryStatus {
  if ((MEMORY_STATUSES as readonly string[]).includes(value)) {
    return value as MemoryStatus;
  }
  throw new InvalidArgumentError(
    `Invalid status "${value}". Use one of: ${MEMORY_STATUSES.join(", ")}.`,
  );
}

function parseTrust(value: string): TrustLevel {
  if ((TRUST_LEVELS as readonly string[]).includes(value)) {
    return value as TrustLevel;
  }
  throw new InvalidArgumentError(
    `Invalid trust "${value}". Use one of: ${TRUST_LEVELS.join(", ")}.`,
  );
}

function parseLimit(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError(`Invalid limit "${value}". Use a positive integer.`);
  }
  return parsed;
}

function openStore(options: GlobalOptions): MemoryStore {
  const dbPath = resolveDbPath(options.db);
  return new MemoryStore({
    dbPath,
    embeddingProvider: createEmbeddingProvider(),
    markdown: resolveMarkdownEnabled(options.markdown),
    notesDir: resolveNotesDir(dbPath, options.notesDir),
  });
}

function printMemory(memory: Memory & { deduped?: boolean }): void {
  console.log(
    memory.deduped
      ? `Already remembered — merged into existing memory ${memory.id} (deduped)`
      : `Saved memory ${memory.id}`,
  );
  console.log(`  category: ${memory.category}  priority: ${memory.priority}`);
  if (memory.project) console.log(`  project:  ${memory.project}`);
  if (memory.tags.length > 0) console.log(`  tags:     ${memory.tags.join(", ")}`);
  if (memory.expires_at) console.log(`  expires:  ${memory.expires_at}`);
  console.log(
    `  source:   ${memory.source ?? "-"}  origin: ${memory.origin}  trust: ${memory.trust}` +
      (memory.claimed_trust && memory.claimed_trust !== memory.trust
        ? ` (claimed: ${memory.claimed_trust}, downgraded by server)`
        : ""),
  );
  console.log(
    `  scope:    ${memory.scope}${memory.rule_key ? `  rule_key: ${memory.rule_key}` : ""}  status: ${memory.status}`,
  );
  console.log(`  content:  ${truncate(memory.content, 120)}`);
}

function printMemoriesTable(memories: Memory[]): void {
  if (memories.length === 0) {
    console.log("No memories found.");
    return;
  }
  for (const memory of memories) {
    const tags = memory.tags.length > 0 ? ` [${memory.tags.join(", ")}]` : "";
    const scope = memory.project ? ` {${memory.project}}` : "";
    const hard = memory.priority === "hard" ? " HARD" : "";
    console.log(
      `${memory.id}  ${memory.category.padEnd(11)} ${memory.updated_at.slice(0, 10)}  ${truncate(memory.content, 80)}${tags}${scope}${hard}`,
    );
  }
  console.log(`\n${memories.length} ${memories.length === 1 ? "memory" : "memories"}.`);
}

function printSearchResults(results: SearchResult[]): void {
  if (results.length === 0) {
    console.log("No matching memories found.");
    return;
  }
  results.forEach((result, index) => {
    const tags = result.tags.length > 0 ? ` [${result.tags.join(", ")}]` : "";
    const hard = result.priority === "hard" ? " HARD RULE" : "";
    console.log(
      `${index + 1}. [${result.score.toFixed(3)}] (${result.category}${hard}) ${truncate(result.content, 100)}${tags}`,
    );
    console.log(
      `   id: ${result.id}  updated: ${result.updated_at.slice(0, 10)}  source: ${result.source ?? "-"}  trust: ${result.trust}${result.project ? `  project: ${result.project}` : ""}`,
    );
  });
}

function addCommonOptions(command: Command): Command {
  return command
    .option("--db <path>", "path to the SQLite database (default: ~/.xfo-ai/memory.db, or $XFO_AI_DB_PATH; legacy ~/.unimem and $UNIMEM_DB_PATH still work)")
    .option("--markdown", "mirror memories to Markdown files (or set XFO_AI_MARKDOWN=1)")
    .option("--notes-dir <path>", "Markdown notes directory (default: notes/ next to the database)");
}

function mergedOptions(program: Command, command: Command): GlobalOptions {
  const fromProgram = program.opts<GlobalOptions>();
  const fromCommand = command.opts<GlobalOptions>();
  const merged: GlobalOptions = { ...fromProgram };
  for (const [key, value] of Object.entries(fromCommand)) {
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

async function withStore<T>(
  program: Command,
  command: Command,
  run: (store: MemoryStore) => Promise<T> | T,
): Promise<T> {
  const store = openStore(mergedOptions(program, command));
  try {
    return await run(store);
  } finally {
    store.close();
  }
}

const GUARD_SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "dist-test", ".next", "coverage",
]);
const GUARD_TEXT_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".md", ".mdx",
  ".css", ".scss", ".html", ".vue", ".svelte", ".py", ".rb", ".go",
  ".rs", ".java", ".kt", ".swift", ".php", ".sh", ".yml", ".yaml",
  ".toml", ".txt", ".sql", ".graphql",
]);

/** Expand guard targets to text files, skipping vendored/build dirs. */
function collectGuardFiles(targets: string[]): string[] {
  const files: string[] = [];
  const visit = (path: string): void => {
    let stats;
    try {
      stats = statSync(path);
    } catch {
      throw new CliError(`guard: path not found: ${path}`, 2);
    }
    if (stats.isDirectory()) {
      if (GUARD_SKIP_DIRS.has(basename(path))) return;
      for (const entry of readdirSync(path)) visit(join(path, entry));
    } else if (
      stats.isFile() &&
      (GUARD_TEXT_EXTS.has(extname(path).toLowerCase()) || !extname(path))
    ) {
      files.push(path);
    }
  };
  for (const target of targets) visit(target);
  return files;
}

export function buildProgram(): Command {
  const program = new Command();
  // The `unimem` command remains as a compatibility alias; help shows
  // whichever name was invoked.
  const invokedAs = basename(process.argv[1] ?? "").includes("unimem")
    ? "unimem"
    : "xfo-ai";
  program
    .name(invokedAs)
    .description(
      "XFO-AI — One local brain for every AI tool. Private, local-first MCP memory — SQLite + semantic search, so your AI tools finally share the same context.",
    )
    .version(XFO_AI_VERSION)
    .option("--db <path>", "path to the SQLite database (default: ~/.xfo-ai/memory.db, or $XFO_AI_DB_PATH; legacy ~/.unimem and $UNIMEM_DB_PATH still work)")
    .option("--markdown", "mirror memories to Markdown files (or set XFO_AI_MARKDOWN=1)")
    .option("--notes-dir <path>", "Markdown notes directory (default: notes/ next to the database)");

  addCommonOptions(
    program
      .command("serve")
      .description("Start the MCP server over stdio (used by Claude Desktop / Cursor configs)"),
  ).action(async (_options: GlobalOptions, command: Command) => {
    const store = openStore(mergedOptions(program, command));
    const shutdown = (): void => {
      store.close();
      process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    await serveStdio(store);
  });

  addCommonOptions(
    program
      .command("add")
      .description("Manually add a memory")
      .argument("<content...>", "the fact, preference, or rule to remember")
      .option("-c, --category <category>", `category (${MEMORY_CATEGORIES.join(" | ")})`, parseCategory)
      .option("-t, --tags <tags>", "comma-separated tags, e.g. nextjs,auth")
      .option("-s, --source <source>", "where this memory came from", "cli")
      .option("--priority <priority>", "hard | normal | temporary", parsePriority)
      .option("--project <project>", "project scope, e.g. qamarpay")
      .option("--expires-at <iso>", "expiry ISO timestamp (for temporary memories)")
      .option("--trust <trust>", "user-confirmed | tool-observed | unverified (CLI = human, taken at face value)", parseTrust)
      .option("--rule-key <key>", "stable rule key, e.g. gradients")
      .option("--status <status>", "active | superseded | revoked", parseStatus)
      .option("--supersedes <id>", "ID of an older memory this replaces")
      .option("--json", "print the saved memory as JSON"),
  ).action(
    async (
      contentParts: string[],
      options: GlobalOptions & {
        category?: MemoryCategory;
        tags?: string;
        source: string;
        priority?: MemoryPriority;
        project?: string;
        expiresAt?: string;
        trust?: TrustLevel;
        ruleKey?: string;
        status?: MemoryStatus;
        supersedes?: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      const content = contentParts.join(" ").trim();
      if (!content) throw new CliError("Nothing to save: content is empty.", 2);
      await withStore(program, command, async (store) => {
        const memory = await store.save({
          content,
          ...(options.category !== undefined ? { category: options.category } : {}),
          ...(parseTagsArg(options.tags) !== undefined
            ? { tags: parseTagsArg(options.tags) }
            : {}),
          source: options.source,
          ...(options.priority !== undefined ? { priority: options.priority } : {}),
          ...(options.project !== undefined ? { project: options.project } : {}),
          ...(options.expiresAt !== undefined ? { expires_at: options.expiresAt } : {}),
          ...(options.trust !== undefined ? { trust: options.trust } : {}),
          ...(options.ruleKey !== undefined ? { rule_key: options.ruleKey } : {}),
          ...(options.status !== undefined ? { status: options.status } : {}),
          ...(options.supersedes !== undefined
            ? { supersedes_id: options.supersedes }
            : {}),
          origin: "cli" as const,
        });
        if (options.json) console.log(JSON.stringify(memory, null, 2));
        else printMemory(memory);
      });
    },
  );

  addCommonOptions(
    program
      .command("search")
      .description("Search memories by meaning and keywords")
      .argument("<query...>", "natural language search query")
      .option("-c, --category <category>", `filter by category (${MEMORY_CATEGORIES.join(" | ")})`, parseCategory)
      .option("-t, --tag <tag>", "filter by tag")
      .option("--project <project>", "only memories in this project")
      .option("--priority <priority>", "hard | normal | temporary", parsePriority)
      .option("--include-expired", "include expired temporary memories")
      .option("--include-inactive", "include superseded/revoked memories")
      .option("--include-globals", "with --project, also include global memories")
      .option("-l, --limit <n>", "maximum results", parseLimit, 5)
      .option("--json", "print results as JSON"),
  ).action(
    async (
      queryParts: string[],
      options: GlobalOptions & {
        category?: MemoryCategory;
        tag?: string;
        project?: string;
        priority?: MemoryPriority;
        includeExpired?: boolean;
        includeInactive?: boolean;
        includeGlobals?: boolean;
        limit: number;
        json?: boolean;
      },
      command: Command,
    ) => {
      const query = queryParts.join(" ").trim();
      if (!query) throw new CliError("Nothing to search: query is empty.", 2);
      await withStore(program, command, async (store) => {
        const { results, warnings } = await store.searchDetailed(query, {
          ...(options.category !== undefined ? { category: options.category } : {}),
          ...(options.tag !== undefined ? { tag: options.tag } : {}),
          ...(options.project !== undefined ? { project: options.project } : {}),
          ...(options.priority !== undefined ? { priority: options.priority } : {}),
          ...(options.includeExpired !== undefined
            ? { includeExpired: options.includeExpired }
            : {}),
          ...(options.includeInactive !== undefined
            ? { includeInactive: options.includeInactive }
            : {}),
          ...(options.includeGlobals !== undefined
            ? { includeGlobals: options.includeGlobals }
            : {}),
          limit: options.limit,
        });
        for (const warning of warnings) console.error(`Warning: ${warning}`);
        if (options.json) console.log(JSON.stringify(results, null, 2));
        else printSearchResults(results);
      });
    },
  );

  addCommonOptions(
    program
      .command("list")
      .description("List stored memories, most recent first")
      .option("-c, --category <category>", `filter by category (${MEMORY_CATEGORIES.join(" | ")})`, parseCategory)
      .option("-t, --tag <tag>", "filter by tag")
      .option("--project <project>", "only memories in this project")
      .option("--priority <priority>", "hard | normal | temporary", parsePriority)
      .option("--include-expired", "include expired temporary memories")
      .option("--include-inactive", "include superseded/revoked memories")
      .option("--include-globals", "with --project, also include global memories")
      .option("-l, --limit <n>", "maximum memories", parseLimit, 20)
      .option("--json", "print memories as JSON"),
  ).action(
    async (
      options: GlobalOptions & {
        category?: MemoryCategory;
        tag?: string;
        project?: string;
        priority?: MemoryPriority;
        includeExpired?: boolean;
        includeInactive?: boolean;
        includeGlobals?: boolean;
        limit: number;
        json?: boolean;
      },
      command: Command,
    ) => {
      await withStore(program, command, (store) => {
        const memories = store.list({
          ...(options.category !== undefined ? { category: options.category } : {}),
          ...(options.tag !== undefined ? { tag: options.tag } : {}),
          ...(options.project !== undefined ? { project: options.project } : {}),
          ...(options.priority !== undefined ? { priority: options.priority } : {}),
          ...(options.includeExpired !== undefined
            ? { includeExpired: options.includeExpired }
            : {}),
          ...(options.includeInactive !== undefined
            ? { includeInactive: options.includeInactive }
            : {}),
          ...(options.includeGlobals !== undefined
            ? { includeGlobals: options.includeGlobals }
            : {}),
          limit: options.limit,
        });
        if (options.json) console.log(JSON.stringify(memories, null, 2));
        else printMemoriesTable(memories);
      });
    },
  );

  addCommonOptions(
    program
      .command("update")
      .description("Update an existing memory by ID")
      .argument("<id>", "memory ID")
      .argument("<content...>", "the new content")
      .option("-c, --category <category>", `category (${MEMORY_CATEGORIES.join(" | ")})`, parseCategory)
      .option("-t, --tags <tags>", "comma-separated tags (replaces existing tags)")
      .option("-s, --source <source>", "who is making this change", "cli")
      .option("--priority <priority>", "hard | normal | temporary", parsePriority)
      .option("--project <project>", "project scope (empty string clears it)")
      .option("--expires-at <iso>", "expiry ISO timestamp (empty string clears it)")
      .option("--trust <trust>", "user-confirmed | tool-observed | unverified", parseTrust)
      .option("--rule-key <key>", "stable rule key (empty string clears it)")
      .option("--status <status>", "active | superseded | revoked", parseStatus)
      .option("--supersedes <id>", "ID of an older memory this replaces")
      .option("--json", "print the updated memory as JSON"),
  ).action(
    async (
      id: string,
      contentParts: string[],
      options: GlobalOptions & {
        category?: MemoryCategory;
        tags?: string;
        source: string;
        priority?: MemoryPriority;
        project?: string;
        expiresAt?: string;
        trust?: TrustLevel;
        ruleKey?: string;
        status?: MemoryStatus;
        supersedes?: string;
        json?: boolean;
      },
      command: Command,
    ) => {
      const content = contentParts.join(" ").trim();
      if (!content) throw new CliError("Nothing to save: content is empty.", 2);
      await withStore(program, command, async (store) => {
        const memory = await store.update(id, {
          content,
          ...(options.category !== undefined ? { category: options.category } : {}),
          ...(parseTagsArg(options.tags) !== undefined
            ? { tags: parseTagsArg(options.tags) }
            : {}),
          source: options.source,
          ...(options.priority !== undefined ? { priority: options.priority } : {}),
          ...(options.project !== undefined
            ? { project: options.project.trim() || null }
            : {}),
          ...(options.expiresAt !== undefined
            ? { expires_at: options.expiresAt.trim() || null }
            : {}),
          ...(options.trust !== undefined ? { trust: options.trust } : {}),
          ...(options.ruleKey !== undefined
            ? { rule_key: options.ruleKey.trim() || null }
            : {}),
          ...(options.status !== undefined ? { status: options.status } : {}),
          ...(options.supersedes !== undefined
            ? { supersedes_id: options.supersedes }
            : {}),
          origin: "cli" as const,
        });
        if (options.json) console.log(JSON.stringify(memory, null, 2));
        else {
          console.log(`Updated memory ${memory.id}`);
          console.log(`  content: ${truncate(memory.content, 120)}`);
        }
      });
    },
  );

  addCommonOptions(
    program
      .command("delete")
      .description("Delete a memory by ID")
      .argument("<id>", "memory ID")
      .option("--json", "print the deleted memory as JSON"),
  ).action(
    async (id: string, options: GlobalOptions & { json?: boolean }, command: Command) => {
      await withStore(program, command, (store) => {
        const deleted = store.delete(id);
        if (options.json) console.log(JSON.stringify(deleted, null, 2));
        else console.log(`Deleted memory ${deleted.id}: ${truncate(deleted.content, 80)}`);
      });
    },
  );

  addCommonOptions(
    program
      .command("history")
      .description("Show previous versions of a memory (superseded by updates)")
      .argument("<id>", "memory ID")
      .option("--json", "print version history as JSON"),
  ).action(
    async (id: string, options: GlobalOptions & { json?: boolean }, command: Command) => {
      await withStore(program, command, (store) => {
        const versions = store.history(id);
        if (options.json) {
          console.log(JSON.stringify(versions, null, 2));
          return;
        }
        if (versions.length === 0) {
          console.log("No previous versions — this memory was never updated.");
          return;
        }
        for (const version of versions) {
          console.log(
            `v${version.version}  superseded ${version.superseded_at.slice(0, 19)}  (${version.reason}${version.changed_by ? ` by ${version.changed_by}` : ""})`,
          );
          console.log(`  ${truncate(version.content, 120)}`);
        }
      });
    },
  );

  addCommonOptions(
    program
      .command("context")
      .description("Print project context: hard rules first, then relevant memories")
      .requiredOption("--project <project>", "project name, e.g. qamarpay")
      .argument("[query...]", "what you are about to work on (ranks memories)")
      .option("-l, --limit <n>", "maximum non-hard memories", parseLimit, 20)
      .option("--max-hard <n>", "cap on hard rules returned (default 20)", parseLimit, 20)
      .option("--exclude-globals", "exclude global hard rules/memories")
      .option("--json", "print context as JSON"),
  ).action(
    async (
      queryParts: string[],
      options: GlobalOptions & {
        project: string;
        limit: number;
        maxHard: number;
        excludeGlobals?: boolean;
        json?: boolean;
      },
      command: Command,
    ) => {
      const query = queryParts.join(" ").trim();
      await withStore(program, command, async (store) => {
        const result = await store.projectContext({
          project: options.project,
          ...(query ? { query } : {}),
          limit: options.limit,
          maxHard: options.maxHard,
          includeGlobals: !options.excludeGlobals,
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else console.log(result.context);
      });
    },
  );

  addCommonOptions(
    program
      .command("export")
      .description("Export hard rules as an AGENTS.md snippet for a repository")
      .option("--project <project>", "only this project (plus global hard rules)")
      .option("--out <file>", "write to this file instead of stdout"),
  ).action(
    async (
      options: GlobalOptions & { project?: string; out?: string },
      command: Command,
    ) => {
      await withStore(program, command, (store) => {
        const markdown = store.exportAgentsMd(options.project);
        if (options.out) {
          writeFileSync(options.out, markdown, "utf8");
          console.log(`Wrote ${options.out}`);
        } else {
          console.log(markdown);
        }
      });
    },
  );

  addCommonOptions(
    program
      .command("promote")
      .description(
        "Promote a memory to effective trust user-confirmed (human-only; no MCP equivalent)",
      )
      .argument("<id>", "memory ID")
      .option("--json", "print the promoted memory as JSON"),
  ).action(
    async (id: string, options: GlobalOptions & { json?: boolean }, command: Command) => {
      await withStore(program, command, (store) => {
        const memory = store.promote(id);
        if (options.json) console.log(JSON.stringify(memory, null, 2));
        else {
          console.log(`Promoted memory ${memory.id} to trust: user-confirmed`);
          console.log(`  content: ${truncate(memory.content, 120)}`);
        }
      });
    },
  );

  addCommonOptions(
    program
      .command("reindex")
      .description(
        "Re-embed every memory with the current embedding model (fixes mixed-model stores)",
      )
      .option("--json", "print the result as JSON"),
  ).action(
    async (options: GlobalOptions & { json?: boolean }, command: Command) => {
      await withStore(program, command, async (store) => {
        const result = await store.reindex();
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(
            `Re-embedded ${result.count} ${result.count === 1 ? "memory" : "memories"} with ${result.model}`,
          );
        }
      });
    },
  );

  addCommonOptions(
    program
      .command("check")
      .description(
        "Enforcement gate: check a proposed action/text against HARD rules (exit 1 if blocked)",
      )
      .argument("<action...>", "the proposed action, plan, or text to check")
      .option("--project <project>", "project whose HARD rules apply (plus globals)")
      .option("--exclude-globals", "exclude global HARD rules")
      .option("--json", "print the verdict as JSON"),
  ).action(
    async (
      actionParts: string[],
      options: GlobalOptions & {
        project?: string;
        excludeGlobals?: boolean;
        json?: boolean;
      },
      command: Command,
    ) => {
      const action = actionParts.join(" ").trim();
      if (!action) throw new CliError("Nothing to check: action is empty.", 2);
      await withStore(program, command, (store) => {
        const result = store.checkAction({
          ...(options.project !== undefined ? { project: options.project } : {}),
          action,
          includeGlobals: !options.excludeGlobals,
        });
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(result.summary);
          for (const violation of result.violations) {
            console.log(
              `  ⛔ [${violation.rule_key ?? violation.memory_id}] ${violation.rule}`,
            );
            console.log(`     matched: ${violation.matched_terms.join(", ")}`);
          }
          for (const warning of result.warnings) {
            console.log(
              `  ⚠ [${warning.rule_key ?? warning.memory_id}] ${warning.rule}`,
            );
            console.log(`     matched: ${warning.matched_terms.join(", ")}`);
          }
        }
        if (result.verdict === "blocked") process.exitCode = 1;
      });
    },
  );

  addCommonOptions(
    program
      .command("guard")
      .description(
        "Scan files/directories against HARD rules; exit 1 on violations (CI / pre-commit)",
      )
      .argument("[paths...]", "files or directories to scan (default: current directory)")
      .option("--project <project>", "project whose HARD rules apply (plus globals)")
      .option("--exclude-globals", "exclude global HARD rules")
      .option("--json", "print violations as JSON"),
  ).action(
    async (
      paths: string[],
      options: GlobalOptions & {
        project?: string;
        excludeGlobals?: boolean;
        json?: boolean;
      },
      command: Command,
    ) => {
      await withStore(program, command, (store) => {
        const rules = store
          .hardRules(options.project, !options.excludeGlobals)
          .map(analyzeHardRule);
        const targets = paths.length > 0 ? paths : ["."];
        const findings: Array<
          RuleViolation & { file: string; line: number; text: string }
        > = [];
        let scanned = 0;
        for (const file of collectGuardFiles(targets)) {
          let content: string;
          try {
            content = readFileSync(file, "utf8");
          } catch {
            continue;
          }
          if (content.includes("\0")) continue; // binary
          scanned += 1;
          content.split(/\r?\n/).forEach((lineText, index) => {
            if (!lineText.trim()) return;
            const { violations } = checkTextAgainstRules(lineText, rules);
            for (const violation of violations) {
              findings.push({
                ...violation,
                file,
                line: index + 1,
                text: truncate(lineText.trim(), 120),
              });
            }
          });
        }
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                verdict: findings.length > 0 ? "blocked" : "allowed",
                project: options.project ?? null,
                checked_hard_rules: rules.length,
                scanned_files: scanned,
                violations: findings,
              },
              null,
              2,
            ),
          );
        } else if (findings.length === 0) {
          console.log(
            `✅ guard: no HARD rule violations in ${scanned} file(s) ` +
              `(${rules.length} hard rule(s) checked).`,
          );
        } else {
          console.log(
            `⛔ guard: ${findings.length} HARD rule violation(s) in ${scanned} scanned file(s):`,
          );
          for (const finding of findings) {
            console.log(`  ${finding.file}:${finding.line}  ${finding.text}`);
            console.log(
              `    violates [${finding.rule_key ?? finding.memory_id}] ${finding.rule}`,
            );
            console.log(`    matched: ${finding.matched_terms.join(", ")}`);
          }
        }
        if (findings.length > 0) process.exitCode = 1;
      });
    },
  );

  addCommonOptions(
    program
      .command("setup")
      .description(
        "Print ready-to-paste MCP config for Claude Desktop, Cursor, Gemini CLI, and Codex",
      )
      .option("--client <client>", "claude, cursor, gemini, codex, or all", "all")
      .option("--json", "print configs as JSON (Codex TOML is included as a string)"),
  ).action(
    (options: GlobalOptions & { client: string; json?: boolean }, command: Command) => {
      const client = options.client.toLowerCase();
      const clients = ["claude", "cursor", "gemini", "codex", "all"];
      if (!clients.includes(client)) {
        throw new CliError(
          `Invalid client "${options.client}". Use claude, cursor, gemini, codex, or all.`,
          2,
        );
      }
      const dbPath = resolveDbPath(mergedOptions(program, command).db);
      const config = buildClientConfig(dbPath);
      const configJson = JSON.stringify(config, null, 2);
      const codexToml = buildCodexConfigToml(dbPath);
      const show = (name: string): boolean => client === "all" || client === name;

      if (options.json) {
        if (client === "all") {
          console.log(
            JSON.stringify(
              {
                claudeDesktop: config,
                cursor: config,
                geminiCli: config,
                codexToml,
              },
              null,
              2,
            ),
          );
        } else if (client === "codex") {
          console.log(JSON.stringify({ codexToml }, null, 2));
        } else {
          console.log(configJson);
        }
        return;
      }

      if (show("claude")) {
        console.log("Claude Desktop — add this to claude_desktop_config.json");
        console.log(
          "(macOS: ~/Library/Application Support/Claude/claude_desktop_config.json,",
        );
        console.log(" Windows: %APPDATA%\\Claude\\claude_desktop_config.json)\n");
        console.log(configJson);
        console.log();
      }
      if (show("cursor")) {
        console.log("Cursor — add this to ~/.cursor/mcp.json\n");
        console.log(configJson);
        console.log();
      }
      if (show("gemini")) {
        console.log(
          "Gemini CLI — merge this into ~/.gemini/settings.json (user scope)",
        );
        console.log("or .gemini/settings.json in your project:\n");
        console.log(configJson);
        console.log(
          `\nOr run: gemini mcp add -s user -e XFO_AI_DB_PATH=${dbPath} xfo-ai xfo-ai serve`,
        );
        console.log();
      }
      if (show("codex")) {
        console.log(
          "OpenAI Codex — add this to ~/.codex/config.toml",
        );
        console.log(
          "(shared by the Codex CLI, IDE extension, and ChatGPT desktop app):\n",
        );
        console.log(codexToml);
      }
      console.log(
        "Then restart the app. XFO-AI stores everything locally in:",
      );
      console.log(`  ${dbPath}`);
      console.log(
        "Note: ChatGPT on the web cannot launch a local stdio server like XFO-AI;",
      );
      console.log(
        "it connects to remote MCP servers. Use the Codex config above with the",
      );
      console.log("ChatGPT desktop app / Codex CLI for local access.");
      console.log(
        "Tip: if `xfo-ai` is not on your PATH, use \"command\": \"npx\" with \"args\": [\"-y\", \"@o7sa/xfo-ai\", \"serve\"] (published on npm since v0.5.0; the legacy `unimem` command also works).",
      );
    },
  );
  return program;
}

async function main(): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  if (error instanceof MemoryNotFoundError) {
    console.error(`Error: Memory not found: ${error.memoryId}`);
    console.error("Run `xfo-ai list` to see valid IDs.");
    process.exitCode = 1;
    return;
  }
  if (error instanceof CliError) {
    console.error(`Error: ${error.message}`);
    process.exitCode = error.exitCode;
    return;
  }
  console.error(
    `Error: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
