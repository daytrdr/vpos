import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  ADMIN_ACTIVITY_KINDS, MAX_ADMIN_ACTIVITY_OUTPUTS, MAX_ADMIN_AUDIT_STATS_DAYS,
  MAX_DIRECTORY_TEXT_LENGTH, type AdminActivityKind,
} from "@gadgets/workshop-shared/api";
import { describe, expect, it } from "vitest";
import type { ActivityCount, UserDirectoryDurableObject } from "../src/user-directory.js";
// Load the whole backend (the pool's `main`) up front, as user-directory.test.ts does.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
  }
}

const DAY_MS = 24 * 60 * 60_000;

function directory(name: string) {
  return env.TEST_USER_DIRECTORY.getByName(`${name}-${crypto.randomUUID()}`);
}

// A Durable Object id, as analytics names an account.
function account(seed: string): string {
  return seed.repeat(64).slice(0, 64);
}

// The start of the UTC day `daysAgo` days before today, in epoch ms.
function dayStart(daysAgo: number): number {
  return (Math.floor(Date.now() / DAY_MS) - daysAgo) * DAY_MS;
}

function dayKey(daysAgo: number): string {
  return new Date(dayStart(daysAgo)).toISOString().slice(0, 10);
}

function count(who: string, kind: AdminActivityKind, at = Date.now(), output?: string)
    : ActivityCount {
  return { account: who, kind, at: new Date(at), ...output !== undefined && { output } };
}

function counts(partial: Partial<Record<AdminActivityKind, number>>) {
  return { ...Object.fromEntries(ADMIN_ACTIVITY_KINDS.map(kind => [kind, 0])), ...partial };
}

async function expectRejection(call: Promise<unknown>, message: string): Promise<void> {
  let caught: unknown;
  let rejected = false;
  try { await call; } catch (err) { rejected = true; caught = err; }
  expect(rejected).toBe(true);
  expect(String(caught)).toContain(message);
}

function activityRows(stub: DurableObjectStub<UserDirectoryDurableObject>) {
  return runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{
    day: number; account: string; kind: string; output: string; count: number;
  }>("SELECT day, account, kind, output, count FROM activity ORDER BY day, account, kind, output")
      .toArray());
}

