import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeSearchToken } from "./search-terms.js";
import { log, readEnv } from "./utils.js";

/** all-MiniLM-L6-v2 produces 384-dimensional embeddings. */
export const EMBEDDING_DIMENSIONS = 384;

export const DEFAULT_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";

export interface EmbeddingProvider {
  /**
   * Stable identifier of the model that produced the most recent embedding.
   * Stored next to every vector so incompatible vectors are never compared.
   */
  readonly name: string;
  readonly dimensions: number;
  embed(text: string): Promise<Float32Array>;
}

/* ------------------------------------------------------------------ */
/* Deterministic hashing provider (no network, no model download)      */
/* ------------------------------------------------------------------ */

function fnv1a(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

export function tokenize(text: string): string[] {
  // Arabic normalization (diacritics, ة/ه, ى/ي) so spelling variants of
  // the same word hash and match identically.
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(
    normalizeSearchToken,
  );
}

/**
 * A dependency-free embedding based on signed feature hashing of word
 * unigrams, word bigrams, and character trigrams. It is not a neural
 * model — it captures lexical overlap — but it is deterministic, instant,
 * works offline, and keeps XFO-AI fully functional when the neural model
 * cannot be downloaded or loaded. It is also what the test-suite uses.
 */
export class HashEmbeddingProvider implements EmbeddingProvider {
  readonly name = "hashing-v1";
  readonly dimensions = EMBEDDING_DIMENSIONS;

  async embed(text: string): Promise<Float32Array> {
    const vector = new Float32Array(this.dimensions);
    const tokens = tokenize(text);

    const addFeature = (feature: string, weight: number): void => {
      const index = fnv1a(feature, 0x811c9dc5) % this.dimensions;
      const sign = fnv1a(feature, 0x9e3779b1) % 2 === 0 ? 1 : -1;
      vector[index] = (vector[index] ?? 0) + sign * weight;
    };

    tokens.forEach((token, i) => {
      addFeature(`w:${token}`, 1);
      const next = tokens[i + 1];
      if (next !== undefined) addFeature(`b:${token} ${next}`, 0.6);
      const padded = `#${token}#`;
      for (let j = 0; j + 3 <= padded.length; j++) {
        addFeature(`c:${padded.slice(j, j + 3)}`, 0.35);
      }
    });

    return normalize(vector);
  }
}

export function normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm === 0) return vector;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    out[i] = (vector[i] ?? 0) / norm;
  }
  return out;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < length; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/* ------------------------------------------------------------------ */
/* Local neural embeddings via Transformers.js (lazy-loaded)           */
/* ------------------------------------------------------------------ */

type FeatureExtractionPipeline = (
  text: string,
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: ArrayLike<number> }>;

/**
 * Runs all-MiniLM-L6-v2 locally through Transformers.js
 * (@huggingface/transformers). The package and the model weights are only
 * loaded on the first embed() call, so `xfo-ai serve` starts instantly
 * and never touches the network until a memory is saved or searched.
 * The model is downloaded once and cached under ~/.xfo-ai/models (an existing ~/.unimem/models cache
 * keeps being used; override with XFO_AI_MODEL_CACHE, legacy
 * UNIMEM_MODEL_CACHE accepted).
 */
export class TransformersEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  private readonly model: string;
  private pipelinePromise: Promise<FeatureExtractionPipeline> | null = null;

  constructor(model: string = DEFAULT_EMBEDDING_MODEL) {
    this.model = model;
  }

  get name(): string {
    return `transformers:${this.model}`;
  }

  private loadPipeline(): Promise<FeatureExtractionPipeline> {
    if (!this.pipelinePromise) {
      this.pipelinePromise = (async () => {
        const transformers = await import("@huggingface/transformers");
        const currentCache = join(homedir(), ".xfo-ai", "models");
        const legacyCache = join(homedir(), ".unimem", "models");
        const cacheDir =
          readEnv(process.env, "MODEL_CACHE") ||
          (!existsSync(currentCache) && existsSync(legacyCache)
            ? legacyCache
            : currentCache);
        // Keep model weights next to the database instead of scattering
        // them through node_modules. Guarded: older/newer versions of the
        // library may shape `env` differently, and that must not be fatal.
        try {
          const env = (transformers as { env?: { cacheDir?: string } }).env;
          if (env) env.cacheDir = cacheDir;
        } catch {
          // Non-fatal: fall back to the library's default cache location.
        }
        const pipeline = transformers.pipeline as unknown as (
          task: string,
          model: string,
        ) => Promise<FeatureExtractionPipeline>;
        return pipeline("feature-extraction", this.model);
      })();
      // If loading fails, allow a later call to retry from scratch.
      this.pipelinePromise.catch(() => {
        this.pipelinePromise = null;
      });
    }
    return this.pipelinePromise;
  }

  async embed(text: string): Promise<Float32Array> {
    const extractor = await this.loadPipeline();
    const output = await extractor(text, { pooling: "mean", normalize: true });
    const data = Float32Array.from(output.data as ArrayLike<number>);
    if (data.length !== this.dimensions) {
      throw new Error(
        `Embedding model ${this.model} returned ${data.length} dimensions, expected ${this.dimensions}`,
      );
    }
    return normalize(data);
  }
}

/* ------------------------------------------------------------------ */
/* Auto provider: neural model first, hashing fallback, never crashes  */
/* ------------------------------------------------------------------ */

export class AutoEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  private readonly primary: EmbeddingProvider;
  private readonly fallback = new HashEmbeddingProvider();
  private active: EmbeddingProvider | null = null;

  constructor(model: string = DEFAULT_EMBEDDING_MODEL) {
    this.primary = new TransformersEmbeddingProvider(model);
  }

  get name(): string {
    return this.active?.name ?? this.primary.name;
  }

  async embed(text: string): Promise<Float32Array> {
    if (this.active) return this.active.embed(text);
    try {
      const vector = await this.primary.embed(text);
      this.active = this.primary;
      return vector;
    } catch (error) {
      log(
        `Local embedding model unavailable (${error instanceof Error ? error.message : String(error)}). ` +
          "Falling back to the built-in hashing embedder; search keeps working offline.",
      );
      this.active = this.fallback;
      return this.fallback.embed(text);
    }
  }
}

export type EmbeddingMode = "auto" | "transformers" | "hash";

/**
 * Pick a provider from the environment:
 * - XFO_AI_EMBEDDINGS=auto (default): Transformers.js, hashing on failure.
 * - XFO_AI_EMBEDDINGS=transformers: Transformers.js only (errors surface).
 * - XFO_AI_EMBEDDINGS=hash: deterministic hashing only (offline/tests).
 * - XFO_AI_EMBEDDING_MODEL overrides (legacy UNIMEM_* names accepted for all of these) the model id.
 */
export function createEmbeddingProvider(
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingProvider {
  const mode = (readEnv(env, "EMBEDDINGS")?.toLowerCase() || "auto") as EmbeddingMode;
  const model = readEnv(env, "EMBEDDING_MODEL") || DEFAULT_EMBEDDING_MODEL;
  switch (mode) {
    case "hash":
      return new HashEmbeddingProvider();
    case "transformers":
      return new TransformersEmbeddingProvider(model);
    case "auto":
      return new AutoEmbeddingProvider(model);
    default:
      throw new Error(
        `Invalid XFO_AI_EMBEDDINGS value "${mode}". Use "auto", "transformers", or "hash".`,
      );
  }
}
