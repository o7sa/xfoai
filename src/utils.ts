import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Log to stderr only. stdout is reserved for MCP JSON-RPC traffic. */
export function log(...args: unknown[]): void {
  console.error("[xfo-ai]", ...args);
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

/**
 * Read an XFO_AI_* environment variable, falling back to the legacy
 * UNIMEM_* name from before the XFO-AI rebrand. The new name wins.
 */
export function readEnv(
  env: NodeJS.ProcessEnv,
  suffix: string,
): string | undefined {
  return env[`XFO_AI_${suffix}`]?.trim() || env[`UNIMEM_${suffix}`]?.trim() || undefined;
}

export function defaultDbPath(home: string = homedir()): string {
  const current = join(home, ".xfo-ai", "memory.db");
  const legacy = join(home, ".unimem", "memory.db");
  // Never lose data in the rebrand: an existing legacy database keeps
  // being used until a database exists at the new location.
  if (!existsSync(current) && existsSync(legacy)) return legacy;
  return current;
}

/**
 * Resolve the database path. Precedence: explicit option > XFO_AI_DB_PATH
 * (legacy UNIMEM_DB_PATH accepted) > ~/.xfo-ai/memory.db, automatically
 * falling back to an existing ~/.unimem/memory.db.
 */
export function resolveDbPath(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = explicit?.trim() || readEnv(env, "DB_PATH") || defaultDbPath();
  const expanded = expandHome(candidate);
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

/**
 * Resolve the Markdown notes directory. Precedence: explicit option >
 * XFO_AI_NOTES_DIR (legacy UNIMEM_NOTES_DIR accepted) > a `notes/`
 * folder next to the database file (~/.xfo-ai/notes by default).
 */
export function resolveNotesDir(
  dbPath: string,
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = explicit?.trim() || readEnv(env, "NOTES_DIR");
  if (candidate) {
    const expanded = expandHome(candidate);
    return isAbsolute(expanded) ? expanded : resolve(expanded);
  }
  return join(dirname(dbPath), "notes");
}

export function envFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/** Whether the Markdown mirror is enabled (flag wins over XFO_AI_MARKDOWN / legacy UNIMEM_MARKDOWN). */
export function resolveMarkdownEnabled(
  explicit: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (explicit !== undefined) return explicit;
  return envFlag(readEnv(env, "MARKDOWN"));
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Parse a CLI `--tags a,b,c` value into a clean, de-duplicated list. */
export function parseTagsArg(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const tags = value
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
  return [...new Set(tags)];
}

export function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const cleaned = tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0);
  return [...new Set(cleaned)];
}

export function truncate(text: string, maxLength: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLength - 1))}…`;
}

export interface McpClientConfig {
  mcpServers: Record<
    string,
    { command: string; args: string[]; env: Record<string, string> }
  >;
}

/**
 * The JSON snippet JSON-config MCP clients need in order to launch XFO-AI.
 * This `mcpServers` shape is shared by Claude Desktop
 * (claude_desktop_config.json), Cursor (~/.cursor/mcp.json), and the
 * Gemini CLI (~/.gemini/settings.json).
 */
export function buildClientConfig(dbPath: string): McpClientConfig {
  return {
    mcpServers: {
      "xfo-ai": {
        command: "xfo-ai",
        args: ["serve"],
        env: {
          XFO_AI_DB_PATH: dbPath,
        },
      },
    },
  };
}

/**
 * The TOML snippet for OpenAI Codex (~/.codex/config.toml), which is also
 * shared by the ChatGPT desktop app and the Codex IDE extension.
 * Codex configures each MCP server as a `[mcp_servers.<name>]` table with
 * `command` / `args` / `env` for stdio servers.
 */
export function buildCodexConfigToml(dbPath: string): string {
  // JSON string escaping is compatible with TOML basic strings here.
  return [
    "[mcp_servers.xfo-ai]",
    `command = ${JSON.stringify("xfo-ai")}`,
    `args = [${JSON.stringify("serve")}]`,
    "",
    "[mcp_servers.xfo-ai.env]",
    `XFO_AI_DB_PATH = ${JSON.stringify(dbPath)}`,
    "",
  ].join("\n");
}
