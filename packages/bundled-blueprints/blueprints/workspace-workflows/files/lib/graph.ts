// The workflow graph's rules, shared by both halves: what each kind of node is (its ports and
// settings), how an edit is cleaned and applied, and the order a run visits nodes in. Pure: no
// DOM, no storage. The server applies edits with `applyOps`; the editor draws from `KINDS`.

import type {
  EdgeInput,
  Graph,
  GraphOp,
  NodeConfig,
  NodeInput,
  NodeKind,
  NodePatch,
  Problem,
  Run,
  StepState,
  Workflow,
  WorkflowEdge,
  WorkflowNode,
} from "./protocol.ts";
import { checkExpression, checkJson, checkTemplate, isSoleExpression, referencedNames, renameInJson, renameInTemplate } from "./expr.ts";

/* ── Kinds ──────────────────────────────────────────────────────────────── */

/**
 * How a setting is edited and read:
 * - `text`: one line, taken as written.
 * - `template`: text in which `{{ expression }}` is replaced with its value.
 * - `json`: JSON whose strings are templates; or one `{{ expression }}` alone, for its value.
 * - `data`: JSON taken as written, with no templates.
 * - `expression`: one expression, without the braces.
 * - `binding`: the name of one of the gadget's connections.
 * - `step`: the name of a custom step.
 * - `days`: weekdays, as comma-separated `MO`…`SU`.
 */
export type FieldType =
  | "text"
  | "template"
  | "json"
  | "data"
  | "expression"
  | "binding"
  | "step"
  | "number"
  | "boolean"
  | "select"
  | "days";

/** One setting of a node kind. */
export interface FieldSpec {
  key: string;
  label: string;
  type: FieldType;
  default: string | number | boolean;
  help?: string;
  placeholder?: string;
  /** A `select`'s choices, as `[value, label]`. */
  options?: [string, string][];
  /** Shown only while the setting named `key` holds one of `in`. */
  when?: { key: string; in: string[] };
  /** A number's bounds. */
  min?: number;
  max?: number;
}

/** An output port: where a node's outgoing connections leave from. */
export interface PortSpec {
  id: string;
  label: string;
}

/** A kind of node. */
export interface KindSpec {
  kind: NodeKind;
  label: string;
  group: "trigger" | "action" | "logic";
  /** One line, for the menu a step is added from and for agents. */
  description: string;
  /** What the node's output is, for whoever writes the expressions that read it. */
  output: string;
  ports: PortSpec[];
  fields: FieldSpec[];
}

const OUT: PortSpec[] = [{ id: "out", label: "Next" }];
const CALENDAR = ["hourly", "daily", "weekly"];

