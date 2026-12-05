// What a deployment admin does to a user's account (UserDurableObject.controlForAdmin(), behind
// AdminApi.signOutUser() and setUserBlocked()): what ends, what a blocked account is refused, what
// is recorded and listed, and that an id naming no account changes nothing.
//
// Runs against a real UserDurableObject (the TEST_USER binding). The deployment-wide log is the
// real AdminAuditDurableObject the account reaches through ctx.exports, read back through the
// TEST_ADMIN_AUDIT binding, and the directory the real one behind TEST_USER_DIRECTORY.

import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  ADMIN_ACCESS_ERROR_CODES, AUTH_ERROR_CODES, getAdminAccessErrorCode, getAuthErrorCode,
  type AdminUserAccessRecord,
} from "@gadgets/workshop-shared/api";
import type { AdminAuditDurableObject } from "../src/admin-audit.js";
import { UserDirectoryDurableObject } from "../src/user-directory.js";
import type { UserDurableObject } from "../src/user.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
    TEST_ADMIN_AUDIT: DurableObjectNamespace<AdminAuditDurableObject>;
  }
}

const ADMIN = "deployment-admin@example.test";
const REASON = "Left the company";
const PASSWORD_HASH = new Uint8Array([1, 2, 3]);
const STATE = "ABCDEFab-0000-0000-0000-000000000001";
let counter = 0;

type Internals = {
  storage: {
    sessions: { list(): Iterable<{ tokenId: string }> };
    pendingDeviceHandoffs: { list(): Iterable<unknown> };
    blocked: { get(): boolean; put(blocked: boolean): void };
    profileRev: { get(): number; put(rev: number): void };
  };
};

/** A password account signed in twice: its id, which names its Durable Object, and the tokens. */
async function account() {
  const id = `control-${++counter}-${crypto.randomUUID()}@example.test`;
  const stub = env.TEST_USER.getByName(id);
  const first = await stub.createAccount(id, "Ada", PASSWORD_HASH);
  const second = await stub.login(PASSWORD_HASH);
  if (first === null || second === null) throw new Error("The account could not be made");
  return { id, stub, tokens: [first, second] };
}

/** The record AdminApiImpl would hand the account for `method`. */
const record = (userId: string, method: "signOutUser" | "setUserBlocked",
    args: Record<string, string> = {}): AdminUserAccessRecord => ({
  kind: "user", at: new Date(), admin: ADMIN, sessionId: "session-1", via: "api", userId, method,
  args, reason: REASON, access: "metadata",
});

/** What the account holds: how many sessions and device enrollments under way. */
const held = (stub: DurableObjectStub<UserDurableObject>) =>
  runInDurableObject(stub, (instance: UserDurableObject) => {
    const { storage } = instance as unknown as Internals;
    return {
      sessions: [...storage.sessions.list()].length,
      handoffs: [...storage.pendingDeviceHandoffs.list()].length,
    };
  });

/** How the account answers a call made inside it: "ok", or the code or message it refuses with. */
async function outcome(
    stub: DurableObjectStub<UserDurableObject>,
    call: (instance: UserDurableObject) => Promise<unknown>) {
  return runInDurableObject(stub, async (instance: UserDurableObject) => {
    try {
      return await call(instance) === null ? "null" : "ok";
    } catch (error) {
      return getAuthErrorCode(error) ?? getAdminAccessErrorCode(error) ?? (error as Error).message;
    }
  });
}

/** The calls the deployment-wide log holds into `id`'s account, oldest first. */
async function recorded(id: string) {
  const page = await env.TEST_ADMIN_AUDIT.getByName("").list({ owner: id, limit: 200 }, 90);
  return page.records.toReversed().map(entry => {
    if (entry.kind !== "user") throw new Error("Not a record of a user's account");
    return { method: entry.method, args: entry.args, reason: entry.reason, admin: entry.admin };
  });
}

