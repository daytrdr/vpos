// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  bornAfter,
  applyOps,
  checkGraph,
  checkNodeId,
  cleanConfig,
  fieldApplies,
  findCycle,
  freshNodeId,
  isTrigger,
  kindSpec,
  KINDS,
  MAX_EDGES,
  MAX_NODES,
  MAX_SETTING_CHARS,
  problemsIn,
  problemsMessage,
  runOrder,
  settingProblem,
  starterGraph,
  upstreamOf,
} from "../files/lib/graph.ts";
import { autoLayout } from "../files/lib/geometry.ts";
import type { EdgeInput, Graph, GraphOp, NodeInput, NodeKind, WorkflowEdge, WorkflowNode } from "../files/lib/protocol.ts";

// The workflow graph's rules: the kinds of node, how settings are cleaned, how an edit is applied
// (all or nothing), and the order a run visits nodes in.

const empty = (): Graph => ({ nodes: [], edges: [] });

/** The graph `ops` build from nothing. */
const build = (...ops: GraphOp[]): Graph => applyOps(empty(), ops).graph;

/** A graph of `nodes` joined by `edges` (`[from, to, port?]`), built the way an edit builds one. */
function graphOf(nodes: NodeInput[], edges: [string, string, string?][] = []): Graph {
  const inputs: EdgeInput[] = edges.map(([from, to, port]) => ({ from, to, port }));
  return build({ op: "replace", nodes, edges: inputs });
}

/** A hand-made node, for graphs too large to build one edit at a time. */
const raw = (id: string, kind: NodeKind = "set", x = 0, y = 0): WorkflowNode => ({ id, kind, title: id, x, y, config: cleanConfig(kind) });
const rawEdge = (from: string, to: string, port = "out"): WorkflowEdge => ({ id: `${from}-${port}-${to}`, from, port, to });

const nodeIn = (graph: Graph, id: string) => graph.nodes.find((node) => node.id === id);
const links = (graph: Graph) => graph.edges.map((edge) => `${edge.from}.${edge.port}>${edge.to}`).toSorted();

describe("KINDS", () => {
  it("gives every kind at least one output port, with unique ids", () => {
    for (const spec of KINDS) {
      expect(spec.ports.length, spec.kind).toBeGreaterThan(0);
      expect(new Set(spec.ports.map((port) => port.id)).size, spec.kind).toBe(spec.ports.length);
    }
  });

  it("lists each kind once, and looks each up by name", () => {
    expect(new Set(KINDS.map((spec) => spec.kind)).size).toBe(KINDS.length);
    for (const spec of KINDS) expect(kindSpec(spec.kind)).toBe(spec);
  });

  // The engine and the editor both rely on exactly these three starting runs.
  it("has exactly manual, schedule and event as triggers", () => {
    const triggers = KINDS.filter((spec) => spec.group === "trigger").map((spec) => spec.kind);
    expect(triggers.toSorted()).toEqual(["event", "manual", "schedule"]);
    for (const spec of KINDS) expect(isTrigger(spec.kind)).toBe(triggers.includes(spec.kind));
  });

  it("throws on a kind that does not exist", () => {
    expect(() => kindSpec("loop")).toThrow(/Unknown kind of step: "loop"/);
  });

  it("gives every field a unique key and a default its own type keeps", () => {
    for (const spec of KINDS) {
      expect(new Set(spec.fields.map((field) => field.key)).size, spec.kind).toBe(spec.fields.length);
      const defaults = Object.fromEntries(spec.fields.map((field) => [field.key, field.default]));
      // Cleaning the defaults changes nothing, so each is a value of its field's type.
      expect(cleanConfig(spec.kind, defaults), spec.kind).toEqual(defaults);
      for (const field of spec.fields) {
        const label = `${spec.kind}.${field.key}`;
        if (field.type === "boolean") expect(typeof field.default, label).toBe("boolean");
        else if (field.type === "number") {
          expect(typeof field.default, label).toBe("number");
          expect(field.default as number, label).toBeGreaterThanOrEqual(field.min ?? -Infinity);
          expect(field.default as number, label).toBeLessThanOrEqual(field.max ?? Infinity);
        } else expect(typeof field.default, label).toBe("string");
        if (field.type === "select") expect(field.options?.map(([value]) => value), label).toContain(field.default);
        // A `when` names a sibling setting.
        if (field.when) expect(spec.fields.map((each) => each.key), label).toContain(field.when.key);
      }
    }
  });
});

describe("fieldApplies", () => {
  const fields = kindSpec("schedule").fields;
  const field = (key: string) => fields.find((each) => each.key === key)!;

  it("applies a field with no `when` whatever the settings", () => {
    expect(fieldApplies(field("cadence"), {})).toBe(true);
  });

  it("applies a field with a `when` only while its setting holds one of the values", () => {
    expect(fieldApplies(field("everyMinutes"), { cadence: "interval" })).toBe(true);
    expect(fieldApplies(field("everyMinutes"), { cadence: "daily" })).toBe(false);
    expect(fieldApplies(field("hour"), { cadence: "weekly" })).toBe(true);
    expect(fieldApplies(field("hour"), { cadence: "hourly" })).toBe(false);
    expect(fieldApplies(field("days"), {})).toBe(false);
  });
});

describe("checkNodeId", () => {
  it("accepts a lowercase identifier of up to 40 characters", () => {
    for (const id of ["a", "fetch_issue", "step2", "a".repeat(40)]) expect(checkNodeId(id), id).toBeNull();
  });

  it("refuses anything else", () => {
    for (const id of ["", "Fetch", "1a", "_a", "a-b", "a b", "a".repeat(41), 5, null, undefined]) {
      expect(checkNodeId(id), String(id)).toMatch(/starts with a lowercase letter/);
    }
  });

  // Each is a name an expression already reads something else by.
  it("refuses the reserved names", () => {
    for (const id of ["trigger", "run", "true", "false", "null"]) expect(checkNodeId(id), id).toMatch(/reserved/);
  });
});

// One setting, as cleanConfig reads it.
const json = (value: unknown) => cleanConfig("ai", { json: value }).json;
const schedule = (config: Record<string, unknown>) => cleanConfig("schedule", config);
const days = (value: unknown) => cleanConfig("schedule", { days: value }).days;

describe("checkNodeId: inherited names", () => {
  // A run keeps its steps by name in a plain object, where "constructor" is always there to read.
  it("refuses a name every object inherits", () => {
    expect(checkNodeId("constructor")).toMatch(/reserved name/);
    expect(() => build({ op: "addNode", node: { kind: "set", id: "constructor" } })).toThrow(/reserved name/);
  });
});

