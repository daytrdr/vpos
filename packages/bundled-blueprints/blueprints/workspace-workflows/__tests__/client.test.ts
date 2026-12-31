import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import client, { type Editor } from "../files/client.ts";
import { applyOps, bornAfter, freshNodeId, starterGraph } from "../files/lib/graph.ts";
import type { EditResult, GadgetStub, Graph, GraphOp, JsonValue, Problem, Pulse, Run, ScheduleState, Snapshot, Subscriber, Workflow, WorkflowEvent } from "../files/lib/protocol.ts";

/** An event as a test describes it; the fake gadget numbers it. */
type EventBody = { [K in WorkflowEvent["type"]]: Omit<Extract<WorkflowEvent, { type: K }>, "seq"> }[WorkflowEvent["type"]];

const unused = async (): Promise<never> => { throw new Error("The test does not expect this call."); };

// jsdom has no modal dialogs: enough of one for the editor's, opened and closed as a browser does
// it, which tells of the closing a moment later.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
  this.querySelector<HTMLElement>("[autofocus]")?.focus();
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  if (!this.open) return;
  this.removeAttribute("open");
  queueMicrotask(() => this.dispatchEvent(new Event("close")));
};

// The editor over a gadget that keeps its workflow in memory and applies edits with the real graph
// rules, so what the editor draws after an edit is what a real gadget would have answered. jsdom
// lays nothing out, so these pin the wiring -- what a gesture asks of the gadget, and what an
// answer or an event puts on screen -- and leave geometry to geometry.test.ts.
function fakeGadget(initial: Graph = starterGraph()) {
  let workflow: Workflow = { ...initial, revision: 1, born: bornAfter({}, initial, [], 1), lastModified: 0 };
  const runs: Run[] = [];
  // The graph each run executes, as the server keeps it beside the run.
  const runGraphs = new Map<string, Graph>();
  // What the server would find wrong with the workflow, and the reviews and whole outputs of each
  // run (by run id, then node id), as a test sets them.
  const state = {
    subscriber: undefined as Subscriber | undefined,
    pulse: undefined as Partial<Pulse> | undefined,
    seq: 0,
    problems: [] as Problem[],
    reviews: {} as Record<string, Record<string, JsonValue>>,
    outputs: {} as Record<string, Record<string, JsonValue>>,
  };
  // Numbers an event as the server does and sends it to the subscribed editor; a `lost` one is
  // numbered and never arrives.
  const emit = (body: EventBody, lost = false): WorkflowEvent => {
    const event = { ...body, seq: ++state.seq } as WorkflowEvent;
    if (!lost) state.subscriber?.(event);
    return event;
  };
  const addRun = (run: Run, graph: Graph = workflow) => {
    runs.unshift(run);
    runGraphs.set(run.id, graph);
    emit({ type: "run", run });
  };
  const commit = (ops: GraphOp[]): EditResult => {
    const applied = applyOps(workflow, ops);
    const revision = workflow.revision + 1;
    workflow = { ...applied.graph, revision, born: bornAfter(workflow.born, applied.graph, applied.removed, revision), lastModified: 0 };
    return { workflow, created: applied.created, problems: state.problems };
  };
  const gadget: GadgetStub = {
    subscribe: async (callback) => {
      state.subscriber = callback;
      return { workflow, runs: [...runs], bindings: ["SLACK"], customSteps: [], schedules: {}, problems: state.problems, seq: state.seq };
    },
    heartbeat: async () => ({ revision: workflow.revision, seq: state.seq, subscribed: true, ...state.pulse }),
    getWorkflow: async () => workflow,
    applyOps: async (ops) => commit(ops),
    addNode: async (node, connectFrom) => {
      const id = freshNodeId(node.kind, workflow.nodes.map((each) => each.id));
      const ops: GraphOp[] = [{ op: "addNode", node: { x: 400, y: 120, ...node, id } }];
      if (connectFrom) ops.push({ op: "addEdge", from: connectFrom.from, to: id, port: connectFrom.port });
      if (connectFrom?.born !== undefined) ops.unshift({ op: "updateNode", id: connectFrom.from, born: connectFrom.born, patch: {} });
      return commit(ops);
    },
    run: async (options) => {
      // As the server: a run asked of one trigger is refused for another that has its name.
      if (options?.trigger !== undefined && options.born !== undefined && workflow.born[options.trigger] !== options.born) {
        throw new Error(`"${options.trigger}" is no longer the step this was asked for: that one was removed, renamed or replaced.`);
      }
      const run: Run = {
        id: `r${runs.length + 1}`,
        trigger: options?.trigger ?? "start",
        status: "succeeded",
        startedAt: 1_000,
        finishedAt: 1_250,
        revision: workflow.revision,
        ...(options?.sender !== undefined && { sender: options.sender }),
        steps: { start: { status: "succeeded", startedAt: 1_000, finishedAt: 1_000, output: "{}" } },
      };
      addRun(run);
      return run;
    },
    listRuns: async () => [...runs],
    getRun: async (id) => ({ ...runs.find((run) => run.id === id)!, graph: runGraphs.get(id) ?? workflow, outputs: state.outputs[id] ?? { start: {} }, reviews: state.reviews[id] ?? {} }),
    updateNode: unused,
    removeNode: unused,
    connectSteps: unused,
    disconnectSteps: unused,
    setWorkflow: unused,
    tidy: unused,
    describe: unused,
    cancelRun: unused,
    retryRun: unused,
    checkStep: unused,
    getAsset: unused,
    decide: unused,
    clearRuns: unused,
    registerSchedule: unused,
    triggerParams: unused,
  };
  return { gadget, state, commit, emit, addRun, workflow: () => workflow };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const nodeIds = () => Array.from(document.querySelectorAll(".node"), (node) => node.getAttribute("data-id"));
const visible = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((each) => !each.hidden);

// A pointer event as the canvas reads one. jsdom has no PointerEvent, so it is a mouse event that
// carries a pointer's id and type.
function pointer(type: string, target: Element, x = 0, y = 0): void {
  target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 }), { pointerId: 1, pointerType: "mouse" }));
}

// A press and release on a node, without the click a browser sends after them.
function press(id: string): Element {
  const node = $(`.node[data-id="${id}"]`)!;
  pointer("pointerdown", node);
  pointer("pointerup", node);
  return node;
}

function tap(id: string): void {
  press(id).dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

let editor: Editor | undefined;
async function open(fake = fakeGadget()) {
  const openAgentChat = vi.fn();
  editor = client.main(fake.gadget, { openAgentChat });
  await tick();
  return { ...fake, openAgentChat };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  editor?.stop();
  editor = undefined;
  document.head.replaceChildren();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("showing the workflow", () => {
  it("draws the snapshot's steps and connections", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "post", kind: "call", title: "Post it" } },
      { op: "addEdge", from: "start", to: "post" },
    ]);
    await open(fake);
    expect(nodeIds()).toEqual(["start", "post"]);
    expect($('.node[data-id="post"] .node-title')!.textContent).toBe("Post it");
    expect(document.querySelectorAll(".edge")).toHaveLength(1);
  });

  // The Workshop prints a gadget by printing its page, and checks every bundled client for this.
  it("carries print styles", async () => {
    await open();
    expect($("style")!.textContent).toContain("@media print");
  });

  it("takes another editor's change, and ignores one older than what it shows", async () => {
    const { emit, commit, workflow } = await open();
    const before = workflow();
    const { workflow: after } = commit([{ op: "addNode", node: { id: "note", kind: "set" } }]);
    emit({ type: "workflow", workflow: after });
    expect(nodeIds()).toEqual(["start", "note"]);
    // Events can overtake each other; an earlier revision must not undo a later one.
    emit({ type: "workflow", workflow: before });
    expect(nodeIds()).toEqual(["start", "note"]);
  });

  it("removes itself when stopped", async () => {
    await open();
    editor!.stop();
    editor = undefined;
    expect($("#root")).toBeNull();
  });
});

describe("editing", () => {
  // A touch's click is aimed after its pointerup: a panel opened on pointerup would be under the
  // finger by then and take the click, so the press opens it only once the click arrives.
  it("selects a step on press and opens its panel on the click", async () => {
    await open();
    press("start");
    expect($('.node[data-id="start"]')!.classList.contains("selected")).toBe(true);
    expect(visible(".panel")).toHaveLength(0);
    tap("start");
    expect(visible('.panel[aria-label="Step"]')).toHaveLength(1);
  });

  it("saves a setting a moment after typing stops, as this editor's own change", async () => {
    const { gadget } = await open();
    const applied = vi.spyOn(gadget, "applyOps");
    tap("start");
    const title = $<HTMLInputElement>("#f-title")!;
    title.value = "Kick off";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    expect(applied).not.toHaveBeenCalled();
    await tick(1_000);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(applied.mock.calls[0][0]).toEqual([{ op: "updateNode", id: "start", born: 1, patch: { title: "Kick off" } }]);
    expect(applied.mock.calls[0][1]).toEqual(expect.any(String));
    expect($('.node[data-id="start"] .node-title')!.textContent).toBe("Kick off");
  });

  it("offers every kind of step when nothing is selected, and adds the one picked", async () => {
    const { gadget } = await open();
    const added = vi.spyOn(gadget, "addNode");
    $('button[title="Add a step"]')!.click();
    const labels = Array.from(document.querySelectorAll(".menu .menu-label"), (label) => label.textContent);
    expect(labels).toContain("Schedule");
    expect(labels).toContain("Call a connection");
    Array.from(document.querySelectorAll<HTMLElement>(".menu .menu-item")).find((item) => item.textContent!.includes("Call a connection"))!.click();
    await tick();
    expect($(".menu")).toBeNull();
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ kind: "call", x: expect.any(Number), y: expect.any(Number) }));
    expect(nodeIds()).toEqual(["start", "call"]);
    // The new step is the one being edited.
    expect($('.node[data-id="call"]')!.classList.contains("selected")).toBe(true);
    expect(visible('.panel[aria-label="Step"]')).toHaveLength(1);
  });

  // Nothing connects into a trigger, so a menu that adds after a step must not offer one.
  it("adds after the selected step, and offers no trigger there", async () => {
    const { gadget } = await open();
    const added = vi.spyOn(gadget, "addNode");
    tap("start");
    $('button[title="Add a step"]')!.click();
    const labels = Array.from(document.querySelectorAll(".menu .menu-label"), (label) => label.textContent);
    expect(labels).not.toContain("Schedule");
    Array.from(document.querySelectorAll<HTMLElement>(".menu .menu-item")).find((item) => item.textContent!.includes("Set data"))!.click();
    await tick();
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ kind: "set" }), { from: "start", port: "out", born: 1 });
    expect(document.querySelectorAll(".edge")).toHaveLength(1);
  });

  it("shows why an edit was refused and leaves the workflow as it was", async () => {
    const { gadget } = await open();
    vi.spyOn(gadget, "addNode").mockRejectedValue(new Error("The workflow is full."));
    $('button[title="Add a step"]')!.click();
    $<HTMLElement>(".menu .menu-item")!.click();
    await tick();
    expect($(".toast")!.hidden).toBe(false);
    expect($(".toast")!.textContent).toBe("The workflow is full.");
    expect(nodeIds()).toEqual(["start"]);
  });
});

describe("running", () => {
  it("starts a run and marks its progress on the canvas", async () => {
    const { gadget } = await open();
    const ran = vi.spyOn(gadget, "run");
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(ran).toHaveBeenCalledWith({ trigger: "start", born: 1, sender: expect.any(String) });
    expect($(".banner")!.hidden).toBe(false);
    expect($(".banner .pill")!.textContent).toBe("Done");
    expect($('.node[data-id="start"]')!.classList.contains("st-succeeded")).toBe(true);
    $<HTMLElement>('.banner button[title="Back to editing"]')!.click();
    expect($(".banner")!.hidden).toBe(true);
  });

  it("starts from the selected trigger when the workflow has several", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "nightly", kind: "event" } }]);
    const { gadget } = await open(fake);
    const ran = vi.spyOn(gadget, "run");
    tap("nightly");
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(ran).toHaveBeenCalledWith({ trigger: "nightly", born: 2, sender: expect.any(String) });
  });

  it("lists the runs, and counts the ones waiting on the toolbar", async () => {
    const { emit } = await open();
    const waiting: Run = { id: "r9", trigger: "start", status: "waiting", startedAt: Date.now(), revision: 1, steps: {} };
    emit({ type: "run", run: waiting });
    expect($('button[title="Runs"] .count')!.textContent).toBe("1");
    $('button[title="Runs"]')!.click();
    expect(visible('.panel[aria-label="Runs"]')).toHaveLength(1);
    expect($(".run-list")!.textContent).toContain("Waiting");
    emit({ type: "runsRemoved", ids: ["r9"] });
    expect($('button[title="Runs"] .count')!.hidden).toBe(true);
  });
});

