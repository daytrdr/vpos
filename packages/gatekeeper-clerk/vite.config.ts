// Vite+ per-package settings. `test` runs two vitest projects -- pure logic in Node, the sign-in
// flow in workerd -- kept as separate commands so one can replay from the task cache while the
// other reruns. Tasks and scripts cannot share a name, so package.json declares neither name.
import { TESTS_WITH_TIMEOUT_ENV, withTestTimeout, withVitestTask } from "@gadgets/scripts/vitest-task";

export default withVitestTask({
  run: {
    tasks: {
      // A pure typecheck: the root tsconfig sets `noEmit`, so automatic tracking sees only sources.
      build: { command: "tsc" },
      /**
       * The validated entrypoint `@gadgets/integration-tests` boots this gatekeeper from, built
       * before its test files start; see gatekeeper-github's task of the same name.
       */
      "build:integration-worker": {
        command: withTestTimeout("capnweb-validate build --out .wrangler/validate"),
        cache: {
          env: TESTS_WITH_TIMEOUT_ENV,
          input: [{ auto: true }, { pattern: "!**/.wrangler/**", base: "workspace" }],
          output: [".wrangler/validate/**"],
        },
      },
    },
  },
}, ["vitest run", "vitest run -c vitest.worker.config.ts"]);
