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

// Cap'n Web closes the socket with this message when the server aborts the connection because
// the session reached its lifetime after `UserDurableObject.authenticate()` accepted it (either
// before `PublicApiImpl.authenticate()` returned or before `whoami()` answered).
const SESSION_ABORTED =
    "Peer closed WebSocket: 3000 RPC session was shut down by disposing the main stub";

/**
 * Whether `token` still authenticates, on a connection of its own. By default, any failure other
 * than `authenticate()` rejecting with "invalid session token" fails the test. Pass
 * `allowExpiryAbort: true` only when polling across a session's lifetime boundary, where the
 * server may accept `authenticate()` and then abort the socket before `whoami()` answers.
 */
async function authenticates(
    token: string, { allowExpiryAbort = false } = {}): Promise<boolean> {
  using api = connect(harness.url);
  let authenticated = false;
  try {
    using session = await api.authenticate(token) as unknown as RpcStub<AuthenticatedApi>;
    authenticated = true;
    await session.whoami();
    return true;
  } catch (error) {
    const message = (error as Error).message;
    if (allowExpiryAbort && message === SESSION_ABORTED) return false;
    expect(authenticated).toBe(false);
    expect(message).toContain("invalid session token");
    return false;
  }
}

it("ends a session when it signs out, and leaves the user's other sessions alone", async () => {
  using api = connect(harness.url);
  const [username] = nextUsernames("signout");
  const first = await signUp(api, username!);
  const second = await api.login(username!, passwordHash(username!));
  expect(await authenticates(first)).toBe(true);

  // A connection the session already authenticated stays open across the sign-out, but can no
  // longer enroll a device: that would be a new session made after the sign-out.
  using open = await api.authenticate(first) as unknown as RpcStub<AuthenticatedApi>;
  const appKey = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", appKey.publicKey))
      .toString("base64url");

  await api.logout(first);
  expect(await authenticates(first)).toBe(false);
  expect(await authenticates(second!)).toBe(true);
  expect(await open.whoami()).toMatchObject({ id: username });
  await expect(open.beginDeviceSessionHandoff(publicKey, "ABCDEFab-0000-0000-0000-000000000001"))
      .rejects.toThrow("invalid session token");
  // Signing out twice, or with something that names no session, is not an error.
  await api.logout(first);
  await api.logout("no-such-user:AAAA");
  await api.logout("not a token");
});

// About eleven seconds: long enough to sign in twice and use both sessions, short enough to wait out.
const LIFETIME_HOURS = "0.003";
const LIFETIME_MS = Number(LIFETIME_HOURS) * 60 * 60_000;

it("bounds sessions by the lifetime the deployment sets, and closes a connection with the first session on it to end", async () => {
  const [before, after] = nextUsernames("before", "after");
  let made: string;
  {
    using api = connect(harness.url);
    made = await signUp(api, before!);
    expect(await authenticates(made)).toBe(true);
  }

  await harness.redeployWorkshop(config => {
    config.vars = { ...config.vars, SESSION_LIFETIME_HOURS: LIFETIME_HOURS };
  });

  // The session made before the limit existed ends once it is older than the limit. Polling
  // across the boundary can catch the server aborting the connection right after `authenticate()`
  // (see SESSION_ABORTED), so tolerate that abort during the poll and then strictly confirm the
  // expired token is refused with "invalid session token".
  await waitFor("the earlier session to end",
      async () => await authenticates(made, { allowExpiryAbort: true }) ? null : true);
  expect(await authenticates(made)).toBe(false);

  using api = connect(harness.url);
  let closedAt: number | undefined;
  api.onRpcBroken(() => { closedAt ??= Date.now(); });
  const madeAt = Date.now();
  const first = await signUp(api, after!);
  using session = await api.authenticate(first) as unknown as RpcStub<AuthenticatedApi>;
  expect(await session.whoami()).toMatchObject({ id: after });

  // A second sign-in on the same connection, made later and so ending later, must not carry the
  // first one's capabilities past its end.
  await new Promise(resolve => setTimeout(resolve, LIFETIME_MS / 3));
  const second = await api.login(after!, passwordHash(after!));
  using later = await api.authenticate(second!) as unknown as RpcStub<AuthenticatedApi>;
  expect(await later.whoami()).toMatchObject({ id: after });
  expect(closedAt).toBeUndefined();

  // Nothing is asked of the server from here on: the connection is closed from its side, when the
  // first session ends and not before.
  await waitFor("the connection to be closed", async () => closedAt === undefined ? null : true);
  expect(closedAt! - madeAt).toBeGreaterThanOrEqual(LIFETIME_MS);
  await expect(session.whoami()).rejects.toThrow();
  await expect(later.whoami()).rejects.toThrow();
  expect(await authenticates(first)).toBe(false);
  // The second session is still good, on a connection the first was never on.
  expect(await authenticates(second!)).toBe(true);
});
