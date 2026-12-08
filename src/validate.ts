import { normalize } from "./match";
import type { Flow, MatchMode, RuleDraft, RuleInput } from "./types";

export type FieldErrors = Partial<Record<keyof RuleInput, string>>;

const MATCH: MatchMode[] = ["word", "contains", "exact", "any"];
const FLOWS: Flow[] = ["direct", "opener"];

const utf8 = new TextEncoder();
const text = (v: unknown, max: number): string | null => (typeof v === "string" ? v.trim().slice(0, max) : null);
const list = (v: unknown, maxItems: number, maxLen: number): string[] =>
  Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x.trim().slice(0, maxLen) : "")).filter(Boolean).slice(0, maxItems) : [];

export function isHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** Only https links are stored for post thumbnails and permalinks; they end up in the dashboard. */
const httpsOrNull = (v: string | null): string | null => (v && /^https:\/\//i.test(v) && isHttpUrl(v) ? v : null);

/**
 * Validate an automation coming from the dashboard. The limits are Meta's:
 * button titles 20 characters, button-template text 640 characters.
 */
export function validateRule(input: unknown): { ok: true; rule: RuleInput } | { ok: false; errors: FieldErrors } {
  const o = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const errors: FieldErrors = {};

  const name = text(o.name, 80) ?? "";
  if (!name) errors.name = "Give this automation a name.";

  const match_mode = MATCH.includes(o.match_mode as MatchMode) ? (o.match_mode as MatchMode) : "word";
  const keywords = list(o.keywords, 20, 60);
  if (match_mode !== "any" && keywords.length === 0) errors.keywords = "Add at least one keyword, like LINK.";
  else if (match_mode !== "any" && keywords.some((k) => !normalize(k))) errors.keywords = "Use letters, numbers or emoji in each keyword. Punctuation alone can't be matched.";

  const flow = FLOWS.includes(o.flow as Flow) ? (o.flow as Flow) : "direct";
  const link_text = text(o.link_text, 640) ?? "";
  if (!link_text) errors.link_text = "Write the message that goes with the link.";
  const link_url = text(o.link_url, 1000) ?? "";
  if (!isHttpUrl(link_url)) errors.link_url = "Use a full link that starts with https://";
  // When Meta refuses the button, the link goes out in plain text, and the whole DM must
  // fit in 1000 bytes. Leave the link room for a short message.
  else if (utf8.encode(link_url).length > 900) errors.link_url = "Use a shorter link, up to about 900 characters.";
  const link_picture = o.link_picture === undefined ? true : !!o.link_picture;
  // With the page's picture the link goes as plain text, with no button. The name is kept for when it's off.
  const link_button = text(o.link_button, 20) || (link_picture ? "Open link" : "");
  if (!link_button) errors.link_button = "Name the button, up to 20 characters.";
  const track_clicks = o.track_clicks === undefined ? true : !!o.track_clicks;
  const followup = !!o.followup;
  // {link} becomes the link. A counted link is a short address on this app; allow 100
  // characters for it, or 120 with a follow-up, whose link also says who opened it.
  const counted = "x".repeat(flow === "opener" && followup ? 120 : 100);
  if (link_text && !errors.link_url && link_text.replaceAll("{link}", () => (track_clicks ? counted : link_url)).length > 640) {
    errors.link_text = "With the link filled in, this message is longer than Instagram allows (640 characters). Shorten it.";
  }

  const opener_text = text(o.opener_text, 640);
  const opener_button = text(o.opener_button, 20);
  if (flow === "opener") {
    if (!opener_text) errors.opener_text = "Write the first message people get.";
    if (!opener_button) errors.opener_button = "Name the button, up to 20 characters.";
  }

  // One more message the first time they open the link. Instagram allows it only inside the
  // conversation they opened by tapping, and the app only knows of the open through a counted link.
  const followup_text = text(o.followup_text, 1000) || null;
  if (followup) {
    if (flow !== "opener") errors.followup = "Works only with Ask first: Instagram lets you message someone again only after they tap a button.";
    else if (!track_clicks) errors.followup = "Turn on Count link opens: that's how Skedwave knows they opened the link.";
    if (!followup_text) errors.followup_text = "Write the message they get after opening the link.";
    else if (utf8.encode(followup_text).length > 1000) errors.followup_text = "Too long for Instagram. Shorten it until the count is 1000 or less. Emoji and some alphabets count as more than one.";
  }

  // Say so instead of quietly dropping replies past the limits.
  const replies = Array.isArray(o.public_replies) ? o.public_replies.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
  if (replies.length > 10) errors.public_replies = `Use up to 10 replies, one per line. There are ${replies.length}.`;
  else if (replies.some((x) => x.trim().length > 300)) errors.public_replies = "Keep each reply to 300 characters or fewer.";

  const media_id = text(o.media_id, 64) || null;
  if (media_id && !/^[0-9A-Za-z_]+$/.test(media_id)) errors.media_id = "That post ID doesn't look right.";
  // A rule that answers every comment on every post would DM everyone. Pin it to one post.
  if (match_mode === "any" && !media_id) errors.match_mode = "To answer every comment, pick one post first.";

  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    rule: {
      name,
      active: o.active === undefined ? true : !!o.active,
      media_id,
      media_permalink: media_id ? httpsOrNull(text(o.media_permalink, 500)) : null,
      media_thumb: media_id ? httpsOrNull(text(o.media_thumb, 2000)) : null,
      media_caption: media_id ? text(o.media_caption, 300) || null : null,
      match_mode,
      keywords: match_mode === "any" ? [] : keywords,
      public_replies: list(o.public_replies, 10, 300),
      flow,
      opener_text: flow === "opener" ? opener_text : null,
      opener_button: flow === "opener" ? opener_button : null,
      link_text,
      link_url,
      link_button,
      track_clicks,
      once_per_user: o.once_per_user === undefined ? true : !!o.once_per_user,
      followup,
      followup_text,
      like_comment: !!o.like_comment,
      link_picture,
    },
  };
}

