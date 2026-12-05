/// <reference types="@cloudflare/vitest-plugin/types" />

// Types for the workerd suite's environment. The pool types `env` as `Cloudflare.Env`, so the
// test-only bindings, declared in `vitest.worker.config.ts` rather than `wrangler.jsonc`, are added
// by augmenting it.

import type { TestWorkshop } from "./workerd/worker.js";
import type { SignInAttempt } from "../src/clerk.js";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_WORKSHOP: DurableObjectNamespace<TestWorkshop>;
      SIGN_IN_ATTEMPT: DurableObjectNamespace<SignInAttempt>;
    }
  }
}
