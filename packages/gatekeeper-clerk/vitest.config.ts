import { defineConfig } from "vitest/config";

/** The pure-logic suites, which are far cheaper in Node. The sign-in flow uses the sibling config. */
export default defineConfig({
  test: {
    include: ["__tests__/*.test.ts"],
    environment: "node",
  },
});