// The server calls a plain function back, so the page is never told that the server forgot it.
describe("staying in step with the server", () => {
  it("subscribes again when the server no longer knows it", async () => {
    const { gadget, state } = await open();
    const subscribed = vi.spyOn(gadget, "subscribe");
    state.pulse = { subscribed: false };
    await tick(25_000);
    expect(subscribed).toHaveBeenCalledTimes(1);
  });

  it("subscribes again when it missed an event", async () => {
    const { gadget, commit, emit } = await open();
    const subscribed = vi.spyOn(gadget, "subscribe");
    emit({ type: "workflow", workflow: commit([{ op: "addNode", node: { id: "note", kind: "set" } }]).workflow }, true);
    await tick(25_000);
    expect(subscribed).toHaveBeenCalledTimes(1);
    expect(nodeIds()).toEqual(["start", "note"]);
  });

  it("keeps trying to subscribe while the gadget cannot be reached", async () => {
    const fake = fakeGadget();
    const subscribe = vi.spyOn(fake.gadget, "subscribe").mockRejectedValueOnce(new Error("offline"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await open(fake);
    expect(nodeIds()).toEqual([]);
    expect($(".sync")!.hidden).toBe(false);
    await tick(1_000);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(nodeIds()).toEqual(["start"]);
    expect($(".sync")!.hidden).toBe(true);
  });
});

// Finds a shown button by what it says.
function buttonSaying(text: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((each) => each.textContent === text && !each.closest("[hidden]"));
  if (!found) throw new Error(`No button says "${text}".`);
  return found;
}

const toastText = () => ($(".toast")!.hidden ? null : $(".toast")!.textContent);

function typeInto(selector: string, value: string): void {
  const input = $<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

// Types a new title into step `a`, and waits until the save of it has been sent.
async function typeTitle(): Promise<void> {
  tap("a");
  typeInto("#f-title", "Mine, retitled");
  await tick(1_000);
}

const waitingRun = (id: string): Run => ({ id, trigger: "start", status: "waiting", startedAt: Date.now(), revision: 1, steps: {} });

describe("a viewed run", () => {
  // A run executes the graph as it was when the run started; the step it waits on keeps the name
  // it had then, whatever the editor has done to it since.
  it("offers a waiting approval and decides it by the run's name for it, after the step was renamed or removed", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "approve", kind: "approval", x: 400, y: 120 } },
      { op: "addEdge", from: "start", to: "approve" },
    ]);
    const { gadget, commit, emit, addRun } = await open(fake);
    const waiting: Run = {
      id: "r1",
      trigger: "start",
      status: "waiting",
      startedAt: Date.now(),
      revision: 2,
      steps: { start: { status: "succeeded" }, approve: { status: "waiting", wait: { kind: "approval", message: "Ship it?", attempt: "a1" } } },
    };
    addRun(waiting);
    emit({ type: "workflow", workflow: commit([{ op: "updateNode", id: "approve", patch: { id: "sign_off" } }]).workflow });
    expect(nodeIds()).toEqual(["start", "sign_off"]);
    expect($('button[title="Runs"] .count')!.textContent).toBe("1");

    $('button[title="Runs"]')!.click();
    $<HTMLElement>(".run-item")!.click();
    await tick();
    expect(nodeIds()).toEqual(["start", "approve"]);
    expect($('.node[data-id="approve"]')!.classList.contains("st-waiting")).toBe(true);
    tap("approve");
    expect($('.panel[aria-label="Step"]')!.textContent).toContain("Ship it?");

    // An edit that removes the step meanwhile leaves the run, and what is selected in it, be.
    emit({ type: "workflow", workflow: commit([{ op: "removeNodes", ids: ["sign_off"] }]).workflow });
    expect(nodeIds()).toEqual(["start", "approve"]);
    const decided = vi.spyOn(gadget, "decide").mockResolvedValue({ ...waiting, status: "running" });
    buttonSaying("Approve").click();
    await tick();
    expect(decided).toHaveBeenCalledWith("r1", "approve", { approved: true, comment: "", attempt: "a1" });

    $<HTMLElement>('.banner button[title="Back to editing"]')!.click();
    expect(nodeIds()).toEqual(["start"]);
    expect(visible('.panel[aria-label="Step"]')).toHaveLength(0);
  });
});

describe("saving settings", () => {
  // A setting longer than one may hold is refused, not cut short and saved as something nobody
  // wrote. The page says so beside the text, keeps what was typed, and saves it once it fits.
  it("says a setting is too long to save, keeps what was typed, and saves it once it fits", async () => {
    const { workflow } = await open();
    tap("start");
    const fits = JSON.stringify({ text: "x".repeat(19_989) });
    expect(fits).toHaveLength(20_000);
    const long = JSON.stringify({ text: "x".repeat(20_000) });
    typeInto("#f-input", long);
    expect($(".panel .problem:not([hidden])")!.textContent).toBe("This is 11 characters too long to save: a setting may hold 20,000.");
    await tick(1_000);
    expect(toastText()).toMatch(/is too long: a setting may hold 20,000 characters, and this is 20,011\. It was not saved\.$/);
    expect(workflow().nodes[0].config.input).toBe("{}");
    expect($<HTMLTextAreaElement>("#f-input")!.value).toBe(long);

    typeInto("#f-input", fits);
    expect($(".panel .problem:not([hidden])")).toBeNull();
    await tick(1_000);
    expect(workflow().nodes[0].config.input).toBe(fits);
  });

  // The one-line settings say so too, beside the field and not in a passing message alone.
  it("says a one-line setting is too long to save", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "post", kind: "call", config: { method: "send" } } }]);
    const { workflow } = await open(fake);
    tap("post");
    typeInto("#f-method", "m".repeat(20_003));
    const problem = $(".panel .problem:not([hidden])")!;
    expect(problem.textContent).toBe("This is 3 characters too long to save: a setting may hold 20,000.");
    expect(problem.parentElement!.contains($("#f-method"))).toBe(true);
    await tick(1_000);
    expect(workflow().nodes.find((node) => node.id === "post")!.config.method).toBe("send");
    typeInto("#f-method", "search");
    expect($(".panel .problem:not([hidden])")).toBeNull();
    await tick(1_000);
    expect(workflow().nodes.find((node) => node.id === "post")!.config.method).toBe("search");
  });

  it("keeps a change the gadget did not take, starts no run on the settings before it, and saves it on the next try", async () => {
    const { gadget, workflow } = await open();
    const applied = vi.spyOn(gadget, "applyOps").mockRejectedValueOnce(new Error("The gadget cannot be reached."));
    const ran = vi.spyOn(gadget, "run");
    tap("start");
    typeInto("#f-input", '{"n": 2}');
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(applied).toHaveBeenCalledTimes(1);
    expect(ran).not.toHaveBeenCalled();
    expect(toastText()).toBe("The gadget cannot be reached.");
    expect(workflow().nodes[0].config.input).toBe("{}");
    expect($<HTMLTextAreaElement>("#f-input")!.value).toBe('{"n": 2}');

    // Redraws do not send it again, so a refusal is shown once.
    await tick(1_000);
    expect(applied).toHaveBeenCalledTimes(1);

    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(applied).toHaveBeenCalledTimes(2);
    expect(workflow().nodes[0].config.input).toBe('{"n": 2}');
    expect(ran).toHaveBeenCalledWith({ trigger: "start", born: 1, sender: expect.any(String) });
  });

  it("sends a change made while a save is on its way after it, over what that save put back", async () => {
    const { gadget, workflow } = await open();
    let fail!: (error: Error) => void;
    const applied = vi.spyOn(gadget, "applyOps").mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    tap("start");
    typeInto("#f-title", "One");
    typeInto("#f-input", '{"a": 1}');
    await tick(1_000);
    expect(applied).toHaveBeenCalledTimes(1);
    typeInto("#f-title", "Two");
    await tick(1_000);
    // Not sent beside the first: the server takes changes in the order they were made.
    expect(applied).toHaveBeenCalledTimes(1);
    fail(new Error("offline"));
    await tick();
    expect($<HTMLInputElement>("#f-title")!.value).toBe("Two");

    $('button[title="Tidy the layout"]')!.click();
    await tick();
    expect(applied.mock.calls[1][0]).toEqual([{ op: "updateNode", id: "start", born: 1, patch: { title: "Two", config: { input: '{"a": 1}' } } }]);
    expect(workflow().nodes[0].title).toBe("Two");
  });

  it("saves a change left unsaved once it has reconnected", async () => {
    const { gadget, state, workflow } = await open();
    vi.spyOn(gadget, "applyOps").mockRejectedValueOnce(new Error("offline"));
    tap("start");
    typeInto("#f-title", "Kick off");
    await tick(1_000);
    expect(workflow().nodes[0].title).toBe("Run manually");
    state.pulse = { subscribed: false };
    await tick(20_000);
    expect(workflow().nodes[0].title).toBe("Kick off");
  });

  // A change that could not be saved waits for the step it was made to. A step another editor
  // put in that one's place, under its name, is not it: the change is dropped, not saved to it.
  it("does not save a change left unsaved to another step that has taken the step's name", async () => {
    const { gadget, commit, emit, workflow } = await open();
    const applied = vi.spyOn(gadget, "applyOps").mockRejectedValueOnce(new Error("offline"));
    const ran = vi.spyOn(gadget, "run");
    tap("start");
    typeInto("#f-input", '{"mine": true}');
    await tick(1_000);
    expect(applied).toHaveBeenCalledTimes(1);
    expect($<HTMLTextAreaElement>("#f-input")!.value).toBe('{"mine": true}');

    // Elsewhere: the trigger is deleted, and another made under its name.
    emit({ type: "workflow", workflow: commit([{ op: "removeNodes", ids: ["start"] }]).workflow });
    emit({ type: "workflow", workflow: commit([{ op: "addNode", node: { id: "start", kind: "manual", title: "Theirs", config: { input: '{"theirs": 1}' } } }]).workflow });
    await tick();
    tap("start");
    expect($<HTMLTextAreaElement>("#f-input")!.value).toBe('{"theirs": 1}');

    $('button[title="Run the workflow"]')!.click();
    await tick(1_000);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(workflow().nodes[0]).toMatchObject({ id: "start", title: "Theirs", config: { input: '{"theirs": 1}' } });
    $('button[title="Back to editing"]')!.click();
    tap("start");

    // A change typed into the new step is that step's, and is saved to it.
    typeInto("#f-title", "Ours now");
    await tick(1_000);
    expect(applied.mock.calls[1][0]).toEqual([{ op: "updateNode", id: "start", born: 3, patch: { title: "Ours now" } }]);
    expect(workflow().nodes[0]).toMatchObject({ title: "Ours now", config: { input: '{"theirs": 1}' } });
  });

  // A field being typed in keeps its text when the server sends the step's values. The text of a
  // step that was replaced is not the new step's, though: the panel starts over from that step.
  it("does not carry a focused field's text over to a step put in the step's place", async () => {
    const { gadget, commit, emit, workflow } = await open();
    const applied = vi.spyOn(gadget, "applyOps").mockRejectedValueOnce(new Error("offline"));
    tap("start");
    $<HTMLTextAreaElement>("#f-input")!.focus();
    typeInto("#f-input", '{"mine": true}');
    await tick(1_000);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe($("#f-input"));

    // Elsewhere, in one edit: the trigger is deleted and another of its kind made under its name.
    emit({ type: "workflow", workflow: commit([
      { op: "removeNodes", ids: ["start"] },
      { op: "addNode", node: { id: "start", kind: "manual", title: "Theirs", config: { input: '{"theirs": 1}' } } },
    ]).workflow });
    await tick();
    // The step that was selected is no more: nothing is selected now, and its panel has closed.
    expect(visible('.panel[aria-label="Step"]')).toHaveLength(0);
    expect($(".node.selected")).toBeNull();
    tap("start");
    expect($<HTMLTextAreaElement>("#f-input")!.value).toBe('{"theirs": 1}');
    expect($<HTMLInputElement>("#f-title")!.value).toBe("Theirs");

    // Typing on is typing into the new step, from its own text.
    const input = $<HTMLTextAreaElement>("#f-input")!;
    input.focus();
    typeInto("#f-input", `${input.value} `);
    await tick(1_000);
    expect(applied.mock.calls[1][0]).toEqual([{ op: "updateNode", id: "start", born: 2, patch: { config: { input: '{"theirs": 1} ' } } }]);
    expect(workflow().nodes[0]).toMatchObject({ title: "Theirs", config: { input: '{"theirs": 1} ' } });
  });

  // What the panel does to a step after saving what was typed (rename it, duplicate it, connect
  // it, add a step after it) is for that step: the save takes a moment, in which another step may
  // have taken its name.
  it("does not rename, connect, duplicate or follow a step that took the step's name while a save was on its way", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine" } }, { op: "addNode", node: { id: "b", kind: "set" } }]);
    const { gadget, commit, emit, workflow } = await open(fake);
    const theirs: GraphOp[] = [{ op: "removeNodes", ids: ["a"] }, { op: "addNode", node: { id: "a", kind: "set", title: "Theirs" } }];
    // Takes the save of what was typed, and holds its answer back until the test lets it
    // through, as a slow connection would.
    const held = (elsewhere = theirs) => {
      let release!: () => void;
      const real = gadget.applyOps.bind(gadget);
      const applied = vi.spyOn(gadget, "applyOps").mockImplementationOnce(async (ops, sender) => {
        const result = await real(ops, sender);
        await new Promise<void>((resolve) => { release = resolve; });
        return result;
      });
      return async () => {
        // Elsewhere, meanwhile: a step is replaced by another of its name.
        emit({ type: "workflow", workflow: commit(elsewhere).workflow });
        release();
        await tick(1_000);
        applied.mockRestore();
      };
    };
    // A rename asked for while the title was being saved.
    let letThrough = held();
    await typeTitle();
    const name = $<HTMLInputElement>("#f-name")!;
    name.value = "renamed";
    name.dispatchEvent(new Event("change", { bubbles: true }));
    await letThrough();
    expect(workflow().nodes.map((node) => [node.id, node.title])).toEqual([["start", "Run manually"], ["b", "Set data"], ["a", "Theirs"]]);
    expect(toastText()).toMatch(/no longer the step this change was made to/);

    // A connection asked for the same way.
    letThrough = held();
    await typeTitle();
    const target = $<HTMLSelectElement>('select[aria-label="Connect to"]')!;
    target.value = "b";
    target.parentElement!.querySelector("button")!.click();
    await letThrough();
    expect(workflow().edges).toEqual([]);

    // A connection to a step that is replaced meanwhile: its other end is not the step picked.
    letThrough = held([{ op: "removeNodes", ids: ["b"] }, { op: "addNode", node: { id: "b", kind: "set", title: "Their B" } }]);
    await typeTitle();
    const other = $<HTMLSelectElement>('select[aria-label="Connect to"]')!;
    other.value = "b";
    other.parentElement!.querySelector("button")!.click();
    await letThrough();
    expect(workflow().edges).toEqual([]);
    expect(toastText()).toMatch(/"b" is no longer the step this change was made to/);
    expect(workflow().nodes.map((node) => node.id)).toEqual(["start", "a", "b"]);

    // A duplicate.
    letThrough = held();
    await typeTitle();
    Array.from(document.querySelectorAll<HTMLButtonElement>(".panel-foot button")).find((button) => button.textContent === "Duplicate")!.click();
    await letThrough();
    expect(workflow().nodes.map((node) => node.id)).toEqual(["start", "b", "a"]);
    expect(toastText()).toMatch(/"a" is no longer the step/);

    // A step added after it, from the menu that named the earlier step.
    letThrough = held();
    await typeTitle();
    document.querySelector<HTMLButtonElement>('[aria-label="Add a step after this one"]')!.click();
    Array.from(document.querySelectorAll<HTMLElement>(".menu .menu-item")).find((item) => item.textContent!.includes("Set data"))!.click();
    await letThrough();
    expect(workflow().nodes.map((node) => node.id)).toEqual(["start", "b", "a"]);
    expect(workflow().edges).toEqual([]);
    expect(workflow().nodes.at(-1)!.title).toBe("Theirs");
  });

  // Run saves what was typed first, and then starts from the trigger that was selected: not from
  // another trigger put under its name while the save was on its way.
  it("starts no run from a trigger that took the selected trigger's name while a save was on its way", async () => {
    const { gadget, commit, emit, workflow } = await open();
    let release!: () => void;
    const real = gadget.applyOps.bind(gadget);
    vi.spyOn(gadget, "applyOps").mockImplementationOnce(async (ops, sender) => {
      const result = await real(ops, sender);
      await new Promise<void>((resolve) => { release = resolve; });
      return result;
    });
    const ran = vi.spyOn(gadget, "run");
    tap("start");
    typeInto("#f-input", '{"mine": true}');
    await tick(1_000);
    $('button[title="Run the workflow"]')!.click();
    emit({ type: "workflow", workflow: commit([
      { op: "removeNodes", ids: ["start"] },
      { op: "addNode", node: { id: "start", kind: "manual", title: "Theirs", config: { input: '{"theirs": 1}' } } },
    ]).workflow });
    release();
    await tick(1_000);
    expect(ran).toHaveBeenCalledWith({ trigger: "start", born: 1, sender: expect.any(String) });
    expect(toastText()).toMatch(/"start" is no longer the step this was asked for/);
    expect($('button[title="Runs"] .count')!.hidden).toBe(true);
    expect(workflow().nodes[0].title).toBe("Theirs");
  });

  // Duplicate is for the step whose button was pressed. Picking another step while what was typed
  // is still being saved neither drops the copy nor takes the selection back.
  it("duplicates the step the button was pressed for, though another is selected before its save lands", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine" } }, { op: "addNode", node: { id: "b", kind: "set" } }]);
    const { gadget, workflow } = await open(fake);
    let release!: () => void;
    const real = gadget.applyOps.bind(gadget);
    vi.spyOn(gadget, "applyOps").mockImplementationOnce(async (ops, sender) => {
      const result = await real(ops, sender);
      await new Promise<void>((resolve) => { release = resolve; });
      return result;
    });
    await typeTitle();
    Array.from(document.querySelectorAll<HTMLButtonElement>(".panel-foot button")).find((button) => button.textContent === "Duplicate")!.click();
    tap("b");
    release();
    await tick(1_000);
    expect(workflow().nodes.map((node) => [node.id, node.title])).toEqual([["start", "Run manually"], ["a", "Mine, retitled"], ["b", "Set data"], ["set", "Mine, retitled"]]);
    expect($<HTMLInputElement>("#f-name")!.value).toBe("b");
  });

  // Deleting, and drawing a connection, are sent at once: the step meant is the one this page
  // shows, which another editor may have replaced without this page having heard yet.
  it("has the server refuse deleting a step replaced before this page heard of it", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine" } }]);
    const { commit, workflow } = await open(fake);
    tap("a");
    commit([{ op: "removeNodes", ids: ["a"] }, { op: "addNode", node: { id: "a", kind: "set", title: "Theirs" } }]);
    Array.from(document.querySelectorAll<HTMLButtonElement>(".panel-foot button")).find((button) => button.textContent === "Delete")!.click();
    await tick();
    expect(workflow().nodes.map((node) => [node.id, node.title])).toEqual([["start", "Run manually"], ["a", "Theirs"]]);
    expect(toastText()).toMatch(/"a" is no longer the step this change was made to/);
  });

  // A connection is drawn to the step the pointer came over. Held there while another editor
  // puts a different step under that name, it is still for the first one.
  it("does not connect to a step that took the target's name while the connection was being drawn", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", x: 300, y: 100 } }, { op: "addNode", node: { id: "b", kind: "set", x: 600, y: 100 } }]);
    const { commit, emit, workflow } = await open(fake);
    const stage = $(".stage")!;
    // jsdom lays nothing out: the step under the pointer is the one the test says.
    const under = vi.fn((): Element | null => $('.node[data-id="b"]'));
    Object.assign(document, { elementFromPoint: under });
    const draw = (meanwhile: () => void = () => {}) => {
      pointer("pointerdown", $('.node[data-id="a"] .port.out')!, 320, 120);
      pointer("pointermove", stage, 600, 120);
      meanwhile();
      pointer("pointerup", stage, 600, 120);
    };
    try {
      draw(() => emit({ type: "workflow", workflow: commit([
        { op: "removeNodes", ids: ["b"] },
        { op: "addNode", node: { id: "b", kind: "call", title: "Theirs", x: 600, y: 100 } },
      ]).workflow }));
      await tick();
      expect(under).toHaveBeenCalled();
      expect(workflow().edges).toEqual([]);
      expect(toastText()).toMatch(/"b" is no longer the step this change was made to/);

      // Drawn again, to the step that is there now, it connects.
      draw();
      await tick();
      expect(workflow().edges).toEqual([expect.objectContaining({ from: "a", to: "b" })]);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  // A connection is drawn between the workflow's steps. When a run comes to be shown in their
  // place while the pointer is held, the steps under the pointer are that run's: dropping on one
  // connects nothing, least of all the workflow's step that has its name now.
  it("connects nothing when a run comes to be shown while a connection is being drawn", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", x: 300, y: 100 } }, { op: "addNode", node: { id: "b", kind: "set", x: 600, y: 100 } }]);
    const { commit, emit, addRun, workflow } = await open(fake);
    const earlier = workflow();
    addRun({ id: "r1", trigger: "start", status: "succeeded", startedAt: 1, revision: earlier.revision, steps: {} }, earlier);
    emit({ type: "workflow", workflow: commit([
      { op: "removeNodes", ids: ["b"] },
      { op: "addNode", node: { id: "b", kind: "call", title: "Theirs", x: 600, y: 100 } },
    ]).workflow });
    $('button[title="Runs"]')!.click();
    const stage = $(".stage")!;
    Object.assign(document, { elementFromPoint: (): Element | null => $('.node[data-id="b"]') });
    try {
      pointer("pointerdown", $('.node[data-id="a"] .port.out')!, 320, 120);
      pointer("pointermove", stage, 500, 120);
      $<HTMLElement>(".run-item")!.click();
      await tick();
      expect($('.node[data-id="b"] .node-title')!.textContent).toBe("Set data");
      pointer("pointermove", stage, 600, 120);
      pointer("pointerup", stage, 600, 120);
      await tick();
      expect(workflow().edges).toEqual([]);
      expect(toastText()).toBeNull();
      expect(stage.classList.contains("connecting")).toBe(false);

      // Back among the workflow's steps, a connection drawn to the one there now is made.
      $<HTMLElement>('.banner button[title="Back to editing"]')!.click();
      pointer("pointerdown", $('.node[data-id="a"] .port.out')!, 320, 120);
      pointer("pointermove", stage, 600, 120);
      pointer("pointerup", stage, 600, 120);
      await tick();
      expect(workflow().edges).toEqual([expect.objectContaining({ from: "a", to: "b" })]);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  // Run with no trigger selected starts from the workflow's only one: the one there when Run was
  // pressed, not another put in its place while what was typed was being saved.
  it("starts no run from a trigger that took the only trigger's place while a save was on its way", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set" } }]);
    const { gadget, commit, emit, workflow } = await open(fake);
    let release!: () => void;
    const real = gadget.applyOps.bind(gadget);
    vi.spyOn(gadget, "applyOps").mockImplementationOnce(async (ops, sender) => {
      const result = await real(ops, sender);
      await new Promise<void>((resolve) => { release = resolve; });
      return result;
    });
    const ran = vi.spyOn(gadget, "run");
    await typeTitle();
    $('button[title="Run the workflow"]')!.click();
    emit({ type: "workflow", workflow: commit([
      { op: "removeNodes", ids: ["start"] },
      { op: "addNode", node: { id: "start", kind: "manual", title: "Theirs", config: { input: '{"theirs": 1}' } } },
    ]).workflow });
    release();
    await tick(1_000);
    expect(ran).toHaveBeenCalledWith({ trigger: "start", born: 1, sender: expect.any(String) });
    expect(toastText()).toMatch(/"start" is no longer the step this was asked for/);
    expect($('button[title="Runs"] .count')!.hidden).toBe(true);
    expect(workflow().nodes.find((node) => node.id === "start")!.title).toBe("Theirs");
  });

  // Which trigger Run means is settled on this page, where it can be seen: with none to start
  // from, or several and none selected, it says so and asks nothing of the gadget.
  it("says why when Run has no one trigger to start from", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "other", kind: "manual" } }]);
    const { gadget, commit, emit } = await open(fake);
    const ran = vi.spyOn(gadget, "run");
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(toastText()).toMatch(/several triggers. Say which to start from: start, other/);
    emit({ type: "workflow", workflow: commit([{ op: "removeNodes", ids: ["start", "other"] }]).workflow });
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(toastText()).toMatch(/no trigger to start from/);
    expect(ran).not.toHaveBeenCalled();
  });

  // While a run is viewed, the step selected is that run's. The toolbar acts on the workflow: on
  // its step of that name when it is the same step, and not on one that has taken the name since.
  it("does not start from, or add after, a step that took the name of the one selected in a viewed run", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine" } }]);
    const { gadget, commit, emit, addRun, workflow } = await open(fake);
    const earlier = workflow();
    addRun({ id: "r1", trigger: "start", status: "succeeded", startedAt: 1, revision: earlier.revision, steps: {} }, earlier);
    emit({ type: "workflow", workflow: commit([
      { op: "removeNodes", ids: ["start", "a"] },
      { op: "addNode", node: { id: "start", kind: "manual", title: "Their trigger" } },
      { op: "addNode", node: { id: "other", kind: "manual" } },
      { op: "addNode", node: { id: "a", kind: "call", title: "Theirs" } },
    ]).workflow });
    const ran = vi.spyOn(gadget, "run");
    const added = vi.spyOn(gadget, "addNode");
    $('button[title="Runs"]')!.click();
    $<HTMLElement>(".run-item")!.click();
    await tick();

    tap("start");
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(ran).not.toHaveBeenCalled();
    expect(toastText()).toMatch(/The workflow no longer has this run's trigger “start”/);

    tap("a");
    expect($('.panel[aria-label="Step"]')!.textContent).toContain("Mine");
    $('button[title="Add a step"]')!.click();
    expect($(".menu")!.textContent).not.toContain("After");
    Array.from(document.querySelectorAll<HTMLElement>(".menu-item")).find((item) => item.textContent!.includes("Set data"))!.click();
    await tick();
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ kind: "set" }));
    expect(workflow().edges).toEqual([]);
  });

  // A step the run executed that is in the workflow still is the same step, and is acted on.
  it("adds after the step selected in a viewed run when the workflow still has that step", async () => {
    const { gadget, addRun, workflow } = await open();
    addRun({ id: "r1", trigger: "start", status: "succeeded", startedAt: 1, revision: 1, steps: {} });
    const added = vi.spyOn(gadget, "addNode");
    $('button[title="Runs"]')!.click();
    $<HTMLElement>(".run-item")!.click();
    await tick();
    tap("start");
    $('button[title="Add a step"]')!.click();
    expect($(".menu")!.textContent).toContain("After “Run manually”");
    Array.from(document.querySelectorAll<HTMLElement>(".menu-item")).find((item) => item.textContent!.includes("Set data"))!.click();
    await tick();
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ kind: "set" }), { from: "start", port: "out", born: 1 });
    expect(workflow().edges).toEqual([expect.objectContaining({ from: "start" })]);
  });

  // The other editor's change may land before this page hears of it: the server refuses the
  // change, and once the page has heard, it lets the change go.
  it("has the server refuse a change to a step replaced before this page heard of it", async () => {
    const { gadget, commit, emit, workflow } = await open();
    const applied = vi.spyOn(gadget, "applyOps");
    tap("start");
    typeInto("#f-title", "Mine");
    const replaced = commit([{ op: "removeNodes", ids: ["start"] }, { op: "addNode", node: { id: "start", kind: "manual", title: "Theirs" } }]).workflow;
    await tick(1_000);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(toastText()).toMatch(/no longer the step this change was made to/);
    expect(workflow().nodes[0].title).toBe("Theirs");

    emit({ type: "workflow", workflow: replaced });
    $('button[title="Tidy the layout"]')!.click();
    await tick(1_000);
    expect(workflow().nodes[0].title).toBe("Theirs");
    expect(applied.mock.calls.flatMap(([ops]) => ops).filter((op) => op.op === "updateNode" && Object.keys(op.patch).length)).toHaveLength(1);
  });
});

