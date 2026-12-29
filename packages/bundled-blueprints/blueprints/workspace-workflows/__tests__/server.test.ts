// @vitest-environment node
import { createHash } from "node:crypto";
import { restore } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { CUSTOM_STEPS, ExportHandler, Gadget } from "../files/server.ts";
import { autoLayout, nodeBox } from "../files/lib/geometry.ts";
import type { ApprovalDecision, EdgeInput, NodeInput, Run, Surroundings, WorkflowEvent, WorkflowNode } from "../files/lib/protocol.ts";

/* ── Harness ────────────────────────────────────────────────────────────── */

/** The stub a trigger hands a connection, as a test calls it. */
interface TriggerStub {
  onSchedule(firing: unknown): Promise<void>;
  receiveEmail(email: unknown): Promise<void>;
  receiveMessage(message: unknown): Promise<void>;
  receiveEvent(event: unknown): Promise<void>;
  fire(payload: unknown, id?: string): Promise<void>;
}

/** The stub an agent step hands its agent, as a test calls it. */
interface CompletionStub {
  complete(result: unknown): Promise<void>;
  fail(reason: unknown): Promise<void>;
}

// The gadget's connections: plain objects standing in for the RPC stubs the runtime would bind.
// `completions` collects the completion stub each waiting agent step hands its agent.
function fakeEnv() {
  const completions: CompletionStub[] = [];
  const runStep = vi.fn(async (_task: string, done: unknown) => {
    completions.push(done as CompletionStub);
  });
  const env = {
    // The bindings every gadget holds, to itself and to its source: never connections a step may call.
    GADGET: {},
    GIT: {},
    SLACK: {
      postMessage: vi.fn(async (...args: unknown[]) => ({ ok: true, args })),
      chat: { post: vi.fn(async (...args: unknown[]) => ({ posted: args })) },
    },
    MODEL: { run: vi.fn(async ({ prompt }: { prompt: string; systemPrompt?: string }) => `answer to ${prompt}`) },
    AGENTS: {
      spawn: vi.fn(async (_title: string, _task: string) => {}),
      spawnAgent: vi.fn(async (_title: string, _options: unknown) => ({
        getAgent: () => ({ runStep }),
        getChatToken: async () => "chat-token",
      })),
    },
    SCHEDULER: {
      every: vi.fn(async (_ms: number, _callback: unknown, _options: unknown) => "sched-1"),
      calendarAt: vi.fn(async (_rule: unknown, _callback: unknown, _options: unknown) => "sched-2"),
    },
  };
  return { env, completions, runStep };
}

type FakeEnv = ReturnType<typeof fakeEnv>;

// A connection as the runtime binds one: a stub whose every property is another stub, readable and
// callable without end, where a call runs the method its path names on the far side. Reading a
// method's `apply` is therefore a look-up of a remote member named "apply", which a plain object
// standing in for a connection would never show.
function rpcStub(target: Record<string, unknown>, path: string[] = []): unknown {
  return new Proxy(function () {}, {
    get: (_fn, key) => (typeof key === "string" && key !== "then" ? rpcStub(target, [...path, key]) : undefined),
    apply: async (_fn, _self, args: unknown[]) => {
      let receiver: unknown = target;
      for (const part of path.slice(0, -1)) receiver = Object.hasOwn(receiver as object, part) ? (receiver as Record<string, unknown>)[part] : undefined;
      const name = path[path.length - 1];
      const method = receiver && Object.hasOwn(receiver, name) ? (receiver as Record<string, unknown>)[name] : undefined;
      if (typeof method !== "function") throw new TypeError(`The RPC receiver does not implement the method "${path.join(".")}".`);
      // Arguments cross the wire: what cannot be cloned (another stub's property) cannot be sent.
      return method.apply(receiver, structuredClone(args));
    },
  });
}

// The workflow's Durable Object over in-memory storage: a real instance, over a state that is only
// what the gadget uses -- the `cloudflare:workers` stub accepts it, where the runtime's base would
// refuse a state that is not a real DurableObjectState. Values are cloned on the way in and out, as
// the runtime's storage does. `restore(params)` answers as the runtime's persistent stub would once
// called: with what the object's own `[restore](params)` makes, and lists in `released` the params
// of each such stub the object then releases. `ready` settles once the
// constructor's blockConcurrencyWhile (loading the run history) has; `settle()` once every promise
// handed to waitUntil has. `puts` lists the keys of each write, in order, and `afterPut` is called
// with them once the write has landed; `storage.fail` (from the start, `options.fail`), when set,
// is called before each read, write or delete and may throw to refuse it; `storage.gate`, when
// set, is awaited before each write, for a test to hold one back, and `storage.readGate` so before
// each read by key.
type StorageFailure = (op: "get" | "put" | "delete", keys: string[]) => void;

function harness(options: { stored?: Map<string, unknown>; fake?: FakeEnv; env?: Record<string, unknown>; fail?: StorageFailure } = {}) {
  const stored = options.stored ?? new Map<string, unknown>();
  const fake = options.fake ?? fakeEnv();
  const restored: unknown[] = [];
  const released: unknown[] = [];
  const pending: Promise<unknown>[] = [];
  const puts: string[][] = [];
  const storage: {
    fail?: StorageFailure;
    afterPut?: (keys: string[]) => void;
    gate?: (keys: string[]) => Promise<void> | void;
    readGate?: (keys: string[]) => Promise<void> | void;
  } = { fail: options.fail };
  let ready: Promise<unknown> = Promise.resolve();
  let gadget: Gadget | undefined;
  const state = {
    storage: {
      get: async (key: string | string[]) => {
        await storage.readGate?.(Array.isArray(key) ? key : [key]);
        storage.fail?.("get", Array.isArray(key) ? key : [key]);
        if (!Array.isArray(key)) return structuredClone(stored.get(key));
        const found = new Map<string, unknown>();
        for (const each of key) if (stored.has(each)) found.set(each, structuredClone(stored.get(each)));
        return found;
      },
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        const entries: [string, unknown][] = typeof key === "string" ? [[key, value]] : Object.entries(key);
        const keys = entries.map(([k]) => k);
        await storage.gate?.(keys);
        storage.fail?.("put", keys);
        for (const [k, v] of entries) stored.set(k, structuredClone(v));
        puts.push(keys);
        storage.afterPut?.(keys);
      },
      delete: async (key: string | string[]) => {
        const keys = Array.isArray(key) ? key : [key];
        storage.fail?.("delete", keys);
        for (const each of keys) stored.delete(each);
      },
      list: async ({ prefix = "" }: { prefix?: string } = {}) => {
        storage.fail?.("get", [prefix]);
        const keys = Array.from(stored.keys()).filter((key) => key.startsWith(prefix)).toSorted();
        return new Map(keys.map((key) => [key, structuredClone(stored.get(key))]));
      },
    },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => (ready = fn()),
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    restore: async (params: unknown) => {
      restored.push(structuredClone(params));
      const target = await gadget![restore](params);
      return Object.assign(target, { [Symbol.dispose]: () => released.push(structuredClone(params)) });
    },
  } as unknown as DurableObjectState;
  gadget = new Gadget(state, { ...fake.env, ...options.env });
  return {
    gadget,
    stored,
    ready,
    restored,
    released,
    puts,
    storage,
    ...fake,
    settle: () => Promise.all(pending),
  };
}

// A harness whose constructor has finished loading the run history.
async function open(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options);
  await h.ready;
  return h;
}

// What the runtime would hand back for a persistent stub with these params, once it was called.
async function stubFrom<T>(gadget: Gadget, params: unknown): Promise<T> {
  return (await gadget[restore](params)) as unknown as T;
}

// A subscriber as the RPC layer delivers it: the editor's plain function plus the stub's own
// methods, which the subscriber registry calls to keep and release it.
function subscriber() {
  const events: WorkflowEvent[] = [];
  const callback = Object.assign(
    (event: WorkflowEvent) => {
      events.push(event);
    },
    {
      dup() {
        return this;
      },
      onRpcBroken() {},
      [Symbol.dispose]() {},
    },
  );
  return { callback, events };
}

// A workflow of nodes laid out left to right, each connected to the next.
function chain(...nodes: NodeInput[]): { nodes: NodeInput[]; edges: EdgeInput[] } {
  return {
    nodes: nodes.map((node, index) => ({ x: 80 + index * 336, y: 120, ...node })),
    edges: nodes.slice(1).map((node, index) => ({ from: nodes[index].id!, to: node.id! })),
  };
}

const start = (input: unknown = {}): NodeInput => ({ id: "start", kind: "manual", title: "Start", config: { input: JSON.stringify(input) } });

// Runs `steps` after an event trigger, delivered `payload`, and answers with the run it started: a
// delivery is never refused for what the workflow's settings say (see run()), so its run is where
// a step's own failure shows.
async function delivered(gadget: Gadget, steps: NodeInput[], payload: unknown = {}): Promise<Run> {
  await gadget.setWorkflow(chain({ id: "hook", kind: "event" }, ...steps));
  const callback = await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("hook"));
  await callback.fire(payload);
  return (await gadget.listRuns())[0];
}

function overlaps(a: WorkflowNode, b: WorkflowNode): boolean {
  const boxA = nodeBox(a), boxB = nodeBox(b);
  return boxA.x < boxB.x + boxB.w && boxB.x < boxA.x + boxA.w && boxA.y < boxB.y + boxB.h && boxB.y < boxA.y + boxA.h;
}

const byId = (nodes: WorkflowNode[], id: string) => nodes.find((node) => node.id === id)!;

// A trigger, an approval and a step on each of its ports.
const approvalFlow = () => ({
  nodes: [
    { ...start({ name: "Ada" }), x: 80, y: 120 },
    { id: "gate", kind: "approval" as const, title: "Gate", x: 400, y: 120, config: { message: "Ship {{trigger.name}}?" } },
    { id: "ship", kind: "set" as const, x: 720, y: 40, config: { value: '"shipped"' } },
    { id: "drop", kind: "set" as const, x: 720, y: 240, config: { value: '"dropped"' } },
  ],
  edges: [{ from: "start", to: "gate" }, { from: "gate", to: "ship", port: "approved" }, { from: "gate", to: "drop", port: "rejected" }],
});

// A trigger, an agent step (waiting for its result or not) and a step reading its result.
const agentFlow = (wait = true) => chain(
  start({ topic: "otters" }),
  { id: "research", kind: "agent", title: "Research", config: { binding: "AGENTS", title: "On {{trigger.topic}}", prompt: "Find facts about {{trigger.topic}}", wait } },
  { id: "after", kind: "set", config: { value: '"{{research.summary}}"' } },
);

// A schedule trigger and a step reading the firing.
const scheduleFlow = (config: Record<string, unknown>) => chain(
  { id: "tick", kind: "schedule", title: "Tick", config: { binding: "SCHEDULER", ...config } },
  { id: "seen", kind: "set", config: { value: '"{{trigger.runId}}"' } },
);

// The `n`th firing of one schedule, as Scheduled Tasks delivers it.
const nthFiring = (n: number) => ({ scheduleId: "s", runId: `f${n}` });

// Starts `count` runs from `trigger`, for a test that needs that many open: each must wait.
async function startRuns(gadget: Gadget, count: number, trigger: string): Promise<Run[]> {
  const runs: Run[] = [];
  for (let n = 0; n < count; n++) runs.push(await gadget.run({ trigger, input: { n } }));
  expect(runs.every((run) => run.status === "waiting")).toBe(true);
  return runs;
}

// The deliveries storage remembers as already run, each trigger's and kind's newest first.
const isFirings = (key: string) => key.startsWith("firings:");
const firingsIn = (stored: Map<string, unknown>) => Array.from(stored).flatMap(([key, value]) => (isFirings(key) ? (value as string[]) : []));

// Which asking the approval step `gate` of `run` waits on.
function attemptOf(run: Run): string {
  const wait = run.steps.gate?.wait;
  return wait?.kind === "approval" ? wait.attempt : "none";
}

const handler = () => new ExportHandler({} as ExecutionContext, {});

// An edge without its id, which a graph rebuilt from an export gets anew.
const ends = (edges: { from: string; port: string; to: string }[]) => edges.map(({ from, port, to }) => ({ from, port, to }));

/* ── The graph ──────────────────────────────────────────────────────────── */

describe("the stored workflow", () => {
  // A gadget nobody has edited starts from the starter graph, and stores it so that its revision
  // and timestamp stay put from one read to the next.
  it("starts as one manual trigger at revision 1, stored on first read", async () => {
    const { gadget, stored } = await open();
    expect(stored.has("workflow")).toBe(false);

    const workflow = await gadget.getWorkflow();
    expect(workflow).toMatchObject({ revision: 1, edges: [] });
    expect(workflow.nodes).toEqual([expect.objectContaining({ id: "start", kind: "manual", title: "Run manually" })]);
    expect(stored.get("workflow")).toEqual(workflow);
    expect(await gadget.getWorkflow()).toEqual(workflow);
  });
});

describe("editing", () => {
  // A step added with no position or source is placed clear of the trigger, unconnected.
  it("adds a step without connecting it, placed clear of the others", async () => {
    const { gadget } = await open();
    const { workflow, created } = await gadget.addNode({ kind: "set" });

    expect(created).toEqual(["set"]);
    expect(workflow.revision).toBe(2);
    expect(workflow.edges).toEqual([]);
    expect(overlaps(byId(workflow.nodes, "set"), byId(workflow.nodes, "start"))).toBe(false);
  });

  // `connectFrom` both wires the new step to its source and places it to the source's right.
  it("adds a step connected from another, to its right", async () => {
    const { gadget } = await open();
    const { workflow, created } = await gadget.addNode({ kind: "call", title: "Post" }, { from: "start" });

    expect(created).toEqual(["call"]);
    expect(workflow.edges).toEqual([{ id: expect.any(String), from: "start", port: "out", to: "call" }]);
    const source = byId(workflow.nodes, "start"), added = byId(workflow.nodes, "call");
    expect(added.x).toBeGreaterThan(source.x);
    expect(overlaps(added, source)).toBe(false);
  });

  // A branching step's new successor leaves from the port it was added from.
  it("connects an added step from the named port of a branching step", async () => {
    const { gadget } = await open();
    await gadget.addNode({ kind: "condition", id: "check" }, { from: "start" });
    const { workflow } = await gadget.addNode({ kind: "set", id: "no" }, { from: "check", port: "false" });

    expect(workflow.edges).toContainEqual({ id: expect.any(String), from: "check", port: "false", to: "no" });
  });

  // updateNode merges the settings it is given into the node's, keeping those it does not name.
  it("updates a step's title and merges its settings key by key", async () => {
    const { gadget } = await open();
    await gadget.addNode({ kind: "call", id: "post", config: { binding: "SLACK", method: "postMessage" } });
    const { workflow } = await gadget.updateNode("post", { title: "Post it", config: { method: "chat.post" } });

    expect(byId(workflow.nodes, "post")).toMatchObject({
      title: "Post it",
      config: { binding: "SLACK", method: "chat.post", args: "[]" },
    });
  });

  // Removing a step takes its connections with it; an unknown name is refused rather than ignored.
  it("removes a step and its connections, and refuses an unknown step", async () => {
    const { gadget } = await open();
    await gadget.addNode({ kind: "set" }, { from: "start" });
    const { workflow } = await gadget.removeNode("set");

    expect(workflow.nodes.map((node) => node.id)).toEqual(["start"]);
    expect(workflow.edges).toEqual([]);
    await expect(gadget.removeNode("ghost")).rejects.toThrow(/There is no step named "ghost"/);
    expect((await gadget.getWorkflow()).revision).toBe(workflow.revision);
  });

  // Connecting and disconnecting are edits of their own; disconnecting steps that are not
  // connected is refused.
  it("connects and disconnects two steps", async () => {
    const { gadget } = await open();
    await gadget.addNode({ kind: "set" });

    const connected = await gadget.connectSteps("start", "set");
    expect(connected.workflow.edges).toEqual([{ id: expect.any(String), from: "start", port: "out", to: "set" }]);

    const disconnected = await gadget.disconnectSteps("start", "set");
    expect(disconnected.workflow.edges).toEqual([]);
    await expect(gadget.disconnectSteps("start", "set")).rejects.toThrow(/"start" is not connected to "set"/);
  });

  // A batch applies whole or not at all: the node added before the refused edge is not kept.
  it("applies a batch atomically", async () => {
    const { gadget } = await open();
    await expect(gadget.applyOps([
      { op: "addNode", node: { kind: "set", id: "kept" } },
      { op: "addEdge", from: "start", to: "ghost" },
    ])).rejects.toThrow(/There is no step named "ghost"/);

    const workflow = await gadget.getWorkflow();
    expect(workflow.revision).toBe(1);
    expect(workflow.nodes.map((node) => node.id)).toEqual(["start"]);
  });

  // The editor that made an edit recognizes its own echo by the senderId the broadcast carries.
  // A step is known by its name, and a name can pass to another step. `born` tells them apart,
  // so that a change made to one is never applied to the other.
  it("notes the revision each step came to be at, anew for one that took another's name", async () => {
    const { gadget } = await open();
    expect((await gadget.getWorkflow()).born).toEqual({ start: 1 });
    await gadget.addNode({ id: "a", kind: "set" }, { from: "start" });
    let { workflow } = await gadget.updateNode("a", { title: "Still A", config: { value: "1" } });
    expect(workflow.born).toEqual({ start: 1, a: 2 });

    ({ workflow } = await gadget.updateNode("a", { id: "b" }));
    expect(workflow.born).toEqual({ start: 1, b: 4 });
    ({ workflow } = await gadget.applyOps([{ op: "removeNodes", ids: ["b"] }, { op: "addNode", node: { id: "b", kind: "set" } }]));
    expect(workflow.born).toEqual({ start: 1, b: 5 });

    // A change meant for the step that was there at revision 4 is refused; one for the step there now lands.
    await expect(gadget.applyOps([{ op: "updateNode", id: "b", born: 4, patch: { title: "Late" } }])).rejects.toThrow(/"b" is no longer the step this change was made to/);
    await expect(gadget.applyOps([{ op: "updateNode", id: "start", born: 1, patch: { title: "Go" } }, { op: "updateNode", id: "b", born: 4, patch: { title: "Late" } }])).rejects.toThrow(/no longer the step/);
    ({ workflow } = await gadget.applyOps([{ op: "updateNode", id: "b", born: 5, patch: { title: "On time" } }]));
    expect(byId(workflow.nodes, "b").title).toBe("On time");
    expect(byId(workflow.nodes, "start").title).not.toBe("Go");
    expect(workflow.born).toEqual({ start: 1, b: 5 });

    // A step added after another, and an edit that only checks which step a name is.
    await expect(gadget.addNode({ kind: "set" }, { from: "b", born: 4 })).rejects.toThrow(/"b" is no longer the step/);
    await expect(gadget.applyOps([{ op: "updateNode", id: "b", born: 4, patch: {} }, { op: "addEdge", from: "start", to: "b" }])).rejects.toThrow(/no longer the step/);
    expect((await gadget.getWorkflow()).revision).toBe(6);
    ({ workflow } = await gadget.addNode({ id: "c", kind: "set" }, { from: "b", born: 5 }));
    expect(workflow.born).toEqual({ start: 1, b: 5, c: 7 });
    expect(workflow.edges).toEqual([expect.objectContaining({ from: "b", to: "c" })]);
    // A run, and a schedule's registration, asked for one step are refused for another of its name.
    await expect(gadget.run({ trigger: "start", born: 3 })).rejects.toThrow(/"start" is no longer the step this was asked for/);
    expect(await gadget.listRuns()).toEqual([]);
    expect((await gadget.run({ trigger: "start", born: 1 })).status).toBe("succeeded");
    await gadget.addNode({ id: "tick", kind: "schedule", config: { cadence: "interval" } });
    await expect(gadget.registerSchedule("tick", 7)).rejects.toThrow(/"tick" is no longer the step this was asked for/);
    expect((await gadget.registerSchedule("tick", 8)).current).toBe(true);
    await gadget.removeNode("tick");
    // The check alone changes nothing.
    expect((await gadget.applyOps([{ op: "updateNode", id: "b", born: 5, patch: {} }])).workflow.revision).toBe(9);

    ({ workflow } = await gadget.setWorkflow(chain(start(), { id: "b", kind: "set" })));
    expect(workflow.born).toEqual({ start: 10, b: 10 });
  });

  // A workflow stored before `born` was kept: its steps count as the steps they have been.
  it("edits a workflow stored without the revisions its steps came to be at", async () => {
    const first = await open();
    await first.gadget.addNode({ id: "a", kind: "set" }, { from: "start" });
    const { born: _born, ...older } = first.stored.get("workflow") as Record<string, unknown>;
    const { gadget, stored } = await open({ stored: new Map([["workflow", older]]) });
    expect((await gadget.getWorkflow()).born).toEqual({ start: 2, a: 2 });
    const { workflow } = await gadget.applyOps([{ op: "updateNode", id: "a", born: 2, patch: { title: "Renamed" } }]);
    expect(byId(workflow.nodes, "a").title).toBe("Renamed");
    expect(workflow.born).toEqual({ start: 2, a: 2 });
    expect(stored.get("workflow")).toMatchObject({ revision: 3, born: { start: 2, a: 2 } });
  });

  it("broadcasts an accepted batch with its senderId", async () => {
    const { gadget } = await open();
    const { callback, events } = subscriber();
    await gadget.subscribe(callback, { clientId: "c1" });

    const { workflow } = await gadget.applyOps([{ op: "addNode", node: { kind: "set" } }], "c1");
    expect(events.filter((event) => event.type === "workflow")).toEqual([{ type: "workflow", workflow, senderId: "c1", seq: 1 }]);
  });

  // An edit that changes nothing is not a new revision, and nobody is told about it.
  it("neither bumps the revision nor broadcasts for an edit that changes nothing", async () => {
    const { gadget } = await open();
    const before = await gadget.getWorkflow();
    const { callback, events } = subscriber();
    await gadget.subscribe(callback);

    const result = await gadget.applyOps([{ op: "moveNodes", positions: { start: { x: before.nodes[0].x, y: before.nodes[0].y } } }]);
    expect(result.workflow).toEqual(before);
    expect(events).toEqual([]);
  });

  // setWorkflow lays the steps out when any lacks a position, so an agent can write a graph
  // without coordinates and still get a readable canvas.
  it("lays out a workflow given without positions", async () => {
    const { gadget } = await open();
    const { workflow, created } = await gadget.setWorkflow({
      nodes: [{ kind: "manual", id: "go" }, { kind: "set", id: "a" }, { kind: "set", id: "b" }],
      edges: [{ from: "go", to: "a" }, { from: "a", to: "b" }],
    });

    expect(created).toEqual(["go", "a", "b"]);
    const [go, a, b] = ["go", "a", "b"].map((id) => byId(workflow.nodes, id));
    expect(go.x).toBeLessThan(a.x);
    expect(a.x).toBeLessThan(b.x);
    expect(overlaps(go, a) || overlaps(a, b) || overlaps(go, b)).toBe(false);
  });

  // When every step has a position, setWorkflow keeps them as given.
  it("keeps the positions of a workflow given with them", async () => {
    const { gadget } = await open();
    const { workflow } = await gadget.setWorkflow({
      nodes: [{ kind: "manual", id: "go", x: 400, y: 40 }, { kind: "set", id: "a", x: 16, y: 800 }],
      edges: [{ from: "go", to: "a" }],
    });

    expect(workflow.nodes.map(({ id, x, y }) => ({ id, x, y }))).toEqual([{ id: "go", x: 400, y: 40 }, { id: "a", x: 16, y: 800 }]);
  });

  it("tidies every step to where the layout puts it, changing nothing else, and tells subscribers", async () => {
    const { gadget } = await open();
    const { workflow: before } = await gadget.setWorkflow({
      nodes: [{ kind: "manual", id: "go", x: 400, y: 40 }, { kind: "set", id: "a", x: 16, y: 800 }],
      edges: [{ from: "go", to: "a" }],
    });
    const { callback, events } = subscriber();
    await gadget.subscribe(callback);

    const { workflow } = await gadget.tidy();
    const positions = autoLayout(before);
    expect(workflow.nodes).toEqual(before.nodes.map((node) => ({ ...node, ...positions[node.id] })));
    expect(workflow.edges).toEqual(before.edges);
    expect(events).toEqual([expect.objectContaining({ type: "workflow", workflow })]);
  });

  // Edits issued together go through the mutation queue one after another, each seeing what the
  // one before left: none is lost to another computed from the same revision.
  it("lands every one of several edits issued without waiting", async () => {
    const { gadget } = await open();
    const results = await Promise.all([
      gadget.addNode({ kind: "set" }),
      gadget.addNode({ kind: "set" }),
      gadget.addNode({ kind: "set" }),
    ]);

    expect(results.map((result) => result.created)).toEqual([["set"], ["set_2"], ["set_3"]]);
    const workflow = await gadget.getWorkflow();
    expect(workflow.revision).toBe(4);
    expect(workflow.nodes.map((node) => node.id)).toEqual(["start", "set", "set_2", "set_3"]);
  });

  // describe() is what an agent builds a workflow from: the kinds, the connections it may call (not
  // the gadget's own binding), the custom steps, and the steps already there.
  it("describes the kinds, connections, custom steps and steps", async () => {
    const { gadget } = await open();
    const description = (await gadget.describe()) as {
      kinds: { kind: string; isTrigger: boolean; outputPorts: string[] }[];
      connections: string[];
      customSteps: { name: string; description: string }[];
      steps: { id: string; kind: string; title: string }[];
    };

    expect(description.kinds.map((kind) => kind.kind)).toEqual(
      ["manual", "schedule", "event", "call", "ai", "agent", "condition", "set", "approval", "code"],
    );
    expect(description.kinds.find((kind) => kind.kind === "condition")).toMatchObject({ isTrigger: false, outputPorts: ["true", "false"] });
    expect(description.kinds.find((kind) => kind.kind === "schedule")).toMatchObject({ isTrigger: true });
    expect(description.connections).toEqual(["AGENTS", "MODEL", "SCHEDULER", "SLACK"]);
    expect(description.customSteps).toEqual([{ name: "echo", description: expect.any(String) }]);
    expect(description.steps).toEqual([{ id: "start", kind: "manual", title: "Run manually" }]);
  });
});