/** Every kind of node, in the order the editor offers them. */
export const KINDS: KindSpec[] = [
  {
    kind: "manual",
    label: "Manual trigger",
    group: "trigger",
    description: "Starts a run when someone presses Run, or when an agent or another gadget calls run().",
    output: "The input the run was started with.",
    ports: OUT,
    fields: [
      { key: "input", label: "Test input", type: "data", default: "{}", help: "What a run started with the Run button gets as its input. Steps read it as {{trigger}}." },
    ],
  },
  {
    kind: "schedule",
    label: "Schedule",
    group: "trigger",
    description: "Starts a run on a timetable, through a Scheduled Tasks connection.",
    output: "The firing: { scheduleId, runId, scheduledTime, actualTime, timeZone }.",
    ports: OUT,
    fields: [
      { key: "binding", label: "Scheduler connection", type: "binding", default: "SCHEDULER" },
      { key: "cadence", label: "Repeats", type: "select", default: "daily", options: [["interval", "Every N minutes"], ["hourly", "Hourly"], ["daily", "Daily"], ["weekly", "Weekly"]] },
      { key: "everyMinutes", label: "Minutes between runs", type: "number", default: 60, min: 1, max: 525600, when: { key: "cadence", in: ["interval"] } },
      { key: "days", label: "On", type: "days", default: "MO,TU,WE,TH,FR", when: { key: "cadence", in: ["weekly"] } },
      { key: "hour", label: "Hour (0–23)", type: "number", default: 9, min: 0, max: 23, when: { key: "cadence", in: ["daily", "weekly"] } },
      { key: "minute", label: "Minute (0–59)", type: "number", default: 0, min: 0, max: 59, when: { key: "cadence", in: CALENDAR } },
      { key: "timeZone", label: "Time zone", type: "text", default: "", placeholder: "America/Chicago", help: "An IANA time zone name.", when: { key: "cadence", in: CALENDAR } },
    ],
  },
  {
    kind: "event",
    label: "Event trigger",
    group: "trigger",
    description: "Starts a run when a connection delivers an event to it: a new email, a GitHub event, a chat message.",
    output: "The event, as the connection delivered it.",
    ports: OUT,
    fields: [
      { key: "description", label: "Starts when", type: "text", default: "", placeholder: "A new email arrives", help: "A note for people. An agent connects the event itself: ask it to wire this trigger to a connection." },
    ],
  },
  {
    kind: "call",
    label: "Call a connection",
    group: "action",
    description: "Calls one method of one of the gadget's connections.",
    output: "What the method returned.",
    ports: OUT,
    fields: [
      { key: "binding", label: "Connection", type: "binding", default: "" },
      { key: "method", label: "Method", type: "text", default: "", placeholder: "search", help: "A method of the connection that takes and answers with plain data. A dot reaches into an object the connection has." },
      { key: "args", label: "Arguments", type: "json", default: "[]", help: "A JSON array, one item per argument." },
    ],
  },
  {
    kind: "ai",
    label: "Ask AI",
    group: "action",
    description: "Sends a prompt to an AI model connection and takes its answer.",
    output: "The model's answer as text, or as the JSON it wrote when Answer as JSON is on.",
    ports: OUT,
    fields: [
      { key: "binding", label: "AI model connection", type: "binding", default: "" },
      { key: "prompt", label: "Prompt", type: "template", default: "" },
      { key: "system", label: "Instructions", type: "template", default: "", help: "Optional: how the model should behave." },
      { key: "json", label: "Answer as JSON", type: "boolean", default: false },
    ],
  },
  {
    kind: "agent",
    label: "Run an agent",
    group: "action",
    description: "Starts an AI agent on a task through an agent spawner connection, and can wait for its result.",
    output: "What the agent reported as its result; { started: true } when the run does not wait.",
    ports: OUT,
    fields: [
      { key: "binding", label: "Agent spawner connection", type: "binding", default: "" },
      { key: "title", label: "Chat title", type: "template", default: "Workflow step" },
      { key: "prompt", label: "Task", type: "template", default: "" },
      { key: "wait", label: "Wait for the result", type: "boolean", default: true },
    ],
  },
  {
    kind: "condition",
    label: "Condition",
    group: "logic",
    description: "Sends the run one way when an expression is true and another way when it is not.",
    output: "{ result: true | false }.",
    ports: [{ id: "true", label: "True" }, { id: "false", label: "False" }],
    fields: [
      { key: "expression", label: "Is true when", type: "expression", default: "", placeholder: "trigger.priority == \"high\"" },
    ],
  },
  {
    kind: "set",
    label: "Set data",
    group: "logic",
    description: "Builds a value from earlier steps' outputs, for later steps to read.",
    output: "The value.",
    ports: OUT,
    fields: [
      { key: "value", label: "Value", type: "json", default: "{}" },
    ],
  },
  {
    kind: "approval",
    label: "Wait for approval",
    group: "logic",
    description: "Pauses the run until a person approves or rejects it here.",
    output: "{ approved: true | false, comment }.",
    ports: [{ id: "approved", label: "Approved" }, { id: "rejected", label: "Rejected" }],
    fields: [
      { key: "message", label: "Question", type: "template", default: "Approve this step?" },
      {
        key: "show",
        label: "Show the reviewer",
        type: "json",
        default: "",
        help: "What is put before the reviewer beside the question, often one {{ expression }} such as {{ draft }}: text shows as text, an image as the image, and an object's keys as headings over their values. Empty shows nothing more.",
      },
    ],
  },
  {
    kind: "code",
    label: "Custom step",
    group: "action",
    description: "Runs a function from CUSTOM_STEPS in this gadget's server.js, which an agent can write.",
    output: "What the function returned.",
    ports: OUT,
    fields: [
      { key: "step", label: "Step", type: "step", default: "" },
      { key: "input", label: "Input", type: "json", default: "{{trigger}}" },
    ],
  },
];

const KIND_BY_NAME = new Map(KINDS.map((spec) => [spec.kind, spec]));

/** The spec of `kind`. Throws on a kind that does not exist. */
export function kindSpec(kind: string): KindSpec {
  const spec = KIND_BY_NAME.get(kind as NodeKind);
  if (!spec) throw new Error(`Unknown kind of step: ${JSON.stringify(kind)}. The kinds are ${KINDS.map((k) => k.kind).join(", ")}.`);
  return spec;
}

/** Whether a node of `kind` starts runs. */
export function isTrigger(kind: NodeKind): boolean {
  return kindSpec(kind).group === "trigger";
}

/**
 * The trigger a run starts from: the one named, or else the workflow's only manual trigger, or its
 * only trigger. Throws when none is named and that leaves no one trigger, and on a name no trigger has.
 */
export function pickTrigger(graph: Graph, named?: unknown): WorkflowNode {
  const triggers = graph.nodes.filter((node) => isTrigger(node.kind));
  if (named !== undefined && named !== null && named !== "") {
    const node = triggers.find((each) => each.id === named);
    if (!node) throw new Error(`There is no trigger named ${JSON.stringify(named)}. The triggers: ${triggers.map((each) => each.id).join(", ") || "none"}.`);
    return node;
  }
  const manual = triggers.filter((node) => node.kind === "manual");
  const candidates = manual.length ? manual : triggers;
  if (candidates.length === 1) return candidates[0];
  if (!candidates.length) throw new Error("The workflow has no trigger to start from. Add one first.");
  throw new Error(`The workflow has several triggers. Say which to start from: ${candidates.map((node) => node.id).join(", ")}.`);
}

/** Whether a setting is shown for (and read from) `config`, by its `when`. */
export function fieldApplies(field: FieldSpec, config: NodeConfig): boolean {
  return !field.when || field.when.in.includes(String(config[field.when.key]));
}

/* ── Limits ─────────────────────────────────────────────────────────────── */

export const MAX_NODES = 200;
export const MAX_EDGES = 600;
const MAX_TITLE = 80;
/** The longest text one setting may hold. A longer one is refused, never cut short. */
export const MAX_SETTING_CHARS = 20_000;

