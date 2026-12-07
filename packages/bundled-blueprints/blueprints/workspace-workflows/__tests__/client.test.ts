import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import client, { type Editor } from "../files/client.ts";
import { applyOps, freshNodeId, starterGraph } from "../files/lib/graph.ts";
import type { EditResult, GadgetStub, Graph, GraphOp, Pulse, Run, Subscriber, Workflow } from "../files/lib/protocol.ts";

const unused = async (): Promise<never> => { throw new Error("The test does not expect this call."); };

// The editor over a gadget that keeps its workflow in memory and applies edits with the real graph
// rules, so what the editor draws after an edit is what a real gadget would have answered. jsdom
// lays nothing out, so these pin the wiring -- what a gesture asks of the gadget, and what an
// answer or an event puts on screen -- and leave geometry to geometry.test.ts.
function fakeGadget(initial: Graph = starterGraph()) {
  let workflow: Workflow = { ...initial, revision: 1, lastModified: 0 };
  const runs: Run[] = [];
  const state = { subscriber: undefined as Subscriber | undefined, pulse: undefined as Pulse | undefined };
  const commit = (ops: GraphOp[]): EditResult => {
    const applied = applyOps(workflow, ops);
    workflow = { ...applied.graph, revision: workflow.revision + 1, lastModified: 0 };
    return { workflow, created: applied.created };
  };
  const gadget: GadgetStub = {
    subscribe: async (callback) => {
      state.subscriber = callback;
      return { workflow, runs: [...runs], bindings: ["SLACK"], customSteps: [], schedules: {} };
    },
    heartbeat: async () => state.pulse ?? { revision: workflow.revision, subscribed: true },
    getWorkflow: async () => workflow,
    applyOps: async (ops) => commit(ops),
    addNode: async (node, connectFrom) => {
      const id = freshNodeId(node.kind, workflow.nodes.map((each) => each.id));
      const ops: GraphOp[] = [{ op: "addNode", node: { x: 400, y: 120, ...node, id } }];
      if (connectFrom) ops.push({ op: "addEdge", from: connectFrom.from, to: id, port: connectFrom.port });
      return commit(ops);
    },
    run: async (options) => {
      const run: Run = {
        id: `r${runs.length + 1}`,
        trigger: options?.trigger ?? "start",
        status: "succeeded",
        startedAt: 1_000,
        finishedAt: 1_250,
        revision: workflow.revision,
        steps: { start: { status: "succeeded", startedAt: 1_000, finishedAt: 1_000, output: "{}" } },
      };
      runs.unshift(run);
      state.subscriber?.({ type: "run", run });
      return run;
    },
    listRuns: async () => [...runs],
    getRun: async (id) => ({ ...runs.find((run) => run.id === id)!, graph: workflow, outputs: { start: {} } }),
    updateNode: unused,
    removeNode: unused,
    connectSteps: unused,
    disconnectSteps: unused,
    setWorkflow: unused,
    describe: unused,
    cancelRun: unused,
    retryRun: unused,
    decide: unused,
    clearRuns: unused,
    registerSchedule: unused,
  };
  return { gadget, state, commit, workflow: () => workflow };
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
    const { state, commit, workflow } = await open();
    const before = workflow();
    const { workflow: after } = commit([{ op: "addNode", node: { id: "note", kind: "set" } }]);
    state.subscriber!({ type: "workflow", workflow: after });
    expect(nodeIds()).toEqual(["start", "note"]);
    // Events can overtake each other; an earlier revision must not undo a later one.
    state.subscriber!({ type: "workflow", workflow: before });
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
    expect(applied.mock.calls[0][0]).toEqual([{ op: "updateNode", id: "start", patch: { title: "Kick off" } }]);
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
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ kind: "set" }), { from: "start", port: "out" });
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
    expect(ran).toHaveBeenCalledWith({});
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
    expect(ran).toHaveBeenCalledWith({ trigger: "nightly" });
  });

  it("lists the runs, and counts the ones waiting on the toolbar", async () => {
    const { state } = await open();
    const waiting: Run = { id: "r9", trigger: "start", status: "waiting", startedAt: Date.now(), revision: 1, steps: {} };
    state.subscriber!({ type: "run", run: waiting });
    expect($('button[title="Runs"] .count')!.textContent).toBe("1");
    $('button[title="Runs"]')!.click();
    expect(visible('.panel[aria-label="Runs"]')).toHaveLength(1);
    expect($(".run-list")!.textContent).toContain("Waiting");
    state.subscriber!({ type: "runsRemoved", ids: ["r9"] });
    expect($('button[title="Runs"] .count')!.hidden).toBe(true);
  });
});

// The server calls a plain function back, so the page is never told that the server forgot it.
describe("staying in step with the server", () => {
  it("subscribes again when the server no longer knows it", async () => {
    const { gadget, state } = await open();
    const subscribed = vi.spyOn(gadget, "subscribe");
    state.pulse = { revision: 1, subscribed: false };
    await tick(25_000);
    expect(subscribed).toHaveBeenCalledTimes(1);
  });

  it("fetches the workflow again when it missed a change", async () => {
    const { gadget, commit } = await open();
    commit([{ op: "addNode", node: { id: "note", kind: "set" } }]);
    const fetched = vi.spyOn(gadget, "getWorkflow");
    await tick(25_000);
    expect(fetched).toHaveBeenCalled();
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
