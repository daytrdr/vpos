// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  advance,
  checkSettings,
  errorMessage,
  halt,
  MAX_OUTPUT_CHARS,
  MAX_RUN_OUTPUT_CHARS,
  prepareRetry,
  preview,
  PREVIEW_CHARS,
  previewChars,
  SUMMARY_CHARS,
  resume,
  scopeFor,
  startRun,
  toJson,
  TooLarge,
  type EngineHost,
  type RunState,
  type StepOutcome,
} from "../files/lib/engine.ts";
import type { Scope } from "../files/lib/expr.ts";
import { applyOps, bornAfter, rerunOnRetry, retryPlan } from "../files/lib/graph.ts";
import { MAX_IMAGE_CHARS } from "../files/lib/assets.ts";
import type { Graph, JsonValue, NodeInput, Run, Workflow, WorkflowNode } from "../files/lib/protocol.ts";

// How a run moves through the graph: which step is next, what it reads, and what each outcome
// (an output, a failure, a wait, a cancellation) does to the run.

/** A graph of `nodes` joined by `edges` (`[from, to, port?]`), built the way an edit builds one. */
function graphOf(nodes: NodeInput[], edges: [string, string, string?][] = []): Graph {
  return applyOps({ nodes: [], edges: [] }, [{ op: "replace", nodes, edges: edges.map(([from, to, port]) => ({ from, to, port })) }]).graph;
}

/** start → a → b → c, top to bottom. */
const linear = () =>
  graphOf(
    [{ kind: "manual" }, { kind: "set", id: "a", title: "Step A", y: 100 }, { kind: "set", id: "b", title: "Step B", y: 200 }, { kind: "set", id: "c", y: 300 }],
    [["start", "a"], ["a", "b"], ["b", "c"]],
  );

type Script = (node: WorkflowNode, scope: Scope, run: Run) => StepOutcome | Promise<StepOutcome>;

/** A host that records what the engine asks of it, and runs each step by `script` (or outputs `"<id> done"`). */
class FakeHost implements EngineHost {
  script: Record<string, Script>;
  stopped = false;
  time = 2_000;
  executed: string[] = [];
  scopes: Record<string, Scope> = {};
  /** Every step output kept so far. */
  outputs: Record<string, JsonValue> = {};
  /** Each save: the run as it was kept, and the steps whose outputs that save kept with it. */
  saves: { run: Run; wrote: string[] }[] = [];
  /** Called as a save is kept, for a test to act between two saves. */
  onSave: (run: Run) => void = () => {};

  constructor(script: Record<string, Script> = {}) {
    this.script = script;
  }

  async execute(node: WorkflowNode, scope: Scope, run: Run): Promise<StepOutcome> {
    this.executed.push(node.id);
    this.scopes[node.id] = scope;
    return Object.hasOwn(this.script, node.id) ? this.script[node.id](node, scope, run) : { output: `${node.id} done` };
  }

  async save(state: RunState): Promise<void> {
    const wrote = [...state.unsaved];
    for (const nodeId of wrote) this.outputs[nodeId] = structuredClone(state.outputs[nodeId]);
    state.unsaved.clear();
    this.saves.push({ run: structuredClone(state.run), wrote });
    this.onSave(state.run);
  }

  cancelled(): boolean {
    return this.stopped;
  }

  now(): number {
    return this.time;
  }

  get last(): Run {
    return this.saves[this.saves.length - 1].run;
  }
}

const begin = (graph: Graph, input: unknown = { n: 1 }) => startRun(graph, "start", input, 7, "run1", 1_000);

/**
 * Makes `state`'s run ready to carry on as the server does: planned by `retryPlan` in `graph` (the
 * run's own when not given), as the workflow at the next revision whose nodes all came to be at
 * revision 1 unless `born` says otherwise. Returns the plan and the steps whose outputs it dropped.
 */
function retry(state: RunState, graph: Graph = state.graph, options: { from?: string; born?: Record<string, number> } = {}) {
  const now: Workflow = { ...graph, revision: state.run.revision + 1, born: { ...bornAfter({}, graph, [], 1), ...options.born }, lastModified: 0 };
  const plan = retryPlan(state.run, state.graph, now, options.from);
  if ("refused" in plan) throw new Error(plan.refused);
  return { plan, dropped: prepareRetry(state, plan.keep, graph, now.revision) };
}
const fails = (message: string) => () => Promise.reject(new Error(message));
const statuses = (state: RunState) => Object.fromEntries(Object.entries(state.run.steps).map(([id, step]) => [id, step.status]));

/** `leaf` inside `levels` lists, and the value `levels` lists down. */
const nest = (levels: number, leaf: unknown) => {
  let value = leaf;
  for (let i = 0; i < levels; i++) value = [value];
  return value;
};
const dig = (value: JsonValue, levels: number) => {
  for (let i = 0; i < levels; i++) value = (value as JsonValue[])[0];
  return value;
};

describe("toJson", () => {
  it("keeps JSON's own values, and makes what JSON cannot hold null or a placeholder", () => {
    expect(toJson("text")).toBe("text");
    expect(toJson(false)).toBe(false);
    expect(toJson(1.5)).toBe(1.5);
    expect(toJson(null)).toBeNull();
    expect(toJson(undefined)).toBeNull();
    expect(toJson(Number.NaN)).toBeNull();
    expect(toJson(-Infinity)).toBeNull();
    expect(toJson(Symbol("s"))).toBeNull();
    expect(toJson(12n)).toBe("12");
    expect(toJson(() => 1)).toBe("[remote object]");
  });

  it("writes a date as ISO text, and an invalid one as null", () => {
    expect(toJson(new Date(Date.UTC(2026, 0, 2, 3, 4, 5)))).toBe("2026-01-02T03:04:05.000Z");
    expect(toJson(new Date("not a date"))).toBeNull();
  });

  it("keeps only an error's message", () => {
    expect(toJson(new TypeError("bad input"))).toEqual({ error: "bad input" });
  });

  it("notes bytes by their length", () => {
    expect(toJson(new ArrayBuffer(8))).toBe("[8 bytes]");
    expect(toJson(new Uint8Array(3))).toBe("[3 bytes]");
    expect(toJson(new DataView(new ArrayBuffer(5)))).toBe("[5 bytes]");
  });

  it("makes a Map an object keyed by text and a Set a list", () => {
    expect(toJson(new Map<unknown, unknown>([[1, "one"], ["two", new Date(0)]]))).toEqual({ 1: "one", two: "1970-01-01T00:00:00.000Z" });
    expect(toJson(new Set([1, "a", 1]))).toEqual([1, "a"]);
  });

  it("drops an undefined property but keeps an undefined item as null", () => {
    expect(toJson({ a: 1, b: undefined, c: [undefined, Number.NaN] })).toEqual({ a: 1, c: [null, null] });
  });

  it("reads a class instance's own properties", () => {
    class Point {
      x = 1;
      y = 2;
      get sum() {
        return this.x + this.y;
      }
    }
    expect(toJson(new Point())).toEqual({ x: 1, y: 2 });
  });

  it("breaks a cycle, but not a value that appears twice side by side", () => {
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    loop.list = [loop];
    expect(toJson(loop)).toEqual({ name: "loop", self: "[repeats an outer value]", list: ["[repeats an outer value]"] });
    const shared = { x: 1 };
    expect(toJson({ a: shared, b: [shared] })).toEqual({ a: { x: 1 }, b: [{ x: 1 }] });
  });

  it("keeps a key every object inherits as the value's own", () => {
    const parsed = JSON.parse('{"__proto__": {"x": 1}, "constructor": 2}');
    const copy = toJson(parsed) as Record<string, JsonValue>;
    expect(Object.keys(copy)).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(toJson(new Map([["__proto__", 1]]))).toEqual(JSON.parse('{"__proto__": 1}'));
  });

  it("refuses a value longer than its limit without copying all of it", () => {
    expect(toJson("x".repeat(98), 100)).toHaveLength(98);
    expect(() => toJson("x".repeat(99), 100)).toThrow(TooLarge);
    // The same long list a thousand times over is seen to be too long within the first.
    let read = 0;
    const counted = new Proxy(Array.from({ length: 1_000 }, () => "x".repeat(1_000)), {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) read++;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() => toJson(Array.from({ length: 1_000 }, () => counted), MAX_OUTPUT_CHARS)).toThrow(TooLarge);
    expect(read).toBeLessThan(1_000);
  });

  it("stops 32 levels down", () => {
    // A plain value that deep is kept; a container is not opened.
    expect(dig(toJson(nest(32, "leaf")), 32)).toBe("leaf");
    expect(dig(toJson(nest(40, "leaf")), 32)).toBe("[nested too deeply]");
  });
});