describe("events and snapshots", () => {
  it("takes the events that arrive during a subscribe only when they happened after its snapshot", async () => {
    const fake = fakeGadget();
    vi.spyOn(fake.gadget, "subscribe").mockImplementationOnce(async (callback): Promise<Snapshot> => {
      fake.state.subscriber = callback;
      // Sent while the snapshot is on its way: one it already holds, and one after it.
      callback({ type: "run", run: waitingRun("before"), seq: 4 });
      callback({ type: "run", run: waitingRun("after"), seq: 6 });
      return { workflow: fake.workflow(), runs: [], bindings: [], customSteps: [], schedules: {}, problems: [], seq: 5 };
    });
    const { state } = await open(fake);
    $('button[title="Runs"]')!.click();
    expect(Array.from(document.querySelectorAll(".run-item"))).toHaveLength(1);
    expect($('button[title="Runs"] .count')!.textContent).toBe("1");

    // One already taken is not taken again; the next one is.
    state.subscriber!({ type: "runsRemoved", ids: ["after"], seq: 6 });
    expect($('button[title="Runs"] .count')!.textContent).toBe("1");
    state.subscriber!({ type: "run", run: waitingRun("next"), seq: 7 });
    expect($('button[title="Runs"] .count')!.textContent).toBe("2");
  });

  // The events that follow a snapshot must follow it one by one. With one of them lost and the
  // next taken, the page would count as far as the server and never ask again, while showing the
  // run as the lost event found it: here, without the approval it waits for.
  it("subscribes again when an event went missing between a snapshot and the events after it", async () => {
    const fake = fakeGadget();
    const running: Run = { id: "r1", trigger: "start", status: "running", startedAt: 1, revision: 1, steps: {} };
    const waiting: Run = { ...running, status: "waiting" };
    const subscribed = vi.spyOn(fake.gadget, "subscribe").mockImplementationOnce(async (callback): Promise<Snapshot> => {
      fake.state.subscriber = callback;
      fake.state.seq = 3;
      // The run began to wait (2), which never arrived; then something else happened (3).
      callback({ type: "surroundings", surroundings: { bindings: [], customSteps: [], schedules: {}, problems: [] }, seq: 3 });
      return { workflow: fake.workflow(), runs: [running], bindings: [], customSteps: [], schedules: {}, problems: [], seq: 1 };
    }).mockImplementationOnce(async (callback): Promise<Snapshot> => {
      fake.state.subscriber = callback;
      return { workflow: fake.workflow(), runs: [waiting], bindings: [], customSteps: [], schedules: {}, problems: [], seq: 3 };
    });
    await open(fake);
    await tick(1_000);
    expect(subscribed).toHaveBeenCalledTimes(2);
    $('button[title="Runs"]')!.click();
    expect($(".run-item")!.textContent).toMatch(/waiting/i);
    // Level with the server now: the heartbeat finds nothing to ask for.
    await tick(20_000);
    expect(subscribed).toHaveBeenCalledTimes(2);
  });

  // An event that arrives numbered past the next one expected says another went missing: the
  // editor asks for a fresh snapshot rather than wait for the heartbeat to notice.
  it("subscribes again at once when an event arrives numbered past the next", async () => {
    const fake = fakeGadget();
    const { gadget } = await open(fake);
    const subscribed = vi.spyOn(gadget, "subscribe");
    fake.addRun({ id: "seen", trigger: "start", status: "succeeded", startedAt: 1, revision: 1, steps: {} });
    expect(subscribed).not.toHaveBeenCalled();

    fake.emit({ type: "runsRemoved", ids: ["seen"] }, true);
    fake.addRun({ id: "next", trigger: "start", status: "succeeded", startedAt: 2, revision: 1, steps: {} });
    expect(subscribed).toHaveBeenCalledTimes(1);
  });

  it("subscribes again when the server has sent more events than it took", async () => {
    const { gadget, state } = await open();
    const subscribed = vi.spyOn(gadget, "subscribe");
    await tick(20_000);
    expect(subscribed).not.toHaveBeenCalled();
    state.pulse = { seq: 3 };
    await tick(20_000);
    expect(subscribed).toHaveBeenCalledTimes(1);
  });
});

