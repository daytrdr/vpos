/**
 * Vite+ per-package settings. The Worker has no tests of its own: `@gadgets/integration-tests`
 * boots it beside the Workshop (`workshop-opencode-harness.test.ts`), so `build` is its type check.
 */
export default {
  run: {
    tasks: {
      build: { command: 'tsc' },
    },
  },
}
