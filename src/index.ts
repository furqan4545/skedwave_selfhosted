import { AccountDO } from "./account";
import { DirectoryDO } from "./directory";
import { createDeviceToken, createSession, readDeviceToken, readSession, safeEqualText, verifyMetaSignature } from "./crypto";
import { discover } from "./graph";
import { parseWebhook } from "./parse";
import { pagePreview } from "./preview";
import { BASE_CSS, deletionPage, loginPage, messagePage, privacyPage } from "./pages";
import { isHttpUrl } from "./validate";
import ADMIN_HTML from "./admin.html";
import type { Env, IngestBatch } from "./types";

export { AccountDO, DirectoryDO };

const SESSION_COOKIE = "cdm_session";
const SESSION_TTL = 30 * 24 * 60 * 60_000;
const DEVICE_COOKIE = "cdm_device";
const DEVICE_TTL = 365 * 24 * 60 * 60_000;
const MAX_WEBHOOK_BYTES = 4 * 1024 * 1024;
const MAX_API_BYTES = 64 * 1024;
const MAX_LOGIN_BYTES = 2048;
const MAX_ACCOUNTS_PER_CONNECT = 10;
const ROUTE_CACHE_MS = 60_000;

/* ------------------------------------------------------------------ helpers */

const directory = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
const account = (env: Env, igId: string) => env.ACCOUNT.get(env.ACCOUNT.idFromName(igId));

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });

function nonce(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b)).replace(/[^A-Za-z0-9]/g, "");
}

/** Every HTML page: strict CSP with a per-response nonce, no framing, no sniffing. */
function html(body: string, n: string, status = 200, extra: Record<string, string> = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${n}'`,
        `style-src 'nonce-${n}'`,
        "img-src https: data:",
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      ...extra,
    },
  });
}

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/**
 * Read a body up to a byte limit, counting as it streams, so an oversized or chunked
 * request is cut off before it fills memory. Returns null when it is too big.
 */
async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > max) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Sign-in attempts are counted per IPv4 address, or per IPv6 /64 (one customer's whole range). */
export function clientKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "") || "0").join(":") + "::/64";
}

/** Secrets the app can't run without. Names only, never values. */
function missingSecrets(env: Env): string[] {
  const missing: string[] = [];
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 16) missing.push("ADMIN_PASSWORD (at least 16 characters)");
  if (!env.ENCRYPTION_KEY || env.ENCRYPTION_KEY.length < 32) missing.push("ENCRYPTION_KEY (run: openssl rand -base64 32)");
  if (!env.META_APP_SECRET && !env.IG_APP_SECRET) missing.push("META_APP_SECRET");
  if (!env.META_VERIFY_TOKEN) missing.push("META_VERIFY_TOKEN");
  return missing;
}

async function session(req: Request, env: Env) {
  if (!env.ADMIN_PASSWORD || !env.ENCRYPTION_KEY) return null;
  try {
    return await readSession(env.ENCRYPTION_KEY, env.ADMIN_PASSWORD, cookie(req, SESSION_COOKIE));
  } catch {
    return null;
  }
}

/** Requests that change something must come from our own pages. */
function sameOrigin(req: Request, url: URL): boolean {
  const origin = req.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = req.headers.get("sec-fetch-site");
  return site === null || site === "same-origin" || site === "none";
}

/* ------------------------------------------------------------------ routing */

let routeCache: { at: number; map: Record<string, string> } | null = null;
/** Ids recently looked up and not found, so stray webhooks don't hit the directory every time. */
const unknownIds = new Map<string, number>();

async function routes(env: Env, force = false): Promise<Record<string, string>> {
  if (!force && routeCache && Date.now() - routeCache.at < ROUTE_CACHE_MS) return routeCache.map;
  const map = await directory(env).routes();
  routeCache = { at: Date.now(), map };
  return map;
}

/** Routes for these ids, refreshing once for ids that aren't known yet (an account connected in another isolate). */
async function resolve(env: Env, ids: string[]): Promise<Record<string, string>> {
  let map = await routes(env);
  const now = Date.now();
  const missing = ids.filter((id) => !map[id] && (unknownIds.get(id) ?? 0) < now);
  if (missing.length) {
    map = await routes(env, true);
    if (unknownIds.size > 1000) unknownIds.clear();
    for (const id of missing) if (!map[id]) unknownIds.set(id, now + ROUTE_CACHE_MS);
  }
  return map;
}

function forgetRoutes() {
  routeCache = null;
  unknownIds.clear();
}

/* ------------------------------------------------------------------ webhook */

