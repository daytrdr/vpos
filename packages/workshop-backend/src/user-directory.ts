import {
  ADMIN_ACTIVITY_KINDS, MAX_ADMIN_ACTIVITY_OUTPUTS, MAX_ADMIN_AUDIT_STATS_DAYS,
  MAX_DIRECTORY_TEXT_LENGTH, type AdminActivityCounts, type AdminActivityKind,
  type AdminActivityPerson, type AdminActivityReport, type AdminUserRecord,
  type AdminWorkspacePage, type AdminWorkspaceRecord, type UserDirectoryRecord,
} from "@gadgets/workshop-shared/api";
import { DurableObject } from "cloudflare:workers";
import { utcDayKey } from "./ai-gateway-billing/limits/config.js";

const SEARCH_RESULT_LIMIT = 10;
// Every authenticated user can reach this one DO, so a search bounds what it is asked to scan.
const MAX_QUERY_LENGTH = 1000;
const MAX_EXCLUDE_IDS = 1000;
// A page stops early once its text would pass this many characters, which keeps it far below the
// RPC message limit whatever the directory holds, since ids are stored whole.
const MAX_PAGE_TEXT_LENGTH = 1_000_000;

const DAY_MS = 24 * 60 * 60_000;
// How many UTC days of activity the directory keeps, today included: the longest window
// AdminApi.getActivityReport() reports on.
const ACTIVITY_RETENTION_DAYS = MAX_ADMIN_AUDIT_STATS_DAYS;
// Activity rows past the retention that one call deletes at most, so that a directory left
// unused for long is trimmed over several calls rather than in one long write.
const ACTIVITY_PRUNE_BATCH = 1000;
// The most characters of an output format's id the activity table keeps: as many as a blueprint
// may declare (see sanitizeBlueprintOutput()), which the table holds to itself, since the id is a
// blueprint author's text.
const MAX_ACTIVITY_OUTPUT_LENGTH = 40;
// A Durable Object id, as product analytics names an account by its user DO's.
const OBJECT_ID = /^[0-9a-f]{64}$/;
// An activity report's cursor: the last person's total and account.
const ACTIVITY_CURSOR = /^(0|[1-9][0-9]{0,15}):([0-9a-f]{64})$/;

/** How often a user DO or an Overseer reports activity to the directory at most: an hour, the
 * precision of AdminUserRecord.lastLogin and AdminWorkspaceRecord.lastActive. */
export const DIRECTORY_ACTIVITY_INTERVAL_MS = 60 * 60_000;

/** What a user DO reports of its account beside its profile (see syncUser()). */
export type UserDirectoryActivity = {
  /** When the account was created, if recorded; the first known value is kept. */
  created?: Date;
  /** When the session being reported started; the stored value only moves forward. */
  lastLogin?: Date;
  /** The account's Durable Object id, by which product analytics, and so the activity report
   * (activityReport()), name it: 64 hex characters. */
  account?: string;
};

/** One thing a person did, as recordAnalytics() reports it for the activity report (see
 * countActivity()). */
export type ActivityCount = {
  /** The account's Durable Object id (UserDirectoryActivity.account). */
  account: string;
  /** What they did. */
  kind: AdminActivityKind;
  /** For "gadgetCreated", the output format the gadget produces (BlueprintOutput.id), if any. */
  output?: string;
  /** When they did it. */
  at: Date;
};

/** A workspace as its Overseer reports it to the directory (see syncWorkspace()). */
export type WorkspaceDirectoryEntry = {
  /** The workspace (Overseer Durable Object) id. */
  id: string;
  /** Its title as of the sync's revision, whole; the directory keeps its first
   * MAX_DIRECTORY_TEXT_LENGTH characters. */
  title: string;
  /** The owner's canonical user id. */
  ownerId: string;
  /** When it was initialised, if known. */
  created?: Date;
  /** When it was last active, if this sync reports activity; the stored value only moves forward. */
  lastActive?: Date;
};

