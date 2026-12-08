// How a run moves through the graph. Pure over a `RunState` and an `EngineHost`: the server
// supplies what a step does and where a run is kept, and this module decides which step is next,
// what its expressions can read, and what each outcome does to the run.
//
// A run visits each node it can reach from its trigger once, one at a time, in `runOrder`. A node
// runs when at least one connection into it is live: its source finished and chose the port the
// connection leaves from. A node with no live connection is skipped, and so is everything only it
// leads to. A step that fails ends the run, unless the node is set to continue on error. A step
// that has to wait (for a person, for an agent) parks the run until `resume`.

import type { Graph, JsonValue, Run, StepCheck, StepState, StepWait, Workflow, WorkflowNode } from "./protocol.ts";
import { type FieldType, fieldApplies, kindSpec, passed, retryPlan, runOrder } from "./graph.ts";
import { evaluate, referencedNames, renderJson, renderTemplate, type Scope } from "./expr.ts";
import { isImageBlock, spendImage } from "./assets.ts";
import { BASE64_SUFFIX, isImageDataUrl } from "./images.ts";

/** The longest output a step may hand on, as JSON text. */
export const MAX_OUTPUT_CHARS = 256_000;
/**
 * How much output all of a run's steps may keep between them, as JSON text: `getRun` answers with
 * it in one reply. A step starts only while there is room left for the most it may hand on, so
 * that no step does its work and then finds its output cannot be kept.
 */
export const MAX_RUN_OUTPUT_CHARS = 4_000_000;
/** How much of a step's input and output a run's summary carries, at most. */
export const PREVIEW_CHARS = 2_000;
/**
 * How much of their inputs and outputs all of a run's steps carry in its summary between them. The
 * history lists every kept run's summary in one reply, so a run of many steps carries less of each.
 */
export const SUMMARY_CHARS = 50_000;

/** The kinds of step that act outside the workflow: on a connection, through an agent, in custom code. */
const ACTING_KINDS = new Set(["call", "agent", "code"]);

/** How many forgotten steps that acted a run remembers (`Run.acted`): the most recent. */
const MAX_ACTED = 20;

/** What running a step came to: its output (and the port it chose), or what it now waits for. */
export type StepOutcome =
  | { output: unknown; port?: string; input?: unknown }
  | { wait: StepWait; input?: unknown };

/**
 * A run with what driving it needs: the graph it executes (the workflow as it started, or as its
 * last retry took it up) and each finished step's output.
 */
export interface RunState {
  run: Run;
  graph: Graph;
  outputs: Record<string, JsonValue>;
  /** The steps whose output the host has not kept yet. */
  unsaved: Set<string>;
}

/** What the engine asks of whoever drives it. */
export interface EngineHost {
  /** Runs one step. A rejection fails the step with the error's message. */
  execute(node: WorkflowNode, scope: Scope, run: Run): Promise<StepOutcome>;
  /**
   * Keeps the run as it now stands together with the outputs of its `unsaved` steps, in one write,
   * so that an output is never kept without the status that says its step finished; then empties
   * `unsaved` and tells whoever watches.
   */
  save(state: RunState): Promise<void>;
  /** Whether someone asked for the run to stop. */
  cancelled(runId: string): boolean;
  now(): number;
}

/* ── Values ─────────────────────────────────────────────────────────────── */

const MAX_DEPTH = 32;

/** Thrown by `toJson` for a value longer than it was allowed to be. */
export class TooLarge extends Error {
  constructor() {
    super("The value is too large to keep.");
  }
}

/** `record[key]` when the record itself holds it: a step may be named like something every object inherits. */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * `value` as JSON, whatever it is: a step may return anything, and what the next step reads must
 * survive storage. A date becomes its ISO text, bytes a note of their length, and what JSON cannot
 * hold at all (a function, a remote object) a short placeholder. With a `limit`, throws `TooLarge`
 * as soon as the value is seen to be longer than that as JSON text, before copying the rest.
 *
 * With `images`, an image (see ./assets.ts) is kept as it is and counts against that budget instead,
 * as the reference the server keeps it under will count against `limit` (see `liftImages`); one too
 * large, or too many, throws an error saying so.
 */
