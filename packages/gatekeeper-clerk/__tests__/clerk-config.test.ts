// Pure logic: which userinfo answers name a verified email, and which settings name a Clerk
// instance.

import { describe, expect, it } from "vitest";
import { clerkConfig, getBasePath, getRedirectUri, type Env } from "../src/clerk-env";
import { idTokenSubject, identityFromUserInfo, signInEmail } from "../src/clerk-identity";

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

  it.each([[null], ["user_1"], [[]], [{}], [{ sub: "" }], [{ sub: 7 }], [{ user_id: "user_2" }], [{ sub: "", user_id: "user_2" }]])(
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

describe("idTokenSubject", () => {
  const NOW = 1_800_000_000_000;
  const EXPECTED = { issuer: "https://clerk.example.test", clientId: "client_1" };
  const CLAIMS = { iss: "https://clerk.example.test", aud: "client_1", sub: "user_1", exp: NOW / 1000 + 60 };
  const base64url = (text: string) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const encode = (value: unknown) => base64url(JSON.stringify(value));
  const token = (claims: unknown) => `${encode({ alg: "RS256" })}.${encode(claims)}.signature`;

  it("names the user of a token issued by this instance to this application", () => {
    expect(idTokenSubject(token(CLAIMS), EXPECTED, NOW)).toBe("user_1");
    expect(idTokenSubject(token({ ...CLAIMS, aud: ["client_1"] }), EXPECTED, NOW)).toBe("user_1");
    // An issuer written with a trailing slash is the same instance.
    expect(idTokenSubject(token({ ...CLAIMS, iss: "https://clerk.example.test/" }), EXPECTED, NOW)).toBe("user_1");
    // Non-ASCII claims decode as UTF-8.
    expect(idTokenSubject(token({ ...CLAIMS, name: "José" }), EXPECTED, NOW)).toBe("user_1");
  });

  it("allows for a clock a few minutes apart from Clerk's, and no more", () => {
    expect(idTokenSubject(token({ ...CLAIMS, exp: NOW / 1000 - 60 }), EXPECTED, NOW)).toBe("user_1");
    expect(() => idTokenSubject(token({ ...CLAIMS, exp: NOW / 1000 - 600 }), EXPECTED, NOW)).toThrow(/expired/);
  });

  it.each<[string, unknown, RegExp]>([
    ["another issuer", { ...CLAIMS, iss: "https://clerk.elsewhere.test" }, /another issuer/],
    ["an issuer over plain http", { ...CLAIMS, iss: "http://clerk.example.test" }, /another issuer/],
    ["an issuer that is not a URL", { ...CLAIMS, iss: "clerk" }, /another issuer/],
    ["no issuer", { ...CLAIMS, iss: undefined }, /another issuer/],
    ["a path under this instance as its issuer", { ...CLAIMS, iss: "https://clerk.example.test/other" }, /another issuer/],
    ["an issuer that is not a string", { ...CLAIMS, iss: ["https://clerk.example.test"] }, /another issuer/],
    ["another audience", { ...CLAIMS, aud: "client_2" }, /another application/],
    ["a second audience", { ...CLAIMS, aud: ["client_1", "other"] }, /another application/],
    ["a second audience, even as the authorized party", { ...CLAIMS, aud: ["other", "client_1"], azp: "client_1" },
      /another application/],
    ["an empty list of audiences", { ...CLAIMS, aud: [] }, /another application/],
    ["no audience", { ...CLAIMS, aud: undefined }, /another application/],
    ["no expiry", { ...CLAIMS, exp: undefined }, /expired/],
    ["an expiry that is not a number", { ...CLAIMS, exp: "never" }, /expired/],
    ["no subject", { ...CLAIMS, sub: undefined }, /names no user/],
    ["an empty subject", { ...CLAIMS, sub: "" }, /names no user/],
    ["claims that are a list", [CLAIMS], /could not be read/],
  ])("refuses a token with %s", (_name, claims, message) => {
    expect(() => idTokenSubject(token(claims), EXPECTED, NOW)).toThrow(message);
  });

  it.each(["", "not-a-token", "a.b", "a.b.c.d", "a.!!!.c", `a.${base64url("not json")}.c`])(
    "refuses %j, which is not a token", raw => {
      expect(() => idTokenSubject(raw, EXPECTED, NOW)).toThrow(/could not be read/);
    });

  it("refuses a sign-in with no ID token", () => {
    expect(() => idTokenSubject(undefined, EXPECTED, NOW)).toThrow(/no ID token/);
  });
});

describe("clerkConfig", () => {
  it("builds the instance's endpoints from its Frontend API URL", () => {
    expect(clerkConfig(env(CONFIGURED))).toEqual({
      clientId: "id",
      clientSecret: "secret",
      issuer: "https://clerk.example.test",
      authorizeUrl: "https://clerk.example.test/oauth/authorize",
      tokenUrl: "https://clerk.example.test/oauth/token",
      userInfoUrl: "https://clerk.example.test/oauth/userinfo",
      accountUrl: "https://accounts.example.test/user",
    });
  });

  it.each([
    ["a production instance", "https://clerk.ai.example.test", "https://accounts.ai.example.test/user"],
    ["a development instance", "https://verb-noun-00.clerk.accounts.dev", "https://verb-noun-00.accounts.dev/user"],
    ["a Frontend API under another name", "https://auth.example.test", undefined],
    ["a host that only resembles a development instance", "https://a.b.clerk.accounts.dev", undefined],
    ["a host with no domain after `clerk.`", "https://clerk.test", undefined],
    ["a Frontend API on a port of its own", "https://clerk.example.test:8443", undefined],
  ])("names the Account Portal's user page for %s", (_name, frontendApi, accountUrl) => {
    expect(clerkConfig(env({ ...CONFIGURED, CLERK_FRONTEND_API_URL: frontendApi }))?.accountUrl).toBe(accountUrl);
  });

  it.each([
    ["an https URL, which replaces the portal's", " https://example.test/account ", "https://example.test/account"],
    ["`none`, for no page", "none", undefined],
    ["a URL that is not https, for no page", "http://example.test/account", undefined],
    ["an empty value, for no page", " ", undefined],
    ["a JSON value that is not text, for no page", false, undefined],
    ["a JSON null, for no page", null, undefined],
  ])("takes CLERK_ACCOUNT_URL as %s", (_name, override, accountUrl) => {
    const config = clerkConfig(env({ ...CONFIGURED, CLERK_ACCOUNT_URL: override }));
    // Whatever the value, the sign-in itself stays configured.
    expect(config?.tokenUrl).toBe("https://clerk.example.test/oauth/token");
    expect(config?.accountUrl).toBe(accountUrl);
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