describe("UserDirectoryDurableObject activity counts", () => {
  it("counts each kind per UTC day, with every day of the window listed", async () => {
    const stub = directory("counts");
    const ada = account("a");
    await stub.countActivity(count(ada, "chatStarted"));
    await stub.countActivity(count(ada, "messageSent"));
    await stub.countActivity(count(ada, "messageSent"));
    await stub.countActivity(count(ada, "messageSent", dayStart(2) + 5)); // two days ago

    const report = await stub.activityReport({ days: 7, limit: 50 });
    expect(report.days).toBe(7);
    expect(report.totals).toEqual(counts({ chatStarted: 1, messageSent: 3 }));
    expect(report.byDay.map(day => day.day)).toEqual(
        [6, 5, 4, 3, 2, 1, 0].map(dayKey));
    expect(report.byDay[6]).toEqual(
        { day: dayKey(0), activeUsers: 1, counts: counts({ chatStarted: 1, messageSent: 2 }) });
    expect(report.byDay[4]).toEqual(
        { day: dayKey(2), activeUsers: 1, counts: counts({ messageSent: 1 }) });
    expect(report.byDay[5]).toEqual({ day: dayKey(1), activeUsers: 0, counts: counts({}) });

    // One day's window holds today alone.
    const today = await stub.activityReport({ days: 1, limit: 50 });
    expect(today.byDay).toHaveLength(1);
    expect(today.totals).toEqual(counts({ chatStarted: 1, messageSent: 2 }));
  });

  it("splits days at UTC midnight", async () => {
    const stub = directory("midnight");
    const ada = account("a");
    await stub.countActivity(count(ada, "signIn", dayStart(0) - 1));
    await stub.countActivity(count(ada, "signIn", dayStart(0)));
    await stub.countActivity(count(ada, "signIn", dayStart(1)));

    const { byDay } = await stub.activityReport({ days: 3, limit: 50 });
    expect(byDay.map(day => [day.day, day.counts.signIn])).toEqual(
        [[dayKey(2), 0], [dayKey(1), 2], [dayKey(0), 1]]);
  });

  it("counts each person once over the window, however many days they were active", async () => {
    const stub = directory("distinct");
    const [ada, grace] = [account("a"), account("b")];
    for (const daysAgo of [0, 1, 2]) {
      await stub.countActivity(count(ada, "session", dayStart(daysAgo) + 1000));
    }
    await stub.countActivity(count(grace, "session", dayStart(1) + 1000));
    await stub.countActivity(count(grace, "messageSent", dayStart(1) + 2000));

    const report = await stub.activityReport({ days: 7, limit: 50 });
    expect(report.activeUsers).toBe(2);
    expect(report.byDay.slice(-3).map(day => day.activeUsers)).toEqual([1, 2, 1]);
    // A shorter window leaves out what came before it.
    expect((await stub.activityReport({ days: 1, limit: 50 })).activeUsers).toBe(1);
  });

  it("counts toward today an event dated after it", async () => {
    const stub = directory("future");
    await stub.countActivity(count(account("a"), "signIn", Date.now() + 3 * DAY_MS));
    const { byDay } = await stub.activityReport({ days: 1, limit: 50 });
    expect(byDay[0].counts.signIn).toBe(1);
  });

  it("keeps MAX_ADMIN_AUDIT_STATS_DAYS days, dropping what is older and pruning stored rows",
      async () => {
    const stub = directory("retention");
    const ada = account("a");
    // Rows stored before they passed the retention (as the clock moved on): more than one call
    // deletes, so the first call leaves some, and the next deletes the rest. None is ever counted.
    const stale = Math.floor(dayStart(MAX_ADMIN_AUDIT_STATS_DAYS) / DAY_MS);
    await runInDurableObject(stub, (_instance, state) => {
      for (let i = 0; i < 1005; i++) {
        state.storage.sql.exec(
          `INSERT INTO activity (day, account, kind, output, count)
           VALUES (?, ?, 'signIn', ?, 1)`, stale - (i % 3), ada, `o${i}`);
      }
    });
    const first = await stub.activityReport({ days: MAX_ADMIN_AUDIT_STATS_DAYS, limit: 50 });
    expect(first.totals.signIn).toBe(0);
    expect(first.activeUsers).toBe(0);
    expect(await activityRows(stub)).toHaveLength(5);
    await stub.activityReport({ days: 1, limit: 50 });
    expect(await activityRows(stub)).toEqual([]);

    // The window's first day is kept; the day before it is dropped on arrival.
    await stub.countActivity(count(ada, "signIn", dayStart(MAX_ADMIN_AUDIT_STATS_DAYS - 1)));
    await stub.countActivity(count(ada, "signIn", dayStart(MAX_ADMIN_AUDIT_STATS_DAYS)));
    expect((await activityRows(stub)).map(row => row.day)).toEqual([stale + 1]);
    const report = await stub.activityReport({ days: MAX_ADMIN_AUDIT_STATS_DAYS, limit: 50 });
    expect(report.totals.signIn).toBe(1);
    expect(report.byDay[0]).toMatchObject({ day: dayKey(MAX_ADMIN_AUDIT_STATS_DAYS - 1),
      activeUsers: 1 });
  });

  it("keeps an output format only for a gadget created, trimmed and bounded", async () => {
    const stub = directory("outputs");
    const ada = account("a");
    await stub.countActivity(count(ada, "gadgetCreated", undefined, "document"));
    await stub.countActivity(count(ada, "gadgetCreated", undefined, " document "));
    await stub.countActivity(count(ada, "gadgetCreated", undefined, "workflow"));
    await stub.countActivity(count(ada, "gadgetCreated"));
    await stub.countActivity(count(ada, "gadgetCreated", undefined, "   "));
    await stub.countActivity(count(ada, "gadgetCreated", undefined, "x".repeat(10_000)));
    // A surrogate pair straddling the bound is dropped whole.
    await stub.countActivity(count(ada, "gadgetCreated", undefined, `${"y".repeat(39)}😀`));
    await stub.countActivity(count(ada, "workspaceCreated", undefined, "document"));

    const report = await stub.activityReport({ days: 1, limit: 50 });
    expect(report.gadgetsByOutput).toEqual([
      { output: null, count: 2 },
      { output: "document", count: 2 },
      { output: "workflow", count: 1 },
      { output: "x".repeat(40), count: 1 },
      { output: "y".repeat(39), count: 1 },
    ]);
    expect(report.totals.gadgetCreated).toBe(7);
    expect((await activityRows(stub)).find(row => row.kind === "workspaceCreated")?.output)
        .toBe("");
  });

  it("lists at most MAX_ADMIN_ACTIVITY_OUTPUTS formats, most first", async () => {
    const stub = directory("output-cap");
    const ada = account("a");
    for (let i = 0; i < MAX_ADMIN_ACTIVITY_OUTPUTS + 5; i++) {
      await stub.countActivity(count(ada, "gadgetCreated", undefined, `format${i}`));
    }
    const last = `format${MAX_ADMIN_ACTIVITY_OUTPUTS + 4}`;
    await stub.countActivity(count(ada, "gadgetCreated", undefined, last));
    const { gadgetsByOutput } = await stub.activityReport({ days: 1, limit: 50 });
    expect(gadgetsByOutput).toHaveLength(MAX_ADMIN_ACTIVITY_OUTPUTS);
    expect(gadgetsByOutput[0]).toEqual({ output: last, count: 2 });
  });

  it("refuses a kind it does not know and an account that is not an object id", async () => {
    const stub = directory("refusals");
    await expectRejection(
        stub.countActivity(count(account("a"), "chatDeleted" as AdminActivityKind)),
        "Unknown kind of activity");
    await expectRejection(stub.countActivity(count("ada@example.com", "signIn")),
        "Durable Object id");
    await expectRejection(stub.countActivity(count(account("A"), "signIn")), "Durable Object id");
    await expectRejection(stub.countActivity(count(account("a"), "signIn", Number.NaN)),
        "valid date");
    expect(await activityRows(stub)).toEqual([]);
  });
});