describe("toJson with an image budget", () => {
  const png = "data:image/png;base64," + "A".repeat(1_000);

  // An image is lifted out by the server; only its reference will count against the limit.
  it("keeps an image whole, counting it against the images' budget instead of the limit", () => {
    const images = { left: 10_000 };
    expect(toJson({ cover: png, text: "hi" }, 200, images)).toEqual({ cover: png, text: "hi" });
    expect(images.left).toBe(10_000 - png.length);
    expect(() => toJson({ cover: png }, 200)).toThrow(TooLarge);
  });

  it("keeps an MCP image block's data whole, and the rest of the block as usual", () => {
    const block = { type: "image", data: "A".repeat(1_000), mimeType: "image/png", note: "x" };
    const images = { left: 10_000 };
    expect(toJson([block], 200, images)).toEqual([block]);
    expect(images.left).toBe(10_000 - "data:image/png;base64,".length - 1_000);
    // A type a browser does not show is no image: its data is text.
    expect(() => toJson([{ ...block, mimeType: "image/tiff" }], 200, { left: 10_000 })).toThrow(TooLarge);
  });

  it("refuses an image larger than one may be, or images that come to more than the budget, saying so", () => {
    const huge = "data:image/png;base64," + "A".repeat(MAX_IMAGE_CHARS);
    expect(() => toJson(huge, 100, { left: Infinity })).toThrow(/one may be 8,000,000/);
    expect(() => toJson([png, png], 200, { left: png.length + 10 })).toThrow(/Its images come to more than/);
  });

  it("leaves SVG markup and bytes as they are without a budget", () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'></svg>";
    const images = { left: 10 };
    expect(toJson({ svg, bytes: new Uint8Array(3) }, 1_000, images)).toEqual({ svg, bytes: "[3 bytes]" });
    expect(images.left).toBe(10);
  });
});

describe("preview", () => {
  it("shows text as it is and anything else as indented JSON", () => {
    expect(preview("plain")).toBe("plain");
    expect(preview({ a: [1] })).toBe(JSON.stringify({ a: [1] }, null, 2));
    expect(preview(null)).toBe("null");
  });

  it("cuts what is longer than PREVIEW_CHARS, marking the cut", () => {
    expect(preview("x".repeat(PREVIEW_CHARS))).toBe("x".repeat(PREVIEW_CHARS));
    expect(preview("x".repeat(PREVIEW_CHARS + 1))).toBe("x".repeat(PREVIEW_CHARS) + "…");
  });
});

// The history lists every kept run in one reply, so what a run carries of its steps is bounded
// for the run as a whole: a run of many steps carries less of each.
/** A graph of `steps` nodes, the trigger among them. */
const graphOfSize = (steps: number) => graphOf([{ kind: "manual" }, ...Array.from({ length: steps - 1 }, (_, n): NodeInput => ({ kind: "set", id: `s${n}` }))]);

describe("previewChars", () => {

  it("gives a small graph's steps whole previews, and a large graph's a share", () => {
    expect(previewChars(graphOfSize(4))).toBe(PREVIEW_CHARS);
    expect(previewChars(graphOfSize(50))).toBe(500);
    expect(previewChars(graphOfSize(200))).toBe(125);
    expect(2 * 200 * previewChars(graphOfSize(200))).toBeLessThanOrEqual(SUMMARY_CHARS);
  });

  it("cuts what a run of many steps carries of each step: input, output and error", async () => {
    const nodes: NodeInput[] = [{ kind: "manual" }, ...Array.from({ length: 99 }, (_, n): NodeInput => ({ kind: "set", id: `s${n}`, continueOnError: n === 1 }))];
    const graph = graphOf(nodes, [["start", "s0"], ["s0", "s1"], ["s1", "s2"]]);
    const state = startRun(graph, "start", "i".repeat(5_000), 1, "run1", 1_000);
    const long = "x".repeat(5_000);
    const host = new FakeHost({ s0: () => ({ output: long, input: long }), s1: fails(long) });
    await advance(state, host);

    const limit = previewChars(graph);
    expect(limit).toBe(250);
    expect(state.run.steps.start.output).toHaveLength(limit + 1);
    expect(state.run.steps.s0).toMatchObject({ input: "x".repeat(limit) + "…", output: "x".repeat(limit) + "…", size: 5_002 });
    expect(state.run.steps.s1.error).toHaveLength(limit);
    // The whole output is kept all the same.
    expect(host.outputs.s0).toBe(long);
    expect(JSON.stringify(state.run).length).toBeLessThan(3_000);
  });
});

describe("errorMessage", () => {
  it("reads an error's message, or the thrown value as text", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
  });

  it("says something even for an empty message, and cuts a long one", () => {
    expect(errorMessage(new Error(""))).toBe("The step failed.");
    expect(errorMessage("e".repeat(5_000))).toBe("e".repeat(2_000));
  });
});

