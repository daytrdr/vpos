// What the editor's parts share: the state they draw from and the actions they ask for. The canvas,
// the step panel and the runs panel are each handed one `App`, which client.ts builds; none of
// them talks to the server or to another part directly.

import type {
  ActedStep,
  EditResult,
  GadgetHost,
  GadgetStub,
  Graph,
  GraphOp,
  NodeKind,
  Problem,
  Run,
  RunDetail,
  StepState,
  Surroundings,
  Workflow,
  WorkflowNode,
} from "./protocol.ts";
import type { Point, View } from "./geometry.ts";
import { fieldApplies, kindSpec, retryPlan } from "./graph.ts";
import type { ImageStore } from "./value-view.ts";

/** What is selected on the canvas. */
export type Selection = { type: "node"; id: string } | { type: "edge"; id: string };

/** Everything the editor draws. */
export interface AppState {
  workflow: Workflow;
  /** Most recent first. */
  runs: Run[];
  surroundings: Surroundings;
  /**
   * Every problem in the workflow's settings as it stands: the latest the server reported, in a
   * snapshot, a `surroundings` event or the answer to an edit.
   */
  problems: Problem[];
  selection: Selection | null;
  view: View;
  /** The run whose progress is marked on the canvas, if one is. */
  viewingRun: string | null;
  /** That run's graph and whole outputs, once loaded. */
  runDetail: RunDetail | null;
  /**
   * Whether the last fetch of that detail failed, and none is on its way since: what it was to
   * bring may then not come without asking for it again.
   */
  runDetailFailed: boolean;
  /** Which side panel is open. */
  panel: "none" | "step" | "runs";
}

/** Where a new step is connected from: `born` says which step `from` named when that was chosen (see `Workflow.born`). */
export interface ConnectFrom {
  from: string;
  port: string;
  born?: number;
}

/** The state and the actions, as each part of the editor sees them. */
export interface App {
  readonly state: AppState;
  readonly gadget: GadgetStub;
  readonly host: GadgetHost;
  readonly clientId: string;
  /** The images steps' outputs refer to, fetched once for every part that shows them. */
  readonly images: ImageStore;
  /**
   * What has been typed as the comment on each asking of an approval (see `askingKey`): kept
   * across redraws, and the same in the step panel and in the review.
   */
  readonly comments: Map<string, string>;
  /**
   * What the reviewer of an asking of an approval chose to decide without seeing, having failed to
   * load: what the step shows, or images in it (see `unseenKey`).
   */
  readonly unseen: Set<string>;
  /** Sends edits and takes the workflow they leave. A refusal is shown and answers null. */
  edit(ops: GraphOp[]): Promise<EditResult | null>;
  /**
   * Edits that change nothing, and are refused unless each of `ids` still names the step it names
   * now (see `Workflow.born`). Made when the person acts and put first in the batch that does
   * what they asked, they keep it from a step that takes one of those names before it lands.
   */
  only(...ids: string[]): GraphOp[];
  /** Makes a server call. A failure is shown and answers null. */
  attempt<T>(call: () => Promise<T>): Promise<T | null>;
  select(selection: Selection | null): void;
  openPanel(panel: AppState["panel"]): void;
  setView(view: View): void;
  /** Marks a run's progress on the canvas, or stops marking one. */
  viewRun(id: string | null): void;
  /** Fetches the viewed run's detail again, unless a fetch of it is on its way already. */
  reloadRun(): void;
  /** Offers the kinds of step at `at` (in the page's coordinates) and adds the one picked. */
  offerSteps(at: Point, from?: ConnectFrom): void;
  addStep(kind: NodeKind, from?: ConnectFrom): Promise<void>;
  removeSelection(): void;
  /** Forgets every finished run, the one viewed among them without saying so: this editor asked. */
  clearRuns(): Promise<void>;
  startRun(trigger?: string): void;
  /**
   * Opens the review of step `node` of run `run` (the viewed run when not given), which waits
   * for approval: views the run, selects the step and opens the review over everything.
   */
  openReview(node: string, run?: string): void;
  /** Shows an image, a `data:` URL, as large as the frame allows. */
  showImage(src: string, alt: string): void;
  toast(message: string): void;
  /** Redraws every part from the state. */
  refresh(): void;
}

