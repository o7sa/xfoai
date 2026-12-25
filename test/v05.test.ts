import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../src/db.js";
import { HashEmbeddingProvider } from "../src/embeddings.js";
import { bindingRulesBlock } from "../src/enforcement.js";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = join(projectRoot, "dist", "index.js");

let dir: string;
let store: MemoryStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "xfo-ai-v05-"));
  store = new MemoryStore({
    dbPath: join(dir, "memory.db"),
    embeddingProvider: new HashEmbeddingProvider(),
    notesDir: join(dir, "notes"),
  });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seedHardRules(): Promise<void> {
  await store.save({
    content: "Never use purple gradients",
    category: "preference",
    tags: ["forbidden", "design"],
    priority: "hard",
    project: "qamarpay",
    rule_key: "gradients",
    trust: "user-confirmed",
    origin: "cli",
  });
  await store.save({
    content: "QamarPay money is stored as integer halalas — never floats",
    category: "code_style",
    tags: ["money"],
    priority: "hard",
    project: "qamarpay",
    rule_key: "money-storage",
    trust: "user-confirmed",
    origin: "cli",
  });
}

describe("binding contract (layer 1)", () => {
  test("project context starts with binding laws before hard rules", async () => {
    await seedHardRules();
    const context = await store.projectContext({ project: "qamarpay" });
    assert.match(context.context, /Binding rules — قوانين ملزمة/);
    assert.match(context.context, /FORBIDDEN to ignore/);
    assert.match(context.context, /ممنوع التجاهل/);
    assert.match(context.context, /compliance checklist/);
    assert.match(context.context, /check_action/);
    assert.ok(
      context.context.indexOf("Binding rules") <
        context.context.indexOf("Hard rules — always apply"),
      "contract must precede the rules",
    );
    assert.equal(context.diagnostics.total_hard, 2);
  });

  test("AGENTS.md export carries the binding contract", async () => {
    await seedHardRules();
    const exported = store.exportAgentsMd("qamarpay");
    assert.match(exported, /Binding rules — قوانين ملزمة/);
    assert.match(exported, /check_action/);
    assert.match(exported, /xfo-ai guard/);
    assert.ok(
      exported.indexOf("Binding rules") <
        exported.indexOf("## Hard rules — always apply"),
    );
  });

  test("binding block is short enough to survive context pressure", () => {
    assert.ok(bindingRulesBlock("qamarpay").length < 1200);
  });
});

describe("check_action gate (layer 2)", () => {
  test("purple gradient action is blocked with the violated rule", async () => {
    await seedHardRules();
    const result = store.checkAction({
      project: "qamarpay",
      action: "add a purple gradient hero section",
    });
    assert.equal(result.verdict, "blocked");
    assert.equal(result.checked_hard_rules, 2);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0]?.rule_key, "gradients");
    assert.match(result.violations[0]?.rule ?? "", /purple gradients/);
    assert.match(result.summary, /BLOCKED/);
  });

  test("compliant action is allowed", async () => {
    await seedHardRules();
    const result = store.checkAction({
      project: "qamarpay",
      action: "emerald solid hero, Arabic RTL layout, integer halalas",
    });
    assert.equal(result.verdict, "allowed");
    assert.equal(result.violations.length, 0);
  });

  test("Arabic action against English rule is blocked", async () => {
    await seedHardRules();
    const result = store.checkAction({
      project: "qamarpay",
      action: "أضف تدرج بنفسجي في الواجهة الرئيسية",
    });
    assert.equal(result.verdict, "blocked");
    assert.equal(result.violations[0]?.rule_key, "gradients");
  });

  test("single-term ban blocks (never floats)", async () => {
    await seedHardRules();
    const result = store.checkAction({
      project: "qamarpay",
      action: "store the amount as floats in the database",
    });
    assert.equal(result.verdict, "blocked");
    assert.equal(result.violations[0]?.rule_key, "money-storage");
  });

  test("negated/removal action is not blocked", async () => {
    await seedHardRules();
    for (const action of [
      "remove the purple gradients from the hero",
      "hero with no purple gradients, solid emerald instead",
      "بدون تدرجات بنفسجية، لون زمردي ثابت",
    ]) {
      const result = store.checkAction({ project: "qamarpay", action });
      assert.equal(result.verdict, "allowed", action);
    }
  });

  test("partial match warns instead of blocking", async () => {
    await seedHardRules();
    const result = store.checkAction({
      project: "qamarpay",
      action: "purple accent button on near-black background",
    });
    assert.equal(result.verdict, "allowed");
    assert.ok(result.warnings.length >= 1);
  });

  test("other project's rules do not block; globals do", async () => {
    await seedHardRules();
    await store.save({
      content: "Never use Comic Sans anywhere",
      tags: ["forbidden"],
      priority: "hard",
      rule_key: "fonts",
      origin: "cli",
    });
    const other = store.checkAction({
      project: "other-app",
      action: "add a purple gradient hero",
    });
    assert.equal(other.verdict, "allowed");
    const global = store.checkAction({
      project: "other-app",
      action: "headings in Comic Sans",
    });
    assert.equal(global.verdict, "blocked");
    assert.equal(global.violations[0]?.rule_key, "fonts");
  });

  test("revoked hard rule no longer blocks", async () => {
    const rule = await store.save({
      content: "Never use purple gradients",
      tags: ["forbidden"],
      priority: "hard",
      project: "qamarpay",
      rule_key: "gradients",
      origin: "cli",
    });
    await store.update(rule.id, {
      content: rule.content,
      status: "revoked",
      origin: "cli",
    });
    const result = store.checkAction({
      project: "qamarpay",
      action: "add a purple gradient hero",
    });
    assert.equal(result.verdict, "allowed");
    assert.equal(result.checked_hard_rules, 0);
  });
});