// Text of exactly the length a setting may have, `text` giving it around its padding.
function filled(text: (padding: string) => string): string {
  return text("x".repeat(20_000 - text("").length));
}

describe("cleanConfig", () => {
  it("fills every declared setting with its default", () => {
    expect(cleanConfig("ai")).toEqual({ binding: "", prompt: "", system: "", json: false });
    expect(cleanConfig("schedule")).toEqual({
      binding: "SCHEDULER",
      cadence: "daily",
      everyMinutes: 60,
      days: "MO,TU,WE,TH,FR",
      hour: 9,
      minute: 0,
      timeZone: "",
    });
  });

  it("drops settings the kind does not declare", () => {
    expect(cleanConfig("set", { value: "1", extra: 2 })).toEqual({ value: "1" });
  });

  it("takes null as the default", () => {
    expect(cleanConfig("agent", { title: null, wait: null })).toMatchObject({ title: "Workflow step", wait: true });
  });

  it("keeps a setting from the base unless one is given", () => {
    const base = { binding: "AI", prompt: "old", system: "be brief", json: true };
    expect(cleanConfig("ai", { prompt: "new" }, base)).toEqual({ ...base, prompt: "new" });
  });

  it("reads a boolean as true only from true or \"true\"", () => {
    expect(json(true)).toBe(true);
    expect(json("true")).toBe(true);
    expect(json("yes")).toBe(false);
    expect(json(1)).toBe(false);
    expect(json(false)).toBe(false);
  });

  it("rounds a number into its bounds, and falls back to the default for a non-number", () => {
    expect(schedule({ everyMinutes: "15.6" }).everyMinutes).toBe(16);
    expect(schedule({ everyMinutes: 0 }).everyMinutes).toBe(1);
    expect(schedule({ everyMinutes: 1e9 }).everyMinutes).toBe(525_600);
    expect(schedule({ everyMinutes: "soon" }).everyMinutes).toBe(60);
    expect(schedule({ hour: 30, minute: -5 })).toMatchObject({ hour: 23, minute: 0 });
  });

  it("keeps a select's value only when it is one of the options", () => {
    expect(cleanConfig("schedule", { cadence: "weekly" }).cadence).toBe("weekly");
    expect(cleanConfig("schedule", { cadence: "monthly" }).cadence).toBe("daily");
  });

  it("reads weekdays from text or a list, in week order, dropping what is not a day", () => {
    expect(days(["fr", " mo", "we "])).toBe("MO,WE,FR");
    expect(days("su,xx,MO,mo")).toBe("MO,SU");
    expect(days("")).toBe("");
  });

  // An agent may pass the value itself rather than its JSON text.
  it("takes a json or data setting as text, or as a value it writes out", () => {
    expect(cleanConfig("set", { value: '{"a": 1}' }).value).toBe('{"a": 1}');
    expect(cleanConfig("set", { value: { a: [1] } }).value).toBe(JSON.stringify({ a: [1] }, null, 2));
    expect(cleanConfig("manual", { input: [1, 2] }).input).toBe(JSON.stringify([1, 2], null, 2));
  });

  // A setting cut short would be saved as something its author never wrote: JSON broken off
  // mid-value, a prompt without its end. One too long is refused instead.
  it("takes other settings as text, and refuses one longer than 20,000 characters", () => {
    expect(cleanConfig("call", { method: 42 }).method).toBe("42");
    expect(cleanConfig("ai", { prompt: "x".repeat(20_000) }).prompt).toBe("x".repeat(20_000));
    expect(() => cleanConfig("ai", { prompt: "x".repeat(20_001) })).toThrow("Prompt is too long: a setting may hold 20,000 characters, and this is 20,001. It was not saved.");
    expect(() => cleanConfig("set", { value: Array.from({ length: 5_000 }, (_, n) => n) })).toThrow(/Value is too long: a setting may hold 20,000 characters/);
    // What is already saved is not measured again when another setting changes.
    expect(cleanConfig("ai", { system: "Be brief." }, { prompt: "x".repeat(20_000) }).prompt).toHaveLength(20_000);
  });

  // A rename writes the new name into every setting that reads the step, and one that fit may
  // then not. Saved so, the step could not be edited, copied or loaded back again: the rename is
  // refused instead, with the workflow as it was.
  it("refuses a rename that would make a setting that reads the step too long", () => {
    const cases: Array<[NodeKind, string, string, string]> = [
      ["ai", "prompt", "Prompt", filled((padding) => `${padding}{{a}}`)],
      ["call", "args", "Arguments", filled((padding) => `["${padding}{{ a.name }}"]`)],
      ["condition", "expression", "Is true when", filled((padding) => `a == "${padding}"`)],
    ];
    for (const [kind, key, label, text] of cases) {
      expect(text).toHaveLength(20_000);
      const before = applyOps(starterGraph(), [
        { op: "addNode", node: { id: "a", kind: "set" } },
        { op: "addNode", node: { id: "reader", kind, config: { [key]: text } } },
      ]).graph;
      expect(() => applyOps(before, [{ op: "updateNode", id: "a", patch: { id: "longer", title: "Renamed" } }]))
        .toThrow(`Renaming "a" to "longer" would make ${label} of "reader" too long: a setting may hold 20,000 characters, and it would be 20,005. Nothing was changed.`);
      expect(before.nodes.map((node) => node.id)).toEqual(["start", "a", "reader"]);
      expect(nodeIn(before, "reader")?.config[key]).toBe(text);

      // A name no longer than the one it replaces fits, and the step can be edited and copied
      // afterwards, and the workflow loaded back.
      const after = applyOps(before, [{ op: "updateNode", id: "a", patch: { id: "b" } }]).graph;
      expect(nodeIn(after, "reader")?.config[key]).toHaveLength(20_000);
      const edited = applyOps(after, [
        { op: "updateNode", id: "reader", patch: { title: "Edited", config: {} } },
        { op: "addNode", node: { id: "copy", kind, config: nodeIn(after, "reader")!.config } },
      ]).graph;
      expect(edited.nodes.map((node) => node.id)).toEqual(["start", "b", "reader", "copy"]);
      expect(applyOps(starterGraph(), [{ op: "replace", nodes: after.nodes, edges: after.edges }]).graph.nodes).toEqual(after.nodes);

      // Room made, the longer name goes in.
      const shorter = applyOps(before, [{ op: "updateNode", id: "reader", patch: { config: { [key]: text.replace("xxxxx", "") } } }]).graph;
      const done = applyOps(shorter, [{ op: "updateNode", id: "a", patch: { id: "longer" } }]).graph;
      expect(String(nodeIn(done, "reader")?.config[key])).toHaveLength(20_000);
      expect(String(nodeIn(done, "reader")?.config[key])).toContain("longer");
    }
  });

  it("leaves a step as it was when an edit gives it a setting that is too long", () => {
    const before = applyOps(starterGraph(), [{ op: "addNode", node: { id: "ask", kind: "ai", title: "Ask", config: { prompt: "Hello" } } }]).graph;
    expect(() => applyOps(before, [
      { op: "updateNode", id: "ask", patch: { title: "Changed", config: { prompt: "x".repeat(20_001) } } },
    ])).toThrow(/Prompt is too long/);
    expect(before.nodes.find((node) => node.id === "ask")).toMatchObject({ title: "Ask", config: { prompt: "Hello" } });
  });
});

