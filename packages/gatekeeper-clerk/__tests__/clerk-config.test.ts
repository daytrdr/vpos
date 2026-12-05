// Pure logic: which userinfo answers name a verified email, and which settings name a Clerk
// instance.

import { describe, expect, it } from "vitest";
import { clerkConfig, getBasePath, getRedirectUri, type Env } from "../src/clerk-env";
import { identityFromUserInfo, signInEmail } from "../src/clerk-identity";

const env = (vars: Partial<Env>): Env => vars as Env;
const CONFIGURED = { CLIENT_ID: "id", CLIENT_SECRET: "secret", CLERK_FRONTEND_API_URL: "https://clerk.example.test" };

describe("identityFromUserInfo", () => {
  it("takes the email only when Clerk says it is verified", () => {
    expect(identityFromUserInfo({ sub: "user_1", email: "a@example.test", email_verified: true }))
      .toEqual({ userId: "user_1", email: "a@example.test" });
    expect(identityFromUserInfo({ sub: "user_1", email: "a@example.test", email_verified: false }))
      .toEqual({ userId: "user_1", email: null });
  });

  it.each([["a string", "true"], ["a number", 1], ["absent", undefined], ["null", null]])(
    "treats an `email_verified` that is %s as unverified", (_name, verified) => {
      expect(identityFromUserInfo({ sub: "user_1", email: "a@example.test", email_verified: verified }).email)
        .toBeNull();
    });

  it("reads the user from `user_id` when there is no `sub`", () => {
    expect(identityFromUserInfo({ user_id: "user_2" })).toEqual({ userId: "user_2", email: null });
  });

  it.each([[null], ["user_1"], [[]], [{}], [{ sub: "" }], [{ sub: 7 }]])(
    "refuses an answer that names no user: %j", body => {
      expect(() => identityFromUserInfo(body)).toThrow(/which user signed in/);
    });
});

describe("signInEmail", () => {
  it("folds ASCII letters, so one mailbox has one spelling", () => {
    expect(signInEmail("Alice.Smith@Example.COM")).toBe("alice.smith@example.com");
  });

  it("leaves other letters alone, so a look-alike stays a different address", () => {
    // U+212A KELVIN SIGN lowercases to an ASCII "k" under Unicode folding.
    expect(signInEmail("Kate@example.test")).toBe("Kate@example.test");
    expect(signInEmail("Kate@example.test")).not.toBe(signInEmail("Kate@example.test"));
  });

  it.each([
    "", "alice", "@example.test", "alice@", "a@b@example.test", "alice @example.test", "alice@example.test\n",
    "alice:x@example.test", "alice@example.test:8080", `${"a".repeat(250)}@example.test`,
    // Two addresses, an empty atom or label, a domain of one label, and a label edged with a hyphen.
    "alice,bob@example.test", "alice;bob@example.test", "alice..smith@example.test", ".alice@example.test",
    "alice.@example.test", "alice@example..test", "alice@.example.test", "alice@example.test.", "alice@localhost",
    "alice@-example.test", "alice@example-.test", "<alice@example.test>", "\"alice\"@example.test",
    // 252 characters, but 256 octets as it is sent.
    `${"é".repeat(4)}${"a".repeat(235)}@example.test`,
  ])("refuses %j", raw => {
    expect(signInEmail(raw)).toBeNull();
  });

  it.each([
    "alice+inbox@example.test", "o'brien@example.test", "a_b-c.d@mail.example.co.uk", "josé@exämple.test",
    "alice@xn--exmple-cua.test", "a@b.co",
  ])("accepts %j", raw => {
    expect(signInEmail(raw)).toBe(raw);
  });

  it.each([
    "alice+clerk_test@example.test", "Alice+Clerk_Test@example.test", "alice+clerk_test_2@example.test",
  ])("refuses the Clerk test address %j, which Clerk verifies without a mailbox", raw => {
    expect(signInEmail(raw)).toBeNull();
  });

});

describe("clerkConfig", () => {
  it("builds the instance's endpoints from its Frontend API URL", () => {
    expect(clerkConfig(env(CONFIGURED))).toEqual({
      clientId: "id",
      clientSecret: "secret",
      authorizeUrl: "https://clerk.example.test/oauth/authorize",
      tokenUrl: "https://clerk.example.test/oauth/token",
      userInfoUrl: "https://clerk.example.test/oauth/userinfo",
    });
  });

  it("accepts a trailing slash and surrounding space", () => {
    expect(clerkConfig(env({ ...CONFIGURED, CLERK_FRONTEND_API_URL: " https://clerk.example.test/ " }))?.tokenUrl)
      .toBe("https://clerk.example.test/oauth/token");
  });

  it.each([
    ["no client ID", { CLIENT_ID: "" }],
    ["no client secret", { CLIENT_SECRET: undefined }],
    ["no instance", { CLERK_FRONTEND_API_URL: undefined }],
    ["a URL that isn't one", { CLERK_FRONTEND_API_URL: "clerk.example.test" }],
    ["plain http, which would send the secret in the clear", { CLERK_FRONTEND_API_URL: "http://clerk.example.test" }],
    ["credentials in the URL", { CLERK_FRONTEND_API_URL: "https://user:pass@clerk.example.test" }],
    ["a path", { CLERK_FRONTEND_API_URL: "https://clerk.example.test/v1" }],
    ["a query", { CLERK_FRONTEND_API_URL: "https://clerk.example.test?x=1" }],
  ])("is unconfigured with %s", (_name, vars) => {
    expect(clerkConfig(env({ ...CONFIGURED, ...vars }))).toBeNull();
  });
});

describe("the callback", () => {
  it("is `/oauth` under the Worker's base URL", () => {
    const deployed = env({ BASE_URL: "https://os.example.test/gatekeeper/clerk/" });
    expect(getRedirectUri(deployed)).toBe("https://os.example.test/gatekeeper/clerk/oauth");
    expect(getBasePath(deployed)).toBe("/gatekeeper/clerk");
  });
});
