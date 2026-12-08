// Workflow: a visual editor for a multi-step automation. The graph of steps is drawn on a canvas
// that pans and zooms; a side panel edits the selected step, or lists the runs; and a run's
// progress is marked on the canvas as it happens.
//
// This file is the shell: the state, the toolbar, the menu a step is added from, and the
// connection to the gadget's Durable Object. The parts it assembles are in lib/: the canvas
// (canvas.ts), the step panel (step-panel.ts) and the runs panel (runs-panel.ts), each handed the
// `App` defined in app.ts.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { ActedStep, EditResult, GadgetHost, GadgetStub, GraphOp, NodeKind, Run, Snapshot, Workflow, WorkflowEvent } from "./lib/protocol.ts";
import { type App, type AppState, type ConnectFrom, type RetryAgain, type Selection, askingStep, bornOf, inRun, planRetry, selectedNode, selectedNow, shownGraph, titled, viewedRun } from "./lib/app.ts";
import { createCanvas } from "./lib/canvas.ts";
import { KINDS, isTrigger, kindSpec, pickTrigger } from "./lib/graph.ts";
import { type Point, autoLayout, nodeBox, placeNear, toScreen } from "./lib/geometry.ts";
import { KIND_ICONS, UI_ICONS } from "./lib/icons.ts";
import { createReview } from "./lib/review.ts";
import { createRunsPanel, describeRun } from "./lib/runs-panel.ts";
import { createStepPanel } from "./lib/step-panel.ts";
import { APP_CSS } from "./lib/styles.ts";
import { createImageStore, createImageViewer } from "./lib/value-view.ts";

/** How often the editor asks the server whether it is still subscribed and up to date. */
const HEARTBEAT_MS = 20_000;
const TOAST_MS = 5_000;
/** How much longer a toast stays for each character past the first hundred: a long refusal takes reading. */
const TOAST_MS_PER_CHAR = 40;
const TOAST_MAX_MS = 30_000;
/** How long after Retry asks its question an answer to go ahead is not yet taken. */
const RETRY_CONFIRM_MS = 700;
const GROUPS: [KindGroup, string][] = [["trigger", "Triggers"], ["action", "Actions"], ["logic", "Logic"]];
type KindGroup = "trigger" | "action" | "logic";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function button(className: string, title: string, paths: string, label?: string): HTMLButtonElement {
  const node = el("button", { class: className, type: "button", title, "aria-label": title, html: icon(paths) });
  if (label) node.append(el("span", { class: "lbl", text: label }));
  return node;
}

/** A retry the banner asks about before it is made (see `askRetry`). */
interface RetryAsked {
  /** The failure it would carry on from, and how (see `retryKey`). */
  key: string;
  /** The steps that acted in the run, and would act again (see `planRetry`). */
  acted: ActedStep[];
  /** When it was asked. */
  at: number;
  /** The run's `retries` and the workflow's revision when it was asked: the retry asked about. */
  retries: number;
  revision: number;
}

/**
 * How long a run's detail may take to arrive before what waits for it (a review) counts it as
 * failed, and offers to ask for it again or to decide without it. Long enough for a slow
 * connection to bring a large run; short enough that a lost request does not hold a reviewer.
 */
const DETAIL_PATIENCE_MS = 15_000;

/** The running editor: `stop` ends its timers and listeners. */
export interface Editor {
  stop(): void;
}