// `text`, a value for `field`, when it is no longer than a setting may be.
function fitting(field: FieldSpec, text: string): string {
  if (text.length > MAX_SETTING_CHARS) {
    throw new Error(`${field.label} is too long: a setting may hold ${MAX_SETTING_CHARS.toLocaleString("en-US")} characters, and this is ${text.length.toLocaleString("en-US")}. It was not saved.`);
  }
  return text;
}
const MAX_COORD = 100_000;
const ID_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
/** Names an expression reads something else by, which a node therefore cannot take. */
const RESERVED_IDS = new Set(["trigger", "run", "true", "false", "null"]);
const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

/* ── Cleaning ───────────────────────────────────────────────────────────── */

/** `value` as a node id, or a reason it cannot be one. */
export function checkNodeId(value: unknown): string | null {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    return "A step's name starts with a lowercase letter and holds only lowercase letters, digits and underscores (at most 40).";
  }
  // What every object inherits ("constructor") would read as a step that is already there.
  if (RESERVED_IDS.has(value) || value in Object.prototype) return `"${value}" is a reserved name.`;
  return null;
}

function coordinate(value: unknown, fallback: number): number {
  // Only a number or its text: null and "" would otherwise read as 0 and move the node there.
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.max(-MAX_COORD, Math.min(MAX_COORD, Math.round(n))) : fallback;
}

/** One setting's value in its field's type, or the field's default when it has none. */
function cleanField(field: FieldSpec, value: unknown): string | number | boolean {
  if (value === undefined || value === null) return field.default;
  switch (field.type) {
    case "boolean":
      return value === true || value === "true";
    case "number": {
      const n = Math.round(Number(value));
      if (!Number.isFinite(n)) return field.default;
      return Math.max(field.min ?? -Infinity, Math.min(field.max ?? Infinity, n));
    }
    case "select":
      return field.options!.some(([option]) => option === value) ? String(value) : field.default;
    case "days": {
      const given = (Array.isArray(value) ? value : String(value).split(",")).map((day) => String(day).trim().toUpperCase());
      return WEEKDAYS.filter((day) => given.includes(day)).join(",");
    }
    case "json":
    case "data":
      // An agent may pass the value itself rather than its JSON text.
      return fitting(field, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    default:
      return fitting(field, String(value));
  }
}

/**
 * A kind's settings from whatever was given: every declared field, nothing else. Throws when a
 * setting's text is longer than one may be (`MAX_SETTING_CHARS`).
 */
export function cleanConfig(kind: NodeKind, given: Record<string, unknown> = {}, base: NodeConfig = {}): NodeConfig {
  const config: NodeConfig = {};
  for (const field of kindSpec(kind).fields) {
    config[field.key] = cleanField(field, field.key in given ? given[field.key] : base[field.key]);
  }
  return config;
}

/** An id for a new node of `kind` that `taken` does not hold: `call`, `call_2`, … */
export function freshNodeId(kind: NodeKind, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = kind === "manual" ? "start" : kind;
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    if (!used.has(`${base}_${n}`)) return `${base}_${n}`;
  }
}

function newEdgeId(taken: Set<string>): string {
  for (;;) {
    const id = "e" + Math.random().toString(36).slice(2, 10);
    if (!taken.has(id)) return id;
  }
}

/* ── Applying edits ─────────────────────────────────────────────────────── */

function requireNode(nodes: Map<string, WorkflowNode>, id: unknown): WorkflowNode {
  const node = nodes.get(String(id));
  if (!node) throw new Error(`There is no step named ${JSON.stringify(id)}.`);
  return node;
}

function buildNode(input: NodeInput, taken: Set<string>): WorkflowNode {
  const spec = kindSpec(input?.kind);
  let id = input.id;
  if (id === undefined || id === null || id === "") id = freshNodeId(spec.kind, taken);
  const problem = checkNodeId(id);
  if (problem) throw new Error(problem);
  if (taken.has(id)) throw new Error(`There is already a step named "${id}".`);
  const node: WorkflowNode = {
    id,
    kind: spec.kind,
    title: String(input.title ?? spec.label).trim().slice(0, MAX_TITLE) || spec.label,
    x: coordinate(input.x, 0),
    y: coordinate(input.y, 0),
    config: cleanConfig(spec.kind, input.config),
  };
  if (input.continueOnError === true) node.continueOnError = true;
  return node;
}

/** Adds the edge `from` → `to`, or throws when the graph cannot hold it. */
function buildEdge(nodes: Map<string, WorkflowNode>, edges: WorkflowEdge[], input: EdgeInput): void {
  const from = requireNode(nodes, input?.from);
  const to = requireNode(nodes, input?.to);
  const ports = kindSpec(from.kind).ports;
  const port = input.port === undefined || input.port === null || input.port === "" ? ports[0].id : String(input.port);
  if (!ports.some((p) => p.id === port)) {
    throw new Error(`"${from.id}" has no "${port}" output. Its outputs: ${ports.map((p) => p.id).join(", ")}.`);
  }
  if (isTrigger(to.kind)) throw new Error(`"${to.id}" is a trigger: a trigger starts a run, so nothing connects into it.`);
  if (from.id === to.id) throw new Error("A step cannot connect to itself.");
  if (edges.some((edge) => edge.from === from.id && edge.port === port && edge.to === to.id)) return;
  if (edges.length >= MAX_EDGES) throw new Error(`A workflow holds at most ${MAX_EDGES} connections.`);
  edges.push({ id: newEdgeId(new Set(edges.map((edge) => edge.id))), from: from.id, port, to: to.id });
}

