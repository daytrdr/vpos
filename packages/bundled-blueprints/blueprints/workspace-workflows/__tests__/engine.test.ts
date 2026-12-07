// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  advance,
  errorMessage,
  halt,
  MAX_OUTPUT_CHARS,
  prepareRetry,
  preview,
  PREVIEW_CHARS,
  resume,
  scopeFor,
  startRun,
  toJson,
  type EngineHost,
  type RunState,
  type StepOutcome,
} from "../files/lib/engine.ts";
import type { Scope } from "../files/lib/expr.ts";
import { applyOps } from "../files/lib/graph.ts";
import type { Graph, JsonValue, NodeInput, Run, WorkflowNode } from "../files/lib/protocol.ts";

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
  outputs: Record<string, JsonValue> = {};
  /** Each saved run, with the step outputs saved by then. */
  saves: { run: Run; outputsSaved: string[] }[] = [];

  constructor(script: Record<string, Script> = {}) {
    this.script = script;
  }

  async execute(node: WorkflowNode, scope: Scope, run: Run): Promise<StepOutcome> {
    this.executed.push(node.id);
    this.scopes[node.id] = scope;
    const step = this.script[node.id];
    return step ? step(node, scope, run) : { output: `${node.id} done` };
  }

  async save(state: RunState): Promise<void> {
    this.saves.push({ run: structuredClone(state.run), outputsSaved: Object.keys(this.outputs) });
  }

  async saveOutput(_state: RunState, nodeId: string, output: JsonValue): Promise<void> {
    this.outputs[nodeId] = output;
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

  it("stops 32 levels down", () => {
    // A plain value that deep is kept; a container is not opened.
    expect(dig(toJson(nest(32, "leaf")), 32)).toBe("leaf");
    expect(dig(toJson(nest(40, "leaf")), 32)).toBe("[nested too deeply]");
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
      steps: { start: { status: "succeeded", startedAt: 1_000, finishedAt: 1_000, output: preview({ when: "1970-01-01T00:00:00.000Z" }) } },
    });
    expect(state.outputs).toEqual({ start: { when: "1970-01-01T00:00:00.000Z" } });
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
    });
    expect(state.outputs).toEqual({ start: { n: 1 }, ...host.outputs });
    expect(host.last).toEqual(state.run);
  });

  // A reader that sees a step finished must be able to load its output.
  it("saves each output before the save that reports its step finished", async () => {
    const state = begin(linear());
    const host = new FakeHost();
    await advance(state, host);
    for (const { run, outputsSaved } of host.saves) {
      for (const [id, step] of Object.entries(run.steps)) {
        if (id !== "start" && step.status === "succeeded") expect(outputsSaved, id).toContain(id);
      }
    }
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
      expect(host.outputs).toEqual({});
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
      expect(state.run.steps.a).toEqual({ status: "failed", startedAt: 2_000, finishedAt: 2_000, error: "boom", continued: true, output: preview({ error: "boom" }) });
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
  });

  it("parks the run when a step has to wait, keeping what it waits for", async () => {
    const state = begin(linear());
    const host = new FakeHost({ a: () => ({ wait: { kind: "approval", message: "Ship it?" }, input: { message: "Ship it?" } }) });
    await advance(state, host);
    expect(host.executed).toEqual(["a"]);
    expect(state.run.status).toBe("waiting");
    expect(state.run.finishedAt).toBeUndefined();
    expect(state.run.steps.a).toEqual({ status: "waiting", startedAt: 2_000, wait: { kind: "approval", message: "Ship it?" }, input: preview({ message: "Ship it?" }) });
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
      host.saveOutput = async (_state, nodeId, output) => {
        host.outputs[nodeId] = output;
        if (nodeId === "a") host.stopped = true;
      };
      await advance(state, host);
      expect(host.executed).toEqual(["a"]);
      expect(statuses(state)).toEqual({ start: "succeeded", a: "succeeded" });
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
      expect(host.outputs).toEqual({ a: "a done" });
      expect(state.run.steps).not.toHaveProperty("b");

      prepareRetry(state);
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
          return { wait: { kind: "approval", message: "OK?" } };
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
  const host = new FakeHost({ ok: () => ({ wait: { kind: "approval", message: "Approve?" } }) });
  await advance(state, host);
  expect(state.run.status).toBe("waiting");
  return { state, host };
}

describe("resume", () => {
  it("settles the waiting step with an output and port, and runs on", async () => {
    const { state, host } = await waiting(approval());
    host.time = 5_000;
    await resume(state, host, "ok", { output: { approved: true }, port: "approved" });
    expect(state.run.steps.ok).toEqual({ status: "succeeded", startedAt: 2_000, finishedAt: 5_000, output: preview({ approved: true }), port: "approved" });
    expect(statuses(state)).toMatchObject({ yes: "succeeded", no: "skipped" });
    expect(host.outputs.ok).toEqual({ approved: true });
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
  it("forgets the failed step, keeps what finished and what a branch skipped, and runs on", async () => {
    const state = begin(retryable());
    let attempts = 0;
    const host = new FakeHost({
      check: () => ({ output: { result: true }, port: "true" }),
      a: () => (++attempts === 1 ? Promise.reject(new Error("flaky")) : { output: { attempt: attempts } }),
    });
    await advance(state, host);
    expect(state.run.status).toBe("failed");

    prepareRetry(state);
    expect(state.run.status).toBe("running");
    expect(state.run).not.toHaveProperty("finishedAt");
    expect(state.run).not.toHaveProperty("error");
    expect(statuses(state)).toEqual({ start: "succeeded", check: "succeeded", yes: "succeeded", no: "skipped" });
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
        return host.stopped ? { wait: { kind: "approval", message: "OK?" } } : { output: "yes done" };
      },
    });
    await advance(state, host);
    expect(state.run.steps.yes).toMatchObject({ status: "skipped", finishedAt: 2_000 });
    // A step whose driver vanished mid-run.
    state.run.steps.a = { status: "running", startedAt: 2_000 };

    prepareRetry(state);
    expect(statuses(state)).toEqual({ start: "succeeded", check: "succeeded" });

    host.stopped = false;
    host.executed = [];
    await advance(state, host);
    expect(host.executed).toEqual(["yes", "a", "b"]);
    expect(statuses(state)).toMatchObject({ yes: "succeeded", no: "skipped" });
    expect(state.run.status).toBe("succeeded");
  });

  it("refuses a run that did not fail or get cancelled", async () => {
    const state = begin(linear());
    expect(() => prepareRetry(state)).toThrow(/Only a failed or cancelled run/);
    await advance(state, new FakeHost());
    expect(() => prepareRetry(state)).toThrow(/Only a failed or cancelled run/);
    const waitingRun = begin(linear());
    await advance(waitingRun, new FakeHost({ a: () => ({ wait: { kind: "agent", attempt: "a1" } }) }));
    expect(() => prepareRetry(waitingRun)).toThrow(/Only a failed or cancelled run/);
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