export function toJson(value: unknown, limit = Infinity, images?: { left: number }): JsonValue {
  return convert(value, 0, new Set(), { left: limit }, images);
}

/** What an image's asset reference takes of a budget, as JSON text: the reference and its quotes. */
const REF_CHARS = 40;

function convert(value: unknown, depth: number, seen: Set<object>, budget: { left: number }, images?: { left: number }): JsonValue {
  // Never more than the value's length as JSON text: escapes only add to it.
  const spend = (chars: number) => {
    budget.left -= chars;
    if (budget.left < 0) throw new TooLarge();
  };
  // `chars` is the image's length as a data URL, which a block's data is the end of.
  const image = (text: string, chars = text.length) => (spendImage(chars, images!), spend(REF_CHARS), text);
  if (value === null || value === undefined) return spend(4), null;
  switch (typeof value) {
    case "string":
      if (images && isImageDataUrl(value)) return image(value);
      return spend(value.length + 2), value;
    case "boolean":
      return spend(4), value;
    case "number":
      return spend(1), Number.isFinite(value) ? value : null;
    case "bigint":
      return spend(1), value.toString();
    case "function":
      return "[remote object]";
    case "symbol":
      return null;
  }
  const object = value as object;
  if (object instanceof Date) return Number.isNaN(object.getTime()) ? null : object.toISOString();
  if (object instanceof Error) return { error: object.message };
  if (object instanceof ArrayBuffer) return `[${object.byteLength} bytes]`;
  if (ArrayBuffer.isView(object)) return `[${object.byteLength} bytes]`;
  if (depth >= MAX_DEPTH) return "[nested too deeply]";
  if (seen.has(object)) return "[repeats an outer value]";
  seen.add(object);
  spend(2);
  const item = (each: unknown) => (spend(1), convert(each, depth + 1, seen, budget, images));
  const entry = (key: unknown, each: unknown): [string, JsonValue] => (spend(String(key).length + 3), [String(key), item(each)]);
  // An image block's data is its image, kept whole beside the rest of the block. Lifted, the block
  // holds the base64 reference as its `data` and the reference as its `image` (see liftImages).
  const block = images !== undefined && isImageBlock(object) ? `data:${object.mimeType};base64,`.length : 0;
  if (block) spend(BASE64_SUFFIX.length + `"image":`.length + 1 + REF_CHARS);
  try {
    if (Array.isArray(object)) return object.map(item);
    if (object instanceof Set) return Array.from(object, item);
    // fromEntries defines own properties, so a "__proto__" key stays a key.
    if (object instanceof Map) return Object.fromEntries(Array.from(object, ([key, each]) => entry(key, each)));
    return Object.fromEntries(
      Object.entries(object)
        .filter(([, each]) => each !== undefined)
        .map(([key, each]) => (block && key === "data" ? (spend(key.length + 3), [key, image(each as string, block + (each as string).length)]) : entry(key, each))),
    );
  } finally {
    seen.delete(object);
  }
}

/** `value` as JSON with its length as JSON text, or null when it is longer than a step may hand on. */
export function handOn(value: unknown): { output: JsonValue; size: number } | null {
  try {
    const output = toJson(value, MAX_OUTPUT_CHARS);
    const size = JSON.stringify(output).length;
    return size > MAX_OUTPUT_CHARS ? null : { output, size };
  } catch (error) {
    if (error instanceof TooLarge) return null;
    throw error;
  }
}

/** `value` as the JSON text a run's summary shows, cut to `limit` characters. */
export function preview(value: JsonValue, limit = PREVIEW_CHARS): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

