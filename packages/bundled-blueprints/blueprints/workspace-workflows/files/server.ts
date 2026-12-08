// The workflow's Durable Object. It stores the graph and applies edits to it (./lib/graph.ts),
// starts runs and drives them through the graph (./lib/engine.ts), does what each kind of step
// does, and tells every open editor what changed. The mutation queue and the subscriber registry
// are the sync library's.
import { DurableObject, RpcTarget, WorkerEntrypoint, restore } from "cloudflare:workers";
import { MutationQueue, SubscriberRegistry } from "@gadgets/bundled-blueprints/libraries/sync/server";
import type {
  ApprovalDecision,
  CustomStepInfo,
  EdgeInput,
  EditResult,
  GadgetStub,
  Graph,
  GraphOp,
  JsonValue,
  NodeInput,
  NodePatch,
  Problem,
  Pulse,
  RetryOptions,
  Run,
  RunDetail,
  RunOptions,
  ScheduleState,
  Snapshot,
  StepCheck,
  Subscriber,
  Surroundings,
  TriggerParams,
  Workflow,
  WorkflowEvent,
  WorkflowNode,
} from "./lib/protocol.ts";
import {
  KINDS,
  applyOps,
  bornAfter,
  fieldApplies,
  freshNodeId,
  isTrigger,
  kindSpec,
  noSuchConnection,
  noSuchCustomStep,
  passed,
  pickTrigger,
  problemsIn,
  problemsMessage,
  retryPlan,
  starterGraph,
  stoppingProblems,
  type Around,
} from "./lib/graph.ts";
import { FUNCTIONS, evaluate, renderJson, renderTemplate, type Scope } from "./lib/expr.ts";
import {
  MAX_OUTPUT_CHARS,
  TooLarge,
  advance,
  checkStepIn,
  errorMessage,
  halt,
  handOn,
  prepareRetry,
  resume,
  startRun,
  toJson,
  type EngineHost,
  type RunState,
  type StepOutcome,
} from "./lib/engine.ts";
import { MAX_IMAGES_CHARS, assetsIn, handOutImages, liftImages } from "./lib/assets.ts";
import { ASSET_REF, isAssetRef } from "./lib/images.ts";
import { autoLayout, placeAfter, placeNear } from "./lib/geometry.ts";

// The runtime exports the symbol a Durable Object names its restore method by; the published
// Workers types do not declare it yet.
declare global {
  namespace CloudflareWorkersModule {
    export const restore: unique symbol;
  }
}

/* ── Custom steps ───────────────────────────────────────────────────────── */

/** What a custom step is handed beside its input. */
interface StepContext {
  /** The gadget's connections, by name. */
  env: Record<string, unknown>;
  run: { id: string; trigger: string };
  /** Every earlier step's output, as expressions read them. */
  scope: Scope;
}

/** A step written in code: a "Custom step" node names one of these. */
interface CustomStep {
  /** One line, shown where the step is picked. */
  description: string;
  /** Does the step. `input` is the node's Input setting; what it returns is the node's output. */
  run(input: JsonValue, context: StepContext): unknown;
}

/**
 * The gadget's custom steps, by the name a "Custom step" node picks them by. Add a step here for
 * anything the other kinds cannot express: a loop over a list, several calls to a connection,
 * reshaping data.
 */
export const CUSTOM_STEPS: Record<string, CustomStep> = {
  echo: {
    description: "Returns its input unchanged. An example to copy when adding a step.",
    run: async (input) => input,
  },
};

/* ── Storage ────────────────────────────────────────────────────────────── */

const WORKFLOW_KEY = "workflow";
const RUN_IDS_KEY = "runs";
const HOOKS_KEY = "hooks";
/** Before a scope (see `Firing`): the key its deliveries already run are kept under. */
const FIRINGS_PREFIX = "firings:";
/** The kinds of hook a delivery comes by. */
const FIRING_KINDS = ["schedule", "message", "event", "fire"] as const;
const PURGE_KEY = "purge";
const runKey = (id: string) => `run:${id}`;
const graphKey = (id: string) => `rungraph:${id}`;
const outputKey = (id: string, nodeId: string) => `out:${id}:${nodeId}`;
/** The images a run's kept outputs refer to, by their hashes (see "Images" below). */
const imagesKey = (id: string) => `images:${id}`;
/** What an approval step put before its reviewer when it asked, in run `id` (see `getRun`). */
const reviewKey = (id: string, nodeId: string) => `review:${id}:${nodeId}`;
/** Before an image's hash: the key its record is kept under (see `StoredImage`). */
const IMAGE_PREFIX = "image:";
/** How many parts an image is kept in, and whether they are all written: it is there only once they are. */
interface StoredImage {
  parts: number;
  written: boolean;
}
const imagePartKey = (hash: string, part: number) => `imagepart:${hash}:${part}`;
/** How much of an image's `data:` URL one storage value holds: well under what a value may be. */
const IMAGE_PART_CHARS = 40_000;

/**
 * What a retry's first write does besides keeping the run (see `#saveRun`): delete the outputs and
 * reviews of the steps it dropped, by step id, and count the images of the reviews it kept.
 */
interface Retry {
  outputs: string[];
  reviews: string[];
  kept: JsonValue[];
}

/** How many finished runs are kept. */
const MAX_RUNS = 50;
/** How many runs may be in progress or waiting at once. */
const MAX_OPEN_RUNS = 20;
/**
 * How many named deliveries of one kind are remembered for one trigger, to run each once, and how
 * much text their names may take between them. A trigger's deliveries push out only its own.
 */
const MAX_FIRINGS = 1_000;
const MAX_FIRINGS_CHARS = 64_000;
/** The longest name a delivery is known again by: one with a longer name runs each time it is delivered. */
const MAX_FIRING_ID_CHARS = 256;
/** How long one call to a connection, a model or a custom step may take. */
const STEP_TIMEOUT_MS = 10 * 60_000;
/** The largest workflow kept, as JSON text. */
const MAX_WORKFLOW_CHARS = 1_000_000;
/** How much `getRun` answers with of what its approval steps show their reviewers, as JSON text between them. */
const MAX_REVIEWS_CHARS = 1_000_000;
// The storage API reads and deletes at most 128 keys in one call.
const KEY_BATCH = 100;
// How many times a run is read for one answer while writes of it keep landing (see #consistent).
const READ_ATTEMPTS = 3;

const INTERRUPTED = "The run was interrupted before this step finished. The step may have done what it does all the same: check before you retry the run, which runs the step again.";

/**
 * What a trigger's persistent stubs are bound to, as stored by the trigger's node id. A stub
 * starts runs only while it carries `key`, and the entry goes when the node is removed, renamed or
 * replaced: a step later given the same name is another trigger, which its hooks must not start.
 */
interface StoredHook {
  key: string;
  /** A schedule trigger's registration with its Scheduled Tasks connection. */
  schedule?: {
    scheduleId: string;
    signature: string;
    registeredAt: number;
    label?: string;
    /** The labels of the trigger's registrations before this one, newest first: their hooks start nothing now. */
    superseded?: string[];
  };
}

/** An event as `#broadcast` is given it, before it is numbered. */
type Unnumbered = WorkflowEvent extends infer Event ? (Event extends unknown ? Omit<Event, "seq"> : never) : never;

/**
 * Names every object or stub has apart from its connection's own API: a `call` step reaches only
 * the API.
 */
function isInherited(name: string): boolean {
  return name in Object.prototype || name in Function.prototype || ["prototype", "then", "catch", "finally", "dup", "onRpcBroken"].includes(name);
}

type Env = Record<string, unknown>;

/** What an agent step's agent reported: its result, or why it could not do the task. */
type AgentOutcome = { output: unknown } | { error: unknown };

/** The interface an agent step's agent implements, as the agent spawner hands it to the agent. */
const AGENT_TYPES = `
/** One step of an automated workflow, handed to you to carry out. */
interface WorkflowStepAgent {
  /**
   * Carry out \`task\`. When you are finished, report the outcome by calling exactly one method of
   * \`done\`: the workflow is paused until you do, so always call one, even if the task turns out to
   * be impossible.
   */
  runStep(task: string, done: RpcStub<StepCompletion>): void;
}

/** How you report the outcome of a workflow step. */
interface StepCompletion extends RpcTarget {
  /**
   * The step is done. \`result\` is handed to the workflow's later steps, so make it plain
   * JSON-serializable data that answers the task: a string, a number, or an object or array of them.
   */
  complete(result: unknown): Promise<void>;

  /** The step could not be done. \`reason\` says why, for the person who reads the run. */
  fail(reason: string): Promise<void>;
}
`.trim();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function newId(prefix: string): string {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `work`, or a rejection once it has taken longer than a step may; what it answers after that is released. */
function withTimeout<T>(work: T | Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      Promise.resolve(work).then(release, () => {});
      reject(new Error(`${what} did not answer within ${STEP_TIMEOUT_MS / 60_000} minutes. It may have done what it was asked all the same: check before you retry.`));
    }, STEP_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve(work), timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/** Releases what an RPC call returned, once its plain data has been copied out of it. */
function release(value: unknown): void {
  if ((typeof value === "object" || typeof value === "function") && value !== null) {
    (value as Partial<Disposable>)[Symbol.dispose]?.();
  }
}

/** The JSON in a model's answer: the answer itself, or what it wrapped in a code fence or prose. */
function parseModelJson(answer: string): JsonValue {
  const text = answer.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text)?.[1];
  const start = text.search(/[[{]/);
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  for (const candidate of [text, fenced, start >= 0 && end > start ? text.slice(start, end + 1) : undefined]) {
    if (candidate === undefined) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // The next candidate.
    }
  }
  throw new Error(`The model did not answer with JSON. It said: ${text.slice(0, 200)}`);
}

/** How many of a trigger's earlier registrations are remembered by their labels, for their hooks to be named. */
const MAX_SUPERSEDED = 8;

// A mark for one registration's hook: four characters, none easily taken for another, and not
// one of `taken`.
function newLabel(taken: string[]): string {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (;;) {
    const label = Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => letters[byte % letters.length]).join("");
    if (!taken.includes(label)) return label;
  }
}

// The labels of the registrations that `earlier`, a trigger's registration, and those before it were.
function labelsOf(earlier: StoredHook["schedule"]): string[] {
  return earlier ? [earlier.label ?? "", ...(earlier.superseded ?? [])].filter(Boolean) : [];
}

/** What of a schedule node's settings its registration depends on. */
function scheduleSignature(node: WorkflowNode): string {
  const fields = kindSpec("schedule").fields.filter((field) => fieldApplies(field, node.config));
  return JSON.stringify(fields.map((field) => [field.key, node.config[field.key]]));
}

/* ── The Durable Object ─────────────────────────────────────────────────── */

export class Gadget extends DurableObject<Env, unknown> implements GadgetStub {
  mutations = new MutationQueue();
  subscribers = new SubscriberRegistry<Subscriber, { clientId: string }>();