/* ── Editors ────────────────────────────────────────────────────────────── */

describe("subscribing", () => {
  // The snapshot is everything the editor draws: the graph, the history and the surroundings.
  it("answers with the workflow, the runs and the surroundings", async () => {
    const { gadget } = await open();
    const { callback } = subscriber();
    const snapshot = await gadget.subscribe(callback, { clientId: "c1" });

    expect(snapshot).toEqual({
      workflow: expect.objectContaining({ revision: 1 }),
      runs: [],
      bindings: ["AGENTS", "MODEL", "SCHEDULER", "SLACK"],
      customSteps: [{ name: "echo", description: expect.any(String) }],
      schedules: {},
      problems: [],
      seq: 0,
    });
  });

  // An editor applies an event only when it is newer than the snapshot it holds, and asks again
  // when the heartbeat counts more events than it has seen: both lean on the count.
  it("numbers its events one apart, and says in the snapshot and the heartbeat how far it has counted", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(approvalFlow());
    const { callback, events } = subscriber();
    const before = (await gadget.subscribe(callback, { clientId: "c1" })).seq;

    const run = await gadget.run();
    await gadget.updateNode("ship", { title: "Ship it" });
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => before + 1 + index));
    expect(events.length).toBeGreaterThan(1);
    expect((await gadget.heartbeat("c1")).seq).toBe(before + events.length);

    // A snapshot holds every event counted so far: the run it lists is as the last event left it.
    const again = await gadget.subscribe(subscriber().callback, { clientId: "c2" });
    expect(again.seq).toBe(before + events.length);
    expect(again.runs).toEqual([expect.objectContaining({ id: run.id, status: "waiting" })]);
  });

  // An editor that missed an event subscribes again on the connection it has, so the earlier
  // subscription has to go, or it would be told everything twice.
  it("replaces an editor's earlier subscription when it subscribes again", async () => {
    const { gadget } = await open();
    const first = subscriber(), second = subscriber(), other = subscriber();
    await gadget.subscribe(first.callback, { clientId: "c1" });
    await gadget.subscribe(other.callback, { clientId: "c2" });
    await gadget.subscribe(second.callback, { clientId: "c1" });

    await gadget.addNode({ kind: "set" });
    expect(first.events).toEqual([]);
    expect(second.events.filter((event) => event.type === "workflow")).toHaveLength(1);
    expect(other.events.filter((event) => event.type === "workflow")).toHaveLength(1);
    expect(await gadget.heartbeat("c1")).toMatchObject({ subscribed: true });
  });

  // A function subscriber is not told when the object forgets it, so the heartbeat is how an
  // editor learns it has to subscribe again.
  it("reports in the heartbeat whether a client is subscribed", async () => {
    const { gadget } = await open();
    const { callback } = subscriber();
    await gadget.subscribe(callback, { clientId: "c1" });

    expect(await gadget.heartbeat("c1")).toEqual({ revision: 1, seq: 0, subscribed: true });
    expect(await gadget.heartbeat("c2")).toEqual({ revision: 1, seq: 0, subscribed: false });
  });

  // Each change of a run is sent as a copy of the run as it then stood, so an editor sees the run
  // go from running to succeeded rather than only its last state, many times over.
  it("tells the subscriber about edits and about runs as they progress", async () => {
    const { gadget } = await open();
    const { callback, events } = subscriber();
    await gadget.subscribe(callback);

    await gadget.addNode({ kind: "set" }, { from: "start" });
    expect(events).toContainEqual(expect.objectContaining({ type: "workflow", workflow: expect.objectContaining({ revision: 2 }) }));

    const run = await gadget.run();
    const runEvents = events.flatMap((event) => (event.type === "run" ? [event.run] : []));
    expect(runEvents.every((each) => each.id === run.id)).toBe(true);
    expect(runEvents[0].status).toBe("running");
    expect(runEvents.at(-1)).toEqual(run);
  });
});

/* ── Running ────────────────────────────────────────────────────────────── */

describe("running", () => {
  // The Run button starts a manual run with the trigger's test input as `{{trigger}}`.
  it("starts a manual run with the trigger's test input", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start({ name: "Ada" }), { id: "greet", kind: "set", config: { value: '{"greeting": "Hi {{trigger.name}}"}' } }));

    const run = await gadget.run();
    expect(run).toMatchObject({ status: "succeeded", trigger: "start", steps: { start: { status: "succeeded" }, greet: { status: "succeeded" } } });
    expect((await gadget.getRun(run.id)).outputs).toEqual({ start: { name: "Ada" }, greet: { greeting: "Hi Ada" } });
  });

  // A test input that is not JSON is the person's mistake to fix: it starts no run.
  it("refuses a manual run whose test input is not JSON", async () => {
    const { gadget } = await open();
    await gadget.updateNode("start", { config: { input: "{not json" } });

    await expect(gadget.run()).rejects.toThrow(/the test input is not valid JSON/);
    expect(await gadget.listRuns()).toEqual([]);
  });

  // An input given to run() is the trigger's output, in place of the test input.
  it("takes the input run() is given over the test input", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start({ name: "Ada" }), { id: "greet", kind: "set", config: { value: '"{{trigger.name}}"' } }));

    const run = await gadget.run({ input: { name: "Grace" } });
    expect((await gadget.getRun(run.id)).outputs.greet).toBe("Grace");
  });

  // A call step reaches into the connection by a dotted path, calls the method on the object that
  // holds it, and fills its arguments from the trigger and from earlier steps -- a sole expression
  // keeping its value's type.
  it("calls a connection's method with templated arguments", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(chain(
      start({ channel: "#general", name: "Ada" }),
      { id: "count", kind: "set", config: { value: '{"n": 3}' } },
      { id: "post", kind: "call", config: { binding: "SLACK", method: "chat.post", args: '["{{trigger.channel}}", "Hello {{trigger.name}}", "{{count.n}}"]' } },
    ));

    const run = await gadget.run();
    expect(run.status).toBe("succeeded");
    expect(env.SLACK.chat.post).toHaveBeenCalledWith("#general", "Hello Ada", 3);
    expect(env.SLACK.chat.post.mock.contexts[0]).toBe(env.SLACK.chat);
    expect((await gadget.getRun(run.id)).outputs.post).toEqual({ posted: ["#general", "Hello Ada", 3] });
    expect(JSON.parse(run.steps.post.input!)).toEqual({ connection: "SLACK", method: "chat.post", arguments: ["#general", "Hello Ada", 3] });
  });

  // The runtime binds a connection as a remote stub, on which a method has no `apply` of its own
  // to borrow: the method is called where it is read, directly or reached into.
  it("calls a method of a connection bound as a remote stub, directly and reached into", async () => {
    const api = {
      echo: vi.fn(async (...args: unknown[]) => ({ echoed: args })),
      issues: { create: vi.fn(async (title: unknown) => ({ created: title })) },
    };
    const { gadget } = await open({ env: { REMOTE: rpcStub(api) } });
    await gadget.setWorkflow(chain(
      start({ title: "Bug" }),
      { id: "direct", kind: "call", config: { binding: "REMOTE", method: "echo", args: '["{{trigger.title}}", 2]' } },
      { id: "nested", kind: "call", config: { binding: "REMOTE", method: "issues.create", args: '["{{trigger.title}}"]' } },
    ));

    const run = await gadget.run();
    expect(run).toMatchObject({ status: "succeeded" });
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ direct: { echoed: ["Bug", 2] }, nested: { created: "Bug" } });
    expect(api.issues.create.mock.contexts[0]).toBe(api.issues);
  });

  // A step reaches a connection's own API, not what every object or stub carries beside it.
  it("refuses a method path through a name every object or stub has", async () => {
    const { gadget, env } = await open();
    for (const method of ["constructor", "chat.__proto__.post", "postMessage.apply", "then", "chat.dup"]) {
      await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", title: "Post", config: { binding: "SLACK", method, args: "[]" } }));
      const run = await gadget.run();
      expect(run.steps.post, method).toMatchObject({ status: "failed", error: expect.stringMatching(/is not part of a connection's API/) });
    }
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();
  });

  // What a connection answers is copied only as far as a step may hand on.
  it("fails a call whose answer is too large to hand on", async () => {
    const { gadget, env } = await open();
    env.SLACK.postMessage.mockResolvedValueOnce({ ok: true, args: Array.from({ length: 300 }, () => "x".repeat(1_000)) });
    await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", title: "Post", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));
    const run = await gadget.run();
    expect(run.steps.post).toMatchObject({ status: "failed", error: expect.stringMatching(/answer is too large to pass on/) });
  });

  // Arguments are one array item per argument; anything else fails the step, and with it the run.
  it("fails a call step whose arguments are not an array", async () => {
    const { gadget, env } = await open();
    const run = await delivered(gadget, [{ id: "post", kind: "call", title: "Post", config: { binding: "SLACK", method: "postMessage", args: '{"text": "hi"}' } }]);
    expect(run.status).toBe("failed");
    expect(run.steps.post).toMatchObject({ status: "failed", error: expect.stringMatching(/The arguments must be a JSON array/) });
    expect(run.error).toMatch(/^Post: The arguments must be a JSON array/);
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();
  });

  // A connection that does not exist fails the step with the names of those that do (and not the
  // gadget's own binding), so the person or agent can fix the setting.
  it("fails a step naming an unknown connection, listing the gadget's connections", async () => {
    const { gadget } = await open();
    const run = await delivered(gadget, [{ id: "post", kind: "call", config: { binding: "GITHUB", method: "issues.create" } }]);
    expect(run.steps.post.status).toBe("failed");
    expect(run.steps.post.error).toMatch(/no connection named "GITHUB"\. Its connections: AGENTS, MODEL, SCHEDULER, SLACK\./);
  });

  // An ai step sends the rendered prompt, and the instructions only when there are some.
  it("asks a model and takes its answer as text", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(chain(
      start({ name: "Ada" }),
      { id: "plain", kind: "ai", config: { binding: "MODEL", prompt: "About {{trigger.name}}" } },
      { id: "styled", kind: "ai", config: { binding: "MODEL", prompt: "Again", system: "Be brief, {{trigger.name}}" } },
    ));

    const run = await gadget.run();
    expect(env.MODEL.run.mock.calls).toEqual([[{ prompt: "About Ada" }], [{ prompt: "Again", systemPrompt: "Be brief, Ada" }]]);
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ plain: "answer to About Ada", styled: "answer to Again" });
  });

  // With "Answer as JSON" the answer is parsed, also when the model wrapped it in a code fence.
  it("parses a model's JSON answer, bare or in a code fence", async () => {
    const { gadget, env } = await open();
    env.MODEL.run.mockResolvedValueOnce('{"score": 4}').mockResolvedValueOnce('```json\n{"score": 5}\n```');
    await gadget.setWorkflow(chain(
      start(),
      { id: "bare", kind: "ai", config: { binding: "MODEL", prompt: "Rate", json: true } },
      { id: "fenced", kind: "ai", config: { binding: "MODEL", prompt: "Rate again", json: true } },
    ));

    const run = await gadget.run();
    expect(run.status).toBe("succeeded");
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ bare: { score: 4 }, fenced: { score: 5 } });
  });

  // A condition sends the run down the port its expression chose; the other branch is skipped.
  it("branches on a condition", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({
      nodes: [
        { ...start({ n: 2 }), x: 80, y: 120 },
        { id: "check", kind: "condition", x: 400, y: 120, config: { expression: "trigger.n > 1" } },
        { id: "yes", kind: "set", x: 720, y: 40, config: { value: '"big"' } },
        { id: "no", kind: "set", x: 720, y: 240, config: { value: '"small"' } },
      ],
      edges: [{ from: "start", to: "check" }, { from: "check", to: "yes", port: "true" }, { from: "check", to: "no", port: "false" }],
    });

    const big = await gadget.run();
    expect(big.steps).toMatchObject({ check: { status: "succeeded", port: "true" }, yes: { status: "succeeded" }, no: { status: "skipped" } });

    const small = await gadget.run({ input: { n: 0 } });
    expect(small.steps).toMatchObject({ check: { port: "false" }, yes: { status: "skipped" }, no: { status: "succeeded" } });
  });

  // A set step's sole expression keeps its value's type, so a list stays a list for later steps.
  it("builds a value in a set step", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start({ items: [1, 2] }), { id: "pick", kind: "set", config: { value: '{"items": "{{trigger.items}}", "label": "{{length(trigger.items)}} items"}' } }));

    const run = await gadget.run();
    expect((await gadget.getRun(run.id)).outputs.pick).toEqual({ items: [1, 2], label: "2 items" });
  });

  // A custom step gets its rendered input and returns the step's output.
  it("runs a custom step from CUSTOM_STEPS", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start({ name: "Ada" }), { id: "code", kind: "code", config: { step: "echo", input: '{"who": "{{trigger.name}}"}' } }));

    const run = await gadget.run();
    expect(run.status).toBe("succeeded");
    expect((await gadget.getRun(run.id)).outputs.code).toEqual({ who: "Ada" });
  });

  // Code written to read its scope in order reads the order the workflow lists its steps in, as
  // it always has; a retry keeps a custom step only while that order is the same (retryPlan).
  it("hands a custom step the names in its scope in the order the workflow lists them", async () => {
    const { gadget } = await open();
    const probe = vi.fn(async (_input: unknown, context: { scope: Record<string, unknown> }) => Object.keys(context.scope));
    CUSTOM_STEPS.probe = { description: "", run: probe as never };
    try {
      await gadget.setWorkflow(chain(start(), { id: "zeta", kind: "set", config: { value: "1" } }, { id: "alpha", kind: "set", config: { value: "2" } }, { id: "code", kind: "code", config: { step: "probe", input: "{}" } }));
      const run = await gadget.run();
      expect((await gadget.getRun(run.id)).outputs.code).toEqual(["start", "zeta", "alpha", "code", "trigger", "run"]);
    } finally {
      delete CUSTOM_STEPS.probe;
    }
  });

  // A custom step that does not exist fails with the names of those that do.
  it("fails a custom step that does not exist", async () => {
    const { gadget } = await open();
    const run = await delivered(gadget, [{ id: "code", kind: "code", config: { step: "nope" } }]);
    expect(run.steps.code.error).toMatch(/There is no custom step named "nope"\. The custom steps: echo\./);
  });

  // A step set to continue on error hands `{ error }` on, and the run carries on past it.
  it("carries on past a failed step set to continue on error", async () => {
    const { gadget, env } = await open();
    env.SLACK.postMessage.mockRejectedValueOnce(new Error("Slack is down"));
    await gadget.setWorkflow(chain(
      start(),
      { id: "post", kind: "call", continueOnError: true, config: { binding: "SLACK", method: "postMessage", args: '["hi"]' } },
      { id: "after", kind: "set", config: { value: '"saw {{post.error}}"' } },
    ));

    const run = await gadget.run();
    expect(run.status).toBe("succeeded");
    expect(run.steps.post).toMatchObject({ status: "failed", continued: true, error: "Slack is down" });
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ post: { error: "Slack is down" }, after: "saw Slack is down" });
  });

  // The listed run carries previews cut short; getRun has the graph the run executes and each
  // step's whole output.
  it("keeps whole outputs for getRun and previews in the listed run", async () => {
    const { gadget } = await open();
    const long = "a".repeat(3_000);
    await gadget.setWorkflow(chain(start(), { id: "big", kind: "set", config: { value: '"{{trigger.text}}"' } }));

    const run = await gadget.run({ input: { text: long } });
    const [listed] = await gadget.listRuns();
    expect(listed.steps.big.output!.length).toBeLessThan(long.length);
    expect(listed.steps.big.output!.endsWith("…")).toBe(true);

    const detail = await gadget.getRun(run.id);
    expect(detail.outputs.big).toBe(long);
    const workflow = await gadget.getWorkflow();
    expect(detail.graph).toEqual({ nodes: workflow.nodes, edges: workflow.edges });
  });

  // An editor tells the run it asked for from one started elsewhere by the name it gave.
  it("keeps on a run the name its caller gave itself", async () => {
    const { gadget } = await open();
    const { callback, events } = subscriber();
    await gadget.subscribe(callback);
    expect((await gadget.run({ sender: "editor-1" })).sender).toBe("editor-1");
    expect(events.find((event) => event.type === "run")).toMatchObject({ run: { sender: "editor-1" } });
    expect((await gadget.run()).sender).toBeUndefined();
  });

  // Steps on separate branches run in the order they are listed, wherever they are drawn, so
  // moving them about or tidying them never changes what one reads from another.
  it("runs steps free to go in either order as they are listed, not as they are drawn", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow({
      nodes: [
        { ...start(), x: 0, y: 0 },
        { id: "greeting", kind: "set", x: 300, y: 400, config: { value: '"hello"' } },
        { id: "post", kind: "call", x: 300, y: 0, config: { binding: "SLACK", method: "postMessage", args: '["{{greeting}}"]' } },
      ],
      edges: [{ from: "start", to: "greeting" }, { from: "start", to: "post" }],
    });
    expect((await gadget.run()).status).toBe("succeeded");
    expect(env.SLACK.postMessage).toHaveBeenLastCalledWith("hello");
  });

  it("lists runs newest first", async () => {
    const { gadget } = await open();
    const first = await gadget.run();
    const second = await gadget.run();

    expect((await gadget.listRuns()).map((run) => run.id)).toEqual([second.id, first.id]);
  });

  // A run executes the graph as it was when it started: an edit made while it waits does not
  // change what its later steps do.
  it("runs a waiting run on with the graph it started with", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start(), { id: "gate", kind: "approval" }, { id: "after", kind: "set", config: { value: '"old"' } }));
    const waiting = await gadget.run();
    await gadget.updateNode("after", { config: { value: '"new"' } });

    await gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) });
    const detail = await gadget.getRun(waiting.id);
    expect(detail.outputs.after).toBe("old");
    expect(byId(detail.graph.nodes, "after").config.value).toBe('"old"');
  });

  // With more than one trigger to start from, run() has to be told which.
  it("needs the trigger named when there are several", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({ nodes: [{ id: "a", kind: "manual", x: 0, y: 0 }, { id: "b", kind: "manual", x: 0, y: 200 }] });

    await expect(gadget.run()).rejects.toThrow(/several triggers\. Say which to start from: a, b\./);
    await expect(gadget.run({ trigger: "c" })).rejects.toThrow(/There is no trigger named "c"/);
    expect(await gadget.run({ trigger: "b" })).toMatchObject({ trigger: "b", status: "succeeded" });
  });

  it("refuses to run a workflow with no trigger", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({ nodes: [{ id: "only", kind: "set", x: 0, y: 0 }] });

    await expect(gadget.run()).rejects.toThrow(/has no trigger to start from/);
  });
});

