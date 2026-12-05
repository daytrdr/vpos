import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { DeviceSessionHandoff, DeviceSessionTransfer } from
  "../src/auth/device-session-handoff";
import type { UserDurableObject } from "../src/user";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

type UserInternals = UserDurableObject & {
  storage: {
    pendingDeviceHandoffs: {
      list(): Iterable<{
        stateHash: string; ticketHash: string; handoff: DeviceSessionHandoff; expiresAt: Date;
      }>;
      put(record: unknown): void;
    };
    sessions: {
      list(): Iterable<{
        tokenId: string; signedIn?: Date; expiresAt?: Date; pendingUntil?: Date;
      }>;
      get(tokenId: string): { tokenId: string; expiresAt?: Date; pendingUntil?: Date } | undefined;
      put(record: unknown): void;
    };
  };
};

const state = "ABCDEFab-0000-0000-0000-000000000001";
const context = new TextEncoder().encode("cloudflare-os-device-session-v1");
let counter = 0;

async function appKey() {
  const key = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const publicKey = new Uint8Array(
      await crypto.subtle.exportKey("raw", key.publicKey) as ArrayBuffer)
      .toBase64({ alphabet: "base64url", omitPadding: true });
  return { key, publicKey };
}

async function decrypt(
    handoff: DeviceSessionHandoff,
    keyPair: CryptoKeyPair,
    handoffState = state,
): Promise<DeviceSessionTransfer> {
  const peer = await crypto.subtle.importKey(
      "raw", Uint8Array.fromBase64(handoff.publicKey, { alphabet: "base64url" }),
      { name: "ECDH", namedCurve: "P-256" }, false, []);
  const bits = await crypto.subtle.deriveBits(
      { name: "ECDH", public: peer } as
        SubtleCryptoDeriveKeyAlgorithm & { public: CryptoKey },
      keyPair.privateKey, 256);
  const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({
    name: "HKDF",
    hash: "SHA-256",
    salt: Uint8Array.fromBase64(handoff.salt, { alphabet: "base64url" }),
    info: context,
  }, material, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: Uint8Array.fromBase64(handoff.iv, { alphabet: "base64url" }),
    additionalData: new TextEncoder().encode(handoffState),
  }, key, Uint8Array.fromBase64(handoff.ciphertext, { alphabet: "base64url" }));
  return JSON.parse(new TextDecoder().decode(plaintext)) as DeviceSessionTransfer;
}

const HOUR = 60 * 60_000;
const otherState = "ABCDEFab-0000-0000-0000-000000000002";

/** Whether `token` authenticates, on a deployment whose SESSION_LIFETIME_HOURS is `lifetime`. */
async function authResult(
    user: DurableObjectStub<UserDurableObject>, token: string, lifetime?: string) {
  return runInDurableObject(user, async (instance: UserDurableObject) => {
    (instance as unknown as { env: unknown }).env = { ...env, SESSION_LIFETIME_HOURS: lifetime };
    try {
      await instance.authenticate(token);
      return "ok";
    } catch {
      return "invalid";
    }
  });
}

/**
 * Enrolls a device from the session `sourceToken` names, on a deployment whose
 * SESSION_LIFETIME_HOURS is `lifetime`: the credential the device receives, its session token, and
 * the session record behind it.
 */
async function enroll(
    user: DurableObjectStub<UserDurableObject>, sourceToken: string, handoffState: string,
    lifetime?: string) {
  const { key, publicKey } = await appKey();
  const { ticket, staged } = await runInDurableObject(user, async (instance: UserDurableObject) => {
    const internals = instance as UserInternals;
    (instance as unknown as { env: unknown }).env = { ...env, SESSION_LIFETIME_HOURS: lifetime };
    const known = new Set(Array.from(internals.storage.sessions.list(), session => session.tokenId));
    const start = await instance.stageDeviceSessionHandoff(
        publicKey, handoffState, undefined, sourceToken);
    const [session] = [...internals.storage.sessions.list()].filter(s => !known.has(s.tokenId));
    return { ticket: start.ticket, staged: session };
  });
  const handoff = await user.consumeDeviceSessionHandoff(handoffState, ticket);
  const { credential } = await decrypt(handoff!, key, handoffState);
  if (credential.kind !== "workshop") throw new Error("wrong credential kind");
  return { credential, token: credential.token.split(":")[1]!, stored: staged };
}

