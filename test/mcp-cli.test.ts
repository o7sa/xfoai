import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(projectRoot, "dist", "index.js");

let dir: string;
let dbPath: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "xfo-ai-e2e-"));
  dbPath = join(dir, "memory.db");
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, XFO_AI_EMBEDDINGS: "hash" },
    timeout: 30_000,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("CLI", () => {
  test("add, search, list, delete and setup work end to end", () => {
    const added = runCli([
      "add",
      "I prefer pnpm over npm for monorepos",
      "--category",
      "preference",
      "--tags",
      "pnpm,monorepo",
      "--db",
      dbPath,
      "--json",
    ]);
    assert.equal(added.status, 0, added.stderr);
    const memory = JSON.parse(added.stdout) as { id: string; category: string };
    assert.equal(memory.category, "preference");

    const searched = runCli(["search", "pnpm monorepo", "--db", dbPath]);
    assert.equal(searched.status, 0, searched.stderr);
    assert.match(searched.stdout, /pnpm over npm/);

    const listed = runCli(["list", "--db", dbPath]);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /1 memory\./);

    const setup = runCli(["setup", "--db", dbPath]);
    assert.equal(setup.status, 0, setup.stderr);
    assert.match(setup.stdout, /Claude Desktop/);
    assert.match(setup.stdout, /Cursor/);
    assert.match(setup.stdout, /Gemini CLI/);
    assert.match(setup.stdout, /~\/.gemini\/settings\.json/);
    assert.match(setup.stdout, /gemini mcp add -s user/);
    assert.match(setup.stdout, /OpenAI Codex/);
    assert.match(setup.stdout, /\[mcp_servers\.xfo-ai\]/);
    assert.match(setup.stdout, /ChatGPT on the web cannot launch a local stdio/);
    assert.match(setup.stdout, /"xfo-ai"/);

    const setupJson = runCli(["setup", "--json", "--db", dbPath]);
    assert.equal(setupJson.status, 0, setupJson.stderr);
    const configs = JSON.parse(setupJson.stdout) as {
      claudeDesktop: { mcpServers: { "xfo-ai": { command: string } } };
      geminiCli: { mcpServers: { "xfo-ai": { env: { XFO_AI_DB_PATH: string } } } };
      codexToml: string;
    };
    assert.equal(configs.claudeDesktop.mcpServers["xfo-ai"].command, "xfo-ai");
    assert.equal(configs.geminiCli.mcpServers["xfo-ai"].env.XFO_AI_DB_PATH, dbPath);
    assert.match(configs.codexToml, /command = "xfo-ai"/);
    assert.match(configs.codexToml, /\[mcp_servers\.xfo-ai\.env\]/);

    const codexOnly = runCli(["setup", "--client", "codex", "--db", dbPath]);
    assert.equal(codexOnly.status, 0, codexOnly.stderr);
    assert.match(codexOnly.stdout, /config\.toml/);
    assert.doesNotMatch(codexOnly.stdout, /Gemini CLI —/);

    const deleted = runCli(["delete", memory.id, "--db", dbPath]);
    assert.equal(deleted.status, 0, deleted.stderr);
    assert.match(deleted.stdout, /Deleted memory/);

    const deleteAgain = runCli(["delete", memory.id, "--db", dbPath]);
    assert.notEqual(deleteAgain.status, 0);
    assert.match(deleteAgain.stderr, /Memory not found/);
  });

  test("--help is clean and unknown categories are rejected", () => {
    const help = runCli(["--help"]);
    assert.equal(help.status, 0);
    for (const command of ["serve", "add", "search", "list", "delete", "setup"]) {
      assert.match(help.stdout, new RegExp(command));
    }

    const bad = runCli(["add", "x", "--category", "banana", "--db", dbPath]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Invalid category/);
  });
});

/* ------------------------------------------------------------------ */
/* Real MCP protocol test over stdio                                   */
/* ------------------------------------------------------------------ */

interface JsonRpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class McpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private readonly pending = new Map<
    number,
    { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }
  >();
  private nextId = 1;
  stderr = "";

  constructor(db: string) {
    this.child = spawn(process.execPath, [cliPath, "serve", "--db", db], {
      env: { ...process.env, UNIMEM_EMBEDDINGS: "hash" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline = this.buffer.indexOf("\n");
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) {
          const message = JSON.parse(line) as JsonRpcResponse;
          if (message.id !== undefined) {
            const waiter = this.pending.get(message.id);
            if (waiter) {
              this.pending.delete(message.id);
              waiter.resolve(message);
            }
          }
        }
        newline = this.buffer.indexOf("\n");
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  request(method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}. stderr: ${this.stderr}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (response) => {
          clearTimeout(timer);
          resolve(response);
        },
        reject,
      });
      this.child.stdin.write(`${payload}\n`);
    });
  }

  notify(method: string): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 3_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