/* ── Waiting ────────────────────────────────────────────────────────────── */

describe("waiting for approval", () => {
  // An approval step parks the run, with the rendered question for the person who decides.
  it("parks the run as waiting", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(approvalFlow());

    const run = await gadget.run();
    expect(run.status).toBe("waiting");
    expect(run.steps.gate).toMatchObject({ status: "waiting", wait: { kind: "approval", message: "Ship Ada?" } });
    expect(run.steps.ship).toBeUndefined();
  });

  it("takes the approved port when approved", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(approvalFlow());
    const waiting = await gadget.run();

    const run = await gadget.decide(waiting.id, "gate", { approved: true, comment: "go", attempt: attemptOf(waiting) });
    expect(run.status).toBe("succeeded");
    expect(run.steps).toMatchObject({ gate: { status: "succeeded", port: "approved" }, ship: { status: "succeeded" }, drop: { status: "skipped" } });
    expect((await gadget.getRun(run.id)).outputs.gate).toEqual({ approved: true, comment: "go" });
  });

  it("takes the rejected port when rejected", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(approvalFlow());
    const waiting = await gadget.run();

    const run = await gadget.decide(waiting.id, "gate", { approved: false, attempt: attemptOf(waiting) });
    expect(run.status).toBe("succeeded");
    expect(run.steps).toMatchObject({ gate: { port: "rejected" }, ship: { status: "skipped" }, drop: { status: "succeeded" } });
  });

  // A decision for a run, or a step, that is not waiting for one is refused rather than applied.
  it("refuses a decision for a run not waiting at that step", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(approvalFlow());
    const waiting = await gadget.run();

    await expect(gadget.decide(waiting.id, "ship", { approved: true, attempt: attemptOf(waiting) })).rejects.toThrow(/not waiting for an approval at that step/);
    await gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) });
    await expect(gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) })).rejects.toThrow(/not waiting for an approval at that step/);
  });

  // A run stopped and retried asks its approval again, and may ask something else by then. An
  // answer to the earlier asking, from a page that has not heard of the retry, is not an answer
  // to the new one.
  it("refuses an answer to an approval that has been asked again since", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(approvalFlow());
    const run = await gadget.run();
    const asked = attemptOf(run);
    expect(asked).toEqual(expect.any(String));
    await gadget.cancelRun(run.id);
    await gadget.retryRun(run.id, 0);
    const askedAgain = attemptOf((await gadget.listRuns())[0]);
    expect(askedAgain).not.toBe(asked);

    await expect(gadget.decide(run.id, "gate", { approved: true, attempt: asked })).rejects.toThrow(/asked again since/);
    // Nor is an answer that does not say which asking it is to: it may have read the earlier.
    await expect(gadget.decide(run.id, "gate", { approved: true } as ApprovalDecision)).rejects.toThrow(/Say which asking this answers/);
    expect((await gadget.listRuns())[0].status).toBe("waiting");
    expect((await gadget.decide(run.id, "gate", { approved: true, attempt: askedAgain })).status).toBe("succeeded");
  });
});

describe("waiting for an agent", () => {
  // The step spawns an agent, hands it a completion stub naming this run, step and attempt, and
  // parks the run with the agent's chat for the person to open.
  it("parks the run with the agent's chat token", async () => {
    const { gadget, env, runStep, restored } = await open();
    await gadget.setWorkflow(agentFlow());

    const run = await gadget.run();
    expect(run.status).toBe("waiting");
    expect(run.steps.research).toMatchObject({ status: "waiting", wait: { kind: "agent", chatToken: "chat-token" } });
    expect(env.AGENTS.spawnAgent).toHaveBeenCalledWith("On otters", { types: expect.stringContaining("interface WorkflowStepAgent"), mainType: "WorkflowStepAgent" });
    expect(runStep).toHaveBeenCalledWith("Find facts about otters", expect.anything());
    // The completion stub names the attempt the step now waits on.
    const wait = run.steps.research.wait;
    expect(wait).toMatchObject({ attempt: expect.any(String) });
    expect(restored).toEqual([{ type: "agentDone", run: run.id, node: "research", attempt: wait?.kind === "agent" ? wait.attempt : undefined }]);
  });

  // An agent that is quick, or that waits on `done` before returning from runStep, answers while
  // the step is still starting it. The answer is the step's outcome; were the step to wait for
  // runStep first, each would wait on the other.
  it("takes an answer the agent gives before runStep returns", async () => {
    const { gadget, runStep } = await open();
    runStep.mockImplementationOnce(async (_task, done) => {
      await (done as CompletionStub).complete({ summary: "Already known" });
    });
    await gadget.setWorkflow(agentFlow());

    const run = await gadget.run();
    expect(run).toMatchObject({ status: "succeeded", steps: { research: { status: "succeeded" } } });
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ research: { summary: "Already known" }, after: "Already known" });
  });

  it("fails the step when the agent reports failure before runStep returns", async () => {
    const { gadget, runStep } = await open();
    runStep.mockImplementationOnce(async (_task, done) => {
      await (done as CompletionStub).fail("Cannot reach the wiki");
    });
    await gadget.setWorkflow(agentFlow());

    const run = await gadget.run();
    expect(run).toMatchObject({ status: "failed", steps: { research: { status: "failed", error: "Cannot reach the wiki" } } });
  });

  // A retried step waits on a new agent. The first attempt's agent may still answer, and its
  // answer is not the one being waited for.
  it("refuses an earlier attempt's answer once the step was retried", async () => {
    const { gadget, completions } = await open();
    await gadget.setWorkflow(agentFlow());
    const waiting = await gadget.run();
    await gadget.cancelRun(waiting.id);
    await gadget.retryRun(waiting.id, 0);
    expect(completions).toHaveLength(2);

    await expect(completions[0].complete({ summary: "stale" })).rejects.toThrow(/no longer waiting for this step/);
    expect((await gadget.listRuns())[0].status).toBe("waiting");
    await completions[1].complete({ summary: "fresh" });
    expect((await gadget.getRun(waiting.id)).outputs.research).toEqual({ summary: "fresh" });
  });

  it("takes the first of two answers and refuses the second", async () => {
    const { gadget, completions } = await open();
    await gadget.setWorkflow(agentFlow());
    const waiting = await gadget.run();

    const [first, second] = await Promise.allSettled([completions[0].complete({ summary: "one" }), completions[0].complete({ summary: "two" })]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({ status: "rejected", reason: { message: expect.stringMatching(/no longer waiting for this step/) } });
    expect((await gadget.getRun(waiting.id)).outputs.research).toEqual({ summary: "one" });
  });

  // The agent's result is the step's output, and the run carries on from it.
  it("resumes the run with what the agent completes with", async () => {
    const { gadget, completions } = await open();
    await gadget.setWorkflow(agentFlow());
    const waiting = await gadget.run();

    await completions[0].complete({ summary: "Otters hold hands" });
    const [run] = await gadget.listRuns();
    expect(run).toMatchObject({ id: waiting.id, status: "succeeded", steps: { research: { status: "succeeded" } } });
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ research: { summary: "Otters hold hands" }, after: "Otters hold hands" });
  });

  it("fails the run when the agent reports it could not do the task", async () => {
    const { gadget, completions } = await open();
    await gadget.setWorkflow(agentFlow());
    await gadget.run();

    await completions[0].fail("No otters found");
    const [run] = await gadget.listRuns();
    expect(run.status).toBe("failed");
    expect(run.steps.research).toMatchObject({ status: "failed", error: "No otters found" });
    expect(run.error).toBe("Research: No otters found");
  });

  // An agent that answers after its run was cancelled is told so, and changes nothing.
  it("refuses a completion for a cancelled run", async () => {
    const { gadget, completions } = await open();
    await gadget.setWorkflow(agentFlow());
    const waiting = await gadget.run();
    await gadget.cancelRun(waiting.id);

    await expect(completions[0].complete({ summary: "late" })).rejects.toThrow(/no longer waiting for this step/);
    expect((await gadget.listRuns())[0].status).toBe("cancelled");
  });

  // With "wait" off the agent is only started, and the run carries straight on.
  it("starts the agent and carries on when not waiting", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(agentFlow(false));

    const run = await gadget.run();
    expect(run.status).toBe("succeeded");
    expect(env.AGENTS.spawn).toHaveBeenCalledWith("On otters", "Find facts about otters");
    expect(env.AGENTS.spawnAgent).not.toHaveBeenCalled();
    expect((await gadget.getRun(run.id)).outputs.research).toEqual({ started: true });
  });
});

/* ── Cancel and retry ───────────────────────────────────────────────────── */

describe("cancelling and retrying", () => {
  // A waiting run nothing is driving is stopped at once, its waiting step marked as not done.
  it("cancels a waiting run", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start(), { id: "gate", kind: "approval" }));
    const waiting = await gadget.run();

    const run = await gadget.cancelRun(waiting.id);
    expect(run.status).toBe("cancelled");
    expect(run.steps.gate.status).toBe("skipped");
    expect(run.steps.gate.wait).toBeUndefined();
    await expect(gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) })).rejects.toThrow(/not waiting for an approval/);
  });

  // A retry carries the run on from the step it failed at: the earlier steps are not called again,
  // and their outputs are still there for the later ones.
  it("retries a failed run from the failed step", async () => {
    const { gadget, env } = await open();
    env.SLACK.postMessage.mockRejectedValueOnce(new Error("Slack is down"));
    await gadget.setWorkflow(chain(
      start(),
      { id: "note", kind: "call", config: { binding: "SLACK", method: "chat.post", args: '["first"]' } },
      { id: "post", kind: "call", title: "Post", config: { binding: "SLACK", method: "postMessage", args: '["{{note.posted[0]}}"]' } },
    ));
    const failed = await gadget.run();
    expect(failed).toMatchObject({ status: "failed", error: "Post: Slack is down" });

    const run = await gadget.retryRun(failed.id, 0);
    expect(run).toMatchObject({ id: failed.id, status: "succeeded", steps: { post: { status: "succeeded" } } });
    expect(run.error).toBeUndefined();
    expect(env.SLACK.chat.post).toHaveBeenCalledTimes(1);
    expect(env.SLACK.postMessage.mock.calls).toEqual([["first"], ["first"]]);
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ note: { posted: ["first"] }, post: { ok: true } });
  });

  // A retry is of the run as its caller saw it stopped. Retried by another meanwhile, the run may
  // have stopped at a later step, which the caller never looked at and may not mean to run again.
  it("refuses a retry of a run that has been retried since it was read", async () => {
    const { gadget, env } = await open();
    env.SLACK.postMessage.mockRejectedValueOnce(new Error("Slack is down"));
    env.SLACK.chat.post.mockRejectedValueOnce(new Error("The record was made, and then the answer was lost"));
    await gadget.setWorkflow(chain(
      start(),
      { id: "post", kind: "call", title: "Post", config: { binding: "SLACK", method: "postMessage", args: '["first"]' } },
      { id: "record", kind: "call", title: "Record", config: { binding: "SLACK", method: "chat.post", args: '["second"]' } },
    ));
    const seen = await gadget.run();
    expect(seen).toMatchObject({ status: "failed", error: "Post: Slack is down" });
    expect(seen.retries).toBeUndefined();

    // Another editor retries it: it gets past the first step and stops at the second.
    const again = await gadget.retryRun(seen.id, 0);
    expect(again).toMatchObject({ status: "failed", retries: 1, steps: { post: { status: "succeeded" }, record: { status: "failed" } } });

    // The first editor confirms a retry of what it saw.
    await expect(gadget.retryRun(seen.id, 0)).rejects.toThrow(/has been retried since, and may have stopped somewhere else/);
    expect(env.SLACK.chat.post).toHaveBeenCalledTimes(1);
    expect(await gadget.retryRun(seen.id, 1)).toMatchObject({ status: "succeeded", retries: 2 });
    expect(env.SLACK.chat.post).toHaveBeenCalledTimes(2);
  });

  // A retry claims its run before it reads anything, so a clear that lands meanwhile leaves the
  // run alone -- it would otherwise be saved again with no place in the history, and never pruned.
  it("keeps a run that is being retried when the history is cleared", async () => {
    const { gadget, env, stored } = await open();
    env.SLACK.postMessage.mockRejectedValueOnce(new Error("Slack is down"));
    await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));
    const failed = await gadget.run();

    const retry = gadget.retryRun(failed.id, 0);
    await gadget.clearRuns();
    expect((await retry).status).toBe("succeeded");
    expect((await gadget.listRuns()).map((run) => run.id)).toEqual([failed.id]);
    expect(stored.get("runs")).toEqual([failed.id]);
  });

  // The decision landed first, so it stands; the run then stops before its next step.
  it("stops a run after the approval it was deciding when cancelled at the same moment", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(chain(
      start(),
      { id: "gate", kind: "approval" },
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } },
    ));
    const waiting = await gadget.run();

    const decided = gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) });
    await gadget.cancelRun(waiting.id);
    const run = await decided;
    expect(run.status).toBe("cancelled");
    expect(run.steps.gate.status).toBe("succeeded");
    expect(run.steps).not.toHaveProperty("post");
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();
  });

  // A retry opens a run again, so it needs the room a new run needs.
  it("refuses to retry a run when as many runs are open as may be", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain({ id: "hook", kind: "event" }, { id: "gate", kind: "approval" }));
    const [first] = await startRuns(gadget, 20, "hook");
    await gadget.cancelRun(first.id);
    await startRuns(gadget, 1, "hook");

    await expect(gadget.retryRun(first.id, 0)).rejects.toThrow(/20 runs are in progress or waiting/);
    expect((await gadget.listRuns()).find((run) => run.id === first.id)).toMatchObject({ status: "cancelled" });

    const [other] = (await gadget.listRuns()).filter((run) => run.status === "waiting");
    await gadget.cancelRun(other.id);
    expect(await gadget.retryRun(first.id, 0)).toMatchObject({ status: "waiting" });
  });

  // A step is refused for want of room before it starts, not after: one that had made its record
  // and then failed would make a second on the retry.
  it("does not repeat a connection's action when the run has no room left for its answer", async () => {
    const { gadget, env } = await open();
    const sets = Array.from({ length: 14 }, (_, n): NodeInput => ({ id: `copy${n}`, kind: "set", config: { value: '"{{trigger.text}}"' } }));
    await gadget.setWorkflow(chain(
      start(),
      ...sets,
      { id: "record", kind: "call", title: "Make a record", config: { binding: "SLACK", method: "postMessage", args: '["new"]' } },
    ));
    // Each step hands on 250,000 characters of JSON: fifteen of them leave less than one more may need.
    const run = await gadget.run({ input: { text: "x".repeat(250_000 - 11 - 2) } });
    expect(Object.values(run.steps).filter((step) => step.status === "succeeded")).toHaveLength(15);
    expect(run.steps.copy13).toMatchObject({ status: "succeeded", size: 250_000 - 11 });
    expect(run.steps.record).toMatchObject({ status: "failed", error: expect.stringMatching(/was not started/) });
    expect(run.error).toMatch(/^Make a record: The steps before this one have handed on nearly all a run may keep \(4 MB between them\)/);
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();

    const retried = await gadget.retryRun(run.id, 0);
    expect(retried.steps.record.status).toBe("failed");
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();
    // What the run kept still fits one reply's worth.
    const detail = await gadget.getRun(run.id);
    expect(JSON.stringify(detail.outputs).length).toBeLessThan(4_000_000);
  });

  // A succeeded run in an unchanged workflow has nothing to run again: that would be a new run.
  it("refuses to retry a run that succeeded when nothing in it would run again", async () => {
    const { gadget } = await open();
    const run = await gadget.run();

    await expect(gadget.retryRun(run.id, 0)).rejects.toThrow(/Nothing in this run would run again: it succeeded.*Pass the step to run again from as `from`/);
  });

  it("refuses to retry a run still going", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start(), { id: "gate", kind: "approval" }));
    const waiting = await gadget.run();

    await expect(gadget.retryRun(waiting.id, 0)).rejects.toThrow(/Only a finished run can be retried, and this one is still going/);
  });
});

/* ── Restart ────────────────────────────────────────────────────────────── */

