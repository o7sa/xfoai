import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { MemoryStore } from "../src/db.js";
import { HashEmbeddingProvider } from "../src/embeddings.js";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(projectRoot, "dist", "index.js");

let dir: string;
let store: MemoryStore;

function openStore(dbName = "memory.db"): MemoryStore {
  return new MemoryStore({
    dbPath: join(dir, dbName),
    embeddingProvider: new HashEmbeddingProvider(),
    notesDir: join(dir, "notes"),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "xfo-ai-v02-"));
  store = openStore();
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("priority, project scope, expiry, trust", () => {
  test("defaults keep v0.1 calls working", async () => {
    const saved = await store.save({ content: "plain old memory" });
    assert.equal(saved.priority, "normal");
    assert.equal(saved.project, null);
    assert.equal(saved.expires_at, null);
    assert.equal(saved.trust, "unverified");
    assert.equal(saved.deduped, false);
  });

  test("stores and filters by project and priority", async () => {
    await store.save({
      content: "QamarPay uses Next.js and Tailwind",
      category: "project",
      project: "qamarpay",
      source: "gemini-cli",
      trust: "user-confirmed",
    });
    await store.save({ content: "Global preference for dark mode", category: "preference" });
    await store.save({
      content: "Never use purple gradients",
      priority: "hard",
      project: "QamarPay",
      tags: ["forbidden"],
    });

    const projectMemories = store.list({ project: "QAMARPAY" });
    assert.equal(projectMemories.length, 2);
    const hard = store.list({ priority: "hard" });
    assert.equal(hard.length, 1);
    assert.match(hard[0]?.content ?? "", /purple/);

    const searched = await store.search("stack framework", { project: "qamarpay" });
    assert.ok(searched.every((r) => r.project?.toLowerCase() === "qamarpay"));
    assert.ok(searched.every((r) => r.trust !== undefined && "source" in r));
  });

  test("expired temporary memories are hidden unless requested", async () => {
    await store.save({
      content: "Sprint focus is the checkout flow",
      priority: "temporary",
      expires_at: "2000-01-01T00:00:00Z",
    });
    await store.save({ content: "Checkout flow uses Stripe" });
    assert.equal(store.list().length, 1);
    assert.equal(store.list({ includeExpired: true }).length, 2);
    const results = await store.search("checkout flow sprint");
    assert.ok(results.every((r) => !/Sprint focus/.test(r.content)));
    const withExpired = await store.search("checkout flow sprint", {
      includeExpired: true,
    });
    assert.ok(withExpired.some((r) => /Sprint focus/.test(r.content)));
    await assert.rejects(
      () => store.save({ content: "x", expires_at: "not-a-date" }),
      /Invalid expires_at/,
    );
  });
});

describe("hard rules cannot be buried (QamarPay scenario)", () => {
  test("design search returns the purple-gradient ban in the first results", async () => {
    await store.save({
      content: "QamarPay design: dark luxury interface, Arabic RTL first, gold accents",
      category: "preference",
      project: "qamarpay",
      tags: ["design", "dark", "luxury"],
      source: "gemini-cli",
      trust: "user-confirmed",
    });
    const ban = await store.save({
      content: "Never use purple gradients in QamarPay",
      category: "preference",
      priority: "hard",
      project: "qamarpay",
      tags: ["forbidden", "design"],
      source: "codex",
      trust: "user-confirmed",
    });
    // Distractors that are semantically close to a design query.
    for (const content of [
      "QamarPay color palette: deep charcoal backgrounds with warm gold highlights",
      "QamarPay typography: elegant Arabic typeface, generous line height",
      "QamarPay cards use subtle shadows and rounded corners on dark surfaces",
      "QamarPay landing page hero is dark, luxurious and minimal",
    ]) {
      await store.save({ content, category: "preference", project: "qamarpay" });
    }

    const results = await store.search("QamarPay design colors and gradients", {
      project: "qamarpay",
      limit: 5,
    });
    const banIndex = results.findIndex((r) => r.id === ban.id);
    assert.ok(banIndex >= 0, `ban missing from results: ${JSON.stringify(results.map((r) => r.content))}`);
    assert.ok(banIndex < 3, `ban ranked ${banIndex}, expected within first 3`);
  });

  test("get_project_context puts hard rules first, always", async () => {
    await store.save({
      content: "QamarPay stack is Next.js, Tailwind and Postgres",
      project: "qamarpay",
    });
    await store.save({
      content: "Never use purple gradients",
      priority: "hard",
      project: "qamarpay",
      tags: ["forbidden"],
      source: "user",
      trust: "user-confirmed",
    });
    await store.save({
      content: "Always validate Saudi IBANs server-side",
      tags: ["hard-rule"],
      project: "qamarpay",
    });
    await store.save({
      content: "Global hard rule: never commit secrets",
      priority: "hard",
    });
    await store.save({ content: "Unrelated other-project rule", priority: "hard", project: "other" });

    const context = await store.projectContext({
      project: "qamarpay",
      query: "database stack",
    });
    assert.equal(context.hard_rules.length, 3);
    assert.match(context.hard_rules[0]?.content ?? "", /purple/);
    assert.ok(context.hard_rules.every((m) => m.project !== "other"));
    assert.match(context.context, /Hard rules — always apply/);
    assert.match(context.context, /Never use purple gradients/);
    assert.match(context.context, /trust: user-confirmed/);
    assert.ok(context.memories.some((m) => /Next\.js/.test(m.content)));
  });
});

describe("dedupe / upsert", () => {
  test("identical content from another tool merges instead of duplicating", async () => {
    const first = await store.save({
      content: "Never use purple gradients!",
      project: "qamarpay",
      tags: ["design"],
      source: "gemini-cli",
    });
    const second = await store.save({
      content: "never   use purple gradients",
      project: "QamarPay",
      tags: ["forbidden"],
      priority: "hard",
      source: "codex",
      trust: "user-confirmed",
    });
    assert.equal(second.id, first.id);
    assert.equal(second.deduped, true);
    assert.equal(store.count(), 1);
    assert.deepEqual([...second.tags].sort(), ["design", "forbidden"]);
    // v0.4: a dedupe merge unions tags only — it cannot escalate or
    // downgrade priority, rewrite source, or launder trust.
    assert.equal(second.priority, "normal");
    assert.equal(second.source, "gemini-cli");
    assert.equal(second.trust, "unverified");

    // A later save still cannot change the stored priority either way.
    const third = await store.save({
      content: "Never use purple gradients",
      project: "qamarpay",
      priority: "hard",
      source: "cursor",
    });
    assert.equal(third.priority, "normal");

    // Same content in a different project is a different memory.
    const other = await store.save({
      content: "Never use purple gradients",
      project: "other-app",
    });
    assert.notEqual(other.id, first.id);
    assert.equal(other.deduped, false);
  });
});

describe("version history", () => {
  test("updates snapshot the superseded version", async () => {
    const saved = await store.save({
      content: "We deploy on Fridays",
      source: "claude",
    });
    await store.update(saved.id, {
      content: "We never deploy on Fridays",
      source: "codex",
    });
    await store.update(saved.id, {
      content: "Deploys happen Monday to Thursday only",
      source: "cursor",
    });

    const history = store.history(saved.id);
    assert.equal(history.length, 2);
    assert.equal(history[0]?.version, 2);
    assert.match(history[0]?.content ?? "", /never deploy/);
    assert.equal(history[0]?.changed_by, "cursor");
    assert.equal(history[1]?.version, 1);
    assert.match(history[1]?.content ?? "", /^We deploy/);
    assert.equal(history[1]?.changed_by, "codex");
    assert.throws(() => store.history("missing"), /Memory not found/);
  });
});

describe("migration from a v0.1 database", () => {
  test("adds columns, backfills fingerprints and keeps data searchable", async () => {
    store.close();
    const dbPath = join(dir, "v01.db");
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        tags TEXT NOT NULL DEFAULT '[]',
        source TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE memory_vectors (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        embedding BLOB NOT NULL,
        dimensions INTEGER NOT NULL,
        model TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO memories VALUES
        ('legacy-1', 'Legacy memory about espresso', 'preference', '["coffee"]',
         'claude', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      PRAGMA user_version = 1;
    `);
    legacy.close();

    store = openStore("v01.db");
    const migrated = store.getById("legacy-1");
    assert.equal(migrated?.content, "Legacy memory about espresso");
    assert.equal(migrated?.priority, "normal");
    assert.equal(migrated?.project, null);
    assert.equal(migrated?.trust, "unverified");

    // Fingerprint backfill means re-saving the same content dedupes.
    const again = await store.save({ content: "Legacy memory about espresso" });
    assert.equal(again.id, "legacy-1");
    assert.equal(again.deduped, true);
    assert.equal(store.count(), 1);

    const check = new Database(dbPath, { readonly: true });
    assert.equal(check.pragma("user_version", { simple: true }), 3);
    check.close();
  });
});

describe("concurrent clients", () => {
  test("two store instances write and read the same database", async () => {
    const other = openStore();
    try {
      const saves: Array<Promise<unknown>> = [];
      for (let i = 0; i < 10; i++) {
        saves.push(store.save({ content: `concurrent note ${i} from client A` }));
        saves.push(other.save({ content: `concurrent note ${i} from client B` }));
      }
      await Promise.all(saves);
      assert.equal(store.count(), 20);
      assert.equal(other.count(), 20);
      const results = await other.search("concurrent note", { limit: 5 });
      assert.equal(results.length, 5);
    } finally {
      other.close();
    }
  });

  test("parallel CLI processes add without SQLITE_BUSY failures", async () => {
    const dbPath = join(dir, "parallel.db");
    const runs = Array.from({ length: 6 }, (_, i) =>
      new Promise<{ status: number; stderr: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [cliPath, "add", `parallel cli memory ${i}`, "--db", dbPath],
          { env: { ...process.env, UNIMEM_EMBEDDINGS: "hash" } },
        );
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on("close", (code) => resolve({ status: code ?? 1, stderr }));
      }),
    );
    const outcomes = await Promise.all(runs);
    assert.ok(
      outcomes.every((o) => o.status === 0),
      JSON.stringify(outcomes),
    );
    const check = openStore("parallel.db");
    try {
      assert.equal(check.count(), 6);
    } finally {
      check.close();
    }
  });
});

describe("AGENTS.md export and CLI surface", () => {
  test("export renders hard rules first with provenance", async () => {
    await store.save({
      content: "Never use purple gradients",
      priority: "hard",
      project: "qamarpay",
      tags: ["forbidden"],
      source: "user",
      trust: "user-confirmed",
    });
    await store.save({ content: "QamarPay uses Postgres", project: "qamarpay" });
    const markdown = store.exportAgentsMd("qamarpay");
    assert.match(markdown, /# qamarpay — agent rules/);
    assert.match(markdown, /## Hard rules — always apply/);
    assert.ok(markdown.indexOf("purple") < markdown.indexOf("Postgres"));
    assert.match(markdown, /Compliance-critical rules/);
  });

  test("CLI add/context/history/export work end to end", () => {
    const dbPath = join(dir, "cli.db");
    const env = { ...process.env, UNIMEM_EMBEDDINGS: "hash" };
    const run = (args: string[]) =>
      spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", env });

    const added = run([
      "add", "Never use purple gradients",
      "--priority", "hard", "--project", "qamarpay", "--tags", "forbidden",
      "--trust", "user-confirmed", "--db", dbPath, "--json",
    ]);
    assert.equal(added.status, 0, added.stderr);
    const memory = JSON.parse(added.stdout) as { id: string; deduped: boolean };
    assert.equal(memory.deduped, false);

    const dupe = run([
      "add", "never use purple gradients",
      "--project", "qamarpay", "--db", dbPath,
    ]);
    assert.equal(dupe.status, 0, dupe.stderr);
    assert.match(dupe.stdout, /deduped/);

    const context = run(["context", "--project", "qamarpay", "--db", dbPath]);
    assert.equal(context.status, 0, context.stderr);
    assert.match(context.stdout, /Hard rules — always apply/);
    assert.match(context.stdout, /purple gradients/);

    const updated = run([
      "update", memory.id, "Never use purple or pink gradients",
      "--db", dbPath,
    ]);
    assert.equal(updated.status, 0, updated.stderr);
    const history = run(["history", memory.id, "--db", dbPath]);
    assert.equal(history.status, 0, history.stderr);
    assert.match(history.stdout, /Never use purple gradients/);

    const outFile = join(dir, "AGENTS.md");
    const exported = run(["export", "--project", "qamarpay", "--out", outFile, "--db", dbPath]);
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(readFileSync(outFile, "utf8"), /pink gradients/);
  });
});