/**
 * Renames `from` to `to` in every template and expression of `node`'s settings. Throws when a
 * setting that fit would be longer for it than one may be: saved so, the step could not be
 * edited, copied or loaded back again.
 */
function renameInConfig(node: WorkflowNode, from: string, to: string): WorkflowNode {
  const config: NodeConfig = { ...node.config };
  for (const field of kindSpec(node.kind).fields) {
    const value = config[field.key];
    if (typeof value !== "string") continue;
    const renamed = field.type === "template"
      ? renameInTemplate(value, from, to, false)
      : field.type === "json"
        ? renameInJson(value, from, to)
        : field.type === "expression" ? renameInTemplate(value, from, to, true) : value;
    if (renamed.length > MAX_SETTING_CHARS && renamed.length > value.length) {
      // (The renamed node is given here under its new name.)
      const owner = node.id === to ? from : node.id;
      throw new Error(`Renaming "${from}" to "${to}" would make ${field.label} of "${owner}" too long: a setting may hold ${MAX_SETTING_CHARS.toLocaleString("en-US")} characters, and it would be ${renamed.length.toLocaleString("en-US")}. Nothing was changed.`);
    }
    config[field.key] = renamed;
  }
  return { ...node, config };
}

/**
 * Applies `ops` in order to `graph` and returns the graph they leave, the ids of the nodes they
 * added, and the ids they took from the nodes of `graph` that had them (by removing, renaming or
 * replacing those nodes): a node the result holds under such an id is another node. Nothing is
 * applied when any op is refused or the result breaks a rule (see `checkGraph`): the error says
 * which. `graph.born` (see `Workflow.born`) is what an `updateNode` meant for one node only is
 * checked against.
 */
export function applyOps(graph: Graph & { born?: Record<string, number> }, ops: GraphOp[]): { graph: Graph; created: string[]; removed: string[] } {
  if (!Array.isArray(ops)) throw new Error("Pass a list of edits.");
  const born = graph.born ?? {};
  let nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  let edges = graph.edges.slice();
  const created: string[] = [];
  const taken = new Set<string>();

  for (const op of ops) {
    switch (op?.op) {
      case "addNode": {
        const node = buildNode(op.node, new Set(nodes.keys()));
        nodes.set(node.id, node);
        created.push(node.id);
        break;
      }
      case "updateNode": {
        const node = requireNode(nodes, op.id);
        // A change made to one node is not applied to another that has since taken its name.
        if (op.born !== undefined && (taken.has(node.id) || !Object.hasOwn(born, node.id) || born[node.id] !== op.born)) {
          throw new Error(`"${node.id}" is no longer the step this change was made to: that one was removed, renamed or replaced. The change was not applied.`);
        }
        const patch: NodePatch = op.patch ?? {};
        let next: WorkflowNode = {
          ...node,
          title: patch.title === undefined ? node.title : String(patch.title).trim().slice(0, MAX_TITLE) || kindSpec(node.kind).label,
          x: coordinate(patch.x, node.x),
          y: coordinate(patch.y, node.y),
          config: patch.config ? cleanConfig(node.kind, patch.config, node.config) : node.config,
        };
        if (patch.continueOnError !== undefined) {
          if (patch.continueOnError) next.continueOnError = true;
          else delete next.continueOnError;
        }
        if (patch.id !== undefined && patch.id !== node.id) {
          const problem = checkNodeId(patch.id);
          if (problem) throw new Error(problem);
          if (nodes.has(patch.id)) throw new Error(`There is already a step named "${patch.id}".`);
          const renamed = patch.id;
          taken.add(node.id);
          next = { ...next, id: renamed };
          // A node this batch added is reported by the name the batch leaves it with.
          if (created.includes(node.id)) created[created.indexOf(node.id)] = renamed;
          // Rebuilt in order, so the renamed node keeps its place.
          nodes = new Map(Array.from(nodes.values(), (each): [string, WorkflowNode] => {
            const kept = each.id === node.id ? next : each;
            return [kept.id, renameInConfig(kept, node.id, renamed)];
          }));
          edges = edges.map((edge) => ({
            ...edge,
            from: edge.from === node.id ? renamed : edge.from,
            to: edge.to === node.id ? renamed : edge.to,
          }));
        } else {
          nodes.set(node.id, next);
        }
        break;
      }
      case "moveNodes": {
        for (const [id, at] of Object.entries(op.positions ?? {})) {
          const node = nodes.get(id);
          // A node someone else just removed is no reason to refuse the rest of a drag.
          if (node) nodes.set(id, { ...node, x: coordinate(at?.x, node.x), y: coordinate(at?.y, node.y) });
        }
        break;
      }
      case "removeNodes": {
        const gone = new Set((Array.isArray(op.ids) ? op.ids : [op.ids]).map(String));
        for (const id of gone) {
          if (nodes.delete(id)) taken.add(id);
        }
        edges = edges.filter((edge) => !gone.has(edge.from) && !gone.has(edge.to));
        break;
      }
      case "addEdge":
        buildEdge(nodes, edges, op);
        break;
      case "removeEdges": {
        const gone = new Set((Array.isArray(op.ids) ? op.ids : [op.ids]).map(String));
        edges = edges.filter((edge) => !gone.has(edge.id));
        break;
      }
      case "replace": {
        for (const id of nodes.keys()) taken.add(id);
        nodes = new Map();
        edges = [];
        for (const input of Array.isArray(op.nodes) ? op.nodes : []) {
          const node = buildNode(input, new Set(nodes.keys()));
          nodes.set(node.id, node);
          created.push(node.id);
        }
        for (const input of Array.isArray(op.edges) ? op.edges : []) buildEdge(nodes, edges, input);
        break;
      }
      default:
        throw new Error(`Unknown edit: ${JSON.stringify((op as { op?: unknown })?.op)}.`);
    }
  }

  const next: Graph = { nodes: Array.from(nodes.values()), edges };
  checkGraph(next);
  const before = new Set(graph.nodes.map((node) => node.id));
  return { graph: next, created: created.filter((id) => nodes.has(id)), removed: [...taken].filter((id) => before.has(id)) };
}