describe("after a restart", () => {
  // A run stored as running lost the call driving it: the new object fails it where it stood, so
  // a retry can carry it on, rather than leaving it running forever.
  it("fails a run that was running, at the step it was on", async () => {
    const first = await open();
    const held = Promise.withResolvers<{ ok: boolean; args: unknown[] }>();
    first.env.SLACK.postMessage.mockImplementationOnce(() => held.promise);
    await first.gadget.setWorkflow(chain(start(), { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));
    const running = first.gadget.run();
    await vi.waitFor(() => expect(first.env.SLACK.postMessage).toHaveBeenCalled());

    const second = await open({ stored: first.stored });
    const [run] = await second.gadget.listRuns();
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/The run was interrupted before this step finished/);
    expect(run.steps.post).toMatchObject({ status: "failed", error: expect.stringMatching(/interrupted/) });
    expect(second.stored.get(`run:${run.id}`)).toEqual(run);

    held.resolve({ ok: true, args: [] });
    await running;
  });

  // A waiting run has nothing driving it to lose: it is still waiting, and can still be decided.
  // The object may stop between any two writes. Whichever was its last, what a restart finds
  // must hold together: a step's output is stored exactly when the step is stored as having
  // handed one on. An output without that state would have its step run (or its approval asked)
  // a second time; the state without the output would leave the next step reading nothing.
  it("finds a step's output exactly when it finds the step finished, whichever write was the last", async () => {
    const first = await open();
    const snapshots: Map<string, unknown>[] = [];
    first.storage.afterPut = () => snapshots.push(structuredClone(first.stored));
    await first.gadget.setWorkflow(approvalFlow());
    const run = await first.gadget.run();
    await first.gadget.decide(run.id, "gate", { approved: true, attempt: attemptOf(run) });
    expect((await first.gadget.listRuns())[0].status).toBe("succeeded");

    let sawWaiting = false, sawAnswered = false;
    for (const stored of snapshots) {
      const kept = stored.get(`run:${run.id}`) as Run | undefined;
      const outputs = Array.from(stored.keys()).filter((key) => key.startsWith("out:")).map((key) => key.split(":")[2]).toSorted();
      const handedOn = Object.keys(kept?.steps ?? {}).filter((id) => kept!.steps[id].status === "succeeded").toSorted();
      expect(outputs).toEqual(handedOn);
      if (!kept) continue;

      const { gadget } = await open({ stored });
      const [found] = await gadget.listRuns();
      if (kept.steps.gate?.status === "waiting") {
        // Still to be answered, and answerable: once.
        sawWaiting = true;
        expect(found.steps.gate.status).toBe("waiting");
        expect((await gadget.decide(run.id, "gate", { approved: false, attempt: attemptOf(found) })).steps.drop.status).toBe("succeeded");
      } else if (kept.steps.gate?.status === "succeeded") {
        // Answered: the answer is there to read, and cannot be given again.
        sawAnswered = true;
        expect((await gadget.getRun(run.id)).outputs.gate).toEqual({ approved: true, comment: "" });
        await expect(gadget.decide(run.id, "gate", { approved: false, attempt: attemptOf(run) })).rejects.toThrow(/not waiting for an approval/);
      }
    }
    expect(sawWaiting && sawAnswered).toBe(true);
  });

  it("keeps a waiting run waiting, and lets it be decided", async () => {
    const first = await open();
    await first.gadget.setWorkflow(chain(start(), { id: "gate", kind: "approval" }, { id: "after", kind: "set", config: { value: '"done"' } }));
    const waiting = await first.gadget.run();

    const second = await open({ stored: first.stored });
    expect((await second.gadget.listRuns())[0]).toMatchObject({ id: waiting.id, status: "waiting" });
    const run = await second.gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) });
    expect(run.status).toBe("succeeded");
    expect((await second.gadget.getRun(run.id)).outputs.after).toBe("done");
  });

  // The completion stub is persistent: restored from its params by the new object, it still
  // resumes the run waiting on that agent.
  it("resumes a run waiting on an agent through a re-created completion stub", async () => {
    const first = await open();
    await first.gadget.setWorkflow(chain(start(), { id: "research", kind: "agent", config: { binding: "AGENTS", prompt: "Look" } }));
    const waiting = await first.gadget.run();

    const second = await open({ stored: first.stored });
    const done = await stubFrom<CompletionStub>(second.gadget, first.restored[0]);
    await done.complete("found it");
    expect((await second.gadget.listRuns())[0]).toMatchObject({ id: waiting.id, status: "succeeded" });
    expect((await second.gadget.getRun(waiting.id)).outputs.research).toBe("found it");
  });
});

/* ── History ────────────────────────────────────────────────────────────── */

// Storage as an object that stopped part-way through deleting leaves it.
const noDeleting: StorageFailure = (op) => {
  if (op === "delete") throw new Error("The object stopped.");
};

describe("clearing the history", () => {
  // Clearing forgets finished runs, everything stored for them, and tells the editors; a run still
  // waiting is not history yet and stays, with what it stored.
  it("removes finished runs and their storage, but keeps a waiting run", async () => {
    const { gadget, stored } = await open();
    await gadget.setWorkflow({
      nodes: [
        { id: "start", kind: "manual", x: 0, y: 0 },
        { id: "done", kind: "set", x: 336, y: 0 },
        { id: "hook", kind: "event", x: 0, y: 200 },
        { id: "gate", kind: "approval", x: 336, y: 200 },
      ],
      edges: [{ from: "start", to: "done" }, { from: "hook", to: "gate" }],
    });
    const finished = await gadget.run({ trigger: "start" });
    const waiting = await gadget.run({ trigger: "hook", input: { ok: 1 } });
    const { callback, events } = subscriber();
    await gadget.subscribe(callback);

    await gadget.clearRuns();
    expect((await gadget.listRuns()).map((run) => run.id)).toEqual([waiting.id]);
    expect(stored.get("runs")).toEqual([waiting.id]);
    expect(Array.from(stored.keys()).filter((key) => key.includes(finished.id))).toEqual([]);
    expect(Array.from(stored.keys()).filter((key) => key.includes(waiting.id)).toSorted()).toEqual(
      [`out:${waiting.id}:hook`, `run:${waiting.id}`, `rungraph:${waiting.id}`],
    );
    expect(events).toEqual([{ type: "runsRemoved", ids: [finished.id], seq: expect.any(Number) }]);
    expect(stored.has("purge")).toBe(false);
  });

  // The history stops listing a run before its records are deleted, a batch at a time. Stopped
  // part-way, nothing would lead back to what was left, were the ids not noted until it is done.
  it("finishes deleting a cleared run's records after a restart part-way through", async () => {
    const { gadget, stored, storage } = await open();
    await gadget.setWorkflow(chain(start(), { id: "a", kind: "set" }, { id: "b", kind: "set" }));
    const run = await gadget.run();
    const mine = () => Array.from(stored.keys()).filter((key) => key.includes(run.id));
    expect(mine().length).toBeGreaterThan(3);

    storage.fail = noDeleting;
    await expect(gadget.clearRuns()).rejects.toThrow(/stopped/);
    expect(stored.get("runs")).toEqual([]);
    expect(stored.get("purge")).toEqual([run.id]);
    expect(mine().length).toBeGreaterThan(3);

    const restarted = await open({ stored });
    expect(await restarted.gadget.listRuns()).toEqual([]);
    expect(mine()).toEqual([]);
    expect(stored.has("purge")).toBe(false);
  });

  // The history is read before anything is deleted, and whether or not the deleting works: an
  // object that started with an empty history would write it over the kept one with its next run.
  it("keeps a waiting run within reach when deleting cleared runs fails again at the restart", async () => {
    const { gadget, stored, storage } = await open();
    await gadget.setWorkflow({
      nodes: [
        { id: "start", kind: "manual", x: 0, y: 0 },
        { id: "done", kind: "set", x: 336, y: 0 },
        { id: "hook", kind: "event", x: 0, y: 200 },
        { id: "gate", kind: "approval", x: 336, y: 200 },
        { id: "after", kind: "set", x: 672, y: 200, config: { value: '"approved"' } },
      ],
      edges: [{ from: "start", to: "done" }, { from: "hook", to: "gate" }, { from: "gate", to: "after", port: "approved" }],
    });
    const finished = await gadget.run({ trigger: "start" });
    const waiting = await gadget.run({ trigger: "hook", input: { ok: 1 } });
    storage.fail = noDeleting;
    await expect(gadget.clearRuns()).rejects.toThrow(/stopped/);

    // The restart finds the purge still failing.
    const second = await open({ stored, fail: noDeleting });
    expect((await second.gadget.listRuns()).map((run) => run.id)).toEqual([waiting.id]);
    const next = await second.gadget.run({ trigger: "start" });
    expect(stored.get("runs")).toEqual([next.id, waiting.id]);
    expect(stored.get("purge")).toEqual([finished.id]);

    // And the one after that finishes it, with the approval still there to decide.
    const third = await open({ stored });
    expect((await third.gadget.listRuns()).map((run) => run.id)).toEqual([next.id, waiting.id]);
    expect(Array.from(stored.keys()).filter((key) => key.includes(finished.id))).toEqual([]);
    expect(stored.has("purge")).toBe(false);
    const decided = await third.gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) });
    expect(decided.status).toBe("succeeded");
    expect((await third.gadget.getRun(waiting.id)).outputs.after).toBe("approved");
  });

  // Without the history there is nothing safe to do: the start fails, for the runtime to try again.
  it("does not start serving when the history cannot be read", async () => {
    const { gadget, stored } = await open();
    await gadget.setWorkflow(approvalFlow());
    const waiting = await gadget.run();
    const unreadable = harness({
      stored,
      fail: (op, keys) => {
        if (op === "get" && keys.includes("runs")) throw new Error("Storage is unavailable.");
      },
    });
    await expect(unreadable.ready).rejects.toThrow(/unavailable/);
    expect(stored.get("runs")).toEqual([waiting.id]);
  });
});

/* ── Schedules and triggers ─────────────────────────────────────────────── */