/** How long one preview may be in a run of `graph`: a share of SUMMARY_CHARS, between 100 characters and PREVIEW_CHARS. */
export function previewChars(graph: Graph): number {
  return Math.max(100, Math.min(PREVIEW_CHARS, Math.floor(SUMMARY_CHARS / (2 * Math.max(1, graph.nodes.length)))));
}

/** What a thrown value says went wrong, cut to `limit` characters. */
export function errorMessage(error: unknown, limit = 2_000): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, limit) || "The step failed.";
}

/* ── Starting and reading a run ─────────────────────────────────────────── */

/**
 * A run of `graph` from `trigger`, whose output is `input`: started, with nothing run yet and
 * nothing kept. Throws when the input is too large to start a run with.
 */
export function startRun(graph: Graph, trigger: string, input: unknown, revision: number, id: string, now: number): RunState {
  const kept = handOn(input);
  if (!kept) throw new Error(`The run's input is too large: a run may start with ${MAX_OUTPUT_CHARS / 1000} KB.`);
  const { output, size } = kept;
  return {
    run: {
      id,
      trigger,
      status: "running",
      startedAt: now,
      revision,
      steps: { [trigger]: { status: "succeeded", startedAt: now, finishedAt: now, output: preview(output, previewChars(graph)), size } },
    },
    graph,
    outputs: { [trigger]: output },
    unsaved: new Set([trigger]),
  };
}

/**
 * What a step's expressions can read: `trigger` (the trigger's output), `run`, and every step of
 * `graph` (the run's own unless another is given) by name -- its output, or null when it has not
 * produced one. With `step`, as that step reads them when it runs: only the steps `graph` runs
 * from the run's trigger before `step` are read, and every other name reads as null -- all of
 * them when `graph` does not run `step` from the trigger -- while `trigger` is the run's input.
 */
export function scopeFor(state: RunState, step?: string, graph: Graph = state.graph): Scope {
  const before = step === undefined ? null : stepsBefore(state, step, graph);
  const scope: Scope = {};
  for (const node of graph.nodes) scope[node.id] = before && !before.includes(node.id) ? null : own(state.outputs, node.id) ?? null;
  scope.trigger = own(state.outputs, state.run.trigger) ?? null;
  scope.run = { id: state.run.id, startedAt: new Date(state.run.startedAt).toISOString() };
  return scope;
}

/** The steps `graph` runs from `state`'s trigger before `step`, in order: none when it does not run `step`. */
function stepsBefore(state: RunState, step: string, graph: Graph): string[] {
  const order = runOrder(graph, state.run.trigger);
  return order.slice(0, Math.max(0, order.indexOf(step)));
}

/** Whether a connection into `node` is live, so the node runs rather than being skipped. */
function isLive(state: RunState, node: WorkflowNode): boolean {
  if (node.id === state.run.trigger) return true;
  const byId = new Map(state.graph.nodes.map((each) => [each.id, each]));
  return state.graph.edges.some((edge) => {
    if (edge.to !== node.id) return false;
    const step = own(state.run.steps, edge.from);
    const source = byId.get(edge.from);
    if (!source || !passed(step)) return false;
    return (step.port ?? kindSpec(source.kind).ports[0].id) === edge.port;
  });
}

/* ── Driving ────────────────────────────────────────────────────────────── */

function finish(state: RunState, status: Run["status"], now: number, error?: string): void {
  state.run.status = status;
  state.run.finishedAt = now;
  if (error === undefined) delete state.run.error;
  else state.run.error = error;
}

/** Notes `output` as `node`'s, for the next save to keep with the step's state. */
function keep(state: RunState, node: WorkflowNode, output: JsonValue, size: number): void {
  const step = state.run.steps[node.id];
  state.outputs[node.id] = output;
  state.unsaved.add(node.id);
  step.output = preview(output, previewChars(state.graph));
  step.size = size;
}

/**
 * Whether the run has room for one more step's output, however large that turns out to be. Asked
 * before a step starts: a step refused here did nothing, so a retry cannot do its work twice.
 */
