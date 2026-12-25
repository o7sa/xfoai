import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { MemoryStore } from "../src/db.js";
import { HashEmbeddingProvider } from "../src/embeddings.js";
import { MemoryNotFoundError } from "../src/types.js";

let dir: string;
let store: MemoryStore;

function openStore(options: { markdown?: boolean } = {}): MemoryStore {
  return new MemoryStore({
    dbPath: join(dir, "memory.db"),
    embeddingProvider: new HashEmbeddingProvider(),
    markdown: options.markdown ?? false,
    notesDir: join(dir, "notes"),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "xfo-ai-test-"));
  store = openStore();
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("MemoryStore CRUD", () => {
  test("saves and reads back a memory with defaults", async () => {
    const saved = await store.save({ content: "I prefer dark mode everywhere" });
    assert.match(saved.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(saved.category, "general");
    assert.deepEqual(saved.tags, []);
    assert.equal(saved.source, null);
    assert.ok(!Number.isNaN(Date.parse(saved.created_at)), "created_at is ISO");
    assert.equal(saved.created_at, saved.updated_at);

    const fetched = store.getById(saved.id);
    const { deduped, ...savedMemory } = saved;
    assert.equal(deduped, false);
    assert.deepEqual(fetched, savedMemory);
    assert.equal(store.count(), 1);
  });

  test("stores category, tags (de-duplicated) and source", async () => {
    const saved = await store.save({
      content: "Use Tailwind for styling",
      category: "code_style",
      tags: ["tailwind", "css", "tailwind", "  "],
      source: "cursor",
    });
    assert.equal(saved.category, "code_style");
    assert.deepEqual(saved.tags, ["tailwind", "css"]);
    assert.equal(saved.source, "cursor");
  });

  test("rejects empty content", async () => {
    await assert.rejects(() => store.save({ content: "   " }), /must not be empty/);
  });

  test("lists most recent first and filters by category and tag", async () => {
    await store.save({ content: "first fact", category: "fact", tags: ["a"] });
    await store.save({ content: "second preference", category: "preference", tags: ["b"] });
    const third = await store.save({
      content: "third fact",
      category: "fact",
      tags: ["A", "c"],
    });

    const all = store.list();
    assert.equal(all.length, 3);
    assert.equal(all[0]?.id, third.id);

    const facts = store.list({ category: "fact" });
    assert.equal(facts.length, 2);
    assert.ok(facts.every((m) => m.category === "fact"));

    const tagged = store.list({ tag: "a" }); // case-insensitive
    assert.equal(tagged.length, 2);

    assert.equal(store.list({ limit: 1 }).length, 1);
  });

  test("updates content, category and tags", async () => {
    const saved = await store.save({
      content: "We deploy on Fridays",
      category: "workflow",
      tags: ["deploy"],
    });
    const updated = await store.update(saved.id, {
      content: "We never deploy on Fridays",
      tags: ["deploy", "policy"],
    });
    assert.equal(updated.id, saved.id);
    assert.equal(updated.content, "We never deploy on Fridays");
    assert.equal(updated.category, "workflow");
    assert.deepEqual(updated.tags, ["deploy", "policy"]);
    assert.ok(updated.updated_at >= saved.updated_at);
    assert.equal(store.getById(saved.id)?.content, "We never deploy on Fridays");
  });

  test("update of a missing ID throws MemoryNotFoundError", async () => {
    await assert.rejects(
      () => store.update("does-not-exist", { content: "x" }),
      (error: unknown) =>
        error instanceof MemoryNotFoundError && /does-not-exist/.test(error.message),
    );
  });

  test("deletes a memory and reports missing IDs clearly", async () => {
    const saved = await store.save({ content: "temporary note about zebras" });
    const deleted = store.delete(saved.id);
    assert.equal(deleted.id, saved.id);
    assert.equal(store.getById(saved.id), null);
    assert.equal(store.count(), 0);
    assert.throws(() => store.delete(saved.id), MemoryNotFoundError);
    assert.throws(() => store.delete("nope"), /Memory not found: nope/);
  });
});

describe("MemoryStore search", () => {
  test("ranks the most relevant memory first", async () => {
    await store.save({
      content: "I prefer TypeScript with strict mode and Tailwind CSS",
      category: "preference",
      tags: ["typescript", "tailwind"],
    });
    const dbMemory = await store.save({
      content: "The API uses PostgreSQL as the database and Redis for caching",
      category: "project",
      tags: ["postgres", "redis"],
    });
    await store.save({
      content: "My dog is called Biscuit and loves the park",
      category: "fact",
    });

    const results = await store.search("which database and cache does the API use?");
    assert.ok(results.length >= 1);
    assert.equal(results[0]?.id, dbMemory.id);
    assert.ok((results[0]?.score ?? 0) > 0);
    assert.ok(results[0]?.similarity !== null);
  });

  test("filters search results by category and tag", async () => {
    await store.save({
      content: "Deploy the frontend with Vercel",
      category: "workflow",
      tags: ["vercel"],
    });
    await store.save({
      content: "Deploy the backend with Fly.io",
      category: "workflow",
      tags: ["fly"],
    });
    await store.save({
      content: "I like deploying early and often",
      category: "preference",
      tags: ["vercel"],
    });

    const byCategory = await store.search("deploy", { category: "preference" });
    assert.ok(byCategory.length >= 1);
    assert.ok(byCategory.every((r) => r.category === "preference"));

    const byTag = await store.search("deploy", { tag: "fly" });
    assert.equal(byTag.length, 1);
    assert.match(byTag[0]?.content ?? "", /Fly\.io/);
  });

  test("respects the limit and handles an empty database", async () => {
    assert.deepEqual(await store.search("anything"), []);
    for (let i = 0; i < 5; i++) {
      await store.save({ content: `note number ${i} about testing` });
    }
    const results = await store.search("testing notes", { limit: 2 });
    assert.equal(results.length, 2);
  });

  test("deleted and updated memories are reflected in search", async () => {
    const saved = await store.save({ content: "The staging server is called alpha" });
    await store.update(saved.id, { content: "The staging server is called omega" });
    let results = await store.search("staging server omega");
    assert.equal(results[0]?.id, saved.id);
    assert.match(results[0]?.content ?? "", /omega/);

    store.delete(saved.id);
    results = await store.search("staging server omega");
    assert.ok(results.every((r) => r.id !== saved.id));
  });

  test("rejects an empty query", async () => {
    await assert.rejects(() => store.search("  "), /must not be empty/);
  });
});

describe("persistence and capabilities", () => {
  test("data survives closing and reopening the database", async () => {
    const saved = await store.save({
      content: "Remember the launch checklist",
      category: "project",
    });
    store.close();

    store = openStore();
    assert.equal(store.count(), 1);
    assert.equal(store.getById(saved.id)?.content, "Remember the launch checklist");
    const results = await store.search("launch checklist");
    assert.equal(results[0]?.id, saved.id);
  });

  test("reports search capabilities without crashing", () => {
    assert.equal(typeof store.capabilities.sqliteVec, "boolean");
    assert.equal(typeof store.capabilities.fts5, "boolean");
  });
});

describe("Markdown mirror", () => {
  test("writes, updates and removes note files with frontmatter", async () => {
    store.close();
    store = openStore({ markdown: true });

    const saved = await store.save({
      content: "Mirror me to Markdown",
      category: "fact",
      tags: ["mirror"],
      source: "test",
    });
    const file = join(dir, "notes", `${saved.id}.md`);
    assert.ok(existsSync(file));
    const text = readFileSync(file, "utf8");
    assert.match(text, /^---\n/);
    assert.ok(text.includes(`id: "${saved.id}"`));
    assert.ok(text.includes('category: "fact"'));
    assert.ok(text.includes('tags: ["mirror"]'));
    assert.ok(text.includes("Mirror me to Markdown"));

    await store.update(saved.id, { content: "Mirror updated content" });
    assert.ok(readFileSync(file, "utf8").includes("Mirror updated content"));

    store.delete(saved.id);
    assert.ok(!existsSync(file));
  });

  test("mirror file is removed on delete even without --markdown", async () => {
    store.close();
    store = openStore({ markdown: true });
    const saved = await store.save({ content: "mirror cleanup check" });
    const file = join(dir, "notes", `${saved.id}.md`);
    assert.ok(existsSync(file));

    store.close();
    store = openStore({ markdown: false });
    store.delete(saved.id);
    assert.ok(!existsSync(file));
  });
});
