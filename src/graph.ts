import type { DiscoveredAccount, LoginMode } from "./types";

/**
 * Thin Meta Graph client. Every call returns a result object instead of throwing,
 * so callers always know whether Meta refused (and why) or the outcome is unknown.
 *
 * Two login modes:
 * - unified:   graph.facebook.com, a System User (or Page) token. Required for Meta apps
 *              created since ~late Oct 2026. When a linked Facebook Page and its token
 *              are known, DMs are tried through the Page first; if Meta refuses that route
 *              for permissions, the account object switches to POST /{ig-id}/messages
 *              with the main token and remembers the choice.
 * - instagram: graph.instagram.com, an Instagram User token (older apps only).
 */

export interface GraphCreds {
  mode: LoginMode;
  token: string;
  igId: string;
  pageId: string | null;
  pageToken: string | null;
  version: string;
  baseOverride?: string;
  /** Hears how much of Meta's hourly allowance is used, from every answer that says so. */
  onUsage?: (percent: number, detail: string) => void;
}

/**
 * How much of its hourly allowance the app has used, as Meta reports it on each answer:
 * the highest of the app-wide figures (X-App-Usage) and the per-account ones
 * (X-Business-Use-Case-Usage). At 100 Meta answers "slow down". Null when neither is there.
 */
export function usageFrom(headers: Headers): { percent: number; detail: string } | null {
  let top: number | null = null;
  const parts: string[] = [];
  const take = (o: unknown, label: string) => {
    if (!o || typeof o !== "object") return;
    for (const k of ["call_count", "total_cputime", "total_time"]) {
      const v = Number((o as Record<string, unknown>)[k]);
      if (!Number.isFinite(v)) continue;
      top = Math.max(top ?? 0, v);
      parts.push(`${label} ${k} ${v}%`);
    }
  };
  try {
    const app = headers.get("x-app-usage");
    if (app) take(JSON.parse(app), "app");
    const buc = headers.get("x-business-use-case-usage");
    if (buc) for (const list of Object.values(JSON.parse(buc) as Record<string, unknown>)) if (Array.isArray(list)) list.forEach((o) => take(o, "account"));
  } catch {
    /* a header we can't read tells us nothing */
  }
  return top === null ? null : { percent: top, detail: parts.join(", ") };
}

export type ErrorKind =
  | "throttle"   // slow down: 4, 17, 32, 613, 80002, 80006, HTTP 429
  | "blocked"    // 368, or a restriction subcode: Instagram limited the account. Stop for a long time.
  | "token"      // 190, 102: token expired or revoked. Needs reconnecting.
  | "permission" // 10, 200, 230: missing permission or "Allow access to messages" is off
  | "template"   // 100 about the template/buttons: retry as plain text
  | "thread"     // 2534001: can't open a conversation with this person
  | "recipient"  // 551, x/1545041, 10/2018108: this one person can't be reached right now
  | "window"     // 2534022 / 10 + 2018278: outside the reply window
  | "comment"    // 100/2534025: no private reply to this comment (gone, hidden, already answered), or the account can't DM at all
  | "permanent"  // anything else Meta explicitly rejected
  | "unknown";   // network error, timeout, 5xx, code 1/2: Meta may or may not have done it

export interface GraphError {
  kind: ErrorKind;
  status: number;
  code: number | null;
  subcode: number | null;
  message: string;
  /** True when the request certainly never left this Worker (the per-run subrequest cap). */
  local?: boolean;
}

export type GraphResult<T> = { ok: true; data: T } | { ok: false; error: GraphError };

const THROTTLE = new Set([4, 17, 32, 613, 80002, 80006]);
/** Subcodes that mean the account (or its business) is restricted, whatever the main code says. */
const RESTRICTED = new Set([2207050, 2207051, 2534029, 1893063]);
/** Subcodes that are about one recipient, never about the account. */
const ONE_RECIPIENT = new Set([1545041, 2018108]);