/** Whether the directory lists `id` as blocked, once it lists it at all. */
async function listedBlocked(id: string) {
  const { users } = await env.TEST_USER_DIRECTORY.getByName("").listUsers({ query: id, limit: 10 });
  return users.find(user => user.id === id)?.blocked ?? false;
}

async function publicKey() {
  const key = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  return new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey) as ArrayBuffer)
      .toBase64({ alphabet: "base64url", omitPadding: true });
}

describe("signing a user out everywhere", () => {
  it("ends every session and enrollment, closes each open connection, and leaves sign-in open", async () => {
    const { id, stub, tokens } = await account();
    await stub.stageDeviceSessionHandoff(await publicKey(), STATE, undefined, tokens[0]);
    expect(await held(stub)).toEqual({ sessions: 3, handoffs: 1 });

    // Three connections, each registering what closes it over RPC, as PublicApi.authenticate()
    // does. One has closed by itself since, which releases its registration.
    const closed: string[] = [];
    const connection = async (name: string, token: string): Promise<Disposable> =>
      stub.trackConnection(() => { closed.push(name); }, token);
    await connection("first", tokens[0]);
    await connection("second", tokens[1]);
    (await connection("gone", tokens[1]))[Symbol.dispose]();
    // The release travels by itself; a call made after it arrives after it.
    await stub.authenticate(tokens[0]);

    // Every closer has been called by the time the admin's call returns.
    await stub.controlForAdmin(record(id, "signOutUser"));

    expect(closed.toSorted()).toEqual(["first", "second"]);
    expect(await held(stub)).toEqual({ sessions: 0, handoffs: 0 });
    for (const token of tokens) {
      expect(await outcome(stub, user => user.authenticate(token)))
          .toBe(AUTH_ERROR_CODES.invalidSessionToken);
    }
    expect(await recorded(id)).toEqual([
      { method: "signOutUser", args: {}, reason: REASON, admin: ADMIN },
    ]);

    // Nothing stops them coming back, and a second sign-out closes nothing twice.
    expect(await outcome(stub, user => user.login(PASSWORD_HASH))).toBe("ok");
    await stub.controlForAdmin(record(id, "signOutUser"));
    expect(closed).toHaveLength(2);
    expect(await listedBlocked(id)).toBe(false);
  });

  it("registers no connection for a session that has ended", async () => {
    const { id, stub, tokens } = await account();
    await stub.endSession(tokens[0]);
    const closed: string[] = [];
    expect(await outcome(stub, user =>
        user.trackConnection((() => { closed.push("ended"); }) as never, tokens[0])))
        .toBe(AUTH_ERROR_CODES.invalidSessionToken);

    await stub.controlForAdmin(record(id, "signOutUser"));
    expect(closed).toEqual([]);
  });

  it("changes nothing when the record cannot be written", async () => {
    const { id, stub, tokens } = await account();
    const unwritable = { ...record(id, "setUserBlocked", { blocked: "true" }), kind: "bogus" };
    expect(await outcome(stub, user => user.controlForAdmin(unwritable as never, true)))
        .toContain("CHECK constraint failed");

    expect(await held(stub)).toEqual({ sessions: 2, handoffs: 0 });
    expect(await outcome(stub, user => user.authenticate(tokens[0]))).toBe("ok");
    expect(await listedBlocked(id)).toBe(false);
    // The failure does not hold up the next call.
    await stub.controlForAdmin(record(id, "signOutUser"));
    expect(await held(stub)).toEqual({ sessions: 0, handoffs: 0 });
  });

  it("refuses an id that names no account, changing and recording nothing", async () => {
    const id = `nobody-${crypto.randomUUID()}@example.test`;
    const stub = env.TEST_USER.getByName(id);
    for (const [method, blocked] of [["signOutUser", undefined], ["setUserBlocked", true]] as const) {
      expect(await outcome(stub, user => user.controlForAdmin(record(id, method), blocked)))
          .toBe(ADMIN_ACCESS_ERROR_CODES.userNotFound);
    }
    expect(await recorded(id)).toEqual([]);
    // No account came of it, and none is blocked before it exists.
    expect(await stub.createAccount(id, "Nobody", PASSWORD_HASH)).not.toBeNull();
  });
});

