import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Memory } from "./types.js";
import { log } from "./utils.js";

/**
 * Optional human-readable mirror: one Markdown file per memory with YAML
 * frontmatter, so the store can be browsed in Obsidian or VS Code.
 * The SQLite database stays the source of truth; mirror failures are
 * logged to stderr and never fail the actual memory operation.
 */
export class MarkdownMirror {
  private readonly notesDir: string;

  constructor(notesDir: string) {
    this.notesDir = notesDir;
  }

  get directory(): string {
    return this.notesDir;
  }

  private fileFor(id: string): string {
    // IDs are UUIDs we generate, but never trust an ID as a path blindly.
    const safe = id.replace(/[^A-Za-z0-9._-]/g, "_");
    return join(this.notesDir, `${safe}.md`);
  }

  write(memory: Memory): void {
    try {
      mkdirSync(this.notesDir, { recursive: true });
      writeFileSync(this.fileFor(memory.id), renderMarkdown(memory), "utf8");
    } catch (error) {
      log(
        `Warning: could not write Markdown mirror for ${memory.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  exists(id: string): boolean {
    return existsSync(this.fileFor(id));
  }

  remove(id: string): void {
    try {
      rmSync(this.fileFor(id), { force: true });
    } catch (error) {
      log(
        `Warning: could not remove Markdown mirror for ${id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

function yamlString(value: string): string {
  // JSON string syntax is valid YAML double-quoted scalar syntax.
  return JSON.stringify(value);
}

export function renderMarkdown(memory: Memory): string {
  const lines = [
    "---",
    `id: ${yamlString(memory.id)}`,
    `category: ${yamlString(memory.category)}`,
    `tags: [${memory.tags.map(yamlString).join(", ")}]`,
    `source: ${memory.source === null ? "null" : yamlString(memory.source)}`,
    `priority: ${yamlString(memory.priority)}`,
    `project: ${memory.project === null ? "null" : yamlString(memory.project)}`,
    `expires_at: ${memory.expires_at === null ? "null" : yamlString(memory.expires_at)}`,
    `trust: ${yamlString(memory.trust)}`,
    `origin: ${yamlString(memory.origin)}`,
    `claimed_trust: ${memory.claimed_trust === null ? "null" : yamlString(memory.claimed_trust)}`,
    `claimed_source: ${memory.claimed_source === null ? "null" : yamlString(memory.claimed_source)}`,
    `rule_key: ${memory.rule_key === null ? "null" : yamlString(memory.rule_key)}`,
    `status: ${yamlString(memory.status)}`,
    `scope: ${yamlString(memory.scope)}`,
    `created_at: ${yamlString(memory.created_at)}`,
    `updated_at: ${yamlString(memory.updated_at)}`,
    "---",
    "",
    memory.content,
    "",
  ];
  return lines.join("\n");
}