/** One page of UserDirectoryDurableObject.listUsers(): AdminUserRecord without `isAdmin`, which
 * AdminApiImpl adds from ADMINS. */
export type UserDirectoryPage = { users: Omit<AdminUserRecord, "isAdmin">[]; nextCursor?: string };

// A display name or title as the directory keeps and lists it: its first `max` characters, one
// fewer rather than half of a surrogate pair.
function clamp(text: string, max = MAX_DIRECTORY_TEXT_LENGTH): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return text.slice(0, end);
}

// A count of every kind of activity, each 0.
function noActivity(): AdminActivityCounts {
  return Object.fromEntries(ADMIN_ACTIVITY_KINDS.map(kind => [kind, 0])) as AdminActivityCounts;
}

function isActivityKind(kind: string): kind is AdminActivityKind {
  return (ADMIN_ACTIVITY_KINDS as readonly string[]).includes(kind);
}

// Name and id are joined by a newline in search_text, so a needle containing one could match
// across the two fields.
function validateQuery(query: string): void {
  if (query.length > MAX_QUERY_LENGTH || /[\r\n]/.test(query)) {
    throw new Error(
      `Search query must be at most ${MAX_QUERY_LENGTH} characters with no line breaks.`);
  }
}

// A time as the directory stores it: epoch ms, NULL for unknown.
function epochMs(date: Date | undefined): number | null {
  return date ? date.getTime() : null;
}

// Collects rows into one page in the order a query yields them: at most `limit` (the query asks
// for one more, to learn whether another page follows), and fewer once their text would pass
// MAX_PAGE_TEXT_LENGTH, though never none while any remain. Rows are read one at a time, so none
// past the first one left out is ever read. The next page starts after `cursorOf` the last item.
function collectPage<Row, Item>(
    rows: Iterable<Row>, limit: number, toItem: (row: Row) => Item,
    textLength: (item: Item) => number, cursorOf: (item: Item) => string)
    : { items: Item[]; nextCursor?: string } {
  const items: Item[] = [];
  let text = 0;
  for (const row of rows) {
    const item = toItem(row);
    const length = textLength(item);
    if (items.length >= limit || (items.length > 0 && text + length > MAX_PAGE_TEXT_LENGTH)) {
      return { items, nextCursor: cursorOf(items[items.length - 1]) };
    }
    items.push(item);
    text += length;
  }
  return { items };
}

/**
 * Deployment-wide directory of users and workspaces: users find collaborators in it
 * (AuthenticatedApi.searchUsers()), and admins list the deployment's users and workspaces
 * (AdminApi.listUsers() and listWorkspaces()) and read what people do (AdminApi.getActivityReport()).
 * Each user DO mirrors its profile and activity here, with its own object id
 * (`UserDurableObject.#syncDirectory`), each Overseer mirrors its workspace
 * (`OverseerImpl.syncDirectory`) and takes it out on deletion (`removeFromDirectory`), and
 * AdminApiImpl removes a workspace it finds gone. Durable Objects cannot be enumerated, so the
 * directory fills as it is used: an account is listed once it has started a session since the
 * directory began recording accounts for user search (one recorded before the admin listings is
 * listed without `lastLogin` until its next session), a workspace when it is next opened.
 *
 * The activity report's counts are kept here too, one row per UTC day, account, kind of activity
 * and (for a gadget created) output format, added to by every product analytics event
 * (recordAnalytics() calls countActivity()) and kept ACTIVITY_RETENTION_DAYS days. Analytics name
 * an account by its Durable Object id, so the report names a person through the id each account
 * reports of itself (UserDirectoryActivity.account), and lists one not yet reported by that id.
 *
 * The admin listings and the report live here rather than in a store of their own because this is
 * already the deployment-wide singleton (always `getByName("")`), every user DO already feeds it
 * through a revision protocol that backfills lazily, and it is already migrated and bound in tests:
 * a second store would duplicate the users table, the sync protocol and the per-session writes,
 * and the report would have to join across stores to name anyone.
 *
 * It is a finding aid, not a record: display names and titles take any length, so they are kept
 * and listed as their first MAX_DIRECTORY_TEXT_LENGTH characters, as boundAgentCatalog() clamps a
 * catalog (the admin audit log marks its cuts instead, since a record must not pass a fragment off
 * as the whole). Ids are identities and stay whole, and a username has no length limit, so a page
 * is bounded by its text as well as by its count.
 */