describe("startRun and scopeFor", () => {
  it("starts a run with its trigger already finished", () => {
    const state = startRun(linear(), "start", { when: new Date(0) }, 7, "run1", 1_000);
    expect(state.run).toEqual({
      id: "run1",
      trigger: "start",
      status: "running",
      startedAt: 1_000,
      revision: 7,
      steps: { start: { status: "succeeded", startedAt: 1_000, finishedAt: 1_000, output: preview({ when: "1970-01-01T00:00:00.000Z" }), size: 35 } },
    });
    expect(state.outputs).toEqual({ start: { when: "1970-01-01T00:00:00.000Z" } });
    // Nothing is kept yet: the trigger's output goes with the run's first save.
    expect([...state.unsaved]).toEqual(["start"]);
    expect(() => startRun(linear(), "start", "x".repeat(MAX_OUTPUT_CHARS), 7, "run2", 1_000)).toThrow(/input is too large/);
  });

  it("gives every step a name in scope, null until it has an output", () => {
    const state = begin(linear());
    state.outputs.a = "A";
    expect(scopeFor(state)).toEqual({
      start: { n: 1 },
      a: "A",
      b: null,
      c: null,
      trigger: { n: 1 },
      run: { id: "run1", startedAt: new Date(1_000).toISOString() },
    });
  });

  // As the step reads them when it runs: only what runs before it has run.
  it("reads only the steps before a step, as that step reads them", () => {
    const state = begin(linear());
    Object.assign(state.outputs, { a: "A", b: "B", c: "C" });
    expect(scopeFor(state, "b")).toMatchObject({ start: { n: 1 }, a: "A", b: null, c: null, trigger: { n: 1 } });
    // In another graph: its names, and the order it runs them in.
    const other = graphOf([{ kind: "manual" }, { kind: "set", id: "c" }, { kind: "set", id: "d" }], [["start", "c"], ["c", "d"]]);
    expect(scopeFor(state, "d", other)).toEqual({ start: { n: 1 }, c: "C", d: null, trigger: { n: 1 }, run: expect.anything() });
    // A step the run kept an output of reads null where the graph no longer runs it before.
    const apart = graphOf([{ kind: "manual" }, { kind: "set", id: "a" }, { kind: "set", id: "c" }], [["start", "c"]]);
    expect(scopeFor(state, "c", apart)).toEqual({ start: { n: 1 }, a: null, c: null, trigger: { n: 1 }, run: expect.anything() });
    // Nothing runs before a step the graph does not run from the trigger: only the run's input is there.
    expect(scopeFor(state, "a", apart)).toEqual({ start: null, a: null, c: null, trigger: { n: 1 }, run: expect.anything() });
    expect(scopeFor(state, "nowhere")).toMatchObject({ start: null, a: null, b: null, c: null, trigger: { n: 1 } });
  });
});

describe("checkSettings", () => {
  const scope = { trigger: { name: "Ada", tags: ["x"] }, draft: { text: "Hello" }, run: null };
  const node = (kind: WorkflowNode["kind"], config: WorkflowNode["config"]): WorkflowNode => ({ id: "step", kind, title: "Step", x: 0, y: 0, config });

  it("works out each setting as the step reads it, without running anything", () => {
    expect(checkSettings(node("ai", { binding: "MODEL", prompt: "Hi {{trigger.name}}", system: "", json: false }), scope)).toEqual({
      settings: { binding: "MODEL", prompt: "Hi Ada", system: "", json: false },
      problems: [],
    });
    expect(checkSettings(node("condition", { expression: "length(trigger.tags) > 0" }), scope).settings).toEqual({ expression: true });
    expect(checkSettings(node("manual", { input: '{"a": 1}' }), scope).settings).toEqual({ input: { a: 1 } });
  });

  // The field report's review step: a list literal as a fallback now reads.
  it("reads a json setting's value, and one an approval step kept without shows nothing", () => {
    const check = checkSettings(node("approval", { message: "Ship it?", show: "{{ get(draft, 'variants', []) }}" }), scope);
    expect(check).toEqual({ settings: { message: "Ship it?", show: [] }, problems: [] });
    expect(checkSettings(node("approval", { message: "Ship it?" }), scope).settings).toEqual({ message: "Ship it?", show: null });
  });

  it("leaves out a setting that cannot be worked out, with its error as a problem", () => {
    const check = checkSettings(node("set", { value: '{"a": "{{ missing.x }}"}' }), scope);
    expect(check.settings).toEqual({});
    expect(check.problems).toEqual([{ node: "step", field: "value", problem: expect.stringMatching(/In a: There is no step or value named "missing"/) }]);
    expect(checkSettings(node("condition", { expression: " " }), scope).problems).toEqual([{ node: "step", field: "expression", problem: "The expression is empty." }]);
  });
});

// check(true) → yes → join; check(false) → no → after_no → join.
const branching = () =>
  graphOf(
    [
      { kind: "manual" },
      { kind: "condition", id: "check", y: 100 },
      { kind: "set", id: "yes", y: 200, x: 0 },
      { kind: "set", id: "no", y: 200, x: 300 },
      { kind: "set", id: "after_no", y: 300, x: 300 },
      { kind: "set", id: "join", y: 400 },
    ],
    [["start", "check"], ["check", "yes", "true"], ["check", "no", "false"], ["no", "after_no"], ["yes", "join"], ["after_no", "join"]],
  );