describe("connections from the keyboard", () => {
  it("connects a branch to a step, removes a connection, and adds a step on the False branch", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "check", kind: "condition", x: 300, y: 120 } },
      { op: "addNode", node: { id: "post", kind: "call", x: 600, y: 120 } },
      { op: "addEdge", from: "start", to: "check" },
    ]);
    const { gadget, workflow } = await open(fake);
    const node = $<HTMLElement>('.node[data-id="check"]')!;
    node.focus();
    node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const panel = $('.panel[aria-label="Step"]')!;
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector('[aria-label="Remove the connection from Run manually"]')).not.toBeNull();

    const target = panel.querySelector<HTMLSelectElement>('select[aria-label="Connect “True” to"]')!;
    expect(Array.from(target.options, (option) => option.value)).toEqual(["", "post"]);
    target.value = "post";
    const connect = target.parentElement!.querySelector<HTMLButtonElement>("button")!;
    connect.focus();
    connect.click();
    await tick();
    expect(workflow().edges).toContainEqual(expect.objectContaining({ from: "check", port: "true", to: "post" }));
    // The section was rebuilt around the new connection, and the focus stayed in it.
    expect(panel.querySelector(".wires")!.contains(document.activeElement)).toBe(true);

    const remove = panel.querySelector<HTMLButtonElement>('[aria-label="Remove the connection to Call a connection"]')!;
    remove.focus();
    remove.click();
    await tick();
    expect(workflow().edges.some((edge) => edge.from === "check")).toBe(false);
    expect(document.activeElement).toBe(panel.querySelector('select[aria-label="Connect “True” to"]'));

    const added = vi.spyOn(gadget, "addNode");
    panel.querySelector<HTMLButtonElement>('[aria-label="Add a step if false"]')!.click();
    expect($(".menu .menu-group")!.textContent).toBe("After “Condition”");
    Array.from(document.querySelectorAll<HTMLElement>(".menu .menu-item")).find((item) => item.textContent!.includes("Set data"))!.click();
    await tick();
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ kind: "set" }), { from: "check", port: "false", born: 2 });
    expect(workflow().edges).toContainEqual(expect.objectContaining({ from: "check", port: "false", to: "set" }));
  });

  it("shows a refused connection's reason", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "a", kind: "set" } },
      { op: "addNode", node: { id: "b", kind: "set" } },
      { op: "addEdge", from: "a", to: "b" },
    ]);
    await open(fake);
    tap("b");
    const target = $<HTMLSelectElement>('select[aria-label="Connect to"]')!;
    target.value = "a";
    target.parentElement!.querySelector("button")!.click();
    await tick();
    expect(toastText()).toMatch(/loop/i);
    expect(fake.workflow().edges).toHaveLength(1);
  });
});

const theirs = (id: string, kind: "set" | "call" | "manual" | "approval" = "set", more: Record<string, unknown> = {}): GraphOp[] => [
  { op: "removeNodes", ids: [id] },
  { op: "addNode", node: { id, kind, title: "Theirs", ...more } },
];
const placeOf = (workflow: Workflow, id: string) => {
  const node = workflow.nodes.find((each) => each.id === id)!;
  return [node.x, node.y];
};
const earlierRun = (workflow: Workflow, more: Partial<Run> = {}): Run => ({ id: "r1", trigger: "start", status: "succeeded", startedAt: 1, revision: workflow.revision, steps: {}, ...more });
const viewTheRun = async () => {
  if (!visible('.panel[aria-label="Runs"]').length) $('button[title="Runs"]')!.click();
  $<HTMLElement>(".run-item")!.click();
  await tick();
};

// Holds the answer to the next call of `method` until the function returned is called; the
// gadget does what was asked at once.
function holdNext(gadget: GadgetStub, method: "applyOps"): () => void {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const real = gadget[method].bind(gadget);
  vi.spyOn(gadget, method).mockImplementationOnce(async (...args: Parameters<GadgetStub["applyOps"]>) => {
    const result = await real(...args);
    await held;
    return result;
  });
  return release;
}

// What another editor does to rename step `from` to `to` and put another step under its old name.
const renamedAndReplaced = (from: string, to: string): GraphOp[] => [
  { op: "updateNode", id: from, patch: { id: to } },
  { op: "addNode", node: { id: from, kind: "set", title: "Theirs" } },
];

// A workflow whose `post` step reads `recipient`, open with a change to that text saved by the
// gadget and the answer to the save held back.
async function openWithHeldSave() {
  const fake = fakeGadget();
  fake.commit([
    { op: "addNode", node: { id: "recipient", kind: "set" } },
    { op: "addNode", node: { id: "post", kind: "call", config: { args: '["{{recipient.name}}"]' } } },
    { op: "addEdge", from: "start", to: "recipient" },
    { op: "addEdge", from: "recipient", to: "post" },
  ]);
  const opened = await open(fake);
  const release = holdNext(opened.gadget, "applyOps");
  tap("post");
  $<HTMLTextAreaElement>("#f-args")!.focus();
  typeInto("#f-args", '["{{recipient.name}}", 1]');
  await tick(1_000);
  const saved = () => opened.workflow().nodes.find((node) => node.id === "post")!.config.args;
  expect(saved()).toBe('["{{recipient.name}}", 1]');
  return { ...opened, saved, release };
}

// The list a step is connected to another from, in its panel.
const connectList = () => $<HTMLSelectElement>('select[aria-label="Connect to"]')!;

