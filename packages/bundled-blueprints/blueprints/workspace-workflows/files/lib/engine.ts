// How a run moves through the graph. Pure over a `RunState` and an `EngineHost`: the server
// supplies what a step does and where a run is kept, and this module decides which step is next,
// what its expressions can read, and what each outcome does to the run.
//
// A run visits each node it can reach from its trigger once, one at a time, in `runOrder`. A node
// runs when at least one connection into it is live: its source finished and chose the port the
// connection leaves from. A node with no live connection is skipped, and so is everything only it
// leads to. A step that fails ends the run, unless the node is set to continue on error. A step
// that has to wait (for a person, for an agent) parks the run until `resume`.

import type { Graph, JsonValue, Run, StepState, StepWait, WorkflowNode } from "./protocol.ts";
import { kindSpec, runOrder } from "./graph.ts";
import type { Scope } from "./expr.ts";

/** The longest output a step may hand on, as JSON text. */
export const MAX_OUTPUT_CHARS = 256_000;
/** How much of a step's input and output a run's summary carries. */
export const PREVIEW_CHARS = 2_000;

/** What running a step came to: its output (and the port it chose), or what it now waits for. */
export type StepOutcome =
  | { output: unknown; port?: string; input?: unknown }
  | { wait: StepWait; input?: unknown };

/** A run with what driving it needs: the graph it executes and each finished step's output. */
export interface RunState {
  run: Run;
  graph: Graph;
  outputs: Record<string, JsonValue>;
}

/** What the engine asks of whoever drives it. */
export interface EngineHost {
  /** Runs one step. A rejection fails the step with the error's message. */
  execute(node: WorkflowNode, scope: Scope, run: Run): Promise<StepOutcome>;
  /** Keeps the run as it now stands, and tells whoever watches. */
  save(state: RunState): Promise<void>;
  /** Keeps one step's output. Called before the `save` that reports the step finished. */
  saveOutput(state: RunState, nodeId: string, output: JsonValue): Promise<void>;
  /** Whether someone asked for the run to stop. */
  cancelled(runId: string): boolean;
  now(): number;
}

/* ── Values ─────────────────────────────────────────────────────────────── */

const MAX_DEPTH = 32;

/**
 * `value` as JSON, whatever it is: a step may return anything, and what the next step reads must
 * survive storage. A date becomes its ISO text, bytes a note of their length, and what JSON cannot
 * hold at all (a function, a remote object) a short placeholder.
 */
export function toJson(value: unknown, depth = 0, seen: Set<object> = new Set()): JsonValue {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : null;
    case "bigint":
      return value.toString();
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
  try {
    if (Array.isArray(object)) return object.map((item) => toJson(item, depth + 1, seen));
    if (object instanceof Map) {
      return Object.fromEntries(Array.from(object, ([key, item]) => [String(key), toJson(item, depth + 1, seen)]));
    }
    if (object instanceof Set) return Array.from(object, (item) => toJson(item, depth + 1, seen));
    const result: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(object)) {
      if (item !== undefined) result[key] = toJson(item, depth + 1, seen);
    }
    return result;
  } finally {
    seen.delete(object);
  }
}

/** `value` as the JSON text a run's summary shows, cut to a preview's length. */
export function preview(value: JsonValue): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > PREVIEW_CHARS ? text.slice(0, PREVIEW_CHARS) + "…" : text;
}

/** What a thrown value says went wrong. */
export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 2_000) || "The step failed.";
}

/* ── Starting and reading a run ─────────────────────────────────────────── */

/** A run of `graph` from `trigger`, whose output is `input`: started, with nothing run yet. */
export function startRun(graph: Graph, trigger: string, input: unknown, revision: number, id: string, now: number): RunState {
  const output = toJson(input);
  return {
    run: {
      id,
      trigger,
      status: "running",
      startedAt: now,
      revision,
      steps: { [trigger]: { status: "succeeded", startedAt: now, finishedAt: now, output: preview(output) } },
    },
    graph,
    outputs: { [trigger]: output },
  };
}

/**
 * What a step's expressions can read: `trigger` (the trigger's output), `run`, and every step by
 * name -- its output, or null when it has not produced one.
 */
export function scopeFor(state: RunState): Scope {
  const scope: Scope = {};
  for (const node of state.graph.nodes) scope[node.id] = state.outputs[node.id] ?? null;
  scope.trigger = state.outputs[state.run.trigger] ?? null;
  scope.run = { id: state.run.id, startedAt: new Date(state.run.startedAt).toISOString() };
  return scope;
}

/** Whether `step` finished in a way the run carries on from. */
function passed(step: StepState | undefined): step is StepState {
  return !!step && (step.status === "succeeded" || (step.status === "failed" && step.continued === true));
}