describe("advance", () => {
  it("runs each step in order, each reading the ones before it", async () => {
    const state = begin(linear());
    const host = new FakeHost({ b: (_node, scope) => ({ output: { got: scope.a, input: scope.trigger }, input: { from: "a" } }) });
    await advance(state, host);

    expect(host.executed).toEqual(["a", "b", "c"]);
    expect(host.scopes.b).toMatchObject({ a: "a done", b: null, c: null, trigger: { n: 1 } });
    expect(host.scopes.c).toMatchObject({ b: { got: "a done", input: { n: 1 } } });
    expect(state.run).toMatchObject({ status: "succeeded", finishedAt: 2_000 });
    expect(state.run.error).toBeUndefined();
    expect(state.run.steps.b).toEqual({
      status: "succeeded",
      startedAt: 2_000,
      finishedAt: 2_000,
      input: preview({ from: "a" }),
      output: preview({ got: "a done", input: { n: 1 } }),
      size: JSON.stringify({ got: "a done", input: { n: 1 } }).length,
    });
    expect(state.outputs).toEqual(host.outputs);
    expect(Object.keys(host.outputs)).toEqual(["start", "a", "b", "c"]);
    expect(host.last).toEqual(state.run);
  });

  // A restart between two writes must find a step's output exactly when it finds the step
  // finished: with an output kept first, a step that ran would be run again; with the state kept
  // first, a later step would read nothing.
  it("keeps each step's output in the save that first reports the step finished", async () => {
    const state = begin(linear());
    const host = new FakeHost();
    await advance(state, host);
    const reported = new Set<string>();
    for (const { run, wrote } of host.saves) {
      const finished = Object.keys(run.steps).filter((id) => run.steps[id].status === "succeeded" && !reported.has(id));
      expect(wrote).toEqual(finished);
      for (const id of finished) reported.add(id);
    }
    expect([...reported]).toEqual(["start", "a", "b", "c"]);
    expect(state.unsaved.size).toBe(0);
    // And each step is saved as running before it runs.
    for (const id of ["a", "b", "c"]) {
      expect(host.saves.some(({ run }) => run.steps[id]?.status === "running"), id).toBe(true);
    }
  });

  it("finishes at once when the trigger leads nowhere", async () => {
    const state = begin(graphOf([{ kind: "manual" }, { kind: "set", id: "lone" }]));
    const host = new FakeHost();
    await advance(state, host);
    expect(host.executed).toEqual([]);
    expect(state.run.status).toBe("succeeded");
    expect(state.run.steps).not.toHaveProperty("lone");
  });

  describe("branches", () => {
    it("follows the port a step chose, and skips what only the other one leads to", async () => {
      const state = begin(branching());
      const host = new FakeHost({ check: () => ({ output: { result: false }, port: "false" }) });
      await advance(state, host);
      expect(host.executed).toEqual(["check", "no", "after_no", "join"]);
      expect(statuses(state)).toEqual({ start: "succeeded", check: "succeeded", yes: "skipped", no: "succeeded", after_no: "succeeded", join: "succeeded" });
      expect(state.run.steps.check.port).toBe("false");
      expect(state.run.status).toBe("succeeded");
    });

    it("skips a whole branch, while a step another live edge reaches still runs", async () => {
      const state = begin(branching());
      const host = new FakeHost({ check: () => ({ output: { result: true }, port: "true" }) });
      await advance(state, host);
      expect(host.executed).toEqual(["check", "yes", "join"]);
      expect(statuses(state)).toMatchObject({ yes: "succeeded", no: "skipped", after_no: "skipped", join: "succeeded" });
      // A branch-skipped step never started.
      expect(state.run.steps.no).toEqual({ status: "skipped" });
      expect(host.scopes.join).toMatchObject({ yes: "yes done", no: null, after_no: null });
    });

    it("leaves by a branching step's first port when it names none", async () => {
      const state = begin(branching());
      const host = new FakeHost({ check: () => ({ output: { result: true } }) });
      await advance(state, host);
      expect(state.run.steps.check).not.toHaveProperty("port");
      expect(statuses(state)).toMatchObject({ yes: "succeeded", no: "skipped" });
    });

    it("takes a failed branching step that carries on out of its last port", async () => {
      const graph = applyOps(branching(), [{ op: "updateNode", id: "check", patch: { continueOnError: true } }]).graph;
      const state = begin(graph);
      const host = new FakeHost({ check: fails("bad expression") });
      await advance(state, host);
      expect(state.run.steps.check).toMatchObject({ status: "failed", continued: true, port: "false", error: "bad expression" });
      expect(statuses(state)).toMatchObject({ yes: "skipped", no: "succeeded", join: "succeeded" });
      expect(state.run.status).toBe("succeeded");
    });
  });

  describe("failures", () => {
    it("fails the run at a failing step, naming it, and starts nothing after it", async () => {
      const state = begin(linear());
      const host = new FakeHost({ a: fails("boom") });
      await advance(state, host);
      expect(host.executed).toEqual(["a"]);
      expect(state.run).toMatchObject({ status: "failed", error: "Step A: boom", finishedAt: 2_000 });
      expect(state.run.steps.a).toMatchObject({ status: "failed", error: "boom", finishedAt: 2_000 });
      expect(state.run.steps).not.toHaveProperty("b");
      expect(host.outputs).toEqual({ start: { n: 1 } });
      expect(host.last).toEqual(state.run);
    });

    it("says something when a step rejects with nothing", async () => {
      const state = begin(linear());
      await advance(state, new FakeHost({ a: () => Promise.reject(undefined) }));
      expect(state.run.error).toBe("Step A: The step failed.");
    });

    it("carries on past a step set to continue on error, with { error } as its output", async () => {
      const graph = applyOps(linear(), [{ op: "updateNode", id: "a", patch: { continueOnError: true } }]).graph;
      const state = begin(graph);
      const host = new FakeHost({ a: fails("boom") });
      await advance(state, host);
      expect(host.executed).toEqual(["a", "b", "c"]);
      expect(state.run.steps.a).toEqual({ status: "failed", startedAt: 2_000, finishedAt: 2_000, error: "boom", continued: true, output: preview({ error: "boom" }), size: 16 });
      expect(state.run.steps.a).not.toHaveProperty("port");
      expect(host.outputs.a).toEqual({ error: "boom" });
      expect(host.scopes.b.a).toEqual({ error: "boom" });
      expect(state.run.status).toBe("succeeded");
    });

    it("fails a step whose output is too large to hand on", async () => {
      const state = begin(linear());
      // A string's JSON text is two quotes longer than the string.
      const host = new FakeHost({ a: () => ({ output: "x".repeat(MAX_OUTPUT_CHARS - 2) }), b: () => ({ output: "x".repeat(MAX_OUTPUT_CHARS - 1) }) });
      await advance(state, host);
      expect(state.run.steps.a.status).toBe("succeeded");
      expect(state.run.steps.b).toMatchObject({ status: "failed", error: expect.stringMatching(/too large to pass on/) });
      expect(state.run.error).toMatch(/^Step B: Its output is too large/);
      expect(host.outputs).not.toHaveProperty("b");
      expect(state.outputs).not.toHaveProperty("b");
    });

    // The room is asked about before a step starts, never after: a step that did its work (sent
    // the message, made the record) and then failed for want of room would do it again on a retry.
    it("does not start a step once the run has no room for the most a step may hand on", async () => {
      const state = begin(linear());
      // As if the trigger had handed on all but a step's allowance and 100 characters more.
      state.run.steps.start.size = MAX_RUN_OUTPUT_CHARS - MAX_OUTPUT_CHARS - 100;
      const host = new FakeHost({ a: () => ({ output: "x".repeat(99) }), b: () => ({ output: "y" }) });
      await advance(state, host);
      expect(state.run.steps.a).toMatchObject({ status: "succeeded", size: 101 });
      expect(state.run.steps.b).toMatchObject({ status: "failed", error: expect.stringMatching(/nearly all a run may keep.*was not started/) });
      expect(state.run.status).toBe("failed");
      expect(host.executed).toEqual(["a"]);

      // A retry asks again and, with no more room than before, starts nothing either.
      retry(state);
      await advance(state, host);
      expect(state.run.steps.b.status).toBe("failed");
      expect(host.executed).toEqual(["a"]);
    });

    // Carrying on would keep the refused step's error as one more output, past what a run may keep.
    it("ends the run at a step refused for want of room, though the step is set to continue on error", async () => {
      const graph = applyOps(linear(), [{ op: "updateNode", id: "a", patch: { continueOnError: true } }]).graph;
      const state = begin(graph);
      state.run.steps.start.size = MAX_RUN_OUTPUT_CHARS;
      const host = new FakeHost();
      await advance(state, host);
      expect(host.executed).toEqual([]);
      expect(state.run.steps.a).toMatchObject({ status: "failed", error: expect.stringMatching(/was not started/) });
      expect(state.run.steps.a).not.toHaveProperty("continued");
      expect(state.run.steps.a).not.toHaveProperty("output");
      expect(state.outputs).not.toHaveProperty("a");
      expect(state.run.status).toBe("failed");
      expect(Object.values(state.run.steps).reduce((sum, step) => sum + (step.size ?? 0), 0)).toBe(MAX_RUN_OUTPUT_CHARS);
    });

    it("keeps the output of a step that started with room, however much it hands on", async () => {
      const state = begin(linear());
      state.run.steps.start.size = MAX_RUN_OUTPUT_CHARS - MAX_OUTPUT_CHARS;
      const host = new FakeHost({ a: () => ({ output: "x".repeat(MAX_OUTPUT_CHARS - 2) }) });
      await advance(state, host);
      expect(state.run.steps.a).toMatchObject({ status: "succeeded", size: MAX_OUTPUT_CHARS });
      expect(host.outputs.a).toHaveLength(MAX_OUTPUT_CHARS - 2);
      expect(host.executed).toEqual(["a"]);
    });

    // "constructor" is what every object inherits: read without care, the run would take the
    // step for one that had run already and finish without running it.
    it("runs a step whose name every object inherits", async () => {
      const graph = linear();
      for (const node of graph.nodes) if (node.id === "a") node.id = "constructor";
      for (const edge of graph.edges) {
        if (edge.from === "a") edge.from = "constructor";
        if (edge.to === "a") edge.to = "constructor";
      }
      const state = begin(graph);
      const host = new FakeHost();
      await advance(state, host);
      expect(host.executed).toEqual(["constructor", "b", "c"]);
      expect(host.scopes.b.constructor).toBe("constructor done");
      expect(state.run.status).toBe("succeeded");
    });
  });

  it("parks the run when a step has to wait, keeping what it waits for", async () => {
    const state = begin(linear());
    const host = new FakeHost({ a: () => ({ wait: { kind: "approval", message: "Ship it?", attempt: "a1" }, input: { message: "Ship it?" } }) });
    await advance(state, host);
    expect(host.executed).toEqual(["a"]);
    expect(state.run.status).toBe("waiting");
    expect(state.run.finishedAt).toBeUndefined();
    expect(state.run.steps.a).toEqual({ status: "waiting", startedAt: 2_000, wait: { kind: "approval", message: "Ship it?", attempt: "a1" }, input: preview({ message: "Ship it?" }) });
    expect(state.run.steps).not.toHaveProperty("b");
    expect(host.last).toEqual(state.run);
  });

  describe("cancellation", () => {
    it("stops before the next step once asked", async () => {
      const state = begin(linear());
      const host = new FakeHost();
      host.stopped = true;
      await advance(state, host);
      expect(host.executed).toEqual([]);
      expect(state.run).toMatchObject({ status: "cancelled", finishedAt: 2_000 });
      expect(Object.keys(state.run.steps)).toEqual(["start"]);
      expect(host.last.status).toBe("cancelled");
    });

    it("stops between steps", async () => {
      const state = begin(linear());
      const host = new FakeHost();
      // Asked to stop as b starts: b finishes, and c never starts.
      host.onSave = (run) => {
        if (run.steps.b?.status === "running") host.stopped = true;
      };
      await advance(state, host);
      expect(host.executed).toEqual(["a", "b"]);
      expect(statuses(state)).toEqual({ start: "succeeded", a: "succeeded", b: "succeeded" });
      expect(state.run.status).toBe("cancelled");
    });

    // The step ran, with whatever it did in the world: its outcome is kept, so that a retry
    // carries on after it rather than doing it a second time.
    it("keeps what a step did when the cancellation came while it was running", async () => {
      const state = begin(linear());
      const host = new FakeHost({
        a: () => {
          host.stopped = true;
          host.time = 3_000;
          return { output: "a done" };
        },
      });
      await advance(state, host);
      expect(host.executed).toEqual(["a"]);
      expect(state.run.steps.a).toMatchObject({ status: "succeeded", startedAt: 2_000, finishedAt: 3_000 });
      expect(state.run).toMatchObject({ status: "cancelled", finishedAt: 3_000 });
      expect(host.outputs).toEqual({ start: { n: 1 }, a: "a done" });
      expect(state.run.steps).not.toHaveProperty("b");

      retry(state);
      host.stopped = false;
      host.executed = [];
      await advance(state, host);
      expect(host.executed).toEqual(["b", "c"]);
    });

    // Nothing will be there for the answer, so the step does not start waiting for one.
    it("does not park a run that was asked to stop while its step started to wait", async () => {
      const state = begin(linear());
      const host = new FakeHost({
        a: () => {
          host.stopped = true;
          return { wait: { kind: "approval", message: "OK?", attempt: "a1" } };
        },
      });
      await advance(state, host);
      expect(state.run.steps.a).toMatchObject({ status: "skipped", finishedAt: 2_000 });
      expect(state.run.steps.a).not.toHaveProperty("wait");
      expect(state.run.status).toBe("cancelled");
    });
  });
});

