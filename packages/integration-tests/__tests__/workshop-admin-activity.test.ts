import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type {
  AdminActivityCounts, AdminActivityPerson, AdminActivityReport, AdminApi, AuthenticatedApi,
  WorkpieceId,
} from "@gadgets/workshop-shared/api";
import { diffFiles } from "@gadgets/workshop-shared/code-change";
import { ADMIN_USERNAME, startHarness, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  connect, logIn, nextUsernames, signUp, stubFor, waitFor, WorkpieceRecorder,
} from "../src/rpc-client.js";

// The activity report is deployment-wide, so this file owns its harness and runs serially.
const network = new NetworkInterceptor();
const fileScope = new DisposableStack();
let harness: Harness;
let admin: RpcStub<AdminApi>;

beforeAll(async () => {
  network.install();
  harness = await startHarness({ gatekeepers: [] });
  const adminApi = fileScope.use(await signUp(fileScope.use(connect(harness.url)), ADMIN_USERNAME));
  const adminStub = fileScope.use(await adminApi.getAdminApi());
  if (adminStub === null) throw new Error("The deployment admin API was unavailable");
  admin = adminStub;
});

afterAll(async () => {
  try {
    fileScope.dispose();
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

/** `userId`'s entry among the people of today's report: this file's people are fewer than the
 * most it lists. */
async function personOf(userId: string): Promise<AdminActivityPerson | null> {
  const report: AdminActivityReport = await admin.getActivityReport({ days: 1, limit: 200 });
  expect(report.people.length).toBe(report.activeUsers);
  return report.people.find(entry => entry.user?.id === userId) ?? null;
}

/** `userId`'s counts today, once `ready` accepts them. */
function countsOf(userId: string, label: string, ready: (counts: AdminActivityCounts) => boolean)
    : Promise<AdminActivityCounts> {
  return waitFor(label, async () => {
    const counts = (await personOf(userId))?.counts;
    return counts && ready(counts) ? counts : null;
  });
}

const headOf = (workpieces: WorkpieceRecorder, gadgetId: WorkpieceId, after?: string) =>
  waitFor(`a new head for gadget ${gadgetId}`, async () => {
    const summary = workpieces.summaries.get(gadgetId);
    return summary?.type === "gadget" && summary.commitId !== undefined &&
        summary.commitId !== after ? summary.commitId : null;
  });

/** The report's gadgets created, by output format. */
function outputs(report: AdminActivityReport): Map<string | null, number> {
  return new Map(report.gadgetsByOutput.map(entry => [entry.output, entry.count]));
}

it("is no method of a non-admin's capability", async () => {
  using stack = new DisposableStack();
  const [name] = nextUsernames("activitynonadmin");
  const user = stack.use(await signUp(stack.use(connect(harness.url)), name!));
  expect(await user.getAdminApi()).toBeNull();
  const loose = user as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await expect(loose.getActivityReport!({})).rejects.toThrow();
});

it("counts what people do, by kind and output format, under their names", async () => {
  using stack = new DisposableStack();
  const [name] = nextUsernames("activity");
  const publicApi = stack.use(connect(harness.url));
  const user: RpcStub<AuthenticatedApi> =
      stack.use(await signUp(publicApi, name!, "Activity Person"));
  const before = await admin.getActivityReport({ days: 1 });

  // A workspace, a chat with a second message, and a gadget made in it directly.
  const ws = stack.use(await user.newWorkspace());
  const chatId = await ws.newChat("hello", null);
  await ws.sendChatMessage(chatId, "and again", null);
  stack.use(ws.createGadget("Notes", undefined, "NOTES"));
  // A workspace from the deployment's bundled Workflow format.
  const formats = await waitFor("bundled output formats to install", async () => {
    const offers = await user.listOutputFormats();
    return offers.length > 0 ? offers : null;
  });
  const workflow = formats.find(format => format.output.id === "workflow");
  if (workflow === undefined) throw new Error("The Workflow output format is not installed");
  stack.use(await user.newWorkspaceFromBlueprint(workflow.blueprintId, {}));
  // A second sign-in, with a password.
  stack.use(await logIn(publicApi, name!));

  const person = await waitFor("the activity to be counted", async () => {
    const found = await personOf(name!);
    return found && found.counts.gadgetCreated === 2 && found.counts.signIn === 1 &&
        found.counts.messageSent === 2 ? found : null;
  });
  expect(person.user).toEqual({ id: name, name: "Activity Person" });
  expect(person.account).toMatch(/^[0-9a-f]{64}$/);
  expect(person.counts).toEqual({
    accountCreated: 1,
    // The password sign-in; signing up hands out a session without one.
    signIn: 1,
    // Each sign-in's token authenticating its connection.
    session: 2,
    workspaceCreated: 2,
    workspaceOpened: 2,
    workspaceDeleted: 0,
    chatStarted: 1,
    // The message the chat started with, and the second.
    messageSent: 2,
    changesMerged: 0,
    gadgetUiOpened: 0,
    gadgetCreated: 2,
    connectionCreated: 0,
    connectionRemoved: 0,
    blueprintPublished: 0,
    blueprintImported: 0,
  });
  expect(person.total).toBe(Object.values(person.counts).reduce((sum, n) => sum + n, 0));

  const after = await admin.getActivityReport({ days: 1 });
  // One gadget with no format (the one made directly), one Workflow.
  expect((outputs(after).get(null) ?? 0) - (outputs(before).get(null) ?? 0)).toBe(1);
  expect((outputs(after).get("workflow") ?? 0) - (outputs(before).get("workflow") ?? 0)).toBe(1);
  expect(after.activeUsers).toBeGreaterThan(0);
  expect(after.byDay).toHaveLength(1);
  expect(after.byDay[0]!.counts).toEqual(after.totals);
});

it("counts a format its blueprint does not declare without naming it, and its id nowhere",
    async () => {
  using stack = new DisposableStack();
  const [name] = nextUsernames("activityformat");
  const publicApi = stack.use(connect(harness.url));
  const user: RpcStub<AuthenticatedApi> = stack.use(await signUp(publicApi, name!));

  // Two gadgets with code: one published as a blueprint that declares no format, and one the
  // blueprint is then proposed to.
  const ws = stack.use(await user.newWorkspace());
  const workpieces = new WorkpieceRecorder();
  stack.use(await ws.subscribeToWorkpieces(stack.use(stubFor(workpieces))));
  await workpieces.loaded;
  const source = stack.use(ws.createGadget("Recipes", undefined, "RECIPES"));
  const other = stack.use(ws.createGadget("Other", undefined, "OTHER"));
  const [sourceId, otherId] = [await source.getId(), await other.getId()];
  const [sourceEmpty, otherEmpty] =
      [await headOf(workpieces, sourceId), await headOf(workpieces, otherId)];
  const seedChatId = await ws.newChat("Seed", null);
  await ws.submitCodeChange(seedChatId, {
    generation: 0, revision: 0, clientId: "seed", seq: 1,
    pins: [{ gadgetId: sourceId, baseCommit: sourceEmpty },
           { gadgetId: otherId, baseCommit: otherEmpty }],
    change: diffFiles(new Map([[sourceId, new Map()], [otherId, new Map()]]), new Map([
      [sourceId, new Map([["recipes.txt", "Soup.\n"]])],
      [otherId, new Map([["other.txt", "Other.\n"]])],
    ])),
  });
  expect(await ws.mergeChanges(seedChatId)).toEqual({ outcome: "merged" });
  await headOf(workpieces, sourceId, sourceEmpty);
  await headOf(workpieces, otherId, otherEmpty);
  const { id: blueprintId } = await source.createBlueprint("Recipes", "Declares no format");
  expect(blueprintId).toMatch(/^[0-9a-f]{32}$/);
  await waitFor("the blueprint to be published",
      async () => (await publicApi.getBlueprint(blueprintId)) ?? null);

  // An admin promotes it and names it, and so it is offered under an id made from its own.
  await admin.promoteFormat(blueprintId);
  await admin.updateFormat(blueprintId,
      { overrides: { noun: "Recipe", plural: "Recipes", icon: "notebook" } });
  const offer = await waitFor("the format to be offered", async () =>
    (await user.listOutputFormats()).find(format => format.blueprintId === blueprintId) ?? null);
  expect(offer.output.id).toBe(blueprintId);

  const settled = (counts: AdminActivityCounts) => counts.chatStarted === 1 &&
      counts.messageSent === 1 && counts.gadgetCreated === 2 && counts.changesMerged === 1;
  const seeded = await countsOf(name!, "the seeding to be counted", settled);
  const before = await admin.getActivityReport({ days: 1 });

  stack.use(await user.newWorkspaceFromBlueprint(blueprintId, {}));
  // A proposal makes a chat with no message from anyone: neither a chat started nor a message.
  const proposal = await other.applyBlueprint(blueprintId, { modelId: null, allowUnrelated: true });
  expect(proposal.outcome).toBe("proposed");
  // A chat with a message after it, so that the counts above have landed when it has.
  await ws.newChat("After the proposal", null);

  const after = await countsOf(name!, "the instantiation and the last chat to be counted",
      counts => counts.gadgetCreated === seeded.gadgetCreated + 1 &&
          counts.chatStarted === seeded.chatStarted + 1);
  expect(after.chatStarted - seeded.chatStarted).toBe(1);
  expect(after.messageSent - seeded.messageSent).toBe(1);

  const report = await admin.getActivityReport({ days: 1, limit: 200 });
  expect(JSON.stringify(report)).not.toContain(blueprintId);
  for (const { output } of report.gadgetsByOutput) {
    expect(output ?? "").not.toMatch(/^[0-9a-f]{32}$/);
  }
  // The gadget it made is counted, as one with no format.
  expect((outputs(report).get(null) ?? 0) - (outputs(before).get(null) ?? 0)).toBe(1);
});

it("counts a workspace from a blueprint whose setup then fails", async () => {
  using stack = new DisposableStack();
  const [name] = nextUsernames("activitysetup");
  const user: RpcStub<AuthenticatedApi> =
      stack.use(await signUp(stack.use(connect(harness.url)), name!));
  const formats = await waitFor("bundled output formats to install", async () => {
    const offers = await user.listOutputFormats();
    return offers.length > 0 ? offers : null;
  });
  const workflow = formats.find(format => format.output.id === "workflow");
  if (workflow === undefined) throw new Error("The Workflow output format is not installed");

  // A binding the blueprint does not have fails its setup after the workspace and its gadget
  // exist; both stay, and both are counted.
  await expect(user.newWorkspaceFromBlueprint(workflow.blueprintId,
      { missing: { type: "aiModel", modelId: "none" } })).rejects.toThrow("Unknown binding name");
  const counts = await countsOf(name!, "the workspace to be counted",
      found => found.workspaceCreated === 1 && found.gadgetCreated === 1);
  expect(counts).toMatchObject({ workspaceCreated: 1, gadgetCreated: 1 });
});
