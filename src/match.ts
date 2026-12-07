import type { Rule } from "./types";

/**
 * Lowercase, fold accents and full-width forms, and turn everything that is
 * not a letter or digit into single spaces. "LINK!!", "#link" and "Línk 🔥"
 * all become "link".
 */
export function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Does this comment trigger this rule's keywords? */
export function matchesKeywords(rule: Pick<Rule, "match_mode" | "keywords">, comment: string): boolean {
  if (rule.match_mode === "any") return true;
  const text = normalize(comment);
  if (!text) return false;
  for (const raw of rule.keywords) {
    const kw = normalize(raw);
    if (!kw) continue;
    switch (rule.match_mode) {
      case "exact":
        if (text === kw) return true;
        break;
      case "contains":
        if (text.replace(/ /g, "").includes(kw.replace(/ /g, ""))) return true;
        break;
      case "word":
      default:
        // Whole words (or a whole phrase) anywhere in the comment.
        if ((" " + text + " ").includes(" " + kw + " ")) return true;
        break;
    }
  }
  return false;
}

/**
 * Pick the rule for a comment. Rules pinned to this exact post or Reel win over
 * rules that apply to any post; within each group the oldest rule wins, so the
 * result is stable. mediaIds holds every id the comment may refer to the post by
 * (the media id, and the original post's id for comments on an ad).
 */
export function pickRule(rules: Rule[], mediaIds: string | undefined | (string | undefined)[], comment: string): Rule | null {
  const ids = (Array.isArray(mediaIds) ? mediaIds : [mediaIds]).filter((x): x is string => !!x);
  const isPost = (r: Rule) => !!r.media_id && (ids.includes(r.media_id) || (r.media_alt_ids ?? []).some((a) => ids.includes(a)));
  const active = rules.filter((r) => r.active);
  const pinned = active.filter(isPost);
  const global = active.filter((r) => !r.media_id);
  for (const group of [pinned, global]) {
    const hit = group.sort((a, b) => a.id - b.id).find((r) => matchesKeywords(r, comment));
    if (hit) return hit;
  }
  return null;
}

/** Pick one public reply variant at random, or null when the rule has none. */
export function pickVariant(variants: string[], seed: number = Math.random()): string | null {
  const list = variants.map((v) => v.trim()).filter(Boolean);
  if (!list.length) return null;
  return list[Math.floor(seed * list.length) % list.length];
}