describe("freshNodeId", () => {
  it("names a node after its kind, numbering from 2 past the names taken", () => {
    expect(freshNodeId("call", [])).toBe("call");
    expect(freshNodeId("call", ["call"])).toBe("call_2");
    expect(freshNodeId("call", new Set(["call", "call_2", "call_4"]))).toBe("call_3");
  });

  it("names a manual trigger `start`", () => {
    expect(freshNodeId("manual", [])).toBe("start");
    expect(freshNodeId("manual", ["start"])).toBe("start_2");
  });
});

describe("applyOps: nodes", () => {
  it("adds a node with every setting left to its default", () => {
    const { graph, created } = applyOps(empty(), [{ op: "addNode", node: { kind: "call" } }]);
    expect(created).toEqual(["call"]);
    expect(graph).toEqual({
      nodes: [{ id: "call", kind: "call", title: "Call a connection", x: 0, y: 0, config: { binding: "", method: "", args: "[]" } }],
      edges: [],
    });
  });

  it("names nodes of one kind apart, and reports them in the order added", () => {
    const { created } = applyOps(empty(), [
      { op: "addNode", node: { kind: "set" } },
      { op: "addNode", node: { kind: "manual" } },
      { op: "addNode", node: { kind: "set" } },
    ]);
    expect(created).toEqual(["set", "start", "set_2"]);
  });

  it("trims and cuts a title, falling back to the kind's label", () => {
    const graph = build(
      { op: "addNode", node: { kind: "set", id: "a", title: "  Pick  " } },
      { op: "addNode", node: { kind: "set", id: "b", title: "t".repeat(100) } },
      { op: "addNode", node: { kind: "set", id: "c", title: "   " } },
    );
    expect(graph.nodes.map((node) => node.title)).toEqual(["Pick", "t".repeat(80), "Set data"]);
  });

  it("rounds a position and keeps it on the canvas", () => {
    const graph = build(
      { op: "addNode", node: { kind: "set", id: "a", x: 10.6, y: -3.2 } },
      { op: "addNode", node: { kind: "set", id: "b", x: 1e9, y: -1e9 } },
      { op: "addNode", node: { kind: "set", id: "c", x: Number.NaN } },
    );
    expect(graph.nodes.map(({ x, y }) => [x, y])).toEqual([[11, -3], [100_000, -100_000], [0, 0]]);
  });

  it("marks continueOnError only when it is on", () => {
    const graph = build(
      { op: "addNode", node: { kind: "set", id: "a", continueOnError: true } },
      { op: "addNode", node: { kind: "set", id: "b", continueOnError: false } },
    );
    expect(nodeIn(graph, "a")?.continueOnError).toBe(true);
    expect(nodeIn(graph, "b")).not.toHaveProperty("continueOnError");
  });

  it("refuses a taken name, a malformed name and an unknown kind", () => {
    const graph = build({ op: "addNode", node: { kind: "set", id: "a" } });
    expect(() => applyOps(graph, [{ op: "addNode", node: { kind: "set", id: "a" } }])).toThrow(/already a step named "a"/);
    expect(() => applyOps(graph, [{ op: "addNode", node: { kind: "set", id: "Bad" } }])).toThrow(/starts with a lowercase letter/);
    expect(() => applyOps(graph, [{ op: "addNode", node: { kind: "set", id: "run" } }])).toThrow(/reserved/);
    expect(() => applyOps(graph, [{ op: "addNode", node: { kind: "loop" as NodeKind } }])).toThrow(/Unknown kind/);
  });

  it("updates a node's title, position and flags, merging its settings", () => {
    const graph = build({ op: "addNode", node: { kind: "ai", id: "ask", config: { binding: "AI", prompt: "old", json: true }, continueOnError: true } });
    const updated = applyOps(graph, [{ op: "updateNode", id: "ask", patch: { title: "Ask", x: 40.4, config: { prompt: "new", stray: 1 }, continueOnError: false } }]);
    expect(updated.created).toEqual([]);
    expect(updated.graph.nodes).toEqual([
      { id: "ask", kind: "ai", title: "Ask", x: 40, y: 0, config: { binding: "AI", prompt: "new", system: "", json: true } },
    ]);
    const blank = applyOps(updated.graph, [{ op: "updateNode", id: "ask", patch: { title: " ", continueOnError: true } }]).graph;
    expect(blank.nodes[0]).toMatchObject({ title: "Ask AI", continueOnError: true, config: updated.graph.nodes[0].config });
  });

  it("refuses to update a node that does not exist", () => {
    expect(() => applyOps(starterGraph(), [{ op: "updateNode", id: "nope", patch: { title: "x" } }])).toThrow(/no step named "nope"/);
  });

  // A rename has to follow the name everywhere it is read, or a later step reads null.
  it("renames a node in its edges and in other nodes' templates and expressions", () => {
    const graph = graphOf(
      [
        { kind: "manual" },
        { kind: "call", id: "fetch", config: { binding: "GH", method: "fetch", args: '["{{ trigger.id }}", "{{ fetch }}"]' } },
        { kind: "ai", id: "note", config: { prompt: "Summarize {{ fetch.title }} for fetch", system: "{{fetch_all}}" } },
        { kind: "condition", id: "check", config: { expression: "fetch.ok && trigger.x" } },
        { kind: "set", id: "keep", config: { value: '{"a": "{{fetch}}"}' } },
      ],
      [["start", "fetch"], ["fetch", "note"], ["fetch", "check"], ["check", "keep", "false"]],
    );
    const renamed = applyOps(graph, [{ op: "updateNode", id: "fetch", patch: { id: "issue", title: "Issue" } }]).graph;
    // The renamed node keeps its place.
    expect(renamed.nodes.map((node) => node.id)).toEqual(["start", "issue", "note", "check", "keep"]);
    expect(nodeIn(renamed, "issue")).toMatchObject({ title: "Issue", kind: "call" });
    expect(links(renamed)).toEqual(["check.false>keep", "issue.out>check", "issue.out>note", "start.out>issue"]);
    // Its own json setting reads its old name too; a text setting is not an expression.
    expect(nodeIn(renamed, "issue")?.config).toEqual({ binding: "GH", method: "fetch", args: '["{{ trigger.id }}", "{{ issue }}"]' });
    expect(nodeIn(renamed, "note")?.config).toMatchObject({ prompt: "Summarize {{ issue.title }} for fetch", system: "{{fetch_all}}" });
    expect(nodeIn(renamed, "check")?.config.expression).toBe("issue.ok && trigger.x");
    expect(nodeIn(renamed, "keep")?.config.value).toBe('{"a": "{{issue}}"}');
  });

  it("refuses a rename to a taken, malformed or reserved name", () => {
    const graph = graphOf([{ kind: "manual" }, { kind: "set", id: "a" }]);
    expect(() => applyOps(graph, [{ op: "updateNode", id: "a", patch: { id: "start" } }])).toThrow(/already a step named "start"/);
    expect(() => applyOps(graph, [{ op: "updateNode", id: "a", patch: { id: "A" } }])).toThrow(/starts with a lowercase letter/);
    expect(() => applyOps(graph, [{ op: "updateNode", id: "a", patch: { id: "trigger" } }])).toThrow(/reserved/);
  });

  it("moves the nodes it names, passing over one that is gone", () => {
    const graph = graphOf([{ kind: "set", id: "a" }, { kind: "set", id: "b", x: 5, y: 6 }]);
    const moved = applyOps(graph, [{ op: "moveNodes", positions: { a: { x: 10.4, y: 20.6 }, gone: { x: 1, y: 1 } } }]).graph;
    expect(moved.nodes.map(({ id, x, y }) => [id, x, y])).toEqual([["a", 10, 21], ["b", 5, 6]]);
  });

  // An agent's JSON may carry `"x": null` for "leave it": that must not read as 0.
  it("keeps a node where it is when a position is not a number", () => {
    const graph = graphOf([{ kind: "set", id: "a", x: 50, y: 60 }]);
    const patch = { x: null, y: "" } as unknown as { x: number; y: number };
    expect(applyOps(graph, [{ op: "updateNode", id: "a", patch }]).graph.nodes[0]).toMatchObject({ x: 50, y: 60 });
    expect(applyOps(graph, [{ op: "moveNodes", positions: { a: patch } }]).graph.nodes[0]).toMatchObject({ x: 50, y: 60 });
    const text = { x: "72", y: 8 } as unknown as { x: number; y: number };
    expect(applyOps(graph, [{ op: "updateNode", id: "a", patch: text }]).graph.nodes[0]).toMatchObject({ x: 72, y: 8 });
  });

  // The caller selects what an edit created, so the name has to be the one the node ends with.
  it("reports a node added and renamed in one batch by its final name", () => {
    const { created } = applyOps({ nodes: [], edges: [] }, [
      { op: "addNode", node: { kind: "set" } },
      { op: "updateNode", id: "set", patch: { id: "renamed" } },
    ]);
    expect(created).toEqual(["renamed"]);
  });

  it("removes nodes with every edge into or out of them", () => {
    const graph = graphOf(
      [{ kind: "manual" }, { kind: "set", id: "a" }, { kind: "set", id: "b" }, { kind: "set", id: "c" }],
      [["start", "a"], ["a", "b"], ["b", "c"], ["start", "c"]],
    );
    const removed = applyOps(graph, [{ op: "removeNodes", ids: ["b"] }]).graph;
    expect(removed.nodes.map((node) => node.id)).toEqual(["start", "a", "c"]);
    expect(links(removed)).toEqual(["start.out>a", "start.out>c"]);
  });
});