// start → ok (approval) → approved: yes, rejected: no.
const approval = (continueOnError = false) =>
  graphOf(
    [{ kind: "manual" }, { kind: "approval", id: "ok", title: "Sign off", y: 100, continueOnError }, { kind: "set", id: "yes", y: 200 }, { kind: "set", id: "no", y: 200, x: 300 }],
    [["start", "ok"], ["ok", "yes", "approved"], ["ok", "no", "rejected"]],
  );

async function waiting(graph: Graph) {
  const state = begin(graph);
  const host = new FakeHost({ ok: () => ({ wait: { kind: "approval", message: "Approve?", attempt: "a1" } }) });
  await advance(state, host);
  expect(state.run.status).toBe("waiting");
  return { state, host };
}

describe("resume", () => {
  it("settles the waiting step with an output and port, and runs on", async () => {
    const { state, host } = await waiting(approval());
    host.time = 5_000;
    await resume(state, host, "ok", { output: { approved: true }, port: "approved" });
    expect(state.run.steps.ok).toEqual({ status: "succeeded", startedAt: 2_000, finishedAt: 5_000, output: preview({ approved: true }), size: 17, port: "approved" });
    expect(statuses(state)).toMatchObject({ yes: "succeeded", no: "skipped" });
    expect(host.outputs.ok).toEqual({ approved: true });
    // The answer is kept with the state that says the step was answered: a restart never finds
    // the output of an approval it still shows as waiting.
    const answered = host.saves.find(({ wrote }) => wrote.includes("ok"))!;
    expect(answered.run.steps.ok).toMatchObject({ status: "succeeded", port: "approved" });
    expect(host.saves.filter(({ run }) => run.steps.ok?.status === "waiting").every(({ wrote }) => !wrote.includes("ok"))).toBe(true);
    expect(state.run).toMatchObject({ status: "succeeded", finishedAt: 5_000 });
    expect(host.last).toEqual(state.run);
  });

  it("fails the run when the step is settled with an error", async () => {
    const { state, host } = await waiting(approval());
    await resume(state, host, "ok", { error: new Error("timed out") });
    expect(state.run.steps.ok).toMatchObject({ status: "failed", error: "timed out" });
    expect(state.run.steps.ok).not.toHaveProperty("wait");
    expect(state.run).toMatchObject({ status: "failed", error: "Sign off: timed out" });
    expect(host.executed).toEqual(["ok"]);
    expect(host.last.status).toBe("failed");
  });

  it("takes the last port when an errored step carries on", async () => {
    const { state, host } = await waiting(approval(true));
    await resume(state, host, "ok", { error: "no answer" });
    expect(state.run.steps.ok).toMatchObject({ status: "failed", continued: true, port: "rejected", error: "no answer" });
    expect(statuses(state)).toMatchObject({ yes: "skipped", no: "succeeded" });
    expect(state.run.status).toBe("succeeded");
  });

  it("refuses a run or a step that is not waiting", async () => {
    const { state, host } = await waiting(approval());
    await expect(resume(state, host, "yes", { output: 1 })).rejects.toThrow(/not waiting on that step/);
    await expect(resume(state, host, "gone", { output: 1 })).rejects.toThrow(/not waiting on that step/);
    await resume(state, host, "ok", { output: { approved: false }, port: "rejected" });
    await expect(resume(state, host, "ok", { output: 1 })).rejects.toThrow(/not waiting on that step/);
  });
});