describe("UserDirectoryDurableObject activity report: people", () => {
  it("names people through the account their object reported, and lists an unknown one by id",
      async () => {
    const stub = directory("join");
    const [ada, grace, unknown] = [account("a"), account("b"), account("c")];
    await stub.syncUser({ id: "ada@example.com", name: "Ada Lovelace" }, 0, { account: ada });
    // The account is recorded whatever the revision: a stale sync still carries it.
    await stub.syncUser({ id: "grace", name: "Grace Hopper" }, 5);
    await stub.syncUser({ id: "grace", name: "Stale" }, 1, { account: grace });
    await stub.countActivity(count(ada, "messageSent", dayStart(0) + 1));
    await stub.countActivity(count(ada, "messageSent", dayStart(0) + 2));
    await stub.countActivity(count(ada, "chatStarted", dayStart(0) + 3));
    await stub.countActivity(count(grace, "signIn", dayStart(1) + 4));
    await stub.countActivity(count(unknown, "accountCreated", dayStart(0) + 5));

    const { people } = await stub.activityReport({ days: 7, limit: 50 });
    expect(people).toEqual([
      {
        account: ada, user: { id: "ada@example.com", name: "Ada Lovelace" }, total: 3,
        counts: counts({ messageSent: 2, chatStarted: 1 }), lastActiveDay: dayKey(0),
      },
      {
        account: grace, user: { id: "grace", name: "Grace Hopper" }, total: 1,
        counts: counts({ signIn: 1 }), lastActiveDay: dayKey(1),
      },
      {
        account: unknown, total: 1, counts: counts({ accountCreated: 1 }), lastActiveDay: dayKey(0),
      },
    ]);
  });

  it("refuses an account that is not an object id before writing anything", async () => {
    const stub = directory("join-refusal");
    await expectRejection(
        stub.syncUser({ id: "ada", name: "Ada" }, 0, { account: "ada" }), "Durable Object id");
    expect(await stub.listUsers({ limit: 10 })).toEqual({ users: [] });
  });

  it("keeps the day of each count and no finer time", async () => {
    const stub = directory("days-only");
    const ada = account("a");
    await stub.countActivity(count(ada, "messageSent", dayStart(2) + 12_345));
    await stub.countActivity(count(ada, "messageSent", dayStart(0) + 67_890));
    const columns = await runInDurableObject(stub, (_instance, state) => state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('activity')").toArray()
        .map(row => row.name));
    expect(columns).toEqual(["day", "account", "kind", "output", "count"]);
    const [person] = (await stub.activityReport({ days: 7, limit: 50 })).people;
    expect(person.lastActiveDay).toBe(dayKey(0));
    expect(Object.keys(person).toSorted()).toEqual(["account", "counts", "lastActiveDay", "total"]);
    // Someone last active two days ago is named by that day.
    await stub.countActivity(count(account("b"), "signIn", dayStart(2) + 1));
    const earlier = (await stub.activityReport({ days: 7, limit: 50 })).people
        .find(p => p.account === account("b"));
    expect(earlier?.lastActiveDay).toBe(dayKey(2));
  });

  it("lists the most active people up to the limit, ties by account, and no next page",
      async () => {
    const stub = directory("ranking");
    const people = ["a", "b", "c", "d", "e"].map(account);
    const totals = [1, 3, 3, 2, 1];
    for (const [i, who] of people.entries()) {
      for (let n = 0; n < totals[i]; n++) await stub.countActivity(count(who, "session"));
    }
    const top = await stub.activityReport({ days: 1, limit: 2 });
    expect(top.people.map(person => [person.account, person.total]))
        .toEqual([[people[1], 3], [people[2], 3]]);
    expect("nextCursor" in top).toBe(false);
    // The window's figures count everyone, listed or not.
    expect(top.activeUsers).toBe(5);
    expect(top.totals.session).toBe(10);
    const all = await stub.activityReport({ days: 1, limit: 50 });
    expect(all.people.map(person => person.account))
        .toEqual([people[1], people[2], people[3], people[0], people[4]]);
    // A cursor from an earlier version of the report is not a way to page.
    const withCursor = await stub.activityReport(
        { days: 1, limit: 2, cursor: `3:${people[2]}` } as { days: number; limit: number });
    expect(withCursor.people).toEqual(top.people);
  });

  it("clamps names, and lists by account alone whoever's id and name would pass a million " +
      "characters, and goes on", async () => {
    const stub = directory("bounds");
    const longId = "u".repeat(600_000);
    const [first, second, third] = [account("a"), account("b"), account("c")];
    await stub.syncUser({ id: longId, name: "n".repeat(MAX_DIRECTORY_TEXT_LENGTH + 50) }, 0,
        { account: first });
    await stub.syncUser({ id: `${longId}2`, name: "Second" }, 0, { account: second });
    await stub.syncUser({ id: "third", name: "Third" }, 0, { account: third });
    for (const [who, times] of [[first, 3], [second, 2], [third, 1]] as const) {
      for (let i = 0; i < times; i++) await stub.countActivity(count(who, "signIn"));
    }

    const report = await stub.activityReport({ days: 1, limit: 50 });
    expect(report.activeUsers).toBe(3);
    expect(report.people.map(person => [person.account, person.user?.id.length ?? null]))
        .toEqual([[first, 600_000], [second, null], [third, 5]]);
    expect(report.people[0].user?.name).toBe("n".repeat(MAX_DIRECTORY_TEXT_LENGTH));
    // Listed without a name, but with everything else.
    expect(report.people[1]).toMatchObject({ total: 2, counts: counts({ signIn: 2 }) });
  });

  // The most active person alone at the bound: their id and name exactly fill it, or pass it by
  // one, which leaves them unnamed and still lists the rest.
  for (const over of [0, 1]) {
    it(`names the most active person whose id and name come to the bound${over ? ", plus one," : ""} ` +
        `${over ? "by account alone" : "in full"}, and lists the rest`, async () => {
      const stub = directory(`first-row-${over}`);
      const [first, second, third] = [account("a"), account("b"), account("c")];
      await stub.syncUser({ id: "i".repeat(1_000_000 - 4 + over), name: "Name" }, 0,
          { account: first });
      await stub.syncUser({ id: "second", name: "Second" }, 0, { account: second });
      await stub.syncUser({ id: "third", name: "Third" }, 0, { account: third });
      for (const [who, times] of [[first, 3], [second, 2], [third, 1]] as const) {
        for (let i = 0; i < times; i++) await stub.countActivity(count(who, "signIn"));
      }

      const { people } = await stub.activityReport({ days: 1, limit: 50 });
      expect(people.map(person => person.account)).toEqual([first, second, third]);
      expect(people[0].user === undefined).toBe(over === 1);
      // Nothing is left of the bound for the others once the first is named in full.
      expect(people.slice(1).map(person => person.user?.id ?? null))
          .toEqual(over ? ["second", "third"] : [null, null]);
    });
  }
});