function hasRoom(state: RunState): boolean {
  const kept = Object.values(state.run.steps).reduce((sum, each) => sum + (each.size ?? 0), 0);
  return kept + MAX_OUTPUT_CHARS <= MAX_RUN_OUTPUT_CHARS;
}

/** Records that `node`'s step finished with `value`. Throws when the output is too large to keep. */
function succeed(state: RunState, host: EngineHost, node: WorkflowNode, value: unknown, port: string | undefined): void {
  const kept = handOn(value);
  if (!kept) {
    throw new Error(`Its output is too large to pass on: a step may hand on ${MAX_OUTPUT_CHARS / 1000} KB. Narrow it down in the step itself, or in a custom step. The step itself ran, and a retry runs it again.`);
  }
  keep(state, node, kept.output, kept.size);
  const step = state.run.steps[node.id];
  step.status = "succeeded";
  step.finishedAt = host.now();
  delete step.wait;
  delete step.error;
  if (port === undefined) delete step.port;
  else step.port = port;
}

/**
 * Records that `node`'s step failed. Returns whether the run carries on past it: when the node is
 * set to continue on error, unless `final` (the failure is the run's, not the step's own).
 */
function fail(state: RunState, host: EngineHost, node: WorkflowNode, error: unknown, final = false): boolean {
  const step = state.run.steps[node.id];
  // Many steps may each fail and carry on, so a step's error is cut with the previews.
  const message = errorMessage(error, Math.max(200, previewChars(state.graph)));
  step.status = "failed";
  step.finishedAt = host.now();
  step.error = message;
  delete step.wait;
  if (!node.continueOnError || final) return false;
  const output: JsonValue = { error: message };
  keep(state, node, output, JSON.stringify(output).length);
  step.continued = true;
  // A branching step that failed takes its last port: the "no" of a condition or an approval.
  const ports = kindSpec(node.kind).ports;
  if (ports.length > 1) step.port = ports[ports.length - 1].id;
  return true;
}

/**
 * Runs `state`'s run from where it stands until it finishes or has to wait. Returns once the run
 * is no longer `running`; every change on the way is saved through the host. Nothing is awaited
 * between a step finishing and the next save, so that save keeps the step's output and its state
 * together.
 */
export async function advance(state: RunState, host: EngineHost): Promise<void> {
  const { run, graph } = state;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const order = runOrder(graph, run.trigger);

  while (run.status === "running") {
    if (host.cancelled(run.id)) {
      finish(state, "cancelled", host.now());
      break;
    }
    const nextId = order.find((id) => (own(run.steps, id)?.status ?? "pending") === "pending");
    if (nextId === undefined) {
      finish(state, "succeeded", host.now());
      break;
    }
    const node = byId.get(nextId)!;
    if (!isLive(state, node)) {
      run.steps[nextId] = { status: "skipped" };
      continue;
    }

    const room = hasRoom(state);
    const step: StepState = { status: "running", startedAt: host.now() };
    run.steps[nextId] = step;
    // Its steps say it began now, and say it again of an attempt that forgets it (prepareRetry):
    // so they do of a step that acts, and of no other kind.
    if (ACTING_KINDS.has(node.kind) && run.acted?.some((each) => each.id === nextId)) {
      run.acted = run.acted.filter((each) => each.id !== nextId);
      if (!run.acted.length) delete run.acted;
    }

    let outcome: StepOutcome | undefined;
    let failure: unknown;
    if (room) {
      await host.save(state);
      try {
        outcome = await host.execute(node, scopeFor(state), run);
      } catch (error) {
        failure = error ?? new Error("The step failed.");
      }
    } else {
      failure = new Error(`The steps before this one have handed on nearly all a run may keep (${MAX_RUN_OUTPUT_CHARS / 1_000_000} MB between them), so it was not started. Have the earlier steps hand on less.`);
    }
    if (outcome?.input !== undefined) step.input = preview(toJson(outcome.input), previewChars(graph));
    if (outcome && "wait" in outcome) {
      // Asked to stop meanwhile: the run will not be there for the answer.
      if (host.cancelled(run.id)) {
        step.status = "skipped";
        step.finishedAt = host.now();
        finish(state, "cancelled", host.now());
        break;
      }
      step.status = "waiting";
      step.wait = outcome.wait;
      run.status = "waiting";
      break;
    }
    if (outcome) {
      try {
        succeed(state, host, node, outcome.output, outcome.port);
      } catch (error) {
        failure = error;
      }
    }
    // Out of room, the run ends here whatever the step is set to: carrying on would keep the
    // step's error as one more output, and refuse every step after it the same way.
    if (failure !== undefined && !fail(state, host, node, failure, !room)) {
      finish(state, "failed", host.now(), `${node.title}: ${step.error}`);
    }
    // A step that ran while the run was asked to stop keeps what it did -- a retry must not do
    // it twice -- and the check at the top of the loop stops the run before the next one.
  }
  await host.save(state);
}