// start → check; check(true) → yes → a → b; check(false) → no.
const retryable = () =>
  graphOf(
    [
      { kind: "manual" },
      { kind: "condition", id: "check", y: 100 },
      { kind: "set", id: "yes", y: 200 },
      { kind: "set", id: "no", y: 200, x: 300 },
      { kind: "set", id: "a", title: "Step A", y: 300 },
      { kind: "set", id: "b", y: 400 },
    ],
    [["start", "check"], ["check", "yes", "true"], ["check", "no", "false"], ["yes", "a"], ["a", "b"]],
  );

describe("prepareRetry", () => {
  it("forgets the failed step, keeps what finished, skips again what a branch skipped, and runs on", async () => {
    const state = begin(retryable());
    let attempts = 0;
    const host = new FakeHost({
      check: () => ({ output: { result: true }, port: "true" }),
      a: () => (++attempts === 1 ? Promise.reject(new Error("flaky")) : { output: { attempt: attempts } }),
    });
    await advance(state, host);
    expect(state.run.status).toBe("failed");

    expect(retry(state).dropped).toEqual([]);
    expect(state.run).toMatchObject({ status: "running", retries: 1, revision: 8 });
    expect(state.run).not.toHaveProperty("finishedAt");
    expect(state.run).not.toHaveProperty("error");
    expect(statuses(state)).toEqual({ start: "succeeded", check: "succeeded", yes: "succeeded" });
    expect(state.outputs.yes).toBe("yes done");

    host.executed = [];
    await advance(state, host);
    expect(host.executed).toEqual(["a", "b"]);
    expect(host.scopes.a).toMatchObject({ yes: "yes done", check: { result: true } });
    expect(statuses(state)).toEqual({ start: "succeeded", check: "succeeded", yes: "succeeded", no: "skipped", a: "succeeded", b: "succeeded" });
    expect(state.outputs.a).toEqual({ attempt: 2 });
    expect(state.run.status).toBe("succeeded");
  });

  it("forgets a step the cancellation skipped, and anything left running", async () => {
    const state = begin(retryable());
    let runs = 0;
    const host = new FakeHost({
      check: () => ({ output: { result: true }, port: "true" }),
      yes: () => {
        // Asked to stop while it starts to wait, the first time only.
        host.stopped = ++runs === 1;
        return host.stopped ? { wait: { kind: "approval", message: "OK?", attempt: "a1" } } : { output: "yes done" };
      },
    });
    await advance(state, host);
    expect(state.run.steps.yes).toMatchObject({ status: "skipped", finishedAt: 2_000 });
    // A step whose driver vanished mid-run.
    state.run.steps.a = { status: "running", startedAt: 2_000 };

    retry(state);
    expect(statuses(state)).toEqual({ start: "succeeded", check: "succeeded" });

    host.stopped = false;
    host.executed = [];
    await advance(state, host);
    expect(host.executed).toEqual(["yes", "a", "b"]);
    expect(statuses(state)).toMatchObject({ yes: "succeeded", no: "skipped" });
    expect(state.run.status).toBe("succeeded");
  });

  it("refuses a run in progress or waiting", async () => {
    const state = begin(linear());
    expect(() => prepareRetry(state, ["start"], state.graph, 8)).toThrow(/Only a finished run/);
    const waitingRun = begin(linear());
    await advance(waitingRun, new FakeHost({ a: () => ({ wait: { kind: "agent", attempt: "a1" } }) }));
    expect(() => prepareRetry(waitingRun, ["start"], waitingRun.graph, 8)).toThrow(/Only a finished run/);
  });

  // The field report: a step late in the run fails on its setting; once the step is fixed, the run
  // carries on in the workflow as it now is, and the steps before it are not paid for again.
  it("carries a run on in a changed graph, keeping what the change left as it was", async () => {
    const state = begin(linear());
    const host = new FakeHost({ c: fails("bad setting") });
    await advance(state, host);
    expect(state.run.status).toBe("failed");

    const fixed = structuredClone(state.graph);
    fixed.nodes.find((node) => node.id === "c")!.config.value = '"fixed"';
    const { plan, dropped } = retry(state, fixed);
    expect(plan).toEqual({ keep: ["start", "a", "b"], rerun: ["c"] });
    expect(dropped).toEqual([]);
    expect(state.graph).toBe(fixed);

    host.script = {};
    host.executed = [];
    await advance(state, host);
    expect(host.executed).toEqual(["c"]);
    expect(state.run.status).toBe("succeeded");
  });

  // A changed step runs again, and so does all after it; their outputs are no longer the run's.
  it("runs a changed step again with everything after it, dropping their outputs", async () => {
    const state = begin(linear());
    const host = new FakeHost();
    await advance(state, host);
    expect(state.run.status).toBe("succeeded");

    const changed = structuredClone(state.graph);
    changed.nodes.find((node) => node.id === "b")!.config.value = '"new"';
    const { plan, dropped } = retry(state, changed);
    expect(plan).toEqual({ keep: ["start", "a"], rerun: ["b", "c"] });
    expect(dropped).toEqual(["b", "c"]);
    expect(Object.keys(state.outputs)).toEqual(["start", "a"]);
    expect(statuses(state)).toEqual({ start: "succeeded", a: "succeeded" });

    host.executed = [];
    await advance(state, host);
    expect(host.executed).toEqual(["b", "c"]);
  });

  // The reviewer's case: Send acts, a later step fails, Send is removed and the retry fails again,
  // then Send comes back. Its steps no longer say Send ran, so the run remembers it did.
  it("remembers a step that acted when a retry forgets it, until one begins it again", async () => {
    const withSend = graphOf(
      [{ kind: "manual" }, { kind: "call", id: "send", title: "Send" }, { kind: "set", id: "after", y: 200 }],
      [["start", "send"], ["send", "after"]],
    );
    const withoutSend = graphOf([{ kind: "manual" }, { kind: "set", id: "after", y: 200 }], [["start", "after"]]);
    const state = begin(withSend);
    const host = new FakeHost({ after: fails("bad setting") });
    await advance(state, host);
    expect(state.run.steps.send.status).toBe("succeeded");
    expect(state.run).not.toHaveProperty("acted");

    retry(state, withoutSend);
    expect(state.run.acted).toEqual([{ id: "send", title: "Send" }]);
    await advance(state, host);
    expect(state.run.status).toBe("failed");
    expect(host.last.acted).toEqual([{ id: "send", title: "Send" }]);

    // Send was not in the attempt that forgot it, and is still remembered once it is back.
    retry(state, withSend);
    expect(state.run.acted).toEqual([{ id: "send", title: "Send" }]);
    host.script = {};
    await advance(state, host);
    expect(state.run.status).toBe("succeeded");
    // Begun again: its steps say it ran.
    expect(state.run).not.toHaveProperty("acted");
  });

  // The reviewer's case: the forgotten call is replaced by a step that does not act, under its
  // name. That step beginning says nothing of the call: it is still remembered.
  it("remembers a step that acted while a step of another kind runs under its name", async () => {
    const withSend = graphOf([{ kind: "manual" }, { kind: "call", id: "send", title: "Send" }, { kind: "set", id: "after", y: 200 }], [["start", "send"], ["send", "after"]]);
    const replaced = graphOf([{ kind: "manual" }, { kind: "set", id: "send", title: "Note" }, { kind: "set", id: "after", y: 200 }], [["start", "send"], ["send", "after"]]);
    const state = begin(withSend);
    const host = new FakeHost({ after: fails("bad setting") });
    await advance(state, host);
    retry(state, graphOf([{ kind: "manual" }]));
    await advance(state, host);
    expect(state.run.acted).toEqual([{ id: "send", title: "Send" }]);

    retry(state, replaced);
    host.script = {};
    await advance(state, host);
    expect(state.run.steps.send.status).toBe("succeeded");
    expect(state.run.acted).toEqual([{ id: "send", title: "Send" }]);
  });

  it("remembers only the kinds that act, as they had begun, and the most recent twenty", async () => {
    const forked = graphOf(
      [
        { kind: "manual" },
        { kind: "condition", id: "check", config: { expression: "true" } },
        { kind: "call", id: "yes", title: "Yes" },
        { kind: "call", id: "no", title: "No", x: 300 },
        { kind: "set", id: "tidy", y: 300 },
      ],
      [["start", "check"], ["check", "yes", "true"], ["check", "no", "false"], ["yes", "tidy"]],
    );
    const state = begin(forked);
    const host = new FakeHost({ check: () => ({ output: true, port: "true" }) });
    await advance(state, host);
    expect(state.run.steps.no.status).toBe("skipped");
    retry(state, graphOf([{ kind: "manual" }]));
    // "no" was skipped by a branch, and "tidy" does not act outside the workflow.
    expect(state.run.acted).toEqual([{ id: "yes", title: "Yes" }]);

    const full = begin(forked);
    await advance(full, host);
    full.run.acted = Array.from({ length: 20 }, (_, index) => ({ id: `old${index}`, title: `Old ${index}` }));
    retry(full, graphOf([{ kind: "manual" }]));
    expect(full.run.acted).toHaveLength(20);
    expect(full.run.acted![0]).toEqual({ id: "old1", title: "Old 1" });
    expect(full.run.acted![19]).toEqual({ id: "yes", title: "Yes" });
  });
});