describe("schedule triggers", () => {
  // An interval cadence registers with every(), in milliseconds, and hands over a persistent
  // callback naming this trigger and this registration.
  it("registers an interval with every()", async () => {
    const { gadget, env, restored, released } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval", everyMinutes: 15 }));

    const state = await gadget.registerSchedule("tick");
    expect(state).toEqual({ scheduleId: "sched-1", label: expect.stringMatching(/^[A-Z2-9]{4}$/), superseded: [], current: true, registeredAt: expect.any(Number) });
    expect(env.SCHEDULER.every).toHaveBeenCalledWith(15 * 60_000, expect.anything(), {
      title: `${state.label} · Tick`,
      description: `Registration ${state.label} of the trigger "tick", every 15 minutes. Starts a run of this workflow.`,
    });
    expect(restored).toEqual([{ type: "trigger", node: "tick", key: expect.any(String) }]);
    // Its own stub is let go once the connection has taken one of its own.
    expect(released).toEqual(restored);
  });

  // Every registration of a trigger makes a hook in the Connections tab, and only the latest
  // starts runs. Each hook carries its registration's mark and its trigger's name, and the gadget
  // says which registration stands and which it took the place of: the hook to turn on and the
  // hooks to delete can be told from each other, and from another trigger's of the same title.
  it("marks each registration's hook, and says which registration stands and which it replaced", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval", everyMinutes: 15 }));
    const schedules = async () => ((await gadget.describe()) as { schedules: Record<string, unknown> }).schedules;
    expect(await schedules()).toEqual({});

    const first = await gadget.registerSchedule("tick");
    await gadget.updateNode("tick", { config: { everyMinutes: 30 } });
    expect(await schedules()).toEqual({ tick: { ...first, current: false } });
    const second = await gadget.registerSchedule("tick");
    expect(second.label).not.toBe(first.label);
    expect(env.SCHEDULER.every.mock.calls.map(([, , options]) => options)).toEqual([
      { title: `${first.label} · Tick`, description: expect.stringContaining(`Registration ${first.label} of the trigger "tick", every 15 minutes.`) },
      { title: `${second.label} · Tick`, description: expect.stringContaining(`Registration ${second.label} of the trigger "tick", every 30 minutes.`) },
    ]);
    expect(second.superseded).toEqual([first.label]);
    expect(await schedules()).toEqual({ tick: second });

    // A calendar cadence says when, and where.
    await gadget.updateNode("tick", { config: { cadence: "weekly", days: "MO,FR", hour: 7, minute: 5, timeZone: "Europe/Paris" } });
    const third = await gadget.registerSchedule("tick");
    expect(env.SCHEDULER.calendarAt.mock.calls[0][2]).toMatchObject({ description: expect.stringContaining(`Registration ${third.label} of the trigger "tick", MO, FR at 07:05 Europe/Paris.`) });
    expect(third.superseded).toEqual([second.label, first.label]);

    // Another schedule of the same title and timetable is another trigger's: its hook says so,
    // and is among nobody's to delete.
    await gadget.addNode({ id: "tock", kind: "schedule", title: "Tick", config: { cadence: "weekly", days: "MO,FR", hour: 7, minute: 5, timeZone: "Europe/Paris" } });
    const other = await gadget.registerSchedule("tock");
    expect(env.SCHEDULER.calendarAt.mock.calls[1][2]).toEqual({
      title: `${other.label} · Tick`,
      description: `Registration ${other.label} of the trigger "tock", MO, FR at 07:05 Europe/Paris. Starts a run of this workflow.`,
    });
    expect(other.superseded).toEqual([]);
    const again = await gadget.registerSchedule("tick");
    expect(again.superseded).toEqual([third.label, second.label, first.label]);
    expect((await schedules()).tock).toEqual(other);
  });

  // An edit that gives a setting more text than one may hold is refused whole: nothing of it is
  // saved, cut short or otherwise.
  // So is a rename that would write a longer name into a setting with no room for it.
  it("refuses a rename that would make a setting too long, and renames nothing", async () => {
    const { gadget } = await open();
    const prompt = `${"x".repeat(19_990)}{{ pick }}`;
    await gadget.setWorkflow(chain(start(), { id: "pick", kind: "set", title: "Pick" }, { id: "ask", kind: "ai", title: "Ask", config: { prompt } }));
    await expect(gadget.updateNode("pick", { id: "picked_out" })).rejects.toThrow(/Renaming "pick" to "picked_out" would make Prompt of "ask" too long: a setting may hold 20,000 characters, and it would be 20,006\. Nothing was changed\./);
    const { nodes, edges } = await gadget.getWorkflow();
    expect(nodes.map((node) => node.id)).toEqual(["start", "pick", "ask"]);
    expect(nodes[2].config.prompt).toBe(prompt);
    expect(edges.map((edge) => `${edge.from}>${edge.to}`)).toEqual(["start>pick", "pick>ask"]);
    // And the step can still be edited.
    await gadget.updateNode("ask", { config: { system: "Be brief." } });
  });

  it("refuses a setting that is too long, and keeps what was saved", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", title: "Post", config: { binding: "SLACK", method: "postMessage", args: '["short"]' } }));
    const long = JSON.stringify(["x".repeat(20_000)]);
    await expect(gadget.updateNode("post", { title: "Changed", config: { args: long } })).rejects.toThrow(/Arguments is too long: a setting may hold 20,000 characters, and this is 20,004\. It was not saved\./);
    await expect(gadget.addNode({ kind: "ai", config: { prompt: "y".repeat(20_001) } })).rejects.toThrow(/Prompt is too long/);
    const { nodes } = await gadget.getWorkflow();
    expect(nodes.map((node) => node.id)).toEqual(["start", "post"]);
    expect(nodes[1]).toMatchObject({ title: "Post", config: { args: '["short"]' } });
  });

  // A calendar cadence registers with calendarAt(), with the rule built from the trigger's settings.
  it("registers a daily or weekly cadence with calendarAt()", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "daily", hour: 7, minute: 30, timeZone: "Europe/Paris" }));
    await gadget.registerSchedule("tick");
    await gadget.updateNode("tick", { config: { cadence: "weekly", days: "FR,MO" } });
    expect(await gadget.registerSchedule("tick")).toMatchObject({ scheduleId: "sched-2", current: true });

    expect(env.SCHEDULER.calendarAt.mock.calls.map(([rule]) => rule)).toEqual([
      { timeZone: "Europe/Paris", freq: "daily", hour: 7, minute: 30 },
      { timeZone: "Europe/Paris", freq: "weekly", byDay: ["MO", "FR"], hour: 7, minute: 30 },
    ]);
  });

  // A calendar cadence needs a time zone, and a weekly one a day: refused before anything is stored.
  it("refuses a calendar cadence with no time zone or no day", async () => {
    const { gadget, stored } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "daily" }));
    await expect(gadget.registerSchedule("tick")).rejects.toThrow(/Set the trigger's time zone first/);
    await gadget.updateNode("tick", { config: { cadence: "weekly", timeZone: "UTC", days: "" } });
    await expect(gadget.registerSchedule("tick")).rejects.toThrow(/Pick at least one day/);
    expect(stored.has("hooks")).toBe(false);
  });

  it("refuses to register a node that is not a schedule trigger", async () => {
    const { gadget } = await open();
    await expect(gadget.registerSchedule("start")).rejects.toThrow(/There is no schedule trigger named "start"/);
  });

  // The editor shows a registration as out of date once the settings it was made from change; a
  // change to anything else (the title) leaves it current.
  it("reports a registration as no longer current once the cadence changes", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval", everyMinutes: 15 }));
    await gadget.registerSchedule("tick");
    const { callback, events } = subscriber();
    expect((await gadget.subscribe(callback)).schedules.tick).toMatchObject({ scheduleId: "sched-1", current: true });

    await gadget.updateNode("tick", { title: "Renamed" });
    expect(events.filter((event) => event.type === "surroundings")).toEqual([]);

    await gadget.updateNode("tick", { config: { everyMinutes: 30 } });
    expect(events).toContainEqual({ type: "surroundings", seq: expect.any(Number), surroundings: expect.objectContaining({ schedules: { tick: expect.objectContaining({ current: false }) } }) });
    expect((await gadget.subscribe(subscriber().callback)).schedules.tick.current).toBe(false);
  });

  // The registered callback's onSchedule starts a run whose trigger output is the firing itself.
  it("starts a run from a firing, with the firing as {{trigger}}", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval" }));
    await gadget.registerSchedule("tick");
    const callback = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;

    const firing = { scheduleId: "sched-1", runId: "f1", scheduledTime: 1 };
    await callback.onSchedule(firing);
    const [run] = await gadget.listRuns();
    expect(run).toMatchObject({ trigger: "tick", status: "succeeded" });
    expect((await gadget.getRun(run.id)).outputs).toEqual({ tick: firing, seen: "f1" });
  });

  // The scheduler may deliver a firing more than once; it runs once, even delivered together.
  it("runs a firing delivered twice once", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval" }));
    await gadget.registerSchedule("tick");
    const callback = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;

    const firing = { scheduleId: "sched-1", runId: "f1" };
    await Promise.all([callback.onSchedule(firing), callback.onSchedule(firing)]);
    await callback.onSchedule(firing);
    expect(await gadget.listRuns()).toHaveLength(1);

    await callback.onSchedule({ scheduleId: "sched-1", runId: "f2" });
    expect(await gadget.listRuns()).toHaveLength(2);
  });

  // A hook registered before the trigger was registered again keeps firing at the old times until
  // deleted; only the current registration starts runs.
  it("ignores a firing from an earlier registration", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval" }));
    await gadget.registerSchedule("tick");
    await gadget.registerSchedule("tick");
    const [stale, current] = env.SCHEDULER.every.mock.calls.map((call) => call[1] as TriggerStub);

    await stale.onSchedule({ scheduleId: "old", runId: "f1" });
    expect(await gadget.listRuns()).toEqual([]);
    await current.onSchedule({ scheduleId: "new", runId: "f1" });
    expect(await gadget.listRuns()).toHaveLength(1);
  });

  // A firing is marked as delivered in the write that first keeps its run. Marked sooner, a firing
  // the workflow had no room for would be lost: delivered again, it would read as done already.
  it("refuses a firing it has no room to run, and runs it when delivered again", async () => {
    const { gadget, env, stored, puts } = await open();
    await gadget.setWorkflow({
      nodes: [
        { id: "tick", kind: "schedule", x: 0, y: 0, config: { cadence: "interval" } },
        { id: "hook", kind: "event", x: 0, y: 200 },
        { id: "gate", kind: "approval", x: 336, y: 200 },
      ],
      edges: [{ from: "hook", to: "gate" }],
    });
    await gadget.registerSchedule("tick");
    const callback = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;
    const [waiting] = await startRuns(gadget, 20, "hook");

    const firing = { scheduleId: "sched-1", runId: "f1" };
    await expect(callback.onSchedule(firing)).rejects.toThrow(/20 runs are in progress or waiting/);
    expect(await gadget.listRuns()).toHaveLength(20);
    expect(firingsIn(stored)).toEqual([]);

    await gadget.cancelRun(waiting.id);
    await callback.onSchedule(firing);
    const [run] = await gadget.listRuns();
    expect(run).toMatchObject({ trigger: "tick", status: "succeeded" });
    expect(firingsIn(stored)).toEqual(["sched-1:f1"]);
    // One write: the firing's mark, the run, its place in the history, its graph and its input.
    const marked = puts.filter((keys) => keys.some(isFirings));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toEqual(expect.arrayContaining(["runs", `run:${run.id}`, `rungraph:${run.id}`, `out:${run.id}:tick`]));

    await callback.onSchedule(firing);
    expect(await gadget.listRuns()).toHaveLength(21);
  });

  // A run storage would not keep was never started: nothing of it is left, and a firing is not
  // marked, so the delivery fails and comes again.
  it("starts nothing, and marks no firing, when the run cannot be kept", async () => {
    const { gadget, env, stored, storage } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval" }));
    await gadget.registerSchedule("tick");
    const callback = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;
    const firing = { scheduleId: "sched-1", runId: "f1" };

    storage.fail = (op, keys) => {
      if (op === "put" && keys.some((key) => key.startsWith("run:"))) throw new Error("Storage is unavailable.");
    };
    await expect(callback.onSchedule(firing)).rejects.toThrow(/could not be kept/);
    expect(await gadget.listRuns()).toEqual([]);
    expect(Array.from(stored.keys()).filter((key) => /^(run|rungraph|out|firings)/.test(key))).toEqual([]);

    storage.fail = undefined;
    await callback.onSchedule(firing);
    expect(await gadget.listRuns()).toEqual([expect.objectContaining({ status: "succeeded" })]);
  });

  // The write that first keeps a run may fail and the next one succeed. Nothing of the run was
  // done, so it is not kept as a failed run that would mark its firing as answered: the delivery
  // fails, and the one that comes again runs the workflow, once.
  it("does not answer a firing with a run that failed to start, though a later write would land", async () => {
    const { gadget, env, stored, storage } = await open();
    await gadget.setWorkflow(chain(
      { id: "tick", kind: "schedule", title: "Tick", config: { binding: "SCHEDULER", cadence: "interval" } },
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: '["{{trigger.runId}}"]' } },
    ));
    await gadget.registerSchedule("tick");
    const callback = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;
    const firing = { scheduleId: "sched-1", runId: "f1" };
    const { callback: listener, events } = subscriber();
    await gadget.subscribe(listener);

    let failures = 0;
    storage.fail = (op, keys) => {
      if (op === "put" && keys.some((key) => key.startsWith("run:")) && failures++ === 0) throw new Error("Storage is unavailable.");
    };
    await expect(callback.onSchedule(firing)).rejects.toThrow(/could not be kept/);
    expect(failures).toBe(1);
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();
    expect(await gadget.listRuns()).toEqual([]);
    expect(Array.from(stored.keys()).filter((key) => /^(run|rungraph|out|firings)/.test(key))).toEqual([]);
    expect(events.filter((event) => event.type === "run")).toEqual([]);
    // A manual run is refused the same way.
    failures = 0;
    await expect(gadget.run({ trigger: "tick", input: {} })).rejects.toThrow(/could not be kept/);
    expect(await gadget.listRuns()).toEqual([]);

    await callback.onSchedule(firing);
    await callback.onSchedule(firing);
    expect(env.SLACK.postMessage).toHaveBeenCalledTimes(1);
    expect(env.SLACK.postMessage).toHaveBeenCalledWith("f1");
    expect(await gadget.listRuns()).toEqual([expect.objectContaining({ status: "succeeded" })]);
    expect(await (await open({ stored })).gadget.listRuns()).toHaveLength(1);
  });

  // The firings remembered are what storage holds, and a run that was not kept changes neither:
  // remembering one more for a moment must not push the oldest out for good.
  it("still knows every firing it answered after a firing's run could not be kept", async () => {
    const { gadget, env, stored, storage } = await open();
    await gadget.setWorkflow(chain(
      { id: "tick", kind: "schedule", title: "Tick", config: { binding: "SCHEDULER", cadence: "interval" } },
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: '["{{trigger.runId}}"]' } },
    ));
    await gadget.registerSchedule("tick");
    const callback = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;
    for (let n = 1; n <= 1_000; n++) await callback.onSchedule(nthFiring(n));
    expect(firingsIn(stored)).toHaveLength(1_000);
    expect(env.SLACK.postMessage).toHaveBeenCalledTimes(1_000);

    storage.fail = (op, keys) => {
      if (op === "put" && keys.some(isFirings)) throw new Error("Storage is unavailable.");
    };
    await expect(callback.onSchedule(nthFiring(1_001))).rejects.toThrow(/could not be kept/);
    storage.fail = undefined;
    expect(firingsIn(stored)).toHaveLength(1_000);
    // The oldest is delivered again: answered already, as storage says.
    await callback.onSchedule(nthFiring(1));
    expect(env.SLACK.postMessage).toHaveBeenCalledTimes(1_000);

    await callback.onSchedule(nthFiring(1_001));
    expect(env.SLACK.postMessage).toHaveBeenCalledTimes(1_001);
    expect(firingsIn(stored).slice(0, 2)).toEqual(["s:f1001", "s:f1000"]);
  });

  // Two runs kept at the same moment each add their firing to the one list, and a firing
  // delivered again before its run is kept shares the first delivery's outcome.
  it("keeps every firing of runs started together, and answers one delivered again meanwhile as the first", async () => {
    const { gadget, env, stored, storage, restored } = await open();
    await gadget.setWorkflow(chain(
      { id: "tick", kind: "schedule", title: "Tick", config: { binding: "SCHEDULER", cadence: "interval" } },
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: '["{{trigger.runId}}"]' } },
    ));
    await gadget.registerSchedule("tick");
    const callback = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;

    // The first of three started together is not kept.
    let failed = false;
    storage.fail = (op, keys) => {
      if (op === "put" && keys.some(isFirings) && !failed) {
        failed = true;
        throw new Error("Storage is unavailable.");
      }
    };
    const [one, two, three, oneAgain, twoAgain] = await Promise.allSettled([1, 2, 3, 1, 2].map((n) => callback.onSchedule(nthFiring(n))));
    const notKept = { status: "rejected", reason: expect.objectContaining({ message: expect.stringMatching(/could not be kept/) }) };
    expect(one).toMatchObject(notKept);
    expect(oneAgain).toMatchObject(notKept);
    expect([two.status, three.status, twoAgain.status]).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(firingsIn(stored)).toEqual(["s:f3", "s:f2"]);
    expect(env.SLACK.postMessage.mock.calls.map(([id]) => id).toSorted()).toEqual(["f2", "f3"]);

    // After a restart, only the firing whose run was not kept starts a run.
    const restarted = await open({ stored });
    const later = await stubFrom<TriggerStub>(restarted.gadget, restored[0]);
    for (const n of [1, 2, 3]) await later.onSchedule(nthFiring(n));
    expect(restarted.env.SLACK.postMessage.mock.calls.map(([id]) => id)).toEqual(["f1"]);
    expect(firingsIn(stored)).toEqual(["s:f1", "s:f3", "s:f2"]);
  });

  // A hook is the user's leave to start runs from one trigger. A step added later under a removed
  // trigger's name is another trigger, which nobody registered: the old hook must not start it.
  it("ends a trigger's hook when its step is removed, renamed or replaced", async () => {
    const { gadget, env, stored } = await open();
    const fresh = async () => {
      await gadget.setWorkflow(scheduleFlow({ cadence: "interval" }));
      await gadget.registerSchedule("tick");
      return env.SCHEDULER.every.mock.calls.at(-1)![1] as TriggerStub;
    };
    const fires = async (callback: TriggerStub) => {
      const before = (await gadget.listRuns()).length;
      await callback.onSchedule({ scheduleId: "s", runId: `f${Math.random()}` });
      return (await gadget.listRuns()).length > before;
    };
    const tick: NodeInput = { id: "tick", kind: "schedule", config: { cadence: "interval" } };

    // Removed, then a step of the same name added.
    let callback = await fresh();
    expect(await fires(callback)).toBe(true);
    await gadget.removeNode("tick");
    await gadget.addNode(tick);
    await gadget.connectSteps("tick", "seen");
    expect(await fires(callback)).toBe(false);
    expect((await gadget.subscribe(subscriber().callback)).schedules).toEqual({});
    expect(stored.get("hooks")).toEqual({});

    // Removed and added again in one batch.
    callback = await fresh();
    await gadget.applyOps([{ op: "removeNodes", ids: ["tick"] }, { op: "addNode", node: tick }]);
    expect(await fires(callback)).toBe(false);

    // Renamed away, and another step given the name.
    callback = await fresh();
    await gadget.updateNode("tick", { id: "tock" });
    expect(await fires(callback)).toBe(false);
    await gadget.addNode(tick);
    expect(await fires(callback)).toBe(false);

    // The whole workflow replaced by one with a trigger of the same name.
    callback = await fresh();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval" }));
    expect(await fires(callback)).toBe(false);

    // Any other edit leaves the hook as it was.
    callback = await fresh();
    await gadget.updateNode("tick", { title: "Every so often", x: 10 });
    await gadget.addNode({ kind: "set" }, { from: "seen" });
    expect(await fires(callback)).toBe(true);
  });

  // Replacing a workflow with its own copy leaves the same graph and other steps: no revision
  // would tell, were the edit taken for one that changed nothing.
  it("ends every hook when the workflow is replaced by an identical one", async () => {
    const { gadget, env, stored } = await open();
    await gadget.setWorkflow({ nodes: [{ id: "hook", kind: "event", x: 0, y: 0 }] });
    const event = await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("hook"));
    await event.receiveEvent({ n: 1 });
    expect(await gadget.listRuns()).toHaveLength(1);

    const before = await gadget.getWorkflow();
    const { workflow } = await gadget.setWorkflow(before);
    expect({ nodes: workflow.nodes, edges: workflow.edges }).toEqual({ nodes: before.nodes, edges: before.edges });
    expect(workflow.revision).toBe(before.revision + 1);
    expect(workflow.born).toEqual({ hook: workflow.revision });
    expect(stored.get("hooks")).toEqual({});
    await event.receiveEvent({ n: 2 });
    expect(await gadget.listRuns()).toHaveLength(1);

    // A schedule's registration goes the same way, and one still being made is called off.
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval" }));
    await gadget.registerSchedule("tick");
    const answers: ((id: string) => void)[] = [];
    env.SCHEDULER.every.mockImplementationOnce(() => new Promise<string>((resolve) => answers.push(resolve)));
    const registering = gadget.registerSchedule("tick");
    await vi.waitFor(() => expect(env.SCHEDULER.every).toHaveBeenCalledTimes(2));
    await gadget.setWorkflow(await gadget.getWorkflow());
    answers[0]("sched-9");
    await expect(registering).rejects.toThrow(/was removed or renamed while it was being registered/);
    expect(stored.get("hooks")).toEqual({});
    for (const [, callback] of env.SCHEDULER.every.mock.calls) await (callback as TriggerStub).onSchedule({ scheduleId: "s", runId: "f" });
    expect(await gadget.listRuns()).toHaveLength(1);
  });

  // The connection may take a while to make the hook. An edit that takes the trigger away
  // meanwhile calls the registration off, though a step of the same name is there when it lands.
  it("does not keep a registration whose trigger was replaced while the connection answered", async () => {
    const { gadget, env, stored } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval" }));
    const answers: ((id: string) => void)[] = [];
    env.SCHEDULER.every.mockImplementationOnce(() => new Promise<string>((resolve) => answers.push(resolve)));

    const registering = gadget.registerSchedule("tick");
    await vi.waitFor(() => expect(env.SCHEDULER.every).toHaveBeenCalled());
    await gadget.applyOps([{ op: "removeNodes", ids: ["tick"] }, { op: "addNode", node: { id: "tick", kind: "schedule", config: { cadence: "interval" } } }]);
    answers[0]("sched-9");

    await expect(registering).rejects.toThrow(/was removed or renamed while it was being registered/);
    expect(stored.get("hooks") ?? {}).toEqual({});
    const callback = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;
    await callback.onSchedule({ scheduleId: "sched-9", runId: "f1" });
    expect(await gadget.listRuns()).toEqual([]);
  });

  // A trigger registered again while the connection is still answering the first registration:
  // the later one, as the trigger is then set, stands, whichever answer comes last.
  it("keeps the later of two registrations when the earlier one is answered last", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval", everyMinutes: 15 }));
    const answers: ((id: string) => void)[] = [];
    env.SCHEDULER.every.mockImplementationOnce(() => new Promise<string>((resolve) => answers.push(resolve)));

    const earlier = gadget.registerSchedule("tick");
    await vi.waitFor(() => expect(env.SCHEDULER.every).toHaveBeenCalledTimes(1));
    await gadget.updateNode("tick", { config: { everyMinutes: 30 } });
    expect(await gadget.registerSchedule("tick")).toMatchObject({ scheduleId: "sched-1", current: true });
    answers[0]("sched-early");

    await expect(earlier).rejects.toThrow(/registered again while this registration was being made/);
    expect(env.SCHEDULER.every.mock.calls.map((call) => call[0])).toEqual([15 * 60_000, 30 * 60_000]);
    expect((await gadget.subscribe(subscriber().callback)).schedules.tick).toMatchObject({ scheduleId: "sched-1", current: true });
    const [early, late] = env.SCHEDULER.every.mock.calls.map((call) => call[1] as TriggerStub);
    await early.onSchedule(nthFiring(1));
    expect(await gadget.listRuns()).toEqual([]);
    await late.onSchedule(nthFiring(2));
    expect(await gadget.listRuns()).toHaveLength(1);
  });

  // A registration is of the trigger as it was set when asked for. Changed while the connection
  // answered, the trigger is not registered so: the hook just made is for a timetable it no
  // longer has, and the earlier registration, whose hook may be the one turned on, goes on.
  it("keeps the earlier registration when the trigger changed while another was being made", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval", everyMinutes: 15 }));
    await gadget.registerSchedule("tick");
    const answers: ((id: string) => void)[] = [];
    env.SCHEDULER.every.mockImplementationOnce(() => new Promise<string>((resolve) => answers.push(resolve)));

    const registering = gadget.registerSchedule("tick");
    await vi.waitFor(() => expect(env.SCHEDULER.every).toHaveBeenCalledTimes(2));
    await gadget.updateNode("tick", { config: { everyMinutes: 30 } });
    answers[0]("sched-9");
    await expect(registering).rejects.toThrow(/"tick" was changed while it was being registered, so the hook just made \(marked [A-Z2-9]{4}\) starts nothing/);

    const [earlier, refused] = env.SCHEDULER.every.mock.calls.map(([, callback]) => callback as TriggerStub);
    await refused.onSchedule({ scheduleId: "sched-9", runId: "f1" });
    expect(await gadget.listRuns()).toHaveLength(0);
    await earlier.onSchedule({ scheduleId: "sched-1", runId: "f1" });
    expect(await gadget.listRuns()).toHaveLength(1);
  });

  // A mark names one hook: two registrations being made at once do not take the same one, which
  // would have the hook to turn on and a hook to delete called alike.
  it("gives registrations made at the same time different marks", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(scheduleFlow({ cadence: "interval", everyMinutes: 15 }));
    const answers: ((id: string) => void)[] = [];
    env.SCHEDULER.every.mockImplementation(() => new Promise<string>((resolve) => answers.push(resolve)));
    // The same mark drawn twice over, then others.
    let draws = 0;
    const drawn = vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      (array as Uint8Array).fill(draws++ < 2 ? 0 : draws);
      return array;
    });
    try {
      const first = gadget.registerSchedule("tick");
      const second = gadget.registerSchedule("tick");
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[0]("sched-1");
      const kept = await first;
      answers[1]("sched-2");
      const latest = await second;
      expect(kept.label).toBe("AAAA");
      expect(latest.label).not.toBe("AAAA");
      expect(latest.superseded).toEqual(["AAAA"]);
      expect(env.SCHEDULER.every.mock.calls.map(([, , options]) => (options as { title: string }).title)).toEqual(["AAAA · Tick", `${latest.label} · Tick`]);
    } finally {
      drawn.mockRestore();
    }
  });
});

describe("event triggers", () => {
  // A connection may deliver a message or an event more than once, and names it by an id for
  // that. A second run of the same would send the same email, or make the same record, again.
  it("starts one run for a message or an event delivered again under the same id", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({ nodes: [{ id: "hook", kind: "event", x: 0, y: 0 }, { id: "other", kind: "event", x: 0, y: 200 }] });
    const hook = await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("hook"));
    const other = await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("other"));
    const runs = async () => (await gadget.listRuns()).length;
    const twice = async (deliver: () => Promise<void>) => {
      await deliver();
      await deliver();
      return runs();
    };

    // Gmail and Google Chat name a message `info.id`, Outlook `message.id`, GitHub and PagerDuty an event `id`.
    expect(await twice(() => hook.receiveMessage({ info: { id: "m1" }, message: () => {} }))).toBe(1);
    expect(await twice(() => hook.receiveMessage({ message: { id: "o1" } }))).toBe(2);
    expect(await twice(() => hook.receiveEvent({ id: "e1" }))).toBe(3);
    expect(await twice(() => hook.fire({ n: 1 }, "f1"))).toBe(4);

    // Another message is another run, and so is the same id from another kind of hook, or
    // delivered to another trigger.
    await hook.receiveMessage({ info: { id: "m2" } });
    await hook.receiveEvent({ id: "m1" });
    await other.receiveMessage({ info: { id: "m1" } });
    expect(await runs()).toBe(7);

    // What comes with no id starts a run each time it is delivered.
    expect(await twice(() => hook.receiveEmail({ subject: "Hello" }))).toBe(9);
    expect(await twice(() => hook.receiveEvent({ n: 1 }))).toBe(11);
    expect(await twice(() => hook.fire({ n: 1 }))).toBe(13);
  });

  // What a trigger remembers of its deliveries is its own: nothing delivered to another trigger,
  // however much, makes it take a delivery made again for a new one.
  it("knows a delivery again after any number of deliveries to other triggers", async () => {
    const { gadget, env, stored } = await open();
    await gadget.setWorkflow({
      nodes: [
        { id: "mail", kind: "event", x: 0, y: 0 },
        { id: "post", kind: "call", x: 336, y: 0, config: { binding: "SLACK", method: "postMessage", args: '["{{trigger.info.id}}"]' } },
        { id: "busy", kind: "event", x: 0, y: 200 },
        { id: "tick", kind: "schedule", x: 0, y: 400, config: { cadence: "interval" } },
      ],
      edges: [{ from: "mail", to: "post" }],
    });
    await gadget.registerSchedule("tick");
    const tick = env.SCHEDULER.every.mock.calls[0][1] as TriggerStub;
    const mail = await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("mail"));
    const busy = await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("busy"));

    await mail.receiveMessage({ info: { id: "m1" } });
    await tick.onSchedule({ scheduleId: "s", runId: "f1" });
    for (let n = 1; n <= 1_001; n++) await busy.receiveMessage({ info: { id: `b${n}` } });
    await busy.receiveEvent({ id: "m1" });
    await mail.receiveMessage({ info: { id: "m1" } });
    await tick.onSchedule({ scheduleId: "s", runId: "f1" });
    expect(env.SLACK.postMessage.mock.calls).toEqual([["m1"]]);
    expect((await gadget.listRuns()).filter((run) => run.trigger === "tick")).toHaveLength(0);

    // A name too long to keep is not one to know a delivery again by: each such delivery runs.
    const long = "x".repeat(300);
    await mail.receiveMessage({ info: { id: long } });
    await mail.receiveMessage({ info: { id: long } });
    expect(env.SLACK.postMessage).toHaveBeenCalledTimes(3);

    // What was remembered for a trigger goes with its hook.
    const kept = () => Array.from(stored.keys()).filter(isFirings).length;
    expect(kept()).toBe(4);
    await gadget.removeNode("busy");
    expect(kept()).toBe(2);
  });

  // A delivery there was no room to run is not marked as made: delivered again, it runs.
  it("runs a message delivered again after one there was no room to run", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({
      nodes: [{ id: "mail", kind: "event", x: 0, y: 0 }, { id: "hook", kind: "event", x: 0, y: 200 }, { id: "gate", kind: "approval", x: 336, y: 200 }],
      edges: [{ from: "hook", to: "gate" }],
    });
    const mail = await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("mail"));
    const [waiting] = await startRuns(gadget, 20, "hook");
    await expect(mail.receiveMessage({ info: { id: "m1" } })).rejects.toThrow(/20 runs are in progress or waiting/);
    await gadget.cancelRun(waiting.id);
    await mail.receiveMessage({ info: { id: "m1" } });
    await mail.receiveMessage({ info: { id: "m1" } });
    expect((await gadget.listRuns()).filter((run) => run.trigger === "mail")).toHaveLength(1);
  });

  // One trigger answers to every connection's hook method, so it works with whichever is wired.
  it("starts a run for each hook method, with the event as {{trigger}}", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain({ id: "hook", kind: "event" }, { id: "seen", kind: "set", config: { value: '"{{trigger.via}}"' } }));
    const params = await gadget.triggerParams("hook");
    expect(params).toEqual({ type: "trigger", node: "hook", key: expect.any(String) });
    // Asked again, the same: every hook of one trigger is restored from one key.
    expect(await gadget.triggerParams("hook")).toEqual(params);
    const callback = await stubFrom<TriggerStub>(gadget, params);

    await callback.receiveEvent({ via: "event" });
    await callback.receiveEmail({ via: "email" });
    await callback.receiveMessage({ via: "message" });
    await callback.fire({ via: "fire" });

    const runs = await gadget.listRuns();
    expect(runs.map((run) => run.status)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
    const seen = await Promise.all(runs.map(async (run) => (await gadget.getRun(run.id)).outputs.seen));
    expect(seen).toEqual(["fire", "message", "email", "event"]);
  });

  // What a stub is restored from names the trigger as it stood when asked for: without the key,
  // or once the step is gone and another has its name, it starts nothing.
  it("starts nothing from a stub that is not this trigger's own", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain({ id: "hook", kind: "event" }, { id: "seen", kind: "set" }));
    const params = await gadget.triggerParams("hook");

    await (await stubFrom<TriggerStub>(gadget, { type: "trigger", node: "hook" })).fire({});
    await (await stubFrom<TriggerStub>(gadget, { ...params, key: "guessed" })).fire({});
    expect(await gadget.listRuns()).toEqual([]);

    await gadget.removeNode("hook");
    await gadget.addNode({ id: "hook", kind: "event" });
    await gadget.connectSteps("hook", "seen");
    await (await stubFrom<TriggerStub>(gadget, params)).fire({});
    expect(await gadget.listRuns()).toEqual([]);

    await (await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("hook"))).fire({});
    expect(await gadget.listRuns()).toHaveLength(1);
  });

  it("hands out a trigger's parameters only for a manual or event trigger", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({ nodes: [start(), { id: "tick", kind: "schedule" }, { id: "step", kind: "set" }], edges: [] });
    expect(await gadget.triggerParams("start")).toMatchObject({ node: "start" });
    await expect(gadget.triggerParams("tick")).rejects.toThrow(/registered with registerSchedule/);
    await expect(gadget.triggerParams("step")).rejects.toThrow(/There is no trigger named "step"/);
    await expect(gadget.triggerParams("nope")).rejects.toThrow(/There is no trigger named "nope"/);
  });

  // An agent that read the workflow can name the step it read by the revision the step came to
  // be at: what it then asks is refused for another step put under that name meanwhile.
  it("refuses a hook, an update and a removal asked for a step that was replaced since it was read", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({ nodes: [start(), { id: "step", kind: "set", title: "Read" }], edges: [] });
    const read = await gadget.getWorkflow();
    await gadget.applyOps([
      { op: "removeNodes", ids: ["start", "step"] },
      { op: "addNode", node: start() },
      { op: "addNode", node: { id: "step", kind: "set", title: "Theirs" } },
    ]);

    await expect(gadget.triggerParams("start", read.born.start)).rejects.toThrow(/"start" is no longer the step this was asked for/);
    await expect(gadget.updateNode("step", { title: "Mine" }, read.born.step)).rejects.toThrow(/"step" is no longer the step this change was made to/);
    await expect(gadget.removeNode("step", read.born.step)).rejects.toThrow(/"step" is no longer the step this change was made to/);
    const now = await gadget.getWorkflow();
    expect(byId(now.nodes, "step").title).toBe("Theirs");

    expect(await gadget.triggerParams("start", now.born.start)).toMatchObject({ node: "start" });
    expect(byId((await gadget.updateNode("step", { title: "Mine" }, now.born.step)).workflow.nodes, "step").title).toBe("Mine");
    expect((await gadget.removeNode("step", now.born.step)).workflow.nodes.map((node) => node.id)).toEqual(["start"]);
  });

  it("refuses restore parameters it did not hand out", async () => {
    const { gadget } = await open();
    await expect(gadget[restore]({ type: "other" })).rejects.toThrow(/Unknown restore parameters/);
    await expect(gadget[restore]({ type: "agentDone", run: 1, node: "x" })).rejects.toThrow(/Unknown restore parameters/);
  });
});

