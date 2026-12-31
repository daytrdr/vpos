/**
 * The contract between the Workflow gadget's two halves: the graph `server.ts` stores and
 * broadcasts, the runs it records, and the RPC surface `client.ts` and agents call. Type-only --
 * both entries import it with `import type`, so nothing here ships in the bundled gadget.
 */

/** A value steps exchange. Every step's output is normalized to this before it is stored. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/* ── The graph ──────────────────────────────────────────────────────────── */

/**
 * What a node does. Three start a run (`manual`, `schedule`, `event`); the rest are steps.
 * `lib/graph.ts` holds each kind's ports and settings.
 */
export type NodeKind =
  | "manual"
  | "schedule"
  | "event"
  | "call"
  | "ai"
  | "agent"
  | "condition"
  | "set"
  | "approval"
  | "code";

/** A node's settings: one value per field its kind declares (see `KindSpec.fields`). */
export type NodeConfig = Record<string, string | number | boolean>;

/** One box on the canvas. */
export interface WorkflowNode {
  /**
   * Names the node in expressions (`{{fetch_issue.title}}`) and in edges: a lowercase identifier,
   * unique in the workflow.
   */
  id: string;
  kind: NodeKind;
  /** The label on the box. */
  title: string;
  /** Top-left corner on the canvas, in canvas pixels. */
  x: number;
  y: number;
  config: NodeConfig;
  /** When the step fails: carry on with `{ error }` as its output instead of failing the run. */
  continueOnError?: boolean;
}

/** A connection from one of `from`'s output ports to `to`. */
export interface WorkflowEdge {
  id: string;
  from: string;
  /** Which of the source's output ports: `out`, or a branching kind's `true`/`false`, `approved`/`rejected`. */
  port: string;
  to: string;
}

