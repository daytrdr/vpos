import {
  OBSERVABILITY, defineGadgetsWorker,
  type DurableObjectMigration, type WranglerExtras,
} from "@gadgets/scripts/worker-config";

export default defineGadgetsWorker({
  name: "opencode-harness",
  entrypoint: "src/index.ts",
  // OpenCode is written for Node: its Effect platform layer imports `node:*` modules.
  compatibilityFlags: ["nodejs_compat"],
  // The Workshop binds the OpenCodeHarness namespace as OPENCODE_HARNESS (its cloudflare.config.ts);
  // this Worker binds nothing.
  // Traced like the Workshop, so a turn's spans include this side of its RPC and storage calls.
  observability: { ...OBSERVABILITY, traces: { enabled: true, headSamplingRate: 0.5 } },
});

export const wrangler = {
  // OpenCode is imported lazily (see src/index.ts), and a module esbuild wraps for that reads
  // `import.meta.url` as undefined, which @effect/platform-node passes to createRequire() as it
  // loads. Nothing else in the Worker reads it.
  define: { "import.meta.url": JSON.stringify("file:///index.js") },
  // OpenCode is nearly all of the bundle, and a Durable Object's isolate keeps its source in
  // memory, so it is minified. Wrangler keeps function and class names (`keep_names`), so stack
  // traces still name them.
  minify: true,
} satisfies WranglerExtras;

export const migrations: DurableObjectMigration[] = [
  // A chat turn's OpenCode host (src/index.ts), one per chat, wiped around each pass.
  { tag: "v1", new_sqlite_classes: ["OpenCodeHarness"] },
];