  // Every kept run, and their ids newest first. Loaded once, then kept in step with storage.
  #runs = new Map<string, Run>();
  #runIds: string[] = [];
  // Each kept run as the last write of it that landed left it, which nothing changes: a new copy
  // is put in its place as each write lands (see #consistent).
  #kept = new Map<string, Run>();
  // The runs being driven by a call in progress, and those among them asked to stop.
  #driving = new Set<string>();
  #cancelling = new Set<string>();
  // The runs started but not yet kept, with what the write that first keeps one holds beside it.
  #unkept = new Map<string, { graph: Graph; firing?: Firing }>();
  // The runs dropped from the history whose records are still being deleted.
  #purging = new Set<string>();
  // The firings being answered now (as scope, a line break, id), each with the run its delivery started.
  #answering = new Map<string, Promise<Run>>();
  // The schedule registrations waiting on their connection's answer, as key to node id.
  #registering = new Map<string, string>();
  /** The labels of the registrations being made, which no other takes meanwhile. */
  #labelling = new Set<string>();
  // Registrations are numbered as they start, and a trigger's kept one is noted here: one that
  // started earlier and is answered later does not take its place.
  #registrations = 0;
  #registered = new Map<string, number>();
  // The editors' subscriptions by client id, and how many events they have been sent.
  #editors = new Map<string, Subscriber>();
  #seq = 0;
  // The agent steps whose agent is being started, as `run:node` to the attempt's token, and what
  // an agent reported before its step had finished starting it.
  #starting = new Map<string, string>();
  #early = new Map<string, AgentOutcome>();
  #lastSurroundings = "";
  // What each run's approval steps put before their reviewers as they asked, by run and step,
  // until the write that has the step wait keeps it (see #saveRun); undefined for nothing.
  #asking = new Map<string, Map<string, JsonValue | undefined>>();
  // The images each kept run's outputs and reviews refer to, by hash, as storage has them (see "Images").
  #images = new Map<string, Set<string>>();
  // And those a write of a run was to add to its list that has not landed -- in flight, or failed,
  // when storage may or may not hold it: kept from the sweep, and named by each later write of the
  // run, until one that names them lands.
  #naming = new Map<string, Set<string>>();
  // The images reserved from the sweep by whoever is handing something on that refers to them, or
  // is writing or looking for them: a run's id, or a key of a start not yet a run. A reservation
  // says nothing of whether the image is there: of those, `#found` has the images each found
  // whole, written by it or marked written. And the images being written, with their writes.
  #held = new Map<string, Set<string>>();
  #found = new Map<string, Set<string>>();
  #imageWrites = new Map<string, Promise<void>>();
  // Whether an image may have been left with nothing referring to it since the last sweep.
  #sweepDue = true;

  #host: EngineHost = {
    execute: (node, scope, run) => this.#execute(node, scope, run),
    save: (state) => this.#saveRun(state),
    cancelled: (runId) => this.#cancelling.has(runId),
    now: () => Date.now(),
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(() => this.#recover());
  }