// An action is for the step it was begun on, or the step a control showed. Another step put under
// that step's name -- by another editor, or because the page shows a run's graph and not the
// workflow -- is not it, and is neither changed nor quietly put in its place.
describe("the step an action is for", () => {
  it("does not move a step that took the name of the one dragged, nudged or tidied", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine", x: 300, y: 100 } }]);
    const { commit, emit, workflow } = await open(fake);
    const stage = $(".stage")!;

    // Dragged, and replaced before it is let go.
    pointer("pointerdown", $('.node[data-id="a"]')!, 310, 110);
    pointer("pointermove", stage, 400, 300);
    emit({ type: "workflow", workflow: commit(theirs("a", "set", { x: 300, y: 100 })).workflow });
    pointer("pointerup", stage, 400, 300);
    await tick();
    expect(placeOf(workflow(), "a")).toEqual([300, 100]);
    expect(toastText()).toMatch(/"a" is no longer the step this change was made to/);

    // Nudged with an arrow key, and tidied, before this page has heard that it was replaced again.
    tap("a");
    commit(theirs("a", "set", { x: 300, y: 100 }));
    stage.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await tick();
    expect(placeOf(workflow(), "a")).toEqual([300, 100]);
    $('button[title="Tidy the layout"]')!.click();
    await tick();
    expect(placeOf(workflow(), "a")).toEqual([300, 100]);
  });

  // A step's move is the workflow's. A drag that a run was shown during, or that began on a card
  // of a run, moves nothing, even once the workflow is shown again.
  it("moves nothing for a drag that a run was shown during, or that began on a run's step", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", x: 300, y: 100 } }]);
    const { addRun, workflow } = await open(fake);
    addRun(earlierRun(workflow()));
    const stage = $(".stage")!;

    pointer("pointerdown", $('.node[data-id="a"]')!, 310, 110);
    pointer("pointermove", stage, 400, 300);
    await viewTheRun();
    $<HTMLElement>(".run-item")!.click();
    pointer("pointermove", stage, 500, 400);
    pointer("pointerup", stage, 500, 400);
    await tick();
    expect(placeOf(workflow(), "a")).toEqual([300, 100]);

    await viewTheRun();
    pointer("pointerdown", $('.node[data-id="a"]')!, 310, 110);
    $<HTMLElement>('.banner button[title="Back to editing"]')!.click();
    pointer("pointermove", stage, 500, 400);
    pointer("pointerup", stage, 500, 400);
    await tick();
    expect(placeOf(workflow(), "a")).toEqual([300, 100]);
    expect(toastText()).toBeNull();
  });

  // A move is drawn where it was dropped until the server has it. That is the workflow's step:
  // a run's step of the same name is drawn where the run has it.
  it("draws a run's step where the run has it while a move of the workflow's is being saved", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", x: 300, y: 100 } }]);
    const { gadget, addRun, workflow } = await open(fake);
    addRun(earlierRun(workflow()));
    let release!: () => void;
    const real = gadget.applyOps.bind(gadget);
    vi.spyOn(gadget, "applyOps").mockImplementationOnce(async (ops, sender) => {
      const result = await real(ops, sender);
      await new Promise<void>((resolve) => { release = resolve; });
      return result;
    });
    const stage = $(".stage")!;
    pointer("pointerdown", $('.node[data-id="a"]')!, 310, 110);
    pointer("pointermove", stage, 400, 300);
    pointer("pointerup", stage, 400, 300);
    await tick();
    expect(placeOf(workflow(), "a")).not.toEqual([300, 100]);
    await viewTheRun();
    expect($('.node[data-id="a"]')!.style.left).toBe("300px");
    release();
    await tick();
  });

  // A choice in the Connect list is the step listed. When another takes its name, the list is made
  // again and nothing is chosen in it; and the server refuses what this page has not heard of.
  it("does not connect to a step that took the place of the one chosen in the list", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set" } }, { op: "addNode", node: { id: "b", kind: "set", title: "Theirs" } }]);
    const { commit, emit, workflow } = await open(fake);
    tap("a");
    connectList().value = "b";
    emit({ type: "workflow", workflow: commit(theirs("b")).workflow });
    expect(connectList().value).toBe("");
    connectList().parentElement!.querySelector("button")!.click();
    await tick();
    expect(toastText()).toBe("Choose a step to connect to first.");
    expect(workflow().edges).toEqual([]);

    connectList().value = "b";
    commit(theirs("b"));
    connectList().parentElement!.querySelector("button")!.click();
    await tick();
    expect(toastText()).toMatch(/"b" is no longer the step this change was made to/);
    expect(workflow().edges).toEqual([]);
  });

  it("lets go of the selection, and the focus, when the selected step is replaced by another of its name", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine" } }]);
    const { commit, emit, workflow } = await open(fake);
    tap("a");
    $('.node[data-id="a"]')!.focus();
    expect(document.activeElement).toBe($('.node[data-id="a"]'));

    emit({ type: "workflow", workflow: commit(theirs("a")).workflow });
    expect($(".node.selected")).toBeNull();
    expect(visible('.panel[aria-label="Step"]')).toHaveLength(0);
    expect(document.activeElement).not.toBe($('.node[data-id="a"]'));
    $(".stage")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    await tick();
    expect(workflow().nodes.map((node) => node.title)).toEqual(["Run manually", "Theirs"]);

    // A change that leaves it the step it was leaves it selected.
    tap("a");
    emit({ type: "workflow", workflow: commit([{ op: "updateNode", id: "a", patch: { title: "Retitled" } }]).workflow });
    expect($(".node.selected")!.getAttribute("data-id")).toBe("a");
    expect($<HTMLInputElement>("#f-title")!.value).toBe("Retitled");
  });

  // Leaving a run for the workflow, the step selected in the run stays selected when the workflow
  // has that step still, and not when another has its name there.
  it("does not carry a selection from a viewed run over to a step that took its name", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine" } }]);
    const { commit, emit, addRun, workflow } = await open(fake);
    const earlier = workflow();
    addRun(earlierRun(earlier), earlier);
    emit({ type: "workflow", workflow: commit(theirs("a")).workflow });

    await viewTheRun();
    tap("a");
    expect($(".panel-title")!.textContent).toBe("Mine");
    buttonSaying("Edit this step").click();
    expect($(".node.selected")).toBeNull();
    expect(visible('.panel[aria-label="Step"]')).toHaveLength(0);

    await viewTheRun();
    tap("start");
    buttonSaying("Edit this step").click();
    expect($(".node.selected")!.getAttribute("data-id")).toBe("start");
    expect($<HTMLInputElement>("#f-title")!.value).toBe("Run manually");

    // Nor the other way: the step selected in the workflow is not the run's step of its name.
    tap("a");
    await viewTheRun();
    expect($(".node.selected")).toBeNull();
  });

  // The answer to adding, duplicating or renaming a step names the step that made. By the time it
  // arrives another editor may have put a different step under that name, which is not selected.
  it("does not select a step that took the place of the one just added, duplicated or renamed", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine" } }]);
    const { gadget, commit, emit, workflow } = await open(fake);
    const replaced = (id: string) => emit({ type: "workflow", workflow: commit(theirs(id)).workflow });

    const add = gadget.addNode.bind(gadget);
    vi.spyOn(gadget, "addNode").mockImplementationOnce(async (node, from) => {
      const result = await add(node, from);
      replaced(result.created[0]);
      return result;
    });
    $('button[title="Add a step"]')!.click();
    Array.from(document.querySelectorAll<HTMLElement>(".menu-item")).find((item) => item.textContent!.includes("Set data"))!.click();
    await tick();
    expect(workflow().nodes.at(-1)!.title).toBe("Theirs");
    expect($(".node.selected")).toBeNull();

    const apply = gadget.applyOps.bind(gadget);
    const applied = vi.spyOn(gadget, "applyOps").mockImplementationOnce(async (ops, sender) => {
      const result = await apply(ops, sender);
      replaced(result.created[0]);
      return result;
    });
    tap("a");
    buttonSaying("Duplicate").click();
    await tick();
    expect(workflow().nodes.at(-1)!.title).toBe("Theirs");
    expect($(".node.selected")!.getAttribute("data-id")).toBe("a");

    applied.mockImplementationOnce(async (ops, sender) => {
      const result = await apply(ops, sender);
      replaced("renamed");
      return result;
    });
    const name = $<HTMLInputElement>("#f-name")!;
    name.value = "renamed";
    name.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(workflow().nodes.find((node) => node.id === "renamed")!.title).toBe("Theirs");
    expect($(".node.selected")).toBeNull();
  });

  it("keeps a step it renamed selected, with its panel open", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine" } }]);
    await open(fake);
    tap("a");
    const name = $<HTMLInputElement>("#f-name")!;
    name.value = "renamed";
    name.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect($(".node.selected")!.getAttribute("data-id")).toBe("renamed");
    expect(visible('.panel[aria-label="Step"]')).toHaveLength(1);
    expect($<HTMLInputElement>("#f-title")!.value).toBe("Mine");
  });

  // The trigger selected in a viewed run, which the workflow no longer has, is not started in the
  // person of the workflow's only trigger: that one has its name, and is another.
  it("starts no run from the only trigger when it took the place of the one selected in a viewed run", async () => {
    const { gadget, commit, emit, addRun, workflow } = await open();
    const earlier = workflow();
    addRun(earlierRun(earlier), earlier);
    emit({ type: "workflow", workflow: commit(theirs("start", "manual")).workflow });
    const ran = vi.spyOn(gadget, "run");
    await viewTheRun();
    tap("start");
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(ran).not.toHaveBeenCalled();
    expect(toastText()).toMatch(/The workflow no longer has this run's trigger “start”/);

    // Nor with nothing selected: Run, beside a run, is that run's trigger again.
    $(".stage")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(ran).not.toHaveBeenCalled();

    // Back at the workflow, Run starts the trigger it has.
    $<HTMLElement>('.banner button[title="Back to editing"]')!.click();
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(ran).toHaveBeenCalledWith({ trigger: "start", born: 2, sender: expect.any(String) });
  });

  // Beside a run, Run starts the trigger that run started from, though the workflow has several.
  it("starts a viewed run's trigger again when the workflow still has it", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "nightly", kind: "event" } }, { op: "addNode", node: { id: "a", kind: "set" } }]);
    const { gadget, addRun, workflow } = await open(fake);
    addRun(earlierRun(workflow(), { trigger: "nightly" }));
    const ran = vi.spyOn(gadget, "run");
    await viewTheRun();
    tap("a");
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(ran).toHaveBeenCalledWith({ trigger: "nightly", born: 2, sender: expect.any(String) });
  });

  // Text that reads a step by name means the step of that name when it was typed. Saved after
  // that step was renamed and another put under the name, it would read the other step, and undo
  // what the rename wrote into the setting.
  it("does not save text that reads a step renamed or replaced while it was being typed", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "recipient", kind: "set" } },
      { op: "addNode", node: { id: "post", kind: "call", config: { args: '["{{recipient.name}}"]' } } },
      { op: "addEdge", from: "start", to: "recipient" },
      { op: "addEdge", from: "recipient", to: "post" },
    ]);
    const { commit, emit, workflow } = await open(fake);
    const saved = () => workflow().nodes.find((node) => node.id === "post")!.config.args;
    tap("post");
    $<HTMLTextAreaElement>("#f-args")!.focus();
    typeInto("#f-args", '["{{recipient.name}}", 1]');
    emit({ type: "workflow", workflow: commit([
      { op: "updateNode", id: "recipient", patch: { id: "person" } },
      { op: "addNode", node: { id: "recipient", kind: "set", title: "Theirs" } },
    ]).workflow });
    await tick(1_000);
    expect(saved()).toBe('["{{person.name}}"]');
    expect(toastText()).toMatch(/“Call a connection”: the change to Arguments was not saved, because a step it reads was renamed, removed or replaced meanwhile/);
    expect($<HTMLTextAreaElement>("#f-args")!.value).toBe('["{{person.name}}"]');

    // Before this page has heard of the rename, the server refuses the text; once it has, the
    // page lets the text go.
    typeInto("#f-args", '["{{person.name}}", 2]');
    const renamed = commit([{ op: "updateNode", id: "person", patch: { id: "human" } }]).workflow;
    await tick(1_000);
    expect(saved()).toBe('["{{human.name}}"]');
    emit({ type: "workflow", workflow: renamed });
    expect($<HTMLTextAreaElement>("#f-args")!.value).toBe('["{{human.name}}"]');

    // Text typed as the steps now stand is saved.
    typeInto("#f-args", '["{{human.name}}", 3]');
    await tick(1_000);
    expect(saved()).toBe('["{{human.name}}", 3]');

    // Half way through, the text may not name the step at all, and still it is a change to text
    // that read the step: it is let go when the step is renamed, not kept to read another of
    // the name once that is typed back in.
    typeInto("#f-args", "[4");
    emit({ type: "workflow", workflow: commit([
      { op: "updateNode", id: "human", patch: { id: "being" } },
      { op: "addNode", node: { id: "human", kind: "set", title: "Theirs" } },
    ]).workflow });
    expect($<HTMLTextAreaElement>("#f-args")!.value).toBe('["{{being.name}}", 3]');
    await tick(1_000);
    expect(saved()).toBe('["{{being.name}}", 3]');
  });

  // Until a run's graph has arrived, the canvas has none of the run's steps to show. It does not
  // show the workflow's in their place: one of those may be another step under a run's step's name.
  it("shows a run's own steps, and none of the workflow's under their names, while its graph is on its way", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "gate", kind: "approval", title: "Mine" } }, { op: "addEdge", from: "start", to: "gate" }]);
    const { gadget, commit, emit, addRun, workflow } = await open(fake);
    const earlier = workflow();
    addRun(earlierRun(earlier, { status: "waiting", steps: { start: { status: "succeeded" }, gate: { status: "waiting", wait: { kind: "approval", message: "Ship it?", attempt: "a1" } } } }), earlier);
    emit({ type: "workflow", workflow: commit([...theirs("gate", "approval"), ...theirs("start", "manual")]).workflow });
    let release!: () => void;
    const real = gadget.getRun.bind(gadget);
    vi.spyOn(gadget, "getRun").mockImplementationOnce(async (id) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return real(id);
    });

    $('button[title="Runs"]')!.click();
    // The run is listed under the name its trigger had: the workflow's trigger of that name is another.
    expect($(".run-title")!.textContent).toBe("start");
    $<HTMLElement>(".run-item")!.click();
    await tick();
    expect(nodeIds()).toEqual([]);
    release();
    await tick();
    expect(nodeIds()).toEqual(["start", "gate"]);
    expect($('.node[data-id="gate"] .node-title')!.textContent).toBe("Mine");
    tap("gate");
    expect($(".panel-title")!.textContent).toBe("Mine");

    // The answer names the asking it was given to.
    const decided = vi.spyOn(gadget, "decide").mockResolvedValue(earlierRun(earlier));
    buttonSaying("Approve").click();
    await tick();
    expect(decided).toHaveBeenCalledWith("r1", "gate", { approved: true, comment: "", attempt: "a1" });
  });

  it("follows the run it asked for, not one started elsewhere meanwhile", async () => {
    const { gadget, addRun } = await open();
    const real = gadget.run.bind(gadget);
    vi.spyOn(gadget, "run").mockImplementationOnce(async (options) => {
      addRun({ id: "elsewhere", trigger: "start", status: "waiting", startedAt: 1, revision: 1, steps: {} });
      return real(options);
    });
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect($(".banner")!.hidden).toBe(false);
    expect($(".banner .pill")!.textContent).toBe("Done");
  });

  // The trigger selected when a run was opened is the one Run starts, also before the run's graph
  // has arrived to find it in: not the trigger the run started from.
  it("starts the selected trigger of a viewed run while the run's graph is on its way", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "nightly", kind: "event" } }]);
    const { gadget, commit, emit, addRun, workflow } = await open(fake);
    const earlier = workflow();
    addRun(earlierRun(earlier, { trigger: "nightly" }), earlier);
    emit({ type: "workflow", workflow: commit([{ op: "addNode", node: { id: "later", kind: "set" } }]).workflow });
    vi.spyOn(gadget, "getRun").mockImplementationOnce(() => new Promise(() => {}));
    const ran = vi.spyOn(gadget, "run");
    tap("start");
    await viewTheRun();
    expect(nodeIds()).toEqual([]);
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(ran).toHaveBeenCalledWith({ trigger: "start", born: 1, sender: expect.any(String) });
  });

  // A save on its way holds text as it was typed. Once a step it reads is renamed and another
  // put under the name, that text is no longer shown: editing it would save the old name over
  // what the rename wrote, to read the other step.
  it("shows what a rename left of a setting, not the text of a save still on its way", async () => {
    const { gadget, commit, emit, saved, release } = await openWithHeldSave();
    emit({ type: "workflow", workflow: commit(renamedAndReplaced("recipient", "person")).workflow });
    expect($<HTMLTextAreaElement>("#f-args")!.value).toBe('["{{person.name}}", 1]');
    release();
    await tick();
    expect($<HTMLTextAreaElement>("#f-args")!.value).toBe('["{{person.name}}", 1]');
    expect(toastText()).toBeNull();

    // What is typed into it now reads the steps as they now are, and is saved.
    typeInto("#f-args", '["{{person.name}}", 2]');
    await tick(1_000);
    expect(saved()).toBe('["{{person.name}}", 2]');
    expect(gadget.applyOps).toHaveBeenCalledTimes(2);
  });

  // Run saves what was typed first. When some of that is let go while Run waits, what is saved is
  // not what the person typed, and no run of it is started.
  it("starts no run when what was typed is let go while Run waits for it to be saved", async () => {
    const { gadget, commit, emit, saved, release } = await openWithHeldSave();
    const ran = vi.spyOn(gadget, "run");
    typeInto("#f-args", '["{{recipient.name}}", 1, 2]');
    $('button[title="Run the workflow"]')!.click();
    await tick();
    emit({ type: "workflow", workflow: commit(renamedAndReplaced("recipient", "person")).workflow });
    release();
    await tick(1_000);
    expect(saved()).toBe('["{{person.name}}", 1]');
    expect(toastText()).toMatch(/the change to Arguments was not saved/);
    expect(ran).not.toHaveBeenCalled();
  });

  // Half typed, an expression cannot be read for the steps it names. The step it spells out is
  // still the one meant: finished after another took the name, the text would read that one.
  it("lets go of a half-typed reference when the step it spells out is replaced", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "person", kind: "set" } },
      { op: "addNode", node: { id: "check", kind: "condition", config: { expression: "true" } } },
      { op: "addEdge", from: "start", to: "person" },
      { op: "addEdge", from: "person", to: "check" },
    ]);
    const { commit, emit, workflow } = await open(fake);
    tap("check");
    $<HTMLTextAreaElement>("#f-expression")!.focus();
    typeInto("#f-expression", 'person["');
    emit({ type: "workflow", workflow: commit(renamedAndReplaced("person", "human")).workflow });
    expect(toastText()).toMatch(/the change to Is true when was not saved/);
    expect($<HTMLTextAreaElement>("#f-expression")!.value).toBe("true");
    await tick(1_000);
    expect(workflow().nodes.find((node) => node.id === "check")!.config.expression).toBe("true");
  });

  // Tidy lays out the workflow as shown when it is pressed, and nothing while a run is shown.
  it("tidies the steps shown at the press, not ones that took their names while a save was awaited", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "a", kind: "set", title: "Mine", x: 300, y: 100 } }]);
    const { gadget, commit, emit, addRun, workflow } = await open(fake);
    tap("a");
    typeInto("#f-title", "Mine, retitled");
    const release = holdNext(gadget, "applyOps");
    const tidy = $<HTMLButtonElement>('button[title="Tidy the layout"]')!;
    tidy.click();
    await tick();
    emit({ type: "workflow", workflow: commit(theirs("a", "set", { x: 300, y: 100 })).workflow });
    release();
    await tick();
    expect(placeOf(workflow(), "a")).toEqual([300, 100]);
    expect(toastText()).toMatch(/"a" is no longer the step this change was made to/);

    addRun(earlierRun(workflow()));
    await viewTheRun();
    expect(tidy.disabled).toBe(true);
    $<HTMLElement>('.banner button[title="Back to editing"]')!.click();
    expect(tidy.disabled).toBe(false);
  });

  // Each press of Run is for its own run. An earlier press's answer does not end the wait for a
  // later one's run, which would leave the earlier run in view, with whatever it asks.
  it("shows the run of the latest press of Run when an earlier press is answered meanwhile", async () => {
    const { gadget } = await open();
    const real = gadget.run.bind(gadget);
    let answerFirst!: () => void;
    let startSecond!: () => void;
    vi.spyOn(gadget, "run")
      .mockImplementationOnce(async (options) => {
        const run = await real(options);
        await new Promise<void>((resolve) => { answerFirst = resolve; });
        return run;
      })
      .mockImplementationOnce(async (options) => {
        await new Promise<void>((resolve) => { startSecond = resolve; });
        return real(options);
      });
    const viewed = vi.spyOn(gadget, "getRun");
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(viewed).toHaveBeenLastCalledWith("r1");
    $('button[title="Run the workflow"]')!.click();
    await tick();
    answerFirst();
    await tick();
    startSecond();
    await tick();
    expect(viewed).toHaveBeenLastCalledWith("r2");
  });

  // The run asked for may first be heard of in the snapshot of a reconnection.
  it("shows the run it asked for when a snapshot tells of it first", async () => {
    const { gadget, state } = await open();
    const real = gadget.run.bind(gadget);
    vi.spyOn(gadget, "run").mockImplementationOnce(async (options) => {
      // The run's event is lost on its way, and the answer is long in coming.
      state.subscriber = undefined;
      await real(options);
      return new Promise(() => {});
    });
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect($(".banner")!.hidden).toBe(true);
    state.pulse = { subscribed: false };
    await tick(25_000);
    expect($(".banner")!.hidden).toBe(false);
    expect($(".banner .pill")!.textContent).toBe("Done");
  });

  // A retry runs the failed step again. One that acts on a connection may have acted before it
  // failed, so the banner asks first, and stays asking until it is answered. A double click on
  // Retry is no answer: its second click comes before the question can be read.
  it("asks before retrying a run whose failed step may already have acted", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "post", kind: "call", title: "Post it" } },
      { op: "addNode", node: { id: "note", kind: "set", title: "Note it" } },
      { op: "addEdge", from: "start", to: "post" },
      { op: "addEdge", from: "start", to: "note" },
    ]);
    const { gadget, addRun, workflow } = await open(fake);
    const failedAt = (id: string, step: string, more: Partial<Run> = {}) => earlierRun(workflow(), { id, status: "failed", steps: { start: { status: "succeeded" }, [step]: { status: "failed", error: "It failed." } }, ...more });
    const retried = vi.spyOn(gadget, "retryRun").mockImplementation(async (id) => failedAt(id, "post"));
    addRun(failedAt("r1", "post"));
    await viewTheRun();
    buttonSaying("Retry").click();
    expect($(".banner [role=alert]")!.textContent).toBe("“Post it” may already have done what it does. A retry runs it again.");
    const go = buttonSaying("Run it again");
    expect(go.getAttribute("aria-label")).toBe("Retry, running the step again");
    expect(document.activeElement).toBe(buttonSaying("Don't retry"));
    go.click();
    await tick();
    expect(retried).not.toHaveBeenCalled();
    // The question is still there after other news of the run, and is the same one.
    addRun({ ...failedAt("r1", "post") });
    expect(buttonSaying("Run it again")).toBe(go);
    await tick(1_000);
    buttonSaying("Don't retry").click();
    expect(retried).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(buttonSaying("Retry"));

    buttonSaying("Retry").click();
    await tick(1_000);
    buttonSaying("Run it again").click();
    await tick();
    expect(retried).toHaveBeenCalledWith("r1", 0, { revision: 2 });

    // A question asked of one failure is not an answer about the next: the run, retried
    // elsewhere, failed again at another time.
    buttonSaying("Retry").click();
    await tick(1_000);
    addRun({ ...failedAt("r1", "post"), finishedAt: 99 });
    expect(buttonSaying("Retry")).toBeTruthy();
    expect($(".banner [role=alert]")).toBeNull();

    // A step that only works out a value is retried at once. Either way the retry names the
    // run as it stopped this time, by how often it has been retried.
    addRun(failedAt("r2", "note", { retries: 2 }));
    await viewTheRun();
    buttonSaying("Retry").click();
    await tick();
    expect(retried).toHaveBeenLastCalledWith("r2", 2, { revision: 2 });

    // A run stopped while such a step was under way is asked about as well.
    addRun(earlierRun(workflow(), { id: "r3", status: "cancelled", steps: { start: { status: "succeeded" }, post: { status: "skipped", finishedAt: 5 } } }));
    await viewTheRun();
    buttonSaying("Retry").click();
    await tick();
    expect(retried).toHaveBeenCalledTimes(2);
    expect(buttonSaying("Run it again")).toBeTruthy();
  });

  it("retries only once it knows which steps would run again, and asks when one of them already acted", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "post", kind: "call", title: "Post it" } },
      { op: "addNode", node: { id: "sum", kind: "set", title: "Sum up" } },
      { op: "addEdge", from: "start", to: "post" },
      { op: "addEdge", from: "post", to: "sum" },
    ]);
    const { gadget, addRun, workflow, commit, emit } = await open(fake);
    const done = { status: "succeeded" } as const;
    const run = earlierRun(workflow(), { steps: { start: done, post: done, sum: done } });
    addRun(run);
    // (The gadget's answer is the run as it was: what follows is about what was asked of it.)
    const retried = vi.spyOn(gadget, "retryRun").mockImplementation(async () => run);
    // The run's detail, which tells what the run last executed, does not arrive at first.
    const loaded = vi.spyOn(gadget, "getRun").mockRejectedValueOnce(new Error("The connection dropped."));
    await viewTheRun();
    emit({ type: "workflow", workflow: commit([{ op: "updateNode", id: "sum", patch: { config: { value: '"more"' } } }]).workflow });
    const waiting = buttonSaying("Retry with changes");
    expect(waiting.getAttribute("aria-disabled")).toBe("true");
    expect(waiting.getAttribute("aria-label")).toBe("Working out which steps a retry would run again…");
    waiting.click();
    expect(retried).not.toHaveBeenCalled();
    expect(toastText()).toBe("Working out which steps a retry would run again. Try again in a moment.");
    await tick();
    expect(loaded).toHaveBeenCalledTimes(2);

    // Only "Sum up" changed, and only it runs again: at once, on the workflow as it was shown.
    const ready = buttonSaying("Retry with changes");
    expect(ready.hasAttribute("aria-disabled")).toBe(false);
    ready.click();
    await tick();
    expect(retried).toHaveBeenLastCalledWith("r1", 0, { revision: 3 });

    // "Post it" changed too, which posted in this run: a retry posts again, which is asked first,
    // and the retry is of the workflow as it was when asked.
    emit({ type: "workflow", workflow: commit([{ op: "updateNode", id: "post", patch: { config: { method: "send" } } }]).workflow });
    buttonSaying("Retry with changes").click();
    expect($(".banner [role=alert]")!.textContent).toBe("“Post it” may already have done what it does. A retry runs it again.");
    await tick(1_000);
    buttonSaying("Run it again").click();
    await tick();
    expect(retried).toHaveBeenCalledTimes(2);
    expect(retried).toHaveBeenLastCalledWith("r1", 0, { revision: 4 });
  });

  it("asks before retrying a run whose acting step has been renamed since, and keeps the focus", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "post", kind: "call", title: "Post it" } },
      { op: "addNode", node: { id: "sum", kind: "set", title: "Sum up" } },
      { op: "addEdge", from: "start", to: "post" },
      { op: "addEdge", from: "post", to: "sum" },
    ]);
    const { gadget, addRun, workflow, commit, emit } = await open(fake);
    const done = { status: "succeeded" } as const;
    const run = earlierRun(workflow(), { steps: { start: done, post: done, sum: done } });
    addRun(run);
    const retried = vi.spyOn(gadget, "retryRun");
    let arrive!: () => void;
    const real = gadget.getRun.bind(gadget);
    vi.spyOn(gadget, "getRun").mockImplementationOnce((id) => new Promise((resolve) => { arrive = () => resolve(real(id)); }));
    await viewTheRun();
    // Under its new name the step has no part in the run, and runs as a new step: its action again.
    emit({ type: "workflow", workflow: commit([{ op: "updateNode", id: "post", patch: { id: "publish" } }]).workflow });
    // Waiting for the plan, the button has the focus, and keeps it once the plan is here.
    buttonSaying("Retry with changes").focus();
    arrive();
    await tick();
    const retry = buttonSaying("Retry with changes");
    expect(retry.hasAttribute("aria-disabled")).toBe(false);
    expect(document.activeElement).toBe(retry);
    // Other news of the run leaves the control as it is.
    emit({ type: "run", run: { ...run } });
    await tick();
    expect(buttonSaying("Retry with changes")).toBe(retry);
    retry.click();
    expect($(".banner [role=alert]")!.textContent).toBe("“Post it” may already have done what it does. A retry runs it again.");
    expect(retried).not.toHaveBeenCalled();

    // A change that withdraws the question says so, and the focus goes to the Retry in its place.
    expect(document.activeElement).toBe(buttonSaying("Don't retry"));
    emit({ type: "workflow", workflow: commit([{ op: "updateNode", id: "sum", patch: { config: { value: '"more"' } } }]).workflow });
    expect($(".banner [role=alert]")).toBeNull();
    expect(toastText()).toBe("The question about retrying was withdrawn: the run or the workflow changed. Look at the run again before retrying.");
    expect($(".toast")!.getAttribute("aria-live")).toBe("polite");
    expect(document.activeElement).toBe(buttonSaying("Retry with changes"));
  });

  it("asks before retrying a run that remembers a step that acted in an attempt a retry forgot", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "send", kind: "call", title: "Send" } },
      { op: "addNode", node: { id: "sum", kind: "set", title: "Sum up" } },
      { op: "addEdge", from: "start", to: "send" },
      { op: "addEdge", from: "send", to: "sum" },
    ]);
    const { gadget, addRun, workflow } = await open(fake);
    // Its steps no longer say "Send" ran; the run remembers that it did.
    addRun(earlierRun(workflow(), { status: "failed", retries: 2, acted: [{ id: "send", title: "Send it" }], steps: { start: { status: "succeeded" }, sum: { status: "failed", error: "No." } } }));
    const retried = vi.spyOn(gadget, "retryRun");
    await viewTheRun();
    buttonSaying("Retry").click();
    expect($(".banner [role=alert]")!.textContent).toBe("“Send it” may already have done what it does. A retry runs it again.");
    expect(retried).not.toHaveBeenCalled();
  });

  it("withdraws a question about retrying a run that is cleared, says so, and gives the focus to Runs", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "post", kind: "call", title: "Post it" } }, { op: "addEdge", from: "start", to: "post" }]);
    const { addRun, workflow, emit } = await open(fake);
    addRun(earlierRun(workflow(), { status: "failed", steps: { start: { status: "succeeded" }, post: { status: "failed", error: "No." } } }));
    await viewTheRun();
    buttonSaying("Retry").click();
    expect(document.activeElement).toBe(buttonSaying("Don't retry"));
    emit({ type: "runsRemoved", ids: ["r1"] });
    expect($(".banner")!.hidden).toBe(true);
    expect(toastText()).toBe("The run was cleared, so the question about retrying it was withdrawn.");
    expect(document.activeElement).toBe($('button[title="Runs"]'));
  });

  it("says nothing of the viewed run going when this editor cleared it", async () => {
    const { gadget, addRun, workflow, emit } = await open();
    addRun(earlierRun(workflow(), { steps: { start: { status: "succeeded" } } }));
    await viewTheRun();
    const cleared = vi.spyOn(gadget, "clearRuns").mockImplementation(async () => {
      emit({ type: "runsRemoved", ids: ["r1"] });
    });
    buttonSaying("Clear").click();
    await tick();
    expect(cleared).toHaveBeenCalled();
    expect($(".banner")!.hidden).toBe(true);
    expect(toastText()).toBeNull();
  });

  // A hook made for the schedule as it was is not one to turn on: the gadget refuses that
  // registration, and the editor says what it said, not that the hook is ready.
  it("does not say to turn on a hook when the registration was refused", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "nightly", kind: "schedule" } }]);
    const { gadget, emit } = await open(fake);
    const registered = vi.spyOn(gadget, "registerSchedule").mockRejectedValueOnce(new Error("“nightly” was changed while it was being registered."));
    tap("nightly");
    buttonSaying("Register schedule").click();
    await tick();
    expect(toastText()).toMatch(/was changed while it was being registered/);
    // Registered, it says which hook to turn on: the trigger's earlier hooks look the same.
    // Registered, it says which hook to turn on, and which to delete: by their marks, since
    // this trigger's earlier hooks, and another trigger's, may look the same otherwise.
    const first: ScheduleState = { scheduleId: "s2", label: "K7QF", superseded: [], current: true, registeredAt: 2 };
    registered.mockResolvedValueOnce(first);
    buttonSaying("Register schedule").click();
    await tick();
    expect(toastText()).toBe("Registered. In the Connections tab, under Hooks, turn on the hook marked K7QF.");
    const told = (state: ScheduleState) => {
      emit({ type: "surroundings", surroundings: { bindings: [], customSteps: [], schedules: { nightly: state }, problems: [] } });
      return $(".panel .note:not([hidden])")!.textContent;
    };
    expect(told(first)).toBe("Registered. In the Connections tab, under Hooks, turn on the hook marked K7QF if you have not yet.");
    // Changed since: the hook made for the old times still runs at them.
    expect(told({ ...first, current: false })).toMatch(/the hook marked K7QF, if it is on, still starts runs at the old times\. Register again, then turn on the new hook and delete the earlier one\.$/);

    const second: ScheduleState = { scheduleId: "s3", label: "M2XW", superseded: ["K7QF"], current: true, registeredAt: 3 };
    registered.mockResolvedValueOnce(second);
    buttonSaying("Register again").click();
    await tick();
    expect(toastText()).toBe("Registered. In the Connections tab, under Hooks, turn on the hook marked M2XW. Delete the hook marked K7QF: it was this trigger's earlier registration and starts nothing now.");
    expect(told({ ...second, superseded: ["K7QF", "A2B3", "C4D5"] })).toMatch(/turn on the hook marked M2XW if you have not yet\. Delete the hooks marked K7QF, A2B3 and C4D5: they were this trigger's earlier registrations and start nothing now\.$/);
  });

  // A run whose graph could not be fetched is asked for again when the workflow next changes,
  // which is when the workflow stops standing in for it.
  it("fetches a run's graph again after a failed try, when the workflow changes", async () => {
    const { gadget, commit, emit, addRun, workflow } = await open();
    addRun(earlierRun(workflow()));
    vi.spyOn(gadget, "getRun").mockRejectedValueOnce(new Error("The connection dropped."));
    await viewTheRun();
    expect(nodeIds()).toEqual(["start"]);
    emit({ type: "workflow", workflow: commit([{ op: "addNode", node: { id: "later", kind: "set" } }]).workflow });
    await tick();
    expect(nodeIds()).toEqual(["start"]);
  });

  it("does not offer Run before the workflow has arrived", async () => {
    const fake = fakeGadget();
    let release!: () => void;
    const real = fake.gadget.subscribe.bind(fake.gadget);
    vi.spyOn(fake.gadget, "subscribe").mockImplementationOnce(async (callback, who) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return real(callback, who);
    });
    const ran = vi.spyOn(fake.gadget, "run");
    await open(fake);
    const run = $<HTMLButtonElement>('button[title="Run the workflow"]')!;
    expect(run.disabled).toBe(true);
    run.click();
    await tick();
    expect(toastText()).toBeNull();
    release();
    await tick();
    expect(run.disabled).toBe(false);
    run.click();
    await tick();
    expect(ran).toHaveBeenCalledTimes(1);
  });
});

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const ASSET = `asset:${"a".repeat(32)}`;
const reviewDialog = () => $<HTMLDialogElement>("dialog.review")!;
// The review's own button that says `text`: the page under the review is inert in a browser.
// The images drawn so far, as the browser tells of each once it has made it out (jsdom does not).
const showImages = () => document.querySelectorAll(".vv img").forEach((each) => each.dispatchEvent(new Event("load")));
const runItem = (index: number) => document.querySelectorAll<HTMLElement>(".run-item")[index];
const inPanel = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('.panel[aria-label="Step"] button')).find((each) => each.textContent === text)!;
const inReview = (text: string) => Array.from(reviewDialog().querySelectorAll("button")).find((each) => each.textContent === text)!;
const pressEscape = (dialog: HTMLDialogElement) => {
  dialog.dispatchEvent(new Event("cancel"));
  dialog.close();
};