/**
 * Settles the step a waiting run waits on -- with `outcome`, or as failed when `error` is given --
 * and runs on from there. Throws when the run is not waiting on that step.
 */
export async function resume(state: RunState, host: EngineHost, nodeId: string, outcome: { output: unknown; port?: string } | { error: unknown }): Promise<void> {
  const { run } = state;
  const step = own(run.steps, nodeId);
  const node = state.graph.nodes.find((each) => each.id === nodeId);
  if (run.status !== "waiting" || !node || step?.status !== "waiting") {
    throw new Error("That run is not waiting on that step.");
  }
  run.status = "running";
  let failure: unknown = "error" in outcome ? outcome.error ?? new Error("The step failed.") : undefined;
  if (!("error" in outcome)) {
    try {
      succeed(state, host, node, outcome.output, outcome.port);
    } catch (error) {
      failure = error;
    }
  }
  if (failure !== undefined && !fail(state, host, node, failure)) {
    finish(state, "failed", host.now(), `${node.title}: ${step.error}`);
  }
  await advance(state, host);
}

/**
 * Makes a finished run ready to carry on in `graph`, the workflow at `revision`, as `retryPlan`
 * decided: the steps in `keep` keep their state and output, and every other step is forgotten, for
 * `advance` to run again or skip anew. A forgotten step of a kind that acts outside the workflow,
 * which had begun (in any state but a branch's skip, as `rerunOnRetry` has it), is remembered in
 * `Run.acted` (the most recent MAX_ACTED), by the name and title it had in the graph the run was
 * executing, whose kind is judged there too. Returns the forgotten steps that had kept an output,
 * which is no longer the run's.
 */
export function prepareRetry(state: RunState, keep: Iterable<string>, graph: Graph, revision: number): string[] {
  const { run } = state;
  if (run.status === "running" || run.status === "waiting") throw new Error("Only a finished run can be retried.");
  const kept = new Set(keep);
  const dropped = Object.keys(run.steps).filter((id) => !kept.has(id) && run.steps[id].output !== undefined);
  const acted = state.graph.nodes.filter((node) => {
    const step = own(run.steps, node.id);
    const begun = !!step && step.status !== "pending" && (step.status !== "skipped" || step.finishedAt !== undefined);
    return ACTING_KINDS.has(node.kind) && begun && !kept.has(node.id);
  });
  if (acted.length) {
    const forgotten = new Set(acted.map((node) => node.id));
    const remembered = [...(run.acted ?? []).filter((each) => !forgotten.has(each.id)), ...acted.map((node) => ({ id: node.id, title: node.title || node.id }))];
    run.acted = remembered.slice(-MAX_ACTED);
  }
  run.steps = Object.fromEntries(Object.entries(run.steps).filter(([id]) => kept.has(id)));
  for (const id of Object.keys(state.outputs)) {
    if (kept.has(id)) continue;
    delete state.outputs[id];
    state.unsaved.delete(id);
  }
  state.graph = graph;
  run.revision = revision;
  run.retries = (run.retries ?? 0) + 1;
  run.status = "running";
  delete run.finishedAt;
  delete run.error;
  return dropped;
}