/* ── Exports ────────────────────────────────────────────────────────────── */

/* ── Problems ───────────────────────────────────────────────────────────── */

describe("problems", () => {
  // The field report: a review step read a list literal the language did not have, and nothing
  // said so until the run reached it. Every edit now answers with what a run would fail on.
  it("answers every edit with the workflow's problems as the edit left it", async () => {
    const { gadget } = await open();
    const added = await gadget.addNode({ id: "review", kind: "approval", config: { show: "{{ qa.variants }}" } }, { from: "start" });
    expect(added.problems).toEqual([{ node: "review", field: "show", problem: 'There is no step named "qa".' }]);

    // One that changes nothing answers with them too.
    const same = await gadget.updateNode("review", { config: { show: "{{ qa.variants }}" } });
    expect(same.workflow.revision).toBe(added.workflow.revision);
    expect(same.problems).toEqual(added.problems);

    const fixed = await gadget.updateNode("review", { config: { show: "{{ get(trigger, 'copy.variants', []) }}" } });
    expect(fixed.problems).toEqual([]);
  });

  it("tells the editor of them on subscribing, and whenever they change", async () => {
    const { gadget } = await open();
    const { callback, events } = subscriber();
    expect((await gadget.subscribe(callback)).problems).toEqual([]);

    await gadget.addNode({ id: "post", kind: "call", config: { binding: "GITHUB", method: "create", args: "[]" } }, { from: "start" });
    const told = events.filter((event): event is Extract<WorkflowEvent, { type: "surroundings" }> => event.type === "surroundings");
    expect(told.at(-1)?.surroundings.problems).toEqual([{ node: "post", field: "binding", problem: expect.stringMatching(/no connection named "GITHUB"/) }]);
    const count = told.length;

    // An edit that leaves them as they were tells nothing new.
    await gadget.updateNode("post", { title: "Post it" });
    expect(events.filter((event) => event.type === "surroundings")).toHaveLength(count);
    await gadget.updateNode("post", { config: { binding: "SLACK" } });
    expect((events.filter((event) => event.type === "surroundings").at(-1) as { surroundings: Surroundings }).surroundings.problems).toEqual([]);
  });

  it("lists them in describe()", async () => {
    const { gadget } = await open();
    await gadget.addNode({ id: "check", kind: "condition" }, { from: "start" });
    expect(((await gadget.describe()) as { problems: unknown[] }).problems).toEqual([{ node: "check", field: "expression", problem: expect.stringMatching(/^The condition is empty/) }]);
  });

  // Ten minutes of paid steps were spent before the run reached the step it failed on.
  it("refuses a run, before anything runs, when a step it is sure to reach is sure to fail", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(chain(
      start(),
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: '["hi"]' } },
      { id: "review", kind: "approval", title: "Review", config: { show: "{{ get(post, 'copy.variants' }}" } },
    ));

    await expect(gadget.run()).rejects.toThrow(/^This run would fail, so nothing was run\. "Review" \(review\), Show the reviewer: .+ Fix it and try again\. This names only what is sure to stop it; describe\(\)\.problems lists every problem\.$/);
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();
    expect(await gadget.listRuns()).toEqual([]);
  });

  // What only may fail is the run's to find: problems lists it all the same.
  it("does not refuse a run for what only may fail", async () => {
    const { gadget } = await open();
    // An arm of an expression the run does not take is never read.
    await gadget.setWorkflow(chain(start(), { id: "pick", kind: "set", config: { value: "{{ true ? 42 : missing }}" } }));
    expect(((await gadget.describe()) as { problems: unknown[] }).problems).toHaveLength(1);
    const lazy = await gadget.run();
    expect(lazy.status).toBe("succeeded");
    expect((await gadget.getRun(lazy.id)).outputs.pick).toBe(42);

    // A step whose failure the workflow carries on from.
    await gadget.setWorkflow(chain(
      start(),
      { id: "post", kind: "call", continueOnError: true, config: { binding: "NOPE", method: "go", args: "[]" } },
      { id: "after", kind: "set", config: { value: "{{ post.error }}" } },
    ));
    expect(await gadget.run()).toMatchObject({ status: "succeeded", steps: { post: { status: "failed", continued: true }, after: { status: "succeeded" } } });

    // A step on a branch the run does not take.
    await gadget.setWorkflow({
      nodes: [
        { ...start(), x: 0, y: 0 },
        { id: "check", kind: "condition", x: 300, y: 0, config: { expression: "true" } },
        { id: "never", kind: "call", x: 600, y: 200, config: { binding: "NOPE", method: "go", args: "[]" } },
      ],
      edges: [{ from: "start", to: "check" }, { from: "check", to: "never", port: "false" }],
    });
    expect(await gadget.run()).toMatchObject({ status: "succeeded", steps: { never: { status: "skipped" } } });
  });

  it("does not refuse a run for a step it does not reach, or for its trigger's own settings", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({
      nodes: [
        { ...start(), x: 0, y: 0 },
        { id: "done", kind: "set", x: 300, y: 0 },
        { id: "loose", kind: "condition", x: 300, y: 200 },
      ],
      edges: [{ from: "start", to: "done" }],
    });
    await gadget.updateNode("start", { config: { input: "{not json" } });
    expect(await gadget.run({ input: { given: true } })).toMatchObject({ status: "succeeded" });
  });

  // A delivery refused would be lost: its run is started, and fails at the step as before.
  it("does not refuse a run a trigger's delivery starts", async () => {
    const { gadget } = await open();
    const run = await delivered(gadget, [{ id: "check", kind: "condition", title: "Check" }]);
    expect(run).toMatchObject({ status: "failed", error: "Check: The condition is empty." });
  });
});

/* ── Checking a step ─────────────────────────────────────────────────────── */

describe("checkStep", () => {
  // How an agent tries a fixed setting on the data a run already paid for.
  it("works out a step's settings as it now stands against what a run kept, running nothing", async () => {
    const { gadget, env, stored } = await open();
    await gadget.setWorkflow(chain(
      start({ topic: "otters" }),
      { id: "qa", kind: "set", config: { value: '{"copy": {"variants": ["a", "b"]}}' } },
      { id: "review", kind: "approval", config: { message: "Ship {{ trigger.topic }}?", show: "{{ qa.copy.missing }}" } },
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: '["{{ review.comment }}"]' } },
    ));
    const run = await gadget.run();
    await gadget.updateNode("review", { config: { show: "{{ get(qa, 'copy.variants', []) }}" } });
    const keys = Array.from(stored.keys());

    expect(await gadget.checkStep("review", run.id)).toEqual({ settings: { message: "Ship otters?", show: ["a", "b"] }, problems: [], stale: [] });
    // A step reads the steps after it as null, as it would were the run carried on from it.
    expect(await gadget.checkStep("post", run.id)).toEqual({ settings: { binding: "SLACK", method: "postMessage", args: [null] }, problems: [], stale: [] });
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();
    expect(Array.from(stored.keys())).toEqual(keys);
  });

  it("reports a setting that cannot be worked out, and leaves it out", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(start(), { id: "shape", kind: "set", config: { value: '{"n": "{{ trigger.n + 1 }}"}' } }));
    const run = await gadget.run({ input: { n: "x" } });
    await gadget.updateNode("shape", { config: { value: '{"n": "{{ trigger.n * 2 }}"}' } });

    expect(await gadget.checkStep("shape", run.id)).toEqual({
      settings: {},
      problems: [{ node: "shape", field: "value", problem: expect.stringMatching(/In n: "\*" needs two numbers/) }],
      stale: [],
    });
  });

  // The reviewer's case: lookup no longer runs before post, so post would not read what it handed
  // on; nor would a step the workflow does not run from the run's trigger.
  it("reads only the steps the workflow as it now is runs before the step", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(chain(
      start({ topic: "otters" }),
      { id: "lookup", kind: "set", config: { value: '{"found": "{{ trigger.topic }}"}' } },
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: '["{{ lookup }}", "{{ trigger.topic }}"]' } },
    ));
    const run = await gadget.run();
    expect(await gadget.checkStep("post", run.id)).toMatchObject({ settings: { args: [{ found: "otters" }, "otters"] }, stale: [] });

    await gadget.disconnectSteps("start", "lookup");
    await gadget.disconnectSteps("lookup", "post");
    await gadget.connectSteps("start", "post");
    expect(await gadget.checkStep("post", run.id)).toEqual({ settings: { binding: "SLACK", method: "postMessage", args: [null, "otters"] }, problems: [], stale: [] });
    expect((await gadget.checkStep("lookup", run.id)).settings).toEqual({ value: { found: "otters" } });
    // lookup is not connected now: nothing runs before it but the trigger, which it reads by `trigger`.
    await gadget.updateNode("lookup", { config: { value: '{"found": "{{ start }}"}' } });
    expect((await gadget.checkStep("lookup", run.id)).settings).toEqual({ value: { found: null } });
  });

  // What a step reads from the run that a retry would run again may differ by the time it runs.
  it("names the steps it reads that a retry would run again", async () => {
    const { gadget } = await open();
    const probe = vi.fn(async (input: unknown) => input);
    CUSTOM_STEPS.probe = { description: "", run: probe };
    try {
      await gadget.setWorkflow(chain(
        start({ topic: "otters" }),
        { id: "a", kind: "set", config: { value: '"A"' } },
        { id: "b", kind: "set", config: { value: '"B"' } },
        { id: "c", kind: "set", config: { value: '"C"' } },
        { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: '["{{ a }}", "{{ c }}", "{{ trigger.topic }}"]' } },
        { id: "code", kind: "code", config: { step: "probe", input: "{}" } },
      ));
      const run = await gadget.run();
      await gadget.updateNode("b", { config: { value: '"B2"' } });

      expect(await gadget.checkStep("post", run.id)).toEqual({ settings: { binding: "SLACK", method: "postMessage", args: ["A", "C", "otters"] }, problems: [], stale: ["c"] });
      // Custom code may read any step before it.
      expect((await gadget.checkStep("code", run.id)).stale).toEqual(["b", "c", "post"]);
    } finally {
      delete CUSTOM_STEPS.probe;
    }
  });

  // The reviewer's case: lookup moves to the condition's other port. The retry keeps the condition,
  // which went the first way, so lookup is skipped and post reads null: so does the check.
  it("reads as null a step the retry would skip past a branch it keeps", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({
      nodes: [
        { ...start(), x: 80, y: 120 },
        { id: "check", kind: "condition", x: 400, y: 120, config: { expression: "true" } },
        { id: "lookup", kind: "set", x: 720, y: 40, config: { value: '{"amount": 5}' } },
        { id: "post", kind: "call", x: 1040, y: 120, config: { binding: "SLACK", method: "postMessage", args: '["{{ lookup.amount * 2 }}"]' } },
      ],
      edges: [{ from: "start", to: "check" }, { from: "check", to: "lookup", port: "true" }, { from: "check", to: "post", port: "true" }, { from: "lookup", to: "post" }],
    });
    const run = await gadget.run();
    expect(run.status).toBe("succeeded");
    expect((await gadget.checkStep("post", run.id)).settings.args).toEqual([10]);

    await gadget.disconnectSteps("check", "lookup", "true");
    await gadget.connectSteps("check", "lookup", "false");
    const check = await gadget.checkStep("post", run.id);
    expect(check.settings).not.toHaveProperty("args");
    expect(check.problems).toEqual([{ node: "post", field: "args", problem: expect.any(String) }]);
    expect(check.stale).toEqual([]);
  });

  it("refuses a step or a run there is not", async () => {
    const { gadget } = await open();
    const run = await gadget.run();
    await expect(gadget.checkStep("__proto__", run.id)).rejects.toThrow(/There is no step named "__proto__"/);
    await expect(gadget.checkStep("start", "nope")).rejects.toThrow(/There is no run "nope"/);
  });
});

/* ── Retrying on the workflow as it stands ──────────────────────────────── */

