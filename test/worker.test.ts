import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, commentHook, fakeGraph, login, ORIGIN, postWebhook, RULE, session, tapHook } from "./helpers";

const TOKEN = "EAA" + "x".repeat(60);
const stubFor = (igId: string) => env.ACCOUNT.get(env.ACCOUNT.idFromName(igId));

/** Connect an account and add an automation, the way the dashboard does. */
async function setup(igId: string, rule: Record<string, unknown> = RULE, graphOverride?: Parameters<typeof fakeGraph>[1], pages?: Parameters<typeof fakeGraph>[0]["pages"]) {
  const g = fakeGraph({ igId, pages }, graphOverride);
  const cookie = await session();
  const connect = await api(cookie, "POST", "/accounts/connect", { token: TOKEN });
  expect(connect.status).toBe(200);
  const saved = await api(cookie, "POST", `/accounts/${igId}/rules`, rule);
  expect(saved.status).toBe(200);
  return { g, cookie, ruleId: saved.data.id as number };
}

/** Let the account's alarm drain the queue. */
async function drain(igId: string) {
  await runDurableObjectAlarm(stubFor(igId));
}

afterEach(() => vi.restoreAllMocks());

describe("webhook endpoint", () => {
  it("answers Meta's verification handshake only with the right token", async () => {
    const ok = await SELF.fetch(`${ORIGIN}/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=1158201444`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("1158201444");
    const bad = await SELF.fetch(`${ORIGIN}/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`);
    expect(bad.status).toBe(403);
  });

  it("rejects bodies that Meta didn't sign", async () => {
    const res = await SELF.fetch(`${ORIGIN}/webhook`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect((await postWebhook({ entry: [] }, "wrong-secret")).status).toBe(401);
  });

  it("acknowledges updates for accounts it doesn't know without retrying forever", async () => {
    fakeGraph({ igId: "IG-unknown" });
    const res = await postWebhook(commentHook("999999", { id: "C1", text: "link", from: "U1" }));
    expect(res.status).toBe(200);
  });
});

describe("sign-in and API protection", () => {
  it("keeps the dashboard and API behind a password", async () => {
    expect((await SELF.fetch(`${ORIGIN}/api/accounts`)).status).toBe(401);
    const admin = await SELF.fetch(`${ORIGIN}/admin`, { redirect: "manual" });
    expect(admin.status).toBe(302);
    expect(admin.headers.get("location")).toBe(`${ORIGIN}/login`);
    expect((await login("wrong password")).status).toBe(401);
    const cookie = await session();
    const page = await SELF.fetch(`${ORIGIN}/admin`, { headers: { cookie } });
    expect(page.status).toBe(200);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9]+'/);
    expect(csp).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).not.toContain("{{NONCE}}");
    expect(html).not.toContain("{{BASE_CSS}}");
  });

  it("refuses API writes without the app header or from another site", async () => {
    const cookie = await session();
    const noHeader = await SELF.fetch(`${ORIGIN}/api/accounts/connect`, { method: "POST", headers: { cookie, origin: ORIGIN }, body: "{}" });
    expect(noHeader.status).toBe(403);
    const crossSite = await SELF.fetch(`${ORIGIN}/api/accounts/connect`, { method: "POST", headers: { cookie, origin: "https://evil.example", "x-cdm": "1" }, body: "{}" });
    expect(crossSite.status).toBe(403);
  });

  it("slows down password guessing", async () => {
    const ip = "198.51.100.7";
    for (let i = 0; i < 10; i++) expect((await login("guess " + i, ip)).status).toBe(401);
    expect((await login(undefined, ip)).status).toBe(429);
  });

  it("limits guessing from many addresses together, with one small row per client", async () => {
    // A separate directory object, so this test's limits can't leak into the others.
    const dir = env.DIRECTORY.get(env.DIRECTORY.idFromName("login-limits-test"));
    for (let i = 0; i < 50; i++) expect(await dir.loginAttempt(`198.51.100.${i}`)).toBe(true);
    expect(await dir.loginAttempt("203.0.113.200")).toBe(false); // everyone together is over the limit
    const rows = await runInDurableObject(dir, (_o: unknown, state: DurableObjectState) =>
      state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM login_attempts`).one().n,
    );
    expect(rows).toBe(51); // 50 clients plus the overall counter, not one row per attempt
    // Blocked attempts are refused from memory: nothing more is written.
    const before = await runInDurableObject(dir, (_o: unknown, state: DurableObjectState) =>
      state.storage.sql.exec<{ n: number }>(`SELECT n FROM login_attempts WHERE client = '*'`).one().n,
    );
    for (let i = 0; i < 20; i++) await dir.loginAttempt(`192.0.2.${i}`);
    const after = await runInDurableObject(dir, (_o: unknown, state: DurableObjectState) =>
      state.storage.sql.exec<{ n: number }>(`SELECT n FROM login_attempts WHERE client = '*'`).one().n,
    );
    expect(after).toBe(before);
  });

  it("lets a browser that signed in before keep trying while others use up the overall limit", async () => {
    const dir = env.DIRECTORY.get(env.DIRECTORY.idFromName("login-known-device-test"));
    for (let i = 0; i < 51; i++) await dir.loginAttempt(`198.51.100.${i}`);
    expect(await dir.loginAttempt("203.0.113.50")).toBe(false);
    // Known device: not held by everyone's limit, still held by its own.
    for (let i = 0; i < 10; i++) expect(await dir.loginAttempt("203.0.113.50", true)).toBe(true);
    expect(await dir.loginAttempt("203.0.113.50", true)).toBe(false);
  });

  it("marks the browser as known on sign-in, only for the sign-in form", async () => {
    const res = await login(undefined, "203.0.113.77");
    expect(res.status).toBe(303);
    const device = res.headers.getSetCookie().find((c) => c.startsWith("cdm_device="));
    expect(device).toMatch(/; Path=\/login; HttpOnly; Secure; SameSite=Strict/);
  });
});

describe("comment to DM", () => {
  it("connects an account and turns its webhooks on", async () => {
    const { g } = await setup("1001");
    const subs = g.calls.filter((c) => c.method === "POST" && c.path.endsWith("/subscribed_apps"));
    expect(subs.map((c) => c.path).sort()).toEqual(["/1001/subscribed_apps", "/PAGE1001/subscribed_apps"]);
    expect(subs.find((c) => c.path === "/1001/subscribed_apps")!.query.get("subscribed_fields")).toBe("comments,messages,messaging_postbacks");
    // Tokens travel in a header, never in the URL.
    expect(g.calls.every((c) => !c.query.has("access_token"))).toBe(true);
  });

  it("sends one DM with a link button and a public reply, through the linked Page", async () => {
    const { g, cookie, ruleId } = await setup("1002");
    expect((await postWebhook(commentHook("1002", { id: "C1", text: "LINK please!", from: "U1" }))).status).toBe(200);
    await drain("1002");

    const sends = g.sends();
    expect(sends).toHaveLength(1);
    expect(sends[0].path).toBe("/PAGE1002/messages");
    expect(sends[0].auth).toBe("Bearer PAGE-TOKEN");
    expect(sends[0].body.recipient).toEqual({ comment_id: "C1" });
    expect(sends[0].body.message.attachment.payload.buttons).toEqual([
      { type: "web_url", url: `${ORIGIN}/l/1002/${ruleId}`, title: "Open the guide" },
    ]);
    expect(g.replies().map((c) => [c.path, c.query.get("message")])).toEqual([["/C1/replies", "Sent! Check your DMs"]]);

    const ov = (await api(cookie, "GET", "/accounts/1002/overview")).data;
    expect(ov.rules[0].stats).toMatchObject({ matched: 1, dms: 1, links: 1 });
    expect(ov.activity[0]).toMatchObject({ id: "C1", status: "sent", public_status: "sent" });
  });

  it("never sends twice for a redelivered comment, a repeat commenter or our own replies", async () => {
    const { g, cookie } = await setup("1003");
    const hook = commentHook("1003", { id: "C1", text: "link", from: "U1" });
    await postWebhook(hook);
    await drain("1003");
    await api(cookie, "GET", "/accounts/1003/overview"); // the dashboard is open, so ignored comments are logged too
    await postWebhook(hook); // Meta retries
    await postWebhook(commentHook("1003", { id: "C2", text: "link again", from: "U1" })); // same person
    await postWebhook(commentHook("1003", { id: "C3", text: "link", from: "1003", username: "brand" })); // our own comment
    // Our public reply ("reply2" in the fake) comes back as a comment webhook, under a scoped id.
    await postWebhook(commentHook("1003", { id: "reply2", text: "link", from: "SCOPED-ID", username: "someone" }));
    await drain("1003");

    expect(g.sends()).toHaveLength(1);
    const ov = (await api(cookie, "GET", "/accounts/1003/overview")).data;
    const byId = Object.fromEntries(ov.activity.map((a: any) => [a.id, a.status]));
    expect(byId).toMatchObject({ C1: "sent", C2: "skipped" });
    expect(byId.C3).toBeUndefined();
    expect(byId.reply2).toBeUndefined();
    expect(ov.webhooks.some((w: any) => /own comment/i.test(w.outcome))).toBe(true);
  });

  it("ignores comments that match nothing, and stores them only while the dashboard is open", async () => {
    const { g, cookie } = await setup("1004");
    // Nobody watching: kept in memory for the dashboard, but no rows are written for it.
    await postWebhook(commentHook("1004", { id: "C0", text: "first!", from: "U0" }));
    const stored = await runInDurableObject(stubFor("1004"), (_o, state: DurableObjectState) =>
      state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM hooklog`).one().n,
    );
    expect(stored).toBe(0);
    let ov = (await api(cookie, "GET", "/accounts/1004/overview")).data;
    expect(ov.webhooks).toEqual([expect.objectContaining({ kind: "comment", text: "first!", outcome: "No keyword matched." })]);
    expect(ov.status.last_comment_at).toBeTypeOf("number");
    // The dashboard just polled, so the next one shows up in Recent webhooks for setup checks.
    await postWebhook(commentHook("1004", { id: "C1", text: "nice video", from: "U1" }));
    await drain("1004");
    expect(g.sends()).toHaveLength(0);
    ov = (await api(cookie, "GET", "/accounts/1004/overview")).data;
    expect(ov.webhooks[0]).toMatchObject({ kind: "comment", outcome: "No keyword matched." });
  });

  it("falls back to plain text when Meta refuses the button", async () => {
    let first = true;
    const { g, cookie, ruleId } = await setup("1005", RULE, (c) => {
      if (c.method === "POST" && c.path.endsWith("/messages") && first) {
        first = false;
        return { status: 400, body: { error: { code: 100, message: "(#100) Invalid button template payload" } } };
      }
      return undefined;
    });
    await postWebhook(commentHook("1005", { id: "C1", text: "link", from: "U1" }));
    await drain("1005");
    const sends = g.sends();
    expect(sends).toHaveLength(2);
    // The plain-text version carries the tracked link too.
    expect(sends[1].body.message).toEqual({ text: `Here's the guide\n\n${ORIGIN}/l/1005/${ruleId}` });
    const ov = (await api(cookie, "GET", "/accounts/1005/overview")).data;
    expect(ov.activity[0]).toMatchObject({ status: "sent", detail: expect.stringMatching(/plain text/) });
  });

  it("pauses when Meta says slow down, keeps the comment, and resumes on request", async () => {
    let throttled = true;
    const { g, cookie } = await setup("1006", RULE, (c) =>
      throttled && c.method === "POST" && c.path.endsWith("/messages") ? { status: 400, body: { error: { code: 613, message: "Calls to this api have exceeded the rate limit." } } } : undefined,
    );
    await postWebhook(commentHook("1006", { id: "C1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1006", { id: "C2", text: "link", from: "U2" }));
    await drain("1006");
    expect(g.sends()).toHaveLength(1); // stopped after the first refusal
    let ov = (await api(cookie, "GET", "/accounts/1006/overview")).data;
    expect(ov.status.pause_kind).toBe("throttle");
    expect(ov.status.paused_until).toBeGreaterThan(Date.now() + 10 * 60_000);
    expect(ov.activity.every((a: any) => a.status === "queued")).toBe(true);

    throttled = false;
    expect((await api(cookie, "POST", "/accounts/1006/resume")).status).toBe(200);
    await drain("1006");
    ov = (await api(cookie, "GET", "/accounts/1006/overview")).data;
    expect(ov.activity.map((a: any) => a.status)).toEqual(["sent", "sent"]);
    expect(ov.status.paused_until).toBeNull();
  });

  it("stops everything for a day when Instagram flags spam", async () => {
    const { cookie } = await setup("1007", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages") ? { status: 400, body: { error: { code: 368, message: "Temporarily blocked for policies violations" } } } : undefined,
    );
    await postWebhook(commentHook("1007", { id: "C1", text: "link", from: "U1" }));
    await drain("1007");
    const ov = (await api(cookie, "GET", "/accounts/1007/overview")).data;
    expect(ov.status.pause_kind).toBe("blocked");
    expect(ov.status.paused_until).toBeGreaterThan(Date.now() + 23 * 3600_000);
  });

  it("a single comment Instagram won't take a DM for fails on its own, without a pause", async () => {
    let n = 0;
    const { g, cookie } = await setup("1130", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages") && n++ === 0
        ? { status: 400, body: { error: { code: 100, error_subcode: 2534025, message: "(#100) The comment is invalid for a private reply" } } }
        : undefined,
    );
    await postWebhook(commentHook("1130", { id: "C1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1130", { id: "C2", text: "link", from: "U2" }));
    await drain("1130");
    expect(g.sends()).toHaveLength(2);
    const ov = (await api(cookie, "GET", "/accounts/1130/overview")).data;
    expect(ov.status.pause_kind).toBeNull();
    const byId = Object.fromEntries(ov.activity.map((a: any) => [a.id, a]));
    expect(byId.C1).toMatchObject({ status: "failed", detail: expect.stringMatching(/^Instagram wouldn't take a DM for this comment/) });
    expect(byId.C2.status).toBe("sent");
  });

  it("pauses when Instagram refuses DMs for three comments in a row, keeps them, and tries one at a time", async () => {
    let refusing = true;
    const { g, cookie } = await setup("1131", RULE, (c) =>
      refusing && c.method === "POST" && c.path.endsWith("/messages")
        ? { status: 400, body: { error: { code: 100, error_subcode: 2534025, message: "(#100) The comment is invalid for a private reply" } } }
        : undefined,
    );
    const stub = stubFor("1131");
    // The pause has passed: and so has the gap between DMs that slow mode keeps.
    const endPause = () =>
      runInDurableObject(stub, (o: any, state: DurableObjectState) => {
        state.storage.sql.exec(`DELETE FROM kv WHERE key IN ('paused_until', 'pause_kind', 'pause_reason')`);
        state.storage.sql.exec(`UPDATE events SET next_at = 0 WHERE status = 'queued'`);
        state.storage.sql.exec(`UPDATE sends SET created_at = created_at - 31 * 60000`);
        o.slotFreeAt = 0;
      });
    const kv = (key: string) =>
      runInDurableObject(stub, (_o: unknown, state: DurableObjectState) =>
        state.storage.sql.exec<{ value: string }>(`SELECT value FROM kv WHERE key = ?`, key).toArray()[0]?.value ?? null,
      );
    for (const id of ["C1", "C2", "C3", "C4"]) await postWebhook(commentHook("1131", { id, text: "link", from: `U-${id}` }));
    await drain("1131");

    // Three refusals in a row: paused 30 min, and nothing is given up on.
    expect(g.sends()).toHaveLength(3);
    let ov = (await api(cookie, "GET", "/accounts/1131/overview")).data;
    expect(ov.status.pause_kind).toBe("dm_block");
    expect(ov.status.pause_reason).toMatch(/Account status/);
    expect(ov.status.paused_until).toBeGreaterThan(Date.now() + 29 * 60_000);
    expect(ov.status.paused_until).toBeLessThan(Date.now() + 31 * 60_000);
    expect(ov.activity.every((a: any) => a.status === "queued")).toBe(true);
    expect(ov.rules[0].stats.failed).toBe(0);

    // Still refused after the pause: one try only, then a longer pause.
    await endPause();
    await drain("1131");
    expect(g.sends()).toHaveLength(4);
    ov = (await api(cookie, "GET", "/accounts/1131/overview")).data;
    expect(ov.status.pause_kind).toBe("dm_block");
    expect(ov.status.paused_until).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(ov.activity.every((a: any) => a.status === "queued")).toBe(true);

    // The limit is lifted: the next try goes out, the block is over. These comments are new,
    // so they don't wait for the slow lane: they all go now.
    refusing = false;
    await endPause();
    await drain("1131");
    expect(g.sends()).toHaveLength(8);
    ov = (await api(cookie, "GET", "/accounts/1131/overview")).data;
    expect(ov.status.pause_kind).toBeNull();
    expect(ov.activity.every((a: any) => a.status === "sent")).toBe(true);
    expect(await kv("dm_block_ms")).toBeNull();
    expect(Number(await kv("gentle_until"))).toBeGreaterThan(Date.now() + 23 * 3600_000);
  });

  it("spots the block when the Page route is refused before the account route", async () => {
    const { g, cookie } = await setup("1132", RULE, (c) => {
      if (c.method === "POST" && c.path === "/PAGE1132/messages") return { status: 403, body: { error: { code: 200, message: "Requires pages_messaging permission" } } };
      if (c.method === "POST" && c.path === "/1132/messages") return { status: 400, body: { error: { code: 100, error_subcode: 2534025, message: "(#100) The comment is invalid for a private reply" } } };
      return undefined;
    });
    for (const id of ["C1", "C2", "C3", "C4"]) await postWebhook(commentHook("1132", { id, text: "link", from: `U-${id}` }));
    await drain("1132");
    expect(g.sends()).toHaveLength(6);
    const ov = (await api(cookie, "GET", "/accounts/1132/overview")).data;
    expect(ov.status.pause_kind).toBe("dm_block");
    expect(ov.activity.every((a: any) => a.status === "queued")).toBe(true);
  });

  it("retrying one refused comment doesn't pause the account", async () => {
    const { g, cookie } = await setup("1133", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages")
        ? { status: 400, body: { error: { code: 100, error_subcode: 2534025, message: "(#100) The comment is invalid for a private reply" } } }
        : undefined,
    );
    await postWebhook(commentHook("1133", { id: "C1", text: "link", from: "U1" }));
    await drain("1133");
    for (let i = 0; i < 2; i++) {
      expect((await api(cookie, "POST", "/accounts/1133/events/C1/retry")).data.ok).toBe(true);
      await drain("1133");
    }
    expect(g.sends()).toHaveLength(3);
    const ov = (await api(cookie, "GET", "/accounts/1133/overview")).data;
    expect(ov.status.pause_kind).toBeNull();
    expect(ov.activity[0]).toMatchObject({ status: "failed", detail: expect.stringMatching(/^Instagram wouldn't take a DM/) });
  });

  it("once DMs work again, a comment the block held back that is still refused just fails", async () => {
    const bad = new Set(["B1", "B2", "B3"]);
    const { g, cookie } = await setup("1134", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages") && bad.has((c.body as any)?.recipient?.comment_id)
        ? { status: 400, body: { error: { code: 100, error_subcode: 2534025, message: "(#100) The comment is invalid for a private reply" } } }
        : undefined,
    );
    const stub = stubFor("1134");
    // Move everything time-based back, as if `ms` had passed.
    const later = (ms: number) =>
      runInDurableObject(stub, (o: any, state: DurableObjectState) => {
        state.storage.sql.exec(`UPDATE events SET next_at = next_at - ?`, ms);
        state.storage.sql.exec(`UPDATE sends SET created_at = created_at - ?`, ms);
        state.storage.sql.exec(`UPDATE kv SET value = CAST(value AS INTEGER) - ? WHERE key IN ('paused_until', 'gentle_until')`, ms);
        o.slotFreeAt = 0;
      });
    for (const id of ["B1", "B2", "B3"]) await postWebhook(commentHook("1134", { id, text: "link", from: `U-${id}` }));
    await drain("1134");
    let ov = (await api(cookie, "GET", "/accounts/1134/overview")).data;
    expect(ov.status.pause_kind).toBe("dm_block");
    await postWebhook(commentHook("1134", { id: "G", text: "link", from: "U-G" }));

    // Each pause ends with one try, until the good comment comes up and goes through.
    for (let i = 0; i < 6; i++) {
      await later(2 * 3600_000 + 60_000);
      await drain("1134");
      ov = (await api(cookie, "GET", "/accounts/1134/overview")).data;
      if (ov.activity.find((a: any) => a.id === "G").status === "sent") break;
    }
    expect(ov.activity.find((a: any) => a.id === "G").status).toBe("sent");
    expect(ov.status.pause_kind).toBeNull();

    // The held-back comments come up one by one and just fail: no new block.
    for (let i = 0; i < 4; i++) {
      await later(4 * 60_000);
      await drain("1134");
    }
    ov = (await api(cookie, "GET", "/accounts/1134/overview")).data;
    expect(ov.status.pause_kind).toBeNull();
    const bs = ov.activity.filter((a: any) => bad.has(a.id));
    expect(bs.map((a: any) => a.status)).toEqual(["failed", "failed", "failed"]);
    expect(bs.every((a: any) => /still wouldn't take/.test(a.detail))).toBe(true);
    expect(g.sends().length).toBeLessThan(12);
  });

  it("catching up after a pause: old comments get the DM, but no public reply or like, and go out slowly", async () => {
    let blocked = true;
    const { g, cookie } = await setup("1135", { ...RULE, like_comment: true }, (c) =>
      blocked && c.method === "POST" && c.path.endsWith("/messages") ? { status: 400, body: { error: { code: 368, message: "Temporarily blocked for policies violations" } } } : undefined,
    );
    for (const id of ["C1", "C2"]) await postWebhook(commentHook("1135", { id, text: "link", from: `U-${id}` }));
    await drain("1135");
    let ov = (await api(cookie, "GET", "/accounts/1135/overview")).data;
    expect(ov.status.pause_kind).toBe("blocked");
    // Hours later the owner resumes: the comments are old now.
    blocked = false;
    await runInDurableObject(stubFor("1135"), (o: any, state: DurableObjectState) => {
      state.storage.sql.exec(`UPDATE events SET created_at = created_at - 3 * 3600000`);
      state.storage.sql.exec(`UPDATE sends SET created_at = created_at - 3 * 3600000`);
      o.slotFreeAt = 0;
    });
    expect((await api(cookie, "POST", "/accounts/1135/resume")).status).toBe(200);
    await drain("1135");
    expect(g.sends()).toHaveLength(2); // the refused try, then one DM: the next waits for the gap
    expect(g.replies()).toHaveLength(0);
    const backlog = (await api(cookie, "GET", "/accounts/1135/backlog")).data;
    expect(backlog.comments).toMatchObject({ waiting: 1, people: 1, dms_to_send: 1, already_sent_before: 0 });
    expect(backlog.seconds_between_dms).toBe(30);
    ov = (await api(cookie, "GET", "/accounts/1135/overview")).data;
    const sent = ov.activity.find((a: any) => a.status === "sent");
    expect(sent.public_status).toMatch(/^skipped: the comment was over an hour old/);
    expect(sent.like_status).toMatch(/^skipped: the comment was over an hour old/);
  });

  it("catching up: each time Meta says slow down, the backlog goes at half the speed", async () => {
    let slow = false;
    const { cookie } = await setup("1137", RULE, (c) =>
      slow && c.method === "POST" && c.path.endsWith("/messages") ? { status: 400, body: { error: { code: 4, message: "Application request limit reached" } } } : undefined,
    );
    const stub = stubFor("1137");
    const kv = (key: string) =>
      runInDurableObject(stub, (_o: unknown, state: DurableObjectState) =>
        state.storage.sql.exec<{ value: string }>(`SELECT value FROM kv WHERE key = ?`, key).toArray()[0]?.value ?? null);
    await runInDurableObject(stub, (_o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('gentle_until', ?, 0)`, String(Date.now() + 3600_000));
    });
    slow = true;
    await postWebhook(commentHook("1137", { id: "C1", text: "link", from: "U1" }));
    await drain("1137");
    expect((await api(cookie, "GET", "/accounts/1137/overview")).data.status.pause_kind).toBe("throttle");
    expect(Number(await kv("catchup_gap_ms"))).toBe(60_000);
  });

  it("when Meta's usage gauge reads 70% or more, the backlog waits and new comments still go", async () => {
    let gauge = 50;
    const { g, cookie } = await setup("1138", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages")
        ? { body: { recipient_id: "R", message_id: `m${Math.random()}` }, headers: { "x-app-usage": JSON.stringify({ call_count: gauge, total_time: 1, total_cputime: 1 }) } }
        : undefined,
    );
    await postWebhook(commentHook("1138", { id: "OLD1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1138", { id: "OLD2", text: "link", from: "U2" }));
    // Both are hours old by now. The first DM reads the gauge at 75%.
    await runInDurableObject(stubFor("1138"), (_o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`UPDATE events SET created_at = created_at - 3 * 3600000`);
    });
    gauge = 75;
    await drain("1138");
    expect(g.sends()).toHaveLength(1);
    // A new comment doesn't wait for the gauge.
    await postWebhook(commentHook("1138", { id: "NEW", text: "link", from: "U3" }));
    await drain("1138");
    expect(g.sends()).toHaveLength(2);
    expect(g.sends()[1].body.recipient).toEqual({ comment_id: "NEW" });
    const backlog = (await api(cookie, "GET", "/accounts/1138/backlog")).data;
    expect(backlog.instagram_usage).toMatchObject({ percent: 75, backlog_waiting_for_it: true, new_comments_waiting_for_it: false });
    expect(backlog.comments.waiting).toBe(1);
  });

  it("once Instagram says it can't find someone, their other comments aren't asked about again", async () => {
    const { g, cookie } = await setup("1139", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages")
        ? { status: 400, body: { error: { code: 100, error_subcode: 2534014, message: "(#100) The requested user cannot be found." } } }
        : undefined,
    );
    await postWebhook(commentHook("1139", { id: "C1", text: "link", from: "U1" }));
    await drain("1139");
    await postWebhook(commentHook("1139", { id: "C2", text: "link please", from: "U1" }));
    await drain("1139");
    expect(g.sends()).toHaveLength(1);
    const acts = (await api(cookie, "GET", "/accounts/1139/overview")).data.activity;
    expect(acts.find((a: any) => a.id === "C1").status).toBe("failed");
    expect(acts.find((a: any) => a.id === "C2")).toMatchObject({ status: "skipped", detail: expect.stringMatching(/can't find this person/) });
  });

  it("someone who tapped twice while sending was paused gets the link once", async () => {
    const { g, cookie, ruleId } = await setup("1136", { ...RULE, flow: "opener", opener_text: "Want the guide?", opener_button: "Send it" });
    await postWebhook(commentHook("1136", { id: "C1", text: "link", from: "U1" }));
    await drain("1136");
    expect(g.sends()).toHaveLength(1);
    await runInDurableObject(stubFor("1136"), (_o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('paused_until', ?, 0), ('pause_kind', 'blocked', 0)`, String(Date.now() + 3600_000));
    });
    await postWebhook(tapHook("1136", { mid: "P1", from: "U1", payload: `open:${ruleId}` }));
    // Twenty minutes later they tap again: both taps wait while sending is paused.
    await runInDurableObject(stubFor("1136"), (_o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`UPDATE taps SET created_at = created_at - 20 * 60000`);
    });
    await postWebhook(tapHook("1136", { mid: "P2", from: "U1", payload: `open:${ruleId}` }));
    await drain("1136");
    expect(g.sends()).toHaveLength(1);
    expect((await api(cookie, "POST", "/accounts/1136/resume")).status).toBe(200);
    await drain("1136");
    expect(g.sends()).toHaveLength(2);
    const taps = (await api(cookie, "GET", "/accounts/1136/overview")).data.activity.filter((a: any) => a.kind === "tap");
    expect(taps.map((a: any) => a.status).sort()).toEqual(["sent", "skipped"]);
    expect(taps.find((a: any) => a.status === "skipped").detail).toMatch(/Already sent this person the link/);
  });

  it("respects the hourly DM budget", async () => {
    const { g, cookie } = await setup("1008");
    // Use the budget up front (DM_PER_HOUR is 20 in tests), as if 20 DMs went out in the last hour.
    for (let i = 0; i < 20; i++) await postWebhook(commentHook("1008", { id: `C${i}`, text: "link", from: `U${i}` }));
    for (let i = 0; i < 3; i++) await drain("1008");
    expect(g.sends()).toHaveLength(20);
    await postWebhook(commentHook("1008", { id: "C-extra", text: "link", from: "U-extra" }));
    await drain("1008");
    expect(g.sends()).toHaveLength(20);
    const ov = (await api(cookie, "GET", "/accounts/1008/overview")).data;
    expect(ov.usage).toMatchObject({ dm_hour: 20, queued: 1 });
  });

  it("keeps the hourly DM count right as sends age out, without recounting the hour", async () => {
    await setup("1029");
    await runInDurableObject(stubFor("1029"), async (o: unknown, state: DurableObjectState) => {
      const inst = o as { dmCount: unknown; dmUsed(now: number): number };
      const now = Date.now();
      for (let i = 0; i < 5; i++) state.storage.sql.exec(`INSERT INTO sends (kind, ok, created_at) VALUES ('dm', 1, ?)`, now - 3600_000 + 300);
      for (let i = 0; i < 3; i++) state.storage.sql.exec(`INSERT INTO sends (kind, ok, created_at) VALUES ('dm', 1, ?)`, now - 60_000);
      state.storage.sql.exec(`INSERT INTO sends (kind, ok, created_at) VALUES ('msg', 1, ?)`, now - 60_000);
      inst.dmCount = null;
      expect(inst.dmUsed(Date.now())).toBe(8);
      await new Promise((r) => setTimeout(r, 400)); // the first five age past the hour
      expect(inst.dmUsed(Date.now())).toBe(3);
    });
  });

  it("sends the link after a tap even when the hourly DM budget is used up, and doesn't count it", async () => {
    const { g, cookie, ruleId } = await setup("1028", { ...RULE, flow: "opener", opener_text: "Want the guide?", opener_button: "Send it" });
    for (let i = 0; i < 20; i++) await postWebhook(commentHook("1028", { id: `C${i}`, text: "link", from: `U${i}` }));
    for (let i = 0; i < 3; i++) await drain("1028");
    expect(g.sends()).toHaveLength(20);
    await postWebhook(commentHook("1028", { id: "C-extra", text: "link", from: "U-extra" }));
    // Every opener went out, so the hour is full. Two people tap: their links go out anyway.
    await postWebhook(tapHook("1028", { mid: "P1", from: "U0", payload: `open:${ruleId}` }));
    await postWebhook(tapHook("1028", { mid: "P2", from: "U1", payload: `open:${ruleId}` }));
    await drain("1028");
    const sends = g.sends();
    expect(sends).toHaveLength(22);
    expect(sends.slice(20).map((x) => x.body.recipient)).toEqual([{ id: "U0" }, { id: "U1" }]);
    const ov = (await api(cookie, "GET", "/accounts/1028/overview")).data;
    // The links don't use the hourly budget, and the new comment still waits for room.
    expect(ov.usage).toMatchObject({ dm_hour: 20, queued: 1 });
  });

  it("ask-first flow: the button tap brings the link, once", async () => {
    const { g, ruleId } = await setup("1009", { ...RULE, flow: "opener", opener_text: "Want the guide?", opener_button: "Send it" });
    await postWebhook(commentHook("1009", { id: "C1", text: "link", from: "U1" }));
    await drain("1009");
    expect(g.sends()[0].body.message.attachment.payload.buttons).toEqual([{ type: "postback", title: "Send it", payload: `open:${ruleId}` }]);

    const tap = tapHook("1009", { mid: "P1", from: "U1", payload: `open:${ruleId}` });
    await postWebhook(tap);
    await postWebhook(tap); // redelivered
    await drain("1009");
    const sends = g.sends();
    expect(sends).toHaveLength(2);
    expect(sends[1].body.recipient).toEqual({ id: "U1" });
    expect(sends[1].body.message.attachment.payload.buttons[0]).toMatchObject({ type: "web_url", title: "Open the guide" });
  });

  it("tracks link opens but not link-preview bots", async () => {
    const { cookie, ruleId } = await setup("1010");
    // Before anything was sent, the link reveals nothing.
    expect((await SELF.fetch(`${ORIGIN}/l/1010/${ruleId}`, { redirect: "manual" })).status).toBe(404);
    await postWebhook(commentHook("1010", { id: "C1", text: "link", from: "U1" }));
    await drain("1010");
    const human = await SELF.fetch(`${ORIGIN}/l/1010/${ruleId}`, { redirect: "manual", headers: { "user-agent": "Mozilla/5.0 Instagram 300.0" } });
    expect(human.status).toBe(302);
    expect(human.headers.get("location")).toBe("https://example.org/guide");
    await SELF.fetch(`${ORIGIN}/l/1010/${ruleId}`, { redirect: "manual", headers: { "user-agent": "facebookexternalhit/1.1" } });
    expect((await SELF.fetch(`${ORIGIN}/l/9999/${ruleId}`, { redirect: "manual" })).status).toBe(404);
    const ov = (await api(cookie, "GET", "/accounts/1010/overview")).data;
    expect(ov.rules[0].stats.clicks).toBe(1);
  });

  it("validates automations and explains what to fix", async () => {
    const { cookie } = await setup("1011");
    const r = await api(cookie, "POST", "/accounts/1011/rules", { name: "", link_url: "ftp://x" });
    expect(r.status).toBe(422);
    expect(r.data.errors).toMatchObject({ name: expect.any(String), link_url: expect.stringMatching(/https:\/\//) });
  });

  it("stores the token encrypted and forgets everything on disconnect", async () => {
    const { cookie } = await setup("1012");
    const stored = await runInDurableObject(stubFor("1012"), (_o, state: DurableObjectState) =>
      state.storage.sql.exec<{ value: string }>(`SELECT value FROM kv WHERE key = 'token'`).one().value,
    );
    expect(stored.startsWith("v1.")).toBe(true);
    expect(stored).not.toContain(TOKEN.slice(0, 20));
    const g = fakeGraph({ igId: "1012" });
    const off = await api(cookie, "DELETE", "/accounts/1012");
    expect(off.status).toBe(200);
    // Webhooks are turned off at Meta while the token is still known.
    expect(off.data.unsubscribed).toBe(true);
    expect(g.calls.filter((c) => c.method === "DELETE").map((c) => c.path).sort()).toEqual(["/1012/subscribed_apps", "/PAGE1012/subscribed_apps"]);
    const list = (await api(cookie, "GET", "/accounts")).data.accounts;
    expect(list.some((a: any) => a.id === "1012")).toBe(false);
    expect((await api(cookie, "GET", "/accounts/1012/overview")).status).toBe(404);
  });
});

describe("queue safety", () => {
  it("sends once per person even when their comments queue up before the first DM", async () => {
    const { g, cookie } = await setup("1101");
    await postWebhook(commentHook("1101", { id: "C1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1101", { id: "C2", text: "link pls", from: "U1" }));
    await postWebhook(commentHook("1101", { id: "C3", text: "LINK", from: "U1" }));
    await drain("1101");
    expect(g.sends()).toHaveLength(1);
    expect(g.replies()).toHaveLength(1);
    const ov = (await api(cookie, "GET", "/accounts/1101/overview")).data;
    expect(ov.activity.map((a: any) => a.status).sort()).toEqual(["sent", "skipped", "skipped"]);
  });

  it("still sends a person's later comment when their first one failed", async () => {
    let failFirst = true;
    const { g, cookie } = await setup("1102", RULE, (c) => {
      if (c.method === "POST" && c.path.endsWith("/messages") && failFirst) {
        failFirst = false;
        return { status: 400, body: { error: { code: 100, message: "(#100) Invalid comment_id" } } };
      }
      return undefined;
    });
    await postWebhook(commentHook("1102", { id: "C1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1102", { id: "C2", text: "link", from: "U1" }));
    await drain("1102");
    expect(g.sends()).toHaveLength(2);
    const byId = Object.fromEntries((await api(cookie, "GET", "/accounts/1102/overview")).data.activity.map((a: any) => [a.id, a.status]));
    expect(byId).toEqual({ C1: "failed", C2: "sent" });
  });

  it("remembers who was served after old history is pruned", async () => {
    const { g } = await setup("1103");
    await postWebhook(commentHook("1103", { id: "C1", text: "link", from: "U1" }));
    await drain("1103");
    await runInDurableObject(stubFor("1103"), (_o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`DELETE FROM events`);
    });
    await postWebhook(commentHook("1103", { id: "C2", text: "link", from: "U1" }));
    await drain("1103");
    expect(g.sends()).toHaveLength(1);
  });

  it("stops the whole run when a public reply gets the account restricted", async () => {
    const { g, cookie } = await setup("1104", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/replies") ? { status: 400, body: { error: { code: 368, message: "Temporarily blocked" } } } : undefined,
    );
    for (const id of ["C1", "C2", "C3"]) await postWebhook(commentHook("1104", { id, text: "link", from: `U-${id}` }));
    await drain("1104");
    expect(g.sends()).toHaveLength(1);
    expect(g.replies()).toHaveLength(1);
    const ov = (await api(cookie, "GET", "/accounts/1104/overview")).data;
    expect(ov.status.pause_kind).toBe("blocked");
    expect(ov.usage.queued).toBe(2);
  });

  it("treats an unreachable person as their problem, not the account's", async () => {
    const { g, cookie } = await setup("1105", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages") ? { status: 400, body: { error: { code: 551, message: "This person isn't available right now." } } } : undefined,
    );
    for (const id of ["C1", "C2", "C3", "C4"]) await postWebhook(commentHook("1105", { id, text: "link", from: `U-${id}` }));
    await drain("1105");
    expect(g.sends()).toHaveLength(4);
    const ov = (await api(cookie, "GET", "/accounts/1105/overview")).data;
    expect(ov.status.pause_kind).toBeNull();
    expect(ov.activity.every((a: any) => a.status === "failed")).toBe(true);
  });

  it("pauses for a day on Instagram's spam restriction even though it uses a rate-limit code", async () => {
    const { cookie } = await setup("1106", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages") ? { status: 400, body: { error: { code: 4, error_subcode: 2207051, message: "Action blocked" } } } : undefined,
    );
    await postWebhook(commentHook("1106", { id: "C1", text: "link", from: "U1" }));
    await drain("1106");
    const ov = (await api(cookie, "GET", "/accounts/1106/overview")).data;
    expect(ov.status.pause_kind).toBe("blocked");
    expect(ov.status.paused_until).toBeGreaterThan(Date.now() + 23 * 3600_000);
  });

  it("puts a send back untouched when the Worker's subrequest cap stops it", async () => {
    let capped = true;
    const { g, cookie } = await setup("1107", RULE, (c) => {
      if (capped && c.method === "POST" && c.path.endsWith("/messages")) {
        capped = false;
        throw new Error("Too many subrequests.");
      }
      return undefined;
    });
    await postWebhook(commentHook("1107", { id: "C1", text: "link", from: "U1" }));
    await drain("1107");
    let ov = (await api(cookie, "GET", "/accounts/1107/overview")).data;
    expect(ov.activity[0].status).toBe("queued");
    expect(ov.usage.dm_hour).toBe(0);
    await drain("1107");
    ov = (await api(cookie, "GET", "/accounts/1107/overview")).data;
    expect(ov.activity[0].status).toBe("sent");
    expect(g.sends()).toHaveLength(2);
  });

  it("falls back to the account's own route when the Page route is refused, and keeps using it", async () => {
    const { g } = await setup("1108", RULE, (c) =>
      c.method === "POST" && c.path === "/PAGE1108/messages" ? { status: 403, body: { error: { code: 200, message: "Requires pages_messaging permission" } } } : undefined,
    );
    await postWebhook(commentHook("1108", { id: "C1", text: "link", from: "U1" }));
    await drain("1108");
    await postWebhook(commentHook("1108", { id: "C2", text: "link", from: "U2" }));
    await drain("1108");
    expect(g.sends().map((c) => [c.path, c.auth])).toEqual([
      ["/PAGE1108/messages", "Bearer PAGE-TOKEN"],
      ["/1108/messages", `Bearer ${TOKEN}`],
      ["/1108/messages", `Bearer ${TOKEN}`],
    ]);
  });

  it("holds a person's later comment while their first DM's outcome is unclear", async () => {
    let n = 0;
    const { g, cookie } = await setup("1110", RULE, (c) => {
      if (c.method !== "POST" || !c.path.endsWith("/messages")) return undefined;
      n++;
      // Try 1: Meta times out (it may have delivered). Try 2: Meta refuses a second reply to that comment.
      if (n === 1) return { status: 500, body: { error: { code: 2, message: "Service temporarily unavailable" } } };
      if (n === 2) return { status: 400, body: { error: { code: 100, message: "(#100) Already replied to this comment" } } };
      return undefined;
    });
    await postWebhook(commentHook("1110", { id: "C1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1110", { id: "C2", text: "link again", from: "U1" }));
    await drain("1110");
    // C2 waits: C1 may already have reached them.
    expect(g.sends().map((c) => c.body.recipient.comment_id)).toEqual(["C1"]);
    // Time passes: C1's retry comes up first, then C2.
    await runInDurableObject(stubFor("1110"), (_o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`UPDATE events SET next_at = CASE comment_id WHEN 'C1' THEN 1 ELSE 2 END`);
    });
    await drain("1110");
    expect(g.sends().map((c) => c.body.recipient.comment_id)).toEqual(["C1", "C1"]);
    const ov = (await api(cookie, "GET", "/accounts/1110/overview")).data;
    const byId = Object.fromEntries(ov.activity.map((a: any) => [a.id, [a.status, a.detail]]));
    expect(byId.C1[0]).toBe("sent");
    expect(byId.C1[1]).toMatch(/Probably sent/);
    expect(byId.C2[0]).toBe("skipped");
  });

  it("counts an attempt that only had an unclear answer, even after a throttle in between", async () => {
    let n = 0;
    const { g, cookie } = await setup("1111", RULE, (c) => {
      if (c.method !== "POST" || !c.path.endsWith("/messages")) return undefined;
      n++;
      if (n === 1) return { status: 500, body: { error: { code: 1, message: "An unknown error occurred" } } };
      if (n === 2) return { status: 400, body: { error: { code: 613, message: "Calls to this api have exceeded the rate limit." } } };
      return { status: 400, body: { error: { code: 100, message: "(#100) Already replied to this comment" } } };
    });
    await postWebhook(commentHook("1111", { id: "C1", text: "link", from: "U1" }));
    for (let i = 0; i < 3; i++) {
      await runInDurableObject(stubFor("1111"), (_o: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(`UPDATE events SET next_at = 0`);
        state.storage.sql.exec(`DELETE FROM kv WHERE key IN ('paused_until', 'pause_kind', 'pause_reason')`);
      });
      await drain("1111");
    }
    expect(g.sends()).toHaveLength(3);
    const ov = (await api(cookie, "GET", "/accounts/1111/overview")).data;
    expect(ov.activity[0]).toMatchObject({ status: "sent" });
    expect(ov.activity[0].detail).toMatch(/Probably sent/);
  });

  it("retries an unclear answer from the account route instead of blaming the Page's refusal", async () => {
    const { g, cookie } = await setup("1112", RULE, (c) => {
      if (c.method === "POST" && c.path === "/PAGE1112/messages") return { status: 403, body: { error: { code: 200, message: "Requires pages_messaging permission" } } };
      if (c.method === "POST" && c.path === "/1112/messages") return { status: 503, body: { error: { code: 2, message: "Service temporarily unavailable" } } };
      return undefined;
    });
    for (const id of ["C1", "C2", "C3"]) await postWebhook(commentHook("1112", { id, text: "link", from: `U-${id}` }));
    await drain("1112");
    expect(g.sends()).toHaveLength(6);
    const ov = (await api(cookie, "GET", "/accounts/1112/overview")).data;
    // Three Page refusals in a row are not a permission problem: the account route answered.
    expect(ov.status.pause_kind).toBeNull();
    expect(ov.activity.every((a: any) => a.status === "queued" && /^Retrying/.test(a.detail))).toBe(true);
    const errs = await runInDurableObject(stubFor("1112"), (_o: unknown, state: DurableObjectState) =>
      state.storage.sql.exec<{ err: string }>(`SELECT err FROM sends ORDER BY id`).toArray().map((r) => r.err),
    );
    expect(errs).toEqual(["route", "unknown", "route", "unknown", "route", "unknown"]);
  });

  it("keeps a restriction in force when a new token is connected during it", async () => {
    const { cookie } = await setup("1113", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages") ? { status: 400, body: { error: { code: 368, message: "Temporarily blocked" } } } : undefined,
    );
    await postWebhook(commentHook("1113", { id: "C1", text: "link", from: "U1" }));
    await drain("1113");
    const blockedUntil = (await api(cookie, "GET", "/accounts/1113/overview")).data.status.paused_until;
    // Later the token dies too: the 30-day token pause outlasts the block and takes over.
    await runInDurableObject(stubFor("1113"), (o: unknown) => {
      (o as { pause(kind: string, ms: number, reason: string): void }).pause("token", 30 * 86400_000, "The access token stopped working.");
    });
    expect((await api(cookie, "GET", "/accounts/1113/overview")).data.status.pause_kind).toBe("token");
    // Reconnecting ends the token pause, not the restriction.
    expect((await api(cookie, "POST", "/accounts/connect", { token: TOKEN })).status).toBe(200);
    const s = (await api(cookie, "GET", "/accounts/1113/overview")).data.status;
    expect(s.pause_kind).toBe("blocked");
    expect(s.paused_until).toBe(blockedUntil);
  });

  it("stops cleanly and says why when the stored token can't be decrypted", async () => {
    const { cookie } = await setup("1109");
    // Damage the stored token, and drop the decrypted copy held in memory, as after a restart.
    await runInDurableObject(stubFor("1109"), (o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`UPDATE kv SET value = 'v1.broken.value' WHERE key = 'token'`);
      (o as { credsCache: unknown }).credsCache = null;
    });
    await postWebhook(commentHook("1109", { id: "C1", text: "link", from: "U1" }));
    await drain("1109");
    const ov = (await api(cookie, "GET", "/accounts/1109/overview")).data;
    expect(ov.status.pause_kind).toBe("token");
    expect(ov.status.token).toBe("error");
    expect(ov.status.pause_reason).toMatch(/decrypt/);
  });

  it("holds an earlier comment that was never tried while a later one's outcome is unclear", async () => {
    let n = 0;
    const { g, cookie } = await setup("1114", RULE, (c) => {
      if (c.method !== "POST" || !c.path.endsWith("/messages")) return undefined;
      n++;
      if (n === 1) return { status: 400, body: { error: { code: 613, message: "Calls to this api have exceeded the rate limit." } } };
      if (n === 2) return { status: 500, body: { error: { code: 2, message: "Service temporarily unavailable" } } };
      return { status: 400, body: { error: { code: 100, message: "(#100) Already replied to this comment" } } };
    });
    await postWebhook(commentHook("1114", { id: "C1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1114", { id: "C2", text: "link again", from: "U1" }));
    await drain("1114"); // C1 is throttled and waits for the pause
    // The pause ends. C1 was put back behind C2, so C2 goes first and gets no clear answer.
    await runInDurableObject(stubFor("1114"), (_o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`DELETE FROM kv WHERE key IN ('paused_until', 'pause_kind', 'pause_reason')`);
      state.storage.sql.exec(`UPDATE events SET next_at = CASE comment_id WHEN 'C1' THEN 5 ELSE 1 END`);
    });
    await drain("1114");
    // C1 must wait: C2's DM may already have reached them.
    expect(g.sends().map((c) => c.body.recipient.comment_id)).toEqual(["C1", "C2"]);
    await runInDurableObject(stubFor("1114"), (_o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`UPDATE events SET next_at = CASE comment_id WHEN 'C2' THEN 1 ELSE 2 END`);
    });
    await drain("1114");
    expect(g.sends().map((c) => c.body.recipient.comment_id)).toEqual(["C1", "C2", "C2"]);
    const byId = Object.fromEntries((await api(cookie, "GET", "/accounts/1114/overview")).data.activity.map((a: any) => [a.id, [a.status, a.detail]]));
    expect(byId.C2[0]).toBe("sent");
    expect(byId.C2[1]).toMatch(/Probably sent/);
    expect(byId.C1).toEqual(["skipped", "Already sent this person this link."]);
  });

  it("sends the plain text next time when the button was refused and the hour had no room left", async () => {
    const { g } = await setup("1115", RULE, (c) =>
      c.method === "POST" && c.path.endsWith("/messages") && c.body?.message?.attachment
        ? { status: 400, body: { error: { code: 100, message: "(#100) Invalid button template payload" } } }
        : undefined,
    );
    // 19 DMs went out in the last hour (DM_PER_HOUR is 20 in tests): one slot left.
    await runInDurableObject(stubFor("1115"), (o: unknown, state: DurableObjectState) => {
      for (let i = 0; i < 19; i++) state.storage.sql.exec(`INSERT INTO sends (kind, ok, created_at) VALUES ('dm', 1, ?)`, Date.now() - 1000);
      (o as { dmCount: unknown }).dmCount = null;
    });
    await postWebhook(commentHook("1115", { id: "C1", text: "link", from: "U1" }));
    await drain("1115");
    expect(g.sends()).toHaveLength(1); // the button, refused; no room for the plain text
    // An hour later there is room again.
    await runInDurableObject(stubFor("1115"), (o: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(`DELETE FROM sends`);
      state.storage.sql.exec(`UPDATE events SET next_at = 0`);
      const inst = o as { dmCount: unknown; slotFreeAt: number };
      inst.dmCount = null;
      inst.slotFreeAt = 0;
    });
    await drain("1115");
    // Straight to the plain text: the button isn't sent again.
    const sends = g.sends();
    expect(sends).toHaveLength(2);
    expect(sends[1].body.message.attachment).toBeUndefined();
    expect(sends[1].body.message.text).toMatch(/^Here's the guide\n\nhttps:\/\//);
  });

  it("keeps an unclear first try on record when a failed comment is retried by hand", async () => {
    let n = 0;
    const { g, cookie } = await setup("1116", RULE, (c) => {
      if (c.method !== "POST" || !c.path.endsWith("/messages")) return undefined;
      n++;
      if (n <= 3) return { status: 503, body: { error: { code: 2, message: "Service temporarily unavailable" } } };
      return { status: 400, body: { error: { code: 100, message: "(#100) Already replied to this comment" } } };
    });
    await postWebhook(commentHook("1116", { id: "C1", text: "link", from: "U1" }));
    for (let i = 0; i < 3; i++) {
      await runInDurableObject(stubFor("1116"), (_o: unknown, state: DurableObjectState) => { state.storage.sql.exec(`UPDATE events SET next_at = 0`); });
      await drain("1116");
    }
    let ov = (await api(cookie, "GET", "/accounts/1116/overview")).data;
    expect(ov.activity[0]).toMatchObject({ status: "failed" });
    expect(ov.activity[0].detail).toMatch(/^No clear answer/);
    expect((await api(cookie, "POST", "/accounts/1116/events/C1/retry")).data.ok).toBe(true);
    await drain("1116");
    expect(g.sends()).toHaveLength(4);
    ov = (await api(cookie, "GET", "/accounts/1116/overview")).data;
    expect(ov.activity[0]).toMatchObject({ status: "sent" });
    expect(ov.activity[0].detail).toMatch(/Probably sent/);
  });

  it("sends nothing for taps on an automation that was turned off", async () => {
    const { g, cookie, ruleId } = await setup("1117", { ...RULE, flow: "opener", opener_text: "Want the guide?", opener_button: "Send it" });
    await postWebhook(commentHook("1117", { id: "C1", text: "link", from: "U1" }));
    await drain("1117");
    // One tap arrives while it's on, then the owner turns it off and points it at a new link.
    await postWebhook(tapHook("1117", { mid: "P1", from: "U1", payload: `open:${ruleId}` }));
    await api(cookie, "PUT", `/accounts/1117/rules/${ruleId}`, { ...RULE, flow: "opener", opener_text: "Want the guide?", opener_button: "Send it", active: false, link_url: "https://shop.example/presale" });
    await postWebhook(tapHook("1117", { mid: "P2", from: "U2", payload: `open:${ruleId}` }));
    await drain("1117");
    expect(g.sends()).toHaveLength(1);
    const ov = (await api(cookie, "GET", "/accounts/1117/overview")).data;
    expect(ov.activity.find((a: any) => a.id === "P1")).toMatchObject({ status: "skipped", detail: "Automation was turned off." });
    expect(ov.activity.find((a: any) => a.id === "P2")).toBeUndefined();
    expect(ov.webhooks.map((w: any) => w.outcome)).toContain("Tap on “Free guide”, which is turned off.");
    expect((await SELF.fetch(`${ORIGIN}/l/1117/${ruleId}`, { redirect: "manual" })).status).toBe(404);
  });
});

describe("matching posts", () => {
  it("answers comments on a carousel pinned in the picker, whichever slide id Meta sends", async () => {
    const { g } = await setup("1201", { ...RULE, media_id: "ALBUM1" }, (c) =>
      c.method === "GET" && c.path === "/ALBUM1" ? { body: { id: "ALBUM1", children: { data: [{ id: "S1" }, { id: "S2" }] } } } : undefined,
    );
    await postWebhook(commentHook("1201", { id: "C1", text: "link", from: "U1", media: "S2" }));
    await postWebhook(commentHook("1201", { id: "C2", text: "link", from: "U2", media: "OTHER" }));
    await drain("1201");
    expect(g.sends().map((c) => c.body.recipient.comment_id)).toEqual(["C1"]);
  });

  it("asks Meta which post a comment is on when the webhook names none, or a slide it doesn't know", async () => {
    const { g } = await setup("1203", { ...RULE, media_id: "ALBUM1" }, (c) => {
      if (c.method === "GET" && c.path === "/ALBUM1") return { body: { id: "ALBUM1", children: { data: [{ id: "S1" }] } } };
      if (c.method === "GET" && /^\/C\d$/.test(c.path)) return { body: { id: c.path.slice(1), media: { id: "ALBUM1" } } };
      return undefined;
    });
    const noPost = commentHook("1203", { id: "C1", text: "link", from: "U1" });
    delete (noPost.entry[0].changes[0].value as { media?: unknown }).media;
    await postWebhook(noPost);
    await postWebhook(commentHook("1203", { id: "C2", text: "link", from: "U2", media: "S9" }));
    await postWebhook(commentHook("1203", { id: "C3", text: "link", from: "U3", media: "S9" }));
    // Nothing pinned would match this text, so Meta isn't asked.
    await postWebhook(commentHook("1203", { id: "C4", text: "nice", from: "U4", media: "S8" }));
    await drain("1203");
    expect(g.sends().map((c) => c.body.recipient.comment_id).sort()).toEqual(["C1", "C2", "C3"]);
    // S9 was looked up once, then remembered.
    expect(g.calls.filter((c) => c.method === "GET" && /^\/C\d$/.test(c.path)).map((c) => c.path)).toEqual(["/C1", "/C2"]);
  });

  it("won't pin a post it couldn't check, and keeps known slides when an edit can't check again", async () => {
    let up = true;
    const { cookie, ruleId } = await setup("1204", { ...RULE, media_id: "ALBUM1" }, (c) => {
      if (c.method === "GET" && (c.path === "/ALBUM1" || c.path === "/NEW1")) {
        return up ? { body: { id: "ALBUM1", children: { data: [{ id: "S1" }, { id: "S2" }] } } } : { status: 503, body: { error: { code: 2, message: "Service temporarily unavailable" } } };
      }
      return undefined;
    });
    up = false;
    const created = await api(cookie, "POST", "/accounts/1204/rules", { ...RULE, name: "Other", media_id: "NEW1" });
    expect(created.status).toBe(422);
    expect(created.data.errors.media_id).toMatch(/Couldn't check this post/);
    const edited = await api(cookie, "PUT", `/accounts/1204/rules/${ruleId}`, { ...RULE, name: "Renamed", media_id: "ALBUM1" });
    expect(edited.status).toBe(200);
    const rule = (await api(cookie, "GET", "/accounts/1204/overview")).data.rules[0];
    expect(rule.media_alt_ids).toEqual(["S1", "S2"]);
  });

  it("lets a pinned automation win over an any-post one on a slide it didn't know", async () => {
    const { g, cookie } = await setup("1205", { ...RULE, name: "Album link", media_id: "ALBUM1", link_url: "https://example.org/album" }, (c) => {
      if (c.method === "GET" && c.path === "/ALBUM1") return { body: { id: "ALBUM1", children: { data: [{ id: "S1" }] } } };
      if (c.method === "GET" && c.path === "/C1") return { body: { id: "C1", media: { id: "ALBUM1" } } };
      if (c.method === "GET" && c.path === "/C2") return { body: { id: "C2", media: { id: "M7" } } };
      return undefined;
    });
    expect((await api(cookie, "POST", "/accounts/1205/rules", { ...RULE, name: "Anywhere" })).status).toBe(200);
    await postWebhook(commentHook("1205", { id: "C1", text: "link", from: "U1", media: "S9" }));
    await postWebhook(commentHook("1205", { id: "C2", text: "link", from: "U2", media: "M7" }));
    await drain("1205");
    const ov = (await api(cookie, "GET", "/accounts/1205/overview")).data;
    const byId = Object.fromEntries(ov.activity.map((a: any) => [a.id, a.rule]));
    expect(byId).toEqual({ C1: "Album link", C2: "Anywhere" });
    expect(g.sends()).toHaveLength(2);
  });

  it("has Meta send a comment again when it couldn't check which post it's on", async () => {
    let up = false;
    const { g, cookie } = await setup("1206", { ...RULE, media_id: "ALBUM1" }, (c) => {
      if (c.method === "GET" && c.path === "/ALBUM1") return { body: { id: "ALBUM1", children: { data: [{ id: "S1" }] } } };
      if (c.method === "GET" && c.path === "/C1") return up ? { body: { id: "C1", media: { id: "ALBUM1" } } } : { status: 503, body: { error: { code: 2, message: "Service temporarily unavailable" } } };
      if (c.method === "GET" && c.path === "/C2") return { body: { id: "C2", media: { id: "M5" } } };
      return undefined;
    });
    await api(cookie, "GET", "/accounts/1206/overview"); // dashboard open: log everything
    const hook = commentHook("1206", { id: "C1", text: "link", from: "U1", media: "S9" });
    expect((await postWebhook(hook)).status).toBe(503);
    up = true;
    expect((await postWebhook(hook)).status).toBe(200); // Meta's redelivery
    // The words match, but on another post: the log says so.
    expect((await postWebhook(commentHook("1206", { id: "C2", text: "link", from: "U2", media: "M5" }))).status).toBe(200);
    await drain("1206");
    expect(g.sends().map((c) => c.body.recipient.comment_id)).toEqual(["C1"]);
    const ov = (await api(cookie, "GET", "/accounts/1206/overview")).data;
    expect(ov.webhooks.map((w: any) => w.outcome)).toEqual([
      "Keyword matches “Free guide”, but on a different post.",
      "Matched “Free guide”. DM queued.",
      "Couldn't check with Meta which post this is on. Meta will send it again.",
    ]);
  });

  it("tests a comment against automations pinned to a post too", async () => {
    const { cookie } = await setup("1207", { ...RULE, media_id: "M1" });
    const hit = (await api(cookie, "POST", "/accounts/1207/test", { text: "link please" })).data;
    expect(hit.rule).toMatchObject({ name: "Free guide", pinned: true });
    expect((await api(cookie, "POST", "/accounts/1207/test", { text: "nice" })).data.rule).toBeNull();
    expect((await api(cookie, "POST", "/accounts/1207/test", { text: "link", media_id: "OTHER" })).data.rule).toBeNull();
  });

  it("answers comments on an ad made from a pinned post", async () => {
    const { g } = await setup("1202", { ...RULE, media_id: "M1" });
    const hook = commentHook("1202", { id: "C1", text: "link", from: "U1", media: "AD9" });
    (hook.entry[0].changes[0].value.media as any).original_media_id = "M1";
    await postWebhook(hook);
    await drain("1202");
    expect(g.sends()).toHaveLength(1);
  });
});

describe("links", () => {
  it("redirects a tracked link only to the URL that actually went out", async () => {
    const { cookie, ruleId } = await setup("1301");
    const open = () => SELF.fetch(`${ORIGIN}/l/1301/${ruleId}`, { redirect: "manual" });
    expect((await open()).status).toBe(404); // nothing sent yet: nothing to reveal
    await postWebhook(commentHook("1301", { id: "C1", text: "link", from: "U1" }));
    await drain("1301");
    let res = await open();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(RULE.link_url);
    // Turned off and pointed at a link that isn't out yet: guessing the address still gives the old one.
    await api(cookie, "PUT", `/accounts/1301/rules/${ruleId}`, { ...RULE, active: false, link_url: "https://shop.example/secret-presale" });
    res = await open();
    expect(res.headers.get("location")).toBe(RULE.link_url);
  });

  it("puts the link in the text where the message says {link}", async () => {
    let refuse = false;
    const { g, ruleId } = await setup("1302", { ...RULE, link_text: "Here you go: {link}" }, (c) =>
      refuse && c.method === "POST" && c.path.endsWith("/messages") && c.body?.message?.attachment
        ? { status: 400, body: { error: { code: 100, message: "(#100) Invalid button template payload" } } }
        : undefined,
    );
    const url = `${ORIGIN}/l/1302/${ruleId}`;
    await postWebhook(commentHook("1302", { id: "C1", text: "link", from: "U1" }));
    await drain("1302");
    expect(g.sends()[0].body.message.attachment.payload.text).toBe(`Here you go: ${url}`);
    // As plain text, the link isn't added a second time.
    refuse = true;
    await postWebhook(commentHook("1302", { id: "C2", text: "link", from: "U2" }));
    await drain("1302");
    expect(g.sends()[2].body.message).toEqual({ text: `Here you go: ${url}` });
  });

  it("keeps $ signs in a link exactly as typed", async () => {
    const link_url = "https://shop.example/?cur=$&amt=$$5";
    const { g } = await setup("1303", { ...RULE, link_text: "Here: {link}", link_url, track_clicks: false });
    await postWebhook(commentHook("1303", { id: "C1", text: "link", from: "U1" }));
    await drain("1303");
    expect(g.sends()[0].body.message.attachment.payload.text).toBe(`Here: ${link_url}`);
  });

  it("never gives a new automation the number of one from before a reconnect", async () => {
    const { cookie, ruleId } = await setup("1304");
    await postWebhook(commentHook("1304", { id: "C1", text: "link", from: "U1" }));
    await drain("1304");
    const old = `${ORIGIN}/l/1304/${ruleId}`;
    expect((await SELF.fetch(old, { redirect: "manual" })).status).toBe(302);
    expect((await api(cookie, "DELETE", "/accounts/1304")).status).toBe(200);
    expect((await api(cookie, "POST", "/accounts/connect", { token: TOKEN })).status).toBe(200);
    const fresh = (await api(cookie, "POST", "/accounts/1304/rules", { ...RULE, link_url: "https://example.org/new" })).data.id;
    expect(fresh).not.toBe(ruleId);
    await postWebhook(commentHook("1304", { id: "C2", text: "link", from: "U2" }));
    await drain("1304");
    // Links in DMs from before the reconnect don't lead to the new automation.
    expect((await SELF.fetch(old, { redirect: "manual" })).status).toBe(404);
    const next = (await api(cookie, "POST", "/accounts/1304/rules", { ...RULE, name: "Second" })).data.id;
    expect(next).toBe(fresh + 1);
  });
});

describe("free plan budget", () => {
  /** Count every row written by this account's object from now on (read back inside the object). */
  async function countRows(igId: string) {
    await runInDurableObject(stubFor(igId), (o: unknown) => {
      const inst = o as { sql: SqlStorage; __cursors?: SqlStorageCursor<Record<string, SqlStorageValue>>[] };
      const real = inst.sql;
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = (inst.__cursors = []);
      inst.sql = new Proxy(real, {
        get(t, p) {
          if (p === "exec") return (q: string, ...args: SqlStorageValue[]) => { const c = t.exec(q, ...args); cursors.push(c); return c; };
          const v = Reflect.get(t, p, t);
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    });
    return (field: "rowsWritten" | "rowsRead" = "rowsWritten") =>
      runInDurableObject(stubFor(igId), (o: unknown) =>
        ((o as { __cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] }).__cursors).reduce((n, c) => n + c[field], 0),
      );
  }
  /** Old history is cleared after 90 days (events) and 30 days (taps): count that too. */
  const pruneLater = (igId: string) =>
    runInDurableObject(stubFor(igId), (o: unknown) => (o as { prune(now: number): void }).prune(Date.now() + 91 * 86400_000));

  it("writes few rows over a comment's whole life", async () => {
    const { g } = await setup("1401");
    // Warm up: "last webhook at" style rows are written at most once a minute, not per comment.
    await postWebhook(commentHook("1401", { id: "C0", text: "hi", from: "U0" }));
    const written = await countRows("1401");
    await postWebhook(commentHook("1401", { id: "C1", text: "link", from: "U1" }));
    await drain("1401");
    const replyId = (await runInDurableObject(stubFor("1401"), (_o: unknown, state: DurableObjectState) =>
      state.storage.sql.exec<{ id: string }>(`SELECT public_reply_id AS id FROM events WHERE comment_id = 'C1'`).one().id));
    // Our public reply comes back as a comment webhook, and costs nothing.
    await postWebhook(commentHook("1401", { id: replyId, text: "Sent! Check your DMs", from: "SCOPED", username: "brand" }));
    // A comment that matches nothing, while nobody has the dashboard open.
    const beforeMiss = await written();
    await postWebhook(commentHook("1401", { id: "C2", text: "great video", from: "U2" }));
    expect(await written()).toBe(beforeMiss);
    await pruneLater("1401");
    // The hooklog row for the match is deleted later by the trim: one more row.
    const direct = (await written()) + 1;
    console.log(`rows written per answered comment (DM + public reply, whole life): ${direct}`);
    expect(g.sends()).toHaveLength(1);
    expect(direct).toBeLessThanOrEqual(28); // 2 of these keep events_waiting_new current
  });

  it("writes few rows for an Ask first comment and its tap", async () => {
    const { g, ruleId } = await setup("1402", { ...RULE, flow: "opener", opener_text: "Want the guide?", opener_button: "Send me the link", public_replies: [] });
    await postWebhook(commentHook("1402", { id: "C0", text: "hi", from: "U0" }));
    const written = await countRows("1402");
    await postWebhook(commentHook("1402", { id: "C1", text: "link", from: "U1" }));
    await drain("1402");
    await postWebhook(tapHook("1402", { mid: "m1", from: "U1", payload: `open:${ruleId}` }));
    await drain("1402");
    await pruneLater("1402");
    const total = (await written()) + 2; // two hooklog rows, trimmed later
    console.log(`rows written per Ask first comment with its tap (whole life): ${total}`);
    expect(g.sends()).toHaveLength(2);
    expect(total).toBeLessThanOrEqual(40);
  });

  it("reads only the person's own rows to check for a DM in flight, however long the queue", async () => {
    const { g } = await setup("1403");
    // A long queue of other people's comments, some with unclear tries, none due yet.
    await runInDurableObject(stubFor("1403"), (_o: unknown, state: DurableObjectState) => {
      const ruleId = state.storage.sql.exec<{ id: number }>(`SELECT id FROM rules`).one().id;
      const later = Date.now() + 3600_000;
      for (let i = 0; i < 2000; i++) {
        state.storage.sql.exec(
          `INSERT INTO events (comment_id, rule_id, user_id, status, attempts, next_at, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
          `Q${i}`, ruleId, `QU${i}`, i % 2, later, Date.now(), Date.now(),
        );
      }
    });
    await postWebhook(commentHook("1403", { id: "C1", text: "link", from: "U1" }));
    const rows = await countRows("1403");
    await drain("1403");
    expect(g.sends()).toHaveLength(1);
    const read = await rows("rowsRead");
    console.log(`rows read to send one DM with 2,000 others queued: ${read}`);
    expect(read).toBeLessThan(100);
  });
});

describe("daily health check", () => {
  it("re-subscribes when the subscription has gone missing", async () => {
    let subscribed = false;
    const { g, cookie } = await setup("1013", RULE, (c) => {
      if (c.method === "GET" && c.path === "/1013/subscribed_apps") return { body: { data: subscribed ? [{ id: "APP1", subscribed_fields: ["comments"] }] : [] } };
      if (c.method === "POST" && c.path === "/1013/subscribed_apps") { subscribed = true; return { body: { success: true } }; }
      return undefined;
    });
    subscribed = false; // Meta dropped the subscription some time after connecting
    const before = g.calls.filter((c) => c.method === "POST" && c.path === "/1013/subscribed_apps").length;
    const r = await api(cookie, "POST", "/accounts/1013/health");
    expect(r.data.health).toMatchObject({ token: "ok", subscribed: true });
    expect(g.calls.filter((c) => c.method === "POST" && c.path === "/1013/subscribed_apps").length).toBe(before + 1);
  });
});

describe("drafts", () => {
  it("keeps a new automation saved as a draft off until it goes live, with every field checked then", async () => {
    const { g, cookie } = await setup("1501");
    // Half-written: no name, no link. A draft is saved anyway, and it's off.
    const d = await api(cookie, "POST", "/accounts/1501/rules?draft=1", { name: "", keywords: ["guide"], link_text: "", link_url: "" });
    expect(d.status).toBe(200);
    const draftId = d.data.id as number;
    await postWebhook(commentHook("1501", { id: "C1", text: "guide", from: "U1" }));
    await drain("1501");
    expect(g.sends()).toHaveLength(0);
    const ov = (await api(cookie, "GET", "/accounts/1501/overview")).data;
    expect(ov.rules.find((r: any) => r.id === draftId)).toMatchObject({ published: false, active: false, draft: null, keywords: ["guide"], name: "" });
    expect((await api(cookie, "POST", "/accounts/1501/test", { text: "guide" })).data.rule).toBeNull();
    // The list's switch can't turn on something that was never checked.
    const on = await api(cookie, "PATCH", `/accounts/1501/rules/${draftId}`, { active: true });
    expect(on.status).toBe(409);
    expect(on.data.error).toMatch(/Go live/);
    // Saving the draft again updates the same row.
    expect((await api(cookie, "PUT", `/accounts/1501/rules/${draftId}?draft=1`, { name: "Guide", keywords: ["guide"] })).data.id).toBe(draftId);
    // Go live checks it like any automation.
    const bad = await api(cookie, "PUT", `/accounts/1501/rules/${draftId}`, { name: "Guide", keywords: ["guide"] });
    expect(bad.status).toBe(422);
    expect(bad.data.errors).toMatchObject({ link_url: expect.any(String) });
    expect((await api(cookie, "PUT", `/accounts/1501/rules/${draftId}`, { ...RULE, name: "Guide", keywords: ["guide"] })).status).toBe(200);
    await postWebhook(commentHook("1501", { id: "C2", text: "guide", from: "U2" }));
    await drain("1501");
    expect(g.sends()).toHaveLength(1);
    const after = (await api(cookie, "GET", "/accounts/1501/overview")).data.rules.find((r: any) => r.id === draftId);
    expect(after).toMatchObject({ published: true, active: true, draft: null, name: "Guide" });
  });

  it("keeps the live version answering while its draft waits, and sends the draft once it goes live", async () => {
    const { g, cookie, ruleId } = await setup("1502");
    const edit = { ...RULE, link_text: "The new guide is here", keywords: ["link", "guide"] };
    const d = await api(cookie, "PUT", `/accounts/1502/rules/${ruleId}?draft=1`, edit);
    expect(d.data).toMatchObject({ ok: true, id: ruleId, unchanged: false });
    await postWebhook(commentHook("1502", { id: "C1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1502", { id: "C2", text: "guide", from: "U2" }));
    await drain("1502");
    // The live version answered; the draft's new keyword didn't.
    expect(g.sends()).toHaveLength(1);
    expect(g.sends()[0].body.message.attachment.payload.text).toBe(RULE.link_text);
    let rule = (await api(cookie, "GET", "/accounts/1502/overview")).data.rules[0];
    expect(rule).toMatchObject({ published: true, active: true, link_text: RULE.link_text, draft: { link_text: "The new guide is here", keywords: ["link", "guide"] } });

    // A draft that's the live version again isn't kept.
    expect((await api(cookie, "PUT", `/accounts/1502/rules/${ruleId}?draft=1`, { ...RULE, opener_text: "", opener_button: "" })).data.unchanged).toBe(true);
    expect((await api(cookie, "GET", "/accounts/1502/overview")).data.rules[0].draft).toBeNull();
    // Discarding leaves the live version as it was.
    await api(cookie, "PUT", `/accounts/1502/rules/${ruleId}?draft=1`, edit);
    expect((await api(cookie, "DELETE", `/accounts/1502/rules/${ruleId}/draft`)).status).toBe(200);
    rule = (await api(cookie, "GET", "/accounts/1502/overview")).data.rules[0];
    expect(rule).toMatchObject({ draft: null, link_text: RULE.link_text, active: true });

    // Go live with the edit: the draft is gone and the new message goes out.
    await api(cookie, "PUT", `/accounts/1502/rules/${ruleId}?draft=1`, edit);
    expect((await api(cookie, "PUT", `/accounts/1502/rules/${ruleId}`, edit)).status).toBe(200);
    rule = (await api(cookie, "GET", "/accounts/1502/overview")).data.rules[0];
    expect(rule).toMatchObject({ draft: null, link_text: "The new guide is here", active: true, published: true });
    await postWebhook(commentHook("1502", { id: "C3", text: "guide", from: "U3" }));
    await drain("1502");
    expect(g.sends()).toHaveLength(2);
    expect(g.sends()[1].body.message.attachment.payload.text).toBe("The new guide is here");
  });

  it("keeps every line of a draft, even past the limits Go live checks", async () => {
    const { cookie, ruleId } = await setup("1503");
    const replies = Array.from({ length: 12 }, (_, i) => `Reply ${i + 1}`);
    await api(cookie, "PUT", `/accounts/1503/rules/${ruleId}?draft=1`, { ...RULE, public_replies: replies });
    expect((await api(cookie, "GET", "/accounts/1503/overview")).data.rules[0].draft.public_replies).toEqual(replies);
    const live = await api(cookie, "PUT", `/accounts/1503/rules/${ruleId}`, { ...RULE, public_replies: replies });
    expect(live.status).toBe(422);
    expect(live.data.errors.public_replies).toMatch(/up to 10/);
  });
});

describe("follow-up after the link is opened", () => {
  const ASK = { ...RULE, flow: "opener", opener_text: "Want the guide?", opener_button: "Send it", followup: true, followup_text: "Enjoy! Tell me how it goes." };

  /** Comment, tap, and the link that answers the tap. Returns the link that went out. */
  async function linkAfterTap(igId: string, g: ReturnType<typeof fakeGraph>, ruleId: number, user = "U1") {
    await postWebhook(commentHook(igId, { id: `C-${user}`, text: "link", from: user }));
    await drain(igId);
    await postWebhook(tapHook(igId, { mid: `P-${user}`, from: user, payload: `open:${ruleId}` }));
    await drain(igId);
    const last = g.sends().at(-1)!;
    expect(last.body.recipient).toEqual({ id: user });
    return last.body.message.attachment.payload.buttons[0].url as string;
  }

  it("sends the follow-up once, the first time a person opens their link", async () => {
    const { g, cookie, ruleId } = await setup("1601", ASK);
    const url = await linkAfterTap("1601", g, ruleId);
    expect(url).toMatch(new RegExp(`^${ORIGIN}/l/1601/${ruleId}/[A-Za-z0-9_-]{12}$`));
    expect(g.sends()).toHaveLength(2);

    // A link-preview bot opening it sends nothing.
    await SELF.fetch(url, { redirect: "manual", headers: { "user-agent": "facebookexternalhit/1.1" } });
    await drain("1601");
    expect(g.sends()).toHaveLength(2);

    const open = () => SELF.fetch(url, { redirect: "manual", headers: { "user-agent": "Mozilla/5.0 Instagram 300.0" } });
    const res = await open();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(RULE.link_url);
    await drain("1601");
    expect(g.sends()).toHaveLength(3);
    expect(g.sends()[2].body).toMatchObject({ recipient: { id: "U1" }, message: { text: ASK.followup_text } });

    // Opening it again doesn't send it again.
    await open();
    await drain("1601");
    expect(g.sends()).toHaveLength(3);
    // The plain counted link, and one with a code nobody has, still just open the link.
    expect((await SELF.fetch(`${ORIGIN}/l/1601/${ruleId}`, { redirect: "manual" })).status).toBe(302);
    expect((await SELF.fetch(`${ORIGIN}/l/1601/${ruleId}/AAAAAAAAAAAA`, { redirect: "manual" })).status).toBe(302);
    await drain("1601");
    expect(g.sends()).toHaveLength(3);

    const ov = (await api(cookie, "GET", "/accounts/1601/overview")).data;
    expect(ov.activity.find((a: any) => a.kind === "open")).toMatchObject({ status: "sent", rule: ASK.name, user_id: "U1" });
    // It's a message in a conversation they opened, so it doesn't use the hourly DM limit.
    expect(ov.usage.dm_hour).toBe(1);
    expect(ov.rules[0].stats.clicks).toBe(4);
  });

  it("sends nothing once the follow-up is turned off or the 24-hour window has closed", async () => {
    const { g, cookie, ruleId } = await setup("1602", ASK);
    const first = await linkAfterTap("1602", g, ruleId, "U1");
    const second = await linkAfterTap("1602", g, ruleId, "U2");
    expect(first).not.toBe(second);
    // U2's window closed before they opened it.
    await runInDurableObject(stubFor("1602"), (_o, state: DurableObjectState) => {
      state.storage.sql.exec(`UPDATE followups SET window_until = 1 WHERE user_id = 'U2'`);
    });
    await SELF.fetch(second, { redirect: "manual" });
    await drain("1602");
    expect(g.sends()).toHaveLength(4);
    // The follow-up is turned off before U1 opens theirs.
    expect((await api(cookie, "PUT", `/accounts/1602/rules/${ruleId}`, { ...ASK, followup: false })).status).toBe(200);
    expect((await SELF.fetch(first, { redirect: "manual" })).status).toBe(302);
    await drain("1602");
    expect(g.sends()).toHaveLength(4);
    // With it off, new links are plain counted links again.
    expect(await linkAfterTap("1602", g, ruleId, "U3")).toBe(`${ORIGIN}/l/1602/${ruleId}`);
  });

  it("sends it once per person, even when they tap again later and open the new link", async () => {
    const { g, cookie, ruleId } = await setup("1604", ASK);
    const first = await linkAfterTap("1604", g, ruleId, "U1");
    await SELF.fetch(first, { redirect: "manual" });
    await drain("1604");
    expect(g.sends()).toHaveLength(3);
    // An hour later they tap again: a new link, but no second follow-up.
    await runInDurableObject(stubFor("1604"), (_o, state: DurableObjectState) => {
      state.storage.sql.exec(`UPDATE taps SET created_at = created_at - 3600000`);
    });
    await postWebhook(tapHook("1604", { mid: "P-again", from: "U1", payload: `open:${ruleId}` }));
    await drain("1604");
    const second = g.sends().at(-1)!.body.message.attachment.payload.buttons[0].url as string;
    expect(second).not.toBe(first);
    await SELF.fetch(second, { redirect: "manual" });
    await drain("1604");
    expect(g.sends()).toHaveLength(4);
    const opens = (await api(cookie, "GET", "/accounts/1604/overview")).data.activity.filter((a: any) => a.kind === "open");
    expect(opens.map((a: any) => a.status).sort()).toEqual(["sent", "skipped"]);
  });

  it("explains when a follow-up can't be sent, and keeps it in drafts", async () => {
    const { cookie, ruleId } = await setup("1603");
    const direct = await api(cookie, "PUT", `/accounts/1603/rules/${ruleId}`, { ...ASK, flow: "direct" });
    expect(direct.status).toBe(422);
    expect(direct.data.errors.followup).toMatch(/Ask first/);
    const uncounted = await api(cookie, "PUT", `/accounts/1603/rules/${ruleId}`, { ...ASK, track_clicks: false });
    expect(uncounted.data.errors.followup).toMatch(/Count link opens/);
    const empty = await api(cookie, "PUT", `/accounts/1603/rules/${ruleId}`, { ...ASK, followup_text: "  " });
    expect(empty.data.errors).toEqual({ followup_text: expect.any(String) });
    // A draft keeps it, whatever else is unfinished, and the text survives the switch being off.
    expect((await api(cookie, "PUT", `/accounts/1603/rules/${ruleId}?draft=1`, { ...ASK, flow: "direct" })).status).toBe(200);
    let rule = (await api(cookie, "GET", "/accounts/1603/overview")).data.rules[0];
    expect(rule.draft).toMatchObject({ followup: true, followup_text: ASK.followup_text });
    expect((await api(cookie, "PUT", `/accounts/1603/rules/${ruleId}`, { ...ASK, followup: false })).status).toBe(200);
    rule = (await api(cookie, "GET", "/accounts/1603/overview")).data.rules[0];
    expect(rule).toMatchObject({ followup: false, followup_text: ASK.followup_text, draft: null });
  });
});

describe("liking the comment", () => {
  it("likes the comment once its DM has gone out, and only when asked to", async () => {
    const { g, cookie, ruleId } = await setup("1701", { ...RULE, like_comment: true });
    await postWebhook(commentHook("1701", { id: "C1", text: "link", from: "U1" }));
    await postWebhook(commentHook("1701", { id: "C2", text: "hello", from: "U2" })); // no keyword: no DM, no like
    await drain("1701");
    expect(g.sends()).toHaveLength(1);
    expect(g.likes()).toHaveLength(1);
    expect(g.likes()[0]).toMatchObject({ host: "graph.facebook.com", path: "/1701/likes" });
    expect(g.likes()[0].query.get("comment_id")).toBe("C1");
    let ov = (await api(cookie, "GET", "/accounts/1701/overview")).data;
    expect(ov.activity.find((a: any) => a.id === "C1")).toMatchObject({ status: "sent", like_status: "liked" });
    expect(ov.rules[0].like_comment).toBe(true);
    // Turned off: the next comment is answered but not liked.
    expect((await api(cookie, "PUT", `/accounts/1701/rules/${ruleId}`, { ...RULE, like_comment: false })).status).toBe(200);
    await postWebhook(commentHook("1701", { id: "C3", text: "link", from: "U3" }));
    await drain("1701");
    expect(g.sends()).toHaveLength(2);
    expect(g.likes()).toHaveLength(1);
    ov = (await api(cookie, "GET", "/accounts/1701/overview")).data;
    expect(ov.activity.find((a: any) => a.id === "C3").like_status).toBeNull();
  });

  it("keeps liking when only some comments are refused, like private accounts' ones", async () => {
    const privateOnes = new Set(["C3", "C6", "C9"]);
    const { g, cookie } = await setup("1703", { ...RULE, like_comment: true }, (c) =>
      c.path === "/1703/likes" && privateOnes.has(c.query.get("comment_id") ?? "")
        ? { status: 400, body: { error: { code: 10, message: "Application does not have permission for this action" } } }
        : undefined,
    );
    for (let i = 1; i <= 10; i++) await postWebhook(commentHook("1703", { id: `C${i}`, text: "link", from: `U${i}` }));
    for (let i = 0; i < 2; i++) await drain("1703");
    expect(g.sends()).toHaveLength(10);
    expect(g.likes()).toHaveLength(10);
    const ov = (await api(cookie, "GET", "/accounts/1703/overview")).data;
    expect(ov.activity.filter((a: any) => a.like_status === "liked")).toHaveLength(7);
    expect(ov.status.likes_paused_until).toBeNull();
    expect(ov.usage).toMatchObject({ like_hour: 10, like_day: 10 });
  });

  it("stops trying for an hour when the token keeps being refused, and the DMs carry on", async () => {
    const { g, cookie } = await setup("1702", { ...RULE, like_comment: true }, (c) =>
      c.path === "/1702/likes" ? { status: 403, body: { error: { code: 200, message: "Requires instagram_manage_engagement permission" } } } : undefined,
    );
    for (let i = 1; i <= 4; i++) await postWebhook(commentHook("1702", { id: `C${i}`, text: "link", from: `U${i}` }));
    await drain("1702");
    expect(g.sends()).toHaveLength(4);
    expect(g.likes()).toHaveLength(3);
    const ov = (await api(cookie, "GET", "/accounts/1702/overview")).data;
    expect(ov.status.paused_until).toBeNull();
    const fourth = ov.activity.find((a: any) => a.id === "C4");
    expect(fourth.status).toBe("sent");
    expect(fourth.like_status).toMatch(/^skipped: .*instagram_manage_engagement/);
    expect(ov.status.likes_paused_until).toEqual(expect.any(Number));
    // Connecting again with a new token ends the hold.
    expect((await api(cookie, "POST", "/accounts/connect", { token: TOKEN })).status).toBe(200);
    expect((await api(cookie, "GET", "/accounts/1702/overview")).data.status.likes_paused_until).toBeNull();
  });
});

describe("plain link, so Instagram shows the page's picture", () => {
  const PIC = { ...RULE, link_picture: true };
  const PAGE = {
    "https://example.org/guide": `<!doctype html><html><head><title>Fallback title</title>
      <meta property="og:title" content="The Guide &amp; More">
      <meta property="og:image" content="/img/cover.jpg?w=1200&amp;h=630"></head><body>…</body></html>`,
  };

  it("ask first: the link goes alone as plain text, then the message", async () => {
    const { g, ruleId } = await setup("1801", { ...PIC, flow: "opener", opener_text: "Want it?", opener_button: "Send it" });
    await postWebhook(commentHook("1801", { id: "C1", text: "link", from: "U1" }));
    await drain("1801");
    expect(g.sends()[0].body.message.attachment.payload.template_type).toBe("button");
    await postWebhook(tapHook("1801", { mid: "P1", from: "U1", payload: `open:${ruleId}` }));
    await drain("1801");
    const [, link, text] = g.sends();
    expect(link.body.recipient).toEqual({ id: "U1" });
    expect(link.body.message.text).toMatch(new RegExp(`^${ORIGIN}/l/1801/${ruleId}\\?v=[0-9a-z]+$`));
    expect(text.body.message).toEqual({ text: "Here's the guide" });
    expect(g.sends()).toHaveLength(3);
    // Instagram reads the link to show the picture: it already leads to the page, and isn't counted as an open.
    const bot = await SELF.fetch(link.body.message.text, { redirect: "manual", headers: { "user-agent": "facebookexternalhit/1.1" } });
    expect(bot.status).toBe(302);
    expect(bot.headers.get("location")).toBe("https://example.org/guide");
  });

  it("a counted link leads to the new page as soon as it goes out, even right after an edit", async () => {
    const { g, cookie, ruleId } = await setup("1802", { ...PIC, flow: "opener", opener_text: "Want it?", opener_button: "Send it" });
    await postWebhook(commentHook("1802", { id: "C1", text: "link", from: "U1" }));
    await drain("1802");
    await postWebhook(tapHook("1802", { mid: "P1", from: "U1", payload: `open:${ruleId}` }));
    await drain("1802");
    expect((await api(cookie, "PUT", `/accounts/1802/rules/${ruleId}`, { ...PIC, flow: "opener", opener_text: "Want it?", opener_button: "Send it", link_url: "https://example.org/new" })).status).toBe(200);
    // Until a DM carries the new link, the counted link still leads to the old one.
    const before = await SELF.fetch(`${ORIGIN}/l/1802/${ruleId}`, { redirect: "manual", headers: { "user-agent": "facebookexternalhit/1.1" } });
    expect(before.headers.get("location")).toBe("https://example.org/guide");
    await postWebhook(commentHook("1802", { id: "C2", text: "link", from: "U2" }));
    await drain("1802");
    await postWebhook(tapHook("1802", { mid: "P2", from: "U2", payload: `open:${ruleId}` }));
    await drain("1802");
    const after = await SELF.fetch(`${ORIGIN}/l/1802/${ruleId}`, { redirect: "manual", headers: { "user-agent": "facebookexternalhit/1.1" } });
    expect(after.headers.get("location")).toBe("https://example.org/new");
    // A new link gets a new address tag, so Instagram looks the new page up instead of reusing the old picture.
    const links = g.sends().filter((x) => x.body.message.text?.includes(`/l/1802/${ruleId}`)).map((x) => x.body.message.text);
    expect(links).toHaveLength(2);
    expect(links[0]).not.toBe(links[1]);
  });

  it("without Ask first, the text and the link share the one message Instagram allows", async () => {
    const { g, ruleId } = await setup("1803", PIC);
    await postWebhook(commentHook("1803", { id: "C1", text: "link", from: "U1" }));
    await drain("1803");
    expect(g.sends()).toHaveLength(1);
    expect(g.sends()[0].body.recipient).toEqual({ comment_id: "C1" });
    expect(g.sends()[0].body.message.text).toMatch(new RegExp(`^Here's the guide\n\n${ORIGIN}/l/1803/${ruleId}\\?v=[0-9a-z]+$`));
  });

  it("with {link} in the message, the link goes where it's typed, in one message", async () => {
    const { g, ruleId } = await setup("1804", { ...PIC, flow: "opener", opener_text: "Want it?", opener_button: "Send it", link_text: "Here: {link} enjoy", track_clicks: false });
    await postWebhook(commentHook("1804", { id: "C1", text: "link", from: "U1" }));
    await drain("1804");
    await postWebhook(tapHook("1804", { mid: "P1", from: "U1", payload: `open:${ruleId}` }));
    await drain("1804");
    expect(g.sends()).toHaveLength(2);
    expect(g.sends()[1].body.message).toEqual({ text: "Here: https://example.org/guide enjoy" });
  });

  it("if the message after the link fails, the link isn't sent again", async () => {
    const { g, cookie, ruleId } = await setup("1805", { ...PIC, flow: "opener", opener_text: "Want it?", opener_button: "Send it" }, (c) =>
      c.method === "POST" && c.path.endsWith("/messages") && c.body.message.text === "Here's the guide"
        ? { status: 400, body: { error: { code: 100, message: "(#100) Something about the message" } } }
        : undefined);
    await postWebhook(commentHook("1805", { id: "C1", text: "link", from: "U1" }));
    await drain("1805");
    await postWebhook(tapHook("1805", { mid: "P1", from: "U1", payload: `open:${ruleId}` }));
    await drain("1805");
    await drain("1805");
    const links = g.sends().filter((x) => x.body.message.text?.includes("/l/1805/"));
    expect(links).toHaveLength(1);
    const ov = (await api(cookie, "GET", "/accounts/1805/overview")).data;
    const tap = ov.activity.find((a: any) => a.kind === "tap");
    expect(tap.status).toBe("sent");
    expect(tap.detail).toContain("Link sent");
  });

  it("with the picture off, the link is a button, and a missing button name is filled in only when it's on", async () => {
    const { g, cookie } = await setup("1806", RULE);
    await postWebhook(commentHook("1806", { id: "C1", text: "link", from: "U1" }));
    await drain("1806");
    expect(g.sends()[0].body.message.attachment.payload.template_type).toBe("button");
    expect((await api(cookie, "POST", "/accounts/1806/rules", { ...RULE, name: "B", keywords: ["b"], link_button: "" })).status).toBe(422);
    expect((await api(cookie, "POST", "/accounts/1806/rules", { ...PIC, name: "C", keywords: ["c"], link_button: "" })).status).toBe(200);
  });

  it("shows the editor what the page will look like, following redirects", async () => {
    const { cookie } = await setup("1807", RULE, undefined, { "https://example.org/go": { status: 301, body: "", location: "/guide" }, ...PAGE });
    const r = await api(cookie, "GET", `/link-preview?url=${encodeURIComponent("https://example.org/go")}`);
    expect(r.data).toEqual({ image: "https://example.org/img/cover.jpg?w=1200&h=630", title: "The Guide & More", found: true });
    const bad = await api(cookie, "GET", `/link-preview?url=${encodeURIComponent("javascript:alert(1)")}`);
    expect(bad.data).toEqual({ image: null, title: null, found: false });
  });
});

describe("comments you replied to by hand", () => {
  it("sends the DM to people you answered before the automation went live, and no second public reply", async () => {
    const now = new Date().toISOString();
    const { g, cookie } = await setup("1901", { ...RULE, media_id: "M1" }, (c) =>
      c.method === "GET" && c.path === "/M1/comments"
        ? {
            body: {
              data: [
                { id: "C1", text: "need this", timestamp: now, from: { id: "U1", username: "ann" }, replies: { data: [{ id: "R1", text: "Sending!", from: { id: "1901", username: "brand" } }] } },
                { id: "C2", text: "cool", timestamp: now, from: { id: "U2", username: "bob" } },
                { id: "C3", text: "me too", timestamp: now, from: { id: "U3", username: "cy" }, replies: { data: [{ id: "R3", text: "thanks", from: { id: "U9", username: "other" } }] } },
                { id: "C4", text: "comment the word", timestamp: now, from: { id: "1901", username: "brand" } },
              ],
            },
          }
        : undefined,
    );
    const look = await api(cookie, "POST", "/accounts/1901/replied", { media_id: "M1" });
    expect(look.status).toBe(200);
    expect(look.data).toMatchObject({ ok: true, rule: "Free guide", comments_read: 4, queued: 0 });
    expect(look.data.comments).toEqual([expect.objectContaining({ id: "C1", username: "ann", your_reply: "Sending!", state: "will send" })]);
    expect(g.sends()).toHaveLength(0);

    const sent = await api(cookie, "POST", "/accounts/1901/replied", { media_id: "M1", send: true, contains: "sending" });
    expect(sent.data).toMatchObject({ ok: true, queued: 1 });
    await drain("1901");
    expect(g.sends().map((s) => s.body.recipient)).toEqual([{ comment_id: "C1" }]);
    expect(g.replies()).toHaveLength(0);
    const ov = (await api(cookie, "GET", "/accounts/1901/overview")).data;
    expect(ov.activity.find((a: any) => a.id === "C1")).toMatchObject({ status: "sent", public_status: "skipped: you had already replied to this comment" });

    // Asked again: nothing goes out twice.
    const again = await api(cookie, "POST", "/accounts/1901/replied", { media_id: "M1", send: true });
    expect(again.data.queued).toBe(0);
    expect(again.data.comments[0].state).toMatch(/^already handled/);
  });

  it("refuses a post with no automation on it", async () => {
    const { cookie } = await setup("1902", { ...RULE, media_id: "M1" });
    const r = await api(cookie, "POST", "/accounts/1902/replied", { media_id: "M9", send: true });
    expect(r.status).toBe(422);
    expect(r.data.error).toMatch(/No live automation/);
  });
});
