import {
  ADMIN_LIST_MAX_LIMIT, MAX_DIRECTORY_TEXT_LENGTH, type AdminUserRecord, type AdminWorkspacePage,
  type AdminWorkspaceRecord, type UserDirectoryRecord,
} from "@gadgets/workshop-shared/api";
import { DurableObject } from "cloudflare:workers";

const SEARCH_RESULT_LIMIT = 10;
// Every authenticated user can reach this one DO, so a search bounds what it is asked to scan.
const MAX_QUERY_LENGTH = 1000;
const MAX_EXCLUDE_IDS = 1000;
// A page stops early once its text would pass this many characters, which keeps it far below the
// RPC message limit whatever the directory holds, since ids are stored whole.
const MAX_PAGE_TEXT_LENGTH = 1_000_000;

/** A Durable Object id (64 lowercase hex characters), as product analytics names an account by
 * its user DO's. */
export const OBJECT_ID = /^[0-9a-f]{64}$/;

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
   * (usersOfAccounts()), name it: 64 hex characters. */
  account?: string;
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

/** A display name or title as the directory keeps and lists it: its first `max` characters, one
 * fewer rather than half of a surrogate pair. */
export function clamp(text: string, max = MAX_DIRECTORY_TEXT_LENGTH): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return text.slice(0, end);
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
// past the first one left out is ever read.
function collectPage<Row, Item extends { id: string }>(
    rows: Iterable<Row>, limit: number, toItem: (row: Row) => Item,
    textLength: (item: Item) => number): { items: Item[]; nextCursor?: string } {
  const items: Item[] = [];
  let text = 0;
  for (const row of rows) {
    const item = toItem(row);
    const length = textLength(item);
    if (items.length >= limit || (items.length > 0 && text + length > MAX_PAGE_TEXT_LENGTH)) {
      return { items, nextCursor: items[items.length - 1].id };
    }
    items.push(item);
    text += length;
  }
  return { items };
}

/**
 * Deployment-wide directory of users and workspaces: users find collaborators in it
 * (AuthenticatedApi.searchUsers()), and admins list the deployment's users and workspaces
 * (AdminApi.listUsers() and listWorkspaces()) and name the people the activity report ranks
 * (AdminApi.getActivityReport(), through usersOfAccounts()).
 * Each user DO mirrors its profile and activity here, with its own object id
 * (`UserDurableObject.#syncDirectory`), each Overseer mirrors its workspace
 * (`OverseerImpl.syncDirectory`) and takes it out on deletion (`removeFromDirectory`), and
 * AdminApiImpl removes a workspace it finds gone. Durable Objects cannot be enumerated, so the
 * directory fills as it is used: an account is listed once it has started a session since the
 * directory began recording accounts for user search (one recorded before the admin listings is
 * listed without `lastLogin` until its next session), a workspace when it is next opened.
 *
 * The activity report's counts are kept apart, in AdminActivityDurableObject, so that a report
 * reading its window never queues search and syncs here. Analytics name an account by its Durable
 * Object id, so the report names a person through the id each account reports of itself
 * (UserDirectoryActivity.account), and lists one not yet reported by that id.
 *
 * The admin listings live here rather than in a store of their own because this is already the
 * deployment-wide singleton (always `getByName("")`), every user DO already feeds it through a
 * revision protocol that backfills lazily, and it is already migrated and bound in tests: a second
 * store would duplicate the users table, the sync protocol and the per-session writes.
 *
 * It is a finding aid, not a record: display names and titles take any length, so they are kept
 * and listed as their first MAX_DIRECTORY_TEXT_LENGTH characters, as boundAgentCatalog() clamps a
 * catalog (the admin audit log marks its cuts instead, since a record must not pass a fragment off
 * as the whole). Ids are identities and stay whole, and a username has no length limit, so a page
 * is bounded by its text as well as by its count.
 */
export class UserDirectoryDurableObject extends DurableObject<Cloudflare.Env> {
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
    // Who each account's Durable Object id belongs to, as the account reported
    // (UserDirectoryActivity.account): the user's id and name, copied here so that naming an
    // account (usersOfAccounts()) reads this table alone, whose keys and values are all bounded.
    // `users` is keyed by ids kept whole, and a lookup in it can read a long one of someone else's.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS account_users (
      account TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      name TEXT NOT NULL
    ) STRICT`);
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
   * is, for the activity report, with the name the directory has for the id once this sync is
   * applied; anything but a Durable Object id is refused before any write. Every sync of a user
   * DO carries it, so the name kept for the account follows the profile. It is not recorded for
   * an id longer than MAX_DIRECTORY_TEXT_LENGTH characters, so that usersOfAccounts() never has
   * a long id to read: the report lists such an account unnamed.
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
    const listed = this.ctx.storage.sql.exec<{ rev: number; name: string }>(
      "SELECT rev, name FROM users WHERE id = ?", record.id).one();
    const newest = listed.rev === rev;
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
    if (activity?.account !== undefined && record.id.length <= MAX_DIRECTORY_TEXT_LENGTH) {
      this.ctx.storage.sql.exec(
        `INSERT INTO account_users (account, id, name) VALUES (?, ?, ?)
         ON CONFLICT (account) DO UPDATE SET id = excluded.id, name = excluded.name`,
        // Clamped again: a row an earlier release wrote holds its name whole.
        activity.account, record.id, clamp(listed.name));
    }
    return true;
  }

  /**
   * Who each of `accounts` (Durable Object ids, as the activity report ranks them, most active
   * first) is, as listUsers() lists them, or null for one the directory cannot name: one whose
   * account has not reported itself yet (UserDirectoryActivity.account), or whose canonical id is
   * longer than MAX_DIRECTORY_TEXT_LENGTH characters, which syncUser() records for no account.
   * Each is one primary-key lookup in the accounts' own table, where every key, id and name is at
   * most that long, so the work is bounded by the number of accounts whatever ids the directory
   * holds. Throws for more than ADMIN_LIST_MAX_LIMIT accounts.
   */
  usersOfAccounts(accounts: string[]): (UserDirectoryRecord | null)[] {
    if (accounts.length > ADMIN_LIST_MAX_LIMIT) {
      throw new RangeError(`At most ${ADMIN_LIST_MAX_LIMIT} accounts can be named at once.`);
    }
    return accounts.map(account => {
      const [user] = this.ctx.storage.sql.exec<UserDirectoryRecord>(
        "SELECT id, name FROM account_users WHERE account = ?", account).toArray();
      return user ?? null;
    });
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
    }), user => user.id.length + user.name.length);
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
        + workspace.owner.name.length);
    return nextCursor === undefined ? { workspaces: items } : { workspaces: items, nextCursor };
  }
}