/** The run being viewed, when it is among the kept ones. */
export function viewedRun(state: AppState): Run | undefined {
  return state.viewingRun === null ? undefined : state.runs.find((run) => run.id === state.viewingRun);
}

/** The step of `run` that waits for a person's approval, if one does. */
export function askingStep(run: Run): string | undefined {
  if (run.status !== "waiting") return undefined;
  return Object.keys(run.steps).find((id) => run.steps[id].status === "waiting" && run.steps[id].wait?.kind === "approval");
}

/** Names one asking of an approval: the run, the step, and the wait's `attempt`. */
export function askingKey(run: string, node: string, attempt: string): string {
  return JSON.stringify([run, node, attempt]);
}

/**
 * The viewed run's detail, when it was fetched since step `id` of `run` last changed: what it
 * holds of the step (its whole output, its review) is then of the step as `run` has it, not of an
 * earlier attempt at it that the run was retried past.
 */
export function detailOf(state: AppState, run: Run, id: string): RunDetail | undefined {
  const detail = state.runDetail;
  if (detail?.id !== run.id) return undefined;
  const fetched = detail.steps[id], now = run.steps[id];
  const same = fetched?.status === now?.status && fetched?.finishedAt === now?.finishedAt && fetched?.wait?.attempt === now?.wait?.attempt;
  return same ? detail : undefined;
}

/**
 * A retry as the gadget would make it (see `planRetry`): the steps it keeps and those it runs
 * again, and the steps that acted in the run and would act again. Or why the gadget refuses it.
 */
export type RetryAgain = { keep: string[]; rerun: string[]; acted: ActedStep[] } | { refused: string };

// The kinds of step that act outside the workflow: on a connection, through an agent, in custom code.
const ACTS = new Set<string>(["call", "agent", "code"]);

/**
 * How a retry of `run` (from step `from`, when given) would carry it on in the workflow as it is
 * now, as the gadget plans it (`retryPlan`); null while that cannot be told here. The plan needs
 * the graph the run last executed: the one its detail brings, once that is of the run as it now
 * stands, or the workflow itself while the run executed the workflow as it stands.
 *
 * A retry would repeat an action when a step that acted in the run -- one of those kinds, in the
 * run's own graph, that the run had begun (whatever its status says now: one can fail after
 * acting) -- is not among those kept, and the retry runs a step of those kinds. Those steps are
 * `acted`, with those the run remembers from an attempt a retry forgot (`Run.acted`). This is
 * cautious: a step renamed since is not kept under its old name, and counts, and so does one
 * removed, while another that acts runs again.
 */
export function planRetry(state: AppState, run: Run, from?: string): RetryAgain | null {
  const detail = state.runDetail;
  const was = detail?.id === run.id && detail.revision === run.revision && (detail.retries ?? 0) === (run.retries ?? 0)
    ? detail.graph
    : run.revision === state.workflow.revision ? state.workflow : null;
  if (!was) return null;
  const plan = retryPlan(run, was, state.workflow, from);
  if ("refused" in plan) return plan;
  const acts = plan.rerun.some((id) => state.workflow.nodes.some((node) => node.id === id && ACTS.has(node.kind)));
  const begun = (id: string): boolean => {
    const step = Object.hasOwn(run.steps, id) ? run.steps[id] : undefined;
    return !!step && step.status !== "pending" && (step.status !== "skipped" || step.finishedAt !== undefined);
  };
  const acted = new Map<string, ActedStep>();
  if (acts) {
    for (const node of was.nodes) {
      if (ACTS.has(node.kind) && begun(node.id) && !plan.keep.includes(node.id)) acted.set(node.id, { id: node.id, title: node.title || node.id });
    }
    for (const step of run.acted ?? []) if (!acted.has(step.id)) acted.set(step.id, { id: step.id, title: step.title || step.id });
  }
  return { keep: plan.keep, rerun: plan.rerun, acted: [...acted.values()] };
}

