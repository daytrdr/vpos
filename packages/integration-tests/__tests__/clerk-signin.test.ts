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
 * A sign-in as far as the page it lands on: the tab follows the link to Clerk, where the user signs
 * in as `user`, and comes back to the handoff page with a ticket.
 * @returns The flow's ticket and nonce, and the attempt a native app would poll.
 */
async function signInAs(api: RpcStub<PublicApi>, user: ClerkUser) {
  const { url, nonce, attempt } = await api.startGatekeeperLogin(CLERK_VENDOR_ID);
  const begun = await harness.fetchWorker(CLERK_WORKER, url, { redirect: "manual" });
  if (begun.status !== 302) throw new Error(`The sign-in link answered ${begun.status}`);
  const page = await harness.fetchWorker(CLERK_WORKER, clerk.authorize(begun.headers.get("Location")!, user));
  expect(page.status).toBe(200);
  const ticket = /var ticket = (".*?");\n/.exec(await page.text());
  if (!ticket) throw new Error("The handoff page carried no ticket");
  return { attempt, nonce, ticket: JSON.parse(ticket[1]!) as string };
}

it("offers Clerk on the login page", async () => {
  using api = connect(harness.url);
  expect((await api.getServerConfig()).authVendors).toEqual([
    expect.objectContaining({
      vendorId: CLERK_VENDOR_ID, displayName: "Clerk", accountUrl: "https://accounts.example.test/user",
    }),
  ]);
});

it("signs a user in as the email Clerk verified, and back in to the same account", async () => {
  using api = connect(harness.url);
  const ada: ClerkUser = { sub: "user_ada", email: "Ada@Example.test", email_verified: true };

  // A browser's tab redeems the ticket with its nonce for the session, once.
  const first = await signInAs(api, ada);
  const token = await api.redeemLogin(first.ticket, first.nonce);
  expect(token).toMatch(/^ada@example\.test:/);
  using session = await api.authenticate(token) as unknown as RpcStub<AuthenticatedApi>;
  expect(await session.whoami()).toMatchObject({ type: "user", id: "ada@example.test" });
  const expired = "This sign-in attempt has expired. Please try again.";
  await expect(api.redeemLogin(first.ticket, first.nonce)).rejects.toThrow(expired);
  await expect(first.attempt.receive()).rejects.toThrow(expired);

  // A second sign-in, however Clerk spells the address, is the same account. This one as a native
  // app runs it: it confirms the ticket and its attempt releases the token.
  const second = await signInAs(api, { ...ada, email: "ada@example.test" });
  await api.confirmLogin(second.ticket, second.nonce);
  using again = await api.authenticate((await second.attempt.receive())!) as unknown as RpcStub<AuthenticatedApi>;
  expect(await again.whoami()).toMatchObject({ id: "ada@example.test" });

  // Neither secret redeems with another flow's: a ticket is good only with the nonce of the tab
  // that started its flow.
  const third = await signInAs(api, ada);
  const other = await signInAs(api, ada);
  await expect(api.redeemLogin(third.ticket, other.nonce)).rejects.toThrow(expired);
  await expect(api.redeemLogin(third.ticket, "not-a-nonce")).rejects.toThrow(expired);
  expect(await api.redeemLogin(third.ticket, third.nonce)).toMatch(/^ada@example\.test:/);

  // It is a sign-in method only: not offered as a connector, and refusing a connect.
  expect((await session.listGatekeeperVendors()).map(({ id }) => id)).not.toContain(CLERK_VENDOR_ID);
  await expect(session.connectAccount(CLERK_VENDOR_ID)).rejects.toThrow(/no account to connect/);
});

it("signs nobody in on an email Clerk has not verified", async () => {
  using api = connect(harness.url);
  const { attempt, nonce, ticket } = await signInAs(
    api, { sub: "user_eve", email: "eve@example.test", email_verified: false });
  const reason = "This account has no verified email, so it can't be used to sign in.";
  await expect(api.redeemLogin(ticket, nonce)).rejects.toThrow(reason);
  await expect(attempt.receive()).rejects.toThrow("This sign-in attempt has expired. Please try again.");
});