/**
 * Clean a draft. Nothing is required and nothing is refused: a draft is work in progress.
 * Lines past the reply limits are kept, so saving a draft never loses what was typed;
 * Go live says what's over.
 */
export function cleanDraft(input: unknown): RuleDraft {
  const o = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const id = text(o.media_id, 64) || null;
  const media_id = id && /^[0-9A-Za-z_]+$/.test(id) ? id : null;
  return {
    name: text(o.name, 80) ?? "",
    media_id,
    media_permalink: media_id ? httpsOrNull(text(o.media_permalink, 500)) : null,
    media_thumb: media_id ? httpsOrNull(text(o.media_thumb, 2000)) : null,
    media_caption: media_id ? text(o.media_caption, 300) || null : null,
    match_mode: MATCH.includes(o.match_mode as MatchMode) ? (o.match_mode as MatchMode) : "word",
    // Room for everything the editor can hold: 20 keywords plus one still being typed, and the
    // whole reply box (5,000 characters at most).
    keywords: list(o.keywords, 30, 60),
    public_replies: list(o.public_replies, 200, 1000),
    flow: FLOWS.includes(o.flow as Flow) ? (o.flow as Flow) : "direct",
    opener_text: text(o.opener_text, 640),
    opener_button: text(o.opener_button, 20),
    link_text: text(o.link_text, 640) ?? "",
    link_url: text(o.link_url, 1000) ?? "",
    link_button: text(o.link_button, 20) ?? "",
    track_clicks: o.track_clicks === undefined ? true : !!o.track_clicks,
    once_per_user: o.once_per_user === undefined ? true : !!o.once_per_user,
    followup: !!o.followup,
    followup_text: text(o.followup_text, 1000) || null,
    like_comment: !!o.like_comment,
    link_picture: o.link_picture === undefined ? true : !!o.link_picture,
  };
}

/**
 * Would this draft, gone live, be the automation that's live now? Compared the way it would be
 * saved: a keyword list under "any comment" and the opener under "direct" are dropped, and a
 * post's picture and caption don't count (Instagram's picture links change by themselves).
 */
export function sameAsLive(d: RuleDraft, live: RuleDraft): boolean {
  const shape = (x: RuleDraft) => [
    x.name, x.media_id, x.match_mode, x.match_mode === "any" ? [] : x.keywords, x.public_replies, x.flow,
    x.flow === "opener" ? x.opener_text || null : null, x.flow === "opener" ? x.opener_button || null : null,
    x.link_text, x.link_url, x.link_button, x.track_clicks, x.once_per_user, x.followup, x.followup_text || null, x.like_comment, x.link_picture,
  ];
  return JSON.stringify(shape(d)) === JSON.stringify(shape(live));
}