describe("device session lifecycle", () => {
  it("stages idempotently, activates once, and enforces the device-session expiry", async () => {
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    const browser = await user.loginOrCreateViaGatekeeper("alice@example.com", true);
    const { key, publicKey } = await appKey();

    const first = await user.stageDeviceSessionHandoff(publicKey, state, undefined, browser!);
    const second = await user.stageDeviceSessionHandoff(publicKey, state, undefined, browser!);
    expect(second.userDoId).toBe(first.userDoId);
    expect(second.ticket).not.toBe(first.ticket);
    expect(second.ticket).toMatch(/^[0-9a-f]{64}$/);
    const staged = await runInDurableObject(user, (instance: UserDurableObject) => {
      const internals = instance as UserInternals;
      expect([...internals.storage.pendingDeviceHandoffs.list()]).toHaveLength(1);
      // The browser's session and one for the device, however often it was staged.
      expect([...internals.storage.sessions.list()]).toHaveLength(2);
      const [pending] = [...internals.storage.pendingDeviceHandoffs.list()];
      expect(pending.ticketHash).toMatch(/^[0-9a-f]{64}$/);
      expect(pending.ticketHash).not.toBe(second.ticket);
      return pending.handoff;
    });
    const transfer = await decrypt(staged, key);
    expect(transfer.credential.kind).toBe("workshop");
    if (transfer.credential.kind !== "workshop") throw new Error("wrong credential kind");
    const [, token] = transfer.credential.token.split(":");
    expect(await authResult(user, token)).toBe("invalid");

    expect(await user.consumeDeviceSessionHandoff(state, first.ticket)).toBeNull();
    expect(await user.consumeDeviceSessionHandoff(state, second.ticket)).toEqual(staged);
    expect(await user.consumeDeviceSessionHandoff(state, second.ticket)).toBeNull();
    expect(await authResult(user, token)).toBe("ok");

    await runInDurableObject(user, (instance: UserDurableObject) => {
      const internals = instance as UserInternals;
      const session = [...internals.storage.sessions.list()].find(s => s.expiresAt)!;
      internals.storage.sessions.put({ ...session, expiresAt: new Date(Date.now() - 1) });
    });
    expect(await authResult(user, token)).toBe("invalid");
  });

  it("enrolls nothing without an Access JWT or the token of a session", async () => {
    // What a Worker from before enrollment named its session sends.
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    await user.loginOrCreateViaGatekeeper("hana@example.com", true);
    const { publicKey } = await appKey();
    await runInDurableObject(user, async (instance: UserDurableObject) => {
      const internals = instance as UserInternals;
      await expect(instance.stageDeviceSessionHandoff(publicKey, state))
          .rejects.toThrow("invalid session token");
      expect([...internals.storage.pendingDeviceHandoffs.list()]).toHaveLength(0);
    });
  });

  it("drops an unconsumed session when its server-side handoff expires", async () => {
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    const browser = await user.loginOrCreateViaGatekeeper("bob@example.com", true);
    const { publicKey } = await appKey();
    const start = await user.stageDeviceSessionHandoff(publicKey, state, undefined, browser!);
    await runInDurableObject(user, (instance: UserDurableObject) => {
      const internals = instance as UserInternals;
      const [pending] = [...internals.storage.pendingDeviceHandoffs.list()];
      internals.storage.pendingDeviceHandoffs.put({
        ...pending,
        expiresAt: new Date(Date.now() - 1),
      });
    });
    expect(await user.consumeDeviceSessionHandoff(state, start.ticket)).toBeNull();
    await runInDurableObject(user, (instance: UserDurableObject) => {
      const internals = instance as UserInternals;
      // Only the browser's session is left.
      expect([...internals.storage.sessions.list()].filter(s => s.expiresAt)).toHaveLength(0);
      expect([...internals.storage.pendingDeviceHandoffs.list()]).toHaveLength(0);
    });
  });

  it("bounds a device session by the session that enrolled it, and by a lifetime set later", async () => {
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    const browser = await user.loginOrCreateViaGatekeeper("dana@example.com", true);
    const signedIn = Date.now() - 100 * HOUR;
    await runInDurableObject(user, (instance: UserDurableObject) => {
      const { sessions } = (instance as UserInternals).storage;
      const [session] = [...sessions.list()];
      sessions.put({ ...session, created: new Date(signedIn) });
    });

    // No lifetime: the device gets its 30 days, and is told the end the server enforces.
    const before = Date.now();
    const first = await enroll(user, browser!, state);
    expect(first.credential.expiresAt).toBe(first.stored.expiresAt?.getTime());
    expect(first.credential.expiresAt).toBeGreaterThanOrEqual(before + 30 * 24 * HOUR);
    expect(first.stored.signedIn?.getTime()).toBe(signedIn);
    expect(await authResult(user, first.token)).toBe("ok");

    // A device enrolled from a device ends no later than that one, and descends from the same
    // sign-in.
    const second = await enroll(user, first.token, otherState);
    expect(second.credential.expiresAt).toBe(first.credential.expiresAt);
    expect(second.stored.signedIn?.getTime()).toBe(signedIn);

    // A lifetime set afterwards counts from the browser sign-in, for the devices as for it.
    expect(await authResult(user, second.token, "200")).toBe("ok");
    expect(await authResult(user, second.token, "72")).toBe("invalid");
    expect(await authResult(user, first.token, "72")).toBe("invalid");
    expect(await authResult(user, browser!, "72")).toBe("invalid");
  });

  it("ends a device session with the session enrolling it, when a lifetime ends that first", async () => {
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    const before = Date.now();
    const browser = await user.loginOrCreateViaGatekeeper("erin@example.com", true);
    const { credential, stored } = await enroll(user, browser!, state, "24");
    expect(credential.expiresAt).toBe(stored.expiresAt?.getTime());
    expect(credential.expiresAt).toBeGreaterThanOrEqual(before + 24 * HOUR);
    expect(credential.expiresAt).toBeLessThanOrEqual(Date.now() + 24 * HOUR);
  });

  it("hands over nothing when the device session ended while it was staged", async () => {
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    const browser = await user.loginOrCreateViaGatekeeper("gail@example.com", true);
    const { publicKey } = await appKey();
    const start = await user.stageDeviceSessionHandoff(publicKey, state, undefined, browser!);
    // As when the session that enrolled it had less left than the handoff takes.
    await runInDurableObject(user, (instance: UserDurableObject) => {
      const { sessions } = (instance as UserInternals).storage;
      const staged = [...sessions.list()].find(session => session.pendingUntil)!;
      sessions.put({ ...staged, expiresAt: new Date(Date.now() - 1) });
    });
    expect(await user.consumeDeviceSessionHandoff(state, start.ticket)).toBeNull();
    await runInDurableObject(user, (instance: UserDurableObject) => {
      // Only the browser's session is left.
      expect([...(instance as UserInternals).storage.sessions.list()]).toHaveLength(1);
    });
  });

  it("hands over nothing when a lifetime set while it was staged has already ended it", async () => {
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    const browser = await user.loginOrCreateViaGatekeeper("ivan@example.com", true);
    await runInDurableObject(user, (instance: UserDurableObject) => {
      const { sessions } = (instance as UserInternals).storage;
      const [session] = [...sessions.list()];
      sessions.put({ ...session, created: new Date(Date.now() - 100 * HOUR) });
    });
    const { publicKey } = await appKey();
    const start = await user.stageDeviceSessionHandoff(publicKey, state, undefined, browser!);

    // The device session's own expiry is 30 days off; only the lifetime ends it.
    const handoff = await runInDurableObject(user, (instance: UserDurableObject) => {
      (instance as unknown as { env: unknown }).env = { ...env, SESSION_LIFETIME_HOURS: "72" };
      return instance.consumeDeviceSessionHandoff(state, start.ticket);
    });
    expect(handoff).toBeNull();
    await runInDurableObject(user, (instance: UserDurableObject) => {
      expect([...(instance as UserInternals).storage.sessions.list()].filter(s => s.expiresAt))
          .toHaveLength(0);
    });
  });

  it("enrolls nothing from a session that has signed out", async () => {
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    const browser = await user.loginOrCreateViaGatekeeper("frank@example.com", true);
    await user.endSession(browser!);
    const { publicKey } = await appKey();
    // Its connection may still be open, but the session it authenticated with is gone.
    await runInDurableObject(user, async (instance: UserDurableObject) => {
      const internals = instance as UserInternals;
      await expect(instance.stageDeviceSessionHandoff(publicKey, state, undefined, browser!))
          .rejects.toThrow("invalid session token");
      expect([...internals.storage.sessions.list()]).toHaveLength(0);
      expect([...internals.storage.pendingDeviceHandoffs.list()]).toHaveLength(0);
    });
  });

  it("keeps an Access JWT server-side until the single-use native callback", async () => {
    const user = env.TEST_USER.getByName(`device-session-${++counter}`);
    await user.authenticateFromCfAccess("access-user@example.com", true);
    const { key, publicKey } = await appKey();
    const start = await user.stageDeviceSessionHandoff(publicKey, state, "access.jwt.value");
    expect(start.userDoId).toMatch(/^[0-9a-f]{64}$/);
    expect(start.ticket).toMatch(/^[0-9a-f]{64}$/);

    const staged = await runInDurableObject(user, (instance: UserDurableObject) => {
      const internals = instance as UserInternals;
      expect([...internals.storage.sessions.list()]).toHaveLength(0);
      return [...internals.storage.pendingDeviceHandoffs.list()][0].handoff;
    });
    expect((await decrypt(staged, key)).credential).toEqual({
      kind: "cloudflare-access",
      token: "access.jwt.value",
    });
    expect(await user.consumeDeviceSessionHandoff(state, "0".repeat(64))).toBeNull();
    expect(await user.consumeDeviceSessionHandoff(state, start.ticket)).toEqual(staged);
    expect(await user.consumeDeviceSessionHandoff(state, start.ticket)).toBeNull();
  });
});