function start(gadget: GadgetStub, host: GadgetHost): Editor {
  const clientId = "c" + Math.random().toString(36).slice(2, 12);
  const state: AppState = {
    workflow: { nodes: [], edges: [], revision: 0, born: {}, lastModified: 0 },
    runs: [],
    surroundings: { bindings: [], customSteps: [], schedules: {}, problems: [] },
    problems: [],
    selection: null,
    view: { scale: 1, x: 0, y: 0 },
    viewingRun: null,
    runDetail: null,
    runDetailFailed: false,
    panel: "none",
  };
  let stopped = false;
  // The name the latest Run pressed here gave its request, until that request's run has been
  // shown or has failed to start: a name of its own, so that this run and no other is the one shown.
  let awaited: string | null = null;
  let asked = 0;
  // The retry that is being asked about in the banner, when retrying may repeat what a step did:
  // the failure it would carry on from (see `retryKey`), the step it warns of, when it was asked,
  // and the run's retries and the workflow's revision then, which name the retry it asks about.
  let retryAsked: RetryAsked | null = null;
  let menu: HTMLElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  /* ── Shell ────────────────────────────────────────────────────────────── */

  document.head.append(el("style", { text: APP_CSS }));

  const addButton = button("tb labeled", "Add a step", UI_ICONS.plus, "Add step");
  const tidyButton = button("tb", "Tidy the layout", UI_ICONS.tidy);
  const zoomOut = button("tb wide-only", "Zoom out", UI_ICONS.minus);
  const zoomLabel = el("button", { class: "tb zoom wide-only", type: "button", title: "Show the whole workflow" });
  const zoomIn = button("tb wide-only", "Zoom in", UI_ICONS.plus);
  const fitButton = button("tb", "Show the whole workflow", UI_ICONS.fit);
  const runsCount = el("span", { class: "count", hidden: true });
  const runsButton = button("tb labeled", "Runs", UI_ICONS.history, "Runs");
  runsButton.append(runsCount);
  const runButton = button("tb primary", "Run the workflow", UI_ICONS.play, "Run");
  const sync = el("div", { class: "sync", role: "status", hidden: true, text: "Reconnecting…" });
  const bar = el("header", { class: "bar" }, [
    addButton,
    tidyButton,
    el("div", { class: "bar-space" }),
    sync,
    zoomOut,
    zoomLabel,
    zoomIn,
    fitButton,
    el("div", { class: "sep" }),
    runsButton,
    runButton,
  ]);

  const banner = el("div", { class: "banner", hidden: true });
  const hint = el("div", { class: "hint", hidden: true });
  const toastBox = el("div", { class: "toast", role: "status", "aria-live": "polite", hidden: true });

  const app: App = {
    state,
    gadget,
    host,
    clientId,
    images: createImageStore(gadget),
    comments: new Map(),
    unseen: new Set(),
    edit,
    only,
    attempt,
    select,
    openPanel,
    setView,
    viewRun,
    reloadRun,
    offerSteps,
    addStep,
    removeSelection,
    clearRuns,
    startRun,
    openReview,
    showImage: (src, alt) => viewer.show(src, alt),
    toast,
    refresh,
  };

  const canvas = createCanvas(app);
  const stepPanel = createStepPanel(app);
  const runsPanel = createRunsPanel(app);
  const review = createReview(app);
  const viewer = createImageViewer();
  canvas.element.append(banner, hint);
  const root = el("div", { id: "root" }, [bar, el("div", { class: "body" }, [canvas.element, stepPanel.element, runsPanel.element]), toastBox, review.element, viewer.element]);
  document.body.append(root);

  /* ── Drawing ──────────────────────────────────────────────────────────── */

  function refresh(): void {
    canvas.render();
    stepPanel.render();
    runsPanel.render();
    review.render();

    const waiting = state.runs.filter((run) => run.status === "waiting").length;
    runsCount.textContent = String(waiting);
    runsCount.hidden = waiting === 0;
    runsCount.title = `${waiting} waiting`;
    runsButton.classList.toggle("on", state.panel === "runs");

    const run = viewedRun(state);
    // The banner's control that has the focus: a redraw that replaces it gives the focus to its
    // replacement, or, when it went with what it did, to the control in its place (see the end).
    const focused = banner.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.control : undefined;
    banner.hidden = !run;
    if (run) {
      const stale = run.revision !== state.workflow.revision;
      const finished = run.status === "failed" || run.status === "cancelled" || run.status === "succeeded";
      const plan = finished ? planRetry(state, run) : null;
      // A retry carries the run on with the workflow as it is now, so a run that went well is
      // retried too once the workflow has changed: the steps changed since run again. Not when
      // the plan says nothing would, which the gadget would refuse.
      const retriable = run.status === "failed" || run.status === "cancelled" || (run.status === "succeeded" && stale && !(plan && "rerun" in plan && !plan.rerun.length));
      // What is asked is asked of one failure: the run failing again, there or elsewhere, is
      // another. A question taken away is said to be, since it may be just about to be answered.
      if (retryAsked && (!retriable || retryAsked.key !== retryKey(run, plan))) {
        retryAsked = null;
        toast("The question about retrying was withdrawn: the run or the workflow changed. Look at the run again before retrying.");
      }
      if (retryAsked) askRetry(run, retryAsked);
      else {
        // The controls are drawn again only when what they would do changed, so that they stay
        // put under the pointer and the focus.
        const asking = askingStep(run);
        const controls = JSON.stringify([run.id, run.status, run.retries ?? 0, run.finishedAt, state.workflow.revision, retriable, plan, asking]);
        if (banner.dataset.controls !== controls) {
          delete banner.dataset.asking;
          banner.dataset.controls = controls;
          const retry = retriable && retryButton(run, stale, plan);
          const cancel = (run.status === "running" || run.status === "waiting") && button("tb labeled", "Stop this run", UI_ICONS.stop, "Stop");
          if (cancel) cancel.addEventListener("click", () => void attempt(() => gadget.cancelRun(run.id)));
          // The run waits for someone to look at what a step made and decide: the way to that, in view.
          const decide = asking !== undefined && button("tb labeled primary", "Review the approval this run waits for", UI_ICONS.check, "Review");
          if (decide) decide.addEventListener("click", () => openReview(asking, run.id));
          const close = button("tb", "Back to editing", UI_ICONS.close);
          close.addEventListener("click", () => viewRun(null));
          for (const [control, name] of [[decide, "review"], [retry, "retry"], [cancel, "stop"], [close, "close"]] as const) {
            if (control) control.dataset.control = name;
          }
          banner.replaceChildren(el("span", { class: "pill" }), el("span", { class: "what" }), ...[decide, retry, cancel, close].filter((each) => each !== false));
        }
        // When the run started reads differently as time goes by.
        const said = describeRun(run).split(" · ");
        const pill = banner.querySelector(".pill")!;
        pill.className = `pill s-${run.status}`;
        pill.textContent = said[0];
        banner.querySelector(".what")!.textContent = said.slice(1).join(" · ") + (stale ? " · the workflow has changed since" : "");
      }
      if (focused !== undefined && !banner.contains(document.activeElement)) {
        const control = (name: string) => banner.querySelector<HTMLElement>(`[data-control="${name}"]`);
        (control(focused) ?? control("retry") ?? control("close"))?.focus();
      }
    }
    banner.classList.toggle("asking", !!run && !!retryAsked);

    // Nothing is known of the workflow until its first snapshot.
    runButton.disabled = state.workflow.revision === 0;
    tidyButton.disabled = state.viewingRun !== null;
    const onlyTriggers = state.workflow.nodes.every((node) => isTrigger(node.kind));
    hint.hidden = !!run || !onlyTriggers || state.workflow.revision === 0;
    hint.textContent = state.workflow.nodes.length
      ? "Click the dot on the trigger's right edge to add the first step. Or ask the agent: “When this runs, search the web for news about my company and email me a summary.”"
      : "Add a trigger to start: press Add step.";
  }

  // The banner's Retry. A retry runs again what the plan says (see `planRetry`), and a step among
  // that which acts on a connection may have acted already (its answer too large, or too late, or
  // the run interrupted or stopped under it, or the run went well and the step is run again for a
  // change), and would then act twice: the banner asks first. So the button acts on a plan the
  // person could be asked about, and on no other: until the run's detail has told the plan, it is
  // not yet for pressing, and pressed, asks for that detail again (an earlier fetch may have failed).
  function retryButton(run: Run, stale: boolean, plan: RetryAgain | null): HTMLButtonElement {
    const retry = stale
      ? button("tb labeled", "Carry on with the workflow as it is now: steps that changed, and those after them, run again", UI_ICONS.retry, "Retry with changes")
      : button("tb labeled", "Carry on from the step it stopped at", UI_ICONS.retry, "Retry");
    if (!plan) {
      retry.setAttribute("aria-disabled", "true");
      retry.title = "Working out which steps a retry would run again…";
      retry.setAttribute("aria-label", retry.title);
    }
    // The retry the button is for: the run as shown, and the workflow as it is now. Asked for
    // once: a second click before the run has moved on would only be refused.
    const asked = { retries: run.retries ?? 0, revision: state.workflow.revision };
    let sent = false;
    retry.addEventListener("click", () => {
      if (sent) return;
      if (!plan) {
        toast("Working out which steps a retry would run again. Try again in a moment.");
        return reloadRun();
      }
      if ("refused" in plan) return toast(plan.refused);
      if (!plan.acted.length) {
        sent = true;
        void attempt(() => gadget.retryRun(run.id, asked.retries, { revision: asked.revision })).then((done) => { sent = done !== null; });
      } else retryAsked = { key: retryKey(run, plan), acted: plan.acted, at: Date.now(), ...asked };
      refresh();
    });
    return retry;
  }

  // What a retry of `run` would carry on from: the run as it stopped this time, the workflow it
  // would take up, and what it would run again there.
  const retryKey = (run: Run, plan: RetryAgain | null): string =>
    JSON.stringify([run.id, run.retries ?? 0, run.finishedAt, state.workflow.revision, plan]);

  // Puts the question in the banner, in place of the run's controls: the warning stays in view
  // until it is answered, and the answers are named for what they do. Drawn once for a question,
  // so that it is read out once and its buttons stay put under the pointer.
  function askRetry(run: Run, asked: RetryAsked): void {
    if (banner.dataset.asking === asked.key) return;
    banner.dataset.asking = asked.key;
    delete banner.dataset.controls;
    const keep = button("tb labeled", "Leave the run as it is", UI_ICONS.close, "Don't retry");
    keep.dataset.control = "keep";
    keep.addEventListener("click", () => {
      retryAsked = null;
      refresh();
      // The focus goes back to where the question came from.
      banner.querySelector<HTMLElement>('[data-control="retry"]')?.focus();
    });
    const one = asked.acted.length === 1;
    const go = button("tb labeled", one ? "Retry, running the step again" : "Retry, running the steps again", UI_ICONS.retry, "Run it again");
    go.dataset.control = "go";
    go.addEventListener("click", () => {
      // Not by the second click of a double click on Retry, which lands before this can be read.
      if (Date.now() - asked.at < RETRY_CONFIRM_MS || retryAsked !== asked) return;
      retryAsked = null;
      // The retry is of the run as it stood when the question was put, on the workflow as it was
      // then: the gadget refuses it if the run has been retried elsewhere since, and may have
      // stopped at another step, or if the workflow has changed, and would run other steps.
      void attempt(() => gadget.retryRun(run.id, asked.retries, { revision: asked.revision }));
      refresh();
    });
    const text = `${titled(asked.acted)} may already have done what ${one ? "it does" : "they do"}. A retry runs ${one ? "it" : "them"} again.`;
    banner.replaceChildren(el("span", { class: "what", role: "alert", text }), keep, go);
    // The button pressed is gone: the focus goes to the answer that changes nothing.
    keep.focus();
  }

  function setView(view: AppState["view"]): void {
    state.view = view;
    canvas.applyView();
    zoomLabel.textContent = `${Math.round(view.scale * 100)}%`;
    closeMenu();
  }

  function toast(message: string): void {
    clearTimeout(toastTimer);
    toastBox.textContent = message;
    toastBox.hidden = false;
    const ms = Math.min(TOAST_MAX_MS, TOAST_MS + Math.max(0, message.length - 100) * TOAST_MS_PER_CHAR);
    toastTimer = setTimeout(() => { toastBox.hidden = true; }, ms);
  }

  // Brings a node into view when it is outside what the canvas shows, or under a panel that lies
  // over the canvas (on a narrow screen the panels are sheets over its lower part).
  function reveal(id: string): void {
    const node = shownGraph(state).nodes.find((each) => each.id === id);
    const stage = canvas.element.getBoundingClientRect();
    if (!node || !stage.width || !stage.height) return;
    const panel = state.panel === "step" ? stepPanel.element : state.panel === "runs" ? runsPanel.element : null;
    const cover = panel?.getBoundingClientRect();
    const sheet = cover && cover.height > 0 && cover.left < stage.right && cover.top > stage.top && cover.top < stage.bottom;
    const w = stage.width;
    const h = sheet ? cover.top - stage.top : stage.height;
    const box = nodeBox(node);
    const { scale } = state.view;
    const topLeft = toScreen(state.view, box);
    const margin = Math.min(24, w / 8, h / 8);
    const dx = topLeft.x < margin ? margin - topLeft.x : Math.min(0, w - margin - (topLeft.x + box.w * scale));
    const dy = topLeft.y < margin ? margin - topLeft.y : Math.min(0, h - margin - (topLeft.y + box.h * scale));
    if (dx || dy) setView({ ...state.view, x: state.view.x + dx, y: state.view.y + dy });
  }

  /* ── State ────────────────────────────────────────────────────────────── */

  function takeWorkflow(workflow: Workflow, always = false): void {
    if (!always && workflow.revision < state.workflow.revision) return;
    const before = state.workflow;
    state.workflow = workflow;
    // A viewed run whose graph is not here is asked for it again: an earlier asking may have
    // failed while the workflow, then the same as the run's, was shown in its place. It shows
    // nothing yet to look for the selection in.
    if (state.viewingRun !== null && state.runDetail?.id !== state.viewingRun) {
      void loadRunDetail(state.viewingRun);
      return;
    }
    const { selection } = state;
    if (!selection) return;
    // While a run is viewed, what is selected is a step of the run's graph, which an edit leaves be.
    // Otherwise it is a step of the workflow, and stays selected while it is that step: not when
    // another has been put under its name, which would be handed whatever is done next.
    const shown = shownGraph(state);
    const stillThere = selection.type === "edge"
      ? shown.edges.some((edge) => edge.id === selection.id)
      : shown.nodes.some((node) => node.id === selection.id) &&
        (state.viewingRun !== null || bornOf(before, selection.id) === bornOf(workflow, selection.id));
    if (!stillThere) deselect();
  }

  function deselect(): void {
    state.selection = null;
    if (state.panel === "step") state.panel = "none";
  }

  function takeRun(run: Run): void {
    const at = state.runs.findIndex((each) => each.id === run.id);
    if (at >= 0) state.runs[at] = run;
    else state.runs.unshift(run);
    // The run Run was last pressed for, which says so: not one another editor or a schedule
    // started meanwhile, nor one of an earlier press.
    if (awaited !== null && run.sender === awaited) {
      awaited = null;
      viewRun(run.id);
    } else if (state.viewingRun === run.id) {
      void loadRunDetail(run.id);
    }
  }

  function reloadRun(): void {
    // A fetch on its way that has not been waited on too long is answer enough.
    if (state.viewingRun === null || detailFetches.has(state.viewingRun)) return;
    void loadRunDetail(state.viewingRun);
    // What waits for it says it is on its way again.
    refresh();
  }

  // A viewed run's whole outputs: fetched when it is picked, and again as it moves on. The fetches
  // on their way, by run: one at a time for a run, each until it is answered or has been waited on
  // past `DETAIL_PATIENCE_MS`. An answer is taken only from the latest fetch for its run, and only
  // while that run is viewed. A run viewed again while its fetch is on its way waits for that one;
  // made again once answered (`again`) if the run moved on meanwhile (`run` is the run as it was).
  const detailFetches = new Map<string, { run: Run | undefined; again: boolean }>();
  async function loadRunDetail(id: string): Promise<void> {
    const run = state.runs.find((each) => each.id === id);
    const pending = detailFetches.get(id);
    if (pending) {
      if (pending.run !== run) pending.again = true;
      return;
    }
    const fetch = { run, again: false };
    detailFetches.set(id, fetch);
    state.runDetailFailed = false;
    const current = () => detailFetches.get(id) === fetch && state.viewingRun === id;
    // Waited on too long, it counts as failed for what waits for it, which offers to ask again.
    const patience = setTimeout(() => {
      const viewed = current();
      detailFetches.delete(id);
      if (!viewed) return;
      state.runDetailFailed = true;
      refresh();
    }, DETAIL_PATIENCE_MS);
    try {
      const detail = await gadget.getRun(id);
      if (current()) {
        // The canvas changes over to the run's graph, which may differ from the workflow's now.
        state.runDetail = detail;
        state.runDetailFailed = false;
        refresh();
      }
    } catch {
      // The previews the run already carries stay on show, when there are steps to show them on.
      if (current() && !state.runDetail && !shownGraph(state).nodes.length) {
        toast("This run could not be loaded. Try again in a moment.");
        viewRun(null);
      } else if (current() && !fetch.again) {
        // What waits for the detail (a review) says so, and offers to ask again.
        state.runDetailFailed = true;
        refresh();
      }
    } finally {
      clearTimeout(patience);
      if (detailFetches.get(id) === fetch) {
        detailFetches.delete(id);
        if (fetch.again && state.viewingRun === id) void loadRunDetail(id);
      }
    }
  }

  // The highest `seq` taken, from the last snapshot or an event since; and, while a subscribe is
  // being answered, the events that arrived meanwhile, which may be older or newer than its snapshot.
  let seq = 0;
  let early: WorkflowEvent[] | null = null;

  function onEvent(event: WorkflowEvent): void {
    if (stopped) return;
    // A gap in the count: an event went missing, and only a fresh snapshot holds what it said.
    if (!early && event.seq > seq + 1) void connect();
    if (early) {
      early.push(event);
      return;
    }
    if (takeEvent(event)) refresh();
  }

  // Applies `event` unless one at least as recent was taken already, and answers whether it did.
  function takeEvent(event: WorkflowEvent): boolean {
    if (event.seq <= seq) return false;
    seq = event.seq;
    if (event.type === "workflow") takeWorkflow(event.workflow);
    else if (event.type === "run") takeRun(event.run);
    else if (event.type === "surroundings") {
      state.surroundings = event.surroundings;
      state.problems = event.surroundings.problems;
    }
    else if (event.type === "runsRemoved") {
      state.runs = state.runs.filter((run) => !event.ids.includes(run.id));
      if (state.viewingRun !== null && event.ids.includes(state.viewingRun)) leaveLostRun();
    }
    return true;
  }

  /* ── Actions ──────────────────────────────────────────────────────────── */

  async function attempt<T>(call: () => Promise<T>): Promise<T | null> {
    try {
      return await call();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  function only(...ids: string[]): GraphOp[] {
    const { born } = state.workflow;
    return ids.filter((id) => Object.hasOwn(born, id)).map((id) => ({ op: "updateNode", id, born: born[id], patch: {} }));
  }

  async function edit(ops: GraphOp[]): Promise<EditResult | null> {
    const result = await attempt(() => gadget.applyOps(ops, clientId));
    if (result) {
      takeResult(result);
      refresh();
    }
    return result;
  }

  // The workflow an edit left, and the problems in it: unless this page has heard of a later
  // workflow meanwhile, whose problems those are not.
  function takeResult(result: EditResult): void {
    takeWorkflow(result.workflow);
    if (state.workflow.revision === result.workflow.revision) state.problems = result.problems;
  }

  function select(selection: Selection | null): void {
    state.selection = selection;
    if (!selection && state.panel === "step") state.panel = "none";
    // While a run is viewed, picking a step shows what it did.
    const opens = selection?.type === "node" && state.viewingRun !== null && state.panel !== "step";
    if (opens) state.panel = "step";
    refresh();
    if (opens) reveal(selection.id);
  }

  function openPanel(panel: AppState["panel"]): void {
    state.panel = panel;
    refresh();
    // The panel takes room from the canvas, and may have taken the step it is about.
    if (panel === "step" && state.selection?.type === "node") reveal(state.selection.id);
  }

  function viewRun(id: string | null): void {
    // What is selected is a step of the graph shown. It stays selected in the graph shown next only
    // when it is the same step there, which holds when the workflow's step of its name is the one
    // each run involved executes; a connection is let go.
    const { selection } = state;
    const runs = [state.viewingRun, id].filter((each) => each !== null).map((each) => state.runs.find((run) => run.id === each));
    if (selection && id !== state.viewingRun && !(selection.type === "node" && bornOf(state.workflow, selection.id) !== undefined && runs.every((run) => run && inRun(state, run, selection.id)))) deselect();
    state.viewingRun = id;
    state.runDetail = null;
    state.runDetailFailed = false;
    retryAsked = null;
    refresh();
    if (id !== null) void loadRunDetail(id);
  }

  // The viewed run when this editor asked for the finished runs to be forgotten, which it then
  // need not be told is gone, whether that is told before the answer or after it.
  let clearing: string | null = null;
  async function clearRuns(): Promise<void> {
    const run = viewedRun(state);
    if (run && run.status !== "running" && run.status !== "waiting") clearing = run.id;
    if ((await attempt(() => gadget.clearRuns())) === null) clearing = null;
  }

  // The viewed run is gone, and with it what told its steps from the workflow's, and any question
  // about retrying it. That is said, and the focus, on the banner that goes with it, goes to Runs.
  function leaveLostRun(): void {
    // Not when this editor cleared it, which it knows.
    if (state.viewingRun !== clearing) toast(retryAsked ? "The run was cleared, so the question about retrying it was withdrawn." : "The run being shown was cleared.");
    retryAsked = null;
    if (banner.contains(document.activeElement)) runsButton.focus();
    state.viewingRun = null;
    state.runDetail = null;
    state.runDetailFailed = false;
    deselect();
  }

  async function addStep(kind: NodeKind, from?: ConnectFrom): Promise<void> {
    // The step to follow is the one of that name now, whatever takes the name while this waits.
    if (from && from.born === undefined && Object.hasOwn(state.workflow.born, from.from)) from = { ...from, born: state.workflow.born[from.from] };
    if (!(await stepPanel.flush())) return;
    // A schedule starts in the time zone of whoever adds it.
    const config = kind === "schedule" ? { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "" } : undefined;
    const result = await attempt(() => from
      ? gadget.addNode({ kind, config }, from)
      : gadget.addNode({ kind, config, ...placeNear(state.workflow, canvas.center(), kind) }));
    const id = result?.created[0];
    if (!result || !id) return;
    takeResult(result);
    // Another editor may have replaced the new step already: the one under its name is not it.
    if (bornOf(state.workflow, id) !== bornOf(result.workflow, id)) return refresh();
    state.viewingRun = null;
    state.selection = { type: "node", id };
    state.panel = "step";
    refresh();
    reveal(id);
  }

  function openReview(node: string, run = state.viewingRun): void {
    if (run === null) return;
    if (state.viewingRun !== run) viewRun(run);
    // The step under review is shown in the run, its panel open beside it once the review closes.
    select({ type: "node", id: node });
    review.open(run, node);
  }

  function removeSelection(): void {
    const { selection } = state;
    // A viewed run's steps are named as they were then: the workflow's may differ.
    if (!selection || state.viewingRun !== null) return;
    void edit(selection.type === "node" ? [...only(selection.id), { op: "removeNodes", ids: [selection.id] }] : [{ op: "removeEdges", ids: [selection.id] }]);
  }

  function startRun(trigger?: string): void {
    // The trigger is chosen now, from the workflow as it is shown, and named with the revision it
    // came to be at: one that takes its name, or its place as the only trigger, while the settings
    // are saved is not the one meant, and the server starts no run from it.
    if (state.workflow.revision === 0) return;
    let named = trigger;
    const run = viewedRun(state);
    if (named === undefined && run) {
      // While a run is viewed, Run is asked of what is shown: the trigger selected in the run, or
      // else the one the run started from. That trigger is started when the workflow still has
      // it, and none is when it does not: the workflow's trigger of its name, or its only
      // trigger, is another.
      // (Until the run's graph has arrived, what is selected was carried over from the workflow
      // or another run because it is the same step there.)
      const shown = selectedNode(state) ?? selectedNow(state);
      const meant = shown && isTrigger(shown.kind) ? shown.id : run.trigger;
      if (!inRun(state, run, meant)) {
        toast(`The workflow no longer has this run's trigger “${meant}”. Go back to editing to start a run of the workflow as it is now.`);
        return;
      }
      named = meant;
    } else if (named === undefined) {
      const picked = selectedNow(state);
      if (picked && isTrigger(picked.kind)) named = picked.id;
    }
    let from: string;
    try {
      from = pickTrigger(state.workflow, named).id;
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
      return;
    }
    const born = Object.hasOwn(state.workflow.born, from) ? state.workflow.born[from] : undefined;
    const sender = `${clientId}:${++asked}`;
    awaited = sender;
    // A run reads the settings as saved: one that could not be saved stops it, and its toast says why.
    void stepPanel.flush()
      .then((saved) => saved ? attempt(() => gadget.run({ trigger: from, born, sender })) : null)
      .then((run) => {
        // Shown already when an event or a snapshot told of it first; and not shown at all when
        // Run has been pressed again since, which is for that press's run.
        if (awaited !== sender) return;
        awaited = null;
        if (!run) return;
        if (!state.runs.some((each) => each.id === run.id)) state.runs.unshift(run);
        viewRun(run.id);
      });
  }

  /* ── The menu a step is added from ────────────────────────────────────── */

  function closeMenu(): void {
    menu?.remove();
    menu = null;
  }

  function offerSteps(at: Point, from?: ConnectFrom): void {
    closeMenu();
    const source = from ? state.workflow.nodes.find((node) => node.id === from.from) : undefined;
    // The step the menu says the new one comes after, not another that takes its name meanwhile.
    const follows = source && from ? { ...from, born: from.born ?? state.workflow.born[source.id] } : undefined;
    const items: HTMLElement[] = [];
    const opened = el("div", { class: "menu", role: "menu", "aria-label": "Add a step" });
    if (source) opened.append(el("div", { class: "menu-group", text: `After “${source.title}”` }));
    for (const [group, label] of GROUPS) {
      // Nothing connects into a trigger, so none is offered after a step.
      if (source && group === "trigger") continue;
      if (!source) opened.append(el("div", { class: "menu-group", text: label }));
      for (const spec of KINDS.filter((kind) => kind.group === group)) {
        const item = el("button", { class: `menu-item g-${group}`, type: "button", role: "menuitem" }, [
          el("span", { class: "node-icon", html: icon(KIND_ICONS[spec.kind]) }),
          el("div", {}, [el("div", { class: "menu-label", text: spec.label }), el("div", { class: "menu-desc", text: spec.description })]),
        ]);
        item.addEventListener("click", () => {
          closeMenu();
          void addStep(spec.kind, follows);
        });
        items.push(item);
        opened.append(item);
      }
    }
    opened.addEventListener("keydown", (event) => {
      const index = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "Escape") closeMenu();
      else if (event.key === "ArrowDown") items[(index + 1) % items.length].focus();
      else if (event.key === "ArrowUp") items[(index - 1 + items.length) % items.length].focus();
      else return;
      event.preventDefault();
    });
    document.body.append(opened);
    menu = opened;
    // Kept on screen: to the left of or above the point when there is no room after it.
    opened.style.left = `${Math.max(8, Math.min(at.x, window.innerWidth - opened.offsetWidth - 8))}px`;
    opened.style.top = `${Math.max(8, Math.min(at.y, window.innerHeight - opened.offsetHeight - 8))}px`;
    items[0]?.focus();
  }

  const onPointerDown = (event: Event) => {
    if (menu && !menu.contains(event.target as Node)) closeMenu();
  };
  document.addEventListener("pointerdown", onPointerDown, true);

  /* ── Toolbar ──────────────────────────────────────────────────────────── */

  addButton.addEventListener("click", () => {
    if (menu) return closeMenu();
    const box = addButton.getBoundingClientRect();
    const picked = selectedNow(state);
    offerSteps({ x: box.left, y: box.bottom + 6 }, picked ? { from: picked.id, port: kindSpec(picked.kind).ports[0].id } : undefined);
  });
  tidyButton.addEventListener("click", async () => {
    // Tidying is of the workflow, as shown when the button is pressed: not of a viewed run's
    // graph, and not of steps that take the shown ones' names while what was typed is saved.
    if (state.viewingRun !== null) return;
    const { workflow } = state;
    const ops: GraphOp[] = [...only(...workflow.nodes.map((node) => node.id)), { op: "moveNodes", positions: autoLayout(workflow) }];
    if (!(await stepPanel.flush())) return;
    if (await edit(ops)) canvas.fit();
  });
  zoomOut.addEventListener("click", () => canvas.zoom(-1));
  zoomIn.addEventListener("click", () => canvas.zoom(1));
  zoomLabel.addEventListener("click", () => canvas.fit());
  fitButton.addEventListener("click", () => canvas.fit());
  runsButton.addEventListener("click", () => openPanel(state.panel === "runs" ? "none" : "runs"));
  runButton.addEventListener("click", () => startRun());

  /* ── Connection ───────────────────────────────────────────────────────── */

  let shownOnce = false;
  // Takes a snapshot, then the events that arrived while it was on its way and happened after it.
  // Takes nothing, and answers false, when one of those is missing: the events past the gap would
  // leave this page counting as far as the server does, while showing what the lost one changed
  // as it was before.
  function takeSnapshot(snapshot: Snapshot, arrived: WorkflowEvent[]): boolean {
    const later = arrived.filter((event) => event.seq > snapshot.seq).sort((a, b) => a.seq - b.seq);
    if (later.some((event, index) => event.seq !== snapshot.seq + 1 + index)) return false;
    takeWorkflow(snapshot.workflow, true);
    state.runs = snapshot.runs;
    state.surroundings = { bindings: snapshot.bindings, customSteps: snapshot.customSteps, schedules: snapshot.schedules, problems: snapshot.problems };
    state.problems = snapshot.problems;
    if (state.viewingRun !== null && !viewedRun(state)) leaveLostRun();
    // The run Run was pressed for may be told of here first.
    const mine = awaited === null ? undefined : state.runs.find((run) => run.sender === awaited);
    if (mine) {
      awaited = null;
      viewRun(mine.id);
    } else if (state.viewingRun !== null) {
      // The viewed run may have moved on while this page was not told: its detail is fetched again.
      void loadRunDetail(state.viewingRun);
    }
    // A new snapshot may come from a restarted object, whose count starts again.
    seq = snapshot.seq;
    for (const event of later) takeEvent(event);
    sync.hidden = true;
    refresh();
    if (!shownOnce) {
      shownOnce = true;
      canvas.fit(true);
    }
    return true;
  }

  let connecting: Promise<void> | null = null;
  function connect(): Promise<void> {
    connecting ??= (async () => {
      for (let tries = 0; !stopped; tries++) {
        early = [];
        try {
          const snapshot = await gadget.subscribe(onEvent, { clientId });
          if (stopped) return;
          if (takeSnapshot(snapshot, early)) {
            early = null;
            // Changes a failed save left unsaved go now that the gadget answers again.
            void stepPanel.flush();
            return;
          }
          // An event after the snapshot went missing: only another snapshot holds what it said.
        } catch (error) {
          console.error("Workflow: could not reach the gadget", error);
          sync.hidden = false;
        }
        await sleep(Math.min(10_000, 500 * 2 ** tries));
      }
    })().finally(() => {
      connecting = null;
      early = null;
    });
    return connecting;
  }

  // The server calls a plain function back, so nothing tells this page when the server has
  // forgotten it (the object restarted) or when an event went missing. It asks, and subscribes
  // again for a fresh snapshot when either happened. An edit is broadcast as an event, so a
  // revision this page has not seen is a missed event too.
  async function heartbeat(): Promise<void> {
    if (stopped || connecting || document.hidden) return;
    try {
      const pulse = await gadget.heartbeat(clientId);
      if (!pulse.subscribed || pulse.seq > seq || pulse.revision > state.workflow.revision) {
        await connect();
      } else {
        // Keeps "3 min ago" honest.
        runsPanel.render();
      }
      sync.hidden = true;
    } catch {
      sync.hidden = false;
      await connect();
    }
  }
  const beat = setInterval(() => void heartbeat(), HEARTBEAT_MS);
  const onVisible = () => void heartbeat();
  document.addEventListener("visibilitychange", onVisible);
  // A change still waiting out its delay is sent before the page goes away.
  const onHide = () => void stepPanel.flush();
  window.addEventListener("pagehide", onHide);

  setView(state.view);
  refresh();
  void connect();

  return {
    stop() {
      stopped = true;
      clearInterval(beat);
      clearTimeout(toastTimer);
      document.removeEventListener("visibilitychange", onVisible);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pagehide", onHide);
      closeMenu();
      root.remove();
    },
  };
}

export default {
  main(gadget: GadgetStub, host: GadgetHost): Editor {
    return start(gadget, host);
  },
};