/** Steps' titles, quoted, as a list for a sentence: “A”, “B” and “C”. */
export function titled(steps: ActedStep[]): string {
  return new Intl.ListFormat("en").format(steps.map((step) => `“${step.title}”`));
}

/**
 * How far the review of step `node` of `run`, which waits for approval, has come: what it shows
 * is here ("shown"), on its way ("loading"), or failed to load ("failed"), or the reviewer chose
 * to decide without it ("unseen"). Only "shown" and "unseen" may be decided on. What it shows is
 * in the run's detail fetched since the step was asked this time (see `detailOf`); a step that
 * shows nothing has nothing there, and is "shown" then too.
 */
export function reviewShown(app: Pick<App, "state" | "unseen">, run: Run, node: string): "shown" | "loading" | "failed" | "unseen" {
  if (detailOf(app.state, run, node)) return "shown";
  if (!app.state.runDetailFailed) return "loading";
  return choseUnseen(app, run, node, "detail") ? "unseen" : "failed";
}

/**
 * Names, in `App.unseen`, what the reviewer of step `node` of `run`, as it is asked now, chose to
 * decide without: what the step shows, or the images in it that failed to load. One choice is not
 * the other: having let go of the one, the reviewer is asked again about the other.
 */
export function unseenKey(run: Run, node: string, what: "detail" | "images"): string | null {
  const wait = run.steps[node]?.wait;
  return wait?.kind === "approval" ? JSON.stringify([askingKey(run.id, node, wait.attempt), what]) : null;
}

/** Whether the reviewer chose to decide without `what` (see `unseenKey`). */
export function choseUnseen(app: Pick<App, "unseen">, run: Run, node: string, what: "detail" | "images"): boolean {
  const key = unseenKey(run, node, what);
  return key !== null && app.unseen.has(key);
}

const NOTHING: Graph = { nodes: [], edges: [] };

/**
 * The graph the canvas and the step panel show: while a run is viewed, the one that run executes
 * (its steps are named as they were when it started, and a waiting step is decided by that name);
 * otherwise the workflow as it is now. Until a viewed run's graph has loaded there is nothing to
 * show, unless the run executes the workflow as it is now.
 */
export function shownGraph(state: AppState): Graph {
  const { runDetail } = state;
  if (state.viewingRun === null) return state.workflow;
  if (runDetail?.id === state.viewingRun) return runDetail.graph;
  // The run's graph is still on its way. A run of the workflow as it stands executes what is
  // shown already; any other is not drawn from the workflow's steps, which may only share names
  // with the run's.
  return viewedRun(state)?.revision === state.workflow.revision ? state.workflow : NOTHING;
}

/** The revision the workflow's step named `id` came to be at (see `Workflow.born`), if it has one. */
export function bornOf(workflow: Workflow, id: string): number | undefined {
  return Object.hasOwn(workflow.born, id) ? workflow.born[id] : undefined;
}

/**
 * Whether the workflow's step named `id` is the step of that name `run` executes: it is when it
 * came to be no later than the revision the run executes, and otherwise only took the name.
 */
export function inRun(state: AppState, run: Run, id: string): boolean {
  const born = bornOf(state.workflow, id);
  return born !== undefined && born <= run.revision;
}

/** The selected node, when one is, in the shown graph (see `shownGraph`) or in `graph`. */
export function selectedNode(state: AppState, graph: Graph = shownGraph(state)): WorkflowNode | undefined {
  const { selection } = state;
  return selection?.type === "node" ? graph.nodes.find((node) => node.id === selection.id) : undefined;
}

