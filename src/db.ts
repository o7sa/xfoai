import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import {
  EMBEDDING_DIMENSIONS,
  cosineSimilarity,
  tokenize,
  type EmbeddingProvider,
} from "./embeddings.js";
import {
  bindingRulesBlock,
  checkAction as runCheckAction,
  type CheckActionResult,
} from "./enforcement.js";
import { MarkdownMirror } from "./markdown.js";
import {
  expandQueryText,
  expandSearchTokens,
  normalizedSearchText,
} from "./search-terms.js";
import {
  MemoryNotFoundError,
  type ListMemoriesOptions,
  type Memory,
  type MemoryCategory,
  type MemoryOrigin,
  type MemoryPriority,
  type MemoryStatus,
  type MemoryVersion,
  type ProjectContext,
  type ProjectContextOptions,
  type SaveMemoryInput,
  type SaveMemoryResult,
  type SearchDetailedResult,
  type SearchMemoriesOptions,
  type SearchResult,
  type TrustLevel,
  type UpdateMemoryInput,
} from "./types.js";
import { log, normalizeTags, nowIso } from "./utils.js";

export interface MemoryStoreOptions {
  dbPath: string;
  embeddingProvider: EmbeddingProvider;
  /** Mirror memories to Markdown files when true. */
  markdown?: boolean;
  notesDir?: string;
}

export interface StoreCapabilities {
  sqliteVec: boolean;
  fts5: boolean;
  /** Why sqlite-vec is unavailable, when it is. */
  sqliteVecError?: string;
  /** Why FTS5 is unavailable, when it is. */
  fts5Error?: string;
}

interface MemoryRow {
  id: string;
  content: string;
  category: string;
  tags: string;
  source: string | null;
  priority: string;
  project: string | null;
  expires_at: string | null;
  trust: string;
  origin: string | null;
  claimed_trust: string | null;
  claimed_source: string | null;
  rule_key: string | null;
  status: string | null;
  supersedes_id: string | null;
  embedding_model: string | null;
  embedding_dimensions: number | null;
  fingerprint: string;
  created_at: string;
  updated_at: string;
}

interface MemoryVersionRow {
  version_id: string;
  memory_id: string;
  version: number;
  content: string;
  category: string;
  tags: string;
  source: string | null;
  priority: string;
  project: string | null;
  expires_at: string | null;
  trust: string;
  origin: string | null;
  claimed_trust: string | null;
  claimed_source: string | null;
  rule_key: string | null;
  status: string | null;
  supersedes_id: string | null;
  reason: string;
  changed_by: string | null;
  superseded_at: string;
}

/**
 * v1: memories + vectors. v2: priority/project/expires_at/trust/fingerprint
 * + versions. v3: server-enforced origin/claimed trust, rule_key/status/
 * supersedes_id, embedding fingerprint columns, normalized project ids.
 */
const SCHEMA_VERSION = 3;

/**
 * SQLite-backed memory store.
 *
 * Storage layout:
 * - `memories`        — the memories themselves (source of truth).
 * - `memory_vectors`  — embedding BLOBs + the model that produced them.
 *                       Always written, so search works even when the
 *                       sqlite-vec extension cannot load.
 * - `memories_vec`    — sqlite-vec vec0 virtual table for KNN search,
 *                       created only when the extension loads.
 * - `memories_fts`    — FTS5 index for keyword matching, when available.
 *
 * Search is hybrid: vector similarity (sqlite-vec KNN, or in-process
 * cosine similarity over `memory_vectors` as a fallback) blended with an
 * FTS5 keyword score. Every layer degrades gracefully — a missing native
 * extension never crashes the app.
 */
export class MemoryStore {
  readonly dbPath: string;
  readonly capabilities: StoreCapabilities;
  private readonly db: Database.Database;
  private readonly embeddings: EmbeddingProvider;
  private readonly mirror: MarkdownMirror | null;
  private readonly markdownEnabled: boolean;
  private migratedFrom = SCHEMA_VERSION;
  private closed = false;

