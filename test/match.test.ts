import { describe, expect, it } from "vitest";
import { matchesKeywords, normalize, pickRule, pickVariant } from "../src/match";
import type { Rule } from "../src/types";

const rule = (over: Partial<Rule>): Rule => ({
  id: 1, name: "r", active: true, media_id: null, media_permalink: null, media_thumb: null, media_caption: null, media_alt_ids: [],
  match_mode: "word", keywords: ["link"], public_replies: [], flow: "direct", opener_text: null, opener_button: null,
  link_text: "t", link_url: "https://example.com", link_button: "Open", track_clicks: true, once_per_user: true,
  followup: false, followup_text: null, like_comment: false, link_picture: false, created_at: 0, updated_at: 0, ...over,
});

describe("normalize", () => {
  it("folds case, accents and punctuation, and keeps each emoji as a word", () => {
    expect(normalize("LÍNK!!! 🔥")).toBe("link 🔥");
    expect(normalize("  #Link,please ")).toBe("link please");
    expect(normalize("ＬＩＮＫ")).toBe("link");
    expect(normalize("orange🙌🙌")).toBe("orange 🙌 🙌");
    expect(normalize("$100")).toBe("100");
  });
  it("treats an emoji the same in every skin tone and style", () => {
    expect(normalize("🙌🏽")).toBe("🙌");
    expect(normalize("❤️")).toBe(normalize("❤"));
    expect(normalize("👩🏾‍💻!")).toBe("👩‍💻");
    expect(normalize("🇵🇰🇵🇰")).toBe("🇵🇰 🇵🇰");
  });
});

describe("matchesKeywords", () => {
  it("word mode matches whole words only", () => {
    const r = rule({ keywords: ["link"] });
    expect(matchesKeywords(r, "link please")).toBe(true);
    expect(matchesKeywords(r, "Send the LINK!")).toBe(true);
    expect(matchesKeywords(r, "linkedin")).toBe(false);
  });
  it("word mode matches phrases", () => {
    expect(matchesKeywords(rule({ keywords: ["free guide"] }), "the FREE   guide pls")).toBe(true);
  });
  it("contains mode matches inside words", () => {
    expect(matchesKeywords(rule({ match_mode: "contains", keywords: ["link"] }), "linkedin")).toBe(true);
  });
  it("exact mode needs the whole comment", () => {
    const r = rule({ match_mode: "exact", keywords: ["link"] });
    expect(matchesKeywords(r, "Link!")).toBe(true);
    expect(matchesKeywords(r, "link please")).toBe(false);
  });
  it("ignores keywords that normalize to nothing", () => {
    expect(matchesKeywords(rule({ keywords: ["!!!"] }), "!!!")).toBe(false);
  });
  it("matches emoji and numbers", () => {
    expect(matchesKeywords(rule({ keywords: ["🙌"] }), "yummy🙌🏾")).toBe(true);
    expect(matchesKeywords(rule({ keywords: ["🙌"] }), "yummy")).toBe(false);
    expect(matchesKeywords(rule({ keywords: ["orange 🍊"] }), "ORANGE🍊!")).toBe(true);
    expect(matchesKeywords(rule({ keywords: ["❤️"] }), "love it ❤")).toBe(true);
    expect(matchesKeywords(rule({ keywords: ["2026"] }), "guide 2026 please")).toBe(true);
    expect(matchesKeywords(rule({ match_mode: "contains", keywords: ["🍊"] }), "yum🍊🍊")).toBe(true);
    expect(matchesKeywords(rule({ match_mode: "exact", keywords: ["🙌"] }), "🙌🏻")).toBe(true);
    expect(matchesKeywords(rule({ match_mode: "exact", keywords: ["🙌"] }), "🙌 link")).toBe(false);
  });
  it("keeps emoji whole: no flag inside two others, no letters out of emoji", () => {
    expect(matchesKeywords(rule({ match_mode: "contains", keywords: ["🇺🇸"] }), "🇦🇺🇸🇪")).toBe(false);
    expect(matchesKeywords(rule({ match_mode: "contains", keywords: ["🇺🇸"] }), "go🇺🇸!")).toBe(true);
    expect(matchesKeywords(rule({ keywords: ["ℹ️"] }), "can I get it")).toBe(false);
    expect(matchesKeywords(rule({ keywords: ["‼️"] }), "yes‼")).toBe(true);
    expect(matchesKeywords(rule({ keywords: ["#️⃣"] }), "#️⃣ please")).toBe(true);
    expect(matchesKeywords(rule({ keywords: ["1"] }), "1️⃣")).toBe(true);
  });
  it("lets a keyword without emoji ignore the comment's emoji, as before", () => {
    expect(matchesKeywords(rule({ match_mode: "exact", keywords: ["link"] }), "LINK 🔥🔥")).toBe(true);
    expect(matchesKeywords(rule({ match_mode: "contains", keywords: ["link"] }), "li🔥nk")).toBe(true);
    expect(matchesKeywords(rule({ keywords: ["link"] }), "🔥🔥")).toBe(false);
  });
});

describe("pickRule", () => {
  it("prefers a rule pinned to the post, then the oldest global rule", () => {
    const global2 = rule({ id: 2 });
    const global1 = rule({ id: 1 });
    const pinned = rule({ id: 3, media_id: "M1" });
    expect(pickRule([global2, pinned, global1], "M1", "link")?.id).toBe(3);
    expect(pickRule([global2, pinned, global1], "M2", "link")?.id).toBe(1);
  });
  it("skips inactive rules", () => {
    expect(pickRule([rule({ active: false })], undefined, "link")).toBeNull();
  });

  it("matches a carousel by any slide, and an ad by its original post", () => {
    const album = rule({ id: 7, media_id: "ALBUM", media_alt_ids: ["S1", "S2"] });
    expect(pickRule([album], "S2", "link")?.id).toBe(7);
    expect(pickRule([album], "ALBUM", "link")?.id).toBe(7);
    expect(pickRule([album], "OTHER", "link")).toBeNull();
    // Comment under an ad made from the post: media.id is the ad's, original_media_id the post's.
    expect(pickRule([album], ["AD1", "ALBUM"], "link")?.id).toBe(7);
  });
});

describe("pickVariant", () => {
  it("picks among non-empty variants", () => {
    expect(pickVariant([], 0.5)).toBeNull();
    expect(pickVariant(["a", " ", "b"], 0.99)).toBe("b");
    expect(pickVariant(["a", "b"], 0)).toBe("a");
  });
});
