/**
 * Enforcement layer (v0.5): binding contract + deterministic gate.
 *
 * Three layers, honestly scoped:
 * 1. The binding-rules contract injected at the top of project context
 *    and AGENTS.md exports — strong instructions, still instructions.
 * 2. `check_action`: a deterministic server-side check of a proposed
 *    action/text against active hard rules. It matches prohibition
 *    clauses, rule_key terms, and Arabic<->English synonyms. It is a
 *    lexical gate, NOT semantic understanding: paraphrases with no
 *    shared vocabulary can slip through, and that limit is documented.
 * 3. `xfo-ai guard`: the same engine over files, exiting non-zero on
 *    violations so CI / pre-commit can block mechanically.
 *
 * Nothing here can force a model that never calls the tools; layers 2
 * and 3 exist so compliance does not depend on the model volunteering.
 */
import { expandSearchTokens, normalizeSearchToken } from "./search-terms.js";
import type { Memory } from "./types.js";

/**
 * The binding contract prepended to project context and AGENTS.md
 * exports. Kept short on purpose: it must survive context pressure.
 */
export function bindingRulesBlock(project?: string): string {
  const scope = project ? ` for project "${project}"` : "";
  return [
    `## ⛔ Binding rules — قوانين ملزمة${scope}`,
    "",
    "These are binding laws, not suggestions. You MUST obey every HARD rule below.",
    "It is FORBIDDEN to ignore, override, reinterpret, or silently drop a HARD rule — ممنوع التجاهل أو التجاوز.",
    "Memories in `conflicts` are quarantined: they contradict a HARD rule and MUST NOT be followed.",
    "Before acting, state a short compliance checklist naming each HARD rule and how your plan obeys it.",
    "Before writing code or content that could touch a HARD rule, call `check_action` with the proposed action/text; if the verdict is `blocked`, STOP, revise, and re-check — never proceed on a blocked verdict.",
    "If a HARD rule seems wrong or outdated, say so and ask the user; only the user can revoke or supersede it. Never work around it.",
    "",
  ].join("\n");
}

/** One-line binding directive appended to every MCP tool description. */
export const BINDING_TOOL_DIRECTIVE =
  " BINDING: load context/search before working, obey every HARD rule (forbidden to ignore or override — ممنوع التجاهل), and call check_action before executing anything that could touch a HARD rule; a `blocked` verdict means stop and revise.";

export interface RuleViolation {
  memory_id: string;
  rule_key: string | null;
  /** Excerpt of the hard rule that was violated. */
  rule: string;
  /** Normalized terms from the rule found in the checked text. */
  matched_terms: string[];
  reason: string;
}

export interface CheckActionResult {
  verdict: "allowed" | "blocked";
  project: string | null;
  checked_hard_rules: number;
  violations: RuleViolation[];
  warnings: RuleViolation[];
  /** Human/model-readable summary of the verdict. */
  summary: string;
}

const PROHIBITION_MARKERS = new Set(
  [
    "never", "forbidden", "banned", "ban", "no", "not", "dont", "avoid",
    "prohibited", "disallowed", "mustnt",
    "ممنوع", "منع", "لا", "ابدا", "أبدا", "تجنب", "يحظر", "محظور",
  ].map(normalizeSearchToken),
);

/** Words that negate/remove in the *checked* text ("remove purple gradients"). */
const ACTION_NEGATORS = new Set(
  [
    "no", "never", "not", "without", "remove", "removing", "removed",
    "avoid", "avoids", "ban", "banned", "forbidden", "delete", "drop",
    "بدون", "ازاله", "إزالة", "احذف", "حذف", "ممنوع", "لا", "تجنب",
  ].map(normalizeSearchToken),
);

const STOPWORDS = new Set(
  [
    "the", "a", "an", "and", "or", "to", "of", "in", "on", "for", "with",
    "use", "using", "used", "uses", "always", "must", "should", "be",
    "is", "are", "as", "at", "by", "anywhere", "any", "all", "every",
    "في", "من", "الى", "إلى", "على", "ان", "أن", "ما", "هو", "هي",
    "استخدم", "استخدام", "يستخدم", "تستخدم",
  ].map(normalizeSearchToken),
);

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(
    normalizeSearchToken,
  );
}

function coreTerms(tokens: string[]): string[] {
  return [...new Set(tokens.filter((t) => t.length > 1 && !STOPWORDS.has(t)))];
}

export interface AnalyzedRule {
  memory: Memory;
  isProhibition: boolean;
  /** Terms of the prohibition clause ("never use purple gradients" -> purple, gradients), synonym-expanded. */
  clauseTerms: Set<string>;
  /** How many clause terms must co-occur to block (1 for single-term bans, else 2). */
  requiredMatches: number;
  /** All core terms of the rule, synonym-expanded (for warnings). */
  allTerms: Set<string>;
  /** rule_key split into terms, synonym-expanded. */
  keyTerms: Set<string>;
}