export function classify(status: number, err: { code?: number; error_subcode?: number; message?: string } | undefined): GraphError {
  const code = typeof err?.code === "number" ? err.code : null;
  const subcode = typeof err?.error_subcode === "number" ? err.error_subcode : null;
  const message = (err?.message ?? `HTTP ${status}`).slice(0, 300);
  const e = (kind: ErrorKind): GraphError => ({ kind, status, code, subcode, message });

  // Restriction subcodes ride on throttle codes (4/2207051), so check them first.
  if (code === 368 || (subcode !== null && RESTRICTED.has(subcode))) return e("blocked");
  if (status === 429 || (code !== null && THROTTLE.has(code))) return e("throttle");
  if (code === 190 || code === 102) return e("token");
  if (code === 551 || (subcode !== null && ONE_RECIPIENT.has(subcode))) return e("recipient");
  if (subcode === 2534001) return e("thread");
  if (subcode === 2534022 || subcode === 2018278) return e("window");
  if (subcode === 2534025) return e("comment");
  if (code === 10 || code === 200 || code === 230) return e("permission");
  if (code === 100 && /template|button|attachment|payload/i.test(message) && !/comment|recipient|window|expired/i.test(message)) return e("template");
  if (code === 1 || code === 2 || status >= 500 || code === null) return e("unknown");
  return e("permanent");
}

function host(c: Pick<GraphCreds, "mode" | "baseOverride">): string {
  if (c.baseOverride) return c.baseOverride.replace(/\/$/, "");
  return c.mode === "instagram" ? "https://graph.instagram.com" : "https://graph.facebook.com";
}