/**
 * The selected step of the workflow as it is now, for what is done to the workflow rather than
 * shown. While a run is viewed the selection is one of that run's steps, and the workflow's step
 * of its name counts only when it is that step (see `inRun`).
 */
export function selectedNow(state: AppState): WorkflowNode | undefined {
  const node = selectedNode(state, state.workflow);
  if (!node || state.viewingRun === null) return node;
  const run = viewedRun(state);
  return run && inRun(state, run, node.id) ? node : undefined;
}

const DAY_NAMES: Record<string, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };
const WEEKDAYS = "MO,TU,WE,TH,FR";

/** A schedule's days as a card says them: `Weekdays`, `Every day`, `Mon, Thu`. */
function daysText(days: string): string {
  const picked = Object.keys(DAY_NAMES).filter((day) => days.split(",").includes(day));
  if (picked.length === 7) return "Every day";
  if (picked.join(",") === WEEKDAYS) return "Weekdays";
  return picked.map((day) => DAY_NAMES[day]).join(", ") || "No days";
}

const two = (value: unknown) => String(Number(value) || 0).padStart(2, "0");
const oneLine = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

/** One line saying what a node is set to do, for its card. `problem` marks a setting still missing. */
export function summarize(node: WorkflowNode, surroundings: Surroundings): { text: string; problem?: boolean } {
  const { config } = node;
  const missing = (text: string) => ({ text, problem: true });
  switch (node.kind) {
    case "manual":
      return { text: "Starts when you press Run" };
    case "schedule": {
      const time = `${two(config.hour)}:${two(config.minute)}`;
      const when = config.cadence === "interval"
        ? `Every ${config.everyMinutes} min`
        : config.cadence === "hourly"
          ? `Hourly at :${two(config.minute)}`
          : config.cadence === "daily"
            ? `Daily at ${time}`
            : `${daysText(String(config.days))} at ${time}`;
      // What is wrong comes first: a card has room for a few words.
      const registered = surroundings.schedules[node.id];
      return registered?.current ? { text: when } : { text: `${registered ? "Changed" : "Not registered"} · ${when}`, problem: true };
    }
    case "event":
      return { text: oneLine(config.description) || "Starts when an event arrives" };
    case "call":
      return config.binding && config.method ? { text: `${config.binding}.${config.method}` } : missing("Choose a connection and method");
    case "ai":
      return config.binding ? { text: oneLine(config.prompt) || String(config.binding) } : missing("Choose an AI model");
    case "agent":
      return config.binding ? { text: oneLine(config.prompt) || String(config.binding) } : missing("Choose an agent spawner");
    case "condition":
      return oneLine(config.expression) ? { text: oneLine(config.expression) } : missing("Set a condition");
    case "set":
      return { text: oneLine(config.value) };
    case "approval":
      return { text: oneLine(config.message) };
    case "code":
      return config.step ? { text: String(config.step) } : missing("Choose a custom step");
  }
}

/** One line saying how a step went, for its card while a run is viewed. */
export function describeStep(step: StepState): string {
  switch (step.status) {
    case "running":
      return "Running…";
    case "waiting":
      return step.wait?.kind === "approval" ? "Waiting for approval" : "Waiting for the agent";
    case "failed":
      return oneLine(step.error) || "Failed";
    case "skipped":
      return "Skipped";
    case "pending":
      return "Not run yet";
    case "succeeded":
      return step.finishedAt !== undefined && step.startedAt !== undefined ? `Done in ${duration(step.finishedAt - step.startedAt)}` : "Done";
  }
}

/** A span of milliseconds as a person reads it: `340 ms`, `2.4 s`, `3 min 5 s`. */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** The settings of `node`'s kind that apply to it as it is set now. */
export function visibleFields(node: WorkflowNode) {
  return kindSpec(node.kind).fields.filter((field) => fieldApplies(field, node.config));
}