const base = () => graphOf([{ kind: "manual" }, { kind: "condition", id: "check" }, { kind: "set", id: "a" }, { kind: "set", id: "b" }]);

describe("applyOps: renaming in JSON settings", () => {
  it("renames what a JSON setting reads, through its escaped quotes", () => {
    const graph = graphOf(
      [{ kind: "manual" }, { kind: "set", id: "fetch" }, { kind: "call", id: "post", config: { args: '["{{ get(fetch, \\"title\\") }}"]' } }],
      [["start", "fetch"], ["fetch", "post"]],
    );
    const next = applyOps(graph, [{ op: "updateNode", id: "fetch", patch: { id: "source" } }]).graph;
    expect(next.nodes.find((node) => node.id === "post")!.config.args).toBe('["{{ get(source, \\"title\\") }}"]');
  });
});

describe("applyOps: edges", () => {
  it("connects from a node's first output unless told which", () => {
    const graph = applyOps(base(), [
      { op: "addEdge", from: "start", to: "check" },
      { op: "addEdge", from: "check", to: "a" },
      { op: "addEdge", from: "check", to: "b", port: "false" },
    ]).graph;
    expect(links(graph)).toEqual(["check.false>b", "check.true>a", "start.out>check"]);
    expect(new Set(graph.edges.map((edge) => edge.id)).size).toBe(3);
  });

  it("leaves a connection that is already there alone", () => {
    const once = applyOps(base(), [{ op: "addEdge", from: "check", to: "a", port: "true" }]).graph;
    const twice = applyOps(once, [{ op: "addEdge", from: "check", to: "a" }]).graph;
    expect(twice.edges).toEqual(once.edges);
    // The same pair from another output is a different connection.
    expect(applyOps(once, [{ op: "addEdge", from: "check", to: "a", port: "false" }]).graph.edges).toHaveLength(2);
  });

  it("refuses an edge a run could not follow", () => {
    const graph = base();
    const add = (from: string, to: string, port?: string) => () => applyOps(graph, [{ op: "addEdge", from, to, port }]);
    expect(add("a", "a")).toThrow(/cannot connect to itself/);
    expect(add("a", "nope")).toThrow(/no step named "nope"/);
    expect(add("nope", "a")).toThrow(/no step named "nope"/);
    expect(add("check", "a", "maybe")).toThrow(/has no "maybe" output/);
    expect(add("a", "b", "true")).toThrow(/has no "true" output/);
    expect(add("a", "start")).toThrow(/"start" is a trigger/);
  });

  it("refuses an edge that would close a loop", () => {
    const graph = applyOps(base(), [{ op: "addEdge", from: "a", to: "b" }, { op: "addEdge", from: "b", to: "check" }]).graph;
    expect(() => applyOps(graph, [{ op: "addEdge", from: "check", to: "a" }])).toThrow(/would make a loop \(.*\)/);
  });

  it("removes edges by id, passing over ids it does not hold", () => {
    const graph = applyOps(base(), [{ op: "addEdge", from: "start", to: "a" }, { op: "addEdge", from: "start", to: "b" }]).graph;
    const toA = graph.edges.find((edge) => edge.to === "a")!;
    const removed = applyOps(graph, [{ op: "removeEdges", ids: [toA.id, "e_missing"] }]).graph;
    expect(links(removed)).toEqual(["start.out>b"]);
    expect(removed.nodes).toEqual(graph.nodes);
  });
});

