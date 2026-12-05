import { cloudflareTest } from "@cloudflare/vitest-plugin";
import capnwebValidate from "capnweb-validate/vite";
import { defineConfig } from "vitest/config";
import deployed from "./cloudflare.config.ts";

const { compatibilityDate, compatibilityFlags } = deployed.worker;

/**
 * The workerd project: the Worker's HTTP routes and the `SignInAttempt` Durable Object, against a
 * fake Clerk. The `@validateRpc()` decorators are applied in-memory by the capnweb-validate plugin,
 * since `.wrangler/validate` is not built for tests.
 */
export default defineConfig({
  plugins: [
    capnwebValidate(),
    cloudflareTest({
      main: "./__tests__/workerd/worker.ts",
      miniflare: {
        compatibilityDate,
        compatibilityFlags,
        durableObjects: {
          SIGN_IN_ATTEMPT: { className: "SignInAttempt", useSQLite: true },
          TEST_WORKSHOP: { className: "TestWorkshop", useSQLite: true },
        },
        bindings: {
          CLIENT_ID: "test-client-id",
          CLIENT_SECRET: "test-client-secret",
          CLERK_FRONTEND_API_URL: "https://clerk.example.test",
          BASE_URL: "http://localhost:8787/gatekeeper/clerk",
        },
      },
    }),
  ],
  test: {
    include: ["__tests__/workerd/*.test.ts"],
    // Asserts the pool actually started, rather than trusting a green run to mean workerd.
    setupFiles: ["@gadgets/scripts/assert-workerd"],
  },
});