// The run of `openWaitingReview`, its "review" step asking under `attempt`.
const askedAt = (attempt: string): Run => ({
  id: "r1",
  trigger: "start",
  status: "waiting",
  startedAt: Date.now(),
  revision: 2,
  steps: { start: { status: "succeeded" }, review: { status: "waiting", wait: { kind: "approval", message: "Ship these?\nAll three of them.", attempt } } },
});

// A workflow whose "review" step asks for approval of what it shows, with a run of it waiting
// there under attempt `a1`, not yet viewed.
async function openWaitingReview() {
  const fake = fakeGadget();
  fake.commit([
    { op: "addNode", node: { id: "review", kind: "approval", title: "Check the ads" } },
    { op: "addEdge", from: "start", to: "review" },
  ]);
  const opened = await open(fake);
  opened.state.reviews.r1 = { review: { headline: "Fly cheap", banner: ASSET } };
  const getAsset = vi.spyOn(opened.gadget, "getAsset").mockResolvedValue(PNG);
  opened.addRun(askedAt("a1"));
  return { ...opened, asked: askedAt, getAsset };
}

describe("reviewing an approval", () => {
  it("opens from the step's panel, shows what the step shows, and answers the asking it was opened for", async () => {
    const { gadget, asked, addRun, getAsset } = await openWaitingReview();
    await viewTheRun();
    tap("review");
    await tick();
    // The panel shows it too, compactly, with its question as written.
    const panel = $('.panel[aria-label="Step"]')!;
    expect(panel.querySelector(".msg")!.textContent).toBe("Ship these?\nAll three of them.");
    expect(panel.querySelector(".vv img")!.getAttribute("alt")).toBe("banner");
    typeInto('.panel textarea[aria-label="Comment"]', "Lovely");

    buttonSaying("Open review").click();
    await tick();
    const dialog = reviewDialog();
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute("aria-labelledby")).toBe("review-title");
    expect($("#review-title")!.textContent).toBe("Check the ads");
    expect(dialog.querySelector(".review-message")!.textContent).toBe("Ship these?\nAll three of them.");
    expect(Array.from(dialog.querySelectorAll(".vv-obj > dt"), (each) => each.textContent)).toEqual(["headline", "banner"]);
    expect(dialog.querySelector<HTMLImageElement>(".vv img")!.src).toBe(PNG);
    expect(getAsset).toHaveBeenCalledTimes(1);
    // What was typed in the panel is the comment here.
    expect($<HTMLTextAreaElement>("#review-comment")!.value).toBe("Lovely");
    expect(document.activeElement).toBe($("#review-comment"));

    const decided = vi.spyOn(gadget, "decide").mockImplementation(async () => {
      const done: Run = { ...asked("a1"), status: "succeeded", finishedAt: Date.now(), steps: { start: { status: "succeeded" }, review: { status: "succeeded", port: "approved", finishedAt: 5 } } };
      addRun(done);
      return done;
    });
    showImages();
    inReview("Approve").click();
    await tick();
    expect(decided).toHaveBeenCalledWith("r1", "review", { approved: true, comment: "Lovely", attempt: "a1" });
    expect(dialog.open).toBe(false);
    // Closed by its own decision, it says nothing of having been closed.
    expect(toastText()).toBeNull();
  });

  it("opens from the run's row in the Runs panel, showing the run and the step", async () => {
    await openWaitingReview();
    $('button[title="Runs"]')!.click();
    buttonSaying("Review").click();
    await tick();
    expect(reviewDialog().open).toBe(true);
    expect($('.node[data-id="review"]')!.classList.contains("selected")).toBe(true);
    expect($(".banner")!.hidden).toBe(false);
    // Escape closes it without deciding, and the step's panel is open beside the run.
    pressEscape(reviewDialog());
    await tick();
    expect(reviewDialog().open).toBe(false);
    expect(visible('.panel[aria-label="Step"]')).toHaveLength(1);
    expect(toastText()).toBeNull();
    // The banner offers it again while the run waits.
    $<HTMLElement>('.banner button[title="Review the approval this run waits for"]')!.click();
    expect(reviewDialog().open).toBe(true);
  });

  it("closes, saying why, when the step is asked again under another attempt or decided elsewhere", async () => {
    const { gadget, asked, addRun } = await openWaitingReview();
    const decided = vi.spyOn(gadget, "decide");
    await viewTheRun();
    tap("review");
    buttonSaying("Open review").click();
    await tick();
    // Stopped and retried elsewhere: the step asks again, perhaps of something else.
    addRun(asked("a2"));
    await tick();
    expect(reviewDialog().open).toBe(false);
    expect(toastText()).toBe("The run was retried and asks for this approval again. Open the review again to see what it asks now.");
    expect(decided).not.toHaveBeenCalled();

    // Opened again, it answers the new asking.
    buttonSaying("Open review").click();
    await tick();
    addRun({ ...asked("a2"), status: "running", steps: { start: { status: "succeeded" }, review: { status: "succeeded", finishedAt: 9 } } });
    await tick();
    expect(reviewDialog().open).toBe(false);
    expect(toastText()).toBe("This approval was decided elsewhere.");
  });

  it("says inside the review why a decision was refused, and keeps it open", async () => {
    const { gadget } = await openWaitingReview();
    vi.spyOn(gadget, "decide").mockRejectedValue(new Error("This approval was asked again since."));
    await viewTheRun();
    tap("review");
    buttonSaying("Open review").click();
    await tick();
    showImages();
    inReview("Reject").click();
    await tick();
    expect(reviewDialog().open).toBe(true);
    expect(reviewDialog().querySelector("[role=alert]")!.textContent).toBe("This approval was asked again since.");
    expect(inReview("Reject").disabled).toBe(false);
  });

  it("lets a decision be made only once what the step shows has loaded", async () => {
    const { gadget, asked } = await openWaitingReview();
    const real = gadget.getRun.bind(gadget);
    let arrive!: () => void;
    vi.spyOn(gadget, "getRun").mockImplementationOnce((id) => new Promise((resolve) => { arrive = () => resolve(real(id)); }));
    const decided = vi.spyOn(gadget, "decide").mockResolvedValue(asked("a1"));
    await viewTheRun();
    tap("review");
    for (const each of [inPanel("Approve"), inPanel("Reject")]) {
      expect(each.getAttribute("aria-disabled")).toBe("true");
      expect(each.getAttribute("aria-describedby")).toBe("panel-review-gate");
    }
    expect($("#panel-review-gate")!.textContent).toBe("Approve and Reject wait until what this step shows has loaded.");
    inPanel("Approve").click();
    inPanel("Reject").click();

    inPanel("Open review").click();
    await tick();
    expect(reviewDialog().querySelector(".review-shown")!.textContent).toBe("Loading what this step shows…");
    expect(inReview("Approve").getAttribute("aria-disabled")).toBe("true");
    expect(inReview("Reject").getAttribute("aria-describedby")).toBe("review-gate");
    inReview("Approve").click();
    inReview("Reject").click();
    await tick();
    expect(decided).not.toHaveBeenCalled();
    // The comment can be written meanwhile.
    typeInto("#review-comment", "Hm");

    arrive();
    await tick();
    showImages();
    expect(inReview("Approve").hasAttribute("aria-disabled")).toBe(false);
    expect(inPanel("Approve").hasAttribute("aria-disabled")).toBe(false);
    expect($("#review-gate")).toBeNull();
    inReview("Approve").click();
    await tick();
    expect(decided).toHaveBeenCalledWith("r1", "review", { approved: true, comment: "Hm", attempt: "a1" });
  });

  it("offers to load what the step shows again when it failed to, or to decide without seeing it", async () => {
    const { gadget, asked } = await openWaitingReview();
    const loaded = vi.spyOn(gadget, "getRun").mockRejectedValue(new Error("The connection dropped."));
    const decided = vi.spyOn(gadget, "decide").mockResolvedValue(asked("a1"));
    await viewTheRun();
    tap("review");
    buttonSaying("Open review").click();
    await tick();
    const dialog = reviewDialog();
    expect(dialog.querySelector(".review-shown")!.textContent).toBe("What this step shows could not be loaded.");
    expect($("#review-gate")!.textContent).toContain("What this step shows could not be loaded. Approve and Reject wait for it.");
    expect(inReview("Approve").getAttribute("aria-disabled")).toBe("true");

    // Asked again, it is on its way again; the focus goes to Approve, which waits for it.
    const calls = loaded.mock.calls.length;
    inReview("Try again").focus();
    inReview("Try again").click();
    expect(loaded).toHaveBeenCalledTimes(calls + 1);
    expect($("#review-gate")!.textContent).toBe("Approve and Reject wait until what this step shows has loaded.");
    expect(document.activeElement).toBe(inReview("Approve"));
    await tick();

    // Failed again: the reviewer may decide all the same, by saying so.
    inReview("Decide without seeing it").click();
    expect($("#review-gate")!.textContent).toBe("You are deciding without seeing what this step shows.");
    expect(inReview("Approve").hasAttribute("aria-disabled")).toBe(false);
    inReview("Reject").click();
    await tick();
    expect(decided).toHaveBeenCalledWith("r1", "review", { approved: false, comment: "", attempt: "a1" });
  });

  it("lets a decision be made only once the images of what the step shows are in view, in the panel and the review", async () => {
    const { gadget, asked, getAsset } = await openWaitingReview();
    let deliver!: () => void;
    getAsset.mockImplementation(() => new Promise((resolve) => { deliver = () => resolve(PNG); }));
    const decided = vi.spyOn(gadget, "decide").mockResolvedValue(asked("a1"));
    await viewTheRun();
    tap("review");
    await tick();
    expect($("#panel-review-gate")!.textContent).toBe("Approve and Reject wait until 1 image has loaded.");
    expect(inPanel("Approve").getAttribute("aria-disabled")).toBe("true");
    inPanel("Approve").click();
    inPanel("Open review").click();
    await tick();
    expect($("#review-gate")!.textContent).toBe("Approve and Reject wait until 1 image has loaded.");
    inReview("Approve").click();
    // Fetched, it has yet to be made out.
    deliver();
    await tick();
    expect(reviewDialog().querySelector(".vv img")).not.toBeNull();
    inReview("Reject").click();
    await tick();
    expect(decided).not.toHaveBeenCalled();
    expect(inReview("Reject").getAttribute("aria-disabled")).toBe("true");

    showImages();
    expect($("#review-gate")).toBeNull();
    expect(inReview("Approve").hasAttribute("aria-disabled")).toBe(false);
    expect($("#panel-review-gate")).toBeNull();
    expect(inPanel("Approve").hasAttribute("aria-disabled")).toBe(false);
    inReview("Approve").click();
    await tick();
    expect(decided).toHaveBeenCalledWith("r1", "review", { approved: true, comment: "", attempt: "a1" });
  });

  it("asks for an image that failed again, or for the choice to decide without seeing it", async () => {
    const { gadget, asked, getAsset } = await openWaitingReview();
    getAsset.mockRejectedValue(new Error("Gone."));
    const decided = vi.spyOn(gadget, "decide").mockResolvedValue(asked("a1"));
    await viewTheRun();
    tap("review");
    await tick();
    expect($("#panel-review-gate")!.textContent).toContain("1 image could not be loaded. Approve and Reject wait for it.");
    inPanel("Approve").click();
    inPanel("Open review").click();
    await tick();
    expect($("#review-gate")!.textContent).toContain("1 image could not be loaded. Approve and Reject wait for it.");
    inReview("Approve").click();
    await tick();
    expect(decided).not.toHaveBeenCalled();

    // Asked for again, it is fetched again.
    const fetched = getAsset.mock.calls.length;
    inReview("Try again").click();
    expect($("#review-gate")!.textContent).toBe("Approve and Reject wait until 1 image has loaded.");
    await tick();
    expect(getAsset.mock.calls.length).toBeGreaterThan(fetched);
    expect($("#review-gate")!.textContent).toContain("1 image could not be loaded.");

    inReview("Decide without seeing it").click();
    expect($("#review-gate")!.textContent).toBe("You are deciding without seeing 1 image that could not be loaded.");
    inReview("Approve").click();
    await tick();
    expect(decided).toHaveBeenCalledTimes(1);
  });

  it("says how many images it has not loaded yet, and lets the reviewer decide all the same", async () => {
    const { gadget, asked, state } = await openWaitingReview();
    state.reviews.r1 = { review: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`shot_${i + 1}`, ASSET])) };
    const decided = vi.spyOn(gadget, "decide").mockResolvedValue(asked("a1"));
    await viewTheRun();
    tap("review");
    await tick();
    showImages();
    // The panel loads the first six by itself.
    expect($("#panel-review-gate")!.textContent).toBe("2 images not loaded yet: load them above, or decide without them.");
    expect(inPanel("Approve").hasAttribute("aria-disabled")).toBe(false);
    expect(inPanel("Approve").getAttribute("aria-describedby")).toBe("panel-review-gate");
    inPanel("Load image: shot 7").click();
    await tick();
    showImages();
    expect($("#panel-review-gate")!.textContent).toBe("1 image not loaded yet: load it above, or decide without it.");
    inPanel("Approve").click();
    await tick();
    expect(decided).toHaveBeenCalledTimes(1);
  });

  it("fetches the review of a run picked while another run's detail is still on its way, and gives up waiting after a while", async () => {
    const { gadget, addRun, state } = await openWaitingReview();
    state.reviews.r2 = state.reviews.r1;
    const real = gadget.getRun.bind(gadget);
    const loaded = vi.spyOn(gadget, "getRun").mockImplementation((id) => (id === "r1" ? new Promise(() => {}) : real(id)));
    await viewTheRun();
    addRun({ ...askedAt("b1"), id: "r2" });
    $('button[title="Runs"]')!.click();
    Array.from(document.querySelectorAll<HTMLButtonElement>('.panel[aria-label="Runs"] button')).find((each) => each.textContent === "Review")!.click();
    await tick();
    expect(loaded).toHaveBeenLastCalledWith("r2");
    expect(reviewDialog().querySelector(".vv-obj")).not.toBeNull();
    showImages();
    expect($("#review-gate")).toBeNull();

    // A detail that does not come counts as failed after a while, with the ways out of that.
    pressEscape(reviewDialog());
    await tick();
    loaded.mockImplementation(() => new Promise(() => {}));
    $('button[title="Runs"]')!.click();
    Array.from(document.querySelectorAll<HTMLButtonElement>('.panel[aria-label="Runs"] button')).filter((each) => each.textContent === "Review")[1].click();
    await tick();
    expect($("#review-gate")!.textContent).toBe("Approve and Reject wait until what this step shows has loaded.");
    await tick(15_000);
    expect($("#review-gate")!.textContent).toContain("What this step shows could not be loaded.");
    expect(inReview("Try again")).toBeTruthy();
    expect(inReview("Decide without seeing it")).toBeTruthy();
  });

  it("shows every field of an image block put up for review, beside its picture, in the panel and the review", async () => {
    const { state } = await openWaitingReview();
    state.reviews.r1 = { review: { type: "image", mimeType: "image/png", image: ASSET, data: `${ASSET}:base64`, caption: "Internal draft. Do not publish." } };
    await viewTheRun();
    tap("review");
    await tick();
    const panel = $('.panel[aria-label="Step"]')!;
    expect(Array.from(panel.querySelectorAll(".vv-block dt"), (each) => each.textContent)).toEqual(["caption"]);
    expect(panel.querySelector(".vv-block dd")!.textContent).toBe("Internal draft. Do not publish.");
    inPanel("Open review").click();
    await tick();
    expect(Array.from(reviewDialog().querySelectorAll(".vv-block dt"), (each) => each.textContent)).toEqual(["caption"]);
    expect(reviewDialog().querySelector(".vv-block dd")!.textContent).toBe("Internal draft. Do not publish.");
    expect(reviewDialog().querySelectorAll(".vv img")).toHaveLength(1);
  });

  it("says to show the review formatted to see its images, while it is shown as JSON", async () => {
    await openWaitingReview();
    await viewTheRun();
    tap("review");
    inPanel("Open review").click();
    await tick();
    showImages();
    expect($("#review-gate")).toBeNull();
    inReview("Show JSON").click();
    expect($("#review-gate")!.textContent).toBe("1 image not shown, as this is the JSON: press “Show formatted” to see it, or decide without it.");
    expect(inReview("Approve").hasAttribute("aria-disabled")).toBe(false);
  });

  it("does not take a detail fetched before a step began waiting as what it shows", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "first", kind: "approval", title: "First look" } },
      { op: "addNode", node: { id: "second", kind: "approval", title: "Second look" } },
      { op: "addEdge", from: "start", to: "first" },
      { op: "addEdge", from: "first", to: "second" },
    ]);
    const { gadget, addRun, workflow } = await open(fake);
    const waitingAt = (step: "first" | "second"): Run => earlierRun(workflow(), {
      status: "waiting",
      steps: {
        start: { status: "succeeded" },
        first: step === "first" ? { status: "waiting", wait: { kind: "approval", message: "First?", attempt: "x1" } } : { status: "succeeded", port: "approved", finishedAt: 5 },
        ...(step === "second" && { second: { status: "waiting", wait: { kind: "approval", message: "Second?", attempt: "x2" } } }),
      },
    });
    addRun(waitingAt("first"));
    await viewTheRun();
    // The first is decided elsewhere and the second asks; its detail is still on its way.
    vi.spyOn(gadget, "getRun").mockImplementation(() => new Promise(() => {}));
    addRun(waitingAt("second"));
    await tick();
    tap("second");
    expect($("#panel-review-gate")!.textContent).toBe("Approve and Reject wait until what this step shows has loaded.");
    expect(inPanel("Approve").getAttribute("aria-disabled")).toBe("true");
  });

  it("waits for the fetch on its way for a run viewed again, rather than ask for it twice", async () => {
    const { gadget, addRun } = await openWaitingReview();
    const real = gadget.getRun.bind(gadget);
    const loaded = vi.spyOn(gadget, "getRun").mockImplementation((id) => (id === "r1" ? new Promise(() => {}) : real(id)));
    addRun({ ...askedAt("b1"), id: "r2" });
    $('button[title="Runs"]')!.click();
    runItem(1).click();
    await tick();
    runItem(0).click();
    await tick();
    runItem(1).click();
    await tick();
    expect(loaded.mock.calls.filter(([id]) => id === "r1")).toHaveLength(1);
    // Past the time it is given, it is asked for afresh.
    await tick(15_000);
    runItem(0).click();
    runItem(1).click();
    await tick();
    expect(loaded.mock.calls.filter(([id]) => id === "r1")).toHaveLength(2);
  });

  it("keeps what was reviewed, and how it was decided, in the step's panel", async () => {
    const { asked, addRun, state } = await openWaitingReview();
    await viewTheRun();
    tap("review");
    state.outputs.r1 = { start: {}, review: { approved: false, comment: "Too loud" } };
    addRun({ ...asked("a1"), status: "succeeded", finishedAt: 9, steps: { start: { status: "succeeded" }, review: { status: "succeeded", port: "rejected", finishedAt: 9 } } });
    await tick();
    const panel = $('.panel[aria-label="Step"]')!;
    expect(panel.textContent).toContain("Rejected: Too loud");
    expect(panel.textContent).toContain("What was reviewed");
    expect(panel.querySelector(".vv img")!.getAttribute("alt")).toBe("banner");
  });
});