describe("applyOps: replace", () => {
  it("swaps the whole graph for the one given, and reports every node as created", () => {
    const before = graphOf([{ kind: "manual" }, { kind: "set", id: "old" }], [["start", "old"]]);
    const { graph, created } = applyOps(before, [
      { op: "replace", nodes: [{ kind: "schedule", id: "tick" }, { kind: "call" }], edges: [{ from: "tick", to: "call" }] },
    ]);
    expect(created).toEqual(["tick", "call"]);
    expect(graph.nodes.map((node) => node.id)).toEqual(["tick", "call"]);
    expect(links(graph)).toEqual(["tick.out>call"]);
  });

  it("refuses a replacement with an edge it cannot hold", () => {
    expect(() => applyOps(empty(), [{ op: "replace", nodes: [{ kind: "set", id: "a" }], edges: [{ from: "a", to: "b" }] }])).toThrow(/no step named "b"/);
  });
});

// What an edit took away decides which triggers' hooks end: a node the result holds under a taken
// id is another node.
/** The ids `ops` take from the nodes of start → a, b. */
function takenBy(...ops: GraphOp[]): string[] {
  const graph = graphOf([{ kind: "manual" }, { kind: "set", id: "a" }, { kind: "set", id: "b" }], [["start", "a"]]);
  return applyOps(graph, ops).removed.toSorted();
}

describe("applyOps: the ids an edit took", () => {

  it("reports a removed node, and a renamed node's earlier name", () => {
    expect(takenBy({ op: "removeNodes", ids: ["a", "nope"] })).toEqual(["a"]);
    expect(takenBy({ op: "updateNode", id: "a", patch: { id: "c" } })).toEqual(["a"]);
    expect(takenBy({ op: "updateNode", id: "a", patch: { title: "A", x: 5 } }, { op: "addEdge", from: "a", to: "b" })).toEqual([]);
  });

  it("reports an id taken and given to another node in the same batch", () => {
    expect(takenBy({ op: "removeNodes", ids: ["a"] }, { op: "addNode", node: { kind: "set", id: "a" } })).toEqual(["a"]);
    expect(takenBy({ op: "updateNode", id: "a", patch: { id: "c" } }, { op: "updateNode", id: "b", patch: { id: "a" } })).toEqual(["a", "b"]);
  });

  it("reports every node of a replaced graph, and none the batch itself added", () => {
    expect(takenBy({ op: "replace", nodes: [{ kind: "manual" }, { kind: "set", id: "a" }], edges: [] })).toEqual(["a", "b", "start"]);
    expect(takenBy({ op: "addNode", node: { kind: "set", id: "c" } }, { op: "removeNodes", ids: ["c"] })).toEqual([]);
  });
});

// `born` is what tells a node from a later one of the same id (see Workflow.born).
/** start → a, b, each come to be at a revision of its own. */
const dated = () => ({
  ...graphOf([{ kind: "manual" }, { kind: "set", id: "a" }, { kind: "set", id: "b" }], [["start", "a"]]),
  born: { start: 1, a: 2, b: 3 },
});

/** What `born` says once `ops` have made revision `revision` of that graph. */
function bornAt(revision: number, ...ops: GraphOp[]): Record<string, number> {
  const before = dated();
  const applied = applyOps(before, ops);
  return bornAfter(before.born, applied.graph, applied.removed, revision);
}

/** A change to `a`, meant for the node that came to be at `born`. */
const retitle = (born: number): GraphOp => ({ op: "updateNode", id: "a", born, patch: { title: "Mine" } });

describe("applyOps and bornAfter: which node an id names", () => {

  it("keeps a node's revision through edits that leave it the same node", () => {
    expect(bornAt(9, { op: "updateNode", id: "a", patch: { title: "A", x: 5 } }, { op: "moveNodes", positions: { b: { x: 1, y: 1 } } }, { op: "addEdge", from: "a", to: "b" }))
      .toEqual({ start: 1, a: 2, b: 3 });
  });

  it("gives the edit's revision to a node added, renamed, re-added or put there by a replacement", () => {
    expect(bornAt(9, { op: "addNode", node: { kind: "set", id: "c" } })).toEqual({ start: 1, a: 2, b: 3, c: 9 });
    expect(bornAt(9, { op: "updateNode", id: "a", patch: { id: "c" } })).toEqual({ start: 1, c: 9, b: 3 });
    expect(bornAt(9, { op: "removeNodes", ids: ["a"] }, { op: "addNode", node: { kind: "set", id: "a" } })).toEqual({ start: 1, b: 3, a: 9 });
    expect(bornAt(9, { op: "replace", nodes: [{ kind: "manual" }, { kind: "set", id: "a" }], edges: [] })).toEqual({ start: 9, a: 9 });
  });

  it("applies an update meant for one node only while the id still names that node", () => {
    expect(applyOps(dated(), [retitle(2)]).graph.nodes[1].title).toBe("Mine");
    expect(() => applyOps(dated(), [retitle(1)])).toThrow(/"a" is no longer the step this change was made to/);
    // Taken away earlier in the same batch, and another put in its place.
    expect(() => applyOps(dated(), [{ op: "removeNodes", ids: ["a"] }, { op: "addNode", node: { kind: "set", id: "a" } }, retitle(2)])).toThrow(/no longer the step/);
    expect(() => applyOps(dated(), [{ op: "updateNode", id: "b", patch: { id: "c" } }, { op: "updateNode", id: "c", born: 3, patch: { title: "Mine" } }])).toThrow(/no longer the step/);
    // A graph that does not say when its nodes came to be vouches for none of them.
    expect(() => applyOps(graphOf([{ kind: "manual" }]), [{ op: "updateNode", id: "start", born: 1, patch: { title: "Mine" } }])).toThrow(/no longer the step/);
    expect(() => applyOps(dated(), [{ op: "updateNode", id: "nope", born: 1, patch: {} }])).toThrow(/no step named/i);
  });
});

