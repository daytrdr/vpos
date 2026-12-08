import {
  ADMIN_ACTIVITY_KINDS, MAX_ADMIN_ACTIVITY_OUTPUTS, MAX_ADMIN_AUDIT_STATS_DAYS,
  type AdminActivityCounts, type AdminActivityKind, type AdminActivityPerson,
  type AdminActivityReport,
} from "@gadgets/workshop-shared/api";
import { DurableObject } from "cloudflare:workers";
import { utcDayKey } from "./ai-gateway-billing/limits/config.js";
import { OBJECT_ID, clamp } from "./user-directory.js";

const DAY_MS = 24 * 60 * 60_000;
// How many UTC days of activity are kept, today included: the longest window
// AdminApi.getActivityReport() reports on.
const ACTIVITY_RETENTION_DAYS = MAX_ADMIN_AUDIT_STATS_DAYS;
// Activity rows past the retention that one call deletes at most, so that a store left unused for
// long is trimmed over several calls rather than in one long write.
const ACTIVITY_PRUNE_BATCH = 1000;
// The most characters of an output format's id the activity table keeps: as many as a blueprint
// may declare (see sanitizeBlueprintOutput()), which the table holds to itself, since the id is a
// blueprint author's text.
const MAX_ACTIVITY_OUTPUT_LENGTH = 40;

/** One thing a person did, as recordAnalytics() reports it for the activity report (see
 * AdminActivityDurableObject.countActivity()). */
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

// A count of every kind of activity, each 0.
function noActivity(): AdminActivityCounts {
  return Object.fromEntries(ADMIN_ACTIVITY_KINDS.map(kind => [kind, 0])) as AdminActivityCounts;
}

function isActivityKind(kind: string): kind is AdminActivityKind {
  return (ADMIN_ACTIVITY_KINDS as readonly string[]).includes(kind);
}

/**
 * The deployment-wide store of the admin activity report's counts (AdminApi.getActivityReport()):
 * one row per UTC day, account, kind of activity and (for a gadget created) output format, added to
 * by every product analytics event (recordAnalytics() calls countActivity()) and kept
 * ACTIVITY_RETENTION_DAYS days. A singleton, always `getByName("")`.
 *
 * It is an object of its own so that its work falls only on best-effort counting and on admin
 * reports, as the admin audit log's stats() does (admin-audit.ts): a report reads every row of its
 * window, which must not queue the user directory's search and syncs behind it. Analytics name an
 * account by its Durable Object id, and the report names no one: the directory names the accounts
 * it ranks (UserDirectoryDurableObject.usersOfAccounts()).
 */
export class AdminActivityDurableObject extends DurableObject<Cloudflare.Env> {
  // The UTC day before which #activityStart() last found no activity rows left to delete.
  #prunedBefore = 0;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // `day` is the UTC day (epoch ms / DAY_MS), `output` '' unless a gadget created names its
    // format. Kept by day and no finer: the report gives counts, not when anyone did anything. Its
    // kinds are checked where it is written rather than by a CHECK, which SQLite cannot alter when
    // a kind is added.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS activity (
      day INTEGER NOT NULL,
      account TEXT NOT NULL,
      kind TEXT NOT NULL,
      output TEXT NOT NULL,
      count INTEGER NOT NULL,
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
      `INSERT INTO activity (day, account, kind, output, count) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT (day, account, kind, output) DO UPDATE SET count = activity.count + 1`,
      day, count.account, count.kind, output);
  }

  /**
   * The activity report (AdminActivityReport) for the last `days` UTC days of this object's
   * clock, today included, with the people most active in it: at most `limit`, most active first,
   * each by account alone (no `user`; AdminApiImpl names them through the directory). There is no
   * next page: the ranking would be read afresh for it, and a person whose activity rose, or aged
   * out, in between would be skipped or listed twice. `days` and `limit` are validated by the
   * caller (see adminAuditStatsDays() and adminListLimit()).
   *
   * Each of its queries reads the window's rows, so a report costs time linear in them: about
   * days × active accounts × kinds.
   */
  report(options: { days: number; limit: number }): AdminActivityReport {
    const { days, limit } = options;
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
    const gadgetsByOutput = sql.exec<{ output: string; n: number }>(
      `SELECT output, SUM(count) AS n FROM activity WHERE ${inWindow} AND kind = 'gadgetCreated'
       GROUP BY output ORDER BY n DESC, output LIMIT ${MAX_ADMIN_ACTIVITY_OUTPUTS}`, ...range,
    ).toArray().map(row => ({ output: row.output === "" ? null : row.output, count: row.n }));

    // The ranking counts everyone active (`active`, the same on every row) before it is limited.
    let activeUsers = 0;
    const people: AdminActivityPerson[] = [];
    for (const row of sql.exec<{ account: string; total: number; last_day: number; active: number }>(
        `SELECT account, SUM(count) AS total, MAX(day) AS last_day, COUNT(*) OVER () AS active
         FROM activity WHERE ${inWindow} GROUP BY account
         ORDER BY total DESC, account LIMIT ?`, ...range, limit)) {
      activeUsers = row.active;
      people.push({
        account: row.account,
        total: row.total,
        counts: noActivity(),
        lastActiveDay: utcDayKey(new Date(row.last_day * DAY_MS)),
      });
    }
    if (people.length > 0) {
      const byAccount = new Map(people.map(person => [person.account, person]));
      for (const row of sql.exec<{ account: string; kind: string; n: number }>(
          `SELECT account, kind, SUM(count) AS n FROM activity
           WHERE ${inWindow} AND account IN (SELECT value FROM json_each(?))
           GROUP BY account, kind`, ...range, JSON.stringify([...byAccount.keys()]))) {
        if (isActivityKind(row.kind)) byAccount.get(row.account)!.counts[row.kind] = row.n;
      }
    }

    return { days, activeUsers, totals, byDay, gadgetsByOutput, people };
  }
}