export class UserDirectoryDurableObject extends DurableObject<Cloudflare.Env> {
  // The UTC day before which #activityStart() last found no activity rows left to delete.
  #prunedBefore = 0;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      search_text TEXT NOT NULL,
      rev INTEGER NOT NULL
    ) STRICT`);
    // Times are epoch ms; NULL means unknown.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS user_activity (
      id TEXT PRIMARY KEY,
      created INTEGER,
      last_login INTEGER
    ) STRICT`);
    // The accounts a deployment admin has blocked, as their user DOs last reported (syncUser()).
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS blocked_users (id TEXT PRIMARY KEY) STRICT");
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      search_text TEXT NOT NULL,
      created INTEGER,
      last_active INTEGER,
      rev INTEGER NOT NULL
    ) STRICT`);
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS workspaces_by_owner ON workspaces (owner_id, id)");
    // Which canonical user id each account's Durable Object id belongs to, as the account reported
    // (UserDirectoryActivity.account).
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS user_accounts (
      account TEXT PRIMARY KEY,
      id TEXT NOT NULL
    ) STRICT`);
    // The activity report's counts (see countActivity()): `day` is the UTC day (epoch ms / DAY_MS),
    // `output` '' unless a gadget created names its format, `last_at` the latest event in epoch ms.
    // Its kinds are checked where it is written rather than by a CHECK, which SQLite cannot alter
    // when a kind is added.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS activity (
      day INTEGER NOT NULL,
      account TEXT NOT NULL,
      kind TEXT NOT NULL,
      output TEXT NOT NULL,
      count INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      PRIMARY KEY (day, account, kind, output)
    ) STRICT`);
  }

  // The first UTC day the activity table keeps rows of, as of `today`. Up to ACTIVITY_PRUNE_BATCH
  // rows before it are deleted the first time this instance asks each day, and again on every
  // call until none remain (#prunedBefore); nothing reads a row before it in any case.
  #activityStart(today: number): number {
    const start = today - (ACTIVITY_RETENTION_DAYS - 1);
    if (this.#prunedBefore < start) {
      const deletion = this.ctx.storage.sql.exec(
        `DELETE FROM activity WHERE rowid IN
           (SELECT rowid FROM activity WHERE day < ? LIMIT ${ACTIVITY_PRUNE_BATCH})`, start);
      deletion.toArray();
      if (deletion.rowsWritten < ACTIVITY_PRUNE_BATCH) this.#prunedBefore = start;
    }
    return start;
  }

  /**
   * Insert or update one user's record: the name clamped to MAX_DIRECTORY_TEXT_LENGTH, the search
   * text built from the clamped name and the id's first MAX_DIRECTORY_TEXT_LENGTH characters, the
   * id whole. `rev` is the user DO's profile revision: a record already at a higher revision is
   * left alone, so syncs that arrive out of order still converge on the newest profile.
   * `activity` is merged whatever `rev` is, as UserDirectoryActivity says. `blocked` is whether a
   * deployment admin has blocked the account, for listUsers(): the user DO is the authority (it
   * is what refuses the sign-ins), counts a change of it as a revision, and so it is kept as the
   * profile is, from the newest revision only. A replay of that revision sets it again: the
   * directory of an earlier release took the revision and ignored `blocked`.
   * `activity.account` records which account's Durable Object the id belongs to, whatever `rev`
   * is, for the activity report; anything but a Durable Object id is refused before any write.
   * @returns true, which that earlier directory did not: a user DO takes any other answer to
   * mean the directory has yet to be told.
   */
  syncUser(record: UserDirectoryRecord, rev: number, activity?: UserDirectoryActivity,
      blocked = false): true {
    if (activity?.account !== undefined && !OBJECT_ID.test(activity.account)) {
      throw new TypeError("An account must be named by its Durable Object id.");
    }
    const name = clamp(record.name);
    this.ctx.storage.sql.exec(
      `INSERT INTO users (id, name, search_text, rev) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, search_text = excluded.search_text,
         rev = excluded.rev
       WHERE excluded.rev > users.rev`,
      record.id, name, `${clamp(record.id)}\n${name}`.toLowerCase(), rev);
    const newest = this.ctx.storage.sql.exec<{ rev: number }>(
      "SELECT rev FROM users WHERE id = ?", record.id).one().rev === rev;
    if (newest) {
      this.ctx.storage.sql.exec(
        blocked ? "INSERT OR IGNORE INTO blocked_users (id) VALUES (?)"
                : "DELETE FROM blocked_users WHERE id = ?",
        record.id);
    }
    if (activity?.created || activity?.lastLogin) {
      this.ctx.storage.sql.exec(
        `INSERT INTO user_activity (id, created, last_login) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           created = coalesce(user_activity.created, excluded.created),
           last_login = max(coalesce(user_activity.last_login, excluded.last_login),
                            coalesce(excluded.last_login, user_activity.last_login))`,
        record.id, epochMs(activity.created), epochMs(activity.lastLogin));
    }
    if (activity?.account !== undefined) {
      this.ctx.storage.sql.exec(
        `INSERT INTO user_accounts (account, id) VALUES (?, ?)
         ON CONFLICT (account) DO UPDATE SET id = excluded.id`,
        activity.account, record.id);
    }
    return true;
  }

  /**
   * Count one thing a person did toward the activity report: one more on the row of its UTC day,
   * account, kind and output format. Refuses a kind not in ADMIN_ACTIVITY_KINDS and an account
   * that is not a Durable Object id, writing nothing. The output is kept only for "gadgetCreated",
   * trimmed and as its first 40 characters, and an empty one counts as none. An event dated
   * before the retention is dropped, and one dated after today (by this object's clock) counts
   * toward today.
   */
  countActivity(count: ActivityCount): void {
    if (!isActivityKind(count.kind)) throw new TypeError("Unknown kind of activity.");
    if (!OBJECT_ID.test(count.account)) {
      throw new TypeError("An account must be named by its Durable Object id.");
    }
    const at = count.at.getTime();
    if (!Number.isFinite(at)) throw new TypeError("An activity's time must be a valid date.");
    const today = Math.floor(Date.now() / DAY_MS);
    const day = Math.min(Math.floor(at / DAY_MS), today);
    if (day < this.#activityStart(today)) return;
    const output = count.kind === "gadgetCreated" && count.output !== undefined
        ? clamp(count.output.trim(), MAX_ACTIVITY_OUTPUT_LENGTH) : "";
    this.ctx.storage.sql.exec(
      `INSERT INTO activity (day, account, kind, output, count, last_at) VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (day, account, kind, output) DO UPDATE SET
         count = activity.count + 1, last_at = max(activity.last_at, excluded.last_at)`,
      day, count.account, count.kind, output, at);
  }

  /**
   * The activity report (AdminActivityReport) for the last `days` UTC days of this object's
   * clock, today included, with one page of the people active in it: at most `limit`, most
   * active first, after `cursor` (the previous page's `nextCursor`), and fewer once their ids and
   * names would pass a million characters, as listUsers()'s pages are. Each person is named
   * through the account their Durable Object id reported (see syncUser()), with their display name
   * clamped. Rejects a malformed `cursor`; `days` and `limit` are validated by the caller (see
   * adminAuditStatsDays() and adminListLimit()).
   */
  activityReport(options: { days: number; cursor?: string; limit: number }): AdminActivityReport {
    const { days, cursor, limit } = options;
    let after: { total: number; account: string } | undefined;
    if (cursor !== undefined) {
      const match = ACTIVITY_CURSOR.exec(cursor);
      if (!match) throw new TypeError("Malformed activity report cursor.");
      after = { total: Number(match[1]), account: match[2] };
    }
    const sql = this.ctx.storage.sql;
    const today = Math.floor(Date.now() / DAY_MS);
    const first = today - (days - 1);
    // The window's rows; a row dated after today (one written before this object's clock moved
    // back) waits for its day.
    const inWindow = "day BETWEEN ? AND ?";
    const range = [Math.max(first, this.#activityStart(today)), today];

    const totals = noActivity();
    const byDay = Array.from({ length: days }, (_, i) => ({
      day: utcDayKey(new Date((first + i) * DAY_MS)), activeUsers: 0, counts: noActivity(),
    }));
    for (const row of sql.exec<{ day: number; kind: string; n: number }>(
        `SELECT day, kind, SUM(count) AS n FROM activity WHERE ${inWindow} GROUP BY day, kind`,
        ...range)) {
      if (!isActivityKind(row.kind)) continue;
      byDay[row.day - first].counts[row.kind] += row.n;
      totals[row.kind] += row.n;
    }
    for (const row of sql.exec<{ day: number; n: number }>(
        `SELECT day, COUNT(DISTINCT account) AS n FROM activity WHERE ${inWindow} GROUP BY day`,
        ...range)) {
      byDay[row.day - first].activeUsers = row.n;
    }
    const activeUsers = sql.exec<{ n: number }>(
      `SELECT COUNT(DISTINCT account) AS n FROM activity WHERE ${inWindow}`, ...range).one().n;
    const gadgetsByOutput = sql.exec<{ output: string; n: number }>(
      `SELECT output, SUM(count) AS n FROM activity WHERE ${inWindow} AND kind = 'gadgetCreated'
       GROUP BY output ORDER BY n DESC, output LIMIT ${MAX_ADMIN_ACTIVITY_OUTPUTS}`, ...range,
    ).toArray().map(row => ({ output: row.output === "" ? null : row.output, count: row.n }));

    const rows = sql.exec<{
      account: string; total: number; last_at: number; id: string | null; name: string | null;
    }>(
      `SELECT ranked.account AS account, ranked.total AS total, ranked.last_at AS last_at,
         user_accounts.id AS id, users.name AS name
       FROM (SELECT account, SUM(count) AS total, MAX(last_at) AS last_at FROM activity
             WHERE ${inWindow} GROUP BY account
             ${after ? "HAVING total < ? OR (total = ? AND account > ?)" : ""}) AS ranked
         LEFT JOIN user_accounts ON user_accounts.account = ranked.account
         LEFT JOIN users ON users.id = user_accounts.id
       ORDER BY ranked.total DESC, ranked.account LIMIT ?`,
      ...range, ...after ? [after.total, after.total, after.account] : [], limit + 1);
    const { items: people, nextCursor } = collectPage(rows, limit, (row): AdminActivityPerson => ({
      account: row.account,
      ...row.id !== null && { user: { id: row.id, name: clamp(row.name ?? row.id) } },
      total: row.total,
      counts: noActivity(),
      lastActive: new Date(row.last_at),
    }), person => person.account.length + (person.user
        ? person.user.id.length + person.user.name.length : 0),
    person => `${person.total}:${person.account}`);
    if (people.length > 0) {
      const byAccount = new Map(people.map(person => [person.account, person]));
      for (const row of sql.exec<{ account: string; kind: string; n: number }>(
          `SELECT account, kind, SUM(count) AS n FROM activity
           WHERE ${inWindow} AND account IN (SELECT value FROM json_each(?))
           GROUP BY account, kind`, ...range, JSON.stringify([...byAccount.keys()]))) {
        if (isActivityKind(row.kind)) byAccount.get(row.account)!.counts[row.kind] = row.n;
      }
    }

    const report: AdminActivityReport =
        { days, activeUsers, totals, byDay, gadgetsByOutput, people };
    if (nextCursor !== undefined) report.nextCursor = nextCursor;
    return report;
  }

  /**
   * Insert or update one workspace, its title clamped and its search text bounded as syncUser()'s
   * are. `rev` is the Overseer's time-based directory revision, so a workspace reinitialised under
   * the same id outranks what its earlier life reported: a higher `rev` replaces the title, the
   * owner and (when the sync carries one) `created`; a lower or equal one changes none of them but
   * fills a `created` the row lacks. `lastActive` only moves forward.
   */
  syncWorkspace(entry: WorkspaceDirectoryEntry, rev: number): void {
    const title = clamp(entry.title);
    // Every expression in the SET list reads the row as it was before the update.
    this.ctx.storage.sql.exec(
      `INSERT INTO workspaces (id, title, owner_id, search_text, created, last_active, rev)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         title = iif(excluded.rev > workspaces.rev, excluded.title, workspaces.title),
         owner_id = iif(excluded.rev > workspaces.rev, excluded.owner_id, workspaces.owner_id),
         search_text = iif(excluded.rev > workspaces.rev, excluded.search_text,
                           workspaces.search_text),
         created = iif(excluded.rev > workspaces.rev,
                       coalesce(excluded.created, workspaces.created),
                       coalesce(workspaces.created, excluded.created)),
         last_active = max(coalesce(workspaces.last_active, excluded.last_active),
                           coalesce(excluded.last_active, workspaces.last_active)),
         rev = max(workspaces.rev, excluded.rev)`,
      entry.id, title, entry.ownerId,
      `${entry.id}\n${title}\n${clamp(entry.ownerId)}`.toLowerCase(),
      epochMs(entry.created), epochMs(entry.lastActive), rev);
  }

  /** Forget a workspace: its Overseer, deleting it, or AdminApiImpl on finding it gone. */
  removeWorkspace(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM workspaces WHERE id = ?", id);
  }

  /**
   * The title (clamped) and owner the directory lists for a workspace, or null when it lists none:
   * what AdminApiImpl records for an open refused before reaching the workspace.
   * Rejects an id over 1000 characters (workspace ids are 64).
   */
  workspaceListing(id: string): { title: string; ownerId: string } | null {
    if (id.length > MAX_QUERY_LENGTH) {
      throw new Error(`Workspace id must be at most ${MAX_QUERY_LENGTH} characters.`);
    }
    const row = this.ctx.storage.sql.exec<{ title: string; owner_id: string }>(
      "SELECT title, owner_id FROM workspaces WHERE id = ?", id).toArray()[0];
    return row ? { title: clamp(row.title), ownerId: row.owner_id } : null;
  }

  /**
   * Case-insensitive substring search over name and id, excluding every id in `excludeIds`.
   * The id is indexed first so an exact id starts at position one; ties sort by id then name.
   * Rejects a query over `MAX_QUERY_LENGTH` characters or containing a line break, and more than
   * `MAX_EXCLUDE_IDS` distinct exclusions. Names are clamped as every read clamps them, since a
   * row stored before the directory clamped may hold more.
   */
  searchUsers(query: string, excludeIds: string[]): UserDirectoryRecord[] {
    validateQuery(query);
    const excluded = [...new Set(excludeIds)];
    if (excluded.length > MAX_EXCLUDE_IDS) {
      throw new Error(`At most ${MAX_EXCLUDE_IDS} users can be excluded from a search.`);
    }
    const needle = query.trim().toLowerCase();
    if (needle === "") return [];
    return this.ctx.storage.sql.exec<UserDirectoryRecord>(
      `SELECT id, name FROM users
       WHERE id NOT IN (SELECT value FROM json_each(?)) AND instr(search_text, ?) > 0
       ORDER BY instr(search_text, ?), id, name COLLATE NOCASE
       LIMIT ${SEARCH_RESULT_LIMIT}`,
      JSON.stringify(excluded), needle, needle,
    ).toArray().map(({ id, name }) => ({ id, name: clamp(name) }));
  }

  /**
   * Users in id order after `cursor` (the previous page's last id, of any length), matching
   * `query` as searchUsers() matches (blank matches all), with their activity, whether they are
   * blocked (see syncUser()) and clamped names:
   * at most `limit`, and fewer once the page's ids and names would pass a million characters
   * (never none while any remain). Rejects a `query` over 1000 characters or with a line break;
   * `limit` is validated by the caller (see adminListLimit()).
   */
  listUsers(options: { query?: string; cursor?: string; limit: number }): UserDirectoryPage {
    const { query = "", cursor, limit } = options;
    validateQuery(query);
    const needle = query.trim().toLowerCase();
    const conditions: string[] = [];
    const bindings: string[] = [];
    if (cursor !== undefined) {
      conditions.push("users.id > ?");
      bindings.push(cursor);
    }
    if (needle !== "") {
      conditions.push("instr(users.search_text, ?) > 0");
      bindings.push(needle);
    }
    const rows = this.ctx.storage.sql.exec<{
      id: string; name: string; created: number | null; last_login: number | null;
      blocked: number;
    }>(
      `SELECT users.id AS id, users.name AS name, user_activity.created AS created,
         user_activity.last_login AS last_login, blocked_users.id IS NOT NULL AS blocked
       FROM users LEFT JOIN user_activity ON user_activity.id = users.id
         LEFT JOIN blocked_users ON blocked_users.id = users.id
       ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
       ORDER BY users.id LIMIT ?`,
      ...bindings, limit + 1);
    const { items, nextCursor } = collectPage(rows, limit, row => ({
      id: row.id,
      name: clamp(row.name),
      ...row.created !== null && { created: new Date(row.created) },
      ...row.last_login !== null && { lastLogin: new Date(row.last_login) },
      ...row.blocked === 1 && { blocked: true as const },
    }), user => user.id.length + user.name.length, user => user.id);
    return nextCursor === undefined ? { users: items } : { users: items, nextCursor };
  }

  /**
   * Workspaces in id order after `cursor`, of `owner` (matched exactly, any length) if given,
   * matching `query` against id, title and owner id, each owner's display name joined from the
   * users table and clamped (their id, clamped, while it has none); paged and bounded as
   * listUsers() is, counting ids, titles and owners. Rejects what listUsers() rejects.
   */
  listWorkspaces(options: { owner?: string; query?: string; cursor?: string; limit: number })
      : AdminWorkspacePage {
    const { owner, query = "", cursor, limit } = options;
    validateQuery(query);
    const needle = query.trim().toLowerCase();
    const conditions: string[] = [];
    const bindings: string[] = [];
    if (owner !== undefined) {
      conditions.push("workspaces.owner_id = ?");
      bindings.push(owner);
    }
    if (cursor !== undefined) {
      conditions.push("workspaces.id > ?");
      bindings.push(cursor);
    }
    if (needle !== "") {
      conditions.push("instr(workspaces.search_text, ?) > 0");
      bindings.push(needle);
    }
    const rows = this.ctx.storage.sql.exec<{
      id: string; title: string; owner_id: string; owner_name: string | null;
      created: number | null; last_active: number | null;
    }>(
      `SELECT workspaces.id AS id, workspaces.title AS title, workspaces.owner_id AS owner_id,
         users.name AS owner_name, workspaces.created AS created,
         workspaces.last_active AS last_active
       FROM workspaces LEFT JOIN users ON users.id = workspaces.owner_id
       ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
       ORDER BY workspaces.id LIMIT ?`,
      ...bindings, limit + 1);
    const { items, nextCursor } = collectPage(rows, limit, (row): AdminWorkspaceRecord => ({
      id: row.id,
      title: clamp(row.title),
      owner: { id: row.owner_id, name: clamp(row.owner_name ?? row.owner_id) },
      ...row.created !== null && { created: new Date(row.created) },
      ...row.last_active !== null && { lastActive: new Date(row.last_active) },
    }), workspace => workspace.id.length + workspace.title.length + workspace.owner.id.length
        + workspace.owner.name.length, workspace => workspace.id);
    return nextCursor === undefined ? { workspaces: items } : { workspaces: items, nextCursor };
  }
}
