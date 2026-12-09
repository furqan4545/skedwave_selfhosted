import { SELF } from "cloudflare:test";
import { vi } from "vitest";

export const ORIGIN = "https://example.com";
export const APP_SECRET = "test-app-secret";

export async function sign(secret: string, body: Uint8Array | string): Promise<string> {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  return "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface GraphCall {
  host: string;
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  auth: string | null;
}
type Reply = { status?: number; body: unknown; headers?: Record<string, string> };

/**
 * A fake Meta Graph API. Answers like Meta does for one Instagram account linked to a
 * Facebook Page. `override` can answer any call differently (return undefined to fall through).
 */
export function fakeGraph(
  opts: { igId: string; pageId?: string | null; username?: string; pages?: Record<string, string | { status?: number; body: string; type?: string; location?: string }> },
  override?: (c: GraphCall) => Reply | undefined,
) {
  const { igId, username = "brand" } = opts;
  const pageId = opts.pageId === undefined ? `PAGE${igId}` : opts.pageId;
  const calls: GraphCall[] = [];
  /** Web pages fetched (for their picture), by address. */
  const pageFetches: string[] = [];
  let n = 0;
  const defaults = (c: GraphCall): Reply => {
    if (c.path === "/me/assigned_pages" || c.path === "/me/accounts") {
      return { body: { data: pageId ? [{ id: pageId, access_token: "PAGE-TOKEN", instagram_business_account: { id: igId, username, name: "Brand", profile_picture_url: "https://cdn.example/p.jpg" } }] : [] } };
    }
    if (c.path === "/me/assigned_instagram_accounts") return { body: { data: pageId ? [] : [{ id: igId, username }] } };
    if (c.method === "POST" && c.path.endsWith("/subscribed_apps")) return { body: { success: true } };
    if (c.path === `/${igId}/subscribed_apps`) return { body: { data: [{ id: "APP1", name: "Skedwave", subscribed_fields: ["comments", "messages"] }] } };
    if (c.method === "POST" && c.path.endsWith("/messages")) return { body: { recipient_id: "R", message_id: `mid.${++n}` } };
    if (c.method === "POST" && c.path.endsWith("/replies")) return { body: { id: `reply${++n}` } };
    if (c.method === "POST" && c.path === `/${igId}/likes`) return { body: { success: true } };
    if (c.path === `/${igId}/media`) {
      return { body: { data: [{ id: "M1", caption: "My reel", media_product_type: "REELS", thumbnail_url: "https://cdn.example/t.jpg", permalink: "https://www.instagram.com/reel/x", timestamp: "2026-12-01T00:00:00+0000" }] } };
    }
    if (c.path === `/${igId}`) return { body: { id: igId, username } };
    return { status: 400, body: { error: { code: 100, message: `unmocked ${c.method} ${c.path}` } } };
  };
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const page = opts.pages?.[url.toString()];
    if (page !== undefined) {
      pageFetches.push(url.toString());
      const p = typeof page === "string" ? { body: page } : page;
      const headers: Record<string, string> = { "content-type": p.type ?? "text/html; charset=utf-8" };
      if (p.location) headers.location = p.location;
      return new Response(p.body, { status: p.status ?? 200, headers });
    }
    if (!/^graph\.(facebook|instagram)\.com$/.test(url.hostname)) throw new Error(`unexpected fetch to ${url.hostname}`);
    const headers = new Headers(init?.headers);
    const c: GraphCall = {
      host: url.hostname,
      method: init?.method ?? "GET",
      path: url.pathname.replace(/^\/v\d+\.\d+/, ""),
      query: url.searchParams,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      auth: headers.get("authorization"),
    };
    calls.push(c);
    const r = override?.(c) ?? defaults(c);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json", ...r.headers } });
  });
  return {
    calls,
    pageFetches,
    spy,
    sends: () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/messages")),
    replies: () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/replies")),
    likes: () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/likes")),
  };
}

export async function login(password = "correct horse battery", ip = "203.0.113.9"): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/login`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
    body: "password=" + encodeURIComponent(password),
    redirect: "manual",
  });
}

export async function session(): Promise<string> {
  const res = await login();
  const cookie = res.headers.get("set-cookie");
  if (res.status !== 303 || !cookie) throw new Error(`login failed: ${res.status}`);
  return cookie.split(";")[0];
}

export async function api(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await SELF.fetch(`${ORIGIN}/api${path}`, {
    method,
    headers: { cookie, origin: ORIGIN, "x-cdm": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

export async function postWebhook(body: unknown, secret = APP_SECRET): Promise<Response> {
  const raw = JSON.stringify(body);
  return SELF.fetch(`${ORIGIN}/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": await sign(secret, raw) },
    body: raw,
  });
}

export const commentHook = (igId: string, c: { id: string; text: string; from: string; username?: string; media?: string }) => ({
  object: "instagram",
  entry: [{ id: igId, time: 1, changes: [{ field: "comments", value: { id: c.id, text: c.text, from: { id: c.from, username: c.username ?? "fan" }, media: { id: c.media ?? "M1", media_product_type: "REELS" } } }] }],
});

export const tapHook = (igId: string, t: { mid: string; from: string; payload: string }) => ({
  object: "instagram",
  entry: [{ id: igId, time: 2, messaging: [{ sender: { id: t.from }, recipient: { id: igId }, timestamp: 2, postback: { mid: t.mid, payload: t.payload, title: "Send me the link" } }] }],
});

export const RULE = {
  name: "Free guide",
  keywords: ["link"],
  link_text: "Here's the guide",
  link_url: "https://example.org/guide",
  link_button: "Open the guide",
  public_replies: ["Sent! Check your DMs"],
  // The button message. Tests of the plain link with Instagram's picture turn this on.
  link_picture: false,
};
