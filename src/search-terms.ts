/**
 * Arabic <-> English query expansion.
 *
 * Memories are often saved in English while the user asks in Arabic (or
 * vice versa). Semantic embeddings help, but keyword search and the
 * hashing fallback are lexical, so common domain vocabulary is expanded
 * through a small bilingual synonym table, and Arabic text is normalized
 * (diacritics stripped, ة/ه and ى/ي unified, إ/أ/آ -> ا) before matching.
 */

const SYNONYM_GROUPS: string[][] = [
  ["iban", "آيبان", "ايبان"],
  ["gradients", "gradient", "تدرجات", "تدرج"],
  ["purple", "بنفسجي", "بنفسجية"],
  ["halalas", "halala", "هللة", "هللات", "هلله"],
  ["sadad", "سداد"],
  ["database", "postgres", "postgresql", "قاعدة", "بيانات"],
  ["ui", "interface", "واجهة", "واجهه"],
  ["dark", "داكن", "داكنة"],
  ["luxury", "luxurious", "فاخر", "فاخرة", "فخامة"],
  ["never", "forbidden", "banned", "منع", "ممنوع", "لا"],
  ["design", "تصميم"],
  ["colors", "color", "ألوان", "الوان", "لون"],
  ["money", "amounts", "مبالغ", "فلوس", "مال"],
  ["payment", "payments", "payouts", "دفع", "مدفوعات"],
  ["merchant", "تاجر", "تجار"],
  ["arabic", "عربي", "عربية"],
  ["rtl", "يمين"],
  ["font", "خط"],
  ["card", "بطاقة", "بطاقه"],
  ["project", "مشروع"],
  ["rules", "rule", "قواعد", "قاعدة"],
  ["deploy", "deployment", "نشر"],
  ["tests", "test", "اختبارات", "اختبار"],
  ["user", "مستخدم"],
  ["password", "كلمة", "مرور"],
  ["security", "أمان", "امان", "حماية"],
  ["cache", "كاش", "تخزين"],
  ["server", "خادم", "سيرفر"],
  ["memory", "ذاكرة", "ذاكره"],
  ["search", "بحث"],
  ["save", "حفظ", "احفظ"],
  ["launch", "إطلاق", "اطلاق"],
  ["scope", "نطاق"],
  ["validation", "validate", "تحقق"],
  ["saudi", "سعودي", "سعودية"],
  ["fintech", "فنتيك", "مالية"],
  ["dashboard", "لوحة"],
  ["strict", "صارم", "صارمة"],
  ["floats", "float", "عشرية"],
  ["integer", "صحيح", "أعداد"],
  ["always", "دائما", "دائمًا"],
  ["store", "storage", "تخزين", "خزن"],
];

/** Normalize one Arabic/Latin token for matching. */
export function normalizeSearchToken(token: string): string {
  return token
    .normalize("NFKC")
    .toLowerCase()
    // Strip Arabic diacritics (tashkeel) and tatweel.
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[إأآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي");
}

const SYNONYMS = new Map<string, Set<string>>();
for (const group of SYNONYM_GROUPS) {
  const normalized = group.map(normalizeSearchToken);
  for (const term of normalized) {
    let set = SYNONYMS.get(term);
    if (!set) {
      set = new Set();
      SYNONYMS.set(term, set);
    }
    for (const other of normalized) set.add(other);
  }
}

/** Expand tokens with bilingual synonyms (normalized, de-duplicated). */
export function expandSearchTokens(tokens: string[]): string[] {
  const out = new Set<string>();
  for (const token of tokens) {
    const normalized = normalizeSearchToken(token);
    if (!normalized) continue;
    out.add(normalized);
    const synonyms = SYNONYMS.get(normalized);
    if (synonyms) for (const synonym of synonyms) out.add(synonym);
  }
  return [...out];
}

/** Query text plus its synonym expansion, for embedding. */
export function expandQueryText(query: string): string {
  const tokens = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const expanded = expandSearchTokens(tokens);
  return expanded.length > 0 ? `${query} ${expanded.join(" ")}` : query;
}

/** Normalized rendering of stored text, indexed alongside the original. */
export function normalizedSearchText(text: string): string {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return tokens.map(normalizeSearchToken).join(" ");
}
