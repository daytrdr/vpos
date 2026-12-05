// A deployment admin signing a user out everywhere and blocking them, on the real Workshop: the
// user's open connections are closed from the server's side, their sessions stop authenticating,
// a blocked account cannot sign in until it is unblocked, and each act is listed and recorded.

import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ADMIN_ACCESS_ERROR_CODES, getAdminAccessErrorCode,
  type AdminApi, type AuthenticatedApi, type PublicApi,
} from "@gadgets/workshop-shared/api";
import { ADMIN_USERNAME, startHarness, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames, signUp, waitFor } from "../src/rpc-client.js";

const REASON = "Left the company";

// The audit log is deployment-wide, so this file owns its harness.
const network = new NetworkInterceptor();
const fileScope = new DisposableStack();
let harness: Harness;
let admin: RpcStub<AdminApi>;

beforeAll(async () => {
  network.install();
  harness = await startHarness({
    gatekeepers: [],
    patchWorkshop: config => {
      config.vars = { ...config.vars, ADMINS: [ADMIN_USERNAME] };
    },
  });
  const api = fileScope.use(await signUp(fileScope.use(connect(harness.url)), ADMIN_USERNAME));
  const stub = await api.getAdminApi();
  if (stub === null) throw new Error(`The admin API was unavailable to ${ADMIN_USERNAME}`);
  admin = fileScope.use(stub);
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

// The server compares these bytes verbatim, so any 32 stand in for the client's password hash.
const passwordHash = (username: string) => new TextEncoder().encode(username.padEnd(32, "."));

/** A connection signed in with `token`, and whether the server has closed it since. */
async function signedIn(stack: DisposableStack, token: string) {
  const api = stack.use(connect(harness.url));
  const connection = { closed: false };
  api.onRpcBroken(() => { connection.closed = true; });
  const session = stack.use(await api.authenticate(token) as unknown as RpcStub<AuthenticatedApi>);
  await session.whoami();
  return connection;
}

/** Whether `token` still authenticates, on a connection of its own. */
async function authenticates(token: string): Promise<boolean> {
  using api = connect(harness.url);
  try {
    using session = await api.authenticate(token) as unknown as RpcStub<AuthenticatedApi>;
    await session.whoami();
    return true;
  } catch (error) {
    expect((error as Error).message).toContain("invalid session token");
    return false;
  }
}

/** The user as the admin's listing shows them. */
async function listed(username: string) {
  const { users } = await admin.listUsers({ query: username });
  return users.find(user => user.id === username);
}

it("signs a user out everywhere, then blocks and unblocks them", async () => {
  using stack = new DisposableStack();
  const [username, bystander] = nextUsernames("leaver", "bystander");
  const login = (api: RpcStub<PublicApi>) => api.login(username!, passwordHash(username!));
  using api = connect(harness.url);
  const first = await api.createAccount(username!, username!, passwordHash(username!));
  const second = await login(api);
  const other = await api.createAccount(bystander!, bystander!, passwordHash(bystander!));
  const browser = await signedIn(stack, first!);
  const phone = await signedIn(stack, second!);
  const unrelated = await signedIn(stack, other!);

  await admin.signOutUser(username!, REASON);

  // Both of the user's connections are closed from the server's side, with nothing asked of it.
  await waitFor("the user's connections to be closed",
      async () => browser.closed && phone.closed ? true : null);
  expect(await authenticates(first!)).toBe(false);
  expect(await authenticates(second!)).toBe(false);
  // Nobody else is touched, and the user can sign in again.
  expect(unrelated.closed).toBe(false);
  expect(await authenticates(other!)).toBe(true);
  const third = await login(api);
  const back = await signedIn(stack, third!);
  expect(await listed(username!)).toMatchObject({ id: username });
  expect(await listed(username!)).not.toHaveProperty("blocked");

  await admin.setUserBlocked(username!, true, REASON);

  await waitFor("the blocked user's connection to be closed", async () => back.closed ? true : null);
  expect(await authenticates(third!)).toBe(false);
  expect(await login(api)).toBeNull();
  expect(await listed(username!)).toMatchObject({ blocked: true });
  expect(await listed(bystander!)).not.toHaveProperty("blocked");

  await admin.setUserBlocked(username!, false, REASON);

  expect(await listed(username!)).not.toHaveProperty("blocked");
  const fourth = await login(api);
  expect(await authenticates(fourth!)).toBe(true);
  // What the block ended stays ended.
  expect(await authenticates(third!)).toBe(false);

  const { records } = await admin.listAdminAudit({ kind: "user", owner: username });
  expect(records.map(record => record.kind === "user" && {
    method: record.method, args: record.args, reason: record.reason, admin: record.admin,
  })).toEqual([
    { method: "setUserBlocked", args: { blocked: "false" }, reason: REASON, admin: ADMIN_USERNAME },
    { method: "setUserBlocked", args: { blocked: "true" }, reason: REASON, admin: ADMIN_USERNAME },
    { method: "signOutUser", args: {}, reason: REASON, admin: ADMIN_USERNAME },
  ]);
  expect(unrelated.closed).toBe(false);
});

/** The code, or else the message, that `call` is refused with. */
async function refusal(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    return getAdminAccessErrorCode(error) ?? (error as Error).message;
  }
  throw new Error("Expected the call to be refused.");
}

it("refuses what it must, recording none of it", async () => {
  const [nobody] = nextUsernames("nobody");
  expect(await refusal(admin.signOutUser(nobody!, REASON)))
      .toBe(ADMIN_ACCESS_ERROR_CODES.userNotFound);
  expect(await refusal(admin.setUserBlocked(nobody!, true, REASON)))
      .toBe(ADMIN_ACCESS_ERROR_CODES.userNotFound);
  expect(await refusal(admin.signOutUser("", REASON)))
      .toBe(ADMIN_ACCESS_ERROR_CODES.userNotFound);
  await expect(admin.signOutUser(ADMIN_USERNAME, " ")).rejects.toThrow();
  expect(await refusal(admin.setUserBlocked(ADMIN_USERNAME, true, REASON)))
      .toContain("A deployment admin cannot be blocked");

  const { records } = await admin.listAdminAudit({ kind: "user", owner: nobody });
  expect(records).toEqual([]);
  // The id that named no account still names none.
  using api = connect(harness.url);
  expect(await api.login(nobody!, passwordHash(nobody!))).toBeNull();
  expect(await api.createAccount(nobody!, nobody!, passwordHash(nobody!))).not.toBeNull();
});
