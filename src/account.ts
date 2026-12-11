import { DurableObject } from "cloudflare:workers";
import { seal, unseal } from "./crypto";
import * as graph from "./graph";
import type { GraphCreds, GraphError, GraphResult, OutMessage } from "./graph";
import { pickRule, pickVariant } from "./match";
import { cleanDraft, sameAsLive, validateRule, type FieldErrors } from "./validate";
import { limitsFrom } from "./types";
import type { DiscoveredAccount, Env, IngestBatch, LoginMode, Rule, RuleDraft } from "./types";

/**
 * One Durable Object per connected Instagram account. It owns everything about that
 * account in its own SQLite database: token, automations, the send queue, rate budgets
 * and stats. Being single-threaded and strongly consistent, it can't double-send a DM
 * or overrun a budget, and its alarm drains the queue exactly when sending is allowed.
 *
 * Multi-tenant later = more of these objects. Nothing in here is global.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "dm": a first DM, a private reply to a comment (Meta caps these per hour). "msg": a message in a conversation the person opened, like the link after a tap. */
type SendKind = "dm" | "msg" | "public" | "like";
const MAX_ITEMS_PER_RUN = 100;         // rows looked at per alarm run (sends and cheap skips)
const SUBREQUESTS_PER_RUN = 45;        // Workers Free allows 50 outbound calls per invocation
const CALLS_PER_ITEM = 6;              // worst case for one comment: Page route, account route, plain-text retry, public reply, like
const PRIVATE_REPLY_MAX_AGE = 6.5 * DAY; // Meta allows a private reply within 7 days
const TAP_MAX_AGE = 23 * HOUR;          // follow-ups must land inside the 24h window
const STUCK_AFTER = 5 * MINUTE;         // a "sending" row older than this was interrupted
const MEDIA_CACHE_MS = 10 * MINUTE;     // Graph calls share a small app budget; cache media
const REPLIED_MAX_PAGES = 20;          // "answer the comments I replied to" reads at most 20 pages of 50 comments
const HOOKLOG_KEEP = 100;
const QUIET_KEEP = 30;                 // webhooks that needed no answer, kept in memory while the dashboard isn't open
const TOUCH_EVERY = MINUTE;            // "last webhook at" style timestamps are written at most this often
const QUEUE_COUNT_CAP = 100;           // the dashboard says "100+" rather than counting a long queue on every poll
// Instagram refusing the DM for several comments in a row means the account can't DM right now
// (a messaging limit on the account), not that those comments are gone. Pause, keep them, try again.
const DM_BLOCK_FIRST = 30 * MINUTE;    // first pause
const DM_BLOCK_MAX = 2 * HOUR;         // the pause doubles while it lasts, up to this
const GENTLE_FOR = DAY;                // once DMs work again, go slowly for this long
const GENTLE_GAP = 30_000;              // the backlog's gap to start with (30 s); doubles each time Meta says slow down
const GENTLE_GAP_MAX = 8 * MINUTE;
const USAGE_HIGH = 70;                 // Meta's usage gauge (percent of the hourly allowance) at which the backlog, public replies and likes wait
const USAGE_FULL = 85;                 // ...and new comments too, so the links people tapped for aren't stuck behind a long stop
const USAGE_FRESH = 10 * MINUTE;       // a reading this old says nothing: let one backlog DM go and read it again             // at most one first DM per this, while going slowly
const CATCH_UP_AFTER = HOUR;           // a comment older than this when its DM goes out gets the DM only: no public reply, no like
const COMMENT_REFUSED = "Instagram wouldn't take a DM for this comment. It may have been deleted or hidden, or another tool already answered it.";
// For a comment a block held back, refused again after DMs worked: about this comment, so it doesn't count towards a new block.
const COMMENT_STILL_REFUSED = "Instagram still wouldn't take a DM for this comment after DMs worked again. It may have been deleted or hidden, or another tool already answered it.";
const DM_BLOCK_REASON = "Instagram is refusing DMs for every new comment, so your account is probably limited. Check Instagram › Settings › Account status. Skedwave tries one DM at a time until it works again, then goes slowly for a day.";
const DM_BLOCK_WAIT = "Waiting: Instagram is refusing DMs right now. Tries again on its own.";

/** Schema migrations, applied in order. Never edit a shipped one; append. */
const MIGRATIONS: string[][] = [
  [
    `CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      media_id TEXT, media_permalink TEXT, media_thumb TEXT, media_caption TEXT,
      media_alt_ids TEXT NOT NULL DEFAULT '[]',
      match_mode TEXT NOT NULL DEFAULT 'word',
      keywords TEXT NOT NULL DEFAULT '[]',
      public_replies TEXT NOT NULL DEFAULT '[]',
      flow TEXT NOT NULL DEFAULT 'direct',
      opener_text TEXT, opener_button TEXT,
      link_text TEXT NOT NULL, link_url TEXT NOT NULL, link_button TEXT NOT NULL,
      track_clicks INTEGER NOT NULL DEFAULT 1,
      once_per_user INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`,
    // One row per matched comment. The primary key is the dedup guard against Meta's
    // retries (up to 36h); status + next_at make it the send queue.
    `CREATE TABLE events (
      comment_id TEXT PRIMARY KEY,
      rule_id INTEGER NOT NULL,
      media_id TEXT, original_media_id TEXT, user_id TEXT NOT NULL, username TEXT, text TEXT,
      status TEXT NOT NULL, detail TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      dm_mid TEXT, fallback INTEGER NOT NULL DEFAULT 0,
      public_reply_id TEXT, public_status TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`,
    // Every index costs a row written per insert, so there are only the ones queries need.
    `CREATE INDEX events_due ON events(status, next_at)`,
    `CREATE INDEX events_created ON events(created_at)`,
    `CREATE INDEX events_public_reply ON events(public_reply_id) WHERE public_reply_id IS NOT NULL`,
    // Button taps ("Send me the link"). The message id dedups Meta's retries.
    `CREATE TABLE taps (
      mid TEXT PRIMARY KEY,
      rule_id INTEGER NOT NULL, user_id TEXT NOT NULL,
      status TEXT NOT NULL, detail TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX taps_due ON taps(status, next_at)`,
    `CREATE INDEX taps_user ON taps(user_id, rule_id, created_at)`,
    `CREATE INDEX taps_created ON taps(created_at)`,
    // Who has already been sent each automation's link. Kept forever (history is pruned),
    // so "once per person" really means once.
    `CREATE TABLE served (rule_id INTEGER NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (rule_id, user_id)) WITHOUT ROWID`,
    // Every call to Meta that sends something, for the hourly/daily budgets. err is the
    // classified error kind, so pauses count only the failures that mean something.
    `CREATE TABLE sends (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ok INTEGER NOT NULL, err TEXT, code INTEGER, subcode INTEGER, created_at INTEGER NOT NULL)`,
    `CREATE INDEX sends_kind_time ON sends(kind, created_at)`,
    `CREATE TABLE rule_stats (rule_id INTEGER PRIMARY KEY, matched INTEGER NOT NULL DEFAULT 0, dms INTEGER NOT NULL DEFAULT 0, links INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0)`,
    // The last webhooks received, so setup can be checked live from the dashboard.
    `CREATE TABLE hooklog (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, who TEXT, text TEXT, outcome TEXT)`,
  ],
  [
    // A tracked link redirects to the URL that actually went out in a DM, so an edited
    // link that hasn't been sent yet can't be read by guessing /l/ addresses.
    `ALTER TABLE rules ADD COLUMN live_url TEXT`,
    `UPDATE rules SET live_url = link_url WHERE id IN (SELECT rule_id FROM rule_stats WHERE dms + links > 0)`,
  ],
  [
    // "Is another comment from this person still in flight?" reads only that person's rows.
    `CREATE INDEX events_person ON events(user_id, rule_id)`,
    // Meta refused the button for this tap: the next try sends the plain text straight away.
    `ALTER TABLE taps ADD COLUMN fallback INTEGER NOT NULL DEFAULT 0`,
  ],
  [
    // Drafts. Edits to a live automation saved as a draft sit in `draft` while the live
    // version keeps answering. A new automation saved as a draft is a row that has never
    // gone live (published = 0); it stays off until Go live.
    `ALTER TABLE rules ADD COLUMN draft TEXT`,
    `ALTER TABLE rules ADD COLUMN published INTEGER NOT NULL DEFAULT 1`,
  ],
  [
    // One more message the first time someone opens the link (Ask first only, inside the
    // conversation their tap opened). Their link carries a code that says who opened it.
    `ALTER TABLE rules ADD COLUMN followup INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE rules ADD COLUMN followup_text TEXT`,
    // The code that went out with a tap's link, so a retry sends the same one.
    `ALTER TABLE taps ADD COLUMN link_code TEXT`,
    // One row per link that went out with a code. "waiting" until it's opened (next_at is
    // when the 24h window closes), then a send queue like taps.
    `CREATE TABLE followups (
      code TEXT PRIMARY KEY,
      rule_id INTEGER NOT NULL, user_id TEXT NOT NULL,
      status TEXT NOT NULL, detail TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      window_until INTEGER NOT NULL,
      opened_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX followups_due ON followups(status, next_at)`,
    `CREATE INDEX followups_opened ON followups(opened_at) WHERE opened_at IS NOT NULL`,
  ],
  [
    // "Has this person had this follow-up already?" reads only their rows.
    `CREATE INDEX followups_person ON followups(user_id, rule_id)`,
  ],
  [
    // Like the comment once the DM has gone out. like_status says how that went, like public_status.
    `ALTER TABLE rules ADD COLUMN like_comment INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE events ADD COLUMN like_status TEXT`,
  ],
  [
    // The link goes out as a plain link, so Instagram shows the page's picture and title, like
    // a link sent from the app. On for every automation, old ones too. (The other four columns
    // are from a first try that sent a picture card. They're unused, kept so this step stays
    // the same everywhere it already ran.)
    `ALTER TABLE rules ADD COLUMN link_picture INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE rules ADD COLUMN link_image TEXT`,
    `ALTER TABLE rules ADD COLUMN link_title TEXT`,
    `ALTER TABLE rules ADD COLUMN link_meta_url TEXT`,
    `ALTER TABLE rules ADD COLUMN link_meta_at INTEGER`,
  ],
  [
    // Finds the new comments in a long queue, so they can go ahead of the backlog from a pause.
    `CREATE INDEX events_waiting_new ON events(status, created_at)`,
  ],
  [
    // A comment you had already answered by hand, queued afterwards: it gets the DM only, no public reply.
    `ALTER TABLE events ADD COLUMN replied INTEGER NOT NULL DEFAULT 0`,
  ],
];

type StatField = "matched" | "dms" | "links" | "clicks" | "failed";
type PauseKind = "throttle" | "blocked" | "token" | "account_block" | "dm_block" | "permission" | "manual";

interface RuleRow extends Record<string, SqlStorageValue> {
  id: number; name: string; active: number; media_id: string | null; media_permalink: string | null; media_thumb: string | null;
  media_caption: string | null; media_alt_ids: string; match_mode: string; keywords: string; public_replies: string; flow: string;
  opener_text: string | null; opener_button: string | null; link_text: string; link_url: string; link_button: string;
  track_clicks: number; once_per_user: number; created_at: number; updated_at: number; live_url: string | null;
  draft: string | null; published: number; followup: number; followup_text: string | null; like_comment: number;
  link_picture: number;
}

interface EventRow extends Record<string, SqlStorageValue> {
  comment_id: string; rule_id: number; media_id: string | null; original_media_id: string | null; user_id: string; username: string | null; text: string | null;
  status: string; detail: string | null; attempts: number; next_at: number; dm_mid: string | null; fallback: number;
  public_reply_id: string | null; public_status: string | null; created_at: number; updated_at: number; like_status: string | null;
  replied: number;
}

interface TapRow extends Record<string, SqlStorageValue> {
  mid: string; rule_id: number; user_id: string; status: string; detail: string | null; attempts: number;
  next_at: number; created_at: number; updated_at: number; fallback: number; link_code: string | null;
}

interface FollowupRow extends Record<string, SqlStorageValue> {
  code: string; rule_id: number; user_id: string; status: string; detail: string | null; attempts: number;
  next_at: number; window_until: number; opened_at: number | null; created_at: number; updated_at: number;
}

/** The send queues, and the column that names a row in each. */
const QUEUE_KEY = { events: "comment_id", taps: "mid", followups: "code" } as const;
type Queue = keyof typeof QUEUE_KEY;

export interface MediaList {
  items: { id: string; caption: string; type: string | null; thumb: string | null; permalink: string | null; timestamp: string | null; children?: string[] }[];
  error?: string;
}

export interface Health {
  checked_at?: number;
  token?: "ok" | "expired" | "error";
  token_detail?: string;
  subscribed?: boolean;
  subscription_detail?: string;
  page_subscribed?: boolean | null;
  other_apps?: string[];
}