/**
 * `Workflow.born` for `graph` as an edit left it at `revision`: what `born` said for a node that
 * was there before and kept its id, and `revision` for one the edit added, renamed, or put in the
 * place of one it took away (`removed`, as `applyOps` reports it).
 */
export function bornAfter(born: Record<string, number>, graph: Graph, removed: string[], revision: number): Record<string, number> {
  const taken = new Set(removed);
  return Object.fromEntries(graph.nodes.map((node) => [node.id, !taken.has(node.id) && Object.hasOwn(born, node.id) ? born[node.id] : revision]));
}

/** Throws when `graph` breaks a rule an edit must keep: its size, and that no path loops. */
export function checkGraph(graph: Graph): void {
  if (graph.nodes.length > MAX_NODES) throw new Error(`A workflow holds at most ${MAX_NODES} steps.`);
  if (graph.edges.length > MAX_EDGES) throw new Error(`A workflow holds at most ${MAX_EDGES} connections.`);
  const loop = findCycle(graph);
  if (loop) throw new Error(`That connection would make a loop (${loop.join(" → ")}). A run visits each step once.`);
}

/* ── Problems ───────────────────────────────────────────────────────────── */

/** That a step names `name` for a connection, which is none of `names`, the gadget's connections. */
export function noSuchConnection(name: string, names: readonly string[]): string {
  return `This gadget has no connection named "${name}". Its connections: ${names.join(", ") || "none yet"}. Add one in the Connections panel, or ask the agent to connect one.`;
}

/** That a step names `name` for a custom step, which is none of `names`, those in CUSTOM_STEPS. */
export function noSuchCustomStep(name: string, names: readonly string[]): string {
  return `There is no custom step named "${name}". The custom steps: ${names.join(", ") || "none"}. An agent can add one to CUSTOM_STEPS in server.js.`;
}

/**
 * Why `text`, the value of a setting of `field`'s kind, cannot be used as it stands, or null: it is
 * longer than a setting may be, it cannot be read as the template, JSON or expression it is to be,
 * or it reads a name that is not in `known` (the workflow's step ids, `trigger` and `run`). An
 * empty expression is left to whoever needs one. The editor shows these messages as they are.
 */
export function settingProblem(field: FieldSpec, text: string, known: ReadonlySet<string>): string | null {
  return settingCheck(field, text, known)?.problem ?? null;
}

// `settingProblem`, with whether the step is sure to fail on it when it runs. It is, but for a name
// no step has: an expression reads only the arm of `? :`, `??`, `||` or `&&` it takes, and a run
// may never take the one that reads it.
function settingCheck(field: FieldSpec, text: string, known: ReadonlySet<string>): { problem: string; certain: boolean } | null {
  if (text.length > MAX_SETTING_CHARS) {
    return { problem: `This is ${(text.length - MAX_SETTING_CHARS).toLocaleString("en-US")} characters too long to save: a setting may hold ${MAX_SETTING_CHARS.toLocaleString("en-US")}.`, certain: true };
  }
  const certain = (problem: string | null) => (problem === null ? null : { problem, certain: true });
  if (field.type === "data") return certain(checkJson(text, false));
  if (field.type !== "template" && field.type !== "json" && field.type !== "expression") return null;
  if (field.type === "expression" && !text.trim()) return null;
  const syntax = field.type === "template" ? checkTemplate(text) : field.type === "json" ? checkJson(text) : checkExpression(text);
  if (syntax) return certain(syntax);
  const unknown = referencedNames(text, field.type === "expression", field.type === "json").filter((name) => !known.has(name));
  return unknown.length ? { problem: `There is no step named ${unknown.map((name) => `"${name}"`).join(" or ")}.`, certain: false } : null;
}

/** What surrounds a workflow that its settings name: the gadget's connections and its custom steps, by name. */
export interface Around {
  bindings: string[];
  customSteps: string[];
}

const METHOD_PART = /^[A-Za-z_$][\w$]*$/;

