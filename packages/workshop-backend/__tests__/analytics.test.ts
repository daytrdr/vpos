import { describe, expect, it, vi } from "vitest";
import type { ActivityEventType } from "@gadgets/observability/metrics";
import type { AdminActivityKind } from "@gadgets/workshop-shared/api";
import { defaultOutputFormatId } from "../src/admin-config.js";
import {
  recordAnalytics, toActivityCount, toActivityMetric, type ProductAnalyticsInput,
} from "../src/analytics.js";
import { isRandomBlueprintId, randomBlueprintId } from "../src/blueprint-archive.js";

const USER = "a".repeat(64);
const OWNER = "b".repeat(64);
const WORKSPACE = "c".repeat(64);
const workspace = { user_id: USER, gadget_id: WORKSPACE, gadget_owner_user_id: OWNER };

// Keyed by event name, so a new ProductAnalyticsInput variant fails to type-check until it is
// given an expected metric here.
const CASES: { [N in ProductAnalyticsInput["event_name"]]:
    [Extract<ProductAnalyticsInput, { event_name: N }>, ActivityEventType] } = {
  account_created:
      [{ event_name: "account_created", user_id: USER, source: "gatekeeper" }, "account.created"],
  user_authenticated:
      [{ event_name: "user_authenticated", user_id: USER, source: "password" },
       "user.authenticated"],
  blueprint_imported:
      [{ event_name: "blueprint_imported", user_id: USER, blueprint_id: "bp" },
       "blueprint.imported"],
  gadget_created:
      [{ event_name: "gadget_created", ...workspace, source: "blank" }, "workspace.created"],
  gadget_opened:
      [{ event_name: "gadget_opened", ...workspace, source: "direct" }, "workspace.opened"],
  gadget_deleted: [{ event_name: "gadget_deleted", ...workspace }, "workspace.deleted"],
  gadget_interaction:
      [{ event_name: "gadget_interaction", ...workspace, interaction_type: "chat_started" },
       "workspace.interaction"],
  connection_created:
      [{ event_name: "connection_created", ...workspace, gatekeeper_id: 1,
         connection_type: "gatekeeper" }, "connection.created"],
  connection_removed:
      [{ event_name: "connection_removed", ...workspace, gatekeeper_id: 1 },
       "connection.removed"],
  blueprint_created:
      [{ event_name: "blueprint_created", ...workspace, blueprint_id: "bp" }, "blueprint.created"],
  workpiece_created:
      [{ event_name: "workpiece_created", ...workspace, workpiece_id: 4, source: "chat" },
       "gadget.created"],
  workpiece_proposed:
      [{ event_name: "workpiece_proposed", ...workspace, workpiece_id: 4 }, "gadget.proposed"],
};

describe("toActivityMetric", () => {
  it.each(Object.values(CASES))("maps %o", (event, eventType) => {
    expect(toActivityMetric(event).eventType).toBe(eventType);
  });

  it("carries the workspace ids and the event's qualifier", () => {
    expect(toActivityMetric(CASES.gadget_interaction[0])).toEqual({
      eventType: "workspace.interaction",
      actorId: USER,
      ownerId: OWNER,
      workspaceId: WORKSPACE,
      detail: "chat_started",
    });
  });

  it("treats a workspace's creator as its owner when the caller doesn't name one", () => {
    expect(toActivityMetric(
        { event_name: "gadget_created", user_id: USER, gadget_id: WORKSPACE, source: "blank" }))
        .toMatchObject({ actorId: USER, ownerId: USER });
  });

  it("records the gadget, and how a permanent one came to be", () => {
    expect(toActivityMetric(CASES.workpiece_created[0]))
        .toMatchObject({ gadgetId: 4, detail: "chat" });
    expect(toActivityMetric(CASES.workpiece_proposed[0])).toMatchObject({ gadgetId: 4 });
  });
});

// What each event counts toward the admin activity report, keyed as CASES is so that a new event
// fails to type-check until it is mapped here.
const ACTIVITY: { [N in ProductAnalyticsInput["event_name"]]: AdminActivityKind | null } = {
  account_created: "accountCreated",
  user_authenticated: "signIn",
  blueprint_imported: "blueprintImported",
  gadget_created: "workspaceCreated",
  gadget_opened: "workspaceOpened",
  gadget_deleted: "workspaceDeleted",
  gadget_interaction: "chatStarted",
  connection_created: "connectionCreated",
  connection_removed: "connectionRemoved",
  blueprint_created: "blueprintPublished",
  workpiece_created: "gadgetCreated",
  workpiece_proposed: null,
};

describe("toActivityCount", () => {
  const at = new Date("2026-03-04T05:06:07Z");

  it.each(Object.entries(CASES))("maps %s", (name, [event]) => {
    const kind = ACTIVITY[name as ProductAnalyticsInput["event_name"]];
    expect(toActivityCount(event, at)).toEqual(kind === null ? null : { account: USER, kind, at });
  });

  it("tells a sign-in from a session a stored token or Cloudflare Access starts", () => {
    const kinds = (["password", "gatekeeper", "session_token", "cf_access"] as const).map(source =>
        toActivityCount({ event_name: "user_authenticated", user_id: USER, source }, at)?.kind);
    expect(kinds).toEqual(["signIn", "signIn", "session", "session"]);
  });

  it("maps every chat and gadget interaction", () => {
    const kinds = (["chat_started", "chat_message_sent", "code_merged", "gadget_ui_connected"] as
        const).map(interaction_type => toActivityCount(
            { event_name: "gadget_interaction", ...workspace, interaction_type }, at)?.kind);
    expect(kinds).toEqual(["chatStarted", "messageSent", "changesMerged", "gadgetUiOpened"]);
  });

  it("carries a created gadget's output format", () => {
    expect(toActivityCount({ ...CASES.workpiece_created[0], output_id: "workflow" }, at))
        .toEqual({ account: USER, kind: "gadgetCreated", output: "workflow", at });
  });

  it("counts nothing for an event that names no user", () => {
    expect(toActivityCount(
        { event_name: "workpiece_created", gadget_id: WORKSPACE, workpiece_id: 1,
          source: "chat" } as unknown as ProductAnalyticsInput, at)).toBeNull();
  });
});