describe("a step's output", () => {
  it("is drawn from the run's whole output, its images opened large", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "make", kind: "set", title: "Make the ads" } }, { op: "addEdge", from: "start", to: "make" }]);
    const { addRun, state, workflow, gadget } = await open(fake);
    vi.spyOn(gadget, "getAsset").mockResolvedValue(PNG);
    state.outputs.r1 = { start: {}, make: { copy: "Fly cheap", shots: [ASSET] } };
    addRun(earlierRun(workflow(), { steps: { start: { status: "succeeded" }, make: { status: "succeeded", output: "{\"copy\":…" } } }));
    await viewTheRun();
    tap("make");
    await tick();
    const panel = $('.panel[aria-label="Step"]')!;
    expect(panel.querySelector(".pre")).toBeNull();
    expect(panel.querySelector(".vv-obj")!.textContent).toContain("Fly cheap");
    panel.querySelector<HTMLButtonElement>(".vv-img")!.click();
    const viewer = $<HTMLDialogElement>("dialog.viewer")!;
    expect(viewer.open).toBe(true);
    expect(viewer.querySelector("img")!.getAttribute("alt")).toBe("shots 1");
    expect(viewer.querySelector("img")!.getAttribute("src")).toBe(PNG);
  });
});

describe("running again from a step", () => {
  it("carries a finished run on from the chosen step, and shows why the gadget refused", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "make", kind: "set", title: "Make the ads" } }, { op: "addEdge", from: "start", to: "make" }]);
    const { gadget, addRun, workflow, commit, emit } = await open(fake);
    addRun(earlierRun(workflow(), { retries: 1, steps: { start: { status: "succeeded" }, make: { status: "succeeded" } } }));
    const retried = vi.spyOn(gadget, "retryRun").mockRejectedValueOnce(new Error("The run is running."));
    await viewTheRun();
    // Not offered for the trigger.
    tap("start");
    expect(() => buttonSaying("Run again from this step")).toThrow();
    tap("make");
    expect($('.panel[aria-label="Step"]')!.textContent).toContain("This step and the steps after it run again, on what the steps before it already produced.");
    buttonSaying("Run again from this step").click();
    await tick();
    expect(retried).toHaveBeenCalledWith("r1", 1, { from: "make", revision: 2 });
    expect(toastText()).toBe("The run is running.");

    // Once the workflow has changed, the run takes it up. A change that leaves every step doing
    // what it did (a new title) leaves a run that went well nothing to run again, so no retry is
    // offered; a changed setting does, and Retry says so.
    emit({ type: "workflow", workflow: commit([{ op: "updateNode", id: "make", patch: { title: "Make better ads" } }]).workflow });
    expect($('.panel[aria-label="Step"]')!.textContent).toContain("The run takes up the workflow as it is now, with the changes made since.");
    expect(() => buttonSaying("Retry with changes")).toThrow();
    emit({ type: "workflow", workflow: commit([{ op: "updateNode", id: "make", patch: { config: { value: '{"better":true}' } } }]).workflow });
    expect(buttonSaying("Retry with changes").getAttribute("aria-label")).toBe("Carry on with the workflow as it is now: steps that changed, and those after them, run again");
  });

  it("says which steps that already acted will act again, and retries the run as it was when pressed", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "post", kind: "call", title: "Post it" } },
      { op: "addNode", node: { id: "sum", kind: "set", title: "Sum up" } },
      { op: "addEdge", from: "start", to: "post" },
      { op: "addEdge", from: "post", to: "sum" },
    ]);
    const { gadget, addRun, workflow } = await open(fake);
    const done = { status: "succeeded" } as const;
    const run = earlierRun(workflow(), { retries: 1, steps: { start: done, post: done, sum: done } });
    // Something typed for "Sum up" before the run was viewed, still being saved when the retry is
    // asked for.
    const release = holdNext(gadget, "applyOps");
    tap("sum");
    typeInto("#f-value", '"more"');
    addRun(run);
    await viewTheRun();
    const retried = vi.spyOn(gadget, "retryRun").mockImplementation(async () => run);
    tap("sum");
    expect(visible(".panel .note.warn")).toHaveLength(0);
    tap("post");
    const warning = visible(".panel .note.warn")[0];
    expect(warning.textContent).toBe("“Post it” already did what it does in this run, and will do it again.");
    const again = buttonSaying("Run again from this step anyway");
    expect(again.getAttribute("aria-describedby")).toBe(warning.id);

    // The run is retried elsewhere while what was typed is being saved: the retry is still of the
    // run as it was when pressed, which the gadget refuses, on the workflow that save left.
    again.click();
    await tick();
    addRun({ ...run, retries: 2 });
    release();
    await tick();
    expect(retried).toHaveBeenCalledWith("r1", 1, { from: "post", revision: 3 });
  });

  it("does not run again when what it saved first would repeat a step it did not warn of", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "calc", kind: "set", title: "Work it out" } },
      { op: "addNode", node: { id: "post", kind: "call", title: "Post it" } },
      { op: "addNode", node: { id: "sum", kind: "set", title: "Sum up" } },
      { op: "addEdge", from: "start", to: "calc" },
      { op: "addEdge", from: "calc", to: "post" },
      { op: "addEdge", from: "post", to: "sum" },
    ]);
    const { gadget, addRun, workflow } = await open(fake);
    const done = { status: "succeeded" } as const;
    // A change to "Work it out", typed before the run was viewed and still being saved: saved, it
    // runs again, and "Post it" after it.
    const release = holdNext(gadget, "applyOps");
    tap("calc");
    typeInto("#f-value", '"other"');
    addRun(earlierRun(workflow(), { steps: { start: done, calc: done, post: done, sum: done } }));
    await viewTheRun();
    const retried = vi.spyOn(gadget, "retryRun");
    tap("sum");
    expect(visible(".panel .note.warn")).toHaveLength(0);
    buttonSaying("Run again from this step").click();
    await tick();
    release();
    await tick();
    expect(retried).not.toHaveBeenCalled();
    expect(toastText()).toBe("What was saved changes which steps run again. Look at what the step says now, and press again.");
    expect(visible(".panel .note.warn")[0].textContent).toBe("“Post it” already did what it does in this run, and will do it again.");
  });

  it("tells steps that acted apart by name, not by title", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addNode", node: { id: "first", kind: "call", title: "Send" } },
      { op: "addNode", node: { id: "second", kind: "call", title: "Send" } },
      { op: "addEdge", from: "start", to: "first" },
      { op: "addEdge", from: "first", to: "second" },
    ]);
    const { gadget, addRun, workflow } = await open(fake);
    const done = { status: "succeeded" } as const;
    // A change to the first "Send", still being saved when the second is run again.
    const release = holdNext(gadget, "applyOps");
    tap("first");
    typeInto("#f-method", "post");
    addRun(earlierRun(workflow(), { steps: { start: done, first: done, second: done } }));
    await viewTheRun();
    const retried = vi.spyOn(gadget, "retryRun");
    tap("second");
    expect(visible(".panel .note.warn")[0].textContent).toBe("“Send” already did what it does in this run, and will do it again.");
    buttonSaying("Run again from this step anyway").click();
    await tick();
    release();
    await tick();
    // Saved, the first "Send" runs again too: a step the warning was not about.
    expect(retried).not.toHaveBeenCalled();
    expect(toastText()).toBe("What was saved changes which steps run again. Look at what the step says now, and press again.");
    expect(visible(".panel .note.warn")[0].textContent).toBe("“Send” and “Send” already did what they do in this run, and will do it again.");
  });

  it("is not offered for a step the workflow no longer has, or while the run goes on", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "make", kind: "set" } }, { op: "addEdge", from: "start", to: "make" }]);
    const { addRun, workflow, commit, emit } = await open(fake);
    addRun(earlierRun(workflow(), { status: "running", steps: { start: { status: "succeeded" }, make: { status: "running" } } }));
    await viewTheRun();
    tap("make");
    expect(() => buttonSaying("Run again from this step")).toThrow();
    addRun(earlierRun(workflow(), { status: "failed", steps: { start: { status: "succeeded" }, make: { status: "failed", error: "No." } } }));
    expect(buttonSaying("Run again from this step")).toBeTruthy();
    emit({ type: "workflow", workflow: commit(theirs("make")).workflow });
    expect(() => buttonSaying("Run again from this step")).toThrow();
  });
});