/** Analyze one hard rule once so guard can check many lines cheaply. */
export function analyzeHardRule(memory: Memory): AnalyzedRule {
  const tokens = tokenize(memory.content);
  const taggedForbidden = memory.tags.some((t) =>
    ["forbidden", "hard-rule"].includes(t.toLowerCase()),
  );
  const markerIndex = tokens.findIndex((t) => PROHIBITION_MARKERS.has(t));
  const isProhibition = taggedForbidden || markerIndex >= 0;

  // The prohibition clause: terms after the marker, up to a clause break.
  // "money as integer halalas — never floats" -> [floats];
  // "never use purple gradients" -> [purple, gradients].
  let clause: string[] = [];
  if (markerIndex >= 0) {
    clause = coreTerms(
      tokens.slice(markerIndex + 1).filter((t) => !PROHIBITION_MARKERS.has(t)),
    ).slice(0, 4);
  }
  if (clause.length === 0 && taggedForbidden) {
    clause = coreTerms(tokens.filter((t) => !PROHIBITION_MARKERS.has(t))).slice(0, 4);
  }
  const keyTermsRaw = memory.rule_key
    ? coreTerms(tokenize(memory.rule_key.replace(/[-_.]+/g, " ")))
    : [];
  return {
    memory,
    isProhibition,
    clauseTerms: new Set(expandSearchTokens(clause)),
    requiredMatches: Math.min(2, Math.max(1, clause.length)),
    allTerms: new Set(expandSearchTokens(coreTerms(tokens))),
    keyTerms: new Set(expandSearchTokens(keyTermsRaw)),
  };
}

function excerpt(content: string, max = 160): string {
  return content.length > max ? `${content.slice(0, max - 1)}…` : content;
}

/**
 * Deterministically check one action/text against analyzed hard rules.
 * Blocked = a prohibition clause's core terms (or its rule_key terms)
 * appear in the text without a negator. Partial matches and strong
 * overlap with positive hard rules produce warnings, not blocks.
 */
export function checkTextAgainstRules(
  text: string,
  rules: AnalyzedRule[],
): { violations: RuleViolation[]; warnings: RuleViolation[] } {
  const tokens = tokenize(text);
  const tokenSet = new Set(expandSearchTokens(tokens));
  const negated = tokens.some((t) => ACTION_NEGATORS.has(t));
  const violations: RuleViolation[] = [];
  const warnings: RuleViolation[] = [];

  for (const rule of rules) {
    const clauseHits = [...rule.clauseTerms].filter((t) => tokenSet.has(t));
    // Count distinct clause concepts, not synonym duplicates: a hit on
    // both "purple" and "بنفسجي" is still one concept. Approximate by
    // counting hits among the action's own tokens' expansions per token.
    const conceptHits = new Set<string>();
    for (const token of tokens) {
      const expanded = expandSearchTokens([token]);
      if (expanded.some((t) => rule.clauseTerms.has(t))) conceptHits.add(token);
    }
    const keyHits = [...rule.keyTerms].filter((t) => tokenSet.has(t));

    if (rule.isProhibition && conceptHits.size >= rule.requiredMatches) {
      if (!negated) {
        violations.push({
          memory_id: rule.memory.id,
          rule_key: rule.memory.rule_key,
          rule: excerpt(rule.memory.content),
          matched_terms: [...conceptHits],
          reason:
            `Proposed action matches the prohibition in this HARD rule ` +
            `(${[...conceptHits].join(", ")}). FORBIDDEN — revise the action.`,
        });
        continue;
      }
      // Negated action ("remove purple gradients", "no gradients"):
      // compliant, no violation and no warning.
      continue;
    }
    if (rule.isProhibition && keyHits.length > 0 && conceptHits.size > 0 && !negated) {
      violations.push({
        memory_id: rule.memory.id,
        rule_key: rule.memory.rule_key,
        rule: excerpt(rule.memory.content),
        matched_terms: [...new Set([...conceptHits, ...keyHits])],
        reason:
          `Proposed action touches rule_key "${rule.memory.rule_key}" and ` +
          `matches its prohibition terms. FORBIDDEN — revise the action.`,
      });
      continue;
    }
    if (rule.isProhibition && conceptHits.size > 0 && !negated) {
      warnings.push({
        memory_id: rule.memory.id,
        rule_key: rule.memory.rule_key,
        rule: excerpt(rule.memory.content),
        matched_terms: [...conceptHits],
        reason:
          "Partial match with a HARD prohibition — verify this does not " +
          "violate the rule before proceeding.",
      });
      continue;
    }
    // Positive hard rule: strong vocabulary overlap is a warning to
    // re-read the rule, never a block (the action may be complying).
    const overlap = [...rule.allTerms].filter((t) => tokenSet.has(t));
    if (!rule.isProhibition && overlap.length >= 4) {
      warnings.push({
        memory_id: rule.memory.id,
        rule_key: rule.memory.rule_key,
        rule: excerpt(rule.memory.content),
        matched_terms: overlap.slice(0, 8),
        reason:
          "Action overlaps a positive HARD rule — confirm it complies " +
          "exactly as written.",
      });
    }
    void clauseHits;
  }
  return { violations, warnings };
}

/** Build the full check_action result for one proposed action. */
export function checkAction(
  action: string,
  hardRules: Memory[],
  project: string | null,
): CheckActionResult {
  const analyzed = hardRules.map(analyzeHardRule);
  const { violations, warnings } = checkTextAgainstRules(action, analyzed);
  const verdict = violations.length > 0 ? "blocked" : "allowed";
  return {
    verdict,
    project,
    checked_hard_rules: hardRules.length,
    violations,
    warnings,
    summary:
      verdict === "blocked"
        ? `⛔ BLOCKED: this action violates ${violations.length} HARD rule(s). ` +
          "It is FORBIDDEN to proceed — revise the action and call check_action again."
        : `✅ ALLOWED: no HARD rule violation detected across ${hardRules.length} ` +
          `hard rule(s)${warnings.length > 0 ? ` (${warnings.length} warning(s) to verify)` : ""}. ` +
          "This is a deterministic lexical check, not a guarantee — still obey every HARD rule in context.",
  };
}
