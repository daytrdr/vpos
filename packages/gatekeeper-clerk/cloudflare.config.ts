import {
  CAPNWEB_VALIDATE_BUILD, OBSERVABILITY, defineGadgetsWorker,
  type DurableObjectMigration, type WranglerExtras,
} from "@gadgets/scripts/worker-config";

/**
 * No `vars`: the OAuth application is the `CLIENT_ID` and `CLIENT_SECRET` secrets, and the Clerk
 * instance it belongs to is the `CLERK_FRONTEND_API_URL` variable, each set per deployment. A
 * deployment may also set `CLERK_ACCOUNT_URL`, the page users manage their Clerk account on, which
 * defaults to the instance's Account Portal.
 */
export default defineGadgetsWorker({
  name: "gatekeeper-clerk",
  entrypoint: ".wrangler/validate/src/clerk.ts",
  compatibilityFlags: ["allow_irrevocable_stub_storage", "nodejs_als"],
  observability: OBSERVABILITY,
});

export const wrangler = { build: CAPNWEB_VALIDATE_BUILD } satisfies WranglerExtras;

export const migrations: DurableObjectMigration[] = [
  { tag: "v0", new_sqlite_classes: ["SignInAttempt"] },
];
