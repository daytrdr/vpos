// A connection and the account it signed in to: PublicApiImpl registers what closes the connection
// with the account's Durable Object (UserDurableObject.trackConnection()), so that a deployment
// admin's sign-out or block reaches it, and closes the connection itself once the object can no
// longer do so. Run through the real /api route over a WebSocket, against real user objects.

import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import type { AdminUserAccessRecord, PublicApi } from "@gadgets/workshop-shared/api";
import { describe, expect, it, vi } from "vitest";
import { UserDurableObject } from "../src/user.js";
import server from "../src/server.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const ORIGIN = "https://workshop.example";
// No admin config is stored: every read of it gets the defaults.
const BLUEPRINTS = { get: async () => null } as unknown as KVNamespace;

/** A connection to the /api route, and why the server closed it, once it has. */
async function connect() {
  // The first /api request installs the bundled blueprints, which needs storage these tests lack.
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "exports", { value: Object.create(ctx.exports, {
    AdminSettings: { value: { getByName: () => ({
      ensureBundledBlueprintsInstalled: async () => true,
    }) } },
  }) });
  const response = await server.fetch(
      new Request(`${ORIGIN}/api`, { headers: { Upgrade: "websocket", Origin: ORIGIN } }),
      { ...env, BLUEPRINTS } as Cloudflare.Env, ctx);
  const socket = response.webSocket;
  if (!socket) throw new TypeError("Expected a WebSocket response.");
  socket.accept();
  const api: RpcStub<PublicApi> = newWebSocketRpcSession<PublicApi>(socket);
  const connection = { api, closed: false };
  api.onRpcBroken(() => { connection.closed = true; });
  return connection;
}

/** A password account: its user object and a session token for it. */
async function account() {
  const id = `user${crypto.randomUUID().replaceAll("-", "")}`;
  const stub = env.TEST_USER.getByName(id);
  const secret = await stub.createAccount(id, id, new Uint8Array([1, 2, 3]));
  if (secret === null) throw new Error(`${id} exists already.`);
  return { id, stub, token: `${id}:${secret}` };
}

const signOut = (userId: string): AdminUserAccessRecord => ({
  kind: "user", at: new Date(), admin: "admin@example.test", sessionId: "session-1", via: "api",
  userId, method: "signOutUser", args: {}, reason: "Left the company", access: "metadata",
});