// What a step of `node`'s kind cannot run without, beyond what its setting's own text says (see
// `settingProblem`): only what is certain before anything runs, so a setting filled in by an
// expression is taken at its word.
function requirement(node: WorkflowNode, field: FieldSpec, value: string | number | boolean, around: Around | undefined): string | null {
  const text = String(value);
  if (field.type === "binding" && around) {
    if (!text) return `Choose which connection this step uses. This gadget's connections: ${around.bindings.join(", ") || "none yet"}.`;
    return around.bindings.includes(text) ? null : noSuchConnection(text, around.bindings);
  }
  if (field.type === "step" && around) {
    if (!text) return `Choose the custom step this step runs. The custom steps: ${around.customSteps.join(", ") || "none"}.`;
    return around.customSteps.includes(text) ? null : noSuchCustomStep(text, around.customSteps);
  }
  if (node.kind === "condition" && field.key === "expression" && !text.trim()) {
    return "The condition is empty. Write the expression that decides the way the run goes, such as trigger.priority == \"high\".";
  }
  if ((node.kind === "ai" || node.kind === "agent") && field.key === "prompt" && !text.trim()) {
    return `${field.label} is empty. Write what the ${node.kind === "ai" ? "model" : "agent"} is to do.`;
  }
  if (node.kind === "call" && field.key === "method" && !text.trim().split(".").every((part) => METHOD_PART.test(part))) {
    return "Give the method's name, like search, or two names joined by a dot to reach into the connection.";
  }
  if (node.kind === "call" && field.key === "args") {
    const listed = "The arguments must be a JSON array, one item per argument: [] for none.";
    if (!text.trim()) return listed;
    // Judged only as plain JSON: one {{ expression }}, the whole setting or a string that is
    // nothing else, may be a list; any other string is a string.
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed) && !(typeof parsed === "string" && isSoleExpression(parsed))) return listed;
    } catch {
      // One {{ expression }} for the whole setting, or what `settingProblem` found wrong.
    }
  }
  return null;
}

/**
 * Every problem in `graph`'s settings that is certain before anything runs, in the order of its
 * nodes and their settings: each applying setting's own (see `settingProblem`), an empty condition,
 * prompt or task, a method that cannot be one, and arguments that are no list. With `around`, also a
 * connection or a custom step that is not chosen, or that the gadget does not have. With `only`, the
 * problems of those nodes alone.
 */
export function problemsIn(graph: Graph, around?: Around, only?: Iterable<string>): Problem[] {
  return checked(graph, around, only).map(({ node, field, problem }) => ({ node, field, problem }));
}

// `problemsIn`, each with whether its step is sure to fail on it (see `settingCheck`): what
// `requirement` finds always is, as the step checks it before it does anything.
function checked(graph: Graph, around?: Around, only?: Iterable<string>): (Problem & { certain: boolean })[] {
  const known = new Set(["trigger", "run", ...graph.nodes.map((node) => node.id)]);
  const wanted = only === undefined ? null : new Set(only);
  const problems: (Problem & { certain: boolean })[] = [];
  for (const node of graph.nodes) {
    if (wanted && !wanted.has(node.id)) continue;
    for (const field of kindSpec(node.kind).fields) {
      if (!fieldApplies(field, node.config)) continue;
      // A workflow kept before a setting was added has none: it reads as the setting's default.
      const value = node.config[field.key] ?? field.default;
      const required = () => {
        const problem = requirement(node, field, value, around);
        return problem === null ? null : { problem, certain: true };
      };
      const found = (typeof value === "string" ? settingCheck(field, value, known) : null) ?? required();
      if (found) problems.push({ node: node.id, field: field.key, ...found });
    }
  }
  return problems;
}

/**
 * The problems sure to stop a run of `graph` from `trigger`, for the run to be refused before it
 * spends anything: of those `problemsIn` finds, the ones its step is sure to fail on (not a name no
 * step has, which an arm of an expression the run does not take never reads), on a step that is
 * not `continueOnError`, that the run is sure to reach -- connected from the trigger through steps
 * with one way out, since after a condition or an approval the way the run goes is not known --
 * and, given `among`, one of those. The trigger's own settings are not read by its run. A retry
 * gives `taken`, the port each branching step it keeps took, by step: the way out of such a step
 * is known, and only one that runs again leaves it unknown.
 */
export function stoppingProblems(graph: Graph, around: Around, trigger: string, among?: Iterable<string>, taken: Record<string, string> = {}): Problem[] {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const sure = new Set<string>();
  const next = [trigger];
  while (next.length) {
    const from = byId.get(next.pop()!);
    const port = from && Object.hasOwn(taken, from.id) ? taken[from.id] : undefined;
    if (!from || (port === undefined && kindSpec(from.kind).ports.length !== 1)) continue;
    for (const edge of graph.edges) {
      if (edge.from !== from.id || (port !== undefined && edge.port !== port) || sure.has(edge.to) || edge.to === trigger) continue;
      sure.add(edge.to);
      next.push(edge.to);
    }
  }
  const wanted = among === undefined ? sure : new Set([...among].filter((id) => sure.has(id)));
  return checked(graph, around, wanted)
    .filter(({ node, certain }) => certain && !byId.get(node)!.continueOnError)
    .map(({ node, field, problem }) => ({ node, field, problem }));
}

/** How many problems `problemsMessage` names before it only counts the rest. */
const PROBLEMS_NAMED = 5;