describe("applyOps: a batch", () => {
  // The server stores what applyOps returns; a refused edit must leave nothing half-done.
  it("leaves the graph it was given untouched when a later op is refused", () => {
    const graph = graphOf(
      [{ kind: "manual" }, { kind: "set", id: "a", config: { value: "{{ a }}" } }, { kind: "set", id: "b" }],
      [["start", "a"], ["a", "b"]],
    );
    const snapshot = structuredClone(graph);
    const batches: GraphOp[][] = [
      [{ op: "addNode", node: { kind: "set", id: "c" } }, { op: "addEdge", from: "c", to: "start" }],
      [{ op: "updateNode", id: "a", patch: { id: "z", config: { value: "new" } } }, { op: "addEdge", from: "b", to: "z" }],
      [{ op: "moveNodes", positions: { a: { x: 500, y: 500 } } }, { op: "removeNodes", ids: ["b"] }, { op: "updateNode", id: "b", patch: {} }],
      [{ op: "addEdge", from: "start", to: "b" }, { op: "removeEdges", ids: graph.edges.map((edge) => edge.id) }, { op: "nope" } as unknown as GraphOp],
      [{ op: "replace", nodes: [], edges: [] }, { op: "addNode", node: { kind: "set", id: "Bad" } }],
    ];
    for (const ops of batches) {
      expect(() => applyOps(graph, ops)).toThrow();
      expect(graph).toEqual(snapshot);
    }
  });

  it("applies its ops in order, each seeing the last one's result", () => {
    const { graph, created } = applyOps(empty(), [
      { op: "addNode", node: { kind: "manual" } },
      { op: "addNode", node: { kind: "set", id: "a" } },
      { op: "addEdge", from: "start", to: "a" },
      { op: "updateNode", id: "a", patch: { title: "A" } },
    ]);
    expect(created).toEqual(["start", "a"]);
    expect(links(graph)).toEqual(["start.out>a"]);
    expect(nodeIn(graph, "a")?.title).toBe("A");
  });

  it("does not report a node the same batch removed", () => {
    const { created } = applyOps(empty(), [
      { op: "addNode", node: { kind: "set", id: "a" } },
      { op: "addNode", node: { kind: "set", id: "b" } },
      { op: "removeNodes", ids: ["a"] },
    ]);
    expect(created).toEqual(["b"]);
  });

  it("refuses an op it does not know, and anything but a list", () => {
    expect(() => applyOps(empty(), [{ op: "explode" } as unknown as GraphOp])).toThrow(/Unknown edit: "explode"/);
    expect(() => applyOps(empty(), {} as unknown as GraphOp[])).toThrow(/list of edits/);
  });
});

const many = (count: number) => Array.from({ length: count }, (_, i) => raw(`s${i}`));

describe("size limits", () => {
  it("holds at most MAX_NODES steps", () => {
    const full: Graph = { nodes: many(MAX_NODES), edges: [] };
    expect(() => applyOps(full, [{ op: "addNode", node: { kind: "set" } }])).toThrow(new RegExp(`at most ${MAX_NODES} steps`));
    expect(applyOps(empty(), [{ op: "replace", nodes: many(MAX_NODES), edges: [] }]).graph.nodes).toHaveLength(MAX_NODES);
    const tooMany = many(MAX_NODES + 1).map(({ kind, id }) => ({ kind, id }));
    expect(() => applyOps(empty(), [{ op: "replace", nodes: tooMany, edges: [] }])).toThrow(/at most 200 steps/);
  });

  it("holds at most MAX_EDGES connections", () => {
    // Forty nodes have 780 forward pairs, so 600 edges among them make no loop.
    const nodes = many(40);
    const edges: WorkflowEdge[] = [];
    for (let i = 0; i < 40 && edges.length < MAX_EDGES; i++) {
      for (let j = i + 1; j < 40 && edges.length < MAX_EDGES; j++) edges.push(rawEdge(`s${i}`, `s${j}`));
    }
    const full: Graph = { nodes, edges };
    expect(() => applyOps(full, [{ op: "addEdge", from: "s38", to: "s39" }])).toThrow(new RegExp(`at most ${MAX_EDGES} connections`));
    // One that is already there is no new connection.
    expect(applyOps(full, [{ op: "addEdge", from: "s0", to: "s1" }]).graph.edges).toHaveLength(MAX_EDGES);
    // Room made in the same batch counts.
    const swapped = applyOps(full, [{ op: "removeEdges", ids: [edges[0].id] }, { op: "addEdge", from: "s38", to: "s39" }]).graph;
    expect(swapped.edges).toHaveLength(MAX_EDGES);
  });
});

describe("findCycle and checkGraph", () => {
  it("finds a loop, its first node repeated last", () => {
    const graph: Graph = { nodes: [raw("a"), raw("b"), raw("c")], edges: [rawEdge("a", "b"), rawEdge("b", "c"), rawEdge("c", "a")] };
    expect(findCycle(graph)).toEqual(["a", "b", "c", "a"]);
    expect(findCycle({ nodes: [raw("a")], edges: [rawEdge("a", "a")] })).toEqual(["a", "a"]);
  });

  it("finds a loop the first node only leads to", () => {
    const graph: Graph = { nodes: [raw("a"), raw("b"), raw("c")], edges: [rawEdge("a", "b"), rawEdge("b", "c"), rawEdge("c", "b")] };
    expect(findCycle(graph)).toEqual(["b", "c", "b"]);
  });

  it("finds none in a graph whose paths rejoin", () => {
    const graph: Graph = {
      nodes: [raw("a"), raw("b"), raw("c"), raw("d")],
      edges: [rawEdge("a", "b"), rawEdge("a", "c"), rawEdge("b", "d"), rawEdge("c", "d"), rawEdge("a", "d")],
    };
    expect(findCycle(graph)).toBeNull();
  });

  // The walk is iterative, so a chain far deeper than the call stack is no problem.
  it("walks a very long chain", () => {
    const nodes = Array.from({ length: 50_000 }, (_, i) => raw(`n${i}`));
    const edges = nodes.slice(1).map((node, i) => rawEdge(`n${i}`, node.id));
    expect(findCycle({ nodes, edges })).toBeNull();
    expect(findCycle({ nodes, edges: [...edges, rawEdge("n49999", "n0")] })).toHaveLength(50_001);
  });

  it("throws for a loop or a graph over either limit", () => {
    expect(() => checkGraph({ nodes: [raw("a"), raw("b")], edges: [rawEdge("a", "b"), rawEdge("b", "a")] })).toThrow(/would make a loop \(a → b → a\)/);
    expect(() => checkGraph({ nodes: Array.from({ length: MAX_NODES + 1 }, (_, i) => raw(`s${i}`)), edges: [] })).toThrow(/at most 200 steps/);
    const edges = Array.from({ length: MAX_EDGES + 1 }, (_, i) => ({ ...rawEdge("a", "b"), id: `e${i}` }));
    expect(() => checkGraph({ nodes: [raw("a"), raw("b")], edges })).toThrow(/at most 600 connections/);
    expect(() => checkGraph(starterGraph())).not.toThrow();
  });
});