/**
 * Step `node` of `now`, the workflow as it stands, checked against what `state`'s run kept, as
 * `StepCheck` says, as a retry of the run in `now` (`retryPlan`) would have it read them: of the
 * steps `now` runs before it, one the retry keeps reads as its output, and one it runs again as
 * the run's output of it, which may differ by then -- `stale` names those the settings read (a
 * `code` step, whose code may read any, every one); any other step, one the retry does not reach
 * or a kept branch is sure to skip, reads as null. When the run cannot be retried so (it is still
 * going, or its trigger was replaced), every step `now` runs before it reads as its output, and
 * nothing is stale. Nothing runs.
 */
export function checkStepIn(state: RunState, node: WorkflowNode, now: Workflow): StepCheck {
  const scope = scopeFor(state, node.id, now);
  const plan = retryPlan(state.run, state.graph, now);
  if ("refused" in plan) return { ...checkSettings(node, scope), stale: [] };
  const keep = new Set(plan.keep);
  const rerun = new Set(plan.rerun);
  const before = stepsBefore(state, node.id, now);
  for (const id of before) if (!keep.has(id) && !rerun.has(id)) scope[id] = null;
  const read = new Set<string>();
  for (const field of kindSpec(node.kind).fields) {
    if (!fieldApplies(field, node.config) || (field.type !== "template" && field.type !== "json" && field.type !== "expression")) continue;
    for (const name of referencedNames(String(node.config[field.key] ?? field.default), field.type === "expression", field.type === "json")) read.add(name);
  }
  const stale = before.filter((id) => (node.kind === "code" || read.has(id)) && own(state.outputs, id) !== undefined && rerun.has(id));
  return { ...checkSettings(node, scope), stale };
}

/**
 * `node`'s settings as a step reads them in `scope`, by key, without running anything: a template
 * as its text, a `json` setting and an expression as their values, plain JSON as its value, and any
 * other setting as it is. A setting that cannot be worked out is left out, its error a problem.
 */
export function checkSettings(node: WorkflowNode, scope: Scope): Omit<StepCheck, "stale"> {
  const check: Omit<StepCheck, "stale"> = { settings: {}, problems: [] };
  for (const field of kindSpec(node.kind).fields) {
    if (!fieldApplies(field, node.config)) continue;
    // A workflow kept before a setting was added has none: it reads as the setting's default.
    const value = node.config[field.key] ?? field.default;
    try {
      check.settings[field.key] = settingValue(field.type, value, scope);
    } catch (error) {
      check.problems.push({ node: node.id, field: field.key, problem: errorMessage(error) });
    }
  }
  return check;
}

function settingValue(type: FieldType, value: string | number | boolean, scope: Scope): JsonValue {
  const text = String(value);
  switch (type) {
    case "template":
      return renderTemplate(text, scope);
    case "json":
      return renderJson(text, scope);
    case "expression":
      if (!text.trim()) throw new Error("The expression is empty.");
      return evaluate(text, scope);
    case "data":
      // As a run started by hand reads a trigger's test input: empty is {}.
      return text.trim() ? (JSON.parse(text) as JsonValue) : {};
    default:
      return value;
  }
}

/**
 * Stops a run nothing is driving: one that waits, or one whose driver is gone. The step it stood
 * at is marked as not done, with `reason` when it was running.
 */
export function halt(state: RunState, status: "cancelled" | "failed", now: number, reason?: string): void {
  for (const step of Object.values(state.run.steps)) {
    if (step.status !== "running" && step.status !== "waiting") continue;
    delete step.wait;
    step.finishedAt = now;
    if (status === "failed") {
      step.status = "failed";
      step.error = reason ?? "The step did not finish.";
    } else {
      step.status = "skipped";
    }
  }
  finish(state, status, now, status === "failed" ? reason : undefined);
}