describe("a connection's registration with the account it signed in to", () => {
  it("closes the connection when an admin signs the user out, and only theirs", async () => {
    const user = await account();
    const bystander = await account();
    const theirs = await connect();
    const other = await connect();
    using _session = theirs.api.authenticate(user.token);
    using otherSession = other.api.authenticate(bystander.token);
    await Promise.all([_session.whoami(), otherSession.whoami()]);

    await user.stub.controlForAdmin(signOut(user.id));

    await expect.poll(() => theirs.closed).toBe(true);
    expect(other.closed).toBe(false);
    expect((await otherSession.whoami()).id).toBe(bystander.id);
  });

  it("registers once for an account however often the connection signs in to it", async () => {
    const user = await account();
    const track = vi.spyOn(UserDurableObject.prototype, "trackConnection");
    const connection = await connect();
    for (let signIn = 0; signIn < 3; signIn++) {
      using session = connection.api.authenticate(user.token);
      expect((await session.whoami()).id).toBe(user.id);
    }
    expect(track).toHaveBeenCalledTimes(1);

    // Two at once may each ask; the connection keeps one registration and is still closed once.
    using first = connection.api.authenticate(user.token);
    using second = connection.api.authenticate(user.token);
    await Promise.all([first.whoami(), second.whoami()]);
    expect(track).toHaveBeenCalledTimes(1);
    track.mockRestore();
  });

  it("outlives a restart of the account's object, and is still closed by an admin's sign-out", async () => {
    const user = await account();
    const track = vi.spyOn(UserDurableObject.prototype, "trackConnection");
    const connection = await connect();
    using session = connection.api.authenticate(user.token);
    await session.whoami();
    expect(track).toHaveBeenCalledTimes(1);

    // The restarted object holds no closer until the connection registers with it again.
    await expect(runInDurableObject(user.stub, (_instance, ctx) => ctx.abort("Restarted")))
        .rejects.toThrow("Restarted");
    const restarted = env.TEST_USER.getByName(user.id);
    await expect.poll(() => track.mock.calls.length).toBe(2);
    await track.mock.results[1]!.value;
    track.mockRestore();
    expect((await session.whoami()).id).toBe(user.id);
    expect(connection.closed).toBe(false);

    await restarted.controlForAdmin(signOut(user.id));
    await expect.poll(() => connection.closed).toBe(true);
  });

  it("registers once when two sign-ins to an account are made at the same time", async () => {
    const user = await account();
    const track = vi.spyOn(UserDurableObject.prototype, "trackConnection");
    const connection = await connect();
    using first = connection.api.authenticate(user.token);
    using second = connection.api.authenticate(user.token);
    await Promise.all([first.whoami(), second.whoami()]);
    const asked = track.mock.calls.length;
    expect(asked).toBeLessThanOrEqual(2);

    // Whichever asked second gave its registration up: a restart is answered by one, not two.
    await expect(runInDurableObject(user.stub, (_instance, ctx) => ctx.abort("Restarted")))
        .rejects.toThrow("Restarted");
    await expect.poll(() => track.mock.calls.length).toBe(asked + 1);
    await track.mock.results[asked]!.value;
    expect((await first.whoami()).id).toBe(user.id);
    expect(track).toHaveBeenCalledTimes(asked + 1);
    track.mockRestore();
    expect(connection.closed).toBe(false);
  });

  it("registers again with the latest sign-in's session, not one signed out since", async () => {
    const user = await account();
    const connection = await connect();
    {
      using session = connection.api.authenticate(user.token);
      await session.whoami();
    }
    // The user signs out and back in without reconnecting.
    await connection.api.logout(user.token);
    const later = await connection.api.login(user.id, new Uint8Array([1, 2, 3]));
    using session = connection.api.authenticate(later!);
    await session.whoami();

    const track = vi.spyOn(UserDurableObject.prototype, "trackConnection");
    await expect(runInDurableObject(user.stub, (_instance, ctx) => ctx.abort("Restarted")))
        .rejects.toThrow("Restarted");
    const restarted = env.TEST_USER.getByName(user.id);
    // The restarted object accepts the registration, which the signed-out session's token
    // would have had refused, closing the connection.
    await expect.poll(() => track.mock.calls.length).toBe(1);
    await track.mock.results[0]!.value;
    track.mockRestore();
    expect((await session.whoami()).id).toBe(user.id);
    expect(connection.closed).toBe(false);

    await restarted.controlForAdmin(signOut(user.id));
    await expect.poll(() => connection.closed).toBe(true);
  });

  it("closes a connection whose account was blocked when its object restarted", async () => {
    const user = await account();
    const connection = await connect();
    using session = connection.api.authenticate(user.token);
    await session.whoami();

    // A block that the restart kept from closing the connection: stored, and no closer called.
    await runInDurableObject(user.stub, instance => {
      (instance as unknown as { storage: { blocked: { put(blocked: boolean): void } } })
          .storage.blocked.put(true);
    });
    await expect(runInDurableObject(user.stub, (_instance, ctx) => ctx.abort("Restarted")))
        .rejects.toThrow("Restarted");

    await expect.poll(() => connection.closed).toBe(true);
  });

  it("leaves a connection open when a sign-in on it is refused", async () => {
    const user = await account();
    const connection = await connect();
    await expect(connection.api.authenticate(`${user.id}:AAAA`).whoami()).rejects.toThrow();

    using session = connection.api.authenticate(user.token);
    expect((await session.whoami()).id).toBe(user.id);
    expect(connection.closed).toBe(false);
  });
});