/** The nodes and edges alone: what an edit produces and a run executes. */
export interface Graph {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

/** The stored workflow. `revision` counts accepted edits. */
export interface Workflow extends Graph {
  revision: number;
  /**
   * The revision each node came to be at, by its id. It tells a node from another that later took
   * its id: one removed and added again, renamed, or put there by a replacement of the workflow.
   */
  born: Record<string, number>;
  lastModified: number;
}

/* ── Edits ──────────────────────────────────────────────────────────────── */

/** A node as an edit describes it: everything but the kind may be left to its default. */
export interface NodeInput {
  kind: NodeKind;
  id?: string;
  title?: string;
  x?: number;
  y?: number;
  config?: Record<string, unknown>;
  continueOnError?: boolean;
}

/** What `updateNode` may change. A new `id` renames the node, in edges and in expressions. */
export interface NodePatch {
  id?: string;
  title?: string;
  x?: number;
  y?: number;
  /** Merged into the node's settings key by key. */
  config?: Record<string, unknown>;
  continueOnError?: boolean;
}

/** One change to the graph. A batch of them applies together or not at all. */
export type GraphOp =
  | { op: "addNode"; node: NodeInput }
  /** With `born`, refused unless the node is still the one that came to be at that revision (see `Workflow.born`). */
  | { op: "updateNode"; id: string; patch: NodePatch; born?: number }
  | { op: "moveNodes"; positions: Record<string, { x: number; y: number }> }
  | { op: "removeNodes"; ids: string[] }
  | { op: "addEdge"; from: string; to: string; port?: string }
  | { op: "removeEdges"; ids: string[] }
  | { op: "replace"; nodes: NodeInput[]; edges: EdgeInput[] };

/** An edge as an edit describes it. */
export interface EdgeInput {
  from: string;
  to: string;
  port?: string;
}

/**
 * Why a step's setting cannot be used as it stands: an expression that cannot be read, a name no
 * step has, a connection the gadget lacks. `field` is the setting's key (see `KindSpec.fields`).
 */
export interface Problem {
  node: string;
  field: string;
  problem: string;
}

/**
 * The answer to an edit: the workflow it left, the ids of the nodes it added, in order, and every
 * problem in the workflow as it now stands -- the edit's own and any that were there before -- so
 * that whoever edits hears of a setting no run could use before a run is spent finding it.
 */
export interface EditResult {
  workflow: Workflow;
  created: string[];
  problems: Problem[];
}

/* ── Runs ───────────────────────────────────────────────────────────────── */

export type RunStatus = "running" | "waiting" | "succeeded" | "failed" | "cancelled";
export type StepStatus = "pending" | "running" | "waiting" | "succeeded" | "failed" | "skipped";

/** What a waiting step waits for. */
export type StepWait =
  /**
   * `attempt` names this asking: a run cancelled and retried asks again, under another. What the
   * step shows its reviewer beside the message is in `RunDetail.reviews`.
   */
  | { kind: "approval"; message: string; attempt: string }
  | { kind: "agent"; chatToken?: string; attempt: string };

/** One node's part in a run. */
export interface StepState {
  status: StepStatus;
  startedAt?: number;
  finishedAt?: number;
  /** The output port the step chose, which decides the edges the run follows from it. */
  port?: string;
  /** Why it failed. A failed step with `continued` let the run carry on. */
  error?: string;
  continued?: boolean;
  /** The step's resolved settings and its output, as JSON text cut to a preview's length. */
  input?: string;
  output?: string;
  /** How long the whole output is, as JSON text. */
  size?: number;
  wait?: StepWait;
}

/**
 * A run: one pass through the graph as it was when the run started, or, once retried, as it was
 * at the last retry (see `retryRun`).
 */
export interface Run {
  id: string;
  /** The trigger node that started it. */
  trigger: string;
  status: RunStatus;
  startedAt: number;
  finishedAt?: number;
  /** The workflow revision it executes: the one it started at, or the one its last retry took up. */
  revision: number;
  /** Who asked for it, when the caller said (see `RunOptions.sender`). */
  sender?: string;
  /** How many times it has been retried; absent for none. `retryRun` takes it back, to retry the run as it stopped this time. */
  retries?: number;
  /** Why the run failed. */
  error?: string;
  /**
   * The steps that had begun to act outside the workflow (on a connection, through an agent, in
   * custom code) when a retry forgot them, and that no attempt has begun again since: what they
   * did is done, though `steps` no longer says they ran. The most recent few; absent for none.
   */
  acted?: ActedStep[];
  /** By node id. A node the run cannot reach has no entry. */
  steps: Record<string, StepState>;
}

/** A step a run remembers having begun, by the name and title it had then (see `Run.acted`). */
export interface ActedStep {
  id: string;
  title: string;
}

/** A run with the graph it executes, as `getRun` returns it. */
export interface RunDetail extends Run {
  graph: Graph;
  /** Each finished step's whole output, by node id. An image in one is an asset reference (see `getAsset`). */
  outputs: Record<string, JsonValue>;
  /**
   * What each approval step that has asked puts before its reviewer, by node id: its "Show the
   * reviewer" setting as the run's outputs resolve it. Absent for a step that shows nothing.
   */
  reviews: Record<string, JsonValue>;
}

/** How `retryRun` carries a run on. */
export interface RetryOptions {
  /**
   * A step to run again although it finished, with every step after it: to try a changed
   * workflow's later steps on what the earlier ones already produced.
   */
  from?: string;
  /**
   * The workflow revision the caller planned the retry against: refused when the workflow has
   * changed since, so that a retry never runs steps its caller did not see it would.
   */
  revision?: number;
}

/**
 * What `checkStep` answers: a step's settings as a run's outputs resolve them, by the setting's
 * key, and the problems met resolving them. Only the steps the workflow as it is now runs before
 * this one are read, as a run of it would; any other reads as null. Nothing is executed.
 */
export interface StepCheck {
  settings: Record<string, JsonValue>;
  problems: Problem[];
  /**
   * The steps these settings read whose outputs here are the run's own, but which a retry of the
   * run would run again: what the settings resolve to then may differ.
   */
  stale: string[];
}

/* ── What the editor is told ────────────────────────────────────────────── */

/** A custom step, as the editor lists it: its name in `CUSTOM_STEPS` and what it says it does. */
export interface CustomStepInfo {
  name: string;
  description: string;
}

/** A schedule trigger's registration with the Scheduled Tasks connection. */
export interface ScheduleState {
  /** The registration's id, as the connection reported it. */
  scheduleId: string;
  /**
   * A short mark this registration's hook carries in the Connections tab, in its title and its
   * description, to tell it from the hooks of the trigger's earlier registrations. Empty for a
   * registration made before hooks were marked.
   */
  label: string;
  /**
   * The labels of the trigger's registrations before this one, newest first (the last few): their
   * hooks start nothing now, and are the ones to delete.
   */
  superseded: string[];
  /**
   * Whether the node's settings still match what was registered. When they do not, the
   * registration still stands, and its hook, if turned on, starts runs at the old times.
   */
  current: boolean;
  registeredAt: number;
}

/** What surrounds the graph: the connections it can call, the custom steps, the schedules. */
export interface Surroundings {
  /** The names of the gadget's connections (`env` bindings). */
  bindings: string[];
  customSteps: CustomStepInfo[];
  /** By schedule node id. */
  schedules: Record<string, ScheduleState>;
  /** Every problem in the workflow's settings as it stands, with the connections it now has (see `Problem`). */
  problems: Problem[];
}

/** What `subscribe` answers with: everything the editor shows. */
export interface Snapshot extends Surroundings {
  workflow: Workflow;
  /** Most recent first. */
  runs: Run[];
  /**
   * The `seq` of the last event this snapshot already holds. An event with a higher one happened
   * after it and applies on top; one at or below it is older than the snapshot and is dropped.
   */
  seq: number;
}

/**
 * What the server tells each subscribed editor. `seq` numbers the events in the order they
 * happened, one apart, from when the object last started: a gap means one went missing.
 */
export type WorkflowEvent = (
  | { type: "workflow"; workflow: Workflow; senderId?: string }
  | { type: "run"; run: Run }
  | { type: "runsRemoved"; ids: string[] }
  | { type: "surroundings"; surroundings: Surroundings }
) & { seq: number };

/** The editor's callback: a plain function, passed to `subscribe` and called with each event. */
export type Subscriber = (event: WorkflowEvent) => void;

/** How a run is started by hand or by an agent. */
export interface RunOptions {
  /** The trigger node to start from; the workflow's only trigger when omitted. */
  trigger?: string;
  /** With `trigger`: refused unless it is still the step that came to be at this revision (see `Workflow.born`). */
  born?: number;
  /** The trigger's output: what the steps read as `{{trigger}}`. */
  input?: unknown;
  /** A name the caller gives itself, kept on the run: an editor tells its own run from others' by it. */
  sender?: string;
}

/** The decision a person gives a waiting approval step. */
export interface ApprovalDecision {
  approved: boolean;
  comment?: string;
  /** The asking this answers (the wait's `attempt`): refused when the step has been asked again since. */
  attempt: string;
}

/** What `heartbeat` answers: enough for an editor to tell it has fallen behind. */
export interface Pulse {
  revision: number;
  /** The last event's `seq`: an editor that has seen less missed some, and subscribes again. */
  seq: number;
  /** Whether the editor is still subscribed; false after the object restarted. */
  subscribed: boolean;
}

/** What a trigger's persistent stub is restored from (see `triggerParams`). */
export interface TriggerParams {
  type: "trigger";
  node: string;
  /** Names this trigger as it now exists: removing the step, or renaming it, ends what holds an earlier one. */
  key: string;
}

/** The gadget's RPC surface, as the editor's stub and an agent's `rpc` see it. */
export interface GadgetStub {
  subscribe(callback: Subscriber, client?: { clientId?: string }): Promise<Snapshot>;
  heartbeat(clientId: string): Promise<Pulse>;
  getWorkflow(): Promise<Workflow>;
  applyOps(ops: GraphOp[], senderId?: string): Promise<EditResult>;
  addNode(node: NodeInput, connectFrom?: { from: string; port?: string; born?: number }): Promise<EditResult>;
  updateNode(id: string, patch: NodePatch, born?: number): Promise<EditResult>;
  removeNode(id: string, born?: number): Promise<EditResult>;
  connectSteps(from: string, to: string, port?: string): Promise<EditResult>;
  disconnectSteps(from: string, to: string, port?: string): Promise<EditResult>;
  setWorkflow(graph: { nodes: NodeInput[]; edges?: EdgeInput[] }): Promise<EditResult>;
  /** Lay every step out again, as the editor's Tidy button does; nothing else about the workflow changes. */
  tidy(): Promise<EditResult>;
  describe(): Promise<JsonValue>;
  run(options?: RunOptions): Promise<Run>;
  listRuns(): Promise<Run[]>;
  getRun(id: string): Promise<RunDetail>;
  cancelRun(id: string): Promise<Run>;
  retryRun(id: string, retries: number, options?: RetryOptions): Promise<Run>;
  checkStep(nodeId: string, runId: string): Promise<StepCheck>;
  /** The image an asset reference (`asset:…`, see `lib/images.ts`) stands for, as a `data:` URL. */
  getAsset(ref: string): Promise<string>;
  decide(runId: string, nodeId: string, decision: ApprovalDecision): Promise<Run>;
  clearRuns(): Promise<void>;
  registerSchedule(nodeId: string, born?: number): Promise<ScheduleState>;
  triggerParams(nodeId: string, born?: number): Promise<TriggerParams>;
}

/** What the Workshop gives a gadget's UI beside its server stub. */
export interface GadgetHost {
  openAgentChat(chatToken: string): Promise<void>;
}