  constructor(options: MemoryStoreOptions) {
    this.dbPath = options.dbPath;
    this.embeddings = options.embeddingProvider;
    mkdirSync(dirname(options.dbPath), { recursive: true });

    this.db = new Database(options.dbPath);
    // WAL + a generous busy timeout let several MCP clients (Claude,
    // Cursor, Gemini CLI, Codex...) share one database file: readers never
    // block the single writer, and writers queue instead of failing with
    // SQLITE_BUSY. Write transactions below use BEGIN IMMEDIATE so the
    // write lock is taken up front rather than mid-transaction.
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 10000");
    this.db.pragma("wal_autocheckpoint = 1000");

    const capabilities: StoreCapabilities = { sqliteVec: false, fts5: false };
    try {
      sqliteVec.load(this.db);
      capabilities.sqliteVec = true;
    } catch (error) {
      capabilities.sqliteVecError =
        error instanceof Error ? error.message : String(error);
      log(
        `sqlite-vec unavailable (${capabilities.sqliteVecError}). ` +
          "Falling back to in-process cosine similarity search.",
      );
    }
    this.capabilities = capabilities;

    this.migrate();

    if (this.capabilities.sqliteVec) {
      try {
        this.db.exec(
          `CREATE VIRTUAL TABLE IF NOT EXISTS memories_vec USING vec0(
             memory_id TEXT PRIMARY KEY,
             embedding FLOAT[${EMBEDDING_DIMENSIONS}]
           )`,
        );
        this.backfillVecTable();
      } catch (error) {
        this.capabilities.sqliteVec = false;
        this.capabilities.sqliteVecError =
          error instanceof Error ? error.message : String(error);
        log(
          `sqlite-vec table unavailable (${this.capabilities.sqliteVecError}). ` +
            "Falling back to in-process cosine similarity search.",
        );
      }
    }

    try {
      this.db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
           memory_id UNINDEXED,
           content,
           tags,
           category
         )`,
      );
      this.capabilities.fts5 = true;
      // v3 indexes Arabic-normalized text too; rebuild a pre-v3 index.
      this.backfillFtsTable(this.migratedFrom < 3);
    } catch (error) {
      this.capabilities.fts5Error =
        error instanceof Error ? error.message : String(error);
      log(
        `FTS5 unavailable (${this.capabilities.fts5Error}). ` +
          "Keyword search will use LIKE matching instead.",
      );
    }

    // The mirror object exists whenever we know the notes directory, so a
    // note file is cleaned up on delete (and refreshed on update) even if
    // this particular invocation did not pass --markdown.
    this.markdownEnabled = options.markdown ?? false;
    this.mirror = options.notesDir ? new MarkdownMirror(options.notesDir) : null;
  }

  /* ---------------------------------------------------------------- */
  /* Schema                                                            */
  /* ---------------------------------------------------------------- */

  private migrate(): void {
    const version = this.db.pragma("user_version", { simple: true }) as number;
    this.migratedFrom = version;
    if (version >= SCHEMA_VERSION) return;
    const migrate = this.db.transaction(() => {
      if (version < 1) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS memories (
            id TEXT PRIMARY KEY,
            content TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT 'general',
            tags TEXT NOT NULL DEFAULT '[]',
            source TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
          CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at DESC);
          CREATE TABLE IF NOT EXISTS memory_vectors (
            memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
            embedding BLOB NOT NULL,
            dimensions INTEGER NOT NULL,
            model TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `);
      }
      if (version < 2) {
        // v0.2: priority / project scope / expiry / trust / dedupe
        // fingerprint on memories, plus a versions history table.
        // Column checks keep this safe on partially-migrated databases.
        const columns = new Set(
          (this.db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        );
        const addColumn = (name: string, ddl: string): void => {
          if (!columns.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${ddl}`);
        };
        addColumn("priority", "priority TEXT NOT NULL DEFAULT 'normal'");
        addColumn("project", "project TEXT");
        addColumn("expires_at", "expires_at TEXT");
        addColumn("trust", "trust TEXT NOT NULL DEFAULT 'unverified'");
        addColumn("fingerprint", "fingerprint TEXT NOT NULL DEFAULT ''");
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project);
          CREATE INDEX IF NOT EXISTS idx_memories_priority ON memories(priority);
          CREATE INDEX IF NOT EXISTS idx_memories_fingerprint ON memories(fingerprint);
          CREATE TABLE IF NOT EXISTS memory_versions (
            version_id TEXT PRIMARY KEY,
            memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
            version INTEGER NOT NULL,
            content TEXT NOT NULL,
            category TEXT NOT NULL,
            tags TEXT NOT NULL DEFAULT '[]',
            source TEXT,
            priority TEXT NOT NULL DEFAULT 'normal',
            project TEXT,
            expires_at TEXT,
            trust TEXT NOT NULL DEFAULT 'unverified',
            reason TEXT NOT NULL DEFAULT 'update',
            changed_by TEXT,
            superseded_at TEXT NOT NULL,
            UNIQUE(memory_id, version)
          );
          CREATE INDEX IF NOT EXISTS idx_memory_versions_memory
            ON memory_versions(memory_id, version DESC);
        `);
        // Backfill dedupe fingerprints for pre-v0.2 memories.
        const rows = this.db
          .prepare("SELECT id, content, project FROM memories WHERE fingerprint = ''")
          .all() as Array<{ id: string; content: string; project: string | null }>;
        const setFingerprint = this.db.prepare(
          "UPDATE memories SET fingerprint = ? WHERE id = ?",
        );
        for (const row of rows) {
          setFingerprint.run(contentFingerprint(row.content, row.project), row.id);
        }
      }
      if (version < 3) {
        // v0.4: enforced provenance, rule lifecycle, embedding fingerprint.
        const columns = new Set(
          (this.db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        );
        const addColumn = (name: string, ddl: string): void => {
          if (!columns.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${ddl}`);
        };
        addColumn("origin", "origin TEXT NOT NULL DEFAULT 'legacy'");
        addColumn("claimed_trust", "claimed_trust TEXT");
        addColumn("claimed_source", "claimed_source TEXT");
        addColumn("rule_key", "rule_key TEXT");
        addColumn("status", "status TEXT NOT NULL DEFAULT 'active'");
        addColumn("supersedes_id", "supersedes_id TEXT");
        addColumn("embedding_model", "embedding_model TEXT");
        addColumn("embedding_dimensions", "embedding_dimensions INTEGER");
        const versionColumns = new Set(
          (this.db.prepare("PRAGMA table_info(memory_versions)").all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        );
        const addVersionColumn = (name: string, ddl: string): void => {
          if (!versionColumns.has(name)) {
            this.db.exec(`ALTER TABLE memory_versions ADD COLUMN ${ddl}`);
          }
        };
        addVersionColumn("origin", "origin TEXT");
        addVersionColumn("claimed_trust", "claimed_trust TEXT");
        addVersionColumn("claimed_source", "claimed_source TEXT");
        addVersionColumn("rule_key", "rule_key TEXT");
        addVersionColumn("status", "status TEXT");
        addVersionColumn("supersedes_id", "supersedes_id TEXT");
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_memories_rule_key ON memories(rule_key);
          CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
          UPDATE memories SET claimed_trust = trust WHERE claimed_trust IS NULL;
          UPDATE memories SET claimed_source = source WHERE claimed_source IS NULL;
          UPDATE memories SET embedding_model = (
            SELECT model FROM memory_vectors WHERE memory_id = memories.id);
          UPDATE memories SET embedding_dimensions = (
            SELECT dimensions FROM memory_vectors WHERE memory_id = memories.id);
        `);
        // Normalize project ids and recompute scope-aware fingerprints.
        const rows = this.db
          .prepare("SELECT id, content, project FROM memories")
          .all() as Array<{ id: string; content: string; project: string | null }>;
        const update = this.db.prepare(
          "UPDATE memories SET project = ?, fingerprint = ? WHERE id = ?",
        );
        for (const row of rows) {
          const project = normalizeProject(row.project);
          update.run(project, contentFingerprint(row.content, project), row.id);
        }
      }
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    });
    migrate.immediate();
  }

  /** Copy any stored vectors missing from the vec0 table (e.g. after the extension becomes available). */
  private backfillVecTable(): void {
    const missing = this.db
      .prepare(
        `SELECT mv.memory_id AS id, mv.embedding AS embedding
           FROM memory_vectors mv
           LEFT JOIN memories_vec v ON v.memory_id = mv.memory_id
          WHERE v.memory_id IS NULL`,
      )
      .all() as Array<{ id: string; embedding: Buffer }>;
    if (missing.length === 0) return;
    const insert = this.db.prepare(
      "INSERT INTO memories_vec(memory_id, embedding) VALUES (?, ?)",
    );
    const backfill = this.db.transaction(() => {
      for (const row of missing) insert.run(row.id, row.embedding);
    });
    backfill();
  }

  private backfillFtsTable(force = false): void {
    const count = this.db
      .prepare("SELECT COUNT(*) AS n FROM memories_fts")
      .get() as { n: number };
    if (count.n > 0 && !force) return;
    if (force) this.db.exec("DELETE FROM memories_fts");
    const rows = this.db
      .prepare("SELECT * FROM memories")
      .all() as MemoryRow[];
    if (rows.length === 0) return;
    const insert = this.db.prepare(
      "INSERT INTO memories_fts(memory_id, content, tags, category) VALUES (?, ?, ?, ?)",
    );
    const backfill = this.db.transaction(() => {
      for (const row of rows) {
        const memory = rowToMemory(row);
        insert.run(row.id, row.content, ftsTagsText(memory), row.category);
      }
    });
    backfill();
  }

  /* ---------------------------------------------------------------- */
  /* CRUD                                                              */
  /* ---------------------------------------------------------------- */

  /**
   * Save a memory. Provenance is enforced by the server: `origin` is set
   * by the entry point (MCP server or CLI), never by the client, and an
   * MCP client claiming trust="user-confirmed" is downgraded to
   * "tool-observed" with the claim preserved in `claimed_trust`. Only a
   * human at the CLI can grant "user-confirmed" (see `promote`).
   *
   * If an identical active memory (same normalized content in the same
   * scope) already exists, the save merges into it — but a dedupe merge
   * only unions tags. It never changes priority, trust, project, status,
   * or any other authority-bearing field, so a weaker (or hostile) save
   * cannot downgrade a hard rule or launder trust.
   */
  async save(input: SaveMemoryInput): Promise<SaveMemoryResult> {
    const content = input.content.trim();
    if (!content) throw new Error("content must not be empty");
    const origin: MemoryOrigin = input.origin ?? "cli";
    const project = normalizeProject(input.project);
    const expiresAt = normalizeExpiresAt(input.expires_at);
    const fingerprint = contentFingerprint(content, project);
    const claimedTrust = input.trust ?? null;
    const claimedSource = input.source?.trim() || null;
    const supersedesId = input.supersedes_id?.trim() || null;
    if (supersedesId && !this.getById(supersedesId)) {
      throw new MemoryNotFoundError(supersedesId);
    }

    const existingRow = this.db
      .prepare(
        `SELECT * FROM memories WHERE fingerprint = ? AND status = 'active'
          ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(fingerprint) as MemoryRow | undefined;
    if (existingRow && !supersedesId) {
      const existing = rowToMemory(existingRow);
      const now = nowIso();
      const merged: Memory = {
        ...existing,
        tags: normalizeTags([...existing.tags, ...(input.tags ?? [])]),
        updated_at: now,
      };
      const apply = this.db.transaction(() => {
        this.snapshotVersion(existing, "dedupe", claimedSource, now);
        this.writeMemoryRow(merged, fingerprint);
        this.writeFts(merged);
      });
      apply.immediate();
      if (this.markdownEnabled || this.mirror?.exists(merged.id)) {
        this.mirror?.write(merged);
      }
      return { ...merged, deduped: true };
    }

    const embedding = await this.embeddings.embed(content);
    const now = nowIso();
    const memory: Memory = {
      id: randomUUID(),
      content,
      category: input.category ?? "general",
      tags: normalizeTags(input.tags),
      source: claimedSource,
      priority: input.priority ?? "normal",
      project,
      expires_at: expiresAt,
      trust: effectiveTrust(origin, claimedTrust),
      origin,
      claimed_trust: claimedTrust,
      claimed_source: claimedSource,
      rule_key: normalizeRuleKey(input.rule_key),
      status: input.status ?? "active",
      supersedes_id: supersedesId,
      scope: project === null ? "global" : "project",
      embedding_model: this.embeddings.name,
      embedding_dimensions: embedding.length,
      created_at: now,
      updated_at: now,
    };
    const insert = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO memories(id, content, category, tags, source, priority, project, expires_at, trust, origin, claimed_trust, claimed_source, rule_key, status, supersedes_id, embedding_model, embedding_dimensions, fingerprint, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          memory.id,
          memory.content,
          memory.category,
          JSON.stringify(memory.tags),
          memory.source,
          memory.priority,
          memory.project,
          memory.expires_at,
          memory.trust,
          memory.origin,
          memory.claimed_trust,
          memory.claimed_source,
          memory.rule_key,
          memory.status,
          memory.supersedes_id,
          memory.embedding_model,
          memory.embedding_dimensions,
          fingerprint,
          memory.created_at,
          memory.updated_at,
        );
      this.writeVector(memory.id, embedding, now);
      this.writeFts(memory);
      if (supersedesId) this.markSuperseded(supersedesId, claimedSource, now);
    });
    insert.immediate();
    if (this.markdownEnabled) this.mirror?.write(memory);
    return { ...memory, deduped: false };
  }

  getById(id: string): Memory | null {
    const row = this.db
      .prepare("SELECT * FROM memories WHERE id = ?")
      .get(id) as MemoryRow | undefined;
    return row ? rowToMemory(row) : null;
  }

  list(options: ListMemoriesOptions = {}): Memory[] {
    const limit = clampLimit(options.limit ?? 20, 200);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const { clause, params } = filterClause(options);
    const rows = this.db
      .prepare(
        `SELECT * FROM memories ${clause}
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as MemoryRow[];
    return rows.map(rowToMemory);
  }

  async update(id: string, input: UpdateMemoryInput): Promise<Memory> {
    const existing = this.getById(id);
    if (!existing) throw new MemoryNotFoundError(id);
    const content = input.content.trim();
    if (!content) throw new Error("content must not be empty");
    const origin: MemoryOrigin = input.origin ?? "cli";
    const claimedTrust = input.trust ?? existing.claimed_trust;
    const claimedSource = input.source?.trim() || existing.claimed_source;
    const supersedesId =
      input.supersedes_id !== undefined
        ? input.supersedes_id?.trim() || null
        : existing.supersedes_id;
    if (supersedesId && supersedesId !== id && !this.getById(supersedesId)) {
      throw new MemoryNotFoundError(supersedesId);
    }
    const embedding = await this.embeddings.embed(content);
    const now = nowIso();
    const project =
      input.project !== undefined ? normalizeProject(input.project) : existing.project;
    const updated: Memory = {
      ...existing,
      content,
      category: input.category ?? existing.category,
      tags: input.tags !== undefined ? normalizeTags(input.tags) : existing.tags,
      source: claimedSource,
      priority: input.priority ?? existing.priority,
      project,
      expires_at:
        input.expires_at !== undefined
          ? normalizeExpiresAt(input.expires_at)
          : existing.expires_at,
      // Same enforcement as save: MCP cannot mint user-confirmed trust.
      trust:
        input.trust !== undefined
          ? effectiveTrust(origin, input.trust)
          : existing.trust,
      claimed_trust: claimedTrust,
      claimed_source: claimedSource,
      rule_key:
        input.rule_key !== undefined
          ? normalizeRuleKey(input.rule_key)
          : existing.rule_key,
      status: input.status ?? existing.status,
      supersedes_id: supersedesId,
      scope: project === null ? "global" : "project",
      embedding_model: this.embeddings.name,
      embedding_dimensions: embedding.length,
      updated_at: now,
    };
    const fingerprint = contentFingerprint(updated.content, updated.project);
    const apply = this.db.transaction(() => {
      // Snapshot the superseded version first: decisions never vanish
      // silently when another tool updates a memory.
      this.snapshotVersion(existing, "update", claimedSource, now);
      this.writeMemoryRow(updated, fingerprint);
      this.writeVector(id, embedding, now);
      this.writeFts(updated);
      if (supersedesId && supersedesId !== id) {
        this.markSuperseded(supersedesId, claimedSource, now);
      }
    });
    apply.immediate();
    if (this.markdownEnabled || this.mirror?.exists(id)) {
      this.mirror?.write(updated);
    }
    return updated;
  }

  /**
   * Human promotion to effective trust "user-confirmed". CLI-only by
   * design: there is deliberately no MCP tool for this, so an AI client
   * can never confirm its own memories.
   */
  promote(id: string): Memory {
    const existing = this.getById(id);
    if (!existing) throw new MemoryNotFoundError(id);
    const now = nowIso();
    const promoted: Memory = {
      ...existing,
      trust: "user-confirmed",
      claimed_trust: "user-confirmed",
      claimed_source: existing.claimed_source ?? "cli-promote",
      source: existing.source ?? "cli-promote",
      updated_at: now,
    };
    const apply = this.db.transaction(() => {
      this.snapshotVersion(existing, "promote", "cli", now);
      this.writeMemoryRow(
        promoted,
        contentFingerprint(promoted.content, promoted.project),
      );
      this.writeFts(promoted);
    });
    apply.immediate();
    if (this.markdownEnabled || this.mirror?.exists(id)) {
      this.mirror?.write(promoted);
    }
    return promoted;
  }

  /**
   * Re-embed every memory with the current embedding model, so a store
   * that accumulated vectors from different models becomes comparable
   * again. Returns how many memories were re-embedded.
   */
  async reindex(): Promise<{ count: number; model: string }> {
    const rows = this.db
      .prepare("SELECT id, content FROM memories ORDER BY created_at ASC")
      .all() as Array<{ id: string; content: string }>;
    const vectors: Array<{ id: string; embedding: Float32Array }> = [];
    for (const row of rows) {
      vectors.push({ id: row.id, embedding: await this.embeddings.embed(row.content) });
    }
    const now = nowIso();
    const apply = this.db.transaction(() => {
      for (const { id, embedding } of vectors) {
        this.writeVector(id, embedding, now);
        this.db
          .prepare(
            "UPDATE memories SET embedding_model = ?, embedding_dimensions = ? WHERE id = ?",
          )
          .run(this.embeddings.name, embedding.length, id);
      }
    });
    apply.immediate();
    return { count: vectors.length, model: this.embeddings.name };
  }

  /** Mark a memory superseded (snapshot first). Caller holds the transaction. */
  private markSuperseded(id: string, changedBy: string | null, now: string): void {
    const row = this.db
      .prepare("SELECT * FROM memories WHERE id = ?")
      .get(id) as MemoryRow | undefined;
    if (!row || row.status === "superseded") return;
    const old = rowToMemory(row);
    this.snapshotVersion(old, "superseded", changedBy, now);
    this.db
      .prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?")
      .run(now, id);
  }

  delete(id: string): Memory {
    const existing = this.getById(id);
    if (!existing) throw new MemoryNotFoundError(id);
    const remove = this.db.transaction(() => {
      if (this.capabilities.sqliteVec) {
        this.db.prepare("DELETE FROM memories_vec WHERE memory_id = ?").run(id);
      }
      if (this.capabilities.fts5) {
        this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
      }
      // memory_vectors and memory_versions rows cascade via foreign keys.
      this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    });
    remove.immediate();
    this.mirror?.remove(id);
    return existing;
  }

  /** Previous versions of a memory, newest first. Empty if never updated. */
  history(id: string): MemoryVersion[] {
    if (!this.getById(id)) throw new MemoryNotFoundError(id);
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_versions WHERE memory_id = ?
          ORDER BY version DESC`,
      )
      .all(id) as MemoryVersionRow[];
    return rows.map((row) => ({
      version_id: row.version_id,
      memory_id: row.memory_id,
      version: row.version,
      content: row.content,
      category: row.category as MemoryCategory,
      tags: parseTags(row.tags),
      source: row.source,
      priority: row.priority as MemoryPriority,
      project: row.project,
      expires_at: row.expires_at,
      trust: row.trust as TrustLevel,
      origin: (row.origin ?? "legacy") as MemoryOrigin,
      claimed_trust: (row.claimed_trust ?? null) as TrustLevel | null,
      claimed_source: row.claimed_source ?? null,
      rule_key: row.rule_key ?? null,
      status: (row.status ?? "active") as MemoryStatus,
      supersedes_id: row.supersedes_id ?? null,
      reason: row.reason,
      changed_by: row.changed_by,
      superseded_at: row.superseded_at,
    }));
  }

  /**
   * Context to inject before working on a project: hard rules for the
   * project (plus global hard rules unless excluded) first — regardless
   * of semantic similarity, so negative constraints cannot be buried —
   * then the most relevant other memories.
   *
   * Hard rules are capped (default 20, user-confirmed first, plus an
   * approximate character budget) so a flooded store cannot blow up the
   * context window; diagnostics always report total/returned/omitted
   * and `truncated` — completeness is never claimed when capped.
   * Weaker memories sharing a hard rule's rule_key are quarantined in
   * `conflicts`, never in the executable context: ordering is not
   * enforcement, so a contradicting normal memory must not ride along
   * as if it were guidance.
   */
  async projectContext(options: ProjectContextOptions): Promise<ProjectContext> {
    const project = normalizeProject(options.project);
    if (!project) throw new Error("project must not be empty");
    const limit = clampLimit(options.limit ?? 20, 100);
    const maxHard = clampLimit(options.maxHard ?? 20, 200);
    const hardCharBudget = Math.max(500, options.hardCharBudget ?? 12_000);
    const includeGlobals = options.includeGlobals ?? true;
    const now = nowIso();
    const statusClause = options.includeInactive ? "" : "AND status = 'active'";

    const hardRows = this.db
      .prepare(
        `SELECT * FROM memories
          WHERE (expires_at IS NULL OR expires_at > ?)
            ${statusClause}
            AND (project = ? ${includeGlobals ? "OR project IS NULL" : ""})
            AND (priority = 'hard'
                 OR EXISTS (SELECT 1 FROM json_each(tags)
                             WHERE LOWER(value) IN ('forbidden', 'hard-rule')))
          ORDER BY CASE trust WHEN 'user-confirmed' THEN 0
                              WHEN 'tool-observed' THEN 1 ELSE 2 END,
                   (project IS NULL) ASC, created_at ASC, rowid ASC`,
      )
      .all(now, project) as MemoryRow[];
    const allHard = hardRows.map(rowToMemory);
    const hardRules: Memory[] = [];
    let hardChars = 0;
    for (const rule of allHard) {
      if (hardRules.length >= maxHard) break;
      if (hardRules.length > 0 && hardChars + rule.content.length > hardCharBudget) {
        break;
      }
      hardRules.push(rule);
      hardChars += rule.content.length;
    }
    const hardIds = new Set(allHard.map((m) => m.id));
    const hardRuleKeys = new Set(
      allHard.map((m) => m.rule_key).filter((k): k is string => k !== null),
    );

    // Quarantine: weaker active memories in scope whose rule_key matches
    // a hard rule's — they contradict or restate it and must not apply.
    const conflictRows =
      hardRuleKeys.size === 0
        ? []
        : (this.db
            .prepare(
              `SELECT * FROM memories
                WHERE (expires_at IS NULL OR expires_at > ?)
                  ${statusClause}
                  AND (project = ? ${includeGlobals ? "OR project IS NULL" : ""})
                  AND rule_key IS NOT NULL
                ORDER BY created_at ASC, rowid ASC`,
            )
            .all(now, project) as MemoryRow[]);
    const conflicts = conflictRows
      .map(rowToMemory)
      .filter(
        (m) =>
          !hardIds.has(m.id) &&
          m.rule_key !== null &&
          hardRuleKeys.has(m.rule_key) &&
          !isHardRule(m),
      );
    const conflictIds = new Set(conflicts.map((m) => m.id));

    let memories: SearchResult[];
    if (options.query?.trim()) {
      const hits = await this.search(options.query, {
        project,
        includeGlobals,
        ...(options.includeInactive ? { includeInactive: true } : {}),
        limit: limit + allHard.length + conflicts.length,
      });
      memories = hits
        .filter((hit) => !hardIds.has(hit.id) && !conflictIds.has(hit.id))
        .slice(0, limit);
    } else {
      const rows = this.db
        .prepare(
          `SELECT * FROM memories
            WHERE (expires_at IS NULL OR expires_at > ?)
              ${statusClause}
              AND (project = ? ${includeGlobals ? "OR project IS NULL" : ""})
            ORDER BY CASE priority WHEN 'hard' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
                     updated_at DESC, rowid DESC
            LIMIT ?`,
        )
        .all(now, project, limit + allHard.length + conflicts.length) as MemoryRow[];
      memories = rows
        .map(rowToMemory)
        .filter((m) => !hardIds.has(m.id) && !conflictIds.has(m.id))
        .slice(0, limit)
        .map((m) => ({ ...m, score: 0, similarity: null }));
    }

    const diagnostics = {
      total_hard: allHard.length,
      returned_hard: hardRules.length,
      omitted_hard: allHard.length - hardRules.length,
      truncated: hardRules.length < allHard.length,
      max_hard: maxHard,
      conflicts: conflicts.length,
    };
    return {
      project,
      hard_rules: hardRules,
      memories,
      conflicts,
      diagnostics,
      context: renderProjectContext(project, hardRules, memories, conflicts, diagnostics),
      count: hardRules.length + memories.length,
    };
  }

  /**
   * Render hard rules (and, when a project is given, its other memories) as
   * an AGENTS.md-style snippet that can be committed to a repository, so
   * non-negotiable rules also live where coding agents always read them.
   */
  exportAgentsMd(project?: string): string {
    const normalized = normalizeProject(project);
    const now = nowIso();
    const rows = this.db
      .prepare(
        `SELECT * FROM memories
          WHERE (expires_at IS NULL OR expires_at > ?)
            AND status = 'active'
            ${normalized ? "AND (project = ? OR project IS NULL)" : ""}
          ORDER BY CASE priority WHEN 'hard' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
                   created_at ASC, rowid ASC`,
      )
      .all(...(normalized ? [now, normalized] : [now])) as MemoryRow[];
    const all = rows.map(rowToMemory);
    const hard = all.filter(isHardRule);
    const hardRuleKeys = new Set(
      hard.map((m) => m.rule_key).filter((k): k is string => k !== null),
    );
    const isConflict = (m: Memory): boolean =>
      !isHardRule(m) && m.rule_key !== null && hardRuleKeys.has(m.rule_key);
    const conflicts = all.filter(isConflict);
    const rest = normalized
      ? all.filter((m) => !isHardRule(m) && !isConflict(m))
      : [];
    const lines: string[] = [
      normalized ? `# ${normalized} — agent rules (from XFO-AI)` : "# Agent rules (from XFO-AI)",
      "",
      "<!-- Generated by `xfo-ai export`. Edit memories in XFO-AI, then re-export. -->",
      "",
      bindingRulesBlock(normalized ?? undefined).trimEnd(),
      "",
      "## Hard rules — always apply",
      "",
    ];
    if (hard.length === 0) lines.push("_No hard rules stored yet._", "");
    for (const memory of hard) lines.push(`- ${memory.content}${provenanceSuffix(memory)}`);
    if (normalized && rest.length > 0) {
      lines.push("", `## ${normalized} context`, "");
      for (const memory of rest) lines.push(`- ${memory.content}${provenanceSuffix(memory)}`);
    }
    if (conflicts.length > 0) {
      lines.push(
        "",
        "## Conflicts — quarantined, do NOT apply",
        "",
        "These weaker memories share a rule_key with a hard rule above and",
        "contradict or restate it. The hard rule wins; resolve or revoke these.",
        "",
      );
      for (const memory of conflicts) {
        lines.push(`- [rule_key: ${memory.rule_key}] ${memory.content}${provenanceSuffix(memory)}`);
      }
    }
    lines.push(
      "",
      "> Enforcement: the binding contract above directs the model,",
      "> `check_action` gates proposed actions deterministically, and",
      "> `xfo-ai guard` fails CI/pre-commit on violations in files. Nothing",
      "> forces a model that never calls the tools. Compliance-critical rules",
      "> (validation, money, auth) must also live in code and tests.",
      "",
    );
    return lines.join("\n");
  }

  /**
   * All active, unexpired hard rules in scope (project + globals by
   * default; globals only when no project). No cap: enforcement must
   * check every rule, unlike context injection which is budgeted.
   */
  hardRules(project?: string, includeGlobals = true): Memory[] {
    const normalized = normalizeProject(project);
    const now = nowIso();
    const scope = normalized
      ? includeGlobals
        ? "AND (project = ? OR project IS NULL)"
        : "AND project = ?"
      : "AND project IS NULL";
    const rows = this.db
      .prepare(
        `SELECT * FROM memories
          WHERE (expires_at IS NULL OR expires_at > ?)
            AND status = 'active'
            ${scope}
            AND (priority = 'hard'
                 OR EXISTS (SELECT 1 FROM json_each(tags)
                             WHERE LOWER(value) IN ('forbidden', 'hard-rule')))
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...(normalized ? [now, normalized] : [now])) as MemoryRow[];
    return rows.map(rowToMemory);
  }

  /**
   * Deterministic enforcement gate: check a proposed action/text
   * against every active hard rule in scope. Returns blocked/allowed
   * with violations and warnings. Lexical, not semantic — see
   * src/enforcement.ts for the honest limits.
   */
  checkAction(options: {
    project?: string;
    action: string;
    includeGlobals?: boolean;
  }): CheckActionResult {
    const project = normalizeProject(options.project);
    const rules = this.hardRules(
      project ?? undefined,
      options.includeGlobals ?? true,
    );
    return runCheckAction(options.action, rules, project);
  }

  private writeMemoryRow(memory: Memory, fingerprint: string): void {
    this.db
      .prepare(
        `UPDATE memories
            SET content = ?, category = ?, tags = ?, source = ?, priority = ?,
                project = ?, expires_at = ?, trust = ?, origin = ?,
                claimed_trust = ?, claimed_source = ?, rule_key = ?,
                status = ?, supersedes_id = ?, embedding_model = ?,
                embedding_dimensions = ?, fingerprint = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        memory.content,
        memory.category,
        JSON.stringify(memory.tags),
        memory.source,
        memory.priority,
        memory.project,
        memory.expires_at,
        memory.trust,
        memory.origin,
        memory.claimed_trust,
        memory.claimed_source,
        memory.rule_key,
        memory.status,
        memory.supersedes_id,
        memory.embedding_model,
        memory.embedding_dimensions,
        fingerprint,
        memory.updated_at,
        memory.id,
      );
  }

  private snapshotVersion(
    memory: Memory,
    reason: string,
    changedBy: string | null,
    now: string,
  ): void {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(version), 0) AS v FROM memory_versions WHERE memory_id = ?",
      )
      .get(memory.id) as { v: number };
    this.db
      .prepare(
        `INSERT INTO memory_versions(version_id, memory_id, version, content, category, tags, source, priority, project, expires_at, trust, origin, claimed_trust, claimed_source, rule_key, status, supersedes_id, reason, changed_by, superseded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        memory.id,
        row.v + 1,
        memory.content,
        memory.category,
        JSON.stringify(memory.tags),
        memory.source,
        memory.priority,
        memory.project,
        memory.expires_at,
        memory.trust,
        memory.origin,
        memory.claimed_trust,
        memory.claimed_source,
        memory.rule_key,
        memory.status,
        memory.supersedes_id,
        reason,
        changedBy,
        now,
      );
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as {
      n: number;
    };
    return row.n;
  }

  /* ---------------------------------------------------------------- */
  /* Hybrid search                                                     */
  /* ---------------------------------------------------------------- */

  async search(
    query: string,
    options: SearchMemoriesOptions = {},
  ): Promise<SearchResult[]> {
    return (await this.searchDetailed(query, options)).results;
  }

  /**
   * Search with diagnostics. Vectors from a different embedding model are
   * never compared by cosine — those memories can only match by keyword,
   * and the mismatch is reported in `warnings` (run `xfo-ai reindex`).
   * Arabic queries are expanded with English synonyms (and vice versa).
   */
  async searchDetailed(
    query: string,
    options: SearchMemoriesOptions = {},
  ): Promise<SearchDetailedResult> {
    const trimmed = query.trim();
    if (!trimmed) throw new Error("query must not be empty");
    const limit = clampLimit(options.limit ?? 5, 100);
    const queryVector = await this.embeddings.embed(expandQueryText(trimmed));
    const model = this.embeddings.name;
    const warnings: string[] = [];

    interface Candidate {
      similarity: number | null;
      keyword: number; // 0..1, 0 when no keyword match
    }
    const candidates = new Map<string, Candidate>();
    const ensure = (id: string): Candidate => {
      let candidate = candidates.get(id);
      if (!candidate) {
        candidate = { similarity: null, keyword: 0 };
        candidates.set(id, candidate);
      }
      return candidate;
    };

    // 1) Vector candidates.
    const vectorModels = this.db
      .prepare("SELECT DISTINCT model FROM memory_vectors")
      .all() as Array<{ model: string }>;
    const hasCompatibleVectors = vectorModels.some((row) => row.model === model);
    const mismatchedModels = vectorModels
      .map((row) => row.model)
      .filter((m) => m !== model);
    if (mismatchedModels.length > 0) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM memory_vectors WHERE model != ?`,
        )
        .get(model) as { n: number };
      warnings.push(
        `${row.n} memor${row.n === 1 ? "y was" : "ies were"} embedded with a different model ` +
          `(${mismatchedModels.join(", ")}) than the query model (${model}); ` +
          "those memories were matched by keyword only, never by cross-model cosine. " +
          "Run `xfo-ai reindex` to re-embed everything with the current model.",
      );
    }

    if (hasCompatibleVectors) {
      let usedVecTable = false;
      if (this.capabilities.sqliteVec) {
        try {
          const k = Math.min(1000, Math.max(limit * 20, 100));
          const rows = this.db
            .prepare(
              `SELECT memory_id, distance FROM memories_vec
                WHERE embedding MATCH ? AND k = ?`,
            )
            .all(vectorToBuffer(queryVector), k) as Array<{
            memory_id: string;
            distance: number;
          }>;
          // Only trust rows whose stored vector came from the same model.
          const compatible = this.compatibleIds(model);
          for (const row of rows) {
            if (!compatible.has(row.memory_id)) continue;
            // vec0 reports L2 distance; vectors are unit-normalized, so
            // cosine = 1 - d^2 / 2.
            const cosine = 1 - (row.distance * row.distance) / 2;
            ensure(row.memory_id).similarity = clamp(cosine, -1, 1);
            usedVecTable = true;
          }
        } catch (error) {
          log(
            `sqlite-vec search failed (${error instanceof Error ? error.message : String(error)}). ` +
              "Falling back to in-process cosine similarity.",
          );
        }
      }
      if (!usedVecTable) {
        const { clause, params } = filterClause(options, "m");
        const rows = this.db
          .prepare(
            `SELECT mv.memory_id AS id, mv.embedding AS embedding
               FROM memory_vectors mv
               JOIN memories m ON m.id = mv.memory_id
              WHERE mv.model = ? ${clause ? `AND ${clause.replace(/^WHERE /, "")}` : ""}`,
          )
          .all(model, ...params) as Array<{ id: string; embedding: Buffer }>;
        for (const row of rows) {
          ensure(row.id).similarity = cosineSimilarity(
            queryVector,
            bufferToVector(row.embedding),
          );
        }
      }
    }

    // 2) Keyword candidates (FTS5, or LIKE when FTS5 is unavailable).
    for (const hit of this.keywordSearch(trimmed)) {
      const candidate = ensure(hit.id);
      candidate.keyword = Math.max(candidate.keyword, hit.score);
    }

    // 3) Hard-rule candidates: negative constraints ("never purple
    // gradients") are semantically close to the positive style they
    // restrict, so pure similarity can bury them. Always consider hard
    // rules that match the caller's filters; the ranking boost below
    // lifts them into the first results.
    const { clause: hardClause, params: hardParams } = filterClause(options);
    const hardRows = this.db
      .prepare(
        `SELECT id FROM memories ${hardClause ? `${hardClause} AND` : "WHERE"}
           (priority = 'hard'
            OR EXISTS (SELECT 1 FROM json_each(tags)
                        WHERE LOWER(value) IN ('forbidden', 'hard-rule')))
         LIMIT 200`,
      )
      .all(...hardParams) as Array<{ id: string }>;
    for (const row of hardRows) ensure(row.id);

    if (candidates.size === 0) return { results: [], warnings };

    // 4) Load memories, apply filters, blend scores, rank.
    const ids = [...candidates.keys()];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE id IN (${placeholders})`)
      .all(...ids) as MemoryRow[];

    const results: SearchResult[] = [];
    for (const row of rows) {
      const memory = rowToMemory(row);
      if (options.category && memory.category !== options.category) continue;
      if (
        options.tag &&
        !memory.tags.some((tag) => tag.toLowerCase() === options.tag?.toLowerCase())
      ) {
        continue;
      }
      if (options.project) {
        const wanted = normalizeProject(options.project);
        const inProject = memory.project === wanted;
        const isGlobal = memory.project === null;
        if (!inProject && !(options.includeGlobals && isGlobal)) continue;
      }
      if (options.priority && memory.priority !== options.priority) continue;
      if (!options.includeInactive && memory.status !== "active") continue;
      if (!options.includeExpired && isExpired(memory)) continue;
      const candidate = candidates.get(memory.id);
      if (!candidate) continue;
      const vectorScore =
        candidate.similarity === null ? 0 : (candidate.similarity + 1) / 2;
      const baseScore =
        candidate.similarity === null
          ? candidate.keyword
          : 0.8 * vectorScore + 0.2 * candidate.keyword;
      // Clear, deliberate boost: hard rules must not lose to a merely
      // similar positive memory. Temporary memories rank slightly lower.
      const score =
        baseScore +
        (isHardRule(memory) ? 0.35 : memory.priority === "temporary" ? -0.05 : 0);
      results.push({ ...memory, score, similarity: candidate.similarity });
    }

    results.sort(
      (a, b) =>
        b.score - a.score || b.updated_at.localeCompare(a.updated_at),
    );
    return { results: results.slice(0, limit), warnings };
  }

  private compatibleIds(model: string): Set<string> {
    const rows = this.db
      .prepare("SELECT memory_id FROM memory_vectors WHERE model = ?")
      .all(model) as Array<{ memory_id: string }>;
    return new Set(rows.map((row) => row.memory_id));
  }

  private keywordSearch(query: string): Array<{ id: string; score: number }> {
    // Bilingual synonym expansion: an Arabic query ("تدرجات بنفسجية")
    // must find English memories ("purple gradients") and vice versa.
    const tokens = expandSearchTokens(tokenize(query)).filter(
      (t) => t.length >= 2,
    );
    if (tokens.length === 0) return [];

    if (this.capabilities.fts5) {
      try {
        // Quoted prefix terms, OR-ed: "token"* — user input can never
        // break out of the FTS5 query syntax.
        const match = tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" OR ");
        const rows = this.db
          .prepare(
            `SELECT memory_id AS id, bm25(memories_fts) AS rank
               FROM memories_fts
              WHERE memories_fts MATCH ?
              ORDER BY rank
              LIMIT 200`,
          )
          .all(match) as Array<{ id: string; rank: number }>;
        // bm25: more negative is better. Map to (0, 1) with a sigmoid.
        return rows.map((row) => ({
          id: row.id,
          score: 1 / (1 + Math.exp(row.rank)),
        }));
      } catch (error) {
        log(
          `FTS5 search failed (${error instanceof Error ? error.message : String(error)}). ` +
            "Falling back to LIKE matching.",
        );
      }
    }

    // LIKE fallback in JS so Arabic normalization applies to stored text.
    const rows = this.db
      .prepare("SELECT id, content, tags FROM memories LIMIT 2000")
      .all() as Array<{ id: string; content: string; tags: string }>;
    const hits: Array<{ id: string; score: number }> = [];
    for (const row of rows) {
      const haystack = normalizedSearchText(`${row.content} ${row.tags}`);
      const matched = tokens.filter((token) => haystack.includes(token)).length;
      if (matched > 0) {
        hits.push({ id: row.id, score: Math.min(1, 0.3 + 0.2 * matched) });
      }
    }
    return hits.slice(0, 200);
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  private writeVector(id: string, embedding: Float32Array, now: string): void {
    const buffer = vectorToBuffer(embedding);
    this.db
      .prepare(
        `INSERT INTO memory_vectors(memory_id, embedding, dimensions, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET
           embedding = excluded.embedding,
           dimensions = excluded.dimensions,
           model = excluded.model,
           updated_at = excluded.updated_at`,
      )
      .run(id, buffer, embedding.length, this.embeddings.name, now, now);
    if (this.capabilities.sqliteVec) {
      this.db.prepare("DELETE FROM memories_vec WHERE memory_id = ?").run(id);
      this.db
        .prepare("INSERT INTO memories_vec(memory_id, embedding) VALUES (?, ?)")
        .run(id, buffer);
    }
  }

  private writeFts(memory: Memory): void {
    if (!this.capabilities.fts5) return;
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(memory.id);
    this.db
      .prepare(
        "INSERT INTO memories_fts(memory_id, content, tags, category) VALUES (?, ?, ?, ?)",
      )
      .run(memory.id, memory.content, ftsTagsText(memory), memory.category);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((tag): tag is string => typeof tag === "string");
    }
  } catch {
    // Corrupt tag JSON should not take the store down.
  }
  return [];
}

function rowToMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    content: row.content,
    category: row.category as MemoryCategory,
    tags: parseTags(row.tags),
    source: row.source,
    priority: (row.priority ?? "normal") as MemoryPriority,
    project: row.project ?? null,
    expires_at: row.expires_at ?? null,
    trust: (row.trust ?? "unverified") as TrustLevel,
    origin: (row.origin ?? "legacy") as MemoryOrigin,
    claimed_trust: (row.claimed_trust ?? null) as TrustLevel | null,
    claimed_source: row.claimed_source ?? null,
    rule_key: row.rule_key ?? null,
    status: (row.status ?? "active") as MemoryStatus,
    supersedes_id: row.supersedes_id ?? null,
    scope: row.project == null ? "global" : "project",
    embedding_model: row.embedding_model ?? null,
    embedding_dimensions: row.embedding_dimensions ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** A memory that must be enforced: hard priority or a forbidden/hard-rule tag. */
export function isHardRule(memory: Memory): boolean {
  return (
    memory.priority === "hard" ||
    memory.tags.some((tag) => ["forbidden", "hard-rule"].includes(tag.toLowerCase()))
  );
}

export function isExpired(memory: Memory, now: string = nowIso()): boolean {
  return memory.expires_at !== null && memory.expires_at <= now;
}

/**
 * Normalize content for dedupe: case, whitespace and punctuation
 * differences do not make a new memory ("Never use purple gradients!"
 * equals "never use purple gradients").
 */
export function normalizeContent(content: string): string {
  return content
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Dedupe fingerprint: normalized content within one project scope. */
export function contentFingerprint(content: string, project: string | null): string {
  // Scope is part of the fingerprint: identical content in a project and
  // globally (or in two projects) are different memories.
  return createHash("sha256")
    .update(
      `${normalizeContent(content)}\0${normalizeProject(project) ?? "global"}`,
    )
    .digest("hex");
}

/**
 * Canonical project id: trimmed, lowercased, whitespace collapsed to
 * hyphens — "Qamar Pay", " qamar  pay " and "qamar-pay" are one scope,
 * so memories cannot leak or hide behind spelling variants.
 */
export function normalizeProject(
  project: string | null | undefined,
): string | null {
  const normalized = project
    ?.trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return normalized ? normalized : null;
}

export function normalizeRuleKey(
  ruleKey: string | null | undefined,
): string | null {
  return normalizeProject(ruleKey);
}

/**
 * Effective trust, enforced by the server. An MCP client can claim
 * "user-confirmed" but cannot grant it to itself: the claim is stored in
 * claimed_trust and the effective level is downgraded to
 * "tool-observed". A human at the CLI is taken at their word.
 */
export function effectiveTrust(
  origin: MemoryOrigin,
  claimed: TrustLevel | null | undefined,
): TrustLevel {
  if (!claimed) return "unverified";
  if (origin === "mcp" && claimed === "user-confirmed") return "tool-observed";
  return claimed;
}

function normalizeExpiresAt(expiresAt: string | null | undefined): string | null {
  if (expiresAt === undefined || expiresAt === null) return null;
  const parsed = new Date(expiresAt);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid expires_at "${expiresAt}": use an ISO 8601 timestamp.`);
  }
  return parsed.toISOString();
}