// start → a and start → b, each a step of its own: b runs after a, as a is listed first.
const sideBySide = () =>
  graphOf([{ kind: "manual" }, { kind: "set", id: "a", y: 100 }, { kind: "set", id: "b", x: 300, y: 100 }], [["start", "a"], ["start", "b"]]);

// What a kept step handed on is what a run of the workflow as it now is would have: the steps up
// to the first that changed are kept, in the order the run takes them, and every one after runs.
describe("what a retried run's steps read", () => {
  it("runs again a step that reads a changed one, though nothing connects them", async () => {
    const state = begin(sideBySide());
    let made = 0;
    const host = new FakeHost({ a: () => ({ output: `a${++made}` }), b: (_node, scope) => ({ output: `b read ${String(scope.a)}` }) });
    await advance(state, host);
    expect(state.outputs.b).toBe("b read a1");

    const changed = structuredClone(state.graph);
    changed.nodes.find((node) => node.id === "a")!.config.value = '"changed"';
    expect(retry(state, changed).plan).toEqual({ keep: ["start"], rerun: ["a", "b"] });
    await advance(state, host);
    expect(state.outputs.b).toBe("b read a2");
  });

  it("never shows a step the output a later step handed on before", async () => {
    const state = begin(sideBySide());
    const host = new FakeHost();
    await advance(state, host);

    // a now reads b, which runs after it: a run of the workflow as it is reads null there.
    const changed = structuredClone(state.graph);
    changed.nodes.find((node) => node.id === "a")!.config.value = '"{{ b }}"';
    expect(retry(state, changed).plan).toEqual({ keep: ["start"], rerun: ["a", "b"] });
    await advance(state, host);
    expect(host.scopes.a.b).toBeNull();
  });

  it("runs again everything after a step whose place in the order changed", async () => {
    const state = begin(sideBySide());
    await advance(state, new FakeHost());
    // b now goes first: a read b's output nowhere before, and must not now.
    const changed = structuredClone(state.graph);
    changed.nodes.reverse();
    expect(retry(state, changed).plan).toEqual({ keep: ["start"], rerun: ["b", "a"] });
  });

  // The engine runs one step at a time, so nothing after the step a run stopped at had begun.
  it("runs again, in an unchanged run, the steps rerunOnRetry names and what comes after them", async () => {
    for (const stop of ["a", "b", "c"]) {
      const state = begin(linear());
      await advance(state, new FakeHost({ [stop]: fails("down") }));
      const now: Workflow = { ...state.graph, revision: 8, born: bornAfter({}, state.graph, [], 1), lastModified: 0 };
      const plan = retryPlan(state.run, state.graph, now);
      if ("refused" in plan) throw new Error(plan.refused);
      expect(plan.rerun[0]).toBe(stop);
      expect(plan.rerun.filter((id) => Object.hasOwn(state.run.steps, id))).toEqual(rerunOnRetry(state.run));
    }
  });
});

// What a step reads is the names in its scope as well as the outputs before it: a kept step reads
// none it could not read in the workflow as it is now.
// start → a → b, and a step `optional` connected to nothing, which a reads by name.
const withOptional = () =>
  graphOf(
    [
      { kind: "manual" },
      { kind: "set", id: "a", y: 100, config: { value: "\"{{ get(optional, 'foo', 'fallback') }}\"" } },
      { kind: "set", id: "b", y: 200 },
      { kind: "set", id: "optional", x: 400 },
    ],
    [["start", "a"], ["a", "b"]],
  );

describe("what a retried run's steps read by name", () => {

  it("runs again a step that reads a name no step has any more", async () => {
    const state = begin(withOptional());
    await advance(state, new FakeHost());
    const removed = structuredClone(state.graph);
    removed.nodes = removed.nodes.filter((node) => node.id !== "optional");
    expect(retry(state, removed, { from: "b" }).plan).toEqual({ keep: ["start"], rerun: ["a", "b"] });
  });

  it("runs again a custom step once a step is added or removed anywhere, as its scope has every name", async () => {
    const graph = graphOf([{ kind: "manual" }, { kind: "code", id: "custom", y: 100, config: { step: "echo" } }, { kind: "set", id: "after", y: 200 }], [["start", "custom"], ["custom", "after"]]);
    const state = begin(graph);
    await advance(state, new FakeHost());
    const added = structuredClone(state.graph);
    added.nodes.push({ id: "elsewhere", kind: "set", title: "Elsewhere", x: 900, y: 900, config: { value: "{}" } });
    expect(retry(state, added, { born: { elsewhere: 8 } }).plan).toEqual({ keep: ["start"], rerun: ["custom", "after"] });
  });

  it("runs again a custom step once the workflow lists the same steps in another order, as its scope is in that order", async () => {
    const graph = graphOf([{ kind: "manual" }, { kind: "set", id: "aside", y: 900 }, { kind: "code", id: "custom", y: 100, config: { step: "echo" } }], [["start", "custom"]]);
    const state = begin(graph);
    await advance(state, new FakeHost());
    const moved = structuredClone(state.graph);
    moved.nodes.push(...moved.nodes.splice(1, 1));
    expect(retry(state, moved).plan).toEqual({ keep: ["start"], rerun: ["custom"] });
  });

  it("keeps steps that read by expressions alone when a step is added after them", async () => {
    const state = begin(linear());
    await advance(state, new FakeHost());
    const added = structuredClone(state.graph);
    added.nodes.push({ id: "d", kind: "set", title: "D", x: 0, y: 400, config: { value: '"{{ c }}"' } });
    added.edges.push({ id: "e-d", from: "c", port: "out", to: "d" });
    expect(retry(state, added, { born: { d: 8 } }).plan).toEqual({ keep: ["start", "a", "b", "c"], rerun: ["d"] });
  });
});