describe("blocking a user", () => {
  it("signs them out, refuses every way in until unblocked, and is listed and recorded", async () => {
    const { id, stub, tokens } = await account();
    // Listed in the directory, as an account that has started a session is.
    await runInDurableObject(stub, (user: UserDurableObject) => user.authenticate(tokens[0]));
    await expect.poll(async () => (await env.TEST_USER_DIRECTORY.getByName("")
        .listUsers({ query: id, limit: 10 })).users.length).toBe(1);

    await stub.controlForAdmin(record(id, "setUserBlocked", { blocked: "true" }), true);

    expect(await held(stub)).toEqual({ sessions: 0, handoffs: 0 });
    expect(await listedBlocked(id)).toBe(true);
    expect(await outcome(stub, user => user.authenticate(tokens[0])))
        .toBe(AUTH_ERROR_CODES.invalidSessionToken);
    // A wrong password and a blocked account read alike.
    expect(await outcome(stub, user => user.login(PASSWORD_HASH))).toBe("null");
    expect(await outcome(stub, user => user.loginOrCreateViaGatekeeper(id, true)))
        .toBe(AUTH_ERROR_CODES.accountBlocked);
    expect(await outcome(stub, user => user.authenticateFromCfAccess(id, true)))
        .toBe(AUTH_ERROR_CODES.accountBlocked);
    // A connection Cloudflare Access authenticated holds no session token; one still open, or
    // opened since, registers nothing and enrolls no device.
    expect(await outcome(stub, user => user.trackConnection((() => {}) as never)))
        .toBe(AUTH_ERROR_CODES.accountBlocked);
    expect(await outcome(stub, async user =>
        user.stageDeviceSessionHandoff(await publicKey(), STATE, "access.jwt")))
        .toBe(AUTH_ERROR_CODES.accountBlocked);
    expect(await held(stub)).toEqual({ sessions: 0, handoffs: 0 });

    await stub.controlForAdmin(record(id, "setUserBlocked", { blocked: "false" }), false);

    expect(await listedBlocked(id)).toBe(false);
    expect(await outcome(stub, user => user.login(PASSWORD_HASH))).toBe("ok");
    expect(await outcome(stub, user => user.loginOrCreateViaGatekeeper(id, true))).toBe("ok");
    // The sessions the block ended stay ended.
    expect(await outcome(stub, user => user.authenticate(tokens[0])))
        .toBe(AUTH_ERROR_CODES.invalidSessionToken);
    expect(await recorded(id)).toEqual([
      { method: "setUserBlocked", args: { blocked: "true" }, reason: REASON, admin: ADMIN },
      { method: "setUserBlocked", args: { blocked: "false" }, reason: REASON, admin: ADMIN },
    ]);
  });

  it("hands over no device enrollment staged before the block", async () => {
    const { stub } = await account();
    const { ticket } = await stub.stageDeviceSessionHandoff(await publicKey(), STATE, "access.jwt");
    // As a block would leave it had the enrollment been staged while the block was under way.
    const setBlocked = (blocked: boolean) => runInDurableObject(stub, (user: UserDurableObject) =>
        (user as unknown as Internals).storage.blocked.put(blocked));
    await setBlocked(true);
    expect(await stub.consumeDeviceSessionHandoff(STATE, ticket)).toBeNull();
    // The same ticket is good once the block is lifted, so it was the block that refused it.
    await setBlocked(false);
    expect(await stub.consumeDeviceSessionHandoff(STATE, ticket)).not.toBeNull();
  });

  it("tells the list of a block that a restart kept from it, when the account is next tried", async () => {
    const { id, stub, tokens } = await account();
    await runInDurableObject(stub, (user: UserDurableObject) => user.authenticate(tokens[0]));
    await expect.poll(async () => (await env.TEST_USER_DIRECTORY.getByName("")
        .listUsers({ query: id, limit: 10 })).users.length).toBe(1);
    // What a block leaves when the account's object restarts before the directory is told.
    await runInDurableObject(stub, (user: UserDurableObject) => {
      const { storage } = user as unknown as Internals;
      storage.blocked.put(true);
      storage.profileRev.put(storage.profileRev.get() + 1);
    });
    expect(await listedBlocked(id)).toBe(false);

    expect(await outcome(stub, user => user.login(PASSWORD_HASH))).toBe("null");
    await expect.poll(() => listedBlocked(id)).toBe(true);

    // The same for an unblock, which the user's next session reports.
    await runInDurableObject(stub, (user: UserDurableObject) => {
      const { storage } = user as unknown as Internals;
      storage.blocked.put(false);
      storage.profileRev.put(storage.profileRev.get() + 1);
    });
    const token = await stub.login(PASSWORD_HASH);
    await runInDurableObject(stub, (user: UserDurableObject) => user.authenticate(token!));
    await expect.poll(() => listedBlocked(id)).toBe(false);
  });

  it("fails, the account blocked all the same, when the directory does not confirm it was told", async () => {
    const { id, stub, tokens } = await account();
    await runInDurableObject(stub, (user: UserDurableObject) => user.authenticate(tokens[0]));
    await expect.poll(async () => (await env.TEST_USER_DIRECTORY.getByName("")
        .listUsers({ query: id, limit: 10 })).users.length).toBe(1);
    // The directory of the release before this one: it keeps the revision, ignores the block
    // sent with it, and answers nothing.
    const original = UserDirectoryDurableObject.prototype.syncUser;
    const earlier = vi.spyOn(UserDirectoryDurableObject.prototype, "syncUser")
        .mockImplementation(function (this: UserDirectoryDurableObject, record, rev, activity) {
          original.call(this, record, rev, activity);
          return undefined as unknown as true;
        });
    try {
      expect(await outcome(stub, user => user.controlForAdmin(
          record(id, "setUserBlocked", { blocked: "true" }), true)))
          .toContain("the list of users could not be told");
    } finally {
      earlier.mockRestore();
    }
    expect(await outcome(stub, user => user.login(PASSWORD_HASH))).toBe("null");
    expect(await held(stub)).toEqual({ sessions: 0, handoffs: 0 });

    // That refused sign-in told the directory again, at the revision it already held.
    await expect.poll(() => listedBlocked(id)).toBe(true);
  });

  it("applies overlapping calls one at a time, in the order they arrive", async () => {
    const { id, stub, tokens } = await account();
    await runInDurableObject(stub, (user: UserDurableObject) => user.authenticate(tokens[0]));
    await expect.poll(async () => (await env.TEST_USER_DIRECTORY.getByName("")
        .listUsers({ query: id, limit: 10 })).users.length).toBe(1);
    const block = (blocked: boolean) => stub.controlForAdmin(
        record(id, "setUserBlocked", { blocked: String(blocked) }), blocked);

    await Promise.all([block(true), block(false), block(true)]);
    expect(await listedBlocked(id)).toBe(true);
    expect(await outcome(stub, user => user.login(PASSWORD_HASH))).toBe("null");

    await Promise.all([block(false), block(true), block(false)]);
    expect(await listedBlocked(id)).toBe(false);
    expect(await outcome(stub, user => user.login(PASSWORD_HASH))).toBe("ok");
    expect((await recorded(id)).map(entry => entry.args.blocked))
        .toEqual(["true", "false", "true", "false", "true", "false"]);
  });

  it("leaves the sessions of an account it unblocks alone", async () => {
    const { id, stub, tokens } = await account();
    await stub.controlForAdmin(record(id, "setUserBlocked", { blocked: "false" }), false);
    expect(await held(stub)).toEqual({ sessions: 2, handoffs: 0 });
    expect(await outcome(stub, user => user.authenticate(tokens[1]))).toBe("ok");
  });
});