describe("runOrder", () => {
  it("visits each node after every node leading to it", () => {
    const graph = graphOf(
      [{ kind: "manual" }, { kind: "set", id: "a", y: 100 }, { kind: "set", id: "b", y: 200 }, { kind: "set", id: "c", y: 0 }],
      [["start", "a"], ["start", "b"], ["a", "c"], ["b", "c"]],
    );
    expect(runOrder(graph, "start")).toEqual(["start", "a", "b", "c"]);
  });

  it("holds only what the trigger reaches", () => {
    const graph = graphOf(
      [{ kind: "manual" }, { kind: "event", id: "hook" }, { kind: "set", id: "a" }, { kind: "set", id: "b" }, { kind: "set", id: "lone" }],
      [["start", "a"], ["hook", "b"], ["b", "a"]],
    );
    expect(runOrder(graph, "start")).toEqual(["start", "a"]);
    expect(runOrder(graph, "hook")).toEqual(["hook", "b", "a"]);
    expect(runOrder(graph, "nope")).toEqual([]);
  });

  // Where a step is drawn has no say in when it runs: among steps free to go in either order,
  // the one listed first, which was added first, goes first.
  it("breaks ties by the order the steps are listed in, wherever they are drawn", () => {
    const graph = graphOf(
      [
        { kind: "manual" },
        { kind: "set", id: "low", x: 0, y: 300 },
        { kind: "set", id: "right", x: 400, y: 100 },
        { kind: "set", id: "left", x: 100, y: 100 },
        { kind: "set", id: "twin_b", x: 900, y: 900 },
        { kind: "set", id: "twin_a", x: 900, y: 900 },
      ],
      [["start", "low"], ["start", "right"], ["start", "left"], ["start", "twin_b"], ["start", "twin_a"]],
    );
    expect(runOrder(graph, "start")).toEqual(["start", "low", "right", "left", "twin_b", "twin_a"]);
  });

  it("puts a node freed later ahead of ones listed after it that were already waiting", () => {
    const graph = graphOf(
      [{ kind: "manual" }, { kind: "set", id: "top", y: 300 }, { kind: "set", id: "mid", y: 100 }, { kind: "set", id: "low", y: 0 }],
      [["start", "low"], ["start", "mid"], ["mid", "top"]],
    );
    expect(runOrder(graph, "start")).toEqual(["start", "mid", "top", "low"]);
  });

  // A step may read one it does not come after, on another branch, which works for as long as
  // that one runs first. Tidying moves steps to wherever the layout puts them, and a drag moves
  // one anywhere: neither changes what a run does.
  it("runs the steps in the same order after they are tidied or moved about", () => {
    const graph = graphOf(
      [
        { kind: "manual", x: 0, y: 0 },
        { kind: "set", id: "via", x: 300, y: 0 },
        { kind: "set", id: "source", x: 300, y: 200 },
        { kind: "call", id: "reader", x: 600, y: 400 },
      ],
      [["start", "via"], ["start", "source"], ["via", "reader"]],
    );
    const order = runOrder(graph, "start");
    expect(order).toEqual(["start", "via", "source", "reader"]);
    const tidy = autoLayout(graph);
    const tidied = { ...graph, nodes: graph.nodes.map((node) => ({ ...node, ...tidy[node.id] })) };
    expect(tidied.nodes.find((node) => node.id === "reader")!.y).toBeLessThan(tidied.nodes.find((node) => node.id === "source")!.y);
    expect(runOrder(tidied, "start")).toEqual(order);
    const moved = { ...graph, nodes: graph.nodes.map((node) => (node.id === "source" ? { ...node, y: 900 } : node)) };
    expect(runOrder(moved, "start")).toEqual(order);
  });

  it("waits for both edges when a condition's two outputs lead to one node", () => {
    const graph = graphOf(
      [{ kind: "manual" }, { kind: "condition", id: "check", y: 100 }, { kind: "set", id: "after", y: 0 }],
      [["start", "check"], ["check", "after", "true"], ["check", "after", "false"]],
    );
    expect(runOrder(graph, "start")).toEqual(["start", "check", "after"]);
  });
});

describe("settingProblem", () => {
  const field = (kind: NodeKind, key: string) => kindSpec(kind).fields.find((each) => each.key === key)!;
  const known = new Set(["trigger", "run", "fetch"]);

  it("says what cannot be read, as the editor shows it", () => {
    expect(settingProblem(field("ai", "prompt"), "Hi {{ fetch.title", known)).toBe('The "{{" at character 4 has no closing "}}"');
    expect(settingProblem(field("set", "value"), '{"a": ', known)).toMatch(/^The JSON is not valid/);
    expect(settingProblem(field("condition", "expression"), "fetch.n = 1", known)).toMatch(/Write "==" instead of "="/);
    expect(settingProblem(field("manual", "input"), "{not json", known)).toMatch(/^The JSON is not valid/);
    // Test input is JSON taken as written: its braces are no template.
    expect(settingProblem(field("manual", "input"), '{"a": "{{ nobody }}"}', known)).toBe(null);
  });

  it("names the steps a setting reads that the workflow does not have", () => {
    expect(settingProblem(field("ai", "prompt"), "{{ fetch.title }} {{ gone }} {{ lost }}", known)).toBe('There is no step named "gone" or "lost".');
    expect(settingProblem(field("set", "value"), '["{{ [trigger, run, ghost] }}"]', known)).toBe('There is no step named "ghost".');
    expect(settingProblem(field("ai", "prompt"), "{{ __proto__ }}", known)).toBe('There is no step named "__proto__".');
  });

  it("says a setting is longer than one may be, whatever its kind", () => {
    expect(settingProblem(field("call", "method"), "x".repeat(MAX_SETTING_CHARS + 5), known)).toBe("This is 5 characters too long to save: a setting may hold 20,000.");
  });

  it("finds nothing wrong with what can be read, an empty expression, or plain text", () => {
    expect(settingProblem(field("ai", "prompt"), "Hi {{ fetch.title }} {{ get(trigger, 'a', []) }}", known)).toBe(null);
    expect(settingProblem(field("condition", "expression"), "  ", known)).toBe(null);
    expect(settingProblem(field("approval", "show"), "", known)).toBe(null);
    expect(settingProblem(field("call", "method"), "{{ not read }}", known)).toBe(null);
  });
});