describe("MCP server over stdio", () => {
  test("initialize, tools/list and tools/call round-trip", async () => {
    const mcpDb = join(dir, "mcp-memory.db");
    const client = new McpStdioClient(mcpDb);
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "xfo-ai-test", version: "0.0.0" },
      });
      assert.equal(init.error, undefined, JSON.stringify(init));
      const serverInfo = (init.result?.serverInfo ?? {}) as { name?: string };
      assert.equal(serverInfo.name, "xfo-ai");
      client.notify("notifications/initialized");

      const tools = await client.request("tools/list", {});
      const toolList = (tools.result?.tools ?? []) as Array<{ name: string }>;
      assert.deepEqual(
        toolList.map((tool) => tool.name).sort(),
        [
          "check_action",
          "delete_memory",
          "get_project_context",
          "list_memories",
          "save_memory",
          "search_memory",
          "update_memory",
        ],
      );

      const saved = await client.request("tools/call", {
        name: "save_memory",
        arguments: {
          content: "Always run the tests before committing",
          category: "workflow",
          tags: ["testing"],
          source: "xfo-ai-test",
        },
      });
      const savedStructured = (saved.result?.structuredContent ?? {}) as {
        memory?: { id: string; content: string };
      };
      assert.ok(savedStructured.memory?.id, JSON.stringify(saved));
      assert.match(savedStructured.memory.content, /run the tests/);

      const searched = await client.request("tools/call", {
        name: "search_memory",
        arguments: { query: "tests before commit", limit: 5 },
      });
      const searchedStructured = (searched.result?.structuredContent ?? {}) as {
        results?: Array<{ id: string }>;
        count?: number;
      };
      assert.equal(searchedStructured.count, 1);
      assert.equal(searchedStructured.results?.[0]?.id, savedStructured.memory.id);

      const hard = await client.request("tools/call", {
        name: "save_memory",
        arguments: {
          content: "Never use purple gradients in QamarPay",
          category: "preference",
          priority: "hard",
          project: "qamarpay",
          tags: ["forbidden"],
          source: "xfo-ai-test",
          trust: "user-confirmed",
        },
      });
      const hardStructured = (hard.result?.structuredContent ?? {}) as {
        memory?: { id: string; priority: string };
        deduped?: boolean;
      };
      assert.equal(hardStructured.memory?.priority, "hard");
      assert.equal(hardStructured.deduped, false);

      const dupe = await client.request("tools/call", {
        name: "save_memory",
        arguments: {
          content: "never use purple gradients in qamarpay",
          project: "qamarpay",
          source: "another-tool",
        },
      });
      const dupeStructured = (dupe.result?.structuredContent ?? {}) as {
        memory?: { id: string };
        deduped?: boolean;
      };
      assert.equal(dupeStructured.deduped, true);
      assert.equal(dupeStructured.memory?.id, hardStructured.memory?.id);

      const context = await client.request("tools/call", {
        name: "get_project_context",
        arguments: { project: "qamarpay", query: "design colors" },
      });
      const contextStructured = (context.result?.structuredContent ?? {}) as {
        hard_rules?: Array<{ content: string }>;
        context?: string;
      };
      assert.equal(contextStructured.hard_rules?.length, 1);
      assert.match(contextStructured.hard_rules?.[0]?.content ?? "", /purple/);
      assert.match(contextStructured.context ?? "", /Hard rules/);

      const blocked = await client.request("tools/call", {
        name: "check_action",
        arguments: {
          project: "qamarpay",
          action: "add a purple gradient hero section",
        },
      });
      const blockedStructured = (blocked.result?.structuredContent ?? {}) as {
        verdict?: string;
        violations?: Array<{ rule_key: string | null }>;
      };
      assert.equal(blockedStructured.verdict, "blocked", JSON.stringify(blocked));
      assert.equal(blockedStructured.violations?.length, 1);

      const allowed = await client.request("tools/call", {
        name: "check_action",
        arguments: {
          project: "qamarpay",
          action: "emerald solid hero, Arabic RTL layout",
        },
      });
      const allowedStructured = (allowed.result?.structuredContent ?? {}) as {
        verdict?: string;
      };
      assert.equal(allowedStructured.verdict, "allowed", JSON.stringify(allowed));

      const missing = await client.request("tools/call", {
        name: "delete_memory",
        arguments: { id: "no-such-id" },
      });
      assert.equal(missing.result?.isError, true);
      const missingContent = (missing.result?.content ?? []) as Array<{ text: string }>;
      assert.match(missingContent[0]?.text ?? "", /Memory not found: no-such-id/);
    } finally {
      await client.close();
    }
  });
});
