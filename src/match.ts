import type { Rule } from "./types";

/**
 * One emoji, after skin tones and variation selectors are gone: a keycap (#⃣), a subdivision
 * flag (🏴󠁧󠁢󠁳󠁣󠁴󠁿), a regional flag (🇵🇰), or a pictograph with any others joined to it (👩‍💻, ❤‍🔥).
 */
const EMOJI = new RegExp(String.raw`[#*]\u20E3|\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}|\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\u200D\p{Extended_Pictographic})*`, "gu");

/** Text between emoji: fold case, accents and full-width forms, and turn the rest into spaces. */
const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ");

/**
 * Lowercase, fold accents and full-width forms, and turn everything that is not a letter,
 * digit or emoji into single spaces. Each emoji becomes a word of its own, the same in
 * every skin tone and style: "LINK!!", "#link" and "Línk" become "link", "link🔥" becomes
 * "link 🔥", and "🙌🏽" and "❤️" become "🙌" and "❤". Emoji are found before anything is
 * folded, so ℹ️ or Ⓜ️ never turn into letters. Keycap digits are digits: 1️⃣ is "1".
 */
export function normalize(text: string): string {
  const s = text
    .replace(/[\uFE0E\uFE0F]/g, "") // text or emoji style: ❤️ is ❤
    .replace(/\p{Emoji_Modifier}/gu, "") // skin tones: 👍🏽 is 👍
    .replace(/([0-9])\u20E3/g, "$1");
  let out = "";
  let last = 0;
  for (const m of s.matchAll(EMOJI)) {
    out += `${fold(s.slice(last, m.index))} ${m[0]} `;
    last = m.index + m[0].length;
  }
  out += fold(s.slice(last));
  return out.replace(/ {2,}/g, " ").trim();
}

/** A word made of letters or digits, not an emoji. */
const isWord = (w: string) => /[\p{L}\p{N}]/u.test(w);

/** Words joined with no spaces, each emoji fenced off so it can only match a whole emoji. */
const glue = (s: string) => s.split(" ").map((w) => (isWord(w) ? w : `\u0000${w}\u0000`)).join("");

/** Does this comment trigger this rule's keywords? */
export function matchesKeywords(rule: Pick<Rule, "match_mode" | "keywords">, comment: string): boolean {
  if (rule.match_mode === "any") return true;
  const full = normalize(comment);
  if (!full) return false;
  // A keyword without emoji ignores the comment's emoji, so “link 🔥” is exactly “link”.
  const plain = full.split(" ").filter(isWord).join(" ");
  for (const raw of rule.keywords) {
    const kw = normalize(raw);
    if (!kw) continue;
    const text = kw.split(" ").every(isWord) ? plain : full;
    if (!text) continue;
    switch (rule.match_mode) {
      case "exact":
        if (text === kw) return true;
        break;
      case "contains":
        // Words run together, but each emoji stays whole: 🇺🇸 isn't found inside 🇦🇺🇸🇪.
        if (glue(text).includes(glue(kw))) return true;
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