function ftsTagsText(memory: Memory): string {
  return [
    ...memory.tags,
    memory.project ?? "",
    memory.priority,
    memory.rule_key ?? "",
    normalizedSearchText(memory.content),
    normalizedSearchText(memory.tags.join(" ")),
  ].join(" ");
}

function provenanceSuffix(memory: Memory): string {
  const parts: string[] = [];
  if (memory.source) parts.push(`source: ${memory.source}`);
  parts.push(`origin: ${memory.origin}`);
  parts.push(`trust: ${memory.trust}`);
  if (memory.claimed_trust && memory.claimed_trust !== memory.trust) {
    parts.push(`claimed_trust: ${memory.claimed_trust} (downgraded by server)`);
  }
  parts.push(
    memory.scope === "global" ? "scope: global" : `project: ${memory.project}`,
  );
  if (memory.rule_key) parts.push(`rule_key: ${memory.rule_key}`);
  return ` _(${parts.join(", ")})_`;
}

function renderProjectContext(
  project: string,
  hardRules: Memory[],
  memories: SearchResult[],
  conflicts: Memory[] = [],
  diagnostics?: ProjectContext["diagnostics"],
): string {
  const lines: string[] = [
    `## XFO-AI context for project "${project}"`,
    "",
    bindingRulesBlock(project).trimEnd(),
    "",
    "### Hard rules — always apply these, even if they conflict with a more similar memory",
    "",
  ];
  if (hardRules.length === 0) lines.push("_No hard rules stored for this project._", "");
  for (const memory of hardRules) {
    lines.push(`- ${memory.content}${provenanceSuffix(memory)}`);
  }
  if (diagnostics?.truncated) {
    lines.push(
      "",
      `> ⚠ Hard rules truncated: showing ${diagnostics.returned_hard} of ` +
        `${diagnostics.total_hard} (cap ${diagnostics.max_hard}); ` +
        `${diagnostics.omitted_hard} omitted. This context is NOT complete — ` +
        "raise max_hard or prune/consolidate hard rules.",
    );
  }
  if (conflicts.length > 0) {
    lines.push(
      "",
      "### Conflicts — quarantined, do NOT apply",
      "",
      "These weaker memories share a rule_key with a hard rule above and",
      "contradict or restate it. The hard rule wins.",
      "",
    );
    for (const memory of conflicts) {
      lines.push(
        `- [rule_key: ${memory.rule_key}] ${memory.content}${provenanceSuffix(memory)}`,
      );
    }
  }
  lines.push("", "### Relevant memories", "");
  if (memories.length === 0) lines.push("_No other memories yet._", "");
  for (const memory of memories) {
    lines.push(`- ${memory.content}${provenanceSuffix(memory)}`);
  }
  lines.push(
    "",
    "Search XFO-AI before starting work on this project, call check_action",
    "before executing anything that could touch a HARD rule, and save new",
    "durable rules with priority \"hard\" and this project name.",
    "",
  );
  return lines.join("\n");
}