async function webhookVerify(url: URL, env: Env): Promise<Response> {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token") ?? "";
  const challenge = url.searchParams.get("hub.challenge") ?? "";
  if (mode === "subscribe" && env.META_VERIFY_TOKEN && (await safeEqualText(token, env.META_VERIFY_TOKEN)) && /^[\w.-]{1,200}$/.test(challenge)) {
    return new Response(challenge, { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" } });
  }
  return new Response("Forbidden", { status: 403 });
}

async function webhookReceive(req: Request, env: Env): Promise<Response> {
  const bytes = await readCapped(req, MAX_WEBHOOK_BYTES);
  if (!bytes) return new Response("Too large", { status: 413 });
  const raw = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

  const matched = await verifyMetaSignature(raw, req.headers.get("x-hub-signature-256"), [
    { label: "meta", value: env.META_APP_SECRET },
    { label: "instagram", value: env.IG_APP_SECRET },
  ]);
  if (!matched) {
    console.warn("webhook: bad or missing signature");
    return new Response("Bad signature", { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }

  const parsed = parseWebhook(body);
  if (!parsed.size) return new Response("OK");

  // Group by Instagram account: a batch may arrive under the account id or its Page id.
  const map = await resolve(env, [...parsed.keys()]);
  const perAccount = new Map<string, IngestBatch>();
  for (const [id, batch] of parsed) {
    const igId = map[id];
    if (!igId) {
      console.warn("webhook: no connected account for entry id", id);
      continue;
    }
    const into = perAccount.get(igId) ?? { comments: [], taps: [] };
    into.comments.push(...batch.comments);
    into.taps.push(...batch.taps);
    perAccount.set(igId, into);
  }

  // Store before answering. If storing fails, Meta retries and the comment id dedups it.
  const results = await Promise.allSettled([...perAccount].map(([igId, batch]) => account(env, igId).ingest(batch)));
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length) {
    console.error("webhook: ingest failed", (failed[0] as PromiseRejectedResult).reason);
    return new Response("Try again", { status: 500 });
  }
  // A comment that may match couldn't be checked with Meta just now: have Meta send it again.
  if (results.some((r) => r.status === "fulfilled" && "retry" in r.value && r.value.retry)) {
    console.warn("webhook: a post lookup failed, asking Meta to redeliver");
    return new Response("Try again", { status: 503 });
  }
  return new Response("OK");
}

/* --------------------------------------------------------------- link click */

const PREVIEW_BOT = /facebookexternalhit|facebot|meta-externalagent|meta-externalfetcher|whatsapp|bot\b|crawler|spider|preview/i;

/** `code`: the person's own copy of the link, which can bring their follow-up. Without one it's a plain counted link. */
async function linkClick(req: Request, env: Env, igId: string, ruleId: number, code: string | null, n: string): Promise<Response> {
  const notFound = () => html(messagePage(n, "This link has expired", "The automation that sent it was removed."), n, 404);
  // Only an Instagram account id, never a linked Page id, names an account object.
  if ((await resolve(env, [igId]))[igId] !== igId) return notFound();
  const to = await account(env, igId).click(ruleId, !PREVIEW_BOT.test(req.headers.get("user-agent") ?? ""), code);
  if (!to || !isHttpUrl(to)) return notFound();
  return new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

/* -------------------------------------------------------------------- login */

async function loginSubmit(req: Request, env: Env, url: URL, n: string): Promise<Response> {
  if (!sameOrigin(req, url)) return html(loginPage(n, "Sign-in must come from this page."), n, 403);
  const client = clientKey(req.headers.get("cf-connecting-ip") ?? "unknown");
  const dir = directory(env);
  const knownDevice = await readDeviceToken(env.ENCRYPTION_KEY, cookie(req, DEVICE_COOKIE));
  // Counted before the password is even read: parallel guesses all count.
  if (!(await dir.loginAttempt(client, knownDevice))) return html(loginPage(n, "Too many tries. Wait 15 minutes, then try again."), n, 429);

  const body = await readCapped(req, MAX_LOGIN_BYTES);
  if (!body) return html(loginPage(n, "That password isn't right."), n, 413);
  const password = (new URLSearchParams(new TextDecoder().decode(body)).get("password") ?? "").slice(0, 500);
  if (!(await safeEqualText(password, env.ADMIN_PASSWORD))) return html(loginPage(n, "That password isn't right."), n, 401);
  await dir.loginSucceeded(client, knownDevice);
  const token = await createSession(env.ENCRYPTION_KEY, env.ADMIN_PASSWORD, "admin", SESSION_TTL);
  const headers = new Headers({ location: "/admin", "cache-control": "no-store" });
  headers.append("set-cookie", `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}`);
  // Only sent to the sign-in form. Lets this browser sign in while others are being refused.
  headers.append("set-cookie", `${DEVICE_COOKIE}=${await createDeviceToken(env.ENCRYPTION_KEY, DEVICE_TTL)}; Path=/login; HttpOnly; Secure; SameSite=Strict; Max-Age=${DEVICE_TTL / 1000}`);
  return new Response(null, { status: 303, headers });
}

/* ---------------------------------------------------------------------- api */

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const bytes = await readCapped(req, MAX_API_BYTES);
  if (!bytes) throw new HttpError(413, "That's too much data.");
  const text = new TextDecoder().decode(bytes);
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Couldn't read the request.");
  }
}

async function api(req: Request, env: Env, url: URL, owner: string): Promise<Response> {
  const method = req.method;
  const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"
  const dir = directory(env);

  // GET /api/accounts
  if (parts.length === 1 && parts[0] === "accounts" && method === "GET") {
    const list = await dir.list(owner);
    return json({
      accounts: list.map((a) => ({ id: a.ig_id, username: a.username, name: a.name, picture: a.picture, mode: a.mode, page_linked: !!a.page_id })),
    });
  }

  // POST /api/accounts/connect { token }
  if (parts.length === 2 && parts[0] === "accounts" && parts[1] === "connect" && method === "POST") {
    const body = await readJson(req);
    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (token.length < 20 || token.length > 2000 || /\s/.test(token)) {
      return json({ error: "Paste the whole access token. It's a long string with no spaces." }, 400);
    }
    const found = await discover(token, env.GRAPH_VERSION || "v27.0", env.GRAPH_BASE_OVERRIDE);
    if (!found.accounts.length) return json({ error: found.error ?? "Meta didn't return an Instagram account for this token." }, 400);

    const connected = [];
    for (const acc of found.accounts.slice(0, MAX_ACCOUNTS_PER_CONNECT)) {
      const claim = await dir.upsert({ igId: acc.igId, username: acc.username, name: acc.name, picture: acc.picture, pageId: acc.pageId, mode: acc.mode, owner });
      if (!claim.ok) {
        connected.push({ id: acc.igId, username: acc.username, ok: false, detail: claim.error });
        continue;
      }
      const sub = await account(env, acc.igId).connectAccount(acc, url.origin);
      connected.push({ id: acc.igId, username: acc.username, ok: true, subscribed: sub.ok, page_subscribed: sub.page ?? null, detail: sub.detail });
    }
    forgetRoutes();
    return json({ accounts: connected, skipped: Math.max(0, found.accounts.length - MAX_ACCOUNTS_PER_CONNECT) });
  }

  // GET /api/link-preview?url=  The picture and title a page shows when shared, for the editor's preview.
  if (parts.length === 1 && parts[0] === "link-preview" && method === "GET") {
    const link = url.searchParams.get("url") ?? "";
    if (!isHttpUrl(link) || link.length > 1000) return json({ image: null, title: null, found: false });
    const p = await pagePreview(link, 5_000);
    return json({ image: p?.image ?? null, title: p?.title ?? null, found: !!p });
  }

  // Everything else is /api/accounts/:id/...
  if (parts[0] !== "accounts" || !parts[1]) throw new HttpError(404, "Not found.");
  const igId = parts[1];
  const summary = /^[0-9]{1,40}$/.test(igId) ? await dir.get(igId) : null;
  if (!summary || summary.owner !== owner) throw new HttpError(404, "That account isn't connected.");
  const stub = account(env, igId);
  const rest = parts.slice(2);
  const ruleId = rest[0] === "rules" && rest[1] ? Number(rest[1]) : NaN;
  const route = `${method} ${rest.map((p, i) => (i === 1 && (rest[0] === "rules" || rest[0] === "events") ? ":id" : p)).join("/")}`;

  switch (route) {
    case "DELETE ": {
      const r = await stub.disconnect();
      await dir.remove(igId, owner);
      forgetRoutes();
      return json(r);
    }
    case "GET overview":
      await stub.setPublicUrl(url.origin);
      return json(await stub.overview());
    case "GET backlog":
      return json(await stub.backlog());
    case "GET media":
      return json(await stub.media(url.searchParams.get("refresh") === "1"));
    // ?draft=1 saves without going live; without it the automation is checked and goes live.
    case "POST rules": {
      const body = await readJson(req);
      const r = url.searchParams.get("draft") === "1" ? await stub.saveDraft(body) : await stub.saveRule(body);
      return json(r, r.ok ? 200 : 422);
    }
    case "PUT rules/:id": {
      if (!Number.isInteger(ruleId)) break;
      const body = await readJson(req);
      const r = url.searchParams.get("draft") === "1" ? await stub.saveDraft(body, ruleId) : await stub.saveRule(body, ruleId);
      return json(r, r.ok ? 200 : 422);
    }
    case "DELETE rules/:id/draft":
      if (!Number.isInteger(ruleId)) break;
      return json(await stub.discardDraft(ruleId));
    case "PATCH rules/:id": {
      if (!Number.isInteger(ruleId)) break;
      const body = await readJson(req);
      if (typeof body.active !== "boolean") throw new HttpError(400, "Say whether the automation is on or off.");
      const r = await stub.setRuleActive(ruleId, body.active);
      return json(r, r.ok ? 200 : 409);
    }
    case "DELETE rules/:id":
      if (!Number.isInteger(ruleId)) break;
      return json(await stub.deleteRule(ruleId));
    case "POST test": {
      const body = await readJson(req);
      const mediaId = typeof body.media_id === "string" && /^[0-9A-Za-z_]{1,64}$/.test(body.media_id) ? body.media_id : null;
      return json(await stub.testMatch(String(body.text ?? ""), mediaId));
    }
    // { media_id, send, contains? }  Comments on that post you replied to by hand. send: true queues their DMs.
    case "POST replied": {
      const body = await readJson(req);
      const mediaId = typeof body.media_id === "string" && /^[0-9A-Za-z_]{1,64}$/.test(body.media_id) ? body.media_id : null;
      if (!mediaId) throw new HttpError(400, "Pick a post.");
      const contains = typeof body.contains === "string" ? body.contains.slice(0, 100) : null;
      const r = await stub.answerReplied(mediaId, body.send === true, contains);
      return json(r, r.ok ? 200 : 422);
    }
    case "POST resubscribe":
      return json(await stub.resubscribe());
    case "POST resume":
      return json(await stub.resume());
    case "POST health":
      return json({ health: await stub.checkHealth() });
    case "POST events/:id/retry": {
      const cid = rest[1];
      if (!/^[0-9A-Za-z_]{1,64}$/.test(cid ?? "")) break;
      return json(await stub.retry(cid));
    }
  }
  throw new HttpError(404, "Not found.");
}

/* ------------------------------------------------------------------- worker */

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const n = nonce();

    try {
      if (path === "/webhook") {
        if (req.method === "GET") return webhookVerify(url, env);
        if (req.method === "POST") return webhookReceive(req, env);
        return new Response("Method not allowed", { status: 405 });
      }

      const link = /^\/l\/([0-9]{1,40})\/([0-9]{1,16})(?:\/([A-Za-z0-9_-]{12}))?$/.exec(path);
      if (link && req.method === "GET") return linkClick(req, env, link[1], Number(link[2]), link[3] ?? null, n);

      if (path === "/privacy") return html(privacyPage(n, env), n);
      if (path === "/data-deletion") return html(deletionPage(n, env), n);
      if (path === "/favicon.ico") return new Response(null, { status: 204 });
      if (path === "/") return Response.redirect(`${url.origin}/admin`, 302);

      const missing = missingSecrets(env);
      if (missing.length && (path === "/login" || path === "/admin" || path.startsWith("/api/"))) {
        return path.startsWith("/api/")
          ? json({ error: "The app isn't set up yet." }, 503)
          : html(messagePage(n, "Finish setup", "Add these secrets with wrangler secret put, then reload:", missing), n, 503);
      }

      if (path === "/login") {
        if (req.method === "POST") return loginSubmit(req, env, url, n);
        if (await session(req, env)) return Response.redirect(`${url.origin}/admin`, 303);
        return html(loginPage(n), n);
      }

      if (path === "/logout" && req.method === "POST") {
        // Another site can't sign you out either.
        if (!sameOrigin(req, url)) return html(messagePage(n, "Sign out from the dashboard", "This request didn't come from this site."), n, 403);
        return new Response(null, {
          status: 303,
          headers: { location: "/login", "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` },
        });
      }

      const s = await session(req, env);

      if (path === "/admin") {
        if (!s) return Response.redirect(`${url.origin}/login`, 302);
        return html(ADMIN_HTML.replace("/*{{BASE_CSS}}*/", () => BASE_CSS).replaceAll("{{NONCE}}", n), n);
      }

      if (path.startsWith("/api/")) {
        if (!s) return json({ error: "Your session ended. Sign in again." }, 401);
        if (req.method !== "GET" && (req.headers.get("x-cdm") !== "1" || !sameOrigin(req, url))) {
          return json({ error: "Request blocked." }, 403);
        }
        try {
          return await api(req, env, url, s.sub);
        } catch (err) {
          if (err instanceof HttpError) return json({ error: err.message }, err.status);
          throw err;
        }
      }

      return html(messagePage(n, "Page not found", "There's nothing at this address."), n, 404);
    } catch (err) {
      console.error("unhandled", err);
      return path.startsWith("/api/") ? json({ error: "Something went wrong on the server. Try again." }, 500) : new Response("Server error", { status: 500 });
    }
  },

  /** Every 5 minutes: recover interrupted sends; once a day each account also checks its token and subscription. */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    const list = await directory(env).list();
    for (const a of list) {
      ctx.waitUntil(account(env, a.ig_id).tick().catch((err) => console.error("tick failed", a.ig_id, err)));
    }
  },
} satisfies ExportedHandler<Env>;
