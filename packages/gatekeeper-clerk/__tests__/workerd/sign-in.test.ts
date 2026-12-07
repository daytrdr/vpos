// A sign-in, end to end inside the gatekeeper worker: the Workshop starts it, the browser follows
// the link to Clerk and comes back through the callback, and the Workshop's callback reads the
// account's email. Covers what is sent to Clerk, which email is trusted, and what is left behind.

import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pkceChallenge } from "@gadgets/gatekeeper-kit/oauth-client";
import { ALICE, CLERK_ORIGIN, FakeClerk, idToken, idTokenClaims, type FakeUser } from "./fake-clerk";
import type { Completion } from "./worker";

afterEach(() => {
  vi.unstubAllGlobals();
});

const BASE = "http://localhost:8787/gatekeeper/clerk";

function workshop() {
  return env.TEST_WORKSHOP.get(env.TEST_WORKSHOP.newUniqueId());
}

type Workshop = ReturnType<typeof workshop>;

const get = (url: string) => SELF.fetch(url, { redirect: "manual" });

/** Starts a sign-in and follows its link, as far as the redirect to Clerk's authorize page. */
async function begin(ws: Workshop) {
  const started = await ws.startConnect({ scopes: "auth" });
  if (!("ok" in started)) throw new Error(started.error);
  const link = started.ok.url;
  const redirect = await get(link);
  return { link, redirect, authorizeUrl: redirect.headers.get("location") ?? "" };
}

/** A whole sign-in as `user`: what the browser was shown last, and what the Workshop learned. */
async function signIn(clerk: FakeClerk, user: FakeUser) {
  const ws = workshop();
  const { link, authorizeUrl } = await begin(ws);
  const callbackUrl = clerk.authorize(authorizeUrl, user);
  const response = await get(callbackUrl);
  return { ws, link, authorizeUrl, callbackUrl, response, completions: await ws.completions() as Completion[] };
}

/** Whether the attempt a sign-in link names still holds anything. */
async function attemptIsEmpty(link: string): Promise<boolean> {
  const id = new URL(link).pathname.split("/").at(-2)!;
  const stub = env.SIGN_IN_ATTEMPT.get(env.SIGN_IN_ATTEMPT.idFromString(id));
  return await runInDurableObject(stub, async (_instance, state) =>
    (await state.storage.list()).size === 0 && await state.storage.getAlarm() === null);
}

describe("the vendor", () => {
  it("offers sign-in and no resources, which keeps it out of the connectors", async () => {
    const { description, resources } = await workshop().describeVendor();
    expect(description).toMatchObject({
      displayName: "Clerk", providesAuth: true, accountUrl: "https://accounts.example.test/user",
    });
    expect(resources).toEqual([]);
  });

  it.each([
    ["with the default full scopes", undefined],
    ["asking for full scopes", { scopes: "full" as const }],
    ["for a resource type", { resourceTypeIds: [] }],
  ])("refuses a connect %s, since there is nothing to connect", async (_name, options) => {
    expect(await workshop().startConnect(options)).toEqual({ error: expect.stringMatching(/no account to connect/) });
  });
});

