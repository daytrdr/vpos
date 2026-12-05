// What ends a browser sign-in on the real Workshop: signing out, and SESSION_LIFETIME_HOURS, which
// also bounds sessions made before it was set and closes a connection when its session ends.

import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AuthenticatedApi, PublicApi } from "@gadgets/workshop-shared/api";
import { startHarness, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames, waitFor } from "../src/rpc-client.js";

const network = new NetworkInterceptor();
let harness: Harness;

beforeAll(async () => {
  network.install();
  harness = await startHarness({ gatekeepers: [] });
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

// The server compares these bytes verbatim, so any 32 stand in for the client's password hash.
const passwordHash = (username: string) => new TextEncoder().encode(username.padEnd(32, "."));

/** A new account's first session token. */
async function signUp(api: RpcStub<PublicApi>, username: string): Promise<string> {
  const token = await api.createAccount(username, username, passwordHash(username));
  if (token === null) throw new Error(`Signup failed for "${username}"`);
  return token;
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

it("ends a session when it signs out, and leaves the user's other sessions alone", async () => {
  using api = connect(harness.url);
  const [username] = nextUsernames("signout");
  const first = await signUp(api, username!);
  const second = await api.login(username!, passwordHash(username!));
  expect(await authenticates(first)).toBe(true);

  await api.logout(first);
  expect(await authenticates(first)).toBe(false);
  expect(await authenticates(second!)).toBe(true);
  // Signing out twice, or with something that names no session, is not an error.
  await api.logout(first);
  await api.logout("no-such-user:AAAA");
  await api.logout("not a token");
});

it("bounds sessions by the lifetime the deployment sets, and closes a connection when its session ends", async () => {
  const [before, after] = nextUsernames("before", "after");
  let made: string;
  {
    using api = connect(harness.url);
    made = await signUp(api, before!);
    expect(await authenticates(made)).toBe(true);
  }

  // A few seconds: long enough to sign in and use the session, short enough to wait out.
  await harness.redeployWorkshop(config => {
    config.vars = { ...config.vars, SESSION_LIFETIME_HOURS: "0.001" };
  });

  // The session made before the limit existed ends once it is older than the limit.
  await waitFor("the earlier session to end", async () => await authenticates(made) ? null : true);

  using api = connect(harness.url);
  let closed: unknown;
  api.onRpcBroken(reason => { closed = reason; });
  const token = await signUp(api, after!);
  using session = await api.authenticate(token) as unknown as RpcStub<AuthenticatedApi>;
  expect(await session.whoami()).toMatchObject({ id: after });
  expect(closed).toBeUndefined();

  // Nothing is asked of the server from here on: the connection is closed from its side.
  await waitFor("the connection to be closed", async () => closed === undefined ? null : true);
  expect(await authenticates(token)).toBe(false);
});