  // Loads the kept runs. A run still marked running has lost the call that was driving it (the
  // object restarted), so it is failed where it stood, for a retry to carry on from. A start that
  // cannot read them fails, and the next call starts the object again: serving without them, the
  // next run would write a history of one over the kept one.
  async #recover(): Promise<void> {
    const ids = (await this.ctx.storage.get<string[]>(RUN_IDS_KEY)) ?? [];
    const dropped = (await this.ctx.storage.get<string[]>(PURGE_KEY)) ?? [];
    const stored = await this.#getMany<Run>(ids.map(runKey));
    const runs = ids.flatMap((id) => stored.get(runKey(id)) ?? []);
    for (const run of runs) {
      if (run.status !== "running") continue;
      halt({ run, graph: { nodes: [], edges: [] }, outputs: {}, unsaved: new Set() }, "failed", Date.now(), INTERRUPTED);
      await this.ctx.storage.put(runKey(run.id), run);
    }
    this.#runIds = runs.map((run) => run.id);
    this.#runs = new Map(runs.map((run) => [run.id, run]));
    this.#kept = new Map(runs.map((run) => [run.id, structuredClone(run)]));
    const images = await this.#getMany<string[]>(this.#runIds.map(imagesKey));
    this.#images = new Map(this.#runIds.map((id) => [id, new Set(images.get(imagesKey(id)) ?? [])]));
    // What an earlier purge left to delete can wait: it stays noted, and the next purge takes it up.
    for (const id of dropped) this.#purging.add(id);
    await this.#purge().catch((error) => console.error("Workflow: could not finish deleting cleared runs", error));
    // And so can the images a stop left with nothing referring to them.
    await this.#sweep().catch((error) => console.error("Workflow: could not delete images no run refers to", error));
  }

  async #getMany<T>(keys: string[]): Promise<Map<string, T>> {
    const found = new Map<string, T>();
    for (let at = 0; at < keys.length; at += KEY_BATCH) {
      const batch = await this.ctx.storage.get<T>(keys.slice(at, at + KEY_BATCH));
      for (const [key, value] of batch) found.set(key, value);
    }
    return found;
  }

  async #deleteMany(keys: string[]): Promise<void> {
    for (let at = 0; at < keys.length; at += KEY_BATCH) await this.ctx.storage.delete(keys.slice(at, at + KEY_BATCH));
  }

  // Deletes `keys`, every batch issued at once, before anything is awaited: with the writes issued
  // just before, the runtime commits them as one.
  #deleteAll(keys: string[]): Promise<unknown> {
    const batches: Promise<unknown>[] = [];
    for (let at = 0; at < keys.length; at += KEY_BATCH) batches.push(this.ctx.storage.delete(keys.slice(at, at + KEY_BATCH)));
    return Promise.all(batches);
  }

  #broadcast(event: Unnumbered): void {
    const numbered = { ...event, seq: ++this.#seq } as WorkflowEvent;
    this.subscribers.broadcast((send) => send(numbered));
  }

  /* ── The graph ────────────────────────────────────────────────────────── */

  // A workflow never stored is the starter: one manual trigger.
  async #loadWorkflow(): Promise<Workflow> {
    const stored = await this.ctx.storage.get<Workflow>(WORKFLOW_KEY);
    // One stored before `born` was kept takes every step as it stands for the step it has been.
    if (stored) return stored.born ? stored : { ...stored, born: bornAfter({}, stored, [], stored.revision) };
    const graph = starterGraph();
    const workflow: Workflow = { ...graph, revision: 1, born: bornAfter({}, graph, [], 1), lastModified: Date.now() };
    await this.ctx.storage.put(WORKFLOW_KEY, workflow);
    return workflow;
  }

  getWorkflow(): Promise<Workflow> {
    return this.#loadWorkflow();
  }

  // Every edit goes through here, in the queue's order: `plan` reads the workflow as the edits
  // before it left it and says what to change.
  #edit(plan: (current: Workflow) => GraphOp[], senderId?: string, tidy?: (graph: Graph) => Graph): Promise<EditResult> {
    return this.mutations.run(async () => {
      const current = await this.#loadWorkflow();
      const applied = applyOps(current, plan(current));
      const graph = tidy ? tidy(applied.graph) : applied.graph;
      // An edit that took a step away and put its like back left the same graph, and yet another
      // step: one the hooks and the unsaved changes made for the first are not meant for.
      if (!applied.removed.length && JSON.stringify(graph) === JSON.stringify({ nodes: current.nodes, edges: current.edges })) {
        return { workflow: current, created: applied.created, problems: this.#problems(current) };
      }
      if (JSON.stringify(graph).length > MAX_WORKFLOW_CHARS) throw new Error("The workflow is too large to save. Shorten its steps' settings.");
      const revision = current.revision + 1;
      const workflow: Workflow = { ...graph, revision, born: bornAfter(current.born, graph, applied.removed, revision), lastModified: Date.now() };
      const hooks = await this.#withoutHooks(applied.removed);
      await this.ctx.storage.put({ [WORKFLOW_KEY]: workflow, ...hooks.write });
      await this.#forgetFirings(hooks.ended);
      this.#broadcast({ type: "workflow", workflow, senderId: typeof senderId === "string" ? senderId : undefined });
      await this.#announceSurroundings(workflow);
      return { workflow, created: applied.created, problems: this.#problems(workflow) };
    });
  }

  // The stored hooks without those of the triggers an edit took away, to `write` with the edit
  // (nothing when it took none that had one), and the keys of the hooks so `ended`. A
  // registration still waiting on its connection is called off with them.
  async #withoutHooks(removed: string[]): Promise<{ write: { [HOOKS_KEY]?: Record<string, StoredHook> }; ended: string[] }> {
    if (!removed.length) return { write: {}, ended: [] };
    for (const [key, nodeId] of this.#registering) {
      if (removed.includes(nodeId)) this.#registering.delete(key);
    }
    const hooks = await this.#hooks();
    if (!removed.some((id) => Object.hasOwn(hooks, id))) return { write: {}, ended: [] };
    return {
      write: { [HOOKS_KEY]: Object.fromEntries(Object.entries(hooks).filter(([id]) => !removed.includes(id))) },
      ended: removed.filter((id) => Object.hasOwn(hooks, id)).map((id) => hooks[id].key),
    };
  }

  // Drops the deliveries remembered for hooks that have ended (by the keys their stubs carry):
  // nothing delivered by those starts a run any more. What a failed delete leaves is never read again.
  async #forgetFirings(keys: string[]): Promise<void> {
    if (!keys.length) return;
    await this.#deleteMany(keys.flatMap((key) => FIRING_KINDS.map((kind) => `${FIRINGS_PREFIX}${key}:${kind}`))).catch(() => {});
  }

  async #hooks(): Promise<Record<string, StoredHook>> {
    return (await this.ctx.storage.get<Record<string, StoredHook>>(HOOKS_KEY)) ?? {};
  }

  /** Apply a batch of edits together: all of them, or none when one is refused. */
  applyOps(ops: GraphOp[], senderId?: string): Promise<EditResult> {
    return this.#edit(() => ops, senderId);
  }

  /**
   * Add a step. Without `x`/`y` it is placed clear of the others: beside the step it is connected
   * from, when `connectFrom` names one. With `connectFrom.born`, refused unless that step is still
   * the one that came to be at that revision (see `Workflow.born`).
   */
  addNode(node: NodeInput, connectFrom?: { from: string; port?: string; born?: number }): Promise<EditResult> {
    return this.#edit((current) => {
      const spec = kindSpec(node?.kind);
      const id = node.id || freshNodeId(spec.kind, current.nodes.map((each) => each.id));
      const port = connectFrom?.port ?? "";
      const source = connectFrom ? current.nodes.find((each) => each.id === connectFrom.from) : undefined;
      const placed = Number.isFinite(Number(node.x)) && Number.isFinite(Number(node.y))
        ? { x: Number(node.x), y: Number(node.y) }
        : source
          ? placeAfter(current, source.id, port || kindSpec(source.kind).ports[0].id, spec.kind)
          : placeNear(current, { x: 200, y: 152 }, spec.kind);
      const ops: GraphOp[] = [{ op: "addNode", node: { ...node, id, ...placed } }];
      if (connectFrom) ops.push({ op: "addEdge", from: connectFrom.from, to: id, port: port || undefined });
      // An update that changes nothing, there for what it checks.
      if (connectFrom?.born !== undefined) ops.unshift({ op: "updateNode", id: connectFrom.from, born: connectFrom.born, patch: {} });
      return ops;
    });
  }

  /**
   * Change a step: its title, its settings (merged key by key), its name, its place. With `born`
   * (the step's entry in the workflow's `born`, as read), refused when that step has since been
   * removed, renamed or replaced by another of its name.
   */
  updateNode(id: string, patch: NodePatch, born?: number): Promise<EditResult> {
    return this.#edit(() => [{ op: "updateNode", id, patch, ...(typeof born === "number" && { born }) }]);
  }

  /** Remove a step and its connections. With `born`, only the step read, as for `updateNode`. */
  removeNode(id: string, born?: number): Promise<EditResult> {
    return this.#edit((current) => {
      if (!current.nodes.some((node) => node.id === id)) throw new Error(`There is no step named ${JSON.stringify(id)}.`);
      return [...(typeof born === "number" ? [{ op: "updateNode", id, born, patch: {} } satisfies GraphOp] : []), { op: "removeNodes", ids: [id] }];
    });
  }

  /** Connect `from`'s output (`port`, for a branching step) to `to`. */
  connectSteps(from: string, to: string, port?: string): Promise<EditResult> {
    return this.#edit(() => [{ op: "addEdge", from, to, port }]);
  }

  /** Remove the connection from `from` to `to`: every one, or only the one leaving `port`. */
  disconnectSteps(from: string, to: string, port?: string): Promise<EditResult> {
    return this.#edit((current) => {
      const ids = current.edges
        .filter((edge) => edge.from === from && edge.to === to && (port === undefined || edge.port === port))
        .map((edge) => edge.id);
      if (!ids.length) throw new Error(`"${from}" is not connected to "${to}".`);
      return [{ op: "removeEdges", ids }];
    });
  }

  /**
   * Replace the whole workflow. Steps given without positions are laid out left to right; when
   * every step has a position, they are kept.
   */
  setWorkflow(graph: { nodes: NodeInput[]; edges?: EdgeInput[] }): Promise<EditResult> {
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const placed = nodes.every((node) => Number.isFinite(Number(node?.x)) && Number.isFinite(Number(node?.y)));
    return this.#edit(
      () => [{ op: "replace", nodes, edges: Array.isArray(graph?.edges) ? graph.edges : [] }],
      undefined,
      (next) => {
        if (placed) return next;
        const positions = autoLayout(next);
        return { nodes: next.nodes.map((node) => ({ ...node, ...positions[node.id] })), edges: next.edges };
      },
    );
  }

  /** What a workflow can be built from: the kinds of step, the connections, the custom steps, the expression functions. */
  async describe(): Promise<JsonValue> {
    const workflow = await this.#loadWorkflow();
    return toJson({
      kinds: KINDS.map((spec) => ({
        kind: spec.kind,
        label: spec.label,
        isTrigger: spec.group === "trigger",
        description: spec.description,
        output: spec.output,
        outputPorts: spec.ports.map((port) => port.id),
        config: spec.fields.map((field) => ({
          key: field.key,
          type: field.type,
          default: field.default,
          label: field.label,
          help: field.help,
          options: field.options?.map(([value]) => value),
          appliesWhen: field.when,
        })),
      })),
      expressions: [
        "A template setting is text in which {{ expression }} is replaced with its value.",
        "A json setting is JSON whose strings are templates; a string that is exactly one {{ expression }} takes the value with its type, and the whole setting may be one {{ expression }}.",
        "An expression reads `trigger` (the trigger's output) and any step's output by the step's name: {{ fetch_issue.title }}. A step that has not run reads as null.",
        "Operators: ? :  ??  ||  &&  == !=  < <= > >=  + - * / %  ! and parentheses.",
        "Lists are written in brackets: [], [a, b, 'c']. There are no object literals: build an object in a set step's JSON.",
      ],
      functions: FUNCTIONS.map((fn) => `${fn.signature}: ${fn.description}`),
      connections: this.#bindingNames(),
      customSteps: this.#customSteps(),
      steps: workflow.nodes.map((node) => ({ id: node.id, kind: node.kind, title: node.title })),
      // Each schedule trigger's registration that stands, by the trigger's id (see `registerSchedule`).
      schedules: (await this.#surroundings(workflow)).schedules,
      // What a run would fail on, by step and setting: fix these before running (see `run`).
      problems: this.#problems(workflow),
    });
  }

  /* ── Editors ──────────────────────────────────────────────────────────── */

  async subscribe(callback: Subscriber, client?: { clientId?: string }): Promise<Snapshot> {
    const clientId = String(client?.clientId ?? "");
    // An editor that subscribes again (it missed an event) replaces its earlier subscription.
    for (const [id, handle] of this.#editors) {
      if (id === clientId) this.subscribers.remove(handle);
      if (id === clientId || !this.subscribers.has(handle)) this.#editors.delete(id);
    }
    const handle = this.subscribers.add(callback, { clientId });
    if (clientId) this.#editors.set(clientId, handle);
    // Read in the edits' queue, so that no edit lands between the workflow and its surroundings;
    // the runs and the count of events are read last and together, with nothing awaited between.
    return this.mutations.run(async () => {
      const workflow = await this.#loadWorkflow();
      const surroundings = await this.#surroundings(workflow);
      return { workflow, ...surroundings, runs: this.#listRuns(), seq: this.#seq };
    });
  }

  // A function subscriber is not told when the object forgets it (a restart does), so an editor
  // asks now and then, and subscribes again when the answer is no.
  async heartbeat(clientId: string): Promise<Pulse> {
    const workflow = await this.#loadWorkflow();
    return {
      revision: workflow.revision,
      seq: this.#seq,
      subscribed: this.subscribers.members().some((member) => member.clientId === clientId),
    };
  }

  // The connections a step may call: the gadget's bindings but the two every gadget holds, to
  // itself and to its own source.
  #bindingNames(): string[] {
    return Object.keys(this.env ?? {}).filter((name) => name !== "GADGET" && name !== "GIT").sort();
  }

  #customSteps(): CustomStepInfo[] {
    return Object.entries(CUSTOM_STEPS).map(([name, step]) => ({ name, description: String(step.description ?? "") }));
  }

  #around(): Around {
    return { bindings: this.#bindingNames(), customSteps: Object.keys(CUSTOM_STEPS) };
  }

  // Every problem in the workflow's settings, the steps `only` names' when given (see problemsIn).
  #problems(workflow: Workflow, only?: Iterable<string>): Problem[] {
    return problemsIn(workflow, this.#around(), only);
  }

  async #surroundings(workflow: Workflow): Promise<Surroundings> {
    const hooks = await this.#hooks();
    const schedules: Record<string, ScheduleState> = {};
    for (const node of workflow.nodes) {
      const registration = node.kind === "schedule" && Object.hasOwn(hooks, node.id) ? hooks[node.id].schedule : undefined;
      if (!registration) continue;
      schedules[node.id] = {
        scheduleId: registration.scheduleId,
        label: registration.label ?? "",
        superseded: registration.superseded ?? [],
        current: registration.signature === scheduleSignature(node),
        registeredAt: registration.registeredAt,
      };
    }
    return { bindings: this.#bindingNames(), customSteps: this.#customSteps(), schedules, problems: this.#problems(workflow) };
  }

  // Told only when it changed: most edits leave the surroundings as they were.
  async #announceSurroundings(workflow: Workflow): Promise<void> {
    const surroundings = await this.#surroundings(workflow);
    const text = JSON.stringify(surroundings);
    if (text === this.#lastSurroundings) return;
    this.#lastSurroundings = text;
    this.#broadcast({ type: "surroundings", surroundings });
  }

  /* ── Runs ─────────────────────────────────────────────────────────────── */

  #listRuns(): Run[] {
    return this.#runIds.map((id) => this.#runs.get(id)!);
  }

  /** The kept runs, most recent first. */
  async listRuns(): Promise<Run[]> {
    return this.#listRuns();
  }

  #requireRun(id: string): Run {
    const run = this.#runs.get(String(id));
    if (!run) throw new Error(`There is no run ${JSON.stringify(id)}. It may have been cleared: the last ${MAX_RUNS} are kept.`);
    return run;
  }

  // A step's output is kept with the state that says the step handed one on (see #saveRun), so
  // only those steps have one to read.
  async #loadState(run: Run): Promise<RunState> {
    const graph = (await this.ctx.storage.get<Graph>(graphKey(run.id))) ?? { nodes: [], edges: [] };
    const finished = Object.keys(run.steps).filter((nodeId) => run.steps[nodeId].output !== undefined);
    const stored = await this.#getMany<JsonValue>(finished.map((nodeId) => outputKey(run.id, nodeId)));
    const outputs: Record<string, JsonValue> = {};
    for (const nodeId of finished) {
      const output = stored.get(outputKey(run.id, nodeId));
      if (output !== undefined) outputs[nodeId] = output;
    }
    return { run, graph, outputs, unsaved: new Set() };
  }

  /**
   * One run with the graph it executes, every finished step's whole output, and what each approval
   * step that asked puts before its reviewer. A run's steps keep a bounded amount between them (the
   * engine's MAX_RUN_OUTPUT_CHARS), and so do its reviews (MAX_REVIEWS_CHARS), so this fits one
   * reply; so does the history, of which each run carries a bounded summary (SUMMARY_CHARS).
   */
  async getRun(id: string): Promise<RunDetail> {
    return this.#consistent(id, async (state) => ({ ...state.run, graph: state.graph, outputs: state.outputs, reviews: await this.#reviews(state) }));
  }

  // What `read` makes of run `id` as its last landed write left it, with its graph and outputs:
  // read again should a write of the run land meanwhile, so that the answer is one picture of the
  // run, never a step's state with records read for an earlier one. A run whose first write has
  // not landed is read as it stands, with nothing kept yet.
  async #consistent<T>(id: string, read: (state: RunState) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const run = this.#requireRun(id);
      const kept = this.#kept.get(run.id);
      const answer = await read(await this.#loadState(structuredClone(kept ?? run)));
      if (this.#kept.get(run.id) === kept) return answer;
      if (attempt === READ_ATTEMPTS) throw new Error("That run changed each time it was read. Read it again in a moment.");
    }
  }

  // What an approval step puts before its reviewer: its "Show the reviewer" setting as `scope`
  // resolves it, bounded as an output is; undefined when the setting is empty.
  #review(node: WorkflowNode, scope: Scope): JsonValue | undefined {
    const text = String(node.config.show ?? "");
    if (!text.trim()) return undefined;
    const kept = handOn(renderJson(text, scope));
    if (!kept) throw new Error(`What it shows the reviewer is too large: it may be ${MAX_OUTPUT_CHARS / 1000} KB. Show a part of it.`);
    return kept.output;
  }

  // The reviews of a run's approval steps that are waiting or were decided, as each was kept when
  // its step asked (see #saveRun): what the reviewer saw, though what it reads may differ now. A
  // step that showed nothing, or asked before reviews were kept, has none. Those still waiting
  // come first, and the reviews as many as fit.
  async #reviews(state: RunState): Promise<Record<string, JsonValue>> {
    const status = (id: string) => (Object.hasOwn(state.run.steps, id) ? state.run.steps[id].status : undefined);
    const asked = state.graph.nodes.filter((node) => node.kind === "approval" && (status(node.id) === "waiting" || status(node.id) === "succeeded"));
    asked.sort((a, b) => Number(status(b.id) === "waiting") - Number(status(a.id) === "waiting"));
    const kept = await this.#getMany<JsonValue>(asked.map((node) => reviewKey(state.run.id, node.id)));
    const reviews: Record<string, JsonValue> = {};
    let left = MAX_REVIEWS_CHARS;
    for (const node of asked) {
      const key = reviewKey(state.run.id, node.id);
      if (!kept.has(key)) continue;
      const review = kept.get(key)!;
      const size = JSON.stringify(review).length;
      if (size > left) continue;
      left -= size;
      reviews[node.id] = review;
    }
    return reviews;
  }

  // One write holds the run and the outputs of the steps that finished since the last, so a
  // restart finds a step's output exactly when it finds the step finished, and the images those
  // outputs refer to, and an approval's review once it waits. A new run's first write holds its
  // place in the history, its graph and its firing as well, so the run is there whole or not at
  // all; a retried run's first (`retry`) holds the graph it took up, with the steps it kept, and
  // deletes what it dropped. The run is the one everyone sees once its write lands.
  async #saveRun(state: RunState, retry?: Retry): Promise<void> {
    const { run } = state;
    const first = this.#unkept.get(run.id);
    const write = async (firings?: Record<string, string[]>) => {
      const outputs = [...state.unsaved];
      const asking = [...(this.#asking.get(run.id) ?? [])];
      const asked = asking.filter((entry): entry is [string, JsonValue] => entry[1] !== undefined);
      const graph = first?.graph ?? (retry && state.graph);
      // The images now referred to: worked out again from every output and review a retry kept.
      // A reference counts only once it is known to be to a whole image -- the run's list names it
      // already, a write of the run that has not landed was to name it, or it was found whole and
      // is held since (#lift) -- and any other is text. `had` is the list as a landed write left
      // it: what a failed write was to add is named again, by this write, until one lands.
      const had = this.#images.get(run.id) ?? new Set<string>();
      const naming = this.#naming.get(run.id) ?? new Set<string>();
      const named = retry ? assetsIn([...Object.values(state.outputs), ...retry.kept]) : new Set([...had, ...naming, ...assetsIn(outputs.map((nodeId) => state.outputs[nodeId]))]);
      for (const hash of assetsIn(asked.map(([, review]) => review))) named.add(hash);
      const has = new Set([...named].filter((hash) => had.has(hash) || naming.has(hash) || this.#isFound(hash)));
      const images = has.size === had.size && [...has].every((hash) => had.has(hash)) ? undefined : has;
      // Until the write lands, storage may hold either list, so both are kept from the sweep.
      if (images) this.#naming.set(run.id, new Set([...naming, ...has]));
      const put = this.ctx.storage.put({
        ...(first && { [RUN_IDS_KEY]: this.#runIds }),
        ...(graph && { [graphKey(run.id)]: graph }),
        ...(images && { [imagesKey(run.id)]: [...images] }),
        ...firings,
        [runKey(run.id)]: run,
        ...Object.fromEntries(outputs.map((nodeId) => [outputKey(run.id, nodeId), state.outputs[nodeId]])),
        ...Object.fromEntries(asked.map(([nodeId, review]) => [reviewKey(run.id, nodeId), review])),
      });
      // What an approval that asks again and shows nothing showed before goes with this write, and
      // should the write fail it is no loss: it was not what the step asks now.
      const cleared = this.#deleteAll(asking.filter(([, review]) => review === undefined).map(([nodeId]) => reviewKey(run.id, nodeId)));
      await Promise.all([put, cleared]);
      this.#unkept.delete(run.id);
      if (asking.length) this.#asking.delete(run.id);
      // The list storage holds is this write's now, or the one it held, which names all it named.
      this.#naming.delete(run.id);
      if (images) this.#images.set(run.id, images);
      if ([...had, ...naming].some((hash) => !(images ?? had).has(hash))) this.#sweepDue = true;
      for (const nodeId of outputs) state.unsaved.delete(nodeId);
      this.#runs.set(run.id, run);
      // A copy: the engine goes on changing the run it was given.
      const kept = structuredClone(run);
      this.#kept.set(run.id, kept);
      this.#broadcast({ type: "run", run: kept });
      // What the retry dropped goes once the run no longer names it, so that a refused write
      // leaves the run whole. Unnamed, it is never read again (#loadState, #reviews), and what a
      // stop leaves of it the purge finds by its key.
      if (retry) {
        const dropped = [
          ...retry.outputs.filter((nodeId) => !Object.hasOwn(state.outputs, nodeId)).map((nodeId) => outputKey(run.id, nodeId)),
          ...retry.reviews.filter((nodeId) => !asking.some(([asked]) => asked === nodeId)).map((nodeId) => reviewKey(run.id, nodeId)),
        ];
        await this.#deleteAll(dropped).catch((error) => console.error("Workflow: could not delete what a retry dropped", error));
      }
    };
    const firing = first?.firing;
    if (firing === undefined) return write();
    // A scope's firings are one list. The writes that add to it take turns (in the edits' queue),
    // each adding to what the one before left in storage, so that the list never holds a firing
    // whose run was not kept, nor loses one whose run was.
    return this.mutations.run(async () => {
      const key = FIRINGS_PREFIX + firing.scope;
      return write({ [key]: remembered([firing.id, ...(await this.#firings(firing.scope))]) });
    });
  }

  // The deliveries of `scope` that started a kept run, newest first.
  async #firings(scope: string): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>(FIRINGS_PREFIX + scope)) ?? [];
  }

  // Runs `work` as the one driver of `run`, then drops the runs past the kept number. The run is
  // claimed before anything is awaited -- its state is loaded here, unless the caller has it
  // `ready` -- so that between a caller's checks and its work nothing else can drive the run, or
  // clear it away.
  async #drive(run: Run, work: (state: RunState) => Promise<void>, ready?: RunState): Promise<Run> {
    const { id } = run;
    if (this.#driving.has(id)) throw new Error("That run is busy. Try again in a moment.");
    this.#driving.add(id);
    let state = ready;
    try {
      state ??= await this.#loadState(run);
      await work(state);
    } catch (error) {
      // Not a step's failure (the engine records those): the run itself could not be kept. A run
      // storage never took at all is not kept as a failure either: #launch takes it back, having
      // run none of its steps, so that whoever started it hears and can start it again.
      console.error("Workflow: a run stopped unexpectedly", error);
      if (!this.#unkept.has(id)) {
        state ??= { run, graph: { nodes: [], edges: [] }, outputs: {}, unsaved: new Set() };
        halt(state, "failed", Date.now(), errorMessage(error));
        await this.#saveRun(state).catch(() => {});
      }
    } finally {
      this.#driving.delete(id);
      this.#cancelling.delete(id);
      // What its steps lifted is in the run's writes by now, or was never kept.
      this.#letGo(id);
      this.#asking.delete(id);
    }
    if (!this.#unkept.has(id)) await this.#prune();
    await this.#sweep().catch((error) => console.error("Workflow: could not delete images no run refers to", error));
    return run;
  }

  // Refuses what was asked for one step when `id` has come to name another (see Workflow.born):
  // `born` is the revision the step it was asked for came to be at, when the caller said.
  #requireStep(workflow: Workflow, id: string, born: number | undefined): void {
    if (born === undefined || (Object.hasOwn(workflow.born, id) && workflow.born[id] === born)) return;
    throw new Error(`"${id}" is no longer the step this was asked for: that one was removed, renamed or replaced.`);
  }

  // Refuses when as many runs as may be open are: in progress, waiting, or claimed by a call
  // that is about to carry one on -- but `except`, the run the caller claimed to carry on.
  #requireRoom(except?: string): void {
    const open = this.#listRuns().filter((run) => run.id !== except && (run.status === "running" || run.status === "waiting" || this.#driving.has(run.id))).length;
    if (open >= MAX_OPEN_RUNS) throw new Error(`${open} runs are in progress or waiting. Let some finish, or cancel them, before starting another.`);
  }

  // Starts a run and drives it. Everything up to the run being claimed happens before anything
  // is awaited, so a refusal (no room, too large an input) leaves nothing behind. `firing` names
  // the delivery the run answers: it is marked as made in the write that first keeps the run
  // (see #saveRun), so a firing is marked exactly when its run exists.
  async #launch(workflow: Workflow, trigger: WorkflowNode, input: unknown, firing?: Firing, sender?: string): Promise<Run> {
    this.#requireRoom();
    const graph: Graph = structuredClone({ nodes: workflow.nodes, edges: workflow.edges });
    const state = startRun(graph, trigger.id, input, workflow.revision, newId("r"), Date.now());
    const { run } = state;
    if (sender) run.sender = sender;
    this.#runIds.unshift(run.id);
    this.#runs.set(run.id, run);
    this.#unkept.set(run.id, { graph, firing });
    await this.#drive(run, () => advance(state, this.#host), state);
    if (this.#unkept.delete(run.id)) {
      // Storage took none of it, and the engine keeps a run before it runs a step: nothing
      // happened, nothing is left, and the caller hears, so that a firing is delivered again.
      this.#runs.delete(run.id);
      this.#images.delete(run.id);
      if (this.#naming.delete(run.id)) this.#sweepDue = true;
      this.#runIds = this.#runIds.filter((id) => id !== run.id);
      this.#broadcast({ type: "runsRemoved", ids: [run.id] });
      throw new Error("The run could not be kept, so it was not started. Try again in a moment.");
    }
    return run;
  }

  // Starts a run as #launch does, with the images in its input kept first: held from the sweep
  // until the run's first write refers to them, or the run is not kept -- refused, or its write
  // failed -- when they are no run's, and a sweep follows.
  async #start(workflow: Workflow, trigger: WorkflowNode, input: unknown, firing?: Firing, sender?: string): Promise<Run> {
    // Asked before any image is kept, so a refusal leaves nothing behind. #launch asks again.
    this.#requireRoom();
    const hold = newId("h");
    try {
      return await this.#launch(workflow, trigger, await this.#lift(input, hold), firing, sender);
    } finally {
      this.#letGo(hold);
      await this.#sweep().catch((error) => console.error("Workflow: could not delete images no run refers to", error));
    }
  }

  /**
   * Start a run and wait until it finishes or has to wait (for an approval, for an agent). The
   * answer is the run as it then stands. `input` is the trigger's output; a manual trigger's own
   * test input when omitted. Refused, before anything runs, when a step the run is sure to reach
   * is sure to fail on a setting (see `#requireUsable`).
   */
  async run(options: RunOptions = {}): Promise<Run> {
    const workflow = await this.#loadWorkflow();
    const trigger = pickTrigger(workflow, options?.trigger);
    this.#requireStep(workflow, trigger.id, options?.born);
    let input = options?.input;
    if (input === undefined && trigger.kind === "manual") {
      const text = String(trigger.config.input ?? "").trim();
      try {
        input = text ? JSON.parse(text) : {};
      } catch (error) {
        throw new Error(`${trigger.title}: the test input is not valid JSON (${errorMessage(error)}).`);
      }
    }
    this.#requireUsable(workflow, trigger.id, "This run");
    const sender = typeof options?.sender === "string" ? options.sender.slice(0, 64) : undefined;
    const finished = this.#start(workflow, trigger, input, undefined, sender);
    // The run outlives a caller that stops listening for the answer.
    this.ctx.waitUntil(finished.catch(() => {}));
    return finished;
  }

  // Refuses `what` (a run from `trigger`, or a retry running `among` again past the branches it
  // keeps, which took `taken`) when it is sure to stop at a step's setting (see
  // `stoppingProblems`), after paying for every step before it. What only may fail -- on a branch,
  // in an arm of an expression, or handled by continueOnError -- is left to the run, and to
  // `problems`. A delivery to a trigger is not refused so (see #fire), which would lose it: its
  // run fails at the step.
  #requireUsable(workflow: Workflow, trigger: string, what: string, among?: string[], taken?: Record<string, string>): void {
    const problems = stoppingProblems(workflow, this.#around(), trigger, among, taken);
    if (!problems.length) return;
    throw new Error(`${what} would fail, so nothing was run. ${problemsMessage(workflow, problems)} Fix ${problems.length === 1 ? "it" : "them"} and try again. This names only what is sure to stop it; describe().problems lists every problem.`);
  }

  /** Stop a run. A step already running finishes, and the run goes no further. */
  async cancelRun(id: string): Promise<Run> {
    const run = this.#requireRun(id);
    if (run.status !== "running" && run.status !== "waiting") return run;
    if (this.#driving.has(run.id)) {
      this.#cancelling.add(run.id);
      return run;
    }
    return this.#drive(run, async (state) => {
      halt(state, "cancelled", Date.now());
      await this.#saveRun(state);
    });
  }

  /**
   * Carry a finished run on in the workflow as it now stands (see `retryPlan`): a retry keeps the
   * steps up to the first one that changed, in the order the run takes them, and runs the rest
   * again. `options.from` runs that step again although it would be kept, with everything after
   * it. A failed or cancelled run can be retried, and a succeeded one when that leaves a step to
   * run again. `retries` is the run's own count as the caller read it (0 for a run never retried):
   * the retry is of the run as it stood then, and is refused once the run has been retried since,
   * when it may have stopped somewhere else. `options.revision`, when given, is the workflow's as
   * the caller planned the retry: refused once the workflow has changed since. Refused, before
   * anything runs, when a step it would run is sure to fail on a setting. The run is retried once
   * a write has kept it so: until then, and when storage refuses that write, it is as it was.
   */
  async retryRun(id: string, retries: number, options: RetryOptions = {}): Promise<Run> {
    const from = options?.from;
    if (from !== undefined && typeof from !== "string") throw new Error("`from` names the step to run again from, by its id.");
    const revision = options?.revision;
    if (revision !== undefined && typeof revision !== "number") throw new Error("`revision` is the workflow's revision the retry was planned against, a number.");
    const run = this.#requireRun(id);
    if (run.status === "running" || run.status === "waiting") throw new Error("Only a finished run can be retried, and this one is still going: cancel it first, or let it finish.");
    if (retries !== (run.retries ?? 0)) {
      throw new Error("That run has been retried since, and may have stopped somewhere else. Look at where it stands now before retrying it.");
    }
    if (this.#driving.has(id)) throw new Error("That run is busy. Try again in a moment.");
    // Claimed while the workflow and the run's records are read and the retry is kept, so that
    // nothing else drives the run or clears it away meanwhile; let go only for #drive to claim it
    // again with nothing awaited between.
    this.#driving.add(id);
    let staged: RunState;
    try {
      const workflow = await this.#loadWorkflow();
      if (revision !== undefined && revision !== workflow.revision) throw new Error("The workflow has changed since this retry was planned: look at what it would run now.");
      const state = await this.#loadState(run);
      const plan = retryPlan(run, state.graph, workflow, from);
      if ("refused" in plan) throw new Error(plan.refused);
      if (run.status === "succeeded" && !plan.rerun.length) {
        throw new Error("Nothing in this run would run again: it succeeded, and the workflow has not changed in any step it ran. Pass the step to run again from as `from`, or start a new run.");
      }
      // A kept step that passed went the way its port says (a failure carried on, its last).
      const taken = Object.fromEntries(plan.keep.flatMap((nodeId) => {
        const step = run.steps[nodeId];
        return passed(step) && step.port !== undefined ? [[nodeId, step.port]] : [];
      }));
      this.#requireUsable(workflow, run.trigger, "This retry", plan.rerun, taken);
      // What its approvals showed their reviewers stays with those it keeps, and goes with the rest.
      const keep = new Set(plan.keep);
      const approvals = state.graph.nodes.filter((node) => node.kind === "approval").map((node) => node.id);
      const kept = await this.#getMany<JsonValue>(approvals.filter((nodeId) => keep.has(nodeId)).map((nodeId) => reviewKey(id, nodeId)));
      this.#requireRoom(id);
      // Made ready on a copy, which is the run everyone sees once the write that keeps it lands:
      // should storage refuse it, the run is as it was, and the caller hears why.
      staged = { run: structuredClone(run), graph: state.graph, outputs: { ...state.outputs }, unsaved: new Set() };
      const graph: Graph = structuredClone({ nodes: workflow.nodes, edges: workflow.edges });
      const outputs = prepareRetry(staged, plan.keep, graph, workflow.revision);
      await this.#saveRun(staged, { outputs, reviews: approvals.filter((nodeId) => !keep.has(nodeId)), kept: [...kept.values()] });
    } finally {
      this.#driving.delete(id);
    }
    const finished = this.#drive(staged.run, (ready) => advance(ready, this.#host), staged);
    this.ctx.waitUntil(finished.catch(() => {}));
    return finished;
  }

  /**
   * Step `nodeId`'s settings as it now stands in the workflow, worked out against what run `runId`
   * kept, as the step would read them were the run retried from it (see `StepCheck`): only the
   * steps the workflow runs before it are read, any other as null, and `stale` names those it reads
   * that the retry would run again. Nothing runs and nothing is kept: this tries a changed setting
   * on a run's real data before a run is spent on it.
   */
  async checkStep(nodeId: string, runId: string): Promise<StepCheck> {
    const workflow = await this.#loadWorkflow();
    const node = workflow.nodes.find((each) => each.id === nodeId);
    if (!node) throw new Error(`There is no step named ${JSON.stringify(nodeId)}.`);
    return this.#consistent(runId, async (state) => checkStepIn(state, node, workflow));
  }

  /** Answer the approval step a run waits on, and carry the run on. */
  async decide(runId: string, nodeId: string, decision: ApprovalDecision): Promise<Run> {
    const run = this.#requireRun(runId);
    const step = run.steps[String(nodeId)];
    if (run.status !== "waiting" || step?.status !== "waiting" || step.wait?.kind !== "approval") {
      throw new Error("That run is not waiting for an approval at that step.");
    }
    // A run stopped and retried asks again, and the message may say something else by then: an
    // answer to the earlier asking is not an answer to this one. Nor is one that does not say
    // which asking it answers, which may have read the earlier.
    if (decision?.attempt === undefined) {
      throw new Error("Say which asking this answers: pass the `attempt` of the step's wait, as read with what it asks (the run's steps[nodeId].wait).");
    }
    if (decision.attempt !== step.wait.attempt) {
      throw new Error("That approval has been asked again since: the run was stopped and retried. Look at what it asks now before answering.");
    }
    const approved = decision?.approved === true;
    const comment = String(decision?.comment ?? "").slice(0, 2_000);
    const finished = this.#drive(run, (state) =>
      resume(state, this.#host, String(nodeId), { output: { approved, comment }, port: approved ? "approved" : "rejected" }));
    this.ctx.waitUntil(finished.catch(() => {}));
    return finished;
  }

  // Keeps the newest finished runs; a run in progress or waiting, or one a call has claimed (a
  // retry about to start), is never dropped.
  async #prune(keep = MAX_RUNS): Promise<void> {
    const finished = this.#runIds.filter((id) => {
      const status = this.#runs.get(id)!.status;
      return status !== "running" && status !== "waiting" && !this.#driving.has(id);
    });
    const gone = finished.slice(keep);
    if (!gone.length) return;
    const dropped = new Set(gone);
    for (const id of gone) {
      this.#runs.delete(id);
      this.#kept.delete(id);
      this.#purging.add(id);
    }
    this.#runIds = this.#runIds.filter((id) => !dropped.has(id));
    // The history without them and the note of what is left to delete go in one write.
    await this.ctx.storage.put({ [RUN_IDS_KEY]: this.#runIds, [PURGE_KEY]: [...this.#purging] });
    this.#broadcast({ type: "runsRemoved", ids: gone });
    await this.#purge();
  }

  // Deletes what is kept of runs the history no longer lists. Their ids stay noted in storage
  // until it is done, and a run's record, which names the steps whose outputs are kept, is the
  // last of its keys to go: a restart part-way through finds what is left and finishes.
  async #purge(): Promise<void> {
    if (!this.#purging.size) return;
    for (const id of [...this.#purging]) {
      const run = await this.ctx.storage.get<Run>(runKey(id));
      if (run) {
        // Found by their keys, so those of steps a retry dropped go as well.
        const kept = [...(await this.ctx.storage.list({ prefix: outputKey(id, "") })).keys(), ...(await this.ctx.storage.list({ prefix: reviewKey(id, "") })).keys()];
        await this.#deleteMany([...kept, graphKey(id), imagesKey(id), runKey(id)]);
      }
      this.#purging.delete(id);
      // Its outputs are gone, and so is what they held of the images.
      const listed = this.#images.delete(id);
      if (this.#naming.delete(id) || listed) this.#sweepDue = true;
    }
    if (this.#purging.size) await this.ctx.storage.put(PURGE_KEY, [...this.#purging]);
    else await this.ctx.storage.delete(PURGE_KEY);
  }

  /** Forget every finished run. */
  async clearRuns(): Promise<void> {
    await this.#prune(0);
    await this.#sweep();
  }

  /* ── Steps ────────────────────────────────────────────────────────────── */

  #binding(name: unknown, what: string): any {
    const names = this.#bindingNames();
    if (typeof name !== "string" || name === "") throw new Error(`Choose ${what} for this step.`);
    if (!names.includes(name)) throw new Error(noSuchConnection(name, names));
    return this.env[name];
  }

  // What a connection answered, as the JSON a step hands on: refused as soon as it is seen to be
  // too long, before the rest of it is copied. Its images are kept whole, to be lifted (#lift).
  #bounded(value: unknown): JsonValue {
    try {
      return toJson(value, MAX_OUTPUT_CHARS, { left: MAX_IMAGES_CHARS });
    } catch (error) {
      if (!(error instanceof TooLarge)) throw error;
      throw new Error(`The answer is too large to pass on: a step may hand on ${MAX_OUTPUT_CHARS / 1000} KB. Ask the connection for less. The call itself was made, and a retry makes it again.`);
    }
  }

  // A step, done (#perform), with the images in what it hands on kept apart (see "Images").
  async #execute(node: WorkflowNode, scope: Scope, run: Run): Promise<StepOutcome> {
    const outcome = await this.#perform(node, scope, run);
    return "output" in outcome ? { ...outcome, output: await this.#lift(outcome.output, run.id) } : outcome;
  }

  // What each kind of step does. A rejection fails the step with its message.
  async #perform(node: WorkflowNode, scope: Scope, run: Run): Promise<StepOutcome> {
    const { config } = node;
    switch (node.kind) {
      case "call": {
        const binding = this.#binding(config.binding, "a connection");
        const path = String(config.method).trim().split(".");
        if (!path.every((part) => /^[A-Za-z_$][\w$]*$/.test(part))) {
          throw new Error("Give the method's name, like search, or two names joined by a dot to reach into the connection.");
        }
        const inherited = path.find(isInherited);
        if (inherited !== undefined) throw new Error(`"${inherited}" is not part of a connection's API, so a step cannot call it.`);
        const args = renderJson(String(config.args), scope);
        if (!Array.isArray(args)) throw new Error("The arguments must be a JSON array, one item per argument: [] for none.");
        let target = binding;
        for (const part of path.slice(0, -1)) target = target?.[part];
        const name = path[path.length - 1];
        if (typeof target?.[name] !== "function") throw new Error(`"${config.binding}" has no method "${config.method}".`);
        // What is recorded keeps the references; what is sent, the images.
        const sent = (await this.#handOut(args)) as JsonValue[];
        // Called where it is read, on its receiver: a connection is a remote stub, on which a
        // method's own members (its `apply`) would be looked up remotely as well.
        const result = await withTimeout(target[name](...sent), `${config.binding}.${config.method}`);
        try {
          return { output: this.#bounded(result), input: { connection: config.binding, method: config.method, arguments: args } };
        } finally {
          release(result);
        }
      }
      case "ai": {
        const model = this.#binding(config.binding, "an AI model connection");
        const prompt = renderTemplate(String(config.prompt), scope);
        if (!prompt.trim()) throw new Error("The prompt is empty.");
        const systemPrompt = renderTemplate(String(config.system), scope);
        const answer = await withTimeout(model.run(systemPrompt.trim() ? { prompt, systemPrompt } : { prompt }), "The model");
        const text = typeof answer === "string" ? answer : JSON.stringify(this.#bounded(answer));
        return { output: config.json ? parseModelJson(text) : text, input: { prompt, systemPrompt } };
      }
      case "agent": {
        const spawner = this.#binding(config.binding, "an agent spawner connection");
        const title = renderTemplate(String(config.title), scope).trim().slice(0, 120) || node.title;
        const task = renderTemplate(String(config.prompt), scope);
        if (!task.trim()) throw new Error("The task is empty.");
        const input = { title, task };
        if (!config.wait) {
          release(await withTimeout(spawner.spawn(title, task), "The agent spawner"));
          return { output: { started: true }, input };
        }
        // The agent answers through a stub that outlives this call: restoring it names the run,
        // the step and this attempt, so a late answer to an earlier attempt is refused. Each stub
        // here is this call's own to release: the agent keeps a copy of `done` it was handed, and
        // the agent's stub (pipelined, not awaited) is one apart from the stub of the spawned chat.
        const attempt = newId("a");
        const key = `${run.id}:${node.id}`;
        const done = await this.ctx.restore({ type: "agentDone", run: run.id, node: node.id, attempt });
        this.#starting.set(key, attempt);
        try {
          const spawned = await withTimeout(spawner.spawnAgent(title, { types: AGENT_TYPES, mainType: "WorkflowStepAgent" }), "The agent spawner");
          const agent = spawned.getAgent();
          try {
            // What runStep answers is released as it comes, whatever becomes of the chat token.
            const [, chatToken] = await Promise.all([agent.runStep(task, done).then(release), spawned.getChatToken()]);
            // An agent may answer before runStep returns, and there is then nothing to wait for.
            const early = this.#early.get(key);
            if (early && "error" in early) throw early.error;
            if (early) return { output: early.output, input };
            return { wait: { kind: "agent", chatToken: typeof chatToken === "string" ? chatToken : undefined, attempt }, input };
          } finally {
            release(agent);
            release(spawned);
          }
        } finally {
          this.#starting.delete(key);
          this.#early.delete(key);
          release(done);
        }
      }
      case "condition": {
        const expression = String(config.expression).trim();
        if (!expression) throw new Error("The condition is empty.");
        const result = !!evaluate(expression, scope);
        return { output: { result }, port: result ? "true" : "false", input: { expression } };
      }
      case "set":
        return { output: renderJson(String(config.value), scope) };
      case "approval": {
        const message = renderTemplate(String(config.message), scope).slice(0, 4_000);
        // Worked out now, and kept with the write that has the step wait (#saveRun), as the
        // reviewer sees it from then on: one that cannot be worked out fails the step.
        const review = this.#review(node, scope);
        const show = review === undefined ? undefined : ((await this.#lift(review, run.id)) as JsonValue);
        let asking = this.#asking.get(run.id);
        if (!asking) this.#asking.set(run.id, (asking = new Map()));
        asking.set(node.id, show);
        return { wait: { kind: "approval", message, attempt: newId("a") }, input: show === undefined ? { message } : { message, show } };
      }
      case "code": {
        const name = String(config.step);
        const step = Object.hasOwn(CUSTOM_STEPS, name) ? CUSTOM_STEPS[name] : undefined;
        if (!step) throw new Error(noSuchCustomStep(name, Object.keys(CUSTOM_STEPS)));
        const input = renderJson(String(config.input), scope);
        // In one order, by name, whatever the graph's: a retry keeps this step's output while the
        // workflow has the same steps (retryPlan), however it lists them, so code that reads the
        // order must read the same one. `trigger` and `run` come last.
        const names = Object.keys(scope).filter((key) => key !== "trigger" && key !== "run").sort();
        const ordered: Scope = Object.fromEntries([...names, "trigger", "run"].map((key) => [key, scope[key]]));
        const output = await withTimeout(step.run(await this.#handOut(input), { env: this.env, run: { id: run.id, trigger: run.trigger }, scope: ordered }), `The custom step "${name}"`);
        return { output, input };
      }
      default:
        throw new Error(`A ${kindSpec(node.kind).label.toLowerCase()} starts a run; it is not a step.`);
    }
  }

  /* ── Images ───────────────────────────────────────────────────────────── */

  // An image a step hands on (see lib/assets.ts) is kept once, by its hash, under `image:<hash>`
  // (see StoredImage) and `imagepart:<hash>:<n>`, and the output refers to it. A run's
  // `images:<id>`, written with its outputs and reviews, lists the images they refer to, and
  // `#images` holds those lists. What keeps a reference from dangling:
  //
  // - An image is written, its record marked written last, before anything that refers to it.
  //   Only an image found whole (`#found`) is counted in a run's list: one this lift wrote to the
  //   end, or one marked written when it looked. A reference to anything else is text, which no
  //   list names, and every reference handed on as it came is looked for again.
  // - From before an image is written or looked for until the run's write refers to it, it is
  //   reserved (`#held`) by the run or by the start of one. A reservation whose write failed, or
  //   whose image was not found, is let go of then, and the sweep is due.
  // - A sweep deletes only an image that neither a kept run's list nor a reservation names,
  //   decided with nothing awaited between that and the deletes being issued. One reserved after
  //   that is looked for after the deletes, so it is not found, and is written again.
  // - A run's list (`#images`) is replaced only once the write that holds it lands. What a write
  //   was to add counts meanwhile (`#naming`), and should the write fail, each later write of the
  //   run names it again, until one lands; the list goes when the run's records are purged.
  //
  // An image whose run was never kept, or whose write failed or a restart cut off, is named by no
  // list, and a sweep deletes it: one follows a run that left an image no run's, and every start.

  // `value` with its images kept and replaced by references, for a step to hand on, reserved for
  // `holder` until its run's write refers to them, as are the whole images it refers to already.
  // A value too large whatever its images is left as it is, for the engine to refuse as it
  // refuses any output too large.
  async #lift(value: unknown, holder: string): Promise<unknown> {
    let json: JsonValue;
    try {
      json = toJson(value, MAX_OUTPUT_CHARS, { left: MAX_IMAGES_CHARS });
    } catch (error) {
      if (error instanceof TooLarge) return value;
      throw error;
    }
    const lifted = await liftImages(json);
    // What this lift wrote to the end, or found written: refused here should a write fail.
    for (const [hash, dataUrl] of lifted.images) await this.#keepImage(hash, dataUrl, holder);
    // Each reference it came with is looked for, however `holder` held it before: reserved
    // first, all read at once, and let go of unless the image is whole (or its write under way
    // lands).
    const named = [...assetsIn([json])].filter((hash) => !lifted.images.has(hash));
    const writing = named.map((hash) => this.#imageWrites.get(hash));
    for (const hash of named) this.#reserve(holder, hash);
    const records = await this.#getMany<StoredImage>(named.map((hash) => IMAGE_PREFIX + hash));
    for (const [at, hash] of named.entries()) {
      const write = writing[at];
      const whole = write ? await write.then(() => true, () => false) : records.get(IMAGE_PREFIX + hash)?.written === true;
      if (whole) this.#find(holder, hash);
      else this.#unreserve(holder, hash);
    }
    return lifted.value;
  }

  // Reserves the image `hash` for `holder`, and writes it unless it is written already: a write
  // of it under way is waited for, and should that one fail, this writes it. Should this one
  // fail, the reservation is let go of, and the failure is the caller's.
  async #keepImage(hash: string, dataUrl: string, holder: string): Promise<void> {
    this.#reserve(holder, hash);
    try {
      const writing = this.#imageWrites.get(hash);
      const landed = writing !== undefined && (await writing.then(() => true, () => false));
      if (!landed && (await this.ctx.storage.get<StoredImage>(IMAGE_PREFIX + hash))?.written !== true) {
        await (this.#imageWrites.get(hash) ?? this.#writeImage(hash, dataUrl));
      }
      this.#find(holder, hash);
    } catch (error) {
      this.#unreserve(holder, hash);
      throw error;
    }
  }

  #writeImage(hash: string, dataUrl: string): Promise<void> {
    this.#sweepDue = true;
    const write = (async () => {
      const parts = Math.ceil(dataUrl.length / IMAGE_PART_CHARS);
      // Marked unwritten first: a write cut off part-way leaves a record the sweep finds, with
      // how many parts to delete.
      await this.ctx.storage.put(IMAGE_PREFIX + hash, { parts, written: false } satisfies StoredImage);
      for (let at = 0; at < parts; at += KEY_BATCH) {
        const batch: Record<string, string> = {};
        for (let part = at; part < Math.min(parts, at + KEY_BATCH); part++) {
          batch[imagePartKey(hash, part)] = dataUrl.slice(part * IMAGE_PART_CHARS, (part + 1) * IMAGE_PART_CHARS);
        }
        await this.ctx.storage.put(batch);
      }
      await this.ctx.storage.put(IMAGE_PREFIX + hash, { parts, written: true } satisfies StoredImage);
    })().finally(() => this.#imageWrites.delete(hash));
    this.#imageWrites.set(hash, write);
    return write;
  }

  #reserve(holder: string, hash: string): void {
    let held = this.#held.get(holder);
    if (!held) this.#held.set(holder, (held = new Set()));
    held.add(hash);
  }

  #find(holder: string, hash: string): void {
    let found = this.#found.get(holder);
    if (!found) this.#found.set(holder, (found = new Set()));
    found.add(hash);
  }

  // Lets go of `holder`'s reservation of an image that is not whole, which may now be no one's.
  #unreserve(holder: string, hash: string): void {
    this.#held.get(holder)?.delete(hash);
    this.#found.get(holder)?.delete(hash);
    this.#sweepDue = true;
  }

  #isFound(hash: string): boolean {
    return [...this.#found.values()].some((hashes) => hashes.has(hash));
  }

  // Lets go of what `holder` reserved. What no kept run's list names is then no one's: the next
  // sweep looks for it, its write having failed or the run that was to keep it not having been kept.
  #letGo(holder: string): void {
    const held = this.#held.get(holder);
    this.#held.delete(holder);
    this.#found.delete(holder);
    if (held && [...held].some((hash) => ![...this.#images.values()].some((hashes) => hashes.has(hash)))) this.#sweepDue = true;
  }

  // Deletes the images nothing refers to (see "Images" above), when one may have been left so.
  async #sweep(): Promise<void> {
    if (!this.#sweepDue) return;
    this.#sweepDue = false;
    try {
      const stored = await this.ctx.storage.list<StoredImage>({ prefix: IMAGE_PREFIX });
      const used = new Set([...this.#images.values(), ...this.#naming.values(), ...this.#held.values()].flatMap((hashes) => [...hashes]));
      const keys: string[] = [];
      for (const [key, image] of stored) {
        const hash = key.slice(IMAGE_PREFIX.length);
        if (used.has(hash) || this.#imageWrites.has(hash)) continue;
        for (let part = 0; part < image.parts; part++) keys.push(imagePartKey(hash, part));
        // The record last: a sweep cut off part-way leaves it for the next to find.
        keys.push(key);
      }
      await this.#deleteAll(keys);
    } catch (error) {
      this.#sweepDue = true;
      throw error;
    }
  }

  /** The image an asset reference (`asset:…`, as a step's output holds one) stands for, as a `data:` URL. */
  async getAsset(ref: string): Promise<string> {
    if (!isAssetRef(ref)) throw new Error("That is not an image's reference: one is asset: and 32 hex digits, as a step's output holds it.");
    const image = await this.#readImage(ref.slice(ASSET_REF.length));
    if (image === undefined) throw new Error(`There is no image ${ref}: no kept run refers to it any more, or it never was one.`);
    return image;
  }

  // The image kept under `hash`, as a `data:` URL; undefined when it is not there whole.
  async #readImage(hash: string): Promise<string | undefined> {
    const image = await this.ctx.storage.get<StoredImage>(IMAGE_PREFIX + hash);
    const keys = image?.written ? Array.from({ length: image.parts }, (_, part) => imagePartKey(hash, part)) : [];
    const stored = await this.#getMany<string>(keys);
    if (!keys.length || keys.some((key) => typeof stored.get(key) !== "string")) return undefined;
    return keys.map((key) => stored.get(key)!).join("");
  }

  // `value` as a step hands it outside the workflow, with the images it refers to whole (see
  // handOutImages): what is there has no way to read a reference. Refused, before anything is
  // handed on, when they come to more than a step may hand on. Each image is reserved before it
  // is read, so a sweep does not take it away part-way through (one that took it before is not
  // found, and its reference goes as text), and let go of once all is read.
  async #handOut(value: JsonValue): Promise<JsonValue> {
    const holder = newId("h");
    try {
      return await handOutImages(value, (hash) => {
        this.#reserve(holder, hash);
        return this.#readImage(hash);
      });
    } finally {
      this.#letGo(holder);
    }
  }

  /* ── Triggers and waits ───────────────────────────────────────────────── */

  /**
   * Register a schedule trigger with its Scheduled Tasks connection, as the trigger is now set.
   * The registration is a hook the user then enables under Connections; the answer's `label` is
   * the mark that hook carries there, `superseded` the marks of the trigger's earlier hooks,
   * which start nothing from now on, and `describe()` gives the registration that stands. Registering again after a
   * change makes a new hook; the earlier one stops starting runs and can be deleted there. A
   * registration refused (the trigger changed while it was made) leaves the earlier one as it
   * was. With `born`, refused unless the trigger is still the step that came to be at that revision.
   */
  async registerSchedule(nodeId: string, born?: number): Promise<ScheduleState> {
    const workflow = await this.#loadWorkflow();
    const node = workflow.nodes.find((each) => each.id === nodeId);
    if (node?.kind !== "schedule") throw new Error(`There is no schedule trigger named ${JSON.stringify(nodeId)}.`);
    this.#requireStep(workflow, node.id, born);
    const scheduler = this.#binding(node.config.binding, "a Scheduled Tasks connection");
    const { cadence } = node.config;
    const timeZone = String(node.config.timeZone).trim();
    const byDay = String(node.config.days).split(",").filter(Boolean);
    // Every registration of a trigger makes a hook, and the user is to turn on the latest and
    // delete the others, which look alike and may look like another trigger's: each is marked
    // where the Connections tab shows it, first in its title, and says whose it is. No two
    // registrations this gadget knows of share a mark, those being made at once included.
    if (cadence !== "interval" && !timeZone) throw new Error("Set the trigger's time zone first, such as America/Chicago.");
    if (cadence === "weekly" && !byDay.length) throw new Error("Pick at least one day for the trigger.");
    const stored = Object.values(await this.#hooks()).flatMap((hook) => labelsOf(hook.schedule));
    const label = newLabel([...stored, ...this.#labelling]);
    this.#labelling.add(label);
    const at = `${String(node.config.hour).padStart(2, "0")}:${String(node.config.minute).padStart(2, "0")} ${timeZone}`;
    const timetable = cadence === "interval"
      ? `every ${node.config.everyMinutes} minutes`
      : cadence === "hourly"
        ? `hourly at minute ${node.config.minute}, ${timeZone}`
        : cadence === "daily" ? `daily at ${at}` : `${byDay.join(", ")} at ${at}`;
    const options = {
      title: `${label} · ${node.title.slice(0, 80)}`,
      description: `Registration ${label} of the trigger "${node.id}", ${timetable}. Starts a run of this workflow.`,
    };

    // A new key each time: the hook of an earlier registration stops starting runs.
    const key = newId("k");
    const order = ++this.#registrations;
    this.#registering.set(key, node.id);
    // This object's own stub for the hook, which the connection takes a stub of its own from.
    let callback: unknown;
    try {
      callback = await this.ctx.restore({ type: "trigger", node: node.id, key } satisfies TriggerParams);
      let scheduleId: unknown;
      if (cadence === "interval") {
        scheduleId = await scheduler.every(Number(node.config.everyMinutes) * 60_000, callback, options);
      } else {
        const minute = Number(node.config.minute);
        const hour = Number(node.config.hour);
        const rule = cadence === "hourly"
          ? { timeZone, freq: "hourly", minute }
          : cadence === "daily"
            ? { timeZone, freq: "daily", hour, minute }
            : { timeZone, freq: "weekly", byDay, hour, minute };
        scheduleId = await scheduler.calendarAt(rule, callback, options);
      }

      const made = { scheduleId: String(scheduleId), signature: scheduleSignature(node), registeredAt: Date.now(), label };
      return await this.mutations.run(async () => {
        // The connection may have taken a while to answer, and an edit that removed, renamed or
        // replaced the trigger meanwhile called this off: the hook is not that step's to keep.
        if (!this.#registering.has(key)) {
          throw new Error(`"${node.id}" was removed or renamed while it was being registered, so the hook made for it (marked ${label}) starts nothing. Delete that hook under Connections, and register the trigger as it now is.`);
        }
        // Nor is it to replace a registration asked for after it, which the connection answered first.
        if ((this.#registered.get(node.id) ?? 0) > order) {
          throw new Error(`"${node.id}" was registered again while this registration was being made, and the later one stands: the hook this one made (marked ${label}) starts nothing. Delete that hook under Connections.`);
        }
        // Nor is it kept when the trigger's settings changed while the connection answered: the
        // hook is for a timetable the trigger no longer has, and keeping it would end the
        // registration before it, whose hook may be the one that is turned on.
        const now = await this.#loadWorkflow();
        const trigger = now.nodes.find((each) => each.id === node.id);
        if (!trigger || scheduleSignature(trigger) !== made.signature) {
          throw new Error(`"${node.id}" was changed while it was being registered, so the hook just made (marked ${label}) starts nothing, and what was registered before stands. Delete that hook under Connections, and register the trigger as it now is.`);
        }
        const hooks = await this.#hooks();
        // The registration this one takes the place of, and those before it, start nothing from
        // now on: their labels are kept, to say which hooks those are.
        const superseded = labelsOf(Object.hasOwn(hooks, node.id) ? hooks[node.id].schedule : undefined).slice(0, MAX_SUPERSEDED);
        const schedule = { ...made, superseded };
        await this.ctx.storage.put(HOOKS_KEY, { ...hooks, [node.id]: { key, schedule } satisfies StoredHook });
        if (Object.hasOwn(hooks, node.id)) await this.#forgetFirings([hooks[node.id].key]);
        this.#registered.set(node.id, order);
        await this.#announceSurroundings(now);
        return { scheduleId: schedule.scheduleId, label, superseded, current: true, registeredAt: schedule.registeredAt };
      });
    } finally {
      release(callback);
      this.#labelling.delete(label);
      this.#registering.delete(key);
    }
  }

  /**
   * What to restore a manual or event trigger's persistent stub from, to hand a connection's hook
   * (see the README, Triggers): `await rpc[restore](await rpc.triggerParams(nodeId))`, `rpc` being
   * `env.MY_WORKFLOW.rpc`; the connection takes that stub itself, not a promise for it.
   * The stub starts runs from that trigger for as long as the step stays: removing or renaming
   * the step ends it. A schedule trigger is registered with `registerSchedule` instead. With
   * `born`, refused unless the trigger is still the step that came to be at that revision.
   */
  triggerParams(nodeId: string, born?: number): Promise<TriggerParams> {
    return this.mutations.run(async () => {
      const workflow = await this.#loadWorkflow();
      const node = workflow.nodes.find((each) => each.id === nodeId);
      if (!node || !isTrigger(node.kind)) throw new Error(`There is no trigger named ${JSON.stringify(nodeId)}.`);
      this.#requireStep(workflow, node.id, born);
      if (node.kind === "schedule") throw new Error("A schedule trigger is registered with registerSchedule(nodeId), which makes its hook.");
      const hooks = await this.#hooks();
      const key = Object.hasOwn(hooks, node.id) ? hooks[node.id].key : newId("k");
      if (!Object.hasOwn(hooks, node.id)) await this.ctx.storage.put(HOOKS_KEY, { ...hooks, [node.id]: { key } satisfies StoredHook });
      return { type: "trigger", node: node.id, key };
    });
  }

  // A trigger's event arrived: start a run from it, and wait for the run so that the call that
  // delivered the event keeps this object running. A run that fails is in the history, and the
  // delivery itself succeeded. A run that could not be started at all (as many are open as may
  // be) rejects the delivery instead, with nothing marked, for the sender to deliver again.
  async #fire(nodeId: string, key: unknown, payload: unknown, delivery?: Delivery): Promise<void> {
    const workflow = await this.#loadWorkflow();
    const node = workflow.nodes.find((each) => each.id === nodeId);
    if (!node || !isTrigger(node.kind)) return;
    // Only a stub made for this trigger as it now stands starts runs: not one made for a step
    // since removed that had its name, nor a schedule's registration before its latest. (A
    // registration made before the trigger's settings changed is still its latest, and keeps
    // firing at the old times until its hook is deleted.)
    const hooks = await this.#hooks();
    if (typeof key !== "string" || !Object.hasOwn(hooks, node.id) || hooks[node.id].key !== key) return;
    if (delivery === undefined) {
      await this.#start(workflow, node, payload);
      return;
    }
    // A delivery made again (by the scheduler, or by a connection that delivers a message or an
    // event more than once) names the same firing: run it once. One that comes while the first
    // is still being answered shares its outcome, a run that was not kept included. What a
    // connection names a delivery by is its own, and the same message may rightly start a run
    // from each trigger it is delivered to: a firing is known again within its trigger's hook
    // and kind of hook, and only that trigger's deliveries of that kind push it out of memory.
    const firing: Firing = { scope: `${key}:${delivery.kind}`, id: delivery.id };
    if ((await this.#firings(firing.scope)).includes(firing.id)) return;
    const answering = `${firing.scope}\n${firing.id}`;
    let answer = this.#answering.get(answering);
    if (!answer) {
      answer = this.#start(workflow, node, payload, firing).finally(() => this.#answering.delete(answering));
      this.#answering.set(answering, answer);
    }
    await answer;
  }

  // An agent step's agent reported its outcome.
  async #agentDone(runId: string, nodeId: string, attempt: unknown, outcome: AgentOutcome): Promise<void> {
    const key = `${runId}:${nodeId}`;
    // Still being started (the agent answered from inside runStep): the step takes the outcome
    // when the start returns. The first answer stands.
    if (this.#starting.get(key) === attempt) {
      if (!this.#early.has(key)) this.#early.set(key, outcome);
      return;
    }
    const waiting = () => {
      const step = this.#runs.get(runId)?.steps[nodeId];
      return step?.status === "waiting" && step.wait?.kind === "agent" && step.wait.attempt === attempt;
    };
    // The call that marked the step as waiting may not have let go of the run yet.
    for (let tries = 0; tries < 50 && waiting() && this.#driving.has(runId); tries++) await sleep(100);
    const run = this.#runs.get(runId);
    if (!run || !waiting()) {
      throw new Error("The workflow is no longer waiting for this step: it was answered already, or its run was cancelled, retried or cleared.");
    }
    await this.#drive(run, async (state) => {
      let settled = outcome;
      if ("output" in outcome) {
        // Kept as any step's output is: a result too large or with too large an image fails the step.
        try {
          settled = { output: await this.#lift(outcome.output, runId) };
        } catch (error) {
          settled = { error };
        }
      }
      await resume(state, this.#host, nodeId, settled);
    });
  }

  // The persistent stubs this gadget hands out: a trigger's callback, which a connection calls
  // when its event occurs, and an agent step's completion, which the agent calls when it is done.
  async [restore](params: unknown): Promise<RpcTarget> {
    if (isRecord(params) && params.type === "trigger" && typeof params.node === "string") {
      const { node, key } = params;
      return new TriggerCallback((payload, delivery) => this.#fire(node, key, payload, delivery));
    }
    if (isRecord(params) && params.type === "agentDone" && typeof params.run === "string" && typeof params.node === "string") {
      const { run, node, attempt } = params;
      return new StepCompletion((outcome) => this.#agentDone(run, node, attempt, outcome));
    }
    throw new TypeError("Unknown restore parameters.");
  }
}

/** A delivery its sender names, by the kind of hook it came by and the sender's `id` for it. */
interface Delivery {
  kind: (typeof FIRING_KINDS)[number];
  id: string;
}

/**
 * A delivery as a trigger knows it again: `id` within `scope`, which is the key the trigger's
 * stubs carry and the kind of hook, joined by a colon.
 */
interface Firing {
  scope: string;
  id: string;
}

// The delivery of `kind` its sender names `id`; none when the id is not one to know it again by.
function named(kind: Delivery["kind"], id: unknown): Delivery | undefined {
  const text = typeof id === "string" || typeof id === "number" ? String(id) : "";
  return text !== "" && text.length <= MAX_FIRING_ID_CHARS ? { kind, id: text } : undefined;
}

// The newest of `firings` (newest first) that are remembered: so many, and no more text than may be kept.
function remembered(firings: string[]): string[] {
  let chars = 0;
  const kept = firings.slice(0, MAX_FIRINGS);
  const fits = kept.findIndex((id) => (chars += id.length) > MAX_FIRINGS_CHARS);
  return fits < 0 ? kept : kept.slice(0, fits);
}

/**
 * What a trigger hands a connection to call when its event occurs. It answers to every
 * connection's hook method, so one trigger works with any of them: Scheduled Tasks
 * (`onSchedule`), Email (`receiveEmail`), Gmail, Outlook and Google Chat (`receiveMessage`),
 * GitHub and PagerDuty (`receiveEvent`). The event becomes the run's `{{trigger}}`.
 *
 * Those connections may deliver a message or an event more than once, and each names it by an id
 * for the receiver to know it again by. A delivery so named starts one run, however often it is
 * made (see `#fire`); one with no id (an inbound email, or `fire` given none) starts a run each time.
 */
class TriggerCallback extends RpcTarget {
  #fire: (payload: unknown, delivery?: Delivery) => Promise<void>;

  constructor(fire: (payload: unknown, delivery?: Delivery) => Promise<void>) {
    super();
    this.#fire = fire;
  }

  onSchedule(firing: unknown): Promise<void> {
    const id = isRecord(firing) && firing.scheduleId !== undefined && firing.runId !== undefined
      ? `${firing.scheduleId}:${firing.runId}`
      : undefined;
    return this.#fire(firing, named("schedule", id));
  }

  receiveEmail(email: unknown): Promise<void> {
    return this.#fire(email);
  }

  // Gmail and Google Chat name a message `info.id`, Outlook `message.id`. (Looked for in that
  // order: beside `info`, `message` is a capability, not data.)
  receiveMessage(entry: unknown): Promise<void> {
    const from = isRecord(entry) ? (isRecord(entry.info) ? entry.info : isRecord(entry.message) ? entry.message : undefined) : undefined;
    return this.#fire(entry, named("message", from?.id));
  }

  // GitHub and PagerDuty name an event `id`.
  receiveEvent(event: unknown): Promise<void> {
    return this.#fire(event, named("event", isRecord(event) ? event.id : undefined));
  }

  /**
   * For a connection whose hook has another name: wrap this in a function with that name. With
   * `id`, what the connection names the delivery by, a delivery made again starts no second run.
   */
  fire(payload: unknown, id?: string): Promise<void> {
    return this.#fire(payload, named("fire", id));
  }
}

/** What an agent step hands its agent to report the outcome with (see AGENT_TYPES). */
class StepCompletion extends RpcTarget {
  #settle: (outcome: AgentOutcome) => Promise<void>;

  constructor(settle: (outcome: AgentOutcome) => Promise<void>) {
    super();
    this.#settle = settle;
  }

  complete(result: unknown): Promise<void> {
    return this.#settle({ output: result });
  }

  fail(reason: unknown): Promise<void> {
    return this.#settle({ error: new Error(String(reason || "The agent could not do the task.")) });
  }
}

/* ── Exports ────────────────────────────────────────────────────────────── */

// An export format as the Workshop lists it: a `server` format is produced by ExportHandler.export.
interface ExportFormat {
  id: string;
  label: string;
  mode: "server" | "browser";
  contentType: string;
  fileExtension: string;
}

const WORKFLOW_EXPORT_FORMATS: ExportFormat[] = [
  { id: "json", label: "Workflow JSON", mode: "server", contentType: "application/json", fileExtension: ".json" },
];

export class ExportHandler extends WorkerEntrypoint {
  async getExportFormats(): Promise<ExportFormat[]> {
    return WORKFLOW_EXPORT_FORMATS;
  }

  // The steps and connections, in the shape setWorkflow() takes back.
  async export(gadget: GadgetStub, id: string): Promise<ReadableStream<Uint8Array>> {
    if (id !== "json") throw new Error("Unsupported workflow export format: " + id);
    const { nodes, edges } = await gadget.getWorkflow();
    return new Response(JSON.stringify({ nodes, edges }, null, 2)).body!;
  }
}
