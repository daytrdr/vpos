// How long a browser sign-in lasts, and what ends it: SESSION_LIFETIME_HOURS, read when a session
// is presented, and signing out.

import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { registerMcpClient } from "@gadgets/workshop-shared/mcp-oauth";
import { hashPresentedSecret } from "../src/connect-handoff";
import { getSessionLifetimeMs } from "../src/auth/config";
import type { UserDurableObject } from "../src/user";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

type Session = { tokenId: string; created: Date; signedIn?: Date; expiresAt?: Date };
type UserInternals = {
  env: Record<string, unknown>;
  storage: { sessions: { list(): Iterable<Session>; put(record: Session): void } };
};
const internals = (instance: UserDurableObject) => instance as unknown as UserInternals;

const HOUR = 60 * 60_000;
let counter = 0;

/** A user signed in through a gatekeeper, and the session token that sign-in minted. */
async function signedIn() {
  const user = env.TEST_USER.getByName(`login-session-${++counter}`);
  const token = await user.loginOrCreateViaGatekeeper(`user${counter}@example.test`, true);
  if (token === null) throw new Error("The sign-in was refused");
  return { user, token };
}

/** Presents `token` on a deployment whose SESSION_LIFETIME_HOURS is `lifetime`. */
async function present(user: DurableObjectStub<UserDurableObject>, token: string, lifetime?: string) {
  return runInDurableObject(user, async (instance: UserDurableObject) => {
    internals(instance).env = { ...env, SESSION_LIFETIME_HOURS: lifetime };
    try {
      return { expiresAt: await instance.authenticate(token) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
}

/** Rewrites the user's sessions, as time passing or another kind of session would have left them. */
async function rewriteSessions(user: DurableObjectStub<UserDurableObject>, change: (session: Session) => Session) {
  await runInDurableObject(user, (instance: UserDurableObject) => {
    const { sessions } = internals(instance).storage;
    // A copy: the list is rewritten as it is walked.
    for (const session of Array.from(sessions.list())) sessions.put(change(session));
  });
}

const sessionCount = (user: DurableObjectStub<UserDurableObject>) =>
  runInDurableObject(user, (instance: UserDurableObject) => [...internals(instance).storage.sessions.list()].length);

describe("getSessionLifetimeMs", () => {
  const lifetime = (value?: string) => getSessionLifetimeMs({ SESSION_LIFETIME_HOURS: value } as Cloudflare.Env);

  it("is unset by default, so a session lasts until it is signed out", () => {
    expect(lifetime()).toBeUndefined();
    expect(lifetime("")).toBeUndefined();
  });

  it("reads a number of hours, whole or not", () => {
    expect(lifetime("24")).toBe(24 * HOUR);
    expect(lifetime("0.5")).toBe(HOUR / 2);
  });

  // "1e305" is a number of hours, but not of milliseconds.
  it.each(["0", "-1", "soon", "24h", "Infinity", "NaN", "1e305"])(
    "refuses %j rather than letting sessions last forever", value => {
      expect(() => lifetime(value)).toThrow("SESSION_LIFETIME_HOURS must be a positive number of hours.");
    });
});

describe("a browser sign-in", () => {
  it("lasts until it is signed out when the deployment sets no lifetime", async () => {
    const { user, token } = await signedIn();
    await rewriteSessions(user, session => ({ ...session, created: new Date(Date.now() - 1000 * 24 * HOUR) }));
    expect(await present(user, token)).toEqual({ expiresAt: undefined });
  });

  it("ends the configured number of hours after it was made", async () => {
    const { user, token } = await signedIn();
    const created = Date.now() - 23 * HOUR;
    await rewriteSessions(user, session => ({ ...session, created: new Date(created) }));
    expect(await present(user, token, "24")).toEqual({ expiresAt: created + 24 * HOUR });

    await rewriteSessions(user, session => ({ ...session, created: new Date(Date.now() - 24 * HOUR) }));
    expect(await present(user, token, "24")).toEqual({ error: "invalid session token" });
    // The spent session is gone, so a longer lifetime set later does not bring it back.
    expect(await sessionCount(user)).toBe(0);
    expect(await present(user, token, "48")).toEqual({ error: "invalid session token" });
  });

  it("is bounded by a lifetime set after it was made", async () => {
    const { user, token } = await signedIn();
    await rewriteSessions(user, session => ({ ...session, created: new Date(Date.now() - 100 * HOUR) }));
    expect(await present(user, token)).toEqual({ expiresAt: undefined });
    expect(await present(user, token, "72")).toEqual({ error: "invalid session token" });
  });

  it("refuses every session while the lifetime is mistyped", async () => {
    const { user, token } = await signedIn();
    expect(await present(user, token, "a day")).toEqual({
      error: "SESSION_LIFETIME_HOURS must be a positive number of hours.",
    });
    // Nothing was ended: the session works again once the setting is fixed.
    expect(await present(user, token, "24")).toMatchObject({ expiresAt: expect.any(Number) });
  });

  it("ends a session with an expiry of its own, a device's, at that expiry or the lifetime's, whichever is first", async () => {
    const { user, token } = await signedIn();
    const created = Date.now() - 48 * HOUR;
    const expiresAt = Date.now() + 30 * 24 * HOUR;
    await rewriteSessions(user, session => ({
      ...session, created: new Date(created), expiresAt: new Date(expiresAt),
    }));
    expect(await present(user, token)).toEqual({ expiresAt });
    expect(await present(user, token, "10000")).toEqual({ expiresAt });
    expect(await present(user, token, "72")).toEqual({ expiresAt: created + 72 * HOUR });

    // The lifetime counts from the sign-in the session descends from, where the record names one.
    await rewriteSessions(user, session => ({ ...session, signedIn: new Date(created - 12 * HOUR) }));
    expect(await present(user, token, "72")).toEqual({ expiresAt: created + 60 * HOUR });
    expect(await present(user, token, "60")).toEqual({ error: "invalid session token" });
  });
});

it("counts MCP access from the original sign-in and refuses enrollment and consent after logout", async () => {
  const { user, token } = await signedIn();
  const created = Date.now() - 48 * HOUR;
  await rewriteSessions(user, session => ({ ...session, created: new Date(created) }));
  const redirect = "https://client.example/callback";
  const resource = "https://workshop.example/mcp";
  const challenge = "a".repeat(43);
  const client = registerMcpClient({ redirect_uris: [redirect] })!;
  const search = new URLSearchParams({
    redirect_uri: redirect, client_id: client.client_id, response_type: "code",
    code_challenge: challenge, code_challenge_method: "S256", resource,
  }).toString();
  await runInDurableObject(user, async (instance: UserDurableObject) => {
    const issue = async () => {
      const url = new URL(await instance.authorizeMcp(search, true, token));
      return (await hashPresentedSecret(url.searchParams.get("code")!.split(".")[1]!))!;
    };
    const exchange = (hash: string) =>
        instance.exchangeMcpCode(hash, client.client_id, redirect, challenge, resource);
    const result = (await exchange(await issue()))!;
    expect(result.expires_in).toBe(30 * 24 * 3600);
    const raw = Uint8Array.fromBase64(result.access_token, { alphabet: "base64url" });
    const secret = new TextDecoder().decode(raw).split(":")[1]!;
    await expect(instance.stageDeviceSessionHandoff("", "", undefined, secret))
        .rejects.toThrow("invalid session token");
    const pending = await issue();
    internals(instance).env = { ...env, SESSION_LIFETIME_HOURS: "72" };
    expect(await instance.authenticate(secret, resource)).toBe(created + 72 * HOUR);
    await instance.endSession(token);
    await expect(instance.authenticate(secret, resource)).rejects.toThrow("invalid session token");
    await expect(issue()).rejects.toThrow("invalid session token");
    expect(await exchange(pending)).toBeNull();
  });
});

describe("signing out", () => {
  it("ends that session and no other", async () => {
    const { user, token } = await signedIn();
    const other = await user.loginOrCreateViaGatekeeper("user@example.test", true);
    await user.endSession(token);
    expect(await present(user, token)).toEqual({ error: "invalid session token" });
    expect(await present(user, other!)).toEqual({ expiresAt: undefined });
    expect(await sessionCount(user)).toBe(1);
  });

  it.each(["", "not base64!", "AAAA"])("ends nothing for %j, which names no session", async token => {
    const { user, token: real } = await signedIn();
    await user.endSession(token);
    expect(await present(user, real)).toEqual({ expiresAt: undefined });
  });
});
