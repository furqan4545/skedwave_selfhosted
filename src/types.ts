import type { AccountDO } from "./account";
import type { DirectoryDO } from "./directory";

export interface Env {
  ACCOUNT: DurableObjectNamespace<AccountDO>;
  DIRECTORY: DurableObjectNamespace<DirectoryDO>;

  /* Secrets (wrangler secret put …) */
  META_APP_SECRET: string;    // App settings > Basic > App secret. Signs webhooks for Unified Login apps.
  IG_APP_SECRET?: string;     // Older "Instagram Login" apps: the Instagram app secret. Also accepted for signatures.
  META_VERIFY_TOKEN: string;  // Any random string; paste the same value into the Meta webhook settings.
  ADMIN_PASSWORD: string;     // Password for the dashboard.
  ENCRYPTION_KEY: string;     // Random 32+ byte secret. Encrypts tokens at rest and signs sessions.

  /* Vars (wrangler.jsonc) */
  META_APP_ID?: string;       // Lets the health check confirm *this* app is the one subscribed.
  GRAPH_VERSION?: string;     // e.g. v27.0
  COMMENT_DELAY_SECONDS?: string; // How long after a comment its first DM goes out (default 15), so the reply doesn't look instant. 0 sends at once.
  DM_MIN_GAP_SECONDS?: string; // Seconds between any two messages (first DMs, tap links, follow-ups). Default 20, so a queue never goes out in one burst. 0 turns it off.
  DM_PER_HOUR?: string;       // First DMs (private replies) per hour, per account. Meta allows 750. Tap links don't count.
  PUBLIC_REPLIES_PER_HOUR?: string;
  PUBLIC_REPLIES_PER_DAY?: string;
  LIKES_PER_HOUR?: string;     // Comment likes, per account. Meta locks likes for an hour past 50 in 5 seconds.
  LIKES_PER_DAY?: string;
  OWNER_NAME?: string;        // Shown on the privacy page Meta requires.
  CONTACT_EMAIL?: string;     // Shown on the privacy page Meta requires.
  GRAPH_BASE_OVERRIDE?: string; // Tests only: send Graph calls somewhere else.
}

/** Which Meta login the token came from. Decides the Graph host and token type. */
export type LoginMode = "unified" | "instagram";

export type MatchMode = "word" | "contains" | "exact" | "any";
export type Flow = "direct" | "opener";

export interface Rule {
  id: number;
  name: string;
  active: boolean;
  media_id: string | null;      // null = any post or Reel
  media_permalink: string | null;
  media_thumb: string | null;
  media_caption: string | null;
  /** Other ids that mean the same post: a carousel's slides. Filled in by the server, not the editor. */
  media_alt_ids: string[];
  match_mode: MatchMode;
  keywords: string[];
  public_replies: string[];     // one picked at random; empty = no public reply
  flow: Flow;
  opener_text: string | null;   // flow=opener: first DM text
  opener_button: string | null; // flow=opener: button that opens the 24h window
  link_text: string;
  link_url: string;
  link_button: string;
  track_clicks: boolean;
  once_per_user: boolean;
  /** flow=opener with track_clicks: one more message the first time they open the link. */
  followup: boolean;
  followup_text: string | null; // kept while the switch is off, so turning it back on loses nothing
  /** Like the comment once the DM has gone out. Facebook login only; not comments from private accounts. */
  like_comment: boolean;
  /** Send the link as plain text, so Instagram shows the page's picture and title under it, like a link sent from the app. Off: a message with a button. */
  link_picture: boolean;
  /** False for an automation saved only as a draft: it has never gone live and can't be turned on until it does. */
  published?: boolean;
  /** Edits saved as a draft of a live automation. The live version keeps answering until Go live. */
  draft?: RuleDraft | null;
  created_at: number;
  updated_at: number;
}

export type RuleInput = Omit<Rule, "id" | "created_at" | "updated_at" | "media_alt_ids" | "published" | "draft">;

/** What the editor holds while it's a draft: every field cleaned and capped, none required. */
export type RuleDraft = Omit<RuleInput, "active">;

export type JobStatus = "queued" | "sending" | "sent" | "skipped" | "failed";

/** A comment from a webhook, normalized across Meta's payload shapes. */
export interface IncomingComment {
  accountId: string;     // entry[].id: the Instagram account the webhook is about
  commentId: string;
  text: string;
  fromId: string;
  fromUsername?: string;
  selfScopedId?: string; // present when the account commented on its own media
  mediaId?: string;
  originalMediaId?: string; // set on comments under an ad made from a post: the post's id
  parentId?: string;
}

/** A button tap (postback or quick reply) from a messaging webhook. */
export interface IncomingTap {
  accountId: string;
  senderId: string;
  payload: string;
  mid: string;
  title?: string;
}

export interface IngestBatch {
  comments: IncomingComment[];
  taps: IncomingTap[];
}

/** Result of asking Meta who a token belongs to. Same shape for every login mode. */
export interface DiscoveredAccount {
  igId: string;
  username: string;
  name: string | null;
  picture: string | null;
  mode: LoginMode;
  token: string;
  pageId: string | null;
  pageToken: string | null;
}

export interface Limits {
  dmPerHour: number;
  publicPerHour: number;
  publicPerDay: number;
  likesPerHour: number;
  likesPerDay: number;
  dmGapMs: number;
  commentDelayMs: number;
}

export function limitsFrom(env: Env): Limits {
  const n = (v: string | undefined, d: number) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? Math.floor(x) : d;
  };
  return {
    dmPerHour: n(env.DM_PER_HOUR, 750),
    publicPerHour: n(env.PUBLIC_REPLIES_PER_HOUR, 15),
    publicPerDay: n(env.PUBLIC_REPLIES_PER_DAY, 100),
    likesPerHour: n(env.LIKES_PER_HOUR, 100),
    likesPerDay: n(env.LIKES_PER_DAY, 1000),
    dmGapMs: (Number.isFinite(Number(env.DM_MIN_GAP_SECONDS)) && env.DM_MIN_GAP_SECONDS !== undefined && env.DM_MIN_GAP_SECONDS !== "" ? Math.max(0, Number(env.DM_MIN_GAP_SECONDS)) : 20) * 1000,
    commentDelayMs: (env.COMMENT_DELAY_SECONDS !== undefined && env.COMMENT_DELAY_SECONDS !== "" && Number.isFinite(Number(env.COMMENT_DELAY_SECONDS)) ? Math.max(0, Number(env.COMMENT_DELAY_SECONDS)) : 15) * 1000,
  };
}