/** A run of `retryable()` that took the true branch and succeeded, with the plan a retry makes in `graph`. */
async function planned(change: (graph: Graph) => void, options: { from?: string; born?: Record<string, number> } = {}) {
  const state = begin(retryable());
  await advance(state, new FakeHost({ check: () => ({ output: { result: true }, port: "true" }) }));
  expect(state.run.status).toBe("succeeded");
  const graph = structuredClone(state.graph);
  change(graph);
  const now: Workflow = { ...graph, revision: 8, born: { ...bornAfter({}, graph, [], 1), ...options.born }, lastModified: 0 };
  return retryPlan(state.run, state.graph, now, options.from);
}

const nodeIn = (graph: Graph, id: string) => graph.nodes.find((node) => node.id === id)!;

describe("retryPlan", () => {
  it("keeps every step of an unchanged run, and runs nothing again", async () => {
    expect(await planned(() => {})).toEqual({ keep: ["start", "check", "yes", "a", "b"], rerun: [] });
  });

  it("ignores a step's title and position", async () => {
    expect(await planned((graph) => Object.assign(nodeIn(graph, "a"), { title: "Renamed", x: 900, y: 900 }))).toEqual({ keep: ["start", "check", "yes", "a", "b"], rerun: [] });
  });

  it("runs again a step whose settings or continueOnError changed, and all after it", async () => {
    expect(await planned((graph) => (nodeIn(graph, "a").config.value = '"x"'))).toEqual({ keep: ["start", "check", "yes"], rerun: ["a", "b"] });
    expect(await planned((graph) => (nodeIn(graph, "a").continueOnError = true))).toEqual({ keep: ["start", "check", "yes"], rerun: ["a", "b"] });
  });

  it("reads a setting a step was kept without as its default", async () => {
    // As a workflow kept before the approval's "Show the reviewer" was added holds it.
    const all = { keep: ["start", "check", "yes", "a", "b"], rerun: [] };
    expect(await planned((graph) => delete (nodeIn(graph, "a").config as Record<string, unknown>).value)).toEqual(all);
    expect(await planned((graph) => (nodeIn(graph, "a").config.value = '"other"'))).not.toEqual(all);
  });

  it("runs again a step whose connections into it changed", async () => {
    const plan = await planned((graph) => graph.edges.push({ id: "e-new", from: "check", port: "false", to: "a" }));
    expect(plan).toEqual({ keep: ["start", "check", "yes"], rerun: ["a", "b"] });
  });

  it("runs again a step put in another's place under its name", async () => {
    expect(await planned(() => {}, { born: { a: 8 } })).toEqual({ keep: ["start", "check", "yes"], rerun: ["a", "b"] });
  });

  // A changed condition may take the other branch: what either branch leads to waits on it.
  it("decides a branch again when the step it leaves from runs again", async () => {
    expect(await planned((graph) => (nodeIn(graph, "check").config.expression = "false"))).toEqual({ keep: ["start"], rerun: ["check", "yes", "no", "a", "b"] });
  });

  it("knows a skipped branch stays skipped, though a step on it changed", async () => {
    expect(await planned((graph) => (nodeIn(graph, "no").config.value = '"changed"'))).toEqual({ keep: ["start", "check", "yes", "a", "b"], rerun: [] });
  });

  it("runs a step added after a kept one", async () => {
    const plan = await planned((graph) => {
      graph.nodes.push({ id: "c", kind: "set", title: "C", x: 0, y: 500, config: { value: "{}" } });
      graph.edges.push({ id: "e-c", from: "b", port: "out", to: "c" });
    }, { born: { c: 8 } });
    expect(plan).toEqual({ keep: ["start", "check", "yes", "a", "b"], rerun: ["c"] });
  });

  it("runs again from the step named, with all after it", async () => {
    expect(await planned(() => {}, { from: "yes" })).toEqual({ keep: ["start", "check"], rerun: ["yes", "a", "b"] });
  });

  it("refuses to run again from the trigger, a step the run does not reach, or one its branch skips", async () => {
    expect(await planned(() => {}, { from: "start" })).toEqual({ refused: expect.stringMatching(/name a step after it/) });
    expect(await planned(() => {}, { from: "__proto__" })).toEqual({ refused: expect.stringMatching(/no step named "__proto__"/) });
    expect(await planned(() => {}, { from: "no" })).toEqual({ refused: expect.stringMatching(/"no" would not run again/) });
  });

  it("refuses when the trigger is no longer the step the run started from", async () => {
    expect(await planned(() => {}, { born: { start: 8 } })).toEqual({ refused: expect.stringMatching(/"start", has since been removed, renamed or replaced/) });
  });

  it("refuses a run in progress or waiting", () => {
    const state = begin(linear());
    const now: Workflow = { ...state.graph, revision: 8, born: bornAfter({}, state.graph, [], 1), lastModified: 0 };
    expect(retryPlan(state.run, state.graph, now)).toEqual({ refused: expect.stringMatching(/in progress/) });
  });
});

async function parked() {
  const state = begin(linear());
  await advance(state, new FakeHost({ a: () => ({ wait: { kind: "agent", chatToken: "t", attempt: "a1" } }) }));
  return state;
}

describe("halt", () => {
  it("cancels a waiting run, marking its step not done", async () => {
    const state = await parked();
    halt(state, "cancelled", 9_000);
    expect(state.run.steps.a).toEqual({ status: "skipped", startedAt: 2_000, finishedAt: 9_000 });
    expect(state.run).toMatchObject({ status: "cancelled", finishedAt: 9_000 });
    expect(state.run).not.toHaveProperty("error");
    expect(state.run.steps.start.status).toBe("succeeded");
  });

  it("fails a run with the reason given, on its running or waiting step", async () => {
    const state = await parked();
    state.run.steps.b = { status: "running", startedAt: 2_000 };
    halt(state, "failed", 9_000, "The server restarted.");
    expect(state.run.steps.a).toEqual({ status: "failed", startedAt: 2_000, finishedAt: 9_000, error: "The server restarted." });
    expect(state.run.steps.b).toMatchObject({ status: "failed", error: "The server restarted." });
    expect(state.run).toMatchObject({ status: "failed", finishedAt: 9_000, error: "The server restarted." });
  });

  it("says why a step failed when no reason is given", async () => {
    const state = await parked();
    halt(state, "failed", 9_000);
    expect(state.run.steps.a).toMatchObject({ status: "failed", error: "The step did not finish." });
    expect(state.run.steps.a).not.toHaveProperty("wait");
  });
});