describe("retrying on the workflow as it now stands", () => {
  // Four paid steps, then a step that fails on its setting: fixed, the same run carries on.
  const paidFlow = () => chain(
    start({ topic: "otters" }),
    { id: "draft", kind: "ai", config: { binding: "MODEL", prompt: "Draft about {{ trigger.topic }}" } },
    { id: "pack", kind: "set", title: "Pack", config: { value: '{"text": "{{ draft }}", "n": "{{ length(draft) }}"}' } },
    { id: "post", kind: "call", title: "Post", config: { binding: "SLACK", method: "postMessage", args: '["{{ pack.text }}"]' } },
  );

  it("carries a failed run on after its failing step is fixed, without running the steps before it again", async () => {
    const { gadget, env, stored } = await open();
    env.SLACK.postMessage.mockRejectedValueOnce(new Error("Wrong channel"));
    await gadget.setWorkflow(paidFlow());
    const failed = await gadget.run();
    expect(failed).toMatchObject({ status: "failed", revision: 2 });
    await gadget.updateNode("post", { config: { args: '["{{ pack.text }}", "#general"]' } });

    const run = await gadget.retryRun(failed.id, 0);
    expect(run).toMatchObject({ id: failed.id, status: "succeeded", retries: 1, revision: 3 });
    expect(env.MODEL.run).toHaveBeenCalledTimes(1);
    expect(env.SLACK.postMessage).toHaveBeenLastCalledWith("answer to Draft about otters", "#general");
    const detail = await gadget.getRun(run.id);
    expect(byId(detail.graph.nodes, "post").config.args).toBe('["{{ pack.text }}", "#general"]');
    expect(stored.get(`rungraph:${run.id}`)).toEqual(detail.graph);
  });

  // The owner's question: iterate in the same run rather than start the workflow over.
  it("runs a changed step and everything after it again in a run that succeeded, dropping their outputs", async () => {
    const { gadget, env, stored } = await open();
    await gadget.setWorkflow(paidFlow());
    const first = await gadget.run();
    expect(first.status).toBe("succeeded");
    await gadget.updateNode("pack", { config: { value: '{"text": "{{ upper(draft) }}"}' } });

    const run = await gadget.retryRun(first.id, 0);
    expect(run).toMatchObject({ status: "succeeded", retries: 1 });
    expect(env.MODEL.run).toHaveBeenCalledTimes(1);
    expect(env.SLACK.postMessage).toHaveBeenLastCalledWith("ANSWER TO DRAFT ABOUT OTTERS");
    expect((await gadget.getRun(run.id)).outputs.pack).toEqual({ text: "ANSWER TO DRAFT ABOUT OTTERS" });
    expect(Array.from(stored.keys()).filter((key) => key.startsWith(`out:${run.id}:`)).toSorted()).toEqual(
      ["draft", "pack", "post", "start"].map((id) => `out:${run.id}:${id}`),
    );
  });

  it("runs again from the step named, with everything after it", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow(paidFlow());
    const first = await gadget.run();

    const run = await gadget.retryRun(first.id, 0, { from: "pack" });
    expect(run).toMatchObject({ status: "succeeded", retries: 1 });
    expect(env.MODEL.run).toHaveBeenCalledTimes(1);
    expect(env.SLACK.postMessage).toHaveBeenCalledTimes(2);
    await expect(gadget.retryRun(first.id, 1, { from: "start" })).rejects.toThrow(/The trigger's output is the run's input/);
    await expect(gadget.retryRun(first.id, 1, { from: "nowhere" })).rejects.toThrow(/There is no step named "nowhere"/);
  });

  it("drops what a removed step handed on, and runs a step added after the kept ones", async () => {
    const { gadget, stored } = await open();
    await gadget.setWorkflow(chain(start(), { id: "a", kind: "set", config: { value: '"A"' } }, { id: "b", kind: "set", config: { value: '"B"' } }));
    const first = await gadget.run();
    await gadget.applyOps([
      { op: "removeNodes", ids: ["b"] },
      { op: "addNode", node: { id: "c", kind: "set", config: { value: '"{{ a }} and C"' } } },
      { op: "addEdge", from: "a", to: "c" },
    ]);

    const run = await gadget.retryRun(first.id, 0);
    expect(Object.keys(run.steps).toSorted()).toEqual(["a", "c", "start"]);
    expect((await gadget.getRun(run.id)).outputs).toEqual({ start: {}, a: "A", c: "A and C" });
    expect(stored.has(`out:${run.id}:b`)).toBe(false);
  });

  it("refuses a retry whose trigger was replaced, or that a step it would run could not use", async () => {
    const { gadget, env } = await open();
    env.SLACK.postMessage.mockRejectedValueOnce(new Error("down"));
    await gadget.setWorkflow(paidFlow());
    const failed = await gadget.run();

    await gadget.updateNode("post", { config: { binding: "NOPE" } });
    await expect(gadget.retryRun(failed.id, 0)).rejects.toThrow(/This retry would fail, so nothing was run\. "Post" \(post\), Connection: This gadget has no connection named "NOPE"/);
    await gadget.setWorkflow(paidFlow());
    await expect(gadget.retryRun(failed.id, 0)).rejects.toThrow(/"start", has since been removed, renamed or replaced/);
    expect((await gadget.listRuns())[0]).toMatchObject({ status: "failed" });
    expect(env.MODEL.run).toHaveBeenCalledTimes(1);
  });

  // The reviewer's case: past an approval the retry keeps, the way the run goes is known, and a
  // step on it sure to fail refuses the retry before the paid step before it runs again.
  it("refuses a retry sure to fail on the way a branch it keeps took", async () => {
    const { gadget, env } = await open();
    await gadget.setWorkflow({
      nodes: [
        { ...start(), x: 80, y: 120 },
        { id: "gate", kind: "approval", title: "Gate", x: 400, y: 120, config: { message: "Go?" } },
        { id: "research", kind: "agent", title: "Research", x: 720, y: 40, config: { binding: "AGENTS", prompt: "Research", wait: false } },
        { id: "post", kind: "call", title: "Post", x: 1040, y: 40, config: { binding: "SLACK", method: "postMessage", args: '"not a list"' } },
        // On the way the run did not take: no reason to refuse it.
        { id: "drop", kind: "call", title: "Drop", x: 720, y: 240, config: { binding: "SLACK", method: "postMessage", args: '"not a list"' } },
      ],
      edges: [{ from: "start", to: "gate" }, { from: "gate", to: "research", port: "approved" }, { from: "research", to: "post" }, { from: "gate", to: "drop", port: "rejected" }],
    });
    const waiting = await gadget.run();
    const failed = await gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) });
    expect(failed.steps.post).toMatchObject({ status: "failed", error: expect.stringMatching(/must be a JSON array/) });
    expect(env.AGENTS.spawn).toHaveBeenCalledTimes(1);

    await expect(gadget.retryRun(failed.id, 0, { from: "research" })).rejects.toThrow(/This retry would fail, so nothing was run\. "Post" \(post\), [^"]*must be a JSON array[^"]*Fix it and try again/);
    expect(env.AGENTS.spawn).toHaveBeenCalledTimes(1);
    // Fixed, the retry runs the agent again, and the step after it.
    await gadget.updateNode("post", { config: { args: "[]" } });
    expect(await gadget.retryRun(failed.id, 0, { from: "research" })).toMatchObject({ status: "succeeded" });
    expect(env.AGENTS.spawn).toHaveBeenCalledTimes(2);
  });

  // Storage may refuse any write of a retry, and the object stop there: whatever it then holds,
  // the run's graph is the one its revision names, holds every step the run lists, and every step
  // it lists as having handed something on has it there.
  it("keeps the run, its graph and its outputs together, whichever write was refused", async () => {
    const setUp = await open();
    await setUp.gadget.setWorkflow(chain(start(), { id: "a", kind: "set", config: { value: '"A"' } }, { id: "b", kind: "set", config: { value: '"B"' } }));
    const run = await setUp.gadget.run();
    const before = (await setUp.gadget.getRun(run.id)).revision;
    await setUp.gadget.applyOps([{ op: "removeNodes", ids: ["b"] }, { op: "addNode", node: { id: "c", kind: "set" } }, { op: "addEdge", from: "a", to: "c" }]);

    for (let refused = 0; ; refused++) {
      const stored = structuredClone(setUp.stored);
      let writes = 0;
      const { gadget, settle } = await open({ stored, fail: (op) => {
        if (op === "put" && writes++ === refused) throw new Error("Storage refused the write.");
      } });
      const retried = await gadget.retryRun(run.id, 0).then(() => true, () => false);
      await settle();

      const kept = stored.get(`run:${run.id}`) as Run;
      const graph = stored.get(`rungraph:${run.id}`) as { nodes: WorkflowNode[] };
      const ids = new Set(graph.nodes.map((node) => node.id));
      expect(ids.has(kept.revision === before ? "b" : "c")).toBe(true);
      expect(Object.keys(kept.steps).every((id) => ids.has(id))).toBe(true);
      for (const [id, step] of Object.entries(kept.steps)) if (step.output !== undefined) expect(stored.has(`out:${run.id}:${id}`)).toBe(true);
      const reopened = await open({ stored });
      expect((await reopened.gadget.getRun(run.id)).outputs.a).toBe("A");
      if (writes <= refused) {
        expect(retried).toBe(true);
        break;
      }
    }
  });

  // Storage refused the write that would keep the retry, and the one that would mark it failed:
  // the run is as it was, and the caller hears why.
  it("leaves the run as it was when storage refuses the retry", async () => {
    const { gadget, storage, stored } = await open();
    await gadget.setWorkflow(chain(start(), { id: "a", kind: "set", config: { value: '"A"' } }));
    const run = await gadget.run();
    const was = await gadget.getRun(run.id);
    await gadget.updateNode("a", { config: { value: '"changed"' } });
    storage.fail = (op, keys) => {
      if (op === "put" && keys.includes(`run:${run.id}`)) throw new Error("Storage refused the write.");
    };

    await expect(gadget.retryRun(run.id, 0)).rejects.toThrow("Storage refused the write.");
    expect((await gadget.listRuns())[0]).toEqual(run);
    expect(await gadget.getRun(run.id)).toEqual(was);
    expect(stored.get(`run:${run.id}`)).toEqual(run);

    storage.fail = undefined;
    expect(await gadget.retryRun(run.id, 0)).toMatchObject({ status: "succeeded", retries: 1 });
    expect((await gadget.getRun(run.id)).outputs.a).toBe("changed");
  });

  // The reviewer's case: b reads a without being connected to it, and goes after it.
  it("runs again a step that reads a changed step it is not connected to", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({
      nodes: [{ ...start(), x: 0, y: 0 }, { id: "a", kind: "set", x: 300, y: 0, config: { value: '"one"' } }, { id: "b", kind: "set", x: 300, y: 200, config: { value: '"{{ a }} seen"' } }],
      edges: [{ from: "start", to: "a" }, { from: "start", to: "b" }],
    });
    const run = await gadget.run();
    await gadget.updateNode("a", { config: { value: '"two"' } });
    await gadget.retryRun(run.id, 0);
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ a: "two", b: "two seen" });
  });

  // The reviewer's case: a step read a step connected to nothing by name, which is since removed.
  it("runs again a step that reads a step since removed, though the retry is from after it", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow({
      nodes: [
        { ...start(), x: 0, y: 0 },
        { id: "a", kind: "set", x: 300, y: 0, config: { value: "\"{{ get(optional, 'foo', 'fallback') }}\"" } },
        { id: "b", kind: "set", x: 600, y: 0 },
        { id: "optional", kind: "set", x: 300, y: 300 },
      ],
      edges: [{ from: "start", to: "a" }, { from: "a", to: "b" }],
    });
    const run = await gadget.run();
    expect((await gadget.getRun(run.id)).outputs.a).toBe("fallback");
    await gadget.removeNode("optional");

    const retried = await gadget.retryRun(run.id, 0, { from: "b" });
    expect(retried.steps.a).toMatchObject({ status: "failed", error: expect.stringMatching(/optional/) });
  });

  it("refuses a retry planned against another revision of the workflow", async () => {
    const { gadget, env } = await open();
    env.SLACK.postMessage.mockRejectedValueOnce(new Error("down"));
    await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));
    const failed = await gadget.run();
    const planned = (await gadget.getWorkflow()).revision;
    await gadget.updateNode("post", { title: "Post it" });

    await expect(gadget.retryRun(failed.id, 0, { revision: planned })).rejects.toThrow("The workflow has changed since this retry was planned: look at what it would run now.");
    expect((await gadget.listRuns())[0]).toEqual(failed);
    expect(await gadget.retryRun(failed.id, 0, { revision: planned + 1 })).toMatchObject({ status: "succeeded", retries: 1 });
  });
});

/* ── Images ─────────────────────────────────────────────────────────────── */

const PNG = "data:image/png;base64," + "iVBORw0KGgo".repeat(10);
const refOf = (dataUrl: string) => "asset:" + createHash("sha256").update(dataUrl).digest("hex").slice(0, 32);
const imageKeys = (stored: Map<string, unknown>) => Array.from(stored.keys()).filter((key) => key.startsWith("image:") || key.startsWith("imagepart:")).toSorted();

describe("images", () => {
  it("keeps an image a step hands on apart, and the output refers to it", async () => {
    const { gadget, env, stored } = await open();
    env.SLACK.postMessage.mockResolvedValueOnce({ ok: true, args: [], cover: PNG } as never);
    await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));

    const run = await gadget.run();
    const { outputs } = await gadget.getRun(run.id);
    expect(outputs.post).toEqual({ ok: true, args: [], cover: refOf(PNG) });
    expect(await gadget.getAsset(refOf(PNG))).toBe(PNG);
    expect(stored.get(`images:${run.id}`)).toEqual([refOf(PNG).slice(6)]);
  });

  // As an MCP tool answers with an image: its data becomes the image's reference.
  it("keeps an MCP image block's image apart", async () => {
    const { gadget, env } = await open();
    const data = "iVBORw0KGgo".repeat(10);
    env.SLACK.postMessage.mockResolvedValueOnce({ content: [{ type: "text", text: "Here" }, { type: "image", data, mimeType: "image/png" }] } as never);
    await gadget.setWorkflow(chain(start(), { id: "make", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));

    const run = await gadget.run();
    const ref = refOf(`data:image/png;base64,${data}`);
    expect((await gadget.getRun(run.id)).outputs.make).toEqual({ content: [{ type: "text", text: "Here" }, { type: "image", mimeType: "image/png", image: ref, data: `${ref}:base64` }] });
    expect(await gadget.getAsset(ref)).toBe(`data:image/png;base64,${data}`);
  });

  // A step that hands a lifted block on as it came leaves it as it is: it is lifted once.
  it("leaves a block lifted already as it is", async () => {
    const { gadget, env } = await open();
    const data = "iVBORw0KGgo".repeat(10);
    env.SLACK.postMessage.mockResolvedValueOnce({ content: [{ type: "image", data, mimeType: "image/png", annotations: { audience: ["user"] } }] } as never);
    await gadget.setWorkflow(chain(
      start(),
      { id: "make", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } },
      { id: "copy", kind: "set", config: { value: '"{{ make.content[0] }}"' } },
    ));

    const run = await gadget.run();
    const ref = refOf(`data:image/png;base64,${data}`);
    const { outputs } = await gadget.getRun(run.id);
    expect(outputs.copy).toEqual({ type: "image", mimeType: "image/png", annotations: { audience: ["user"] }, image: ref, data: `${ref}:base64` });
    expect(outputs.copy).toEqual((outputs.make as { content: unknown[] }).content[0]);
  });

  // An image larger than a step may hand on as text still goes on, kept in parts.
  it("keeps an image larger than an output may be, in parts", async () => {
    const { gadget, stored } = await open();
    const large = "data:image/png;base64," + "A".repeat(300_000);
    await gadget.setWorkflow(chain({ id: "hook", kind: "event" }, { id: "copy", kind: "set", config: { value: "{{ trigger.image }}" } }));
    const callback = await stubFrom<TriggerStub>(gadget, await gadget.triggerParams("hook"));
    await callback.fire({ image: large });

    const [run] = await gadget.listRuns();
    expect(run.status).toBe("succeeded");
    const { outputs } = await gadget.getRun(run.id);
    expect(outputs).toEqual({ hook: { image: refOf(large) }, copy: refOf(large) });
    expect(imageKeys(stored).filter((key) => key.startsWith("imagepart:"))).toHaveLength(8);
    expect(await gadget.getAsset(refOf(large))).toBe(large);
  });

  it("keeps an image an agent completes with, and the run's input's", async () => {
    const { gadget, completions } = await open();
    await gadget.setWorkflow(agentFlow());
    const waiting = await gadget.run({ input: { topic: "otters", photo: PNG } });
    await completions[0].complete({ summary: "Otters", chart: PNG });

    const { outputs } = await gadget.getRun(waiting.id);
    expect(outputs.start).toEqual({ topic: "otters", photo: refOf(PNG) });
    expect(outputs.research).toEqual({ summary: "Otters", chart: refOf(PNG) });
  });

  it("leaves SVG markup as text, and bytes as their length", async () => {
    const { gadget, env, stored } = await open();
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'><rect width='1' height='1'/></svg>";
    env.MODEL.run.mockResolvedValueOnce(svg);
    env.SLACK.postMessage.mockResolvedValueOnce({ bytes: new Uint8Array(4) } as never);
    await gadget.setWorkflow(chain(
      start(),
      { id: "draw", kind: "ai", config: { binding: "MODEL", prompt: "Draw" } },
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } },
    ));
    const run = await gadget.run();
    expect((await gadget.getRun(run.id)).outputs).toMatchObject({ draw: svg, post: { bytes: "[4 bytes]" } });
    expect(imageKeys(stored)).toEqual([]);
  });

  it("fails a step that hands on an image larger than one may be, saying so", async () => {
    const { gadget, env } = await open();
    env.SLACK.postMessage.mockResolvedValueOnce({ cover: "data:image/png;base64," + "A".repeat(8_000_000) } as never);
    await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));
    const run = await gadget.run();
    expect(run.steps.post).toMatchObject({ status: "failed", error: expect.stringMatching(/An image in it is 8,000,022 characters long as a data URL, and one may be 8,000,000/) });
  });

  it("refuses a reference there is no image for", async () => {
    const { gadget } = await open();
    await expect(gadget.getAsset("asset:" + "0".repeat(32))).rejects.toThrow(/There is no image asset:0{32}/);
    await expect(gadget.getAsset("https://example.com/a.png")).rejects.toThrow(/not an image's reference/);
  });

  // An image goes once no kept run refers to it: not while another run still does.
  it("deletes an image once no kept run refers to it", async () => {
    const { gadget, stored } = await open();
    await gadget.setWorkflow({
      nodes: [
        { id: "start", kind: "manual", x: 0, y: 0 },
        { id: "hook", kind: "event", x: 0, y: 200 },
        { id: "gate", kind: "approval", x: 300, y: 200 },
      ],
      edges: [{ from: "hook", to: "gate" }],
    });
    await gadget.run({ trigger: "start", input: { photo: PNG } });
    const waiting = await gadget.run({ trigger: "hook", input: { photo: PNG } });
    expect(imageKeys(stored)).toHaveLength(2);

    await gadget.clearRuns();
    expect(await gadget.getAsset(refOf(PNG))).toBe(PNG);
    await gadget.cancelRun(waiting.id);
    await gadget.clearRuns();
    expect(imageKeys(stored)).toEqual([]);
    expect(Array.from(stored.keys()).filter((key) => key.startsWith("images:"))).toEqual([]);
  });

  it("deletes an image a retry dropped the only output of", async () => {
    const { gadget, env, stored } = await open();
    env.SLACK.postMessage.mockResolvedValueOnce({ cover: PNG } as never);
    await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));
    const run = await gadget.run();
    expect(imageKeys(stored)).toHaveLength(2);

    await gadget.retryRun(run.id, 0, { from: "post" });
    expect(imageKeys(stored)).toEqual([]);
    expect(stored.get(`images:${run.id}`)).toEqual([]);
  });

  // The object stopped part-way through writing an image: what was written is found at the start,
  // and deleted, and an image a kept run refers to stays.
  it("deletes at the start what an image write cut off left", async () => {
    const first = await open();
    await first.gadget.setWorkflow(chain(start()));
    const kept = await first.gadget.run({ input: { photo: PNG } });
    const large = "data:image/png;base64," + "A".repeat(100_000);
    const hash = refOf(large).slice(6);
    // The object stops as the image's parts are written: storage then holds what it holds here.
    let stored = new Map<string, unknown>();
    first.storage.fail = (op, keys) => {
      if (op === "put" && keys.includes(`imagepart:${hash}:0`)) {
        stored = structuredClone(first.stored);
        throw new Error("The object stopped.");
      }
    };
    await expect(first.gadget.run({ input: { photo: large } })).rejects.toThrow("The object stopped.");
    expect(stored.get(`image:${hash}`)).toEqual({ parts: 3, written: false });

    const second = await open({ stored });
    expect(imageKeys(stored)).toEqual([`image:${refOf(PNG).slice(6)}`, `imagepart:${refOf(PNG).slice(6)}:0`]);
    await expect(second.gadget.getAsset(refOf(large))).rejects.toThrow(/There is no image/);
    expect(await second.gadget.getAsset(refOf(PNG))).toBe(PNG);
    expect((await second.gadget.getRun(kept.id)).outputs.start).toEqual({ photo: refOf(PNG) });
  });

  // The reviewer's case: a step's image write failed, and the run carried on; a later step hands
  // on that image's reference. The image is not whole, so the reference is text: not counted, and
  // what the failed write left is deleted.
  it("does not count an image whose write failed, though a later step hands on its reference", async () => {
    const { gadget, env, storage, stored } = await open();
    env.SLACK.postMessage.mockResolvedValueOnce({ cover: PNG } as never);
    await gadget.setWorkflow(chain(
      start(),
      { id: "make", kind: "call", continueOnError: true, config: { binding: "SLACK", method: "postMessage", args: "[]" } },
      { id: "pass", kind: "set", config: { value: JSON.stringify(refOf(PNG)) } },
    ));
    storage.fail = (op, keys) => {
      if (op === "put" && keys.some((key) => key.startsWith("imagepart:"))) throw new Error("Storage refused the write.");
    };
    const run = await gadget.run();
    storage.fail = undefined;

    expect(run.steps.make).toMatchObject({ status: "failed", continued: true, error: "Storage refused the write." });
    expect((await gadget.getRun(run.id)).outputs.pass).toBe(refOf(PNG));
    expect(stored.get(`images:${run.id}`)).toBeUndefined();
    expect(imageKeys(stored)).toEqual([]);
    await expect(gadget.getAsset(refOf(PNG))).rejects.toThrow(/There is no image/);
  });

  // Two runs keep the same image at once, and the write the second waited on fails: the second
  // writes it itself, rather than failing with the first or counting an image that is not there.
  it("writes an image itself when the write of it it waited on failed", async () => {
    const { gadget, storage, stored } = await open();
    await gadget.setWorkflow(chain(start()));
    const held = Promise.withResolvers<void>();
    let gated = false;
    storage.gate = (keys) => {
      if (gated || !keys.some((key) => key.startsWith("imagepart:"))) return;
      gated = true;
      return held.promise;
    };
    const first = gadget.run({ input: { photo: PNG } });
    await vi.waitFor(() => expect(gated).toBe(true));
    const second = gadget.run({ input: { photo: PNG } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    held.reject(new Error("Storage refused the write."));

    await expect(first).rejects.toThrow("Storage refused the write.");
    const run = await second;
    expect(run.status).toBe("succeeded");
    expect(stored.get(`images:${run.id}`)).toEqual([refOf(PNG).slice(6)]);
    expect(await gadget.getAsset(refOf(PNG))).toBe(PNG);
  });

  // A reference to no image is text: it is not counted among the run's images, and an image
  // with that hash kept later is written, not taken to be there.
  it("counts a reference only to an image that is kept", async () => {
    const { gadget, stored } = await open();
    await gadget.setWorkflow(chain(start()));
    const named = await gadget.run({ input: { photo: refOf(PNG) } });
    expect((await gadget.getRun(named.id)).outputs.start).toEqual({ photo: refOf(PNG) });
    expect(stored.get(`images:${named.id}`)).toBeUndefined();
    await expect(gadget.getAsset(refOf(PNG))).rejects.toThrow(/There is no image/);

    const real = await gadget.run({ input: { photo: PNG } });
    expect(await gadget.getAsset(refOf(PNG))).toBe(PNG);
    expect(stored.get(`images:${real.id}`)).toEqual([refOf(PNG).slice(6)]);
  });

  // A run started with a reference copied from another run holds the image from when it finds
  // it kept: that run cleared meanwhile, the image stays, for the new run's write to count.
  it("keeps an image a starting run refers to while the run that kept it is cleared", async () => {
    const { gadget, storage, stored } = await open();
    await gadget.setWorkflow(chain(start()));
    const source = await gadget.run({ input: { photo: PNG } });
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    storage.gate = (keys) => {
      if (!keys.includes("runs") || keys.some((key) => key.includes(source.id))) return;
      storage.gate = undefined;
      reached.resolve();
      return held.promise;
    };
    const copied = gadget.run({ input: { photo: refOf(PNG) } });
    await reached.promise;
    await gadget.clearRuns();
    expect(stored.has(`run:${source.id}`)).toBe(false);
    held.resolve();

    const run = await copied;
    expect(stored.get(`images:${run.id}`)).toEqual([refOf(PNG).slice(6)]);
    expect(await gadget.getAsset(refOf(PNG))).toBe(PNG);
  });

  // The reviewer's case (revision 1): a step hands the run's photo to a connection, which must get
  // the image, not the reference to it. The step's recorded input keeps the reference, and text
  // with a reference inside it, or a reference to no image, stays as it is.
  it("hands a connection the image a reference stands for", async () => {
    const { gadget, env } = await open();
    const none = "asset:" + "0".repeat(32);
    const run = await delivered(gadget, [
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: `["{{ trigger.photo }}", {"also": ["{{ trigger.photo }}"]}, "see {{ trigger.photo }}", "${none}"]` } },
    ], { photo: PNG });

    expect(run.steps.post.status).toBe("succeeded");
    expect(env.SLACK.postMessage).toHaveBeenCalledWith(PNG, { also: [PNG] }, `see ${refOf(PNG)}`, none);
    expect(JSON.parse(run.steps.post.input!).arguments).toEqual([refOf(PNG), { also: [refOf(PNG)] }, `see ${refOf(PNG)}`, none]);
    // What the connection answered with the image in it is kept as the same image.
    expect((await gadget.getRun(run.id)).outputs.post).toEqual({ ok: true, args: [refOf(PNG), { also: [refOf(PNG)] }, `see ${refOf(PNG)}`, none] });
  });

  // The reviewer's case: a step hands out an image only an older run keeps, by its reference, and
  // that run is cleared while the image is read. The image is held through the read.
  it("holds an image it hands out while reading it", async () => {
    const { gadget, env, storage } = await open();
    await gadget.setWorkflow(chain(start()));
    await gadget.run({ input: { photo: PNG } });
    await gadget.setWorkflow(chain(start(), { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: JSON.stringify([refOf(PNG)]) } }));
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    storage.readGate = (keys) => {
      if (!keys.some((key) => key.startsWith("imagepart:"))) return;
      storage.readGate = undefined;
      reached.resolve();
      return held.promise;
    };
    const running = gadget.run();
    await reached.promise;
    await gadget.clearRuns();
    held.resolve();

    expect(await running).toMatchObject({ status: "succeeded" });
    expect(env.SLACK.postMessage).toHaveBeenCalledWith(PNG);
  });

  // An MCP tool's image block, lifted as the step handed it on, goes to the next tool as the block it was.
  it("hands an MCP image block on as the block it was", async () => {
    const { gadget, env } = await open();
    const data = "iVBORw0KGgo".repeat(10);
    env.SLACK.postMessage.mockResolvedValueOnce({ content: [{ type: "image", data, mimeType: "image/png" }] } as never);
    await gadget.setWorkflow(chain(
      start(),
      { id: "make", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } },
      { id: "send", kind: "call", config: { binding: "SLACK", method: "chat.post", args: "[\"{{ make.content[0] }}\"]" } },
    ));

    const run = await gadget.run();
    expect(run.status).toBe("succeeded");
    expect(env.SLACK.chat.post).toHaveBeenCalledWith({ type: "image", mimeType: "image/png", data });
    const ref = refOf(`data:image/png;base64,${data}`);
    expect(JSON.parse(run.steps.send.input!).arguments).toEqual([{ type: "image", mimeType: "image/png", image: ref, data: `${ref}:base64` }]);
  });

  // The reviewer's case (revision 1): a setting written to read a block's `data` hands on the
  // base64 text it did then, though the run keeps the image apart.
  it("hands on a block's base64 text where a setting reads its data", async () => {
    const { gadget, env } = await open();
    const data = "iVBORw0KGgo".repeat(10);
    env.SLACK.postMessage.mockResolvedValueOnce({ content: [{ type: "image", data, mimeType: "image/png" }] } as never);
    await gadget.setWorkflow(chain(
      start(),
      { id: "generate", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } },
      { id: "send", kind: "call", config: { binding: "SLACK", method: "chat.post", args: '["{{ generate.content[0].data }}", "{{ generate.content[0].image }}"]' } },
    ));

    const run = await gadget.run();
    expect(run.status).toBe("succeeded");
    expect(env.SLACK.chat.post).toHaveBeenCalledWith(data, `data:image/png;base64,${data}`);
    const ref = refOf(`data:image/png;base64,${data}`);
    expect(JSON.parse(run.steps.send.input!).arguments).toEqual([`${ref}:base64`, ref]);
  });

  it("hands a custom step the images its input refers to", async () => {
    const { gadget } = await open();
    const probe = vi.fn(async (input: unknown) => ({ got: input }));
    CUSTOM_STEPS.probe = { description: "", run: probe };
    try {
      const run = await delivered(gadget, [{ id: "code", kind: "code", config: { step: "probe", input: '{"photo": "{{ trigger.photo }}"}' } }], { photo: PNG });
      expect(run.steps.code.status).toBe("succeeded");
      expect(probe.mock.calls[0][0]).toEqual({ photo: PNG });
      expect(JSON.parse(run.steps.code.input!)).toEqual({ photo: refOf(PNG) });
    } finally {
      delete CUSTOM_STEPS.probe;
    }
  });

  // As lifting bounds what one step hands on, so handing out does: here 33 copies of a 1 MB image.
  it("fails a step that would hand out more of images than one may, before it calls anything", async () => {
    const { gadget, env } = await open();
    const large = "data:image/png;base64," + "A".repeat(1_000_000 - 22);
    const run = await delivered(gadget, [
      { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: JSON.stringify(Array.from({ length: 33 }, () => "{{ trigger.photo }}")) } },
    ], { photo: large });

    expect(run.steps.post).toMatchObject({ status: "failed", error: expect.stringMatching(/The images it would hand on come to more than 32,000,000 characters between them/) });
    expect(env.SLACK.postMessage).not.toHaveBeenCalled();
  });

  // A run that refers to an image only by its base64 reference keeps it: the run that kept it
  // cleared, the image is still there. One to no image is text, and not counted.
  it("counts a base64 reference as a reference to its image", async () => {
    const { gadget, env, stored } = await open();
    const data = "iVBORw0KGgo".repeat(10);
    const ref = refOf(`data:image/png;base64,${data}`);
    env.SLACK.postMessage.mockResolvedValueOnce({ content: [{ type: "image", data, mimeType: "image/png" }] } as never);
    await gadget.setWorkflow(chain(start(), { id: "make", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));
    const source = await gadget.run();
    // Runs that wait, which clearing the finished ones leaves.
    await gadget.setWorkflow(chain(start(), { id: "gate", kind: "approval", config: { message: "OK?" } }));
    const none = await gadget.run({ input: { data: "asset:" + "0".repeat(32) + ":base64" } });
    expect(stored.get(`images:${none.id}`)).toBeUndefined();
    const copied = await gadget.run({ input: { data: `${ref}:base64` } });
    expect(stored.get(`images:${copied.id}`)).toEqual([ref.slice(6)]);

    await gadget.clearRuns();
    expect(stored.has(`run:${source.id}`)).toBe(false);
    expect(await gadget.getAsset(ref)).toBe(`data:image/png;base64,${data}`);
    // And after a restart, from the run's list.
    const again = await open({ stored });
    expect(await again.gadget.getAsset(ref)).toBe(`data:image/png;base64,${data}`);
  });

  // The write that keeps a step's image-bearing output fails once; the write that keeps the run
  // failed then holds the output, and must name its image too: after a restart, the image is
  // still there for the output that refers to it.
  it("names an image in the write after the one that was to name it failed", async () => {
    const first = await open();
    first.env.SLACK.postMessage.mockResolvedValueOnce({ cover: PNG } as never);
    await first.gadget.setWorkflow(chain(start(), { id: "post", kind: "call", config: { binding: "SLACK", method: "postMessage", args: "[]" } }));
    let refused = false;
    first.storage.fail = (op, keys) => {
      if (refused || op !== "put" || !keys.some((key) => key.startsWith("out:") && key.endsWith(":post"))) return;
      refused = true;
      throw new Error("Storage refused the write.");
    };
    const run = await first.gadget.run();
    expect(refused).toBe(true);
    expect(run.status).toBe("failed");
    expect((await first.gadget.getRun(run.id)).outputs.post).toEqual({ cover: refOf(PNG) });
    expect(first.stored.get(`images:${run.id}`)).toEqual([refOf(PNG).slice(6)]);

    const second = await open({ stored: first.stored });
    expect(await second.gadget.getAsset(refOf(PNG))).toBe(PNG);
  });

  // The run that was to refer to an image was not kept: its image is no one's, and is deleted.
  it("deletes the images of a run whose first write failed", async () => {
    const { gadget, storage, stored } = await open();
    await gadget.setWorkflow(chain(start()));
    storage.fail = (op, keys) => {
      if (op === "put" && keys.includes("runs")) throw new Error("Storage refused the write.");
    };
    await expect(gadget.run({ input: { photo: PNG } })).rejects.toThrow(/could not be kept/);
    expect(imageKeys(stored)).toEqual([]);
  });

  // Room ran out while the input's images were written: the run is refused, its images deleted.
  it("deletes the images of a run refused for want of room once they were kept", async () => {
    const { gadget, storage, stored } = await open();
    await gadget.setWorkflow(approvalFlow());
    for (let count = 0; count < 19; count++) await gadget.run();
    const held = Promise.withResolvers<void>();
    storage.gate = (keys) => (keys.some((key) => key.startsWith("imagepart:")) ? held.promise : undefined);
    const late = gadget.run({ input: { photo: PNG } });
    await vi.waitFor(() => expect(imageKeys(stored)).toHaveLength(1));
    storage.gate = undefined;
    await gadget.run();
    held.resolve();

    await expect(late).rejects.toThrow(/20 runs are in progress or waiting/);
    expect(imageKeys(stored)).toEqual([]);
  });
});

