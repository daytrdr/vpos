// Which account pages a sign-in gatekeeper names reach the client, which renders them as links.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { getAuthVendors } from "../src/deployment-config.js";

/** The account URL the client is given for a sign-in vendor that describes itself with `accountUrl`. */
async function accountUrlFor(accountUrl: unknown): Promise<string | undefined> {
  const vendors = await getAuthVendors({
    ...env,
    AUTH_GATEKEEPERS: "clerk",
    GATEKEEPER_CLERK: { describe: async () => ({ displayName: "Clerk", url: "", providesAuth: true, accountUrl }) },
  } as unknown as Cloudflare.Env);
  // Whatever the account URL, the vendor is still offered for sign-in.
  expect(vendors).toMatchObject([{ vendorId: "clerk", displayName: "Clerk" }]);
  return vendors[0]!.accountUrl;
}

describe("a sign-in vendor's account URL", () => {
  it("is passed on when it is https", async () => {
    expect(await accountUrlFor("https://accounts.example.test/user")).toBe("https://accounts.example.test/user");
  });

  it("is passed on as the URL it parses to, not as text a browser would resolve against the page", async () => {
    // To a page on an https origin, `https:host/path` is a relative path.
    expect(await accountUrlFor("https:accounts.example.test/user")).toBe("https://accounts.example.test/user");
    expect(await accountUrlFor("HTTPS://Accounts.Example.test")).toBe("https://accounts.example.test/");
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["not a URL", "accounts.example.test/user"],
    ["a path", "/user"],
    ["plain http", "http://accounts.example.test/user"],
    ["a script", "javascript:alert(1)"],
    ["a data URL", "data:text/html,<p>hi"],
    ["a URL holding credentials", "https://user:secret@accounts.example.test/user"],
    ["a URL holding a user name", "https://user@accounts.example.test/user"],
    // What a gatekeeper answers is not checked against its type: none of these is text to parse.
    ["a number", 7],
    ["a list", ["https://accounts.example.test/user"]],
    ["an object that cannot be made text", { toString: false }],
    ["null", null],
  ])("is dropped when it is %s", async (_name, raw) => {
    expect(await accountUrlFor(raw)).toBeUndefined();
  });
});
