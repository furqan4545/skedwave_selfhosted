import { describe, expect, it } from "vitest";
import { validateRule } from "../src/validate";

const good = { name: "Guide", keywords: ["link"], link_text: "Here you go", link_url: "https://example.com/g", link_button: "Open" };

describe("validateRule", () => {
  it("accepts a minimal automation and fills defaults", () => {
    const r = validateRule(good);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.rule).toMatchObject({ active: true, match_mode: "word", flow: "direct", once_per_user: true, track_clicks: true });
  });
  it("explains what's missing in plain words", () => {
    // The page's picture is on unless turned off: the link goes as plain text, so no button name is needed.
    const r = validateRule({});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors).sort()).toEqual(["keywords", "link_text", "link_url", "name"]);
    const b = validateRule({ link_picture: false });
    if (!b.ok) expect(Object.keys(b.errors).sort()).toEqual(["keywords", "link_button", "link_text", "link_url", "name"]);
    else expect.unreachable();
  });
  it("rejects non-http links, punctuation-only keywords and catch-all rules on every post", () => {
    const bad = (o: object) => { const r = validateRule({ ...good, ...o }); return r.ok ? {} : r.errors; };
    expect(bad({ link_url: "javascript:alert(1)" })).toHaveProperty("link_url");
    expect(bad({ keywords: ["!!!"] })).toHaveProperty("keywords");
    expect(bad({ keywords: ["🔥", "2026", "orange 🍊", "‼️", "#️⃣"] })).toEqual({});
    // A counted link leaves 100 characters for {link}; only a follow-up's longer link needs 120.
    const long = "x".repeat(530) + " {link}";
    expect(bad({ link_text: long })).toEqual({});
    expect(bad({ link_text: long, flow: "opener", opener_text: "Hi", opener_button: "Go", followup: true, followup_text: "Enjoy" })).toHaveProperty("link_text");
    expect(bad({ match_mode: "any" })).toHaveProperty("match_mode");
    expect(bad({ match_mode: "any", media_id: "M1" })).toEqual({});
    expect(bad({ flow: "opener" })).toHaveProperty("opener_text");
    expect(bad({ link_button: "x".repeat(25) })).toEqual({}); // trimmed to 20
  });
  it("only stores https thumbnails", () => {
    const r = validateRule({ ...good, media_id: "M1", media_thumb: "data:image/png;base64,xx", media_permalink: "https://instagram.com/p/x" });
    expect(r.ok && r.rule.media_thumb).toBe(null);
    expect(r.ok && r.rule.media_permalink).toBe("https://instagram.com/p/x");
  });

  it("leaves room for the link when Meta refuses the button and the DM goes as plain text", () => {
    const bad = (o: object) => { const r = validateRule({ ...good, ...o }); return r.ok ? {} : r.errors; };
    // 1000 bytes is Instagram's limit for the whole message, counted in UTF-8.
    expect(bad({ link_url: "https://example.com/?q=" + "a".repeat(870) })).toEqual({});
    expect(bad({ link_url: "https://example.com/?q=" + "é".repeat(450) })).toHaveProperty("link_url");
    // {link} becomes the link: with it filled in, the message must still fit 640 characters.
    expect(bad({ link_text: "Here: {link}" })).toEqual({});
    expect(bad({ link_text: "x".repeat(600) + " {link}" })).toHaveProperty("link_text");
    expect(bad({ link_text: "x".repeat(600) + " {link}", track_clicks: false, link_url: "https://x.co" })).toEqual({});
  });

  it("says so when there are too many public replies or one is too long", () => {
    const base = { name: "n", keywords: ["link"], link_text: "t", link_url: "https://x.com", link_button: "Open" };
    const many = validateRule({ ...base, public_replies: Array.from({ length: 11 }, (_, i) => `reply ${i}`) });
    expect(many.ok ? null : many.errors.public_replies).toMatch(/up to 10/);
    const long = validateRule({ ...base, public_replies: ["x".repeat(301)] });
    expect(long.ok ? null : long.errors.public_replies).toMatch(/300/);
  });
});