/* ── Reviews ────────────────────────────────────────────────────────────── */

describe("what an approval shows its reviewer", () => {
  const reviewFlow = (show: string) => chain(
    start({ topic: "otters" }),
    { id: "art", kind: "set", config: { value: JSON.stringify({ title: "Otters", cover: PNG, svg: "<svg></svg>" }) } },
    { id: "gate", kind: "approval", config: { message: "Ship {{ trigger.topic }}?", show } },
    { id: "after", kind: "set", config: { value: '"done"' } },
  );

  it("puts the setting's value before the reviewer, images as references", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(reviewFlow("{{ art }}"));
    const waiting = await gadget.run();
    expect(JSON.parse(waiting.steps.gate.input!)).toEqual({ message: "Ship otters?", show: { title: "Otters", cover: refOf(PNG), svg: "<svg></svg>" } });

    expect((await gadget.getRun(waiting.id)).reviews).toEqual({ gate: { title: "Otters", cover: refOf(PNG), svg: "<svg></svg>" } });
    // Decided, it still says what was reviewed, as it was when asked.
    await gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(waiting) });
    expect((await gadget.getRun(waiting.id)).reviews).toEqual({ gate: { title: "Otters", cover: refOf(PNG), svg: "<svg></svg>" } });
  });

  // The reviewer's case: getRun reads the reviews while the first of two approvals waits, and the
  // first is decided meanwhile. The answer is one picture: the second waiting, with its review.
  it("answers a run with the reviews read for that same state of it", async () => {
    const { gadget, storage } = await open();
    await gadget.setWorkflow(chain(
      start({ topic: "otters" }),
      { id: "first", kind: "approval", config: { message: "First?", show: '"one"' } },
      { id: "second", kind: "approval", config: { message: "Second?", show: '"two"' } },
    ));
    const waiting = await gadget.run();
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    storage.readGate = (keys) => {
      if (!keys.some((key) => key.startsWith("review:"))) return;
      storage.readGate = undefined;
      reached.resolve();
      return held.promise;
    };
    const read = gadget.getRun(waiting.id);
    await reached.promise;
    const wait = waiting.steps.first.wait;
    const next = await gadget.decide(waiting.id, "first", { approved: true, attempt: wait?.kind === "approval" ? wait.attempt : "" });
    expect(next.steps.second.status).toBe("waiting");
    held.resolve();

    const detail = await read;
    expect(detail.steps.second).toMatchObject({ status: "waiting", wait: next.steps.second.wait });
    expect(detail.reviews).toEqual({ first: "one", second: "two" });
  });

  it("shows nothing more when the setting is empty", async () => {
    const { gadget, stored } = await open();
    await gadget.setWorkflow(reviewFlow(""));
    const waiting = await gadget.run();
    expect(JSON.parse(waiting.steps.gate.input!)).toEqual({ message: "Ship otters?" });
    expect((await gadget.getRun(waiting.id)).reviews).toEqual({});
    expect(Array.from(stored.keys()).filter((key) => key.startsWith("review:"))).toEqual([]);
  });

  // What the reviewer saw is what was worked out when the step asked, kept: not worked out again
  // whenever the run is read, which may give another value (the time, here).
  it("keeps what the reviewer was shown, until the step asks again or the run is cleared", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-08T09:00:00Z"));
      const { gadget, stored } = await open();
      await gadget.setWorkflow(reviewFlow("{{ now() }}"));
      const waiting = await gadget.run();
      const shown = { gate: "2026-12-08T09:00:00.000Z" };
      vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
      expect((await gadget.getRun(waiting.id)).reviews).toEqual(shown);
      expect(stored.get(`review:${waiting.id}:gate`)).toBe(shown.gate);
      // After a restart, and once decided.
      const restarted = await open({ stored });
      expect((await restarted.gadget.getRun(waiting.id)).reviews).toEqual(shown);
      await restarted.gadget.cancelRun(waiting.id);
      // A retry asks again, and what it shows then replaces it.
      const again = await restarted.gadget.retryRun(waiting.id, 0);
      expect(again.status).toBe("waiting");
      expect((await restarted.gadget.getRun(waiting.id)).reviews).toEqual({ gate: "2026-12-08T10:00:00.000Z" });
      await restarted.gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf(again) });
      vi.setSystemTime(new Date("2026-12-08T11:00:00Z"));
      expect((await restarted.gadget.getRun(waiting.id)).reviews).toEqual({ gate: "2026-12-08T10:00:00.000Z" });

      // A retry that no longer asks there drops it, and so does clearing the run.
      await restarted.gadget.updateNode("gate", { config: { message: "Ship it?" } });
      await restarted.gadget.retryRun(waiting.id, 1, { from: "art" });
      await restarted.gadget.decide(waiting.id, "gate", { approved: true, attempt: attemptOf((await restarted.gadget.listRuns())[0]) });
      expect((await restarted.gadget.getRun(waiting.id)).reviews).toEqual({ gate: "2026-12-08T11:00:00.000Z" });
      await restarted.gadget.removeNode("gate");
      await restarted.gadget.retryRun(waiting.id, 2, { from: "art" });
      expect(stored.has(`review:${waiting.id}:gate`)).toBe(false);
      await restarted.gadget.setWorkflow(reviewFlow("{{ now() }}"));
      const other = await restarted.gadget.run();
      await restarted.gadget.cancelRun(other.id);
      await restarted.gadget.clearRuns();
      expect(Array.from(stored.keys()).filter((key) => key.startsWith("review:"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // As a revision-1 gadget kept it: no "Show the reviewer" setting, no reviews, no images.
  it("loads a run and a workflow kept before reviews were", async () => {
    const graph = {
      nodes: [
        { id: "start", kind: "manual", title: "Start", x: 80, y: 120, config: { input: "{}" } },
        { id: "gate", kind: "approval", title: "Gate", x: 400, y: 120, config: { message: "Ship it?" } },
        { id: "after", kind: "set", title: "After", x: 720, y: 120, config: { value: '"done"' } },
      ],
      edges: [{ id: "e-1", from: "start", port: "out", to: "gate" }, { id: "e-2", from: "gate", port: "approved", to: "after" }],
    };
    const stored = new Map<string, unknown>([
      ["workflow", { ...graph, revision: 3, born: { start: 1, gate: 2, after: 3 }, lastModified: 1_000 }],
      ["runs", ["r1"]],
      ["run:r1", {
        id: "r1", trigger: "start", status: "waiting", startedAt: 1_000, revision: 3,
        steps: {
          start: { status: "succeeded", startedAt: 1_000, finishedAt: 1_000, port: "out", output: "{}", size: 2 },
          gate: { status: "waiting", startedAt: 1_000, wait: { kind: "approval", message: "Ship it?", attempt: "a1" } },
        },
      }],
      ["rungraph:r1", graph],
      ["out:r1:start", {}],
    ]);
    const { gadget } = await open({ stored });
    expect((await gadget.getRun("r1")).reviews).toEqual({});
    expect(await gadget.decide("r1", "gate", { approved: true, attempt: "a1" })).toMatchObject({ status: "succeeded" });
    expect((await gadget.getRun("r1")).outputs.after).toBe("done");
    expect(((await gadget.describe()) as { problems: unknown[] }).problems).toEqual([]);
    const fresh = await gadget.run();
    expect(fresh.status).toBe("waiting");
    expect((await gadget.getRun(fresh.id)).reviews).toEqual({});
  });

  // The same check the reviewer would hit: a step that cannot show what it is to show fails.
  it("fails the step when what it shows cannot be worked out", async () => {
    const { gadget } = await open();
    await gadget.setWorkflow(reviewFlow("{{ length(art.title) / 0 }}"));
    const run = await delivered(gadget, reviewFlow("{{ length(art.title) / 0 }}").nodes.slice(1));
    expect(run.steps.gate).toMatchObject({ status: "failed", error: expect.stringMatching(/Cannot divide by zero/) });
  });
});

/* ── Releasing stubs ────────────────────────────────────────────────────── */

describe("releasing what an agent step was handed", () => {
  it("releases the agent, the spawned chat, what runStep answered and its own completion stub", async () => {
    const { gadget, env, runStep, released } = await open();
    const disposed: string[] = [];
    const disposable = <T extends object>(name: string, value: T) => Object.assign(value, { [Symbol.dispose]: () => disposed.push(name) });
    runStep.mockImplementationOnce(async () => disposable("result", {}) as never);
    env.AGENTS.spawnAgent.mockImplementationOnce(async () => disposable("spawned", {
      getAgent: () => disposable("agent", { runStep }),
      getChatToken: async () => "chat-token",
    }));
    await gadget.setWorkflow(agentFlow());

    const run = await gadget.run();
    expect(run.status).toBe("waiting");
    expect(disposed.toSorted()).toEqual(["agent", "result", "spawned"]);
    expect(released).toEqual([{ type: "agentDone", run: run.id, node: "research", attempt: expect.any(String) }]);
  });

  // runStep answered, and the chat token never came: what runStep answered is released all the same.
  it("releases what runStep answered though the chat token was refused", async () => {
    const { gadget, env, runStep } = await open();
    const disposed: string[] = [];
    runStep.mockImplementationOnce(async () => Object.assign({}, { [Symbol.dispose]: () => disposed.push("result") }) as never);
    env.AGENTS.spawnAgent.mockImplementationOnce(async () => ({
      getAgent: () => ({ runStep }),
      getChatToken: async () => {
        throw new Error("No token today");
      },
    }));
    await gadget.setWorkflow(agentFlow());
    const run = await gadget.run();
    expect(run.steps.research).toMatchObject({ status: "failed", error: "No token today" });
    await vi.waitFor(() => expect(disposed).toEqual(["result"]));
  });

  it("releases its completion stub when the agent cannot be started", async () => {
    const { gadget, env, released } = await open();
    env.AGENTS.spawnAgent.mockRejectedValueOnce(new Error("No agents today"));
    await gadget.setWorkflow(agentFlow());
    const run = await gadget.run();
    expect(run.steps.research).toMatchObject({ status: "failed", error: "No agents today" });
    expect(released).toHaveLength(1);
  });
});

describe("ExportHandler", () => {
  it("offers the workflow as JSON", async () => {
    expect(await handler().getExportFormats()).toEqual([
      { id: "json", label: "Workflow JSON", mode: "server", contentType: "application/json", fileExtension: ".json" },
    ]);
  });

  // The export is the steps and connections in the shape setWorkflow() takes back, so a workflow
  // exported from one gadget can be loaded into another.
  it("exports JSON that setWorkflow accepts back", async () => {
    const source = await open();
    await source.gadget.setWorkflow(chain(start({ a: 1 }), { id: "gate", kind: "approval" }, { id: "after", kind: "set", config: { value: '"x"' } }));
    const exported = await source.gadget.getWorkflow();

    const text = await new Response(await handler().export(source.gadget, "json")).text();
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed)).toEqual(["nodes", "edges"]);

    const target = await open();
    const { workflow } = await target.gadget.setWorkflow(parsed);
    expect(workflow.nodes).toEqual(exported.nodes);
    expect(ends(workflow.edges)).toEqual(ends(exported.edges));
  });

  it("refuses an unknown format", async () => {
    const { gadget } = await open();
    await expect(handler().export(gadget, "pdf")).rejects.toThrow(/Unsupported workflow export format: pdf/);
  });
});
