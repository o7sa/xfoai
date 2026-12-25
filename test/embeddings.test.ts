import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  EMBEDDING_DIMENSIONS,
  HashEmbeddingProvider,
  cosineSimilarity,
  createEmbeddingProvider,
} from "../src/embeddings.js";
import {
  buildClientConfig,
  buildCodexConfigToml,
  defaultDbPath,
  parseTagsArg,
  readEnv,
  resolveDbPath,
  resolveMarkdownEnabled,
  resolveNotesDir,
} from "../src/utils.js";

describe("HashEmbeddingProvider", () => {
  const provider = new HashEmbeddingProvider();

  test("produces deterministic 384-dimensional unit vectors", async () => {
    const a = await provider.embed("TypeScript strict mode");
    const b = await provider.embed("TypeScript strict mode");
    assert.equal(a.length, EMBEDDING_DIMENSIONS);
    assert.deepEqual([...a], [...b]);
    const norm = Math.sqrt([...a].reduce((sum, v) => sum + v * v, 0));
    assert.ok(Math.abs(norm - 1) < 1e-5);
  });

  test("similar texts are closer than unrelated texts", async () => {
    const query = await provider.embed("postgres database caching redis");
    const related = await provider.embed("The database is PostgreSQL with Redis caching");
    const unrelated = await provider.embed("My favourite breakfast is pancakes");
    assert.ok(
      cosineSimilarity(query, related) > cosineSimilarity(query, unrelated),
    );
  });
});

describe("createEmbeddingProvider", () => {
  test("hash mode needs no network or model", async () => {
    const provider = createEmbeddingProvider({ XFO_AI_EMBEDDINGS: "hash" });
    assert.equal(provider.name, "hashing-v1");
    assert.equal((await provider.embed("hello")).length, EMBEDDING_DIMENSIONS);
  });

  test("rejects an unknown mode with a clear error", () => {
    assert.throws(
      () => createEmbeddingProvider({ XFO_AI_EMBEDDINGS: "banana" }),
      /Invalid XFO_AI_EMBEDDINGS/,
    );
  });
});

describe("path and tag helpers", () => {
  test("explicit db path wins over the environment", () => {
    assert.equal(
      resolveDbPath("/tmp/explicit.db", { XFO_AI_DB_PATH: "/tmp/env.db" }),
      "/tmp/explicit.db",
    );
    assert.equal(
      resolveDbPath(undefined, { XFO_AI_DB_PATH: "/tmp/env.db" }),
      "/tmp/env.db",
    );
    assert.match(resolveDbPath(undefined, {}), /\.(xfo-ai|unimem)[/\\]memory\.db$/);
  });

  test("notes dir defaults to notes/ next to the database", () => {
    assert.equal(resolveNotesDir("/tmp/x/memory.db", undefined, {}), "/tmp/x/notes");
    assert.equal(
      resolveNotesDir("/tmp/x/memory.db", undefined, { XFO_AI_NOTES_DIR: "/tmp/notes" }),
      "/tmp/notes",
    );
  });

  test("parses comma-separated tags", () => {
    assert.deepEqual(parseTagsArg("nextjs, auth ,nextjs"), ["nextjs", "auth"]);
    assert.equal(parseTagsArg(undefined), undefined);
  });
});

describe("client config generation", () => {
  test("JSON config shape is shared by Claude, Cursor, and Gemini CLI", () => {
    const config = buildClientConfig("/home/user/.xfo-ai/memory.db");
    assert.deepEqual(config, {
      mcpServers: {
        "xfo-ai": {
          command: "xfo-ai",
          args: ["serve"],
          env: { XFO_AI_DB_PATH: "/home/user/.xfo-ai/memory.db" },
        },
      },
    });
  });

  test("Codex TOML escapes Windows paths", () => {
    const toml = buildCodexConfigToml("C:\\Users\\you\\.xfo-ai\\memory.db");
    assert.match(toml, /^\[mcp_servers\.xfo-ai\]$/m);
    assert.match(toml, /^command = "xfo-ai"$/m);
    assert.match(toml, /^args = \["serve"\]$/m);
    assert.ok(toml.includes('XFO_AI_DB_PATH = "C:\\\\Users\\\\you\\\\.xfo-ai\\\\memory.db"'));
  });
});

describe("XFO-AI rebrand compatibility", () => {
  test("legacy UNIMEM_* env vars still work, XFO_AI_* wins", () => {
    assert.equal(resolveDbPath(undefined, { UNIMEM_DB_PATH: "/tmp/legacy.db" }), "/tmp/legacy.db");
    assert.equal(
      resolveDbPath(undefined, { XFO_AI_DB_PATH: "/tmp/new.db", UNIMEM_DB_PATH: "/tmp/legacy.db" }),
      "/tmp/new.db",
    );
    assert.equal(readEnv({ UNIMEM_MARKDOWN: "1" }, "MARKDOWN"), "1");
    assert.equal(resolveMarkdownEnabled(undefined, { UNIMEM_MARKDOWN: "1" }), true);
    assert.equal(resolveMarkdownEnabled(undefined, { XFO_AI_MARKDOWN: "1" }), true);
    assert.equal(
      resolveNotesDir("/tmp/x/memory.db", undefined, { UNIMEM_NOTES_DIR: "/tmp/legacy-notes" }),
      "/tmp/legacy-notes",
    );
    assert.equal(createEmbeddingProvider({ UNIMEM_EMBEDDINGS: "hash" }).name, "hashing-v1");
  });

  test("default db path: new location, legacy fallback, new wins when both exist", () => {
    const home = mkdtempSync(join(tmpdir(), "xfo-ai-home-"));
    try {
      assert.equal(defaultDbPath(home), join(home, ".xfo-ai", "memory.db"));
      mkdirSync(join(home, ".unimem"), { recursive: true });
      writeFileSync(join(home, ".unimem", "memory.db"), "");
      assert.equal(defaultDbPath(home), join(home, ".unimem", "memory.db"));
      mkdirSync(join(home, ".xfo-ai"), { recursive: true });
      writeFileSync(join(home, ".xfo-ai", "memory.db"), "");
      assert.equal(defaultDbPath(home), join(home, ".xfo-ai", "memory.db"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("package exposes xfo-ai as primary bin and unimem as alias", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { name: string; version: string; bin: Record<string, string> };
    assert.equal(pkg.name, "@o7sa/xfo-ai");
    assert.equal(pkg.version, "0.5.2");
    assert.equal(pkg.bin["xfo-ai"], "./dist/index.js");
    assert.equal(pkg.bin["unimem"], "./dist/index.js");
  });
});
