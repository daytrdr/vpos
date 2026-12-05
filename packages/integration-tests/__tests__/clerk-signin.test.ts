// Signing in to the real Workshop through the real Clerk gatekeeper, with only Clerk faked: the
// login page offers it, a sign-in makes (and later returns to) the account named by the email Clerk
// verified, an unverified email signs nobody in, and the vendor is not a connector.

import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AuthenticatedApi, PublicApi } from "@gadgets/workshop-shared/api";
import { startHarness, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect } from "../src/rpc-client.js";
import {
  CLERK_VENDOR_ID, CLERK_WORKER, FakeClerk, clerkGatekeeper, type ClerkUser,
} from "./clerk-fake.js";

const clerk = new FakeClerk();
const network = new NetworkInterceptor({ handlers: [clerk.handler] });
let harness: Harness;

beforeAll(async () => {
  network.install();
  harness = await startHarness({
    gatekeepers: [clerkGatekeeper()],
    patchWorkshop: config => {
      config.vars = { ...config.vars, AUTH_GATEKEEPERS: CLERK_VENDOR_ID };
    },
  });
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

/**
 * A sign-in as the login page and its popup run it: the popup follows the link to Clerk, where the
 * user signs in as `user`, comes back to the handoff page, and confirms the ticket with its nonce.
 * @returns The attempt the login page then polls for its session token.
 */
async function signInAs(api: RpcStub<PublicApi>, user: ClerkUser) {
  const { url, nonce, attempt } = await api.startGatekeeperLogin(CLERK_VENDOR_ID);
  const begun = await harness.fetchWorker(CLERK_WORKER, url, { redirect: "manual" });
  if (begun.status !== 302) throw new Error(`The sign-in link answered ${begun.status}`);
  const page = await harness.fetchWorker(CLERK_WORKER, clerk.authorize(begun.headers.get("Location")!, user));
  expect(page.status).toBe(200);
  const ticket = /var ticket = (".*?");\n/.exec(await page.text());
  if (!ticket) throw new Error("The handoff page carried no ticket");
  return { attempt, confirmed: api.confirmLogin(JSON.parse(ticket[1]!), nonce) };
}

it("offers Clerk on the login page", async () => {
  using api = connect(harness.url);
  expect((await api.getServerConfig()).authVendors).toEqual([
    expect.objectContaining({ vendorId: CLERK_VENDOR_ID, displayName: "Clerk" }),
  ]);
});

it("signs a user in as the email Clerk verified, and back in to the same account", async () => {
  using api = connect(harness.url);
  const ada: ClerkUser = { sub: "user_ada", email: "Ada@Example.test", email_verified: true };

  const first = await signInAs(api, ada);
  await first.confirmed;
  const token = await first.attempt.receive();
  expect(token).toMatch(/^ada@example\.test:/);
  using session = await api.authenticate(token!) as unknown as RpcStub<AuthenticatedApi>;
  expect(await session.whoami()).toMatchObject({ type: "user", id: "ada@example.test" });

  // A second sign-in, however Clerk spells the address, is the same account.
  const second = await signInAs(api, { ...ada, email: "ada@example.test" });
  await second.confirmed;
  using again = await api.authenticate((await second.attempt.receive())!) as unknown as RpcStub<AuthenticatedApi>;
  expect(await again.whoami()).toMatchObject({ id: "ada@example.test" });

  // It is a sign-in method only: not offered as a connector, and refusing a connect.
  expect((await session.listGatekeeperVendors()).map(({ id }) => id)).not.toContain(CLERK_VENDOR_ID);
  await expect(session.connectAccount(CLERK_VENDOR_ID)).rejects.toThrow(/no account to connect/);
});

it("signs nobody in on an email Clerk has not verified", async () => {
  using api = connect(harness.url);
  const { attempt, confirmed } = await signInAs(
    api, { sub: "user_eve", email: "eve@example.test", email_verified: false });
  const reason = "This account has no verified email, so it can't be used to sign in.";
  await expect(confirmed).rejects.toThrow(reason);
  await expect(attempt.receive()).rejects.toThrow("This sign-in attempt has expired. Please try again.");
});