describe("guard CLI (layer 3)", () => {
  function runGuard(args: string[]): { status: number | null; stdout: string } {
    const result = spawnSync(
      process.execPath,
      [cliPath, "--db", join(dir, "memory.db"), "guard", ...args],
      {
        encoding: "utf8",
        env: { ...process.env, XFO_AI_EMBEDDINGS: "hash" },
      },
    );
    return { status: result.status, stdout: result.stdout };
  }

  test("guard exits non-zero on a violating file, zero on a clean one", async () => {
    await seedHardRules();
    store.close();
    const src = join(dir, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "hero.css"),
      ".hero { background: linear-gradient(purple, violet); } /* purple gradients */\n",
    );
    writeFileSync(
      join(src, "clean.css"),
      ".hero { background: #10B981; direction: rtl; }\n",
    );

    const dirty = runGuard(["--project", "qamarpay", src]);
    assert.equal(dirty.status, 1, dirty.stdout);
    assert.match(dirty.stdout, /hero\.css:1/);
    assert.match(dirty.stdout, /gradients/);

    const clean = runGuard(["--project", "qamarpay", join(src, "clean.css")]);
    assert.equal(clean.status, 0, clean.stdout);
    assert.match(clean.stdout, /no HARD rule violations/);

    const json = runGuard(["--project", "qamarpay", "--json", src]);
    assert.equal(json.status, 1);
    const parsed = JSON.parse(json.stdout) as {
      verdict: string;
      violations: Array<{ file: string; line: number }>;
    };
    assert.equal(parsed.verdict, "blocked");
    assert.ok(parsed.violations.length >= 1);
    assert.equal(parsed.violations[0]?.line, 1);

    // Reopen for afterEach close().
    store = new MemoryStore({
      dbPath: join(dir, "memory.db"),
      embeddingProvider: new HashEmbeddingProvider(),
      notesDir: join(dir, "notes"),
    });
  });

  test("check CLI exits 1 when blocked, 0 when allowed", async () => {
    await seedHardRules();
    store.close();
    const run = (action: string) =>
      spawnSync(
        process.execPath,
        [
          cliPath,
          "--db",
          join(dir, "memory.db"),
          "check",
          "--project",
          "qamarpay",
          action,
        ],
        { encoding: "utf8", env: { ...process.env, XFO_AI_EMBEDDINGS: "hash" } },
      );
    assert.equal(run("add a purple gradient hero").status, 1);
    assert.equal(run("emerald solid hero, RTL").status, 0);
    store = new MemoryStore({
      dbPath: join(dir, "memory.db"),
      embeddingProvider: new HashEmbeddingProvider(),
      notesDir: join(dir, "notes"),
    });
  });
});