describe("signing in", () => {
  it("sends the browser to Clerk for an OpenID Connect sign-in that reads only the email", async () => {
    const { redirect, authorizeUrl } = await begin(workshop());
    expect(redirect.status).toBe(302);
    const url = new URL(authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`${CLERK_ORIGIN}/oauth/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "test-client-id",
      redirect_uri: `${BASE}/oauth`,
      scope: "openid email",
      code_challenge_method: "S256",
    });
    expect(url.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(url.searchParams.get("state")).toMatch(/^[0-9a-f]{64}:[0-9a-f]{64}$/);
  });

  it("gives the Workshop the verified email, and the browser the Workshop's handoff", async () => {
    const clerk = new FakeClerk().install();
    const { response, completions } = await signIn(clerk, ALICE);
    expect(completions).toEqual([{ email: "alice@example.test", displayName: "alice@example.test" }]);
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain('"ticket-1"');
    expect(page).toContain("/connect/handoff#");
  });

  it("authenticates to Clerk with HTTP Basic and the PKCE verifier its authorize request committed to", async () => {
    const clerk = new FakeClerk().install();
    const { authorizeUrl } = await signIn(clerk, ALICE);
    const [exchange] = clerk.to("/oauth/token");
    expect(exchange.headers.get("authorization")).toBe(`Basic ${btoa("test-client-id:test-client-secret")}`);
    const form = new URLSearchParams(exchange.body);
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: "authorization_code", code: "code-1", redirect_uri: `${BASE}/oauth`,
    });
    // The secret travels in the header alone.
    expect(form.has("client_secret")).toBe(false);
    expect(await pkceChallenge(form.get("code_verifier")!))
      .toBe(new URL(authorizeUrl).searchParams.get("code_challenge"));
    const [userInfo] = clerk.to("/oauth/userinfo");
    expect(userInfo.headers.get("authorization")).toMatch(/^Bearer access-\d+$/);
  });

  it("names one mailbox one way, whatever case Clerk spells it in", async () => {
    const clerk = new FakeClerk().install();
    const { completions } = await signIn(clerk, { ...ALICE, email: "Alice@Example.TEST" });
    expect(completions).toEqual([expect.objectContaining({ email: "alice@example.test" })]);
  });

  it.each<[string, Partial<FakeUser>]>([
    ["Clerk has not verified", { email_verified: false }],
    ["Clerk calls verified with a string, not `true`", { email_verified: "true" }],
    ["Clerk says nothing about verifying", { email_verified: undefined }],
    ["is missing", { email: undefined }],
    ["is not one address", { email: "alice@example.test, mallory@example.test" }],
    ["holds a colon, which a session token can't carry", { email: "alice:1@example.test" }],
    ["is a Clerk test address, verified without a mailbox", { email: "alice+clerk_test@example.test" }],
  ])("signs nobody in on an email that %s", async (_name, claims) => {
    const clerk = new FakeClerk().install();
    const { response, completions } = await signIn(clerk, { ...ALICE, ...claims });
    // The Workshop is still told, so it can say why the sign-in failed.
    expect(completions).toEqual([{ email: null, displayName: "Clerk user" }]);
    expect(response.status).toBe(200);
  });

  it("keeps nothing once the sign-in is over: no token, no email, no alarm", async () => {
    const clerk = new FakeClerk().install();
    const { link } = await signIn(clerk, ALICE);
    expect(await attemptIsEmpty(link)).toBe(true);
  });
});

describe("a link or callback used twice", () => {
  it("starts one sign-in per link", async () => {
    const { link, redirect } = await begin(workshop());
    expect(redirect.status).toBe(302);
    const again = await get(link);
    expect(again.status).toBe(200);
    expect(await again.text()).toContain("This link has expired");
  });

  it("finishes one sign-in per callback", async () => {
    const clerk = new FakeClerk().install();
    const { ws, callbackUrl } = await signIn(clerk, ALICE);
    const replayed = await get(callbackUrl);
    expect(await replayed.text()).toContain("This link has expired");
    expect(await ws.completions()).toHaveLength(1);
    expect(clerk.to("/oauth/token")).toHaveLength(1);
  });

  it("refuses a callback whose state names no attempt of its own", async () => {
    const clerk = new FakeClerk().install();
    const ws = workshop();
    const { authorizeUrl } = await begin(ws);
    const callback = new URL(clerk.authorize(authorizeUrl, ALICE));
    const [attemptId] = callback.searchParams.get("state")!.split(":");
    callback.searchParams.set("state", `${attemptId}:${"0".repeat(64)}`);
    expect(await (await get(callback.toString())).text()).toContain("This link has expired");
    expect(await ws.completions()).toEqual([]);
    expect(clerk.requests).toEqual([]);
  });

  it.each(["", "nonsense", `${"0".repeat(64)}:${"0".repeat(64)}`])(
    "answers a malformed or unknown state %j without calling Clerk", async state => {
      const clerk = new FakeClerk().install();
      const response = await get(`${BASE}/oauth?code=code-1&state=${encodeURIComponent(state)}`);
      expect(response.status).toBeGreaterThanOrEqual(200);
      expect(response.status).not.toBe(302);
      expect(await response.text()).toMatch(/malformed state|This link has expired/);
      expect(clerk.requests).toEqual([]);
    });
});

describe("a request outside the gatekeeper's path", () => {
  it("is not found, and its path, which may be a sign-in link's, is not logged", async () => {
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(arg => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
      });
    }
    const { link } = await begin(workshop());
    const elsewhere = link.replace("/gatekeeper/clerk/", "/gatekeeper/moved/");
    expect((await get(elsewhere)).status).toBe(404);
    expect(logged.join("\n")).not.toContain(new URL(link).pathname.split("/").at(-1));
  });
});

describe("a sign-in that doesn't finish", () => {
  it("ends when Clerk reports the user refused, and can't be resumed", async () => {
    const clerk = new FakeClerk().install();
    const ws = workshop();
    const { link, authorizeUrl } = await begin(ws);
    const callback = new URL(clerk.authorize(authorizeUrl, ALICE));
    const refused = new URL(callback);
    refused.searchParams.delete("code");
    refused.searchParams.set("error", "access_denied");
    const response = await get(refused.toString());
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Sign-in was not completed");
    // The code the same state carried is worth nothing now.
    expect(await (await get(callback.toString())).text()).toContain("This link has expired");
    expect(await ws.completions()).toEqual([]);
    expect(clerk.requests).toEqual([]);
    expect(await attemptIsEmpty(link)).toBe(true);
  });

  it.each<[string, (clerk: FakeClerk) => void]>([
    ["Clerk refuses the code", clerk => {
      clerk.tokenResponse = () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }],
    ["Clerk won't say who the user is", clerk => {
      clerk.userInfoResponse = () => new Response("{}", { status: 401 });
    }],
    ["Clerk's answer names no user", clerk => {
      clerk.userInfoResponse = () => new Response(JSON.stringify({ email: "alice@example.test", email_verified: true }));
    }],
    ["Clerk's answer names the user as `user_id` alone, with no `sub` to match the ID token's", clerk => {
      clerk.userInfoResponse = () => new Response(JSON.stringify({
        user_id: ALICE.sub, email: "alice@example.test", email_verified: true,
      }));
    }],
    ["Clerk's answer is not JSON", clerk => {
      clerk.userInfoResponse = () => new Response("<html>alice@example.test</html>");
    }],
    ["Clerk sends no ID token", clerk => {
      clerk.idTokenFor = () => undefined;
    }],
    ["Clerk's ID token names another user than its userinfo answer", clerk => {
      clerk.idTokenFor = () => idToken(idTokenClaims("user_mallory"));
    }],
    ["Clerk's ID token is another instance's", clerk => {
      clerk.idTokenFor = user => idToken({ ...idTokenClaims(user.sub), iss: "https://clerk.elsewhere.test" });
    }],
    ["Clerk's ID token was issued to another application", clerk => {
      clerk.idTokenFor = user => idToken({ ...idTokenClaims(user.sub), aud: "another-client" });
    }],
    ["Clerk's ID token has expired", clerk => {
      clerk.idTokenFor = user => idToken({ ...idTokenClaims(user.sub), exp: Math.floor(Date.now() / 1000) - 3600 });
    }],
    ["Clerk's ID token is not a token", clerk => {
      clerk.idTokenFor = () => "header.payload.signature";
    }],
    ["Clerk redirects the userinfo request elsewhere", clerk => {
      clerk.userInfoResponse = () =>
        new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/" } });
    }],
  ])("shows a failure and tells the Workshop nothing when %s", async (_name, arrange) => {
    const clerk = new FakeClerk().install();
    arrange(clerk);
    const { link, response, completions } = await signIn(clerk, ALICE);
    expect(response.status).toBe(502);
    const page = await response.text();
    expect(page).toContain("Sign-in failed");
    expect(page).not.toContain("alice@example.test");
    expect(completions).toEqual([]);
    expect(await attemptIsEmpty(link)).toBe(true);
  });

  it("logs the refusal's status and standard code, and none of Clerk's own text", async () => {
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(arg => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
      });
    }
    const refuseWith = async (error: string) => {
      const clerk = new FakeClerk().install();
      clerk.tokenResponse = () => new Response(JSON.stringify({ error }), { status: 400 });
      expect((await signIn(clerk, ALICE)).response.status).toBe(502);
    };
    await refuseWith("invalid_grant");
    await refuseWith("alice@example.test");
    const failures = logged.filter(line => line.includes("clerk.signin.failed"));
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain("HTTP 400, invalid_grant");
    expect(failures[1]).toContain("HTTP 400, no standard error code");
    expect(logged.join("\n")).not.toContain("alice@example.test");
  });

  it("is deleted by its alarm when the browser never comes back", async () => {
    const { link } = await begin(workshop());
    expect(await attemptIsEmpty(link)).toBe(false);
    const id = new URL(link).pathname.split("/").at(-2)!;
    expect(await runDurableObjectAlarm(env.SIGN_IN_ATTEMPT.get(env.SIGN_IN_ATTEMPT.idFromString(id)))).toBe(true);
    expect(await attemptIsEmpty(link)).toBe(true);
  });
});