interface FilterOptions {
  category?: MemoryCategory;
  tag?: string;
  project?: string;
  priority?: MemoryPriority;
  includeExpired?: boolean;
  includeInactive?: boolean;
  includeGlobals?: boolean;
}

function filterClause(
  options: FilterOptions,
  alias?: string,
): { clause: string; params: string[] } {
  const prefix = alias ? `${alias}.` : "";
  const conditions: string[] = [];
  const params: string[] = [];
  if (options.category) {
    conditions.push(`${prefix}category = ?`);
    params.push(options.category);
  }
  if (options.tag) {
    conditions.push(
      `EXISTS (SELECT 1 FROM json_each(${prefix}tags) WHERE LOWER(value) = LOWER(?))`,
    );
    params.push(options.tag);
  }
  if (options.project) {
    const wanted = normalizeProject(options.project) ?? options.project;
    if (options.includeGlobals) {
      conditions.push(`(${prefix}project = ? OR ${prefix}project IS NULL)`);
    } else {
      conditions.push(`${prefix}project = ?`);
    }
    params.push(wanted);
  }
  if (!options.includeInactive) {
    conditions.push(`${prefix}status = 'active'`);
  }
  if (options.priority) {
    conditions.push(`${prefix}priority = ?`);
    params.push(options.priority);
  }
  if (!options.includeExpired) {
    conditions.push(`(${prefix}expires_at IS NULL OR ${prefix}expires_at > ?)`);
    params.push(nowIso());
  }
  return {
    clause: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    params,
  };
}

function vectorToBuffer(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

function bufferToVector(buffer: Buffer): Float32Array {
  const copy = new Uint8Array(buffer.length);
  copy.set(buffer);
  return new Float32Array(copy.buffer);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampLimit(limit: number, max: number): number {
  if (!Number.isFinite(limit)) return max;
  return Math.min(max, Math.max(1, Math.floor(limit)));
}