/** Whether a connection into `node` is live, so the node runs rather than being skipped. */
function isLive(state: RunState, node: WorkflowNode): boolean {
  if (node.id === state.run.trigger) return true;
  const byId = new Map(state.graph.nodes.map((each) => [each.id, each]));
  return state.graph.edges.some((edge) => {
    if (edge.to !== node.id) return false;
    const step = state.run.steps[edge.from];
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

/** Records that `node`'s step finished with `output`. Throws when the output is too large to keep. */
async function succeed(state: RunState, host: EngineHost, node: WorkflowNode, value: unknown, port: string | undefined): Promise<void> {
  const output = toJson(value);
  const size = JSON.stringify(output).length;
  if (size > MAX_OUTPUT_CHARS) {
    throw new Error(`Its output is too large to pass on: ${Math.round(size / 1000)} KB, and a step may hand on ${MAX_OUTPUT_CHARS / 1000} KB. Narrow it down in the step itself, or in a custom step.`);
  }
  await host.saveOutput(state, node.id, output);
  state.outputs[node.id] = output;
  const step = state.run.steps[node.id];
  step.status = "succeeded";
  step.finishedAt = host.now();
  step.output = preview(output);
  delete step.wait;
  delete step.error;
  if (port === undefined) delete step.port;
  else step.port = port;
}

/** Records that `node`'s step failed. Returns whether the run carries on past it. */
async function fail(state: RunState, host: EngineHost, node: WorkflowNode, error: unknown): Promise<boolean> {
  const step = state.run.steps[node.id];
  const message = errorMessage(error);
  step.status = "failed";
  step.finishedAt = host.now();
  step.error = message;
  delete step.wait;
  if (!node.continueOnError) return false;
  const output: JsonValue = { error: message };
  await host.saveOutput(state, node.id, output);
  state.outputs[node.id] = output;
  step.continued = true;
  step.output = preview(output);
  // A branching step that failed takes its last port: the "no" of a condition or an approval.
  const ports = kindSpec(node.kind).ports;
  if (ports.length > 1) step.port = ports[ports.length - 1].id;
  return true;
}

/**
 * Runs `state`'s run from where it stands until it finishes or has to wait. Returns once the run
 * is no longer `running`; every change on the way is saved through the host.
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
    const nextId = order.find((id) => run.steps[id] === undefined || run.steps[id].status === "pending");
    if (nextId === undefined) {
      finish(state, "succeeded", host.now());
      break;
    }
    const node = byId.get(nextId)!;
    if (!isLive(state, node)) {
      run.steps[nextId] = { status: "skipped" };
      continue;
    }

    const step: StepState = { status: "running", startedAt: host.now() };
    run.steps[nextId] = step;
    await host.save(state);

    let outcome: StepOutcome | undefined;
    let failure: unknown;
    try {
      outcome = await host.execute(node, scopeFor(state), run);
    } catch (error) {
      failure = error ?? new Error("The step failed.");
    }
    if (outcome?.input !== undefined) step.input = preview(toJson(outcome.input));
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
        await succeed(state, host, node, outcome.output, outcome.port);
      } catch (error) {
        failure = error;
      }
    }
    if (failure !== undefined && !(await fail(state, host, node, failure))) {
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
  const step = run.steps[nodeId];
  const node = state.graph.nodes.find((each) => each.id === nodeId);
  if (run.status !== "waiting" || !node || step?.status !== "waiting") {
    throw new Error("That run is not waiting on that step.");
  }
  run.status = "running";
  let failure: unknown = "error" in outcome ? outcome.error ?? new Error("The step failed.") : undefined;
  if (!("error" in outcome)) {
    try {
      await succeed(state, host, node, outcome.output, outcome.port);
    } catch (error) {
      failure = error;
    }
  }
  if (failure !== undefined && !(await fail(state, host, node, failure))) {
    finish(state, "failed", host.now(), `${node.title}: ${step.error}`);
  }
  await advance(state, host);
}

/**
 * Makes a failed or cancelled run ready to carry on: the step it stopped at, and any it left
 * unfinished, are forgotten so `advance` runs them again. Steps that finished keep their outputs.
 */
export function prepareRetry(state: RunState): void {
  const { run } = state;
  if (run.status !== "failed" && run.status !== "cancelled") throw new Error("Only a failed or cancelled run can be retried.");
  for (const [id, step] of Object.entries(run.steps)) {
    // A step the cancellation skipped was waiting, and is asked again; one a branch skipped stays skipped.
    const forget = step.status === "skipped" ? step.finishedAt !== undefined : !passed(step);
    if (forget) delete run.steps[id];
  }
  run.status = "running";
  delete run.finishedAt;
  delete run.error;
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