describe("problems", () => {
  it("marks a step the server finds a problem with, and says what in its panel where no check of its own does", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "post", kind: "call", title: "Post it", config: { binding: "GONE", method: "send", args: '["{{nobody}}"]' } } }]);
    fake.state.problems = [{ node: "post", field: "binding", problem: "The gadget has no connection named GONE." }];
    const { emit } = await open(fake);
    const mark = $('.node[data-id="post"] .node-warn')!;
    expect(mark.hidden).toBe(false);
    expect(mark.title).toBe("The gadget has no connection named GONE.");
    expect($('.node[data-id="post"]')!.getAttribute("aria-label")).toMatch(/\. 1 problem: The gadget has no connection named GONE\.$/);
    expect($('.node[data-id="start"] .node-warn')!.hidden).toBe(true);

    tap("post");
    const reported = () => visible(".panel [data-reported]").map((each) => each.textContent);
    expect(reported()).toEqual(["The gadget has no connection named GONE."]);

    // A setting whose own check shows a problem shows that alone; one the panel has no control
    // for is said at the top.
    emit({ type: "surroundings", surroundings: { bindings: ["SLACK"], customSteps: [], schedules: {}, problems: [
      { node: "post", field: "args", problem: "The server says so too." },
      { node: "post", field: "elsewhere", problem: "Something else is wrong." },
    ] } });
    expect(reported()).toEqual([]);
    expect(visible(".panel .note.bad")[0].textContent).toBe("Something else is wrong.");

    // An edit's answer brings the problems as the edit left them.
    fake.state.problems = [];
    typeInto("#f-method", "post");
    await tick(1_000);
    expect($('.node[data-id="post"] .node-warn')!.hidden).toBe(true);
    expect(visible(".panel .note.bad")).toHaveLength(0);
  });

  it("shows a long refusal of Run whole, a line each", async () => {
    const { gadget } = await open();
    const said = "This workflow cannot run yet:\n“Post it”: the gadget has no connection named GONE.\n“Summarize”: there is no step named results.";
    vi.spyOn(gadget, "run").mockRejectedValue(new Error(said));
    $('button[title="Run the workflow"]')!.click();
    await tick();
    expect(toastText()).toBe(said);
    await tick(6_000);
    expect(toastText()).toBe(said);
  });

  // The approval's "Show the reviewer" setting is JSON that is empty by default; the editor's own
  // check takes empty JSON as nothing to say, not as a problem.
  it("finds nothing wrong with an empty JSON setting", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addNode", node: { id: "note", kind: "set", config: { value: "" } } }]);
    await open(fake);
    tap("note");
    expect($<HTMLTextAreaElement>("#f-value")!.value).toBe("");
    expect(visible(".panel .problem")).toHaveLength(0);
  });
});