/** `problems` of `graph`'s steps, as a sentence naming each step and setting and what is wrong. */
export function problemsMessage(graph: Graph, problems: Problem[]): string {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const named = problems.slice(0, PROBLEMS_NAMED).map(({ node: id, field: key, problem }) => {
    const node = nodes.get(id);
    const label = node ? kindSpec(node.kind).fields.find((field) => field.key === key)?.label ?? key : key;
    return `"${node?.title ?? id}" (${id}), ${label}: ${problem}`;
  });
  const more = problems.length - named.length;
  return named.join(" ") + (more > 0 ? ` And ${more} more: see describe().problems.` : "");
}

/* ── Order ──────────────────────────────────────────────────────────────── */

/** The nodes of one loop in `graph`, first repeated last, or null when it has none. */
export function findCycle(graph: Graph): string[] | null {
  const next = new Map<string, string[]>();
  for (const edge of graph.edges) next.set(edge.from, [...(next.get(edge.from) ?? []), edge.to]);
  // 1 while a node is on the walk's path, 2 once everything it reaches is known to be loop-free.
  const state = new Map<string, 1 | 2>();
  for (const start of graph.nodes) {
    if (state.has(start.id)) continue;
    // Iterative, so a long chain cannot overflow the stack.
    const path: string[] = [];
    const pending: [string, number][] = [[start.id, 0]];
    while (pending.length) {
      const frame = pending[pending.length - 1];
      const [id, at] = frame;
      if (at === 0) {
        state.set(id, 1);
        path.push(id);
      }
      const target = (next.get(id) ?? [])[at];
      if (target === undefined) {
        state.set(id, 2);
        path.pop();
        pending.pop();
        continue;
      }
      frame[1] = at + 1;
      if (state.get(target) === 1) return [...path.slice(path.indexOf(target)), target];
      if (!state.has(target)) pending.push([target, 0]);
    }
  }
  return null;
}

/** Whether `step` finished in a way its run carries on from. */
export function passed(step: StepState | undefined): step is StepState {
  return !!step && (step.status === "succeeded" || (step.status === "failed" && step.continued === true));
}

/**
 * The steps of a failed or cancelled `run` that a retry runs again when the workflow has not
 * changed under it: the step it stopped at, and any it left unfinished. Each had begun, and may
 * have done some of its work. (A step the cancellation skipped was waiting, and is asked again; one
 * a branch skipped stays skipped.) `retryPlan` says what a retry does in every case.
 */
export function rerunOnRetry(run: Run): string[] {
  return Object.keys(run.steps).filter((id) => {
    const step = run.steps[id];
    return step.status === "skipped" ? step.finishedAt !== undefined : !passed(step);
  });
}

/**
 * What a retry does to a run: `keep`, the steps whose results stand (the trigger first), and
 * `rerun`, the steps it runs again, or may (a step after one that runs again waits on what that
 * one does). Every other step the run had is forgotten: a branch skips it again. Or `refused`,
 * why the run cannot be retried so.
 */
export type RetryPlan = { keep: string[]; rerun: string[] } | { refused: string };

/** The ports leading into `id` in `graph`, as one text, the same for the same set of them. */
function inputsOf(graph: Graph, id: string): string {
  return [...new Set(graph.edges.filter((edge) => edge.to === id).map((edge) => `${edge.from}\n${edge.port}`))].sort().join("\0");
}

/** Whether `a` and `b`, nodes of one kind, have the same settings, a setting one lacks reading as its default. */
function sameSettings(a: WorkflowNode, b: WorkflowNode): boolean {
  return kindSpec(a.kind).fields.every((field) => (a.config[field.key] ?? field.default) === (b.config[field.key] ?? field.default));
}

/**
 * How a retry carries `run` on in `now`, the workflow as it stands, from `was`, the graph the run
 * last executed (see `RetryPlan`): a retry keeps the steps up to the first one that changed, in the
 * order the run takes them, and runs the rest again. Walking both orders from the trigger, a step
 * is kept while it is the step the run took at that place, still the same (by `now.born`, with the
 * same kind, settings, `continueOnError` and connections into it), passed, and reads nothing it
 * could not read now: no setting's text has a problem in `now` (as `settingProblem` finds it, so a
 * name no step has any more ends what is kept, even in an arm the step did not take), and a `code`
 * step, which is handed every step's name, sees the same names in both. (What else `problemsIn`
 * finds of a step is in its settings alone, which a step that passed met.) One a branch skipped again,
 * and had skipped, stays so. The first that is not, or is `from`, ends what is kept, and every step
 * after it is decided anew. So a kept step's result is what a run of `now` would have made: every
 * step before it handed on what it did then, and it read the same names. The
 * trigger's output, the run's input, is always kept; the trigger has to be the same step. Refused
 * for a run still in progress or waiting. Unchanged and without `from`, a failed or cancelled run
 * runs again from the step it stopped at, those `rerunOnRetry` names: nothing after it had begun.
 */
