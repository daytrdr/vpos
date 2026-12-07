import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type {
  AdminActivityPerson, AdminActivityReport, AdminApi, AuthenticatedApi,
} from "@gadgets/workshop-shared/api";
import { ADMIN_USERNAME, startHarness, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, logIn, nextUsernames, signUp, waitFor } from "../src/rpc-client.js";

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

/** `userId`'s entry among the people of today's report, reading every page. */
async function personOf(userId: string): Promise<AdminActivityPerson | null> {
  let cursor: string | undefined;
  do {
    const report: AdminActivityReport =
        await admin.getActivityReport({ days: 1, cursor, limit: 200 });
    const person = report.people.find(entry => entry.user?.id === userId);
    if (person) return person;
    cursor = report.nextCursor;
  } while (cursor !== undefined);
  return null;
}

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
    return found && found.counts.gadgetCreated === 2 && found.counts.signIn === 1 ? found : null;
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
    // A new chat's first message is the chat starting; the second is a message sent.
    messageSent: 1,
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