describe("problemsIn", () => {
  const around = { bindings: ["MODEL", "SLACK"], customSteps: ["echo"] };
  const flow = () => graphOf(
    [
      { kind: "manual", config: { input: "{oops" } },
      { kind: "ai", id: "ask", config: { binding: "MODEL", prompt: "{{ start.x }}" } },
      { kind: "condition", id: "check" },
      { kind: "call", id: "post", config: { binding: "GITHUB", method: "issues..create", args: '{"a": 1}' } },
      { kind: "code", id: "custom", config: { step: "nope", input: "{{ ask }}" } },
      { kind: "approval", id: "review", config: { show: "{{ get(qa, 'copy.variants', []) }}" } },
    ],
    [["start", "ask"], ["ask", "check"], ["check", "post", "true"], ["post", "custom"], ["custom", "review"]],
  );

  it("finds every problem a run would fail on, step by step and setting by setting", () => {
    expect(problemsIn(flow(), around)).toEqual([
      { node: "start", field: "input", problem: expect.stringMatching(/^The JSON is not valid/) },
      { node: "check", field: "expression", problem: expect.stringMatching(/^The condition is empty/) },
      { node: "post", field: "binding", problem: expect.stringMatching(/no connection named "GITHUB"\. Its connections: MODEL, SLACK\./) },
      { node: "post", field: "method", problem: expect.stringMatching(/^Give the method's name/) },
      { node: "post", field: "args", problem: expect.stringMatching(/^The arguments must be a JSON array/) },
      { node: "custom", field: "step", problem: expect.stringMatching(/no custom step named "nope"\. The custom steps: echo\./) },
      { node: "review", field: "show", problem: 'There is no step named "qa".' },
    ]);
  });

  it("leaves what surrounds the workflow alone without it, and checks only the steps named", () => {
    expect(problemsIn(flow()).map(({ node, field }) => `${node}.${field}`)).toEqual(["start.input", "check.expression", "post.method", "post.args", "review.show"]);
    expect(problemsIn(flow(), around, ["ask", "custom"]).map(({ node, field }) => `${node}.${field}`)).toEqual(["custom.step"]);
  });

  it("says a connection or a custom step has to be chosen, and a prompt written", () => {
    const fresh = graphOf([{ kind: "ai", id: "ask" }, { kind: "agent", id: "helper" }, { kind: "code", id: "custom" }]);
    expect(problemsIn(fresh, around)).toEqual([
      { node: "ask", field: "binding", problem: "Choose which connection this step uses. This gadget's connections: MODEL, SLACK." },
      { node: "ask", field: "prompt", problem: "Prompt is empty. Write what the model is to do." },
      { node: "helper", field: "binding", problem: "Choose which connection this step uses. This gadget's connections: MODEL, SLACK." },
      { node: "helper", field: "prompt", problem: "Task is empty. Write what the agent is to do." },
      { node: "custom", field: "step", problem: "Choose the custom step this step runs. The custom steps: echo." },
    ]);
  });

  it("takes arguments filled in by one expression at their word, and reads only the settings that apply", () => {
    const graph = graphOf([
      { kind: "call", id: "a", config: { binding: "SLACK", method: "chat.post", args: "{{ trigger.args }}" } },
      { kind: "call", id: "b", config: { binding: "SLACK", method: "post", args: '"{{ trigger.args }}"' } },
      { kind: "schedule", id: "tick", config: { binding: "MODEL", cadence: "interval", timeZone: "{{ nope" } },
    ]);
    expect(problemsIn(graph, around)).toEqual([]);
  });

  // A string is a string: only one that is a single {{ expression }} may become a list.
  it("finds arguments that are a string of text, or text around an expression", () => {
    const graph = graphOf([
      { kind: "call", id: "a", config: { binding: "SLACK", method: "post", args: '"literal"' } },
      { kind: "call", id: "b", config: { binding: "SLACK", method: "post", args: '"items: {{ trigger.args }}"' } },
      { kind: "call", id: "c", config: { binding: "SLACK", method: "post", args: '" {{ trigger.args }}"' } },
    ]);
    expect(problemsIn(graph, around).map(({ node, field }) => `${node}.${field}`)).toEqual(["a.args", "b.args", "c.args"]);
  });

  // A workflow kept before "Show the reviewer" was added has no such setting: it shows nothing.
  it("reads a setting a stored step lacks as its default", () => {
    const graph = graphOf([{ kind: "approval", id: "review" }]);
    delete (graph.nodes[0].config as Record<string, unknown>).show;
    expect(problemsIn(graph, around)).toEqual([]);
  });
});

describe("problemsMessage", () => {
  it("names each step and setting, and counts those past the first five", () => {
    const graph = graphOf([{ kind: "condition", id: "check", title: "Check it" }]);
    const one = { node: "check", field: "expression", problem: "The condition is empty." };
    expect(problemsMessage(graph, [one])).toBe('"Check it" (check), Is true when: The condition is empty.');
    expect(problemsMessage(graph, Array.from({ length: 7 }, () => one))).toMatch(/empty\. And 2 more: see describe\(\)\.problems\.$/);
  });
});

describe("upstreamOf", () => {
  it("lists every node leading to one, nearest first, each once", () => {
    const graph = graphOf(
      [{ kind: "manual" }, { kind: "set", id: "a" }, { kind: "set", id: "b" }, { kind: "event", id: "hook" }, { kind: "set", id: "c" }, { kind: "set", id: "after" }],
      [["start", "a"], ["start", "b"], ["a", "c"], ["b", "c"], ["hook", "c"], ["c", "after"]],
    );
    expect(upstreamOf(graph, "c")).toEqual(["a", "b", "hook", "start"]);
    expect(upstreamOf(graph, "after")).toEqual(["c", "a", "b", "hook", "start"]);
    expect(upstreamOf(graph, "start")).toEqual([]);
  });
});

describe("starterGraph", () => {
  it("is one manual trigger and no edges", () => {
    expect(starterGraph()).toEqual({
      nodes: [{ id: "start", kind: "manual", title: "Run manually", x: 80, y: 120, config: { input: "{}" } }],
      edges: [],
    });
  });
});