export function retryPlan(run: Run, was: Graph, now: Workflow, from?: string): RetryPlan {
  if (run.status === "running" || run.status === "waiting") {
    return { refused: `Only a finished run can be retried, and this one is ${run.status === "running" ? "in progress" : "waiting"}.` };
  }
  const before = new Map(was.nodes.map((node) => [node.id, node]));
  const after = new Map(now.nodes.map((node) => [node.id, node]));
  // The node of `id` the run last took up: there then, and not removed, renamed or replaced since.
  const same = (id: string): boolean => {
    const old = before.get(id), node = after.get(id);
    return !!old && !!node && Object.hasOwn(now.born, id) && now.born[id] <= run.revision && old.kind === node.kind;
  };
  if (!same(run.trigger)) {
    return { refused: `The trigger this run started from, "${run.trigger}", has since been removed, renamed or replaced, so the run cannot carry on in the workflow as it is. Start a new run.` };
  }
  const order = runOrder(now, run.trigger);
  if (from !== undefined && (from === run.trigger || !order.includes(from))) {
    return {
      refused: from === run.trigger
        ? "The trigger's output is the run's input, which a retry keeps: name a step after it to run again from."
        : `There is no step named ${JSON.stringify(from)} that this run reaches in the workflow as it is.`,
    };
  }
  const ran = runOrder(was, run.trigger);
  // A step reads names as well as outputs: those its settings read must all be there still, and a
  // custom step is handed every step's name (its scope) in the order the workflow lists them, so
  // those must be the same, in the same order.
  const known = new Set(["trigger", "run", ...after.keys()]);
  const readsAll = (node: WorkflowNode): boolean =>
    kindSpec(node.kind).fields.every((field) => {
      const value = node.config[field.key] ?? field.default;
      return !fieldApplies(field, node.config) || typeof value !== "string" || settingProblem(field, value, known) === null;
    });
  const sameNames = [...before.keys()].join("\n") === [...after.keys()].join("\n");
  const unchanged = (id: string): boolean => {
    const old = before.get(id)!, node = after.get(id)!;
    return same(id) && sameSettings(old, node) && !!old.continueOnError === !!node.continueOnError && inputsOf(was, id) === inputsOf(now, id) &&
      readsAll(node) && (node.kind !== "code" || sameNames);
  };
  const stepOf = (id: string): StepState | undefined => (Object.hasOwn(run.steps, id) ? run.steps[id] : undefined);
  const reached = new Set(order);
  const kept = new Set([run.trigger]);
  // The steps a branch is sure to skip again: no connection into one can be live.
  const skipped = new Set<string>();
  const rerun: string[] = [];
  // Whether every step so far is kept, or skipped again having been skipped.
  let keeping = true;
  for (let at = 1; at < order.length; at++) {
    const id = order[at];
    keeping &&= ran[at] === id;
    const into = now.edges.filter((edge) => edge.to === id);
    // A connection from a step the run does not reach is never live (see the engine's `isLive`).
    if (into.every((edge) => !reached.has(edge.from) || kept.has(edge.from) || skipped.has(edge.from))) {
      const live = into.some((edge) => kept.has(edge.from) && (stepOf(edge.from)!.port ?? kindSpec(after.get(edge.from)!.kind).ports[0].id) === edge.port);
      if (!live) {
        // Kept on from only if it handed nothing on before either.
        keeping &&= !passed(stepOf(id));
        skipped.add(id);
        continue;
      }
    }
    keeping &&= id !== from && passed(stepOf(id)) && unchanged(id);
    if (keeping) kept.add(id);
    else rerun.push(id);
  }
  if (from !== undefined && !rerun.includes(from)) {
    return { refused: `"${from}" would not run again: the branch it is on was not taken in this run.` };
  }
  return { keep: [...kept], rerun };
}

/**
 * The nodes a run started at `trigger` can reach, each after every node that leads to it. Among
 * nodes free to go in either order, the one listed first in `graph.nodes` goes first: the one
 * added to the workflow first. Where a node is drawn has no say, so that moving nodes about, or
 * tidying them, never changes what a run does.
 */
export function runOrder(graph: Graph, trigger: string): string[] {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  if (!byId.has(trigger)) return [];
  const reachable = new Set([trigger]);
  for (const id of reachable) {
    for (const edge of graph.edges) if (edge.from === id && byId.has(edge.to)) reachable.add(edge.to);
  }
  const waitingOn = new Map<string, number>();
  for (const id of reachable) waitingOn.set(id, 0);
  for (const edge of graph.edges) {
    if (reachable.has(edge.from) && reachable.has(edge.to)) waitingOn.set(edge.to, waitingOn.get(edge.to)! + 1);
  }
  const listed = new Map(graph.nodes.map((node, index) => [node.id, index]));
  const before = (a: string, b: string) => listed.get(a)! - listed.get(b)!;
  const ready = Array.from(reachable).filter((id) => waitingOn.get(id) === 0).sort(before);
  const order: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    const freed: string[] = [];
    for (const edge of graph.edges) {
      if (edge.from !== id || !reachable.has(edge.to)) continue;
      const left = waitingOn.get(edge.to)! - 1;
      waitingOn.set(edge.to, left);
      if (left === 0) freed.push(edge.to);
    }
    if (freed.length) {
      ready.push(...freed);
      ready.sort(before);
    }
  }
  return order;
}

/** The ids of the nodes that lead to `id`, nearest first: whose outputs its expressions can read. */
export function upstreamOf(graph: Graph, id: string): string[] {
  const seen = new Set([id]);
  const found: string[] = [];
  for (const at of seen) {
    for (const edge of graph.edges) {
      if (edge.to === at && !seen.has(edge.from)) {
        seen.add(edge.from);
        found.push(edge.from);
      }
    }
  }
  return found;
}

/** The workflow a new gadget starts with: one manual trigger. */
export function starterGraph(): Graph {
  return applyOps({ nodes: [], edges: [] }, [{ op: "addNode", node: { kind: "manual", title: "Run manually", x: 80, y: 120 } }]).graph;
}
