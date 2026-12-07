import { DurableObject } from "cloudflare:workers";
import type { Env, LoginMode } from "./types";

/**
 * The one global object: which Instagram accounts are connected, and who owns each.
 * Webhooks are routed through it (Instagram id or linked Page id → account object).
 *
 * v1 has a single owner, "admin". Multi-tenant later means real owner ids here and a
 * sign-in that sets them; the per-account objects don't change.
 */

const MIGRATIONS: string[][] = [
  [
    `CREATE TABLE accounts (
      ig_id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      name TEXT, picture TEXT, page_id TEXT,
      owner TEXT NOT NULL DEFAULT 'admin',
      mode TEXT NOT NULL,
      connected_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX accounts_owner ON accounts(owner)`,
    `CREATE INDEX accounts_page ON accounts(page_id)`,
    `CREATE TABLE login_failures (ip TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE INDEX login_failures_ip ON login_failures(ip, at)`,
  ],
  [
    // One counter row per client (plus "*" for everyone together) instead of a row per
    // attempt: an attempt writes two rows and reads two, however many there have been.
    `DROP TABLE login_failures`,
    `CREATE TABLE login_attempts (client TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL) WITHOUT ROWID`,
  ],
];

const LOGIN_WINDOW = 15 * 60_000;
const LOGIN_MAX_PER_CLIENT = 10;  // per IPv4 address or IPv6 /64
const LOGIN_MAX_TOTAL = 50;       // from everyone together, against guessing from many addresses
const EVERYONE = "*";

export interface AccountSummary extends Record<string, SqlStorageValue> {
  ig_id: string;
  username: string;
  name: string | null;
  picture: string | null;
  page_id: string | null;
  owner: string;
  mode: string;
  connected_at: number;
  updated_at: number;
}

export class DirectoryDO extends DurableObject<Env> {
  private sql: SqlStorage;
  /** Client (or "*") → when its block ends. Blocked attempts are refused here without touching storage. */
  private blockedUntil = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL)`);
      const row = this.sql.exec<{ version: number }>(`SELECT version FROM _schema LIMIT 1`).toArray()[0];
      let version = row?.version ?? 0;
      if (!row) this.sql.exec(`INSERT INTO _schema (version) VALUES (0)`);
      for (; version < MIGRATIONS.length; version++) {
        ctx.storage.transactionSync(() => {
          for (const stmt of MIGRATIONS[version]) this.sql.exec(stmt);
          this.sql.exec(`UPDATE _schema SET version = ?`, version + 1);
        });
      }
    });
  }

  async list(owner?: string): Promise<AccountSummary[]> {
    return owner
      ? this.sql.exec<AccountSummary>(`SELECT * FROM accounts WHERE owner = ? ORDER BY connected_at`, owner).toArray()
      : this.sql.exec<AccountSummary>(`SELECT * FROM accounts ORDER BY connected_at`).toArray();
  }

  async get(igId: string): Promise<AccountSummary | null> {
    return this.sql.exec<AccountSummary>(`SELECT * FROM accounts WHERE ig_id = ?`, igId).toArray()[0] ?? null;
  }

  /** Every id a webhook entry may carry, mapped to the Instagram account it belongs to. */
  async routes(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const a of this.sql.exec<{ ig_id: string; page_id: string | null }>(`SELECT ig_id, page_id FROM accounts`)) {
      out[a.ig_id] = a.ig_id;
      if (a.page_id) out[a.page_id] = a.ig_id;
    }
    return out;
  }

  async upsert(a: { igId: string; username: string; name: string | null; picture: string | null; pageId: string | null; mode: LoginMode; owner: string }) {
    const now = Date.now();
    const existing = await this.get(a.igId);
    // An account belongs to whoever connected it first. Someone else can't take it over.
    if (existing && existing.owner !== a.owner) return { ok: false as const, error: "This Instagram account is already connected by someone else." };
    this.sql.exec(
      `INSERT INTO accounts (ig_id, username, name, picture, page_id, owner, mode, connected_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ig_id) DO UPDATE SET username = excluded.username, name = excluded.name, picture = excluded.picture,
         page_id = excluded.page_id, mode = excluded.mode, updated_at = excluded.updated_at`,
      a.igId, a.username, a.name, a.picture, a.pageId, a.owner, a.mode, now, now,
    );
    return { ok: true as const };
  }

  async remove(igId: string, owner: string) {
    const n = this.sql.exec(`DELETE FROM accounts WHERE ig_id = ? AND owner = ?`, igId, owner).rowsWritten;
    return { ok: n > 0 };
  }

  /* ------------------------------------------------ sign-in attempt limiting */

  /**
   * Count a sign-in attempt before the password is checked, in one synchronous step, so
   * parallel guesses can't all pass the check before any is recorded. A correct password
   * clears the client's count afterwards. Returns false when over a limit.
   */
  async loginAttempt(client: string, knownDevice = false): Promise<boolean> {
    const now = Date.now();
    if ((this.blockedUntil.get(client) ?? 0) > now) return false;
    // A browser that signed in before isn't held by the overall limit, so someone guessing
    // from many addresses can't lock the owner out. Its own address still has its limit.
    if (knownDevice) return this.count(client, LOGIN_MAX_PER_CLIENT, now);
    if ((this.blockedUntil.get(EVERYONE) ?? 0) > now) return false;
    if (this.blockedUntil.size > 1000) this.blockedUntil.clear(); // forgetting only costs a storage check
    // Everyone first: once the overall limit is hit, no per-client rows are written at all.
    return this.count(EVERYONE, LOGIN_MAX_TOTAL, now) && this.count(client, LOGIN_MAX_PER_CLIENT, now);
  }

  /** Add one attempt to a fixed 15-minute window. False, and blocked until the window ends, once over `max`. */
  private count(client: string, max: number, now: number): boolean {
    const row = this.sql.exec<{ n: number; since: number }>(
      `INSERT INTO login_attempts (client, n, since) VALUES (?, 1, ?)
       ON CONFLICT(client) DO UPDATE SET
         n = CASE WHEN since <= ? THEN 1 ELSE n + 1 END,
         since = CASE WHEN since <= ? THEN excluded.since ELSE since END
       RETURNING n, since`,
      client, now, now - LOGIN_WINDOW, now - LOGIN_WINDOW,
    ).one();
    // A new overall window: drop clients whose window has ended. At most a window's worth
    // of rows (LOGIN_MAX_TOTAL) is left to read.
    if (client === EVERYONE && row.n === 1) this.sql.exec(`DELETE FROM login_attempts WHERE since <= ? AND client != ?`, now - LOGIN_WINDOW, EVERYONE);
    if (row.n <= max) return true;
    this.blockedUntil.set(client, row.since + LOGIN_WINDOW);
    return false;
  }

  /** A correct password: that client starts over, and its attempt doesn't count against everyone. */
  async loginSucceeded(client: string, knownDevice = false) {
    this.sql.exec(`DELETE FROM login_attempts WHERE client = ?`, client);
    // A known device's attempt wasn't counted against everyone, so there is nothing to give back.
    if (!knownDevice) this.sql.exec(`UPDATE login_attempts SET n = MAX(n - 1, 0) WHERE client = ?`, EVERYONE);
    this.blockedUntil.delete(client);
  }
}