async function call<T>(
  c: Pick<GraphCreds, "mode" | "version" | "baseOverride" | "onUsage">,
  token: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  opts: { query?: Record<string, string>; json?: unknown; timeoutMs?: number } = {},
): Promise<GraphResult<T>> {
  const url = new URL(`${host(c)}/${c.version}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      // The token goes in a header, never the URL, so it can't end up in logs.
      headers: {
        authorization: `Bearer ${token}`,
        ...(opts.json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  } catch (err) {
    // A timeout may still have reached Meta. Only the subrequest cap is certain not to have.
    const local = /too many subrequests/i.test(String(err));
    return { ok: false, error: { kind: "unknown", status: 0, code: null, subcode: null, message: `network: ${String(err).slice(0, 200)}`, local } };
  }
  const usage = c.onUsage ? usageFrom(res.headers) : null;
  if (usage !== null) c.onUsage!(usage.percent, usage.detail);
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* empty or non-JSON body */
  }
  const err = (body as { error?: { code?: number; error_subcode?: number; message?: string } } | null)?.error;
  if (!res.ok || err) return { ok: false, error: classify(res.status, err) };
  return { ok: true, data: body as T };
}

/* -------------------------------------------------------------- messaging */

export type Recipient = { comment_id: string } | { id: string };

export interface ButtonWeb { type: "web_url"; url: string; title: string }
export interface ButtonPostback { type: "postback"; title: string; payload: string }

export type OutMessage =
  | { text: string }
  | { attachment: { type: "template"; payload: { template_type: "button"; text: string; buttons: (ButtonWeb | ButtonPostback)[] } } };

export const buttonMessage = (text: string, buttons: (ButtonWeb | ButtonPostback)[]): OutMessage => ({
  attachment: { type: "template", payload: { template_type: "button", text: text.slice(0, 640), buttons } },
});

/** Where DMs are posted: the linked Facebook Page with its Page token, or the Instagram account itself. */
export type DmRoute = "page" | "ig";

export const canUsePage = (c: GraphCreds) => c.mode === "unified" && !!c.pageId && !!c.pageToken;

/**
 * Send a DM. recipient {comment_id} is a private reply (one per comment, within 7 days);
 * recipient {id} is a normal message (only inside the 24h window after the person writes or taps).
 * Sends can take a while on Meta's side, so they get a longer timeout than reads.
 */
export function sendMessage(c: GraphCreds, recipient: Recipient, message: OutMessage, route: DmRoute = canUsePage(c) ? "page" : "ig") {
  const viaPage = route === "page" && canUsePage(c);
  return call<{ recipient_id?: string; message_id?: string }>(
    c,
    viaPage ? c.pageToken! : c.token,
    "POST",
    `${viaPage ? c.pageId : c.igId}/messages`,
    { json: { recipient, message }, timeoutMs: 25_000 },
  );
}

/** Liking comments is in the Instagram API with Facebook login only. */
export const canLike = (c: GraphCreds) => c.mode === "unified";

/** Like a comment as the account. Needs instagram_manage_engagement. Liking it twice changes nothing. */
export function likeComment(c: GraphCreds, commentId: string) {
  // Best effort and never retried: a short wait, so a slow answer doesn't hold up the next DM.
  return call<{ success?: boolean }>(c, c.token, "POST", `${c.igId}/likes`, { query: { comment_id: commentId }, timeoutMs: 8_000 });
}

/** Public reply under a comment. */
export function replyToComment(c: GraphCreds, commentId: string, text: string) {
  return call<{ id?: string }>(c, c.token, "POST", `${commentId}/replies`, { query: { message: text }, timeoutMs: 25_000 });
}

/** Turn webhooks off for this account (and its Page). Best effort, used on disconnect. */
export async function unsubscribe(c: GraphCreds) {
  const account = await call(c, c.token, "DELETE", `${c.igId}/subscribed_apps`);
  const page = canUsePage(c) ? await call(c, c.pageToken!, "DELETE", `${c.pageId}/subscribed_apps`) : null;
  return { account, page };
}

/* ----------------------------------------------------- account and media */

export interface MediaItem {
  id: string;
  children?: { data?: { id?: string }[] };
  caption?: string;
  media_type?: string;
  media_product_type?: string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  timestamp?: string;
}

export function listMedia(c: GraphCreds, limit = 24) {
  return call<{ data?: MediaItem[] }>(c, c.token, "GET", `${c.igId}/media`, {
    query: { fields: "id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,children{id}", limit: String(limit) },
  });
}

/** The ids inside a carousel post. Comment webhooks may carry one of these instead of the album id. */
export function mediaChildren(c: GraphCreds, mediaId: string) {
  return call<{ children?: { data?: { id?: string }[] } }>(c, c.token, "GET", mediaId, { query: { fields: "children{id}" } });
}

/**
 * The post a comment is on. Used when a comment webhook names no post, or one we don't know.
 * Asked while Meta waits for the webhook's answer, so it gives up quickly.
 */
export function commentMedia(c: GraphCreds, commentId: string) {
  return call<{ media?: { id?: string } }>(c, c.token, "GET", commentId, { query: { fields: "media{id}" }, timeoutMs: 5_000 });
}

export interface CommentItem {
  id: string;
  text?: string;
  timestamp?: string;
  username?: string;
  from?: { id?: string; username?: string };
  replies?: { data?: CommentItem[] };
}

/** One page of a post's comments, each with its replies. */
export function mediaComments(c: GraphCreds, mediaId: string, after?: string) {
  return call<{ data?: CommentItem[]; paging?: { cursors?: { after?: string }; next?: string } }>(c, c.token, "GET", `${mediaId}/comments`, {
    query: {
      fields: "id,text,timestamp,username,from,replies.limit(50){id,text,timestamp,username,from}",
      limit: "50",
      ...(after ? { after } : {}),
    },
  });
}

export function getProfile(c: GraphCreds) {
  return c.mode === "instagram"
    ? call<{ user_id?: string; username?: string }>(c, c.token, "GET", "me", { query: { fields: "user_id,username" } })
    : call<{ id?: string; username?: string }>(c, c.token, "GET", c.igId, { query: { fields: "id,username" } });
}

export const WEBHOOK_FIELDS = "comments,messages,messaging_postbacks";

/** Turn webhooks on for this account. Selecting fields in the dashboard alone is not enough. */
export async function subscribe(c: GraphCreds): Promise<{ account: GraphResult<unknown>; page: GraphResult<unknown> | null }> {
  const account = await call(c, c.token, "POST", `${c.igId}/subscribed_apps`, { query: { subscribed_fields: WEBHOOK_FIELDS } });
  // Also subscribe the linked Page to messages. Depending on how the app is set up, Meta
  // may deliver button taps for Page-sent DMs through it. Not verified against a live
  // account yet; best effort, and a failure here is reported, not fatal.
  const page =
    c.mode === "unified" && c.pageId && c.pageToken
      ? await call(c, c.pageToken, "POST", `${c.pageId}/subscribed_apps`, { query: { subscribed_fields: "messages,messaging_postbacks" } })
      : null;
  return { account, page };
}

export function subscribedApps(c: GraphCreds) {
  return call<{ data?: { id?: string; name?: string; subscribed_fields?: string[] }[] }>(c, c.token, "GET", `${c.igId}/subscribed_apps`);
}

/** Instagram Login tokens last 60 days and must be refreshed after they are 24h old. */
export async function refreshInstagramToken(c: GraphCreds) {
  const url = new URL(`${c.baseOverride ? host(c) : "https://graph.instagram.com"}/refresh_access_token`);
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", c.token);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: { code?: number; message?: string } } | null;
    if (!res.ok || !body?.access_token) return { ok: false as const, error: classify(res.status, body?.error) };
    return { ok: true as const, token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 60 * 86400) * 1000 };
  } catch (err) {
    return { ok: false as const, error: classify(0, { message: String(err) }) };
  }
}

/* ------------------------------------------------------------- discovery */

/** Instagram Login tokens start with "IG"; Facebook / System User / Page tokens with "EAA". */
export const modeForToken = (token: string): LoginMode => (/^IG/i.test(token.trim()) ? "instagram" : "unified");

/**
 * Work out which Instagram account(s) a token can act for. This is the single entry point
 * for connecting an account: v1 calls it with a pasted token, and a future OAuth callback
 * will call it with the token Meta hands back.
 */
export async function discover(token: string, version: string, baseOverride?: string): Promise<{ accounts: DiscoveredAccount[]; error?: string }> {
  token = token.trim();
  const mode = modeForToken(token);
  const c = { mode, version, baseOverride };

  if (mode === "instagram") {
    const me = await call<{ user_id?: string; username?: string; name?: string; profile_picture_url?: string }>(c, token, "GET", "me", {
      query: { fields: "user_id,username,name,profile_picture_url" },
    });
    if (!me.ok) return { accounts: [], error: me.error.message };
    if (!me.data.user_id || !me.data.username) return { accounts: [], error: "Meta didn't return an Instagram account for this token." };
    return {
      accounts: [{ igId: me.data.user_id, username: me.data.username, name: me.data.name ?? null, picture: me.data.profile_picture_url ?? null, mode, token, pageId: null, pageToken: null }],
    };
  }

  type Ig = { id?: string; username?: string; name?: string; profile_picture_url?: string };
  type Page = { id?: string; access_token?: string; instagram_business_account?: Ig };

  // Pages the token can see, with their linked Instagram account and the Page's own token.
  const pagesBy = new Map<string, { id: string; token: string }>();
  const accounts = new Map<string, Ig>();
  for (const edge of ["me/assigned_pages", "me/accounts"]) {
    const r = await call<{ data?: Page[] }>(c, token, "GET", edge, {
      query: { fields: "id,access_token,instagram_business_account{id,username,name,profile_picture_url}", limit: "100" },
    });
    if (!r.ok) continue;
    for (const p of r.data.data ?? []) {
      const ig = p.instagram_business_account;
      if (!ig?.id) continue;
      accounts.set(ig.id, ig);
      if (p.id && p.access_token) pagesBy.set(ig.id, { id: p.id, token: p.access_token });
    }
    if (accounts.size) break;
  }

  // System users can also be given an Instagram account directly, with no Page.
  const assigned = await call<{ data?: Ig[] }>(c, token, "GET", "me/assigned_instagram_accounts", {
    query: { fields: "id,username,name,profile_picture_url", limit: "100" },
  });
  if (assigned.ok) for (const ig of assigned.data.data ?? []) if (ig.id && !accounts.has(ig.id)) accounts.set(ig.id, ig);

  // A Page token for a single Page: ask the Page itself.
  if (!accounts.size) {
    const self = await call<Page>(c, token, "GET", "me", { query: { fields: "id,instagram_business_account{id,username,name,profile_picture_url}" } });
    const ig = self.ok ? self.data.instagram_business_account : undefined;
    if (self.ok && ig?.id && self.data.id) {
      accounts.set(ig.id, ig);
      pagesBy.set(ig.id, { id: self.data.id, token });
    }
  }

  if (!accounts.size) {
    return { accounts: [], error: assigned.ok ? "This token can't see any Instagram professional account." : assigned.error.message };
  }
  return {
    accounts: [...accounts.values()].map((ig) => ({
      igId: ig.id!,
      username: ig.username ?? ig.id!,
      name: ig.name ?? null,
      picture: ig.profile_picture_url ?? null,
      mode,
      token,
      pageId: pagesBy.get(ig.id!)?.id ?? null,
      pageToken: pagesBy.get(ig.id!)?.token ?? null,
    })),
  };
}