// A context whose activity store answers countActivity() with `countActivity`, keeping what it is asked
// to wait for.
function context(countActivity: () => Promise<void>) {
  const waited: Promise<unknown>[] = [];
  const getByName = vi.fn(() => ({ countActivity }));
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => { waited.push(promise); },
    exports: { AdminActivityDurableObject: { getByName } },
  } as unknown as ExecutionContext;
  return { ctx, waited, getByName };
}

describe("recordAnalytics' activity count", () => {
  const env = {} as Cloudflare.Env;
  const event: ProductAnalyticsInput =
      { event_name: "gadget_interaction", ...workspace, interaction_type: "chat_message_sent" };

  it("sends the count to the deployment's activity store without awaiting it", async () => {
    let release!: () => void;
    const countActivity = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const { ctx, waited, getByName } = context(countActivity);
    expect(recordAnalytics(ctx, env, event)).toBeUndefined();
    expect(getByName).toHaveBeenCalledWith("");
    expect(countActivity).toHaveBeenCalledWith(
        { account: USER, kind: "messageSent", at: expect.any(Date) });
    expect(waited).toHaveLength(1);
    release();
    await expect(waited[0]).resolves.toBeUndefined();
  });

  it("drops a failed count, never throwing into the caller", async () => {
    const { ctx, waited } = context(() => Promise.reject(new Error("activity store overloaded")));
    expect(() => recordAnalytics(ctx, env, event)).not.toThrow();
    await expect(waited[0]).resolves.toBeUndefined();
  });

  it("drops a count whose store cannot be reached at all", () => {
    const throwing = { waitUntil: () => {}, get exports(): never { throw new Error("no exports"); } };
    expect(() => recordAnalytics(throwing as unknown as ExecutionContext, env, event)).not.toThrow();
    const absent = { waitUntil: () => {}, exports: {} } as unknown as ExecutionContext;
    expect(() => recordAnalytics(absent, env, event)).not.toThrow();
  });

  it("sends nothing for an event that counts nothing", () => {
    const { ctx, getByName } = context(() => Promise.resolve());
    recordAnalytics(ctx, env, CASES.workpiece_proposed[0]);
    expect(getByName).not.toHaveBeenCalled();
  });
});

describe("a format named by a blueprint's id", () => {
  it("is recognised whatever randomBlueprintId() mints, and nothing a format declares is", () => {
    for (let i = 0; i < 1000; i++) expect(isRandomBlueprintId(randomBlueprintId())).toBe(true);
    for (const id of ["document", "format.document", "workflow", "a".repeat(31),
        "a".repeat(33), "A".repeat(32), `${"a".repeat(31)}g`, ""]) {
      expect(isRandomBlueprintId(id)).toBe(false);
    }
  });

  it("is the id a format its blueprint does not declare is given", () => {
    // A minted id is 32 characters, so defaultOutputFormatId() keeps it whole: its prefix-and-
    // fingerprint branch, for ids over 40, is never given one (a bundled id is a public name).
    for (let i = 0; i < 100; i++) {
      const id = randomBlueprintId();
      expect(defaultOutputFormatId(id)).toBe(id);
      expect(isRandomBlueprintId(defaultOutputFormatId(id))).toBe(true);
    }
  });

  it("is not counted, the gadget being counted as no format, and no format reaches Pipelines",
      () => {
    const sent: { properties: Record<string, unknown> }[] = [];
    const analyticsEnv = { PRODUCT_ANALYTICS: { send: vi.fn(async (records: typeof sent) => {
      sent.push(...records);
    }) } } as unknown as Cloudflare.Env;
    const countActivity = vi.fn(() => Promise.resolve());
    const { ctx } = context(countActivity);
    const secret = defaultOutputFormatId(randomBlueprintId());
    recordAnalytics(ctx, analyticsEnv, { ...CASES.workpiece_created[0], output_id: secret });
    recordAnalytics(ctx, analyticsEnv, { ...CASES.workpiece_created[0], output_id: "workflow" });

    expect(JSON.stringify(sent)).not.toContain(secret);
    // The format is the report's alone: the Pipelines record is as it was before the report.
    const properties = { gadget_owner_user_id: OWNER, workpiece_id: 4, source: "chat" };
    expect(sent.map(record => record.properties)).toEqual([properties, properties]);
    expect(JSON.stringify(countActivity.mock.calls)).not.toContain(secret);
    expect(countActivity.mock.calls).toEqual([
      [{ account: USER, kind: "gadgetCreated", at: expect.any(Date) }],
      [{ account: USER, kind: "gadgetCreated", output: "workflow", at: expect.any(Date) }],
    ]);
  });
});