const parseList = (v: string): string[] => {
  try {
    const x = JSON.parse(v);
    return Array.isArray(x) ? x.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
};

const parseDraft = (v: string | null): RuleDraft | null => {
  if (!v) return null;
  try {
    const x = JSON.parse(v);
    return x && typeof x === "object" && !Array.isArray(x) ? cleanDraft(x) : null;
  } catch {
    return null;
  }
};

function toRule(r: RuleRow): Rule {
  return {
    ...r,
    published: !!r.published,
    draft: parseDraft(r.draft),
    active: !!r.active,
    media_alt_ids: parseList(r.media_alt_ids),
    match_mode: r.match_mode as Rule["match_mode"],
    keywords: parseList(r.keywords),
    public_replies: parseList(r.public_replies),
    flow: r.flow as Rule["flow"],
    track_clicks: !!r.track_clicks,
    once_per_user: !!r.once_per_user,
    followup: !!r.followup,
    like_comment: !!r.like_comment,
    link_picture: !!r.link_picture,
  };
}

export class AccountDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private migrated = false;
  private rulesCache: Rule[] | null = null;
  private credsCache: GraphCreds | null = null;
  /** Outbound calls made in the current alarm run, to stay under the subrequest cap. */
  private calls = 0;
  /**
   * DMs sent in the last hour, counted at `at` and kept up to date by logSend. Recounting
   * on every webhook would read up to DM_PER_HOUR rows each time, which adds up fast
   * against the daily read quota during a burst. Lost on eviction, which only means one recount.
   */
  private dmCount: { at: number; n: number } | null = null;
  /** Running counts for usedIn, by "kind:span". */
  private sendCounts = new Map<string, { at: number; n: number }>();
  /** While the hourly budget is full: when its next slot frees. No comment's DM can go out before then (a tap's link can). */
  private slotFreeAt = 0;
  /** When the last message of any kind (first DM, tap link, follow-up) was tried. After a restart it's read back from `sends`. */
  private lastMsgAt = 0;
  private gapLoaded = false;
  /** The gap after that message: DM_MIN_GAP_SECONDS (20 s). */
  private msgGap = 0;
  /** Meta's latest usage reading. In memory: every answer brings a new one. */
  private usage = { percent: 0, at: 0, detail: "" };
  private usageLoaded = false;
  /** How long Meta takes to answer each kind of message, in memory, to see what uses its time allowance. */
  private sendTimes = new Map<string, { n: number; ms: number; max: number }>();

  private timeSend(message: OutMessage, ms: number) {
    const kind = "text" in message ? "plain text" : `${message.attachment.payload.template_type} message`;
    const t = this.sendTimes.get(kind) ?? { n: 0, ms: 0, max: 0 };
    this.sendTimes.set(kind, { n: t.n + 1, ms: t.ms + ms, max: Math.max(t.max, ms) });
    console.log(`meta-time ${kind}: ${ms} ms, usage ${this.usage.percent}% (${this.usage.detail})`);
  }

  private loadUsage() {
    if (this.usageLoaded) return;
    this.usageLoaded = true;
    try {
      const u = JSON.parse(this.kv("usage") ?? "null") as { percent: number; at: number; detail: string } | null;
      if (u && Number.isFinite(u.percent) && Number.isFinite(u.at)) this.usage = u;
    } catch {
      /* nothing saved */
    }
  }
  /** Until when the dashboard is open. Comments that need no answer are only logged then. */
  private watchingUntil = 0;
  /** Post id from a webhook (or "comment:<id>" when it named none) → the post the comment is really on. */
  private postOf = new Map<string, string>();
  /** Webhooks that needed no answer while the dashboard wasn't open. Memory only. */
  private quiet: { at: number; kind: string; who: string | null; text: string; outcome: string }[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  /* ================================================================ plumbing */

  private migrate() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL)`);
    const row = this.sql.exec<{ version: number }>(`SELECT version FROM _schema LIMIT 1`).toArray()[0];
    let version = row?.version ?? 0;
    if (!row) this.sql.exec(`INSERT INTO _schema (version) VALUES (0)`);
    for (; version < MIGRATIONS.length; version++) {
      this.ctx.storage.transactionSync(() => {
        for (const stmt of MIGRATIONS[version]) this.sql.exec(stmt);
        this.sql.exec(`UPDATE _schema SET version = ?`, version + 1);
      });
    }
    this.migrated = true;
  }

  private ready() {
    if (!this.migrated) this.migrate();
  }

  private kv(key: string): string | null {
    return this.sql.exec<{ value: string }>(`SELECT value FROM kv WHERE key = ?`, key).toArray()[0]?.value ?? null;
  }

  private num(key: string): number {
    const v = Number(this.kv(key));
    return Number.isFinite(v) ? v : 0;
  }

  private setKv(key: string, value: string | number | null) {
    if (value === null) this.sql.exec(`DELETE FROM kv WHERE key = ?`, key);
    else
      this.sql.exec(
        `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        key, String(value), Date.now(),
      );
  }

  private health(): Health {
    try {
      return JSON.parse(this.kv("health") ?? "{}") as Health;
    } catch {
      return {};
    }
  }

  private setHealth(patch: Health) {
    this.setKv("health", JSON.stringify({ ...this.health(), ...patch }));
  }

  private async creds(): Promise<GraphCreds | null> {
    if (this.credsCache) return this.credsCache;
    const igId = this.kv("ig_id");
    const token = this.kv("token");
    if (!igId || !token) return null;
    const pageToken = this.kv("page_token");
    let plain: string, pagePlain: string | null;
    try {
      plain = await unseal(this.env.ENCRYPTION_KEY, token);
      pagePlain = pageToken ? await unseal(this.env.ENCRYPTION_KEY, pageToken) : null;
    } catch {
      // Wrong ENCRYPTION_KEY or a damaged value. Stop cleanly and say so, instead of
      // failing every alarm with nothing on the dashboard.
      const why = "Couldn't decrypt the stored token. If ENCRYPTION_KEY changed, connect the account again.";
      if (this.health().token !== "error") this.setHealth({ token: "error", token_detail: why });
      if (this.kv("pause_kind") !== "token") this.pause("token", 30 * DAY, why);
      return null;
    }
    this.credsCache = {
      mode: (this.kv("mode") as LoginMode) ?? "unified",
      igId,
      token: plain,
      pageId: this.kv("page_id"),
      pageToken: pagePlain,
      version: this.env.GRAPH_VERSION || "v27.0",
      baseOverride: this.env.GRAPH_BASE_OVERRIDE,
      onUsage: (percent, detail) => this.noteUsage(percent, detail),
    };
    return this.credsCache;
  }

  private rules(): Rule[] {
    if (!this.rulesCache) this.rulesCache = this.sql.exec<RuleRow>(`SELECT * FROM rules ORDER BY id`).toArray().map(toRule);
    return this.rulesCache;
  }

  private rule(id: number): Rule | undefined {
    return this.rules().find((r) => r.id === id);
  }

  private bump(ruleId: number, field: StatField, by = 1) {
    // field comes from a fixed union, never from input.
    this.sql.exec(
      `INSERT INTO rule_stats (rule_id, ${field}) VALUES (?, ?) ON CONFLICT(rule_id) DO UPDATE SET ${field} = ${field} + excluded.${field}`,
      ruleId, by,
    );
  }

  private hook(kind: string, who: string | null | undefined, text: string | null | undefined, outcome: string) {
    const id = this.sql.exec<{ id: number }>(
      `INSERT INTO hooklog (at, kind, who, text, outcome) VALUES (?, ?, ?, ?, ?) RETURNING id`,
      Date.now(), kind, who ?? null, (text ?? "").slice(0, 200), outcome,
    ).one().id;
    // Ids only grow, so trimming by id keeps the newest rows, whatever happened before.
    if (id % 10 === 0) this.sql.exec(`DELETE FROM hooklog WHERE id <= ?`, id - HOOKLOG_KEEP);
  }

  /**
   * A webhook that needed no answer. Stored while the dashboard is open; otherwise kept in
   * memory only (it costs no rows, and is lost when the account's instance restarts).
   */
  private note(watching: boolean, kind: string, who: string | null | undefined, text: string | null | undefined, outcome: string) {
    if (watching) return this.hook(kind, who, text, outcome);
    this.quiet.push({ at: Date.now(), kind, who: who ?? null, text: (text ?? "").slice(0, 200), outcome });
    if (this.quiet.length > QUIET_KEEP) this.quiet.splice(0, this.quiet.length - QUIET_KEEP);
  }

  /** Write a "last seen" timestamp, but at most once a minute: each write counts against the daily row budget. */
  private touch(key: string, now: number) {
    if (now - this.num(key) > TOUCH_EVERY) this.setKv(key, now);
  }

  private countSends(kind: SendKind, since: number): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM sends WHERE kind = ? AND created_at > ?`, kind, since).one().n;
  }

  /**
   * Record a call to Meta that sends something. `err` overrides the stored error kind:
   * a Page-route refusal that is followed by the account route is stored as "route", so
   * it never counts towards the permission pause.
   */
  private logSend(kind: SendKind, r: GraphResult<unknown>, err?: string) {
    // A call that certainly never left the Worker doesn't use Meta's budget. A timeout
    // does: Meta may well have done it.
    if (!r.ok && r.error.local) return;
    this.sql.exec(
      `INSERT INTO sends (kind, ok, err, code, subcode, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      kind, r.ok ? 1 : 0, r.ok ? null : err ?? r.error.kind, r.ok ? null : r.error.code, r.ok ? null : r.error.subcode, Date.now(),
    );
    if (kind === "dm") {
      if (this.dmCount) this.dmCount.n++;
      this.slotFreeAt = 0;
    }
    for (const [key, c] of this.sendCounts) if (key.startsWith(`${kind}:`)) c.n++;
  }

  /**
   * Sends of one kind in the last `span` ms, counted in full once and then kept up to date
   * like dmUsed: logSend adds each new one, and only rows that aged out since the last look
   * are read. Lost on eviction, which means one recount.
   */
  private usedIn(kind: SendKind, span: number, now: number): number {
    const key = `${kind}:${span}`;
    const c = this.sendCounts.get(key);
    if (!c) {
      const n = this.countSends(kind, now - span);
      this.sendCounts.set(key, { at: now, n });
      return n;
    }
    if (now > c.at) {
      const aged = this.sql.exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM sends WHERE kind = ? AND created_at > ? AND created_at <= ?`, kind, c.at - span, now - span,
      ).one().n;
      c.at = now;
      c.n = Math.max(0, c.n - aged);
    }
    return c.n;
  }

  private wasServed(ruleId: number, userId: string): boolean {
    return this.sql.exec(`SELECT 1 FROM served WHERE rule_id = ? AND user_id = ?`, ruleId, userId).toArray().length > 0;
  }

  /**
   * DMs sent in the last hour. Counted in full once; after that each send adds one (logSend)
   * and the sends that have aged past the hour since the last look are taken off. That only
   * reads those few rows, so a full hour doesn't mean rereading the whole hour before every send.
   */
  private dmUsed(now: number): number {
    if (!this.dmCount) {
      this.dmCount = { at: now, n: this.countSends("dm", now - HOUR) };
    } else if (now > this.dmCount.at) {
      const aged = this.sql.exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM sends WHERE kind = 'dm' AND created_at > ? AND created_at <= ?`,
        this.dmCount.at - HOUR, now - HOUR,
      ).one().n;
      this.dmCount = { at: now, n: Math.max(0, this.dmCount.n - aged) };
    }
    return this.dmCount.n;
  }

  /** When the next message of any kind may go: DM_MIN_GAP_SECONDS after the last one. */
  private gapFreeAt(now: number): number {
    if (!this.gapLoaded) {
      // After a restart, read the last message's time back, so a restart can't cut the gap short.
      this.gapLoaded = true;
      const last = this.sql.exec<{ t: number | null }>(`SELECT MAX(created_at) AS t FROM sends WHERE kind IN ('dm', 'msg')`).one().t ?? 0;
      if (last > this.lastMsgAt) {
        this.lastMsgAt = last;
        this.msgGap = limitsFrom(this.env).dmGapMs;
      }
    }
    return Math.max(now, this.lastMsgAt + this.msgGap);
  }

  /** When the hourly DM budget next has room: now, or when enough of the last hour's sends age out. */
  private budgetFreeAt(now: number): number {
    if (this.slotFreeAt > now) return this.slotFreeAt;
    // A gap between messages, so comments that piled up during a pause don't go out at once.
    const gapFree = this.gapFreeAt(now);
    if (gapFree > now) return gapFree;
    const limit = limitsFrom(this.env).dmPerHour;
    const used = this.dmUsed(now);
    if (used < limit) return now;
    const row = this.sql.exec<{ created_at: number }>(
      `SELECT created_at FROM sends WHERE kind = 'dm' AND created_at > ? ORDER BY created_at LIMIT 1 OFFSET ?`,
      now - HOUR, used - limit,
    ).toArray()[0];
    // No comment's DM can go out before then, so the answer holds until it passes.
    this.slotFreeAt = (row?.created_at ?? now) + HOUR + 1000;
    return this.slotFreeAt;
  }

  /**
   * After a restriction, the comments that piled up (over an hour old) go out one per
   * GENTLE_GAP for a day, so the backlog isn't one burst, which is how an account gets
   * limited again. New comments don't wait for it: they go at the normal pace.
   */
  private catchUpFreeAt(now: number): number {
    if (this.num("gentle_until") <= now) return now;
    return Math.max(now, this.num("catchup_last_at") + this.catchUpGap(now));
  }

  /** While Meta's gauge reads USAGE_HIGH or more, the backlog waits; links and new comments don't. */
  private gaugeFreeAt(now: number, level = USAGE_HIGH): number {
    return this.gauge(now) >= level ? this.usage.at + USAGE_FRESH : now;
  }

  /**
   * Keep Meta's reading in memory, and in storage when it moved (5 points, or 5 minutes), so a
   * reading survives the object going idle and the dashboard can show it, for one row at most.
   */
  private noteUsage(percent: number, detail: string) {
    const now = Date.now();
    const before = this.usage;
    this.usage = { percent, at: now, detail };
    if (Math.abs(percent - before.percent) >= 5 || now - before.at > 5 * MINUTE) this.setKv("usage", JSON.stringify(this.usage));
  }

  /** Meta's latest usage reading, or 0 when it's too old to say anything. */
  private gauge(now: number): number {
    if (!this.usage.at) this.loadUsage();
    return now - this.usage.at < USAGE_FRESH ? this.usage.percent : 0;
  }

  /** When the backlog (comments over an hour old) may send its next DM. */
  private oldFreeAt(now: number): number {
    return Math.max(this.catchUpFreeAt(now), this.gaugeFreeAt(now));
  }

  /** New comments go ahead of old ones while catching up, or while the gauge is high. */
  private splitQueue(now: number): boolean {
    return this.num("gentle_until") > now || this.gaugeFreeAt(now) > now;
  }

  /**
   * The backlog's gap. Each time Meta says slow down it doubles (30 s, 1, 2, 4, 8 min); after an
   * hour with no complaint it halves again, back to 30 s.
   */
  private catchUpGap(now: number): number {
    let gap = this.num("catchup_gap_ms") || GENTLE_GAP;
    if (gap > GENTLE_GAP && now - this.num("catchup_gap_at") > HOUR) {
      gap = Math.max(GENTLE_GAP, gap / 2);
      this.setKv("catchup_gap_ms", gap === GENTLE_GAP ? null : gap);
      this.setKv("catchup_gap_at", gap === GENTLE_GAP ? null : now);
    }
    return gap;
  }

  /** Meta said slow down: the backlog goes at half the speed from now on. */
  private slowCatchUp(now: number) {
    if (this.num("gentle_until") <= now) return;
    const gap = Math.min(GENTLE_GAP_MAX, (this.num("catchup_gap_ms") || GENTLE_GAP) * 2);
    this.setKv("catchup_gap_ms", gap);
    this.setKv("catchup_gap_at", now);
  }

  private dmRoom(now: number): boolean {
    return this.budgetFreeAt(now) <= now;
  }

  /** The earliest moment a DM may go out: after any pause, and once the hourly budget has room. */
  private earliestSend(now: number): number {
    return Math.max(now, this.pausedUntil(), this.budgetFreeAt(now));
  }

  /**
   * When the next send can happen, or null with nothing queued. A tap's link waits for a pause
   * and the gap between messages: it isn't a first DM, so the hourly limit doesn't hold it back.
   * Comments also wait for room in the hourly limit.
   */
  private nextRun(now: number): number | null {
    const min = (table: Queue) =>
      this.sql.exec<{ t: number | null }>(`SELECT MIN(next_at) AS t FROM ${table} WHERE status = 'queued'`).one().t;
    const tap = min("taps");
    const followup = min("followups");
    const ev = min("events");
    const times: number[] = [];
    if (tap !== null) times.push(Math.max(tap, now, this.pausedUntil(), this.gapFreeAt(now)));
    if (followup !== null) times.push(Math.max(followup, now, this.pausedUntil(), this.gapFreeAt(now)));
    if (ev !== null) {
      if (this.splitQueue(now)) {
        // Catching up: new comments at the normal pace, the rest on the slow lane. Uses events_waiting_new.
        const fresh = this.sql.exec<{ t: number | null }>(
          `SELECT MIN(next_at) AS t FROM events WHERE status = 'queued' AND created_at >= ?`, now - CATCH_UP_AFTER,
        ).one().t;
        if (fresh !== null) times.push(Math.max(fresh, this.earliestSend(now), this.gaugeFreeAt(now, USAGE_FULL)));
        times.push(Math.max(ev, this.earliestSend(now), this.oldFreeAt(now)));
      } else {
        times.push(Math.max(ev, this.earliestSend(now)));
      }
    }
    return times.length ? Math.min(...times) : null;
  }

  /**
   * Make sure an alarm runs when the next send is allowed. Never pulls an alarm earlier
   * than that: during a pause or with the budget used up, new comments just wait in
   * line instead of waking the object for nothing.
   */
  private async wake(now: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current !== null && current <= now) return;
    const at = this.nextRun(now);
    if (at === null) return;
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }

  /** After a pause ends early, jobs held back by it are due now, not when it would have ended. */
  private async release(now: number) {
    this.sql.exec(`UPDATE events SET next_at = ? WHERE status = 'queued' AND next_at > ?`, now, now);
    this.sql.exec(`UPDATE taps SET next_at = ? WHERE status = 'queued' AND next_at > ?`, now, now);
    this.sql.exec(`UPDATE followups SET next_at = ? WHERE status = 'queued' AND next_at > ?`, now, now);
    await this.wake(now);
  }

  /* ============================================================== connecting */

  /** Store (or replace) this account's credentials, then turn its webhooks on. */
  async connectAccount(acc: DiscoveredAccount, publicUrl: string) {
    this.ready();
    const now = Date.now();
    this.setKv("ig_id", acc.igId);
    this.setKv("username", acc.username);
    this.setKv("name", acc.name);
    this.setKv("picture", acc.picture);
    this.setKv("mode", acc.mode);
    this.setKv("token", await seal(this.env.ENCRYPTION_KEY, acc.token));
    this.setKv("page_id", acc.pageId);
    this.setKv("page_token", acc.pageToken ? await seal(this.env.ENCRYPTION_KEY, acc.pageToken) : null);
    this.setKv("public_url", publicUrl.replace(/\/$/, ""));
    if (!this.kv("connected_at")) this.setKv("connected_at", now);
    // A new token may be routed differently from the old one: find out again.
    this.setKv("dm_route", null);
    if (acc.mode === "instagram") {
      // A pasted token's real expiry is unknown until its first refresh, which Meta allows
      // once it is a day old. The daily check refreshes it then and stores the answer.
      this.setKv("token_refreshed_at", now);
      this.setKv("token_expires_at", null);
    }
    this.credsCache = null;
    // Discovery just used this token successfully, so it works.
    this.setHealth({ token: "ok", token_detail: undefined, checked_at: now });
    const sub = await this.resubscribe();
    // A new token clears a pause caused by the old one, and a hold on likes for the same reasons.
    this.setKv("token_set_at", now);
    if (this.kv("like_pause_kind") === "token" || this.kv("like_pause_kind") === "permission") {
      this.setKv("like_paused_until", null);
      this.setKv("like_pause_kind", null);
      this.setKv("like_pause_reason", null);
    }
    if (this.kv("pause_kind") === "token" || this.kv("pause_kind") === "permission") await this.liftPause(Date.now());
    return sub;
  }

  async resubscribe() {
    this.ready();
    const c = await this.creds();
    if (!c) return { ok: false, detail: "Not connected" };
    const r = await graph.subscribe(c);
    this.setHealth({
      subscribed: r.account.ok,
      subscription_detail: r.account.ok ? undefined : r.account.error.message,
      page_subscribed: r.page ? r.page.ok : null,
    });
    return { ok: r.account.ok, detail: r.account.ok ? null : r.account.error.message, page: r.page ? r.page.ok : null };
  }

  /** Turn webhooks off at Meta while the token is still here, then forget everything. */
  async disconnect(): Promise<{ ok: true; unsubscribed: boolean; detail: string | null }> {
    this.ready();
    let detail: string | null = null;
    const c = await this.creds();
    if (c) {
      const r = await graph.unsubscribe(c);
      if (!r.account.ok) detail = r.account.error.message;
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.migrated = false;
    this.rulesCache = null;
    this.credsCache = null;
    this.dmCount = null;
    this.slotFreeAt = 0;
    this.postOf.clear();
    this.quiet = [];
    return { ok: true, unsubscribed: !!c && !detail, detail };
  }

  async setPublicUrl(url: string) {
    this.ready();
    if (this.kv("public_url") !== url) this.setKv("public_url", url.replace(/\/$/, ""));
  }

  /* ================================================================== ingest */

  /** Take in one webhook's worth of comments and taps. Fast and durable: sending happens in alarm(). */
  async ingest(batch: IngestBatch) {
    this.ready();
    const igId = this.kv("ig_id");
    if (!igId) return { queued: 0, ignored: true };
    const now = Date.now();
    const own = (this.kv("username") ?? "").toLowerCase();
    const rules = this.rules();
    let queued = 0;
    // Set when a comment that may match couldn't be checked with Meta: the webhook then
    // fails, so Meta sends it again. Comments already stored are deduped by their id.
    let retry = false;
    // Comments that need no answer are stored in the log only while someone is watching
    // the dashboard: each log row costs two rows written (insert, then trim).
    const watching = now < this.watchingUntil;
    // Meta waits for this webhook's answer, so only a few quick post lookups per webhook.
    const lookups = { left: 3 };

    this.touch("last_webhook_at", now);
    if (batch.comments.length) this.touch("last_comment_at", now);
    if (batch.taps.length) this.touch("last_tap_at", now);

    for (const c of batch.comments) {
      // Our own public replies come back as comment webhooks. Never answer ourselves.
      const ownReply = this.sql.exec(`SELECT 1 FROM events WHERE public_reply_id = ? LIMIT 1`, c.commentId).toArray().length > 0;
      if (c.fromId === igId || c.selfScopedId || (own && c.fromUsername?.toLowerCase() === own) || ownReply) {
        this.note(watching, "comment", c.fromUsername, c.text, "Your own comment. Ignored.");
        continue;
      }
      let rule = pickRule(rules, [c.mediaId, c.originalMediaId], c.text);
      // No match, or only an any-post automation: a pinned one wins if the comment is really
      // on its post (a carousel slide we don't know, or a webhook that names no post).
      if (!rule || !rule.media_id) {
        const found = await this.findPost(c, rules, lookups);
        if (found === "stored") continue; // Meta redelivered a comment we already have
        if (found === "unchecked" && !rule) {
          retry = true;
          this.note(watching, "comment", c.fromUsername, c.text, "Couldn't check with Meta which post this is on. Meta will send it again.");
          continue;
        }
        if (typeof found === "object") rule = pickRule(rules, [found.post, c.mediaId, c.originalMediaId], c.text) ?? rule;
      }
      if (!rule) {
        const elsewhere = pickRule(anyPost(rules), undefined, c.text);
        this.note(watching, "comment", c.fromUsername, c.text, elsewhere ? `Keyword matches “${elsewhere.name}”, but on a different post.` : "No keyword matched.");
        continue;
      }
      // Already sent: store it as skipped straight away. Anything else is decided at send
      // time, when earlier comments from the same person have been sent or have failed.
      const served = rule.once_per_user && this.wasServed(rule.id, c.fromId);
      const inserted =
        this.sql.exec(
          `INSERT INTO events (comment_id, rule_id, media_id, original_media_id, user_id, username, text, status, detail, next_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(comment_id) DO NOTHING`,
          c.commentId, rule.id, c.mediaId ?? null, c.originalMediaId ?? null, c.fromId, c.fromUsername ?? null, c.text.slice(0, 500),
          // The first DM waits a little (COMMENT_DELAY_SECONDS, 15 s by default) so it doesn't arrive the instant they comment.
          served ? "skipped" : "queued", served ? "Already sent this person this link." : null, now + limitsFrom(this.env).commentDelayMs, now, now,
        ).rowsWritten > 0;
      if (!inserted) continue; // Meta redelivered a comment we already have
      this.bump(rule.id, "matched");
      if (served) {
        this.hook("comment", c.fromUsername, c.text, `Matched “${rule.name}”, already sent before.`);
        continue;
      }
      queued++;
      this.hook("comment", c.fromUsername, c.text, `Matched “${rule.name}”. DM queued.`);
    }

    const pageId = this.kv("page_id");
    for (const t of batch.taps) {
      if (t.senderId === igId || (pageId && t.senderId === pageId)) continue; // our own messages echoed back
      const m = /^open:(\d+)$/.exec(t.payload);
      const rule = m ? this.rule(Number(m[1])) : undefined;
      if (!rule || !rule.active) {
        this.note(watching, "tap", t.senderId, t.title ?? t.payload, !m ? "Not one of our buttons." : rule ? `Tap on “${rule.name}”, which is turned off.` : "Tap on a deleted automation.");
        continue;
      }
      const recent = this.sql.exec(
        `SELECT 1 FROM taps WHERE user_id = ? AND rule_id = ? AND created_at > ? AND status IN ('queued','sending','sent') LIMIT 1`,
        t.senderId, rule.id, now - 10 * MINUTE,
      ).toArray().length > 0;
      const inserted =
        this.sql.exec(
          `INSERT INTO taps (mid, rule_id, user_id, status, next_at, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?, ?) ON CONFLICT(mid) DO NOTHING`,
          t.mid, rule.id, t.senderId, now, now, now,
        ).rowsWritten > 0;
      if (!inserted) continue;
      if (recent) {
        this.finish("taps", t.mid, "skipped", "Tapped again within 10 minutes.");
        this.note(watching, "tap", t.senderId, t.title ?? "Button tap", `Tapped “${rule.name}” again within 10 minutes. Skipped.`);
        continue;
      }
      queued++;
      this.hook("tap", t.senderId, t.title ?? "Button tap", `Tapped “${rule.name}”. Link queued.`);
    }

    if (queued) await this.wake(now);
    return { queued, retry };
  }

  /**
   * Ask Meta which post a comment is on, when its webhook names no post we know (or none)
   * and an automation pinned to a post would otherwise match its keyword. Covers carousel
   * comments that carry a slide id we haven't seen. Each unknown post id is looked up once,
   * and at most `lookups.left` times per webhook.
   * "none": no lookup needed or the post isn't ours. "unchecked": Meta couldn't be asked
   * now. "stored": a comment we already have, so no lookup is spent on a redelivery.
   */
  private async findPost(
    c: IngestBatch["comments"][number], rules: Rule[], lookups: { left: number },
  ): Promise<{ post: string } | "none" | "unchecked" | "stored"> {
    const pinned = rules.filter((r) => r.active && r.media_id);
    if (!pinned.length) return "none";
    const known = new Set(pinned.flatMap((r) => [r.media_id!, ...r.media_alt_ids]));
    if (c.mediaId && known.has(c.mediaId)) return "none"; // a post we know: it just didn't match
    const key = c.mediaId ?? `comment:${c.commentId}`;
    const cached = this.postOf.get(key);
    if (cached) return { post: cached };
    // Would a pinned automation match this text if the post were right?
    if (!pickRule(anyPost(pinned), undefined, c.text)) return "none";
    if (this.sql.exec(`SELECT 1 FROM events WHERE comment_id = ?`, c.commentId).toArray().length) return "stored";
    if (lookups.left <= 0) return "unchecked";
    lookups.left--;
    const creds = await this.creds();
    if (!creds) return "none";
    const r = await graph.commentMedia(creds, c.commentId);
    // Only a timeout, a 5xx or a throttle is worth Meta sending the comment again.
    if (!r.ok) return r.error.kind === "unknown" || r.error.kind === "throttle" ? "unchecked" : "none";
    const post = r.data.media?.id;
    if (!post) return "none";
    if (this.postOf.size >= 500) this.postOf.clear();
    this.postOf.set(key, post);
    return { post };
  }

  /* =================================================================== send */

  private finish(table: Queue, id: string, status: "sent" | "skipped" | "failed" | "queued", detail: string | null, nextAt?: number) {
    const key = QUEUE_KEY[table];
    this.sql.exec(
      `UPDATE ${table} SET status = ?, detail = ?, next_at = COALESCE(?, next_at), updated_at = ? WHERE ${key} = ?`,
      status, detail, nextAt ?? null, Date.now(), id,
    );
  }

  private pausedUntil(): number {
    return this.num("paused_until");
  }

  private pause(kind: PauseKind, ms: number, reason: string) {
    const until = Date.now() + ms;
    if (until > this.pausedUntil()) {
      this.setKv("paused_until", until);
      this.setKv("pause_kind", kind);
      this.setKv("pause_reason", reason);
    }
    // A restriction is remembered on its own, so a longer token pause on top of it can't
    // hide it: reconnecting then still waits for the restriction to end.
    if (kind === "blocked" && until > this.num("blocked_until")) {
      this.setKv("blocked_until", until);
      this.setKv("blocked_reason", reason);
    }
    // After a restriction, however it ends (waited out, or Resume now), the queue goes out slowly.
    if ((kind === "blocked" || kind === "dm_block") && until + GENTLE_FOR > this.num("gentle_until")) {
      this.setKv("gentle_until", until + GENTLE_FOR);
    }
    console.warn("paused", kind, reason);
  }

  private clearPause() {
    this.setKv("paused_until", null);
    this.setKv("pause_kind", null);
    this.setKv("pause_reason", null);
  }

  /** End a token or permission pause. A restriction that is still running stays in force. */
  private async liftPause(now: number) {
    this.clearPause();
    const blocked = this.num("blocked_until");
    if (blocked > now) {
      this.setKv("paused_until", blocked);
      this.setKv("pause_kind", "blocked");
      this.setKv("pause_reason", this.kv("blocked_reason") ?? "Meta restricted this account's messaging. Paused to protect the account.");
      return;
    }
    await this.release(now);
  }

  /** Instagram is refusing DMs for every comment: the account can't DM right now. */
  /** Set when Instagram refused DMs for several comments in a row; only a DM that goes through ends it. */
  private inDmBlock(): boolean {
    return this.num("dm_block_ms") > 0;
  }

  private dmBlock(ms: number) {
    this.setKv("dm_block_ms", ms);
    this.pause("dm_block", ms, DM_BLOCK_REASON);
  }

  /** A first DM went out: any DM block is over. Go slowly for a while so the queue doesn't go out in a burst. */
  private dmWorked(now: number) {
    if (!this.inDmBlock()) return;
    this.setKv("dm_block_ms", null);
    this.setKv("gentle_until", now + GENTLE_FOR);
  }

  /**
   * Meta told us to slow down: back off 15 min, doubling up to 4 h while it keeps saying so.
   * Meta counts the last full hour, so one success right after a stop doesn't mean the hour
   * has room: only two quiet hours start the count over.
   */
  private throttleBackoff(): number {
    const now = Date.now();
    const again = now - this.num("throttle_at") < 2 * HOUR;
    const next = again ? Math.min(Math.max(this.num("backoff_ms") * 2, 15 * MINUTE), 4 * HOUR) : 15 * MINUTE;
    this.setKv("backoff_ms", next);
    this.setKv("throttle_at", now);
    return next;
  }

  /** `code` (for a follow-up) says whose link it is, so opening it can bring their follow-up. */
  private linkFor(rule: Rule, code: string | null = null): string {
    const base = this.kv("public_url");
    if (!rule.track_clicks || !base) return rule.link_url;
    // Instagram keeps the picture it found for an address. The ?v= part changes with the link,
    // so after an edit the new page's picture shows instead of the old one. The route ignores it.
    const v = rule.link_picture ? `?v=${shortHash(rule.link_url)}` : "";
    return `${base}/l/${this.kv("ig_id")}/${rule.id}${code ? `/${code}` : ""}${v}`;
  }

  /**
   * The link message. With "Show the page's picture" on, the link goes as plain text and
   * Instagram shows the page's picture, title and site under it, the way it does for a link
   * sent from the app. `own`: the link may go in a message of its own, so only that preview
   * shows, and the message text follows in `after`. That needs a conversation the person
   * opened (the link after a tap): a private reply is one message, so there the text and the
   * link share it. With the picture off, it's a message with a button.
   */
  private linkMessage(rule: Rule, code: string | null = null, own = false): { primary: OutMessage; fallback: OutMessage; after?: OutMessage } {
    const url = this.linkFor(rule, code);
    // {link} in the message shows the link in the text too: buttons don't show on instagram.com.
    const text = withLink(rule.link_text, url);
    // Instagram counts the 1000-character limit in UTF-8 bytes. Shorten the text, never the link.
    const fallback = rule.link_text.includes(LINK_TOKEN) && utf8Length(text) <= 1000
      ? text
      : `${truncateUtf8(withLink(rule.link_text, "").trim(), 1000 - utf8Length(`\n\n${url}`))}\n\n${url}`;
    if (rule.link_picture) {
      const plain = { text: fallback };
      if (!own || rule.link_text.includes(LINK_TOKEN) || !rule.link_text.trim()) return { primary: plain, fallback: plain };
      return { primary: { text: url }, fallback: plain, after: { text: truncateUtf8(rule.link_text.trim(), 1000) } };
    }
    return {
      primary: graph.buttonMessage(text, [{ type: "web_url", url, title: rule.link_button }]),
      fallback: { text: fallback },
    };
  }

  /**
   * Instagram reads a plain link while the message is being sent, to show the page's picture.
   * A counted link must already lead to this page by then, so it's pointed here first.
   */
  private armLink(rule: Rule) {
    if (rule.link_picture && rule.track_clicks) {
      this.sql.exec(`UPDATE rules SET live_url = ? WHERE id = ? AND live_url IS NOT ?`, rule.link_url, rule.id, rule.link_url);
    }
  }

  private firstMessage(rule: Rule): { primary: OutMessage; fallback: OutMessage } {
    if (rule.flow !== "opener") return this.linkMessage(rule);
    return {
      primary: graph.buttonMessage(rule.opener_text || rule.link_text, [
        { type: "postback", title: rule.opener_button || "Send me the link", payload: `open:${rule.id}` },
      ]),
      // Without buttons there is nothing to tap, so the fallback just sends the link.
      fallback: this.linkMessage(rule).fallback,
    };
  }

  private dmRoute(c: GraphCreds): graph.DmRoute {
    return this.kv("dm_route") === "ig" || !graph.canUsePage(c) ? "ig" : "page";
  }

  /**
   * One DM. With a linked Page it goes through the Page first. If Meta refuses that route
   * for permissions, the account's own route is tried once, and whichever works is kept.
   * When the account route was tried, its answer is the one that counts: the Page's
   * refusal only said that route is closed.
   */
  private async send(c: GraphCreds, to: graph.Recipient, message: OutMessage, kind: "dm" | "msg") {
    // Every message, first DM or not, starts the gap before the next one.
    this.lastMsgAt = Date.now();
    this.msgGap = limitsFrom(this.env).dmGapMs;
    const route = this.dmRoute(c);
    this.calls++;
    const started = Date.now();
    const r = await graph.sendMessage(c, to, message, route);
    this.timeSend(message, Date.now() - started);
    const tryAccount = !r.ok && route === "page" && (r.error.kind === "permission" || r.error.kind === "token");
    this.logSend(kind, r, tryAccount ? "route" : undefined);
    if (r.ok || !tryAccount) return r;
    this.calls++;
    const alt = await graph.sendMessage(c, to, message, "ig");
    this.logSend(kind, alt);
    if (alt.ok) {
      this.setKv("dm_route", "ig");
      return alt;
    }
    // An unclear answer stays unclear, so it is retried, and "once per person" waits for it.
    if (alt.error.kind === "unknown") return alt;
    return { ok: false as const, error: { ...alt.error, message: `${alt.error.message} (The Page route was refused too: ${r.error.message})`.slice(0, 400) } };
  }

  /**
   * Send, and if Meta rejects the button template specifically, send the plain-text version.
   * `plainOnly`: Meta already refused this item's button, so go straight to the plain text.
   * `buttonRefused` tells the caller to remember that when the plain text has to wait.
   * `kind`: "dm" for a first DM (a private reply, inside the hourly limit), "msg" for a
   * message in a conversation the person opened (the link after a tap), which isn't.
   */
  private async sendWithFallback(c: GraphCreds, to: graph.Recipient, m: { primary: OutMessage; fallback: OutMessage }, kind: "dm" | "msg", plainOnly = false) {
    if (plainOnly) return { r: await this.send(c, to, m.fallback, kind), usedFallback: true, buttonRefused: false };
    let r = await this.send(c, to, m.primary, kind);
    if (r.ok || r.error.kind !== "template") return { r, usedFallback: false, buttonRefused: false };
    // The refused button used a slot. Only send the plain text if the hour has room for it.
    if (kind === "dm" && !this.dmRoom(Date.now())) {
      return {
        r: { ok: false as const, error: { ...r.error, kind: "unknown" as const, local: true, message: "Waiting for room in the hourly limit to send it as plain text." } },
        usedFallback: false,
        buttonRefused: true,
      };
    }
    r = await this.send(c, to, m.fallback, kind);
    return { r, usedFallback: true, buttonRefused: false };
  }

  /**
   * What to do when Meta says no. Returns "stop" when the whole account should stop
   * sending for now (the job goes back in the queue), "next" otherwise.
   */
  private onFailure(table: Queue, id: string, attempts: number, ruleId: number, e: GraphError, maxUnknown: number): "stop" | "next" {
    const key = QUEUE_KEY[table];
    const requeue = (at: number, why: string) =>
      this.sql.exec(
        `UPDATE ${table} SET status = 'queued', attempts = MAX(attempts - 1, 0), next_at = ?, detail = ?, updated_at = ? WHERE ${key} = ?`,
        at, why, Date.now(), id,
      );
    const fail = (why: string) => {
      this.finish(table, id, "failed", why);
      this.bump(ruleId, "failed");
    };
    const now = Date.now();
    const code = `${e.code ?? e.status}${e.subcode ? `/${e.subcode}` : ""}`;

    // Never sent (subrequest cap, or no room for the plain-text retry): put it back as it was and end this run.
    if (e.local) {
      requeue(now, `Waiting: ${e.message}`);
      return "stop";
    }

    switch (e.kind) {
      case "throttle": {
        const gauge = this.usage.at && now - this.usage.at < 10 * MINUTE ? ` Last usage reading: ${this.usage.percent}%.` : "";
        this.pause("throttle", this.throttleBackoff(), `Meta asked to slow down (code ${code}${e.subcode ? `/${e.subcode}` : ""}: ${e.message.slice(0, 140)}).${gauge} Sending resumes automatically.`);
        this.slowCatchUp(now);
        requeue(this.pausedUntil(), "Waiting: Meta asked to slow down.");
        return "stop";
      }
      case "blocked":
        this.pause("blocked", DAY, `Meta restricted this account's messaging (code ${code}). Paused 24 h to protect the account. Check the Instagram app and Meta Business Suite for warnings.`);
        requeue(this.pausedUntil(), "Waiting: Meta restricted the account.");
        return "stop";
      case "token":
        this.pause("token", 30 * DAY, "The access token stopped working. Connect the account again with a new token.");
        requeue(now, "Waiting: the token needs replacing.");
        return "stop";
      case "recipient":
        // About this one person (they limit who can message them, or aren't reachable now). Never pauses the account.
        fail("Instagram says this person can't get your message right now.");
        return "next";
      case "thread": {
        fail("Instagram won't let you message this person.");
        // Several refusals from different people in a few minutes means the account itself is limited.
        const refusals = this.sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM sends WHERE kind IN ('dm', 'msg') AND err = 'thread' AND created_at > ?`,
          now - 10 * MINUTE,
        ).one().n;
        if (refusals >= 3) {
          this.pause("account_block", 30 * MINUTE, "Instagram is refusing new conversations from this account. Paused 30 min.");
          return "stop";
        }
        return "next";
      }
      case "window":
        fail(table === "events" ? "Too late: Meta only allows a reply within 7 days of the comment." : "Too late: Instagram allows messages only within 24 hours of their tap.");
        return "next";
      case "comment": {
        if (table !== "events") {
          fail(`Meta refused (code ${code}): ${e.message}`);
          return "next";
        }
        // Already blocked, and this was the one try after the pause: wait longer, keep the comment.
        if (this.inDmBlock()) {
          this.dmBlock(Math.min(this.num("dm_block_ms") * 2, DM_BLOCK_MAX));
          requeue(this.pausedUntil(), DM_BLOCK_WAIT);
          return "stop";
        }
        // A block held this comment back, and DMs have worked since: it's this comment, not the account.
        const held = this.sql.exec<{ detail: string | null }>(`SELECT detail FROM events WHERE comment_id = ?`, id).one().detail === DM_BLOCK_WAIT;
        if (held) {
          fail(COMMENT_STILL_REFUSED);
          return "next";
        }
        // Two other comments refused like this since the last DM that went through, within ten
        // minutes: it isn't these comments, it's the account. Pause, and keep all three for later.
        // Counted by comment, so retrying one comment, or a Page route refused before the account
        // route, can't add up to a block.
        // Read only on a refusal like this, so a sent DM costs no extra write. Uses sends_kind_time.
        const lastOk = this.sql.exec<{ t: number | null }>(`SELECT MAX(created_at) AS t FROM sends WHERE kind = 'dm' AND ok = 1`).one().t ?? 0;
        const earlier = this.sql.exec<{ comment_id: string; rule_id: number }>(
          `SELECT comment_id, rule_id FROM events WHERE status = 'failed' AND detail = ? AND updated_at >= ? AND comment_id != ?`,
          COMMENT_REFUSED, Math.max(now - 10 * MINUTE, lastOk), id,
        ).toArray();
        if (earlier.length >= 2) {
          this.dmBlock(DM_BLOCK_FIRST);
          requeue(this.pausedUntil(), DM_BLOCK_WAIT);
          for (const x of earlier) {
            const n = this.sql.exec(
              `UPDATE events SET status = 'queued', attempts = 0, next_at = ?, detail = ?, updated_at = ? WHERE comment_id = ? AND status = 'failed'`,
              this.pausedUntil(), DM_BLOCK_WAIT, now, x.comment_id,
            ).rowsWritten;
            if (n) this.bump(x.rule_id, "failed", -1);
          }
          return "stop";
        }
        fail(COMMENT_REFUSED);
        return "next";
      }
      case "permission": {
        fail(`Meta refused for missing permission (code ${code}): ${e.message}`);
        // Only real permission refusals count: not late replies or unreachable people, which share code 10.
        const denied = this.sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM sends WHERE kind IN ('dm', 'msg') AND err = 'permission' AND created_at > ?`,
          now - 10 * MINUTE,
        ).one().n;
        if (denied >= 3) {
          this.pause("permission", HOUR, `Meta keeps refusing for permissions (code ${code}). In Instagram turn on Settings › Messages › Connected tools › Allow access to messages, and check the token's permissions.`);
          return "stop";
        }
        return "next";
      }
      case "unknown":
        if (attempts >= maxUnknown) {
          fail(`No clear answer from Meta after ${attempts} tries: ${e.message}`);
        } else {
          const wait = [MINUTE, 5 * MINUTE, 15 * MINUTE][attempts - 1] ?? 15 * MINUTE;
          this.sql.exec(`UPDATE ${table} SET status = 'queued', next_at = ?, detail = ?, updated_at = ? WHERE ${key} = ?`, now + wait, `Retrying: ${e.message}`, now, id);
        }
        return "next";
      default:
        fail(`Meta refused (code ${code}): ${e.message}`);
        return "next";
    }
  }

  /** `publicStatus` and `likeStatus` are written in the same update, so a skip costs no extra row. */
  private markSent(ev: EventRow, rule: Rule, mid: string | null, usedFallback: boolean, detail: string | null, publicStatus: string | null = null, likeStatus: string | null = null) {
    const now = Date.now();
    this.sql.exec(
      `UPDATE events SET status = 'sent', detail = ?, dm_mid = ?, fallback = ?, public_status = COALESCE(?, public_status), like_status = COALESCE(?, like_status), updated_at = ? WHERE comment_id = ?`,
      detail, mid, usedFallback ? 1 : 0, publicStatus, likeStatus, now, ev.comment_id,
    );
    this.sql.exec(`INSERT INTO served (rule_id, user_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`, rule.id, ev.user_id, now);
    this.bump(rule.id, "dms");
    if (rule.flow === "direct" || usedFallback) this.linkWentOut(rule);
  }

  /** The link reached someone: count it, and let tracked links redirect to this URL. */
  private linkWentOut(rule: Rule) {
    this.bump(rule.id, "links");
    this.sql.exec(`UPDATE rules SET live_url = ? WHERE id = ? AND live_url IS NOT ?`, rule.link_url, rule.id, rule.link_url);
  }

  private async deliverComment(ev: EventRow, c: GraphCreds): Promise<"stop" | "next"> {
    const rule = this.rule(ev.rule_id);
    if (!rule || !rule.active) {
      this.finish("events", ev.comment_id, "skipped", rule ? "Automation was turned off." : "Automation was deleted.");
      return "next";
    }
    const now = Date.now();
    if (ev.created_at < now - PRIVATE_REPLY_MAX_AGE) {
      this.finish("events", ev.comment_id, "failed", "Expired: Meta only allows a reply within 7 days.");
      return "next";
    }
    // Instagram said earlier today that it can't find this person (deleted, deactivated or
    // restricted). Its answer stands: their other comments aren't asked about again. Uses events_person.
    const notFound = this.sql.exec(
      `SELECT 1 FROM events WHERE user_id = ? AND status = 'failed' AND updated_at > ? AND detail LIKE '%2534014%' LIMIT 1`,
      ev.user_id, now - DAY,
    ).toArray().length > 0;
    if (notFound) {
      this.finish("events", ev.comment_id, "skipped", "Instagram said earlier today it can't find this person, so it wasn't asked again.");
      return "next";
    }
    // "Once per person" is decided here, one comment at a time, so a second comment that
    // arrived before the first DM went out is caught, and a failed first one doesn't block it.
    if (rule.once_per_user) {
      if (this.wasServed(rule.id, ev.user_id)) {
        this.finish("events", ev.comment_id, "skipped", "Already sent this person this link.");
        return "next";
      }
      // Another comment from the same person whose DM may already have gone out: one being
      // sent right now, or one waiting to retry after an unclear answer (a timeout or a
      // 5xx, which Meta may well have delivered). Wait until it settles one way or the
      // other. A comment never tried always waits. Of two that both had unclear answers,
      // only the later one waits, so they can't block each other. Uses events_person.
      const inFlight = this.sql.exec(
        `SELECT 1 FROM events WHERE user_id = ? AND rule_id = ? AND comment_id != ?
           AND (status = 'sending' OR (status = 'queued' AND attempts > 0 AND (? = 0 OR created_at < ? OR (created_at = ? AND comment_id < ?))))
         LIMIT 1`,
        ev.user_id, rule.id, ev.comment_id, ev.attempts, ev.created_at, ev.created_at, ev.comment_id,
      ).toArray().length > 0;
      if (inFlight) {
        this.sql.exec(`UPDATE events SET next_at = ?, updated_at = ? WHERE comment_id = ?`, now + STUCK_AFTER, now, ev.comment_id);
        return "next";
      }
    }
    // Claim before the network call: if two runs ever overlap, only one sends.
    const claimed = this.sql.exec(
      `UPDATE events SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE comment_id = ? AND status = 'queued'`,
      now, ev.comment_id,
    ).rowsWritten > 0;
    if (!claimed) return "next";

    // A private reply is limited by Meta to one per comment, so retrying an unclear
    // outcome can't produce a second DM: Meta rejects the duplicate. On a queued comment,
    // attempts > 0 means an earlier try had an unclear answer: requeues for a pause or
    // the subrequest cap give the attempt back, and a manual retry keeps one for an unclear failure.
    const unclearBefore = ev.attempts > 0;
    if (ev.created_at < now - CATCH_UP_AFTER && this.num("gentle_until") > now) this.setKv("catchup_last_at", now);
    if (rule.flow === "direct") this.armLink(rule);
    const { r, usedFallback, buttonRefused } = await this.sendWithFallback(c, { comment_id: ev.comment_id }, this.firstMessage(rule), "dm", ev.fallback === 1);
    if (buttonRefused) this.sql.exec(`UPDATE events SET fallback = 1 WHERE comment_id = ?`, ev.comment_id);
    if (!r.ok) {
      if (unclearBefore && (r.error.kind === "permanent" || (r.error.kind === "comment" && !this.inDmBlock()))) {
        // The earlier try got no answer and now Meta refuses a reply to this comment: the
        // earlier one most likely went through.
        this.markSent(ev, rule, null, false, "Probably sent: the first try got no answer, and Meta now refuses a second reply to this comment.");
        return "next";
      }
      return this.onFailure("events", ev.comment_id, ev.attempts + 1, rule.id, r.error, 3);
    }
    let plan = this.publicPlan(rule, Date.now());
    let like = rule.like_comment ? this.likePlan(c, Date.now()) : null;
    // You answered this comment yourself before it was queued: a second public reply would repeat you.
    if (ev.replied && plan && "text" in plan) plan = { skip: "skipped: you had already replied to this comment" };
    // Catching up on old comments (after a pause): a burst of public replies and likes on
    // comments from hours ago looks like a bot. The DM is what they asked for.
    if (ev.created_at < Date.now() - CATCH_UP_AFTER) {
      if (plan && "text" in plan) plan = { skip: "skipped: the comment was over an hour old when its DM went out" };
      if (like === "go") like = { skip: "skipped: the comment was over an hour old when its DM went out" };
    }
    // Instagram's hourly allowance for this app is nearly used up: the DM matters, the extras can go.
    if (this.gauge(Date.now()) >= USAGE_HIGH) {
      if (plan && "text" in plan) plan = { skip: "skipped: Instagram's hourly limit for this app was nearly used up" };
      if (like === "go") like = { skip: "skipped: Instagram's hourly limit for this app was nearly used up" };
    }
    this.markSent(
      ev, rule, r.data.message_id ?? null, usedFallback, usedFallback ? "Sent as plain text (Meta refused the button)." : null,
      plan && "skip" in plan ? plan.skip : null, like && like !== "go" ? like.skip : null,
    );
    this.dmWorked(Date.now());
    const outcome = plan && "text" in plan ? await this.publicReply(ev, plan.text, c) : "next";
    return outcome === "next" && like === "go" ? this.likeComment(ev, c) : outcome;
  }

  /**
   * Should this comment be liked? "go", or why not, decided before the DM's row is written
   * so a skip costs no extra row. Cheap: no counting past what's already in memory.
   */
  private likePlan(c: GraphCreds, now: number): "go" | { skip: string } {
    if (!graph.canLike(c)) return { skip: "skipped: Instagram allows likes only for accounts connected through a Facebook Page" };
    if (this.num("like_paused_until") > now) return { skip: `skipped: ${this.kv("like_pause_reason") ?? "likes are paused for a while"}` };
    const limits = limitsFrom(this.env);
    if (this.usedIn("like", HOUR, now) >= limits.likesPerHour) return { skip: "skipped: hourly like limit reached" };
    if (this.usedIn("like", DAY, now) >= limits.likesPerDay) return { skip: "skipped: daily like limit reached" };
    return "go";
  }

  /** Stop liking for a while. `kind` says whether a new token ends it (token, permission) or not. */
  private holdLikes(kind: "token" | "permission" | "throttle" | "blocked" | "unknown", ms: number, reason: string) {
    this.setKv("like_paused_until", Date.now() + ms);
    this.setKv("like_pause_kind", kind);
    this.setKv("like_pause_reason", reason);
  }

  /**
   * Like the comment, once its DM has gone out. Best effort and capped, never retried, like
   * the public reply. A refusal for permissions or speed stops likes for a while rather than
   * failing on every comment. Returns "stop" when Meta restricts the account.
   */
  private async likeComment(ev: EventRow, c: GraphCreds): Promise<"stop" | "next"> {
    const now = Date.now();
    const set = (status: string) => this.sql.exec(`UPDATE events SET like_status = ? WHERE comment_id = ?`, status, ev.comment_id);
    this.calls++;
    const r = await graph.likeComment(c, ev.comment_id);
    this.logSend("like", r);
    if (r.ok) {
      set("liked");
      return "next";
    }
    // Refusals since the token was last connected, in the last 10 minutes.
    const since = Math.max(now - 10 * MINUTE, this.num("token_set_at"));
    const recent = (err: string) =>
      this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM sends WHERE kind = 'like' AND err = ? AND created_at > ?`, err, since).one().n;
    switch (r.error.kind) {
      case "token":
        set("failed: the access token stopped working");
        this.holdLikes("token", HOUR, "the access token stopped working. Connect the account again");
        return "next";
      case "permission": {
        // A refusal can be about this one comment: a private account's can't be liked. Only
        // refusals with no like getting through in the last hour mean the token can't like.
        set(`failed: ${r.error.message}`);
        const liked = this.sql.exec(`SELECT 1 FROM sends WHERE kind = 'like' AND ok = 1 AND created_at > ? LIMIT 1`, now - HOUR).toArray().length > 0;
        if (!liked && recent("permission") >= 3) {
          this.holdLikes("permission", HOUR, "the access token can't like comments. Add instagram_manage_engagement in your Meta app, then connect the account again");
        }
        return "next";
      }
      case "throttle":
        set("failed: Meta asked to slow down");
        this.holdLikes("throttle", HOUR, "Meta asked to slow down");
        return "next";
      case "blocked":
        set("failed: Meta restricted it as possible spam");
        this.holdLikes("blocked", DAY, "Meta restricted a like as possible spam");
        this.pause("blocked", DAY, "Meta restricted a comment like as possible spam. Paused 24 h to protect the account.");
        return "stop";
      default:
        set(`failed: ${r.error.message}`);
        // No answer from Meta, twice in a row: don't make every DM wait on it.
        if (r.error.kind === "unknown" && recent("unknown") >= 2) this.holdLikes("unknown", 15 * MINUTE, "Meta isn't answering likes right now");
        return "next";
    }
  }

  private async deliverTap(tap: TapRow, c: GraphCreds): Promise<"stop" | "next"> {
    const rule = this.rule(tap.rule_id);
    // A turned-off automation sends nothing, so its link can be changed before it goes out.
    if (!rule || !rule.active) {
      this.finish("taps", tap.mid, "skipped", rule ? "Automation was turned off." : "Automation was deleted.");
      return "next";
    }
    const now = Date.now();
    if (tap.created_at < now - TAP_MAX_AGE) {
      this.finish("taps", tap.mid, "failed", "Expired: the 24-hour reply window closed.");
      return "next";
    }
    // This person tapped more than once while their link waited (say, during a pause), and
    // another of those taps already got the link: it answers this tap too, so don't send it
    // again. A tap made after their link went out still gets a new one. Uses taps_user.
    const already = this.sql.exec(
      `SELECT 1 FROM taps WHERE user_id = ? AND rule_id = ? AND status = 'sent' AND mid != ? AND updated_at > ? LIMIT 1`,
      tap.user_id, tap.rule_id, tap.mid, tap.created_at,
    ).toArray().length > 0;
    if (already) {
      this.finish("taps", tap.mid, "skipped", "Already sent this person the link.");
      return "next";
    }
    const claimed = this.sql.exec(
      `UPDATE taps SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE mid = ? AND status = 'queued'`,
      now, tap.mid,
    ).rowsWritten > 0;
    if (!claimed) return "next";

    // A normal message can be duplicated by a retry, so only one retry here. It goes into a
    // conversation the person opened by tapping, so Meta's hourly limit on first DMs doesn't apply.
    const code = this.followupCode(rule, tap);
    const m = this.linkMessage(rule, code, true);
    this.armLink(rule);
    const { r, usedFallback, buttonRefused } = await this.sendWithFallback(c, { id: tap.user_id }, m, "msg", tap.fallback === 1);
    if (buttonRefused) this.sql.exec(`UPDATE taps SET fallback = 1 WHERE mid = ?`, tap.mid);
    if (!r.ok) return this.onFailure("taps", tap.mid, tap.attempts + 1, rule.id, r.error, 2);
    // The link went alone, so the message follows it. Once only: a failure here doesn't send the link again.
    let note: string | null = usedFallback ? "Sent as plain text (Meta refused the button)." : null;
    if (m.after && !usedFallback) {
      const a = await this.send(c, { id: tap.user_id }, m.after, "msg");
      if (!a.ok) note = `Link sent. The message after it didn't go out: ${a.error.message}`.slice(0, 300);
    }
    this.finish("taps", tap.mid, "sent", note);
    this.linkWentOut(rule);
    return "next";
  }

  /**
   * With a follow-up on, the link that answers a tap carries a code of its own, so opening it
   * says who opened it. The code is stored on the tap, so a retry sends the same link. The
   * follow-up can go out until the 24h window from the tap closes. Null: a plain link.
   */
  private followupCode(rule: Rule, tap: TapRow): string | null {
    if (!rule.followup || !rule.followup_text || !rule.track_clicks || !this.kv("public_url")) return null;
    if (tap.link_code) return tap.link_code;
    const code = newCode();
    const now = Date.now();
    const until = tap.created_at + TAP_MAX_AGE;
    this.sql.exec(`UPDATE taps SET link_code = ? WHERE mid = ?`, code, tap.mid);
    this.sql.exec(
      `INSERT INTO followups (code, rule_id, user_id, status, next_at, window_until, created_at, updated_at) VALUES (?, ?, ?, 'waiting', ?, ?, ?, ?)`,
      code, rule.id, tap.user_id, until, until, now, now,
    );
    return code;
  }

  /** The follow-up, after they opened the link. A normal message in the conversation their tap opened. */
  private async deliverFollowup(f: FollowupRow, c: GraphCreds): Promise<"stop" | "next"> {
    const rule = this.rule(f.rule_id);
    if (!rule || !rule.active || !rule.followup || !rule.followup_text) {
      this.finish("followups", f.code, "skipped", !rule ? "Automation was deleted." : !rule.active ? "Automation was turned off." : "The follow-up was turned off.");
      return "next";
    }
    const now = Date.now();
    if (f.window_until < now) {
      this.finish("followups", f.code, "failed", "Too late: Instagram allows messages only within 24 hours of their tap.");
      return "next";
    }
    const claimed = this.sql.exec(
      `UPDATE followups SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE code = ? AND status = 'queued'`,
      now, f.code,
    ).rowsWritten > 0;
    if (!claimed) return "next";
    // Like the tap's link, a retry could send it twice, so it's retried once at most.
    const r = await this.send(c, { id: f.user_id }, { text: truncateUtf8(rule.followup_text, 1000) }, "msg");
    if (!r.ok) return this.onFailure("followups", f.code, f.attempts + 1, rule.id, r.error, 2);
    this.finish("followups", f.code, "sent", null);
    return "next";
  }

  /** Whether to post a public reply now: the text to post, why not, or null when the automation has none. */
  private publicPlan(rule: Rule, now: number): { text: string } | { skip: string } | null {
    const text = pickVariant(rule.public_replies);
    if (!text) return null;
    if (this.num("public_paused_until") > now) return { skip: "skipped: replies paused" };
    const limits = limitsFrom(this.env);
    if (this.countSends("public", now - HOUR) >= limits.publicPerHour || this.countSends("public", now - DAY) >= limits.publicPerDay) {
      return { skip: "skipped: reply limit reached" };
    }
    return { text };
  }

  /**
   * The public "check your DMs" reply. Best effort and capped; never retried. Returns
   * "stop" when Meta restricts the account, so the run ends at once.
   */
  private async publicReply(ev: EventRow, text: string, c: GraphCreds): Promise<"stop" | "next"> {
    const now = Date.now();
    const set = (status: string, id: string | null = null) =>
      this.sql.exec(`UPDATE events SET public_status = ?, public_reply_id = COALESCE(?, public_reply_id) WHERE comment_id = ?`, status, id, ev.comment_id);
    this.calls++;
    const r = await graph.replyToComment(c, ev.comment_id, text);
    this.logSend("public", r);
    if (r.ok) {
      set("sent", r.data.id ?? null);
      return "next";
    }
    set(`failed: ${r.error.message}`);
    if (r.error.kind === "throttle") this.setKv("public_paused_until", now + HOUR);
    if (r.error.kind === "blocked") {
      this.setKv("public_paused_until", now + DAY);
      this.pause("blocked", DAY, "Meta restricted a public reply as possible spam. Paused 24 h to protect the account.");
      return "stop";
    }
    return "next";
  }

  /** Drain the queue: taps and follow-ups first (outside the hourly limit), then as many comments as the hourly budget allows, in due order. */
  async alarm() {
    this.ready();
    const c = await this.creds();
    if (!c) return;
    const now = Date.now();
    const paused = this.pausedUntil();
    if (paused > now) return this.scheduleNext();
    if (paused) this.clearPause();

    this.calls = 0;
    for (let i = 0; i < MAX_ITEMS_PER_RUN && this.calls + CALLS_PER_ITEM <= SUBREQUESTS_PER_RUN; i++) {
      const t = Date.now();
      // Each pick reads one row from the (status, next_at) index.
      // Nothing goes until the gap after the last message has passed.
      if (this.gapFreeAt(t) > t) break;
      const tap = this.sql.exec<TapRow>(`SELECT * FROM taps WHERE status = 'queued' AND next_at <= ? ORDER BY next_at LIMIT 1`, t).toArray()[0];
      const fu = tap ? undefined : this.sql.exec<FollowupRow>(`SELECT * FROM followups WHERE status = 'queued' AND next_at <= ? ORDER BY next_at LIMIT 1`, t).toArray()[0];
      // New comments first, at the normal pace; the backlog from a pause only when its slow lane has room.
      let ev: EventRow | undefined;
      if (!tap && !fu && this.dmRoom(t)) {
        const catchingUp = this.splitQueue(t);
        if (catchingUp && this.gaugeFreeAt(t, USAGE_FULL) <= t) {
          ev = this.sql.exec<EventRow>(
            `SELECT * FROM events WHERE status = 'queued' AND created_at >= ? AND next_at <= ? ORDER BY next_at LIMIT 1`, t - CATCH_UP_AFTER, t,
          ).toArray()[0];
        }
        if (!ev && (!catchingUp || this.oldFreeAt(t) <= t)) {
          ev = this.sql.exec<EventRow>(`SELECT * FROM events WHERE status = 'queued' AND next_at <= ? ORDER BY next_at LIMIT 1`, t).toArray()[0];
        }
      }
      if (!tap && !fu && !ev) break;
      const outcome = tap ? await this.deliverTap(tap, c) : fu ? await this.deliverFollowup(fu, c) : await this.deliverComment(ev!, c);
      // A pause set anywhere (here, or by a health check meanwhile) ends the run at once.
      if (outcome === "stop" || this.pausedUntil() > Date.now()) break;
    }
    await this.scheduleNext();
  }

  /** Set the next alarm for the earliest moment there is something to send and budget to send it. */
  private async scheduleNext() {
    const now = Date.now();
    const at = this.nextRun(now);
    if (at === null) return;
    await this.ctx.storage.setAlarm(Math.max(at, now + 1000));
  }

  /* ============================================================= maintenance */

  /** Called by the cron every few minutes. */
  async tick() {
    this.ready();
    if (!this.kv("ig_id")) return;
    const now = Date.now();
    // Rows left in "sending" were interrupted mid-call: the outcome is unknown. Put them back.
    for (const table of ["events", "taps", "followups"] as const) {
      this.sql.exec(
        `UPDATE ${table} SET status = 'queued', next_at = ?, detail = 'Retrying: the last try was interrupted.', updated_at = ? WHERE status = 'sending' AND updated_at < ?`,
        now, now, now - STUCK_AFTER,
      );
    }
    const waiting = this.sql.exec(
      `SELECT 1 FROM events WHERE status = 'queued' UNION ALL SELECT 1 FROM taps WHERE status = 'queued' UNION ALL SELECT 1 FROM followups WHERE status = 'queued' LIMIT 1`,
    ).toArray().length > 0;
    if (waiting) await this.wake(now);

    if (now - this.num("last_daily_at") > 23.5 * HOUR) {
      this.setKv("last_daily_at", now);
      await this.checkHealth();
      this.prune(now);
    }
  }

  /** Is the token alive and is this app still subscribed? Fixes what it can. */
  async checkHealth() {
    this.ready();
    const c = await this.creds();
    if (!c) return this.health();
    const now = Date.now();
    const patch: Health = { checked_at: now };

    const me = await graph.getProfile(c);
    if (me.ok) {
      patch.token = "ok";
      patch.token_detail = undefined;
      if (this.kv("pause_kind") === "token") await this.liftPause(now);
    } else {
      patch.token = me.error.kind === "token" ? "expired" : "error";
      patch.token_detail = me.error.message;
      if (me.error.kind === "token") this.pause("token", 30 * DAY, "The access token stopped working. Connect the account again with a new token.");
    }

    const subs = await graph.subscribedApps(c);
    if (subs.ok) {
      const apps = subs.data.data ?? [];
      const appId = this.env.META_APP_ID;
      const hasComments = (a: { subscribed_fields?: string[] }) => (a.subscribed_fields ?? []).includes("comments");
      const ours = appId ? apps.find((a) => a.id === appId) : apps.find(hasComments);
      patch.subscribed = !!ours && hasComments(ours);
      patch.other_apps = appId ? apps.filter((a) => a.id !== appId && hasComments(a)).map((a) => a.name ?? a.id ?? "another app") : [];
      if (!patch.subscribed) {
        const r = await graph.subscribe(c);
        patch.subscribed = r.account.ok;
        patch.subscription_detail = r.account.ok ? undefined : r.account.error.message;
      }
    } else {
      patch.subscription_detail = subs.error.message;
    }

    // Instagram Login tokens die after 60 days unless refreshed (allowed once they are 24 h old).
    // An unknown expiry (a freshly pasted token) is found out by the first refresh.
    const expires = this.num("token_expires_at");
    if (c.mode === "instagram" && (!expires || expires - now < 30 * DAY) && now - this.num("token_refreshed_at") > 25 * HOUR) {
      const r = await graph.refreshInstagramToken(c);
      if (r.ok) {
        this.setKv("token", await seal(this.env.ENCRYPTION_KEY, r.token));
        this.setKv("token_expires_at", r.expiresAt);
        this.setKv("token_refreshed_at", now);
        this.credsCache = null;
      } else {
        patch.token_detail = `Token refresh failed: ${r.error.message}`;
      }
    }
    this.setHealth(patch);
    return this.health();
  }

  private prune(now: number) {
    // Sends expire lazily when they come up; this catches what a long pause left behind.
    this.sql.exec(
      `UPDATE events SET status = 'failed', detail = 'Expired: Meta only allows a reply within 7 days.', updated_at = ? WHERE status = 'queued' AND created_at < ?`,
      now, now - PRIVATE_REPLY_MAX_AGE,
    );
    this.sql.exec(
      `UPDATE taps SET status = 'failed', detail = 'Expired: the 24-hour reply window closed.', updated_at = ? WHERE status = 'queued' AND created_at < ?`,
      now, now - TAP_MAX_AGE,
    );
    this.sql.exec(
      `UPDATE followups SET status = 'failed', detail = 'Too late: Instagram allows messages only within 24 hours of their tap.', updated_at = ? WHERE status = 'queued' AND window_until < ?`,
      now, now,
    );
    // A link nobody opened before the window closed can't bring a follow-up any more. The
    // link itself keeps working: an unknown code just opens it.
    this.sql.exec(`DELETE FROM followups WHERE status = 'waiting' AND next_at < ?`, now);
    this.sql.exec(`DELETE FROM followups WHERE created_at < ? AND status IN ('sent','skipped','failed')`, now - 30 * DAY);
    this.sql.exec(`DELETE FROM sends WHERE created_at < ?`, now - 2 * DAY);
    this.sql.exec(`DELETE FROM events WHERE created_at < ? AND status IN ('sent','skipped','failed')`, now - 90 * DAY);
    this.sql.exec(`DELETE FROM taps WHERE created_at < ? AND status IN ('sent','skipped','failed')`, now - 30 * DAY);
  }

  /* =============================================================== dashboard */

  /**
   * Who is still waiting, counted on request only (never on a dashboard poll): comments not
   * answered yet, how many people that is, how many will be skipped because they already got
   * that automation's DM, and the link taps still waiting.
   */
  async backlog() {
    this.ready();
    const now = Date.now();
    const waiting = `status IN ('queued','sending')`;
    const c = this.sql.exec<{ n: number; people: number; oldest: number | null; newest: number | null }>(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS people, MIN(created_at) AS oldest, MAX(created_at) AS newest FROM events WHERE ${waiting}`,
    ).one();
    const served = this.sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM events e WHERE e.${waiting} AND EXISTS (SELECT 1 FROM served s WHERE s.rule_id = e.rule_id AND s.user_id = e.user_id)`,
    ).one().n;
    // Distinct person and automation pairs not served yet: the most first DMs the queue can send ("once per person" is on for these).
    const toSend = this.sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM (SELECT DISTINCT e.user_id, e.rule_id FROM events e WHERE e.${waiting}
         AND NOT EXISTS (SELECT 1 FROM served s WHERE s.rule_id = e.rule_id AND s.user_id = e.user_id))`,
    ).one().n;
    const expiring = this.sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM events WHERE ${waiting} AND created_at < ?`, now - PRIVATE_REPLY_MAX_AGE + DAY,
    ).one().n;
    const ruleName = new Map(this.rules().map((r) => [r.id, r.name]));
    const byRule = this.sql.exec<{ rule_id: number; n: number; people: number }>(
      `SELECT rule_id, COUNT(*) AS n, COUNT(DISTINCT user_id) AS people FROM events WHERE ${waiting} GROUP BY rule_id ORDER BY n DESC`,
    ).toArray().map((r) => ({ rule: ruleName.get(r.rule_id) ?? null, comments: r.n, people: r.people }));
    const t = this.sql.exec<{ n: number; people: number; oldest: number | null }>(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id || ':' || rule_id) AS people, MIN(created_at) AS oldest FROM taps WHERE ${waiting}`,
    ).one();
    const f = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM followups WHERE ${waiting}`).one().n;
    const gentle = this.num("gentle_until");
    return {
      comments: { waiting: c.n, people: c.people, already_sent_before: served, dms_to_send: toSend, expire_within_a_day: expiring, oldest: c.oldest, newest: c.newest, by_automation: byRule },
      link_taps: { waiting: t.n, people: t.people, oldest: t.oldest, window_closes: t.oldest ? t.oldest + TAP_MAX_AGE : null },
      followups: { waiting: f },
      paused_until: this.pausedUntil() > now ? this.pausedUntil() : null,
      pause_kind: this.pausedUntil() > now ? this.kv("pause_kind") : null,
      slow_until: gentle > now ? gentle : null,
      seconds_meta_takes: Object.fromEntries(
        [...this.sendTimes].map(([k, t]) => [k, { sends: t.n, average: Math.round(t.ms / t.n / 100) / 10, slowest: Math.round(t.max / 100) / 10 }]),
      ),
      instagram_usage: (this.loadUsage(), this.usage.at)
        ? { percent: this.usage.percent, detail: this.usage.detail, at: this.usage.at, backlog_waiting_for_it: this.gaugeFreeAt(now) > now, new_comments_waiting_for_it: this.gaugeFreeAt(now, USAGE_FULL) > now }
        : null,
      seconds_between_dms: gentle > now ? this.catchUpGap(now) / 1000 : null,
    };
  }

  async overview() {
    this.ready();
    const now = Date.now();
    // The dashboard polls every 15 seconds while open: log every webhook until shortly after it stops.
    this.watchingUntil = now + 2 * MINUTE;
    const limits = limitsFrom(this.env);
    const stats = new Map(
      this.sql.exec<{ rule_id: number; matched: number; dms: number; links: number; clicks: number; failed: number }>(`SELECT * FROM rule_stats`)
        .toArray()
        .map(({ rule_id, ...s }) => [rule_id, s]),
    );
    // Capped, so a long queue doesn't cost thousands of row reads on every dashboard poll.
    const queued = Math.min(
      QUEUE_COUNT_CAP,
      this.sql.exec<{ n: number }>(
        `SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM events WHERE status IN ('queued','sending') LIMIT ?))
              + (SELECT COUNT(*) FROM (SELECT 1 FROM taps WHERE status IN ('queued','sending') LIMIT ?))
              + (SELECT COUNT(*) FROM (SELECT 1 FROM followups WHERE status IN ('queued','sending') LIMIT ?)) AS n`,
        QUEUE_COUNT_CAP, QUEUE_COUNT_CAP, QUEUE_COUNT_CAP,
      ).one().n,
    );
    const ruleName = new Map(this.rules().map((r) => [r.id, r.name]));
    const events = this.sql.exec<EventRow>(`SELECT * FROM events ORDER BY created_at DESC LIMIT 40`).toArray();
    const taps = this.sql.exec<TapRow>(`SELECT * FROM taps ORDER BY created_at DESC LIMIT 20`).toArray();
    const opens = this.sql.exec<FollowupRow>(`SELECT * FROM followups WHERE opened_at IS NOT NULL ORDER BY opened_at DESC LIMIT 20`).toArray();
    const activity = [
      ...events.map((e) => ({
        kind: "comment" as const, id: e.comment_id, at: e.created_at, updated_at: e.updated_at, username: e.username, user_id: e.user_id,
        text: e.text, rule: ruleName.get(e.rule_id) ?? null, status: e.status, detail: e.detail, public_status: e.public_status,
        like_status: e.like_status,
      })),
      ...taps.map((t) => ({
        kind: "tap" as const, id: t.mid, at: t.created_at, updated_at: t.updated_at, username: null, user_id: t.user_id,
        text: null, rule: ruleName.get(t.rule_id) ?? null, status: t.status, detail: t.detail, public_status: null,
      })),
      ...opens.map((f) => ({
        kind: "open" as const, id: f.code, at: f.opened_at!, updated_at: f.updated_at, username: null, user_id: f.user_id,
        text: null, rule: ruleName.get(f.rule_id) ?? null, status: f.status, detail: f.detail, public_status: null,
      })),
    ].sort((a, b) => b.at - a.at).slice(0, 50);

    return {
      account: {
        id: this.kv("ig_id"),
        username: this.kv("username"),
        name: this.kv("name"),
        picture: this.kv("picture"),
        mode: this.kv("mode"),
        page_linked: !!this.kv("page_id"),
        // Where DMs go now: the linked Page, or the Instagram account (after Meta refused the Page route, or with no Page).
        dm_route: this.kv("mode") === "unified" && this.kv("page_id") && this.kv("page_token") && this.kv("dm_route") !== "ig" ? "page" : "ig",
        connected_at: this.num("connected_at") || null,
      },
      status: {
        ...this.health(),
        last_webhook_at: this.num("last_webhook_at") || null,
        last_comment_at: this.num("last_comment_at") || null,
        last_tap_at: this.num("last_tap_at") || null,
        paused_until: this.pausedUntil() > now ? this.pausedUntil() : null,
        pause_kind: this.pausedUntil() > now ? this.kv("pause_kind") : null,
        pause_reason: this.pausedUntil() > now ? this.kv("pause_reason") : null,
        token_expires_at: this.kv("mode") === "instagram" ? this.num("token_expires_at") || null : null,
        likes_paused_until: this.num("like_paused_until") > now ? this.num("like_paused_until") : null,
        likes_pause_reason: this.num("like_paused_until") > now ? this.kv("like_pause_reason") : null,
      },
      limits,
      usage: {
        dm_hour: this.dmUsed(now),
        public_hour: this.countSends("public", now - HOUR),
        public_day: this.countSends("public", now - DAY),
        like_hour: this.usedIn("like", HOUR, now),
        like_day: this.usedIn("like", DAY, now),
        queued,
        queued_more: queued >= QUEUE_COUNT_CAP,
      },
      rules: this.rules().map((r) => ({ ...r, stats: stats.get(r.id) ?? { matched: 0, dms: 0, links: 0, clicks: 0, failed: 0 } })),
      activity,
      // Stored webhooks plus the ones only kept in memory, newest first.
      webhooks: [
        ...this.sql.exec<{ at: number; kind: string; who: string | null; text: string | null; outcome: string | null }>(
          `SELECT at, kind, who, text, outcome FROM hooklog ORDER BY id DESC LIMIT 30`,
        ).toArray(),
        ...this.quiet,
      ].sort((a, b) => b.at - a.at).slice(0, 30),
    };
  }

  /** Recent posts and Reels for the picker. Cached, because Graph calls share a small budget. */
  async media(force = false): Promise<MediaList> {
    this.ready();
    const now = Date.now();
    const cached = this.kv("media_cache");
    const fromCache = (): MediaList => (cached ? (JSON.parse(cached) as MediaList) : { items: [] });
    if (!force && cached && now - this.num("media_cached_at") < MEDIA_CACHE_MS) return fromCache();
    const c = await this.creds();
    if (!c) return { items: [], error: "Not connected" };
    const r = await graph.listMedia(c, 24);
    if (!r.ok) return { items: fromCache().items, error: r.error.message };
    const out: MediaList = {
      items: (r.data.data ?? []).map((m) => ({
        id: m.id,
        caption: (m.caption ?? "").slice(0, 300),
        type: m.media_product_type ?? m.media_type ?? null,
        thumb: m.thumbnail_url ?? m.media_url ?? null,
        permalink: m.permalink ?? null,
        timestamp: m.timestamp ?? null,
        ...(m.children?.data?.length ? { children: m.children.data.map((x) => x.id).filter((x): x is string => !!x) } : {}),
      })),
    };
    this.setKv("media_cache", JSON.stringify(out));
    this.setKv("media_cached_at", now);
    return out;
  }

  async saveRule(input: unknown, id?: number): Promise<{ ok: true; id: number } | { ok: false; errors: FieldErrors }> {
    this.ready();
    const v = validateRule(input);
    if (!v.ok) return v;
    const r = v.rule;
    const now = Date.now();
    let altIds: string[] = [];
    if (r.media_id) {
      const slides = await this.slidesOf(r.media_id);
      const before = id ? this.rule(id) : undefined;
      if (slides) altIds = slides;
      // Meta didn't answer: keep what we knew about this post rather than forget its slides.
      // (A draft that never went live never checked its post, so it has nothing to keep.)
      else if (before && before.published !== false && before.media_id === r.media_id) altIds = before.media_alt_ids;
      else return { ok: false, errors: { media_id: "Couldn't check this post with Instagram. Try again in a minute." } };
    }
    const cols = [
      r.name, r.active ? 1 : 0, r.media_id, r.media_permalink, r.media_thumb, r.media_caption, JSON.stringify(altIds), r.match_mode,
      JSON.stringify(r.keywords), JSON.stringify(r.public_replies), r.flow, r.opener_text, r.opener_button,
      r.link_text, r.link_url, r.link_button, r.track_clicks ? 1 : 0, r.once_per_user ? 1 : 0, r.followup ? 1 : 0, r.followup_text, r.like_comment ? 1 : 0,
      r.link_picture ? 1 : 0,
    ];
    // Going live publishes the automation and replaces any draft it had.
    const names = `name, active, media_id, media_permalink, media_thumb, media_caption, media_alt_ids, match_mode, keywords, public_replies, flow, opener_text, opener_button, link_text, link_url, link_button, track_clicks, once_per_user, followup, followup_text, like_comment, link_picture, published, draft`;
    cols.push(1, null);
    let ruleId: number;
    if (id) {
      const changed = this.updateRule(names, cols, now, id);
      if (!changed) return { ok: false, errors: { name: "This automation no longer exists." } };
      ruleId = id;
    } else ruleId = this.insertRule(names, cols, now);
    this.rulesCache = null;
    return { ok: true, id: ruleId };
  }

  /**
   * Save the editor as a draft. Nothing is checked beyond cleaning, and nothing goes live:
   * a new automation becomes a row that stays off until Go live, and edits to a live one
   * are kept beside it while the live version keeps answering. A draft that matches the
   * live version again clears the draft (`unchanged`).
   */
  async saveDraft(input: unknown, id?: number): Promise<{ ok: true; id: number; unchanged?: boolean } | { ok: false; errors: FieldErrors }> {
    this.ready();
    const d = cleanDraft(input);
    const now = Date.now();
    if (id) {
      const before = this.rule(id);
      if (!before) return { ok: false, errors: { name: "This automation no longer exists." } };
      if (before.published) {
        const unchanged = sameAsLive(d, cleanDraft(before));
        this.sql.exec(`UPDATE rules SET draft = ? WHERE id = ?`, unchanged ? null : JSON.stringify(d), id);
        this.rulesCache = null;
        return { ok: true, id, unchanged };
      }
    }
    const names = `name, active, media_id, media_permalink, media_thumb, media_caption, match_mode, keywords, public_replies, flow, opener_text, opener_button, link_text, link_url, link_button, track_clicks, once_per_user, followup, followup_text, like_comment, link_picture, published, draft`;
    const cols = [
      d.name, 0, d.media_id, d.media_permalink, d.media_thumb, d.media_caption, d.match_mode, JSON.stringify(d.keywords),
      JSON.stringify(d.public_replies), d.flow, d.opener_text, d.opener_button, d.link_text, d.link_url, d.link_button,
      d.track_clicks ? 1 : 0, d.once_per_user ? 1 : 0, d.followup ? 1 : 0, d.followup_text, d.like_comment ? 1 : 0, d.link_picture ? 1 : 0, 0, null,
    ];
    const ruleId = id ? (this.updateRule(names, cols, now, id, "published = 0") ? id : 0) : this.insertRule(names, cols, now);
    if (!ruleId) return { ok: false, errors: { name: "This automation no longer exists." } };
    this.rulesCache = null;
    return { ok: true, id: ruleId };
  }

  /** Drop a live automation's draft; the live version is untouched. */
  async discardDraft(id: number) {
    this.ready();
    this.sql.exec(`UPDATE rules SET draft = NULL WHERE id = ? AND published = 1`, id);
    this.rulesCache = null;
    return { ok: true };
  }

  private updateRule(names: string, cols: SqlStorageValue[], now: number, id: number, where = "1"): boolean {
    const set = names.split(", ").map((n) => `${n} = ?`).join(", ");
    return this.sql.exec(`UPDATE rules SET ${set}, updated_at = ? WHERE id = ? AND ${where}`, ...cols, now, id).rowsWritten > 0;
  }

  private insertRule(names: string, cols: SqlStorageValue[], now: number): number {
    // Disconnecting wipes this database, numbering included. The first automation gets a
    // number from the clock (the rest count on from it), so a tracked link in a DM from
    // before the reconnect can't lead to a new automation that got the same number.
    const firstId = this.kv("rule_ids_from") ? null : now;
    const id = this.sql.exec<{ id: number }>(
      `INSERT INTO rules (id, ${names}, created_at, updated_at) VALUES (?, ${cols.map(() => "?").join(", ")}, ?, ?) RETURNING id`,
      firstId, ...cols, now, now,
    ).one().id;
    if (firstId) this.setKv("rule_ids_from", id);
    return id;
  }

  /**
   * A carousel's slide ids. A comment webhook may name a slide instead of the album, so a
   * rule pinned to a carousel matches either. Taken from the picker's cache when possible.
   * Null when Meta couldn't be asked right now (a refusal about the post itself means it has none).
   */
  private async slidesOf(mediaId: string): Promise<string[] | null> {
    const cached = this.kv("media_cache");
    if (cached) {
      try {
        const hit = (JSON.parse(cached) as MediaList).items.find((m) => m.id === mediaId);
        if (hit) return hit.children ?? [];
      } catch {
        /* fall through to Meta */
      }
    }
    const c = await this.creds();
    if (!c) return null;
    const r = await graph.mediaChildren(c, mediaId);
    if (r.ok) return (r.data.children?.data ?? []).map((x) => x.id).filter((x): x is string => !!x).slice(0, 20);
    return r.error.kind === "permanent" ? [] : null;
  }

  async setRuleActive(id: number, active: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
    this.ready();
    // A draft that never went live has nothing checked yet: it goes on only through Go live.
    if (active && this.rule(id)?.published === false) return { ok: false, error: "This is a draft. Open it and press Go live to turn it on." };
    this.sql.exec(`UPDATE rules SET active = ?, updated_at = ? WHERE id = ?`, active ? 1 : 0, Date.now(), id);
    this.rulesCache = null;
    return { ok: true };
  }

  async deleteRule(id: number) {
    this.ready();
    const now = Date.now();
    this.sql.exec(`DELETE FROM rules WHERE id = ?`, id);
    this.sql.exec(`DELETE FROM rule_stats WHERE rule_id = ?`, id);
    this.sql.exec(`DELETE FROM served WHERE rule_id = ?`, id);
    this.sql.exec(`UPDATE events SET status = 'skipped', detail = 'Automation was deleted.', updated_at = ? WHERE rule_id = ? AND status = 'queued'`, now, id);
    this.sql.exec(`UPDATE taps SET status = 'skipped', detail = 'Automation was deleted.', updated_at = ? WHERE rule_id = ? AND status = 'queued'`, now, id);
    this.sql.exec(`UPDATE followups SET status = 'skipped', detail = 'Automation was deleted.', updated_at = ? WHERE rule_id = ? AND status = 'queued'`, now, id);
    this.sql.exec(`DELETE FROM followups WHERE rule_id = ? AND status = 'waiting'`, id);
    this.rulesCache = null;
    return { ok: true };
  }

  /**
   * Dry run: which automation would this comment trigger? With no post given, automations
   * pinned to a post count too, as if the comment were on their post; `post` says which.
   */
  async testMatch(text: string, mediaId: string | null) {
    this.ready();
    const t = String(text ?? "").slice(0, 2000);
    const rules = this.rules();
    let rule = pickRule(rules, mediaId ?? undefined, t);
    if (!rule && !mediaId) {
      const hit = pickRule(anyPost(rules), undefined, t);
      rule = hit ? rules.find((r) => r.id === hit.id) ?? null : null;
    }
    return {
      rule: rule ? { id: rule.id, name: rule.name, flow: rule.flow, pinned: !!rule.media_id, post: rule.media_id ? rule.media_caption || null : null } : null,
    };
  }

  /**
   * The comments on one post that you replied to from your own account: people who commented
   * before its automation went live and got an answer by hand. With send, each one not handled
   * yet is queued for the post's automation. It gets the DM only, since you've replied in public.
   * `contains` keeps only the comments where one of your replies includes that text.
   */
  async answerReplied(mediaId: string, send: boolean, contains: string | null) {
    this.ready();
    const rule = this.rules().find((r) => r.active && (r.media_id === mediaId || r.media_alt_ids.includes(mediaId)));
    if (!rule) return { ok: false as const, error: "No live automation is set on this post." };
    const c = await this.creds();
    if (!c) return { ok: false as const, error: "Not connected." };
    const igId = this.kv("ig_id");
    const own = (this.kv("username") ?? "").toLowerCase();
    const mine = (x: graph.CommentItem) =>
      (!!x.from?.id && x.from.id === igId) || (!!own && (x.from?.username ?? x.username ?? "").toLowerCase() === own);
    const needle = contains?.trim().toLowerCase() || null;

    const all: graph.CommentItem[] = [];
    let after: string | undefined;
    for (let page = 0; page < REPLIED_MAX_PAGES; page++) {
      const r = await graph.mediaComments(c, mediaId, after);
      if (!r.ok) return { ok: false as const, error: r.error.message };
      all.push(...(r.data.data ?? []));
      after = r.data.paging?.next ? r.data.paging.cursors?.after : undefined;
      if (!after) break;
    }

    const now = Date.now();
    const out: { id: string; username: string | null; text: string; at: string | null; your_reply: string; state: string }[] = [];
    let queued = 0;
    for (const cm of all) {
      if (mine(cm)) continue;
      const replies = (cm.replies?.data ?? []).filter(mine);
      const reply = needle ? replies.find((x) => (x.text ?? "").toLowerCase().includes(needle)) : replies[0];
      if (!reply) continue;
      const userId = cm.from?.id ?? null;
      const at = cm.timestamp ? Date.parse(cm.timestamp) : NaN;
      const createdAt = Number.isFinite(at) ? Math.min(at, now) : now;
      const existing = this.sql.exec<{ status: string }>(`SELECT status FROM events WHERE comment_id = ?`, cm.id).toArray()[0];
      let state: string;
      if (existing) state = `already handled (${existing.status})`;
      else if (!userId) state = "skipped: Meta didn't say who wrote it";
      else if (createdAt < now - PRIVATE_REPLY_MAX_AGE) state = "too old: Meta only allows a DM within 7 days";
      else if (rule.once_per_user && this.wasServed(rule.id, userId)) state = "already sent this person the link";
      else state = send ? "queued" : "will send";
      if (send && state === "queued") {
        const inserted = this.sql.exec(
          `INSERT INTO events (comment_id, rule_id, media_id, user_id, username, text, status, detail, next_at, replied, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', 'Queued by hand: you had replied to this comment.', ?, 1, ?, ?) ON CONFLICT(comment_id) DO NOTHING`,
          cm.id, rule.id, mediaId, userId, cm.from?.username ?? cm.username ?? null, (cm.text ?? "").slice(0, 500), now, createdAt, now,
        ).rowsWritten > 0;
        if (inserted) {
          this.bump(rule.id, "matched");
          queued++;
        } else state = "already handled";
      }
      out.push({ id: cm.id, username: cm.from?.username ?? cm.username ?? null, text: (cm.text ?? "").slice(0, 200), at: cm.timestamp ?? null, your_reply: (reply.text ?? "").slice(0, 200), state });
    }
    if (queued) await this.wake(now);
    return { ok: true as const, rule: rule.name, comments_read: all.length, more: !!after, queued, comments: out };
  }

  async retry(commentId: string) {
    this.ready();
    const now = Date.now();
    // After unclear answers the first DM may have gone out, so keep that on record: if
    // Meta now refuses a second reply, the comment is marked "Probably sent", not failed.
    const n = this.sql.exec(
      `UPDATE events SET status = 'queued', attempts = CASE WHEN detail LIKE 'No clear answer%' THEN 1 ELSE 0 END, next_at = ?, detail = 'Retry requested.', updated_at = ?
       WHERE comment_id = ? AND status = 'failed' AND created_at > ?`,
      now, now, commentId, now - PRIVATE_REPLY_MAX_AGE,
    ).rowsWritten;
    if (n) await this.wake(now);
    return { ok: n > 0 };
  }

  async resume() {
    this.ready();
    const now = Date.now();
    // The owner's explicit call: this ends a restriction pause too. The queue built up during
    // it still goes out slowly, so ending it early can't turn into a burst of DMs.
    const restricted = ["blocked", "dm_block"].includes(this.kv("pause_kind") ?? "") || this.num("blocked_until") > now || this.inDmBlock();
    if (restricted) this.setKv("gentle_until", Math.max(this.num("gentle_until"), now + GENTLE_FOR));
    this.clearPause();
    this.setKv("blocked_until", null);
    this.setKv("blocked_reason", null);
    this.setKv("backoff_ms", null);
    this.setKv("throttle_at", null);
    this.setKv("public_paused_until", null);
    this.setKv("like_paused_until", null);
    this.setKv("like_pause_kind", null);
    this.setKv("like_pause_reason", null);
    await this.release(now);
    return { ok: true };
  }

  /**
   * A tracked link was opened. Returns the URL that actually went out in a DM, so guessing
   * ids reveals nothing that hasn't been sent already (not an edited link that isn't out
   * yet, nor one from an automation that never sent). Link-preview bots aren't counted.
   * `code` names whose link it was: the first time a person opens it, their follow-up is queued.
   */
  async click(ruleId: number, count = true, code: string | null = null): Promise<string | null> {
    this.ready();
    const url = this.sql.exec<{ live_url: string | null }>(`SELECT live_url FROM rules WHERE id = ?`, ruleId).toArray()[0]?.live_url ?? null;
    if (!url) return null;
    if (!count) return url;
    this.bump(ruleId, "clicks");
    const rule = code ? this.rule(ruleId) : undefined;
    if (rule && rule.active && rule.followup && rule.followup_text) {
      const now = Date.now();
      const row = this.sql.exec<{ user_id: string }>(
        `SELECT user_id FROM followups WHERE code = ? AND rule_id = ? AND status = 'waiting' AND window_until > ?`, code, ruleId, now,
      ).toArray()[0];
      if (row) {
        // Once per person: someone who taps again later gets a new link, but not the follow-up again.
        const already = this.sql.exec(
          `SELECT 1 FROM followups WHERE user_id = ? AND rule_id = ? AND status IN ('queued','sending','sent') LIMIT 1`, row.user_id, ruleId,
        ).toArray().length > 0;
        this.sql.exec(
          `UPDATE followups SET status = ?, detail = ?, next_at = ?, opened_at = ?, updated_at = ? WHERE code = ?`,
          already ? "skipped" : "queued", already ? "Already sent this person the follow-up." : null, now, now, now, code,
        );
        if (!already) await this.wake(now);
      }
    }
    return url;
  }
}

/** A random code for a follow-up link: 72 bits, URL-safe, 12 characters. */
function newCode(): string {
  const b = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...b)).replaceAll("+", "-").replaceAll("/", "_");
}

/** The rules as if none were pinned to a post: "would the words match anywhere?" */
const anyPost = (rules: Rule[]): Rule[] => rules.map((r) => ({ ...r, media_id: null, media_alt_ids: [] }));

/** A short tag for a string (FNV-1a, base 36). Not secret: it only has to change when the string does. */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** Typed in a message, it becomes the link, so the link shows where buttons don't (instagram.com). */
export const LINK_TOKEN = "{link}";
/** A function replacement, so "$&" and the like in a URL are kept as typed. */
export const withLink = (text: string, url: string) => text.replaceAll(LINK_TOKEN, () => url);

const utf8 = new TextEncoder();
const utf8Length = (s: string) => utf8.encode(s).length;

/** Cut a string to at most `max` UTF-8 bytes without splitting a character. */
export function truncateUtf8(s: string, max: number): string {
  if (max <= 0) return "";
  if (utf8Length(s) <= max) return s;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const n = utf8Length(ch);
    if (used + n > max) break;
    out += ch;
    used += n;
  }
  return out;
}
