// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  autoLayout,
  edgeLanes,
  edgeLegs,
  edgeMidpoint,
  edgePath,
  fitView,
  graphBounds,
  GRID,
  gutters,
  inputAnchor,
  MAX_ZOOM,
  MIN_ZOOM,
  nodeBox,
  nodeSize,
  NODE_W,
  outputAnchor,
  placeAfter,
  placeNear,
  snap,
  stepZoom,
  toCanvas,
  toScreen,
  wheelZoomFactor,
  ZOOM_STEPS,
  zoomAt,
  type Box,
  type Point,
  type View,
} from "../files/lib/geometry.ts";
import type { Graph, NodeKind, WorkflowEdge, WorkflowNode } from "../files/lib/protocol.ts";

// The canvas's pure geometry: node sizes and anchors, edge curves, the pan/zoom view, and where
// tidying or adding a node puts it.

const node = (id: string, kind: NodeKind, x = 0, y = 0): WorkflowNode => ({ id, kind, title: id, x, y, config: {} });
const edge = (from: string, to: string, port = "out"): WorkflowEdge => ({ id: `${from}-${port}-${to}`, from, port, to });

// The four points of an edge's path, read back from its `d` attribute.
function curvePoints(d: string): Point[] {
  const numbers = d.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
  return [0, 2, 4, 6].map((i) => ({ x: numbers[i], y: numbers[i + 1] }));
}

function bezier([p0, p1, p2, p3]: Point[], t: number): Point {
  const u = 1 - t;
  const at = (a: number, b: number, c: number, d: number) => u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
  return { x: at(p0.x, p1.x, p2.x, p3.x), y: at(p0.y, p1.y, p2.y, p3.y) };
}

function laidOut(graph: Graph): Graph {
  const positions = autoLayout(graph);
  return { ...graph, nodes: graph.nodes.map((n) => ({ ...n, ...positions[n.id] })) };
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe("node geometry", () => {
  it("gives a single-output node just its head, with its output in the middle of the right edge", () => {
    const n = node("fetch", "call", 100, 200);
    expect(nodeSize(n)).toEqual({ w: 240, h: 64 });
    expect(nodeBox(n)).toEqual({ x: 100, y: 200, w: 240, h: 64 });
    expect(inputAnchor(n)).toEqual({ x: 100, y: 232 });
    expect(outputAnchor(n, "out")).toEqual({ x: 340, y: 232 });
  });

  it("gives a branching node one row per output below its head", () => {
    const n = node("check", "condition", 0, 0);
    expect(nodeSize(n)).toEqual({ w: 240, h: 64 + 2 * 28 + 8 });
    expect(nodeSize({ kind: "approval" }).h).toBe(128);
    expect(inputAnchor(n)).toEqual({ x: 0, y: 32 });
    expect(outputAnchor(n, "true")).toEqual({ x: 240, y: 78 });
    expect(outputAnchor(n, "false")).toEqual({ x: 240, y: 106 });
    expect(outputAnchor(node("ok", "approval"), "rejected")).toEqual({ x: 240, y: 106 });
  });

  it("falls back to the first output for a port the node does not have", () => {
    expect(outputAnchor(node("check", "condition"), "maybe")).toEqual({ x: 240, y: 78 });
    expect(outputAnchor(node("fetch", "call"), "true")).toEqual({ x: 240, y: 32 });
  });

  it("snaps to the nearest grid line", () => {
    expect(snap(11)).toBe(8);
    expect(snap(13)).toBe(16);
    expect(snap(-3)).toBe(0);
    expect(Object.is(snap(-3), 0)).toBe(true);
    expect(snap(-13)).toBe(-16);
  });
});

describe("edges", () => {
  it("draws a forward edge leaving and arriving horizontally", () => {
    const d = edgePath({ x: 240, y: 32 }, { x: 576, y: 96 });
    expect(d).toBe("M 240 32 C 408 32, 408 96, 576 96");
  });

  it("keeps a short forward edge's handles at least 40 pixels long", () => {
    expect(curvePoints(edgePath({ x: 0, y: 0 }, { x: 20, y: 50 }))).toEqual([
      { x: 0, y: 0 },
      { x: 40, y: 0 },
      { x: -20, y: 50 },
      { x: 20, y: 50 },
    ]);
  });

  it("rounds the path's numbers to one decimal place", () => {
    const d = edgePath({ x: 0.123, y: 1 / 3 }, { x: 100.987, y: 2 / 3 });
    expect(d).toMatch(/^M -?\d+(\.\d)? -?\d+(\.\d)? C( -?\d+(\.\d)? -?\d+(\.\d)?,){2} -?\d+(\.\d)? -?\d+(\.\d)?$/);
    expect(d.startsWith("M 0.1 0.3 C")).toBe(true);
  });

  it("loops a backward edge out past its source and into the left of its target", () => {
    const from = { x: 600, y: 100 }, to = { x: 48, y: 300 };
    const points = curvePoints(edgePath(from, to));
    expect(points[0]).toEqual(from);
    expect(points[3]).toEqual(to);
    expect(points[1].y).toBe(from.y);
    expect(points[2].y).toBe(to.y);
    const samples = Array.from({ length: 101 }, (_, i) => bezier(points, i / 100));
    expect(Math.max(...samples.map((p) => p.x))).toBeGreaterThan(from.x + 40);
    expect(Math.min(...samples.map((p) => p.x))).toBeLessThan(to.x - 40);
  });

  it("loops an edge whose target is barely to the left of its source", () => {
    const points = curvePoints(edgePath({ x: 300, y: 0 }, { x: 290, y: 200 }));
    const samples = Array.from({ length: 101 }, (_, i) => bezier(points, i / 100));
    expect(Math.max(...samples.map((p) => p.x))).toBeGreaterThan(300 + 10);
    expect(Math.min(...samples.map((p) => p.x))).toBeLessThan(290 - 10);
  });

  it("puts the midpoint on the drawn curve, forward and backward", () => {
    for (const [from, to] of [
      [{ x: 240, y: 32 }, { x: 576, y: 160 }],
      [{ x: 600, y: 100 }, { x: 48, y: 300 }],
      [{ x: 0.37, y: 5.55 }, { x: 333.33, y: -71.1 }],
    ]) {
      const mid = edgeMidpoint(from, to);
      const onCurve = bezier(curvePoints(edgePath(from, to)), 0.5);
      expect(Math.abs(mid.x - onCurve.x)).toBeLessThan(0.1);
      expect(Math.abs(mid.y - onCurve.y)).toBeLessThan(0.1);
    }
    expect(edgeMidpoint({ x: 0, y: 0 }, { x: 200, y: 100 })).toEqual({ x: 100, y: 50 });
  });
});

describe("view", () => {
  it("bounds every node, and nothing for an empty graph", () => {
    expect(graphBounds([])).toBeNull();
    expect(graphBounds([node("a", "manual", 48, 48), node("b", "condition", 400, -16)])).toEqual({
      x: 48,
      y: -16,
      w: 400 + 240 - 48,
      h: 48 + 64 + 16,
    });
  });

  it("maps canvas to screen and back", () => {
    const view: View = { scale: 0.75, x: 120, y: -40 };
    expect(toScreen(view, { x: 100, y: 200 })).toEqual({ x: 195, y: 110 });
    expect(toCanvas(view, { x: 195, y: 110 })).toEqual({ x: 100, y: 200 });
    const point = { x: -31.5, y: 77.25 };
    const back = toCanvas(view, toScreen(view, point));
    expect(back.x).toBeCloseTo(point.x, 9);
    expect(back.y).toBeCloseTo(point.y, 9);
  });

  it("keeps the canvas point under the pointer where it is while zooming", () => {
    const view: View = { scale: 1, x: 30, y: -20 };
    const pointer = { x: 400, y: 250 };
    const under = toCanvas(view, pointer);
    const zoomed = zoomAt(view, 1.3, pointer);
    expect(zoomed.scale).toBeCloseTo(1.3, 9);
    const after = toCanvas(zoomed, pointer);
    expect(after.x).toBeCloseTo(under.x, 9);
    expect(after.y).toBeCloseTo(under.y, 9);
  });

  it("clamps the zoom at both ends and still keeps the point under the pointer", () => {
    const view: View = { scale: 1, x: 10, y: 10 };
    const pointer = { x: 300, y: 200 };
    const under = toCanvas(view, pointer);
    for (const [factor, scale] of [[100, MAX_ZOOM], [0.001, MIN_ZOOM]]) {
      const zoomed = zoomAt(view, factor, pointer);
      expect(zoomed.scale).toBe(scale);
      const after = toCanvas(zoomed, pointer);
      expect(after.x).toBeCloseTo(under.x, 9);
      expect(after.y).toBeCloseTo(under.y, 9);
    }
    expect(zoomAt({ scale: MAX_ZOOM, x: 5, y: 6 }, 1.5, pointer)).toEqual({ scale: MAX_ZOOM, x: 5, y: 6 });
  });

  it("snaps a zoom within a hair of 100% to exactly 100%", () => {
    expect(zoomAt({ scale: 0.8, x: 0, y: 0 }, 1.25 * 1.0001, { x: 0, y: 0 }).scale).toBe(1);
  });

  it("ignores a zoom factor that is not a positive number", () => {
    const view: View = { scale: 1, x: 3, y: 4 };
    expect(zoomAt(view, 0, { x: 0, y: 0 })).toBe(view);
    expect(zoomAt(view, Number.NaN, { x: 0, y: 0 })).toBe(view);
  });

  it("offers zoom steps within the zoom range, including 100%", () => {
    expect(ZOOM_STEPS).toContain(1);
    expect(ZOOM_STEPS[0]).toBe(MIN_ZOOM);
    expect(ZOOM_STEPS.at(-1)).toBe(MAX_ZOOM);
    expect(ZOOM_STEPS).toEqual(ZOOM_STEPS.toSorted((a, b) => a - b));
  });

  it("steps through every zoom level and stops at the ends, about the viewport's centre", () => {
    const viewport = { w: 800, h: 600 };
    const centre = { x: 400, y: 300 };
    let view: View = { scale: 1, x: 0, y: 0 };
    const under = toCanvas(view, centre);
    const up: number[] = [];
    for (let i = 0; i < ZOOM_STEPS.length; i++) up.push((view = stepZoom(view, 1, viewport)).scale);
    expect(up).toEqual([...ZOOM_STEPS.filter((s) => s > 1), MAX_ZOOM, MAX_ZOOM, MAX_ZOOM, MAX_ZOOM]);
    const down: number[] = [];
    for (let i = 0; i < ZOOM_STEPS.length + 1; i++) down.push((view = stepZoom(view, -1, viewport)).scale);
    expect(down).toEqual([...ZOOM_STEPS.toReversed().slice(1), MIN_ZOOM, MIN_ZOOM]);
    const after = toCanvas(view, centre);
    expect(after.x).toBeCloseTo(under.x, 9);
    expect(after.y).toBeCloseTo(under.y, 9);
  });

  it("steps from between two levels to the next one past it", () => {
    const viewport = { w: 100, h: 100 };
    expect(stepZoom({ scale: 0.9, x: 0, y: 0 }, 1, viewport).scale).toBe(1);
    expect(stepZoom({ scale: 0.9, x: 0, y: 0 }, -1, viewport).scale).toBe(0.75);
    expect(stepZoom({ scale: 1.0000001, x: 0, y: 0 }, 1, viewport).scale).toBe(1.25);
  });

  it("does not blow a small graph up past 100%, and centres it", () => {
    const bounds = { x: 48, y: 48, w: 240, h: 64 };
    const view = fitView(bounds, { w: 1000, h: 800 });
    expect(view.scale).toBe(1);
    expect(toScreen(view, { x: 48 + 120, y: 48 + 32 })).toEqual({ x: 500, y: 400 });
  });

  it("fits a large graph inside the padding", () => {
    const bounds = { x: -200, y: 100, w: 3000, h: 1200 };
    const viewport = { w: 1000, h: 800 };
    const view = fitView(bounds, viewport);
    expect(view.scale).toBeCloseTo((1000 - 96) / 3000, 9);
    const topLeft = toScreen(view, bounds), bottomRight = toScreen(view, { x: bounds.x + bounds.w, y: bounds.y + bounds.h });
    expect(topLeft.x).toBeCloseTo(48, 9);
    expect(bottomRight.x).toBeCloseTo(952, 9);
    expect(topLeft.y).toBeGreaterThanOrEqual(48);
    expect(bottomRight.y).toBeLessThanOrEqual(752);
    expect(fitView(bounds, viewport, 0).scale).toBeCloseTo(1000 / 3000, 9);
  });

  it("does not zoom out past the smallest zoom to fit a huge graph", () => {
    expect(fitView({ x: 0, y: 0, w: 100000, h: 100 }, { w: 1000, h: 800 }).scale).toBe(MIN_ZOOM);
  });

  it("gives an empty graph 100% with the origin at the top left", () => {
    expect(fitView(null, { w: 1000, h: 800 })).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it("gives a sane view for a viewport with no size", () => {
    const bounds = { x: 100, y: 100, w: 500, h: 300 };
    for (const viewport of [{ w: 0, h: 0 }, { w: -10, h: 500 }, { w: 50, h: 50 }, { w: Number.NaN, h: 10 }]) {
      const view = fitView(bounds, viewport);
      expect(Number.isFinite(view.scale) && Number.isFinite(view.x) && Number.isFinite(view.y)).toBe(true);
      expect(view.scale).toBeGreaterThanOrEqual(MIN_ZOOM);
      expect(view.scale).toBeLessThanOrEqual(1);
    }
  });

  it("zooms in on a pinch out and out on a pinch in, bounded per event", () => {
    expect(wheelZoomFactor(-10)).toBeGreaterThan(1);
    expect(wheelZoomFactor(10)).toBeLessThan(1);
    expect(wheelZoomFactor(0)).toBe(1);
    expect(wheelZoomFactor(-1000)).toBeCloseTo(wheelZoomFactor(-30), 9);
    expect(wheelZoomFactor(1000)).toBeCloseTo(wheelZoomFactor(30), 9);
    expect(wheelZoomFactor(-3, 1)).toBeCloseTo(wheelZoomFactor(-48), 9);
    expect(wheelZoomFactor(Number.NaN)).toBe(1);
  });
});

describe("tidying", () => {
  it("lays a chain out in columns, level with each other", () => {
    const graph: Graph = {
      nodes: [node("start", "manual", 500, 300), node("fetch", "call", 10, 10), node("save", "set", 900, -50)],
      edges: [edge("start", "fetch"), edge("fetch", "save")],
    };
    expect(autoLayout(graph)).toEqual({
      start: { x: 48, y: 48 },
      fetch: { x: 48 + 336, y: 48 },
      save: { x: 48 + 672, y: 48 },
    });
  });

  it("puts a condition's true branch above its false branch, whatever their current places", () => {
    const graph: Graph = {
      nodes: [
        node("start", "manual"),
        node("check", "condition"),
        node("no", "set", 0, -500),
        node("yes", "set", 0, 500),
      ],
      edges: [edge("start", "check"), edge("check", "no", "false"), edge("check", "yes", "true")],
    };
    const at = autoLayout(graph);
    expect(at.yes.x).toBe(at.no.x);
    expect(at.yes.y).toBeLessThan(at.no.y);
    // The branches' column is the tallest, so it starts at the top; the condition is centred on it.
    expect(at.yes.y).toBe(48);
    expect(at.no.y).toBe(48 + 64 + 32);
    expect(at.check.y).toBe(snap(48 + (160 - 128) / 2));
  });

  it("puts a merge after the longest path that reaches it", () => {
    const graph: Graph = {
      nodes: [node("start", "manual"), node("left", "call"), node("right", "call"), node("deep", "set"), node("join", "set")],
      edges: [
        edge("start", "left"),
        edge("start", "right"),
        edge("right", "deep"),
        edge("left", "join"),
        edge("deep", "join"),
      ],
    };
    const at = autoLayout(graph);
    expect(at.left.x).toBe(at.right.x);
    expect(at.deep.x).toBe(at.right.x + 336);
    expect(at.join.x).toBe(at.deep.x + 336);
  });

  it("lays out nodes with no edges in the first column, top to bottom as they were", () => {
    const graph: Graph = {
      nodes: [node("b", "call", 0, 300), node("a", "call", 0, 100), node("start", "manual", 0, 200), node("next", "set")],
      edges: [edge("start", "next")],
    };
    const at = autoLayout(graph);
    expect([at.a, at.start, at.b]).toEqual([
      { x: 48, y: 48 },
      { x: 48, y: 48 + 96 },
      { x: 48, y: 48 + 192 },
    ]);
    expect(at.next.x).toBe(48 + 336);
  });

  it("orders roots at the same height by x, then by id", () => {
    const graph: Graph = {
      nodes: [node("c", "call", 50, 0), node("b", "call", 0, 0), node("a", "call", 50, 0)],
      edges: [],
    };
    const at = autoLayout(graph);
    expect([at.b.y, at.a.y, at.c.y]).toEqual([48, 144, 240]);
  });

  const workflow: Graph = {
    nodes: [
      node("start", "manual", 13, 900),
      node("timer", "schedule", -40, 20),
      node("fetch", "call", 333, 41),
      node("check", "condition", 700, 333),
      node("ask", "approval", 1000, 15),
      node("notify", "ai", 1300, 77),
      node("skip", "set", 1100, 600),
      node("done", "code", 1700, 260),
      node("note", "set", -300, -300),
    ],
    edges: [
      edge("start", "fetch"),
      edge("timer", "fetch"),
      edge("fetch", "check"),
      edge("check", "ask", "true"),
      edge("check", "skip", "false"),
      edge("ask", "notify", "approved"),
      edge("ask", "skip", "rejected"),
      edge("notify", "done"),
      edge("skip", "done"),
    ],
  };

  it("places every node on the grid with no two overlapping", () => {
    const tidy = laidOut(workflow);
    for (const n of tidy.nodes) {
      expect(n.x % GRID).toBe(0);
      expect(n.y % GRID).toBe(0);
    }
    const boxes = tidy.nodes.map(nodeBox);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) expect(overlaps(boxes[i], boxes[j])).toBe(false);
    }
  });

  it("returns the same positions for a graph it already tidied", () => {
    const once = laidOut(workflow);
    expect(autoLayout(once)).toEqual(autoLayout(workflow));
  });

  it("gives the same layout for the same graph every time, whatever the order of its lists", () => {
    const shuffled: Graph = { nodes: workflow.nodes.toReversed(), edges: workflow.edges.toReversed() };
    expect(autoLayout(workflow)).toEqual(autoLayout(workflow));
    expect(autoLayout(shuffled)).toEqual(autoLayout(workflow));
  });

  it("still places every node of a graph with a loop", () => {
    const graph: Graph = {
      nodes: [node("start", "manual"), node("a", "call"), node("b", "call"), node("c", "set"), node("self", "set")],
      edges: [edge("start", "a"), edge("a", "b"), edge("b", "c"), edge("c", "a"), edge("self", "self")],
    };
    const at = autoLayout(graph);
    expect(Object.keys(at).toSorted()).toEqual(["a", "b", "c", "self", "start"]);
    expect([at.start.x, at.a.x, at.b.x, at.c.x]).toEqual([48, 384, 720, 1056]);
  });

  it("places every node of a graph that is all loop", () => {
    const graph: Graph = {
      nodes: [node("a", "call"), node("b", "call")],
      edges: [edge("a", "b"), edge("b", "a")],
    };
    expect(Object.keys(autoLayout(graph)).toSorted()).toEqual(["a", "b"]);
  });

  it("ignores edges to nodes that do not exist, and lays out an empty graph as nothing", () => {
    expect(autoLayout({ nodes: [], edges: [] })).toEqual({});
    expect(autoLayout({ nodes: [node("a", "call")], edges: [edge("a", "ghost")] })).toEqual({ a: { x: 48, y: 48 } });
  });
});

// A chain of `count` steps after a manual trigger: start, s1, s2, ...
function chain(count: number): Graph {
  const ids = ["start", ...Array.from({ length: count }, (_, i) => `s${i + 1}`)];
  return {
    nodes: ids.map((id, i) => node(id, i ? "call" : "manual", i * 10, 0)),
    edges: ids.slice(1).map((id, i) => edge(ids[i], id)),
  };
}

// The ad campaign of the report: a review unrolled into three rounds, each approval leading to one
// finishing step and its rejection to the next round's revising, checking and rebuilding.
function reviewRounds(): Graph {
  const nodes = [node("brief", "manual"), node("kit", "set"), node("copy", "ai"), node("check", "code"), node("build", "code")];
  const edges = [edge("brief", "kit"), edge("kit", "copy"), edge("copy", "check"), edge("check", "build")];
  nodes.push(node("final", "set"));
  let last = "build";
  for (let round = 1; round <= 3; round++) {
    const review = `review${round}`;
    nodes.push(node(review, "approval"));
    edges.push(edge(last, review), edge(review, "final", "approved"));
    if (round === 3) break;
    for (const step of ["revise", "recheck", "rebuild"]) nodes.push(node(`${step}${round}`, "code"));
    edges.push(edge(review, `revise${round}`, "rejected"), edge(`revise${round}`, `recheck${round}`), edge(`recheck${round}`, `rebuild${round}`));
    last = `rebuild${round}`;
  }
  return { nodes, edges };
}

// A route's corners, read back from its path: every point the path names but the rounding's.
function routePoints(d: string): Point[] {
  const numbers = d.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
  const points: Point[] = [];
  for (let i = 0; i < numbers.length; i += 2) points.push({ x: numbers[i], y: numbers[i + 1] });
  return points;
}

// Whether the straight segment from `a` to `b` (level or upright) passes through `box`.
function crosses(a: Point, b: Point, box: Box): boolean {
  const left = Math.min(a.x, b.x), right = Math.max(a.x, b.x), top = Math.min(a.y, b.y), bottom = Math.max(a.y, b.y);
  return left < box.x + box.w && box.x < right + (a.x === b.x ? 1 : 0) && top < box.y + box.h && box.y < bottom + (a.y === b.y ? 1 : 0);
}

describe("wrapping a long workflow", () => {
  it("keeps a workflow of six columns or fewer on one row", () => {
    const at = autoLayout(chain(5));
    expect(new Set(Object.values(at).map((p) => p.y))).toEqual(new Set([48]));
    expect(at.s5.x).toBe(48 + 5 * 336);
  });

  it("wraps a long chain into bands of balanced widths, no wider than six columns", () => {
    const graph = chain(19);
    const at = autoLayout(graph);
    const rows = Map.groupBy(Object.values(at), (p) => p.y);
    expect([...rows.keys()].length).toBe(4);
    expect([...rows.values()].map((row) => row.length)).toEqual([5, 5, 5, 5]);
    for (const row of rows.values()) expect(Math.min(...row.map((p) => p.x))).toBe(48);
    // Reading order: each band below the one before, a gap of at least 96 between them.
    const ys = [...rows.keys()];
    for (let i = 1; i < ys.length; i++) expect(ys[i] - (ys[i - 1] + 64)).toBeGreaterThanOrEqual(96);
    expect(at.s5.y).toBeGreaterThan(at.s4.y);
    expect(at.s5.x).toBe(48);
  });

  it("fits the unrolled review at a readable zoom, where one row would not", () => {
    const graph = reviewRounds();
    const view = fitView(graphBounds(laidOut(graph).nodes), { w: 1200, h: 700 });
    expect(view.scale).toBeGreaterThanOrEqual(0.5);
    const bounds = graphBounds(laidOut(graph).nodes)!;
    expect(bounds.w).toBeLessThanOrEqual(48 + 6 * 336);
  });

  it("lays out a wrapped graph on the grid, with no overlaps, the same whatever its order, and idempotently", () => {
    for (const graph of [chain(19), reviewRounds()]) {
      const once = laidOut(graph);
      for (const n of once.nodes) {
        expect(n.x % GRID).toBe(0);
        expect(n.y % GRID).toBe(0);
      }
      for (const a of once.nodes) for (const b of once.nodes) if (a !== b) expect(overlaps(nodeBox(a), nodeBox(b))).toBe(false);
      expect(autoLayout(once)).toEqual(autoLayout(graph));
      const shuffled = { nodes: graph.nodes.toReversed(), edges: graph.edges.toReversed() };
      expect(autoLayout(shuffled)).toEqual(autoLayout(graph));
    }
  });

  it("cuts where fewer edges cross, one column from the balanced place", () => {
    // Seven columns, so two bands. The balanced cut, before column 4 (e), would cross d → e and
    // d → f; the one before column 3 (d) crosses only c → d, and so is taken.
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    const graph: Graph = {
      nodes: ids.map((id, i) => node(id, i ? "call" : "manual")),
      edges: [...ids.slice(1).map((id, i) => edge(ids[i], id)), edge("d", "f")],
    };
    const at = autoLayout(graph);
    expect(at.c).toEqual({ x: 48 + 2 * 336, y: 48 });
    expect(at.d.x).toBe(48);
    expect(at.d.y).toBeGreaterThan(at.c.y + 64);
    expect(at.g.x).toBe(48 + 3 * 336);
  });

  it("finds the gutters between bands, and none inside one", () => {
    const boxes = laidOut(chain(19)).nodes.map(nodeBox);
    expect(gutters(boxes)).toHaveLength(3);
    expect(gutters(laidOut(chain(5)).nodes.map(nodeBox))).toEqual([]);
  });

  it("routes each edge between bands through the gutter without crossing a node", () => {
    for (const graph of [chain(19), reviewRounds()]) {
      const tidy = laidOut(graph);
      const byId = new Map(tidy.nodes.map((n) => [n.id, n]));
      const boxes = tidy.nodes.map(nodeBox);
      const ends = tidy.edges.map((e) => {
        const target = inputAnchor(byId.get(e.to)!);
        return { id: e.id, from: outputAnchor(byId.get(e.from)!, e.port), to: { x: target.x - 9, y: target.y } };
      });
      const lanes = edgeLanes(ends, boxes);
      expect(lanes.size).toBeGreaterThan(0);
      for (const end of ends) {
        const lane = lanes.get(end.id);
        if (lane === undefined) continue;
        const d = edgePath(end.from, end.to, lane);
        expect(d.startsWith(`M ${end.from.x} ${end.from.y}`)).toBe(true);
        expect(d.endsWith(`L ${end.to.x} ${end.to.y}`)).toBe(true);
        // The route's straight legs, between the corners it rounds, cross no node but its ends'.
        const corners = [end.from, { x: end.from.x + 24, y: end.from.y }, { x: end.from.x + 24, y: lane }, { x: end.to.x - 24, y: lane }, { x: end.to.x - 24, y: end.to.y }, end.to];
        for (let i = 1; i < corners.length; i++) {
          for (const box of boxes) {
            const own = box.x <= end.from.x && end.from.x <= box.x + box.w && box.y <= end.from.y && end.from.y <= box.y + box.h;
            if (!own && i > 1 && i < corners.length - 1) expect(crosses(corners[i - 1], corners[i], box)).toBe(false);
          }
        }
        const mid = edgeMidpoint(end.from, end.to, lane);
        expect(mid.y).toBe(lane);
        expect(routePoints(d).some((p) => Math.abs(p.y - lane) < 0.1)).toBe(true);
      }
    }
  });

  it("stacks the lanes in one gutter apart, the leftmost target's on top", () => {
    // Two rows, a card at the far end of each, and the gutter between them.
    const boxes: Box[] = [{ x: 950, y: 0, w: 40, h: 64 }, { x: 950, y: 200, w: 40, h: 64 }];
    const lanes = edgeLanes(
      [
        { id: "b", from: { x: 900, y: 32 }, to: { x: 400, y: 232 } },
        { id: "a", from: { x: 600, y: 32 }, to: { x: 100, y: 232 } },
        { id: "level", from: { x: 100, y: 32 }, to: { x: 500, y: 40 } },
      ],
      boxes,
    );
    expect(lanes.has("level")).toBe(false);
    expect(lanes.get("a")! + 12).toBe(lanes.get("b"));
    expect((lanes.get("a")! + lanes.get("b")!) / 2).toBe(132);
  });

  it("routes an edge only through a gutter its legs reach without passing through a node", () => {
    // A hand-arranged graph: c stands between the two gutters from a to b, where the route from a
    // to the lower one would come down, so the edge takes the upper one.
    const a = node("a", "call", 48, 48), c = node("c", "call", 288, 208), b = node("b", "call", 48, 400);
    const ends = [{ id: "ab", from: outputAnchor(a, "out"), to: inputAnchor(b) }];
    const boxes = [a, c, b].map(nodeBox);
    expect(gutters(boxes)).toEqual([{ top: 112, bottom: 208 }, { top: 272, bottom: 400 }]);
    expect(edgeLanes(ends, boxes).get("ab")).toBe(160);
    // With c out of the way, the edge takes the gutter nearest its target.
    expect(edgeLanes(ends, [a, { ...c, x: 640 }, b].map(nodeBox)).get("ab")).toBe(336);
    // With a card in the way of every gutter's leg, it is curved.
    const wide = node("w", "call", 288, 120);
    expect(edgeLanes(ends, [a, { ...wide, y: 132 }, c, b].map(nodeBox)).has("ab")).toBe(false);
  });

  // The ends of each of `graph`'s edges, as the canvas draws them.
  const endsOf = (graph: Graph) => graph.edges.map((e) => {
    const [from, to] = [e.from, e.to].map((id) => graph.nodes.find((n) => n.id === id)!);
    return { id: e.id, from: outputAnchor(from, e.port), to: { x: inputAnchor(to).x - 9, y: inputAnchor(to).y } };
  });

  it("routes an edge that skips cards in its own row under them, and one between neighbours not at all", () => {
    const graph = laidOut({ ...chain(3), edges: [...chain(3).edges, edge("start", "s3"), edge("s1", "s3"), edge("s3", "s1")] });
    const lanes = edgeLanes(endsOf(graph), graph.nodes.map(nodeBox));
    // The row's cards reach down to 112. The shortest edge runs nearest them.
    expect(Object.fromEntries(lanes)).toEqual({ "s1-out-s3": 132, "start-out-s3": 144, "s3-out-s1": 156 });
    // However long the edge, the one card behind it is found, and however close, it is gone round.
    const far = [node("a", "call", 48, 48), node("b", "call", 560, 48), node("c", "call", 6200, 48)];
    expect(edgeLanes(endsOf({ nodes: far, edges: [edge("a", "c")] }), far.map(nodeBox)).has("a-out-c")).toBe(true);
    const near = [far[0], node("b", "call", 304, 48), node("c", "call", 900, 48)], nearEnds = endsOf({ nodes: near, edges: [edge("a", "c")] });
    expect(edgeLegs(nearEnds, edgeLanes(nearEnds, near.map(nodeBox)), near.map(nodeBox)).get("a-out-c")).toBe(300);
  });

  it("leaves no edge of a tidied graph running behind a card", () => {
    const graph = laidOut(reviewRounds());
    const boxes = graph.nodes.map(nodeBox);
    const ends = endsOf(graph), lanes = edgeLanes(ends, boxes);
    // The second round's approval skips the cards between it and the last step, in its own row.
    const skipping = ends.find((end) => end.id === "review2-approved-final")!;
    expect(graph.nodes.find((n) => n.id === "review2")!.y).toBe(graph.nodes.find((n) => n.id === "review3")!.y);
    expect(lanes.has(skipping.id)).toBe(true);
    for (const end of ends.filter((each) => !lanes.has(each.id))) {
      const points = curvePoints(edgePath(end.from, end.to));
      for (let t = 0; t <= 1; t += 0.01) {
        const p = bezier(points, t);
        expect(boxes.some((box) => box.x < p.x && p.x < box.x + box.w && box.y < p.y && p.y < box.y + box.h)).toBe(false);
      }
    }
  });

  it("gives edges leaving one column upright legs of their own where they would share a line", () => {
    const from = (y: number) => ({ x: 288, y });
    const ends = [
      { id: "far", from: from(80), to: { x: 39, y: 600 } },
      { id: "near", from: from(176), to: { x: 39, y: 400 } },
      { id: "below", from: from(600), to: { x: 39, y: 900 } },
    ];
    const lanes = new Map([["far", 500], ["near", 300], ["below", 800]]);
    // The shorter leg is the inner one, so that neither crosses the other; "below" overlaps neither.
    expect(Object.fromEntries(edgeLegs(ends, lanes, []))).toEqual({ near: 312, far: 324, below: 312 });
    expect(edgePath(ends[0].from, ends[0].to, 500, 324)).toContain("Q 324 80 ");
    expect(edgeMidpoint(ends[0].from, ends[0].to, 500, 324)).toEqual({ x: (324 + 15) / 2, y: 500 });
    // With a card where the outer leg would go, it runs down the nearer side of the other.
    expect(edgeLegs(ends, lanes, [{ x: 320, y: 200, w: 240, h: 64 }]).get("far")).toBe(300);
  });

  it("draws an edge without a lane as the curve it always was", () => {
    const from = { x: 600, y: 100 }, to = { x: 48, y: 300 };
    expect(edgePath(from, to, undefined)).toBe(edgePath(from, to));
    expect(edgeMidpoint(from, to, undefined)).toEqual(edgeMidpoint(from, to));
  });
});

describe("placing a new node", () => {
  it("wraps a chain built a step at a time back to the left edge, below, past the fifth column", () => {
    let graph: Graph = { nodes: [node("s0", "manual", 48, 48)], edges: [] };
    for (let i = 1; i <= 12; i++) {
      const at = placeAfter(graph, `s${i - 1}`, "out", "call");
      graph = { nodes: [...graph.nodes, node(`s${i}`, "call", at.x, at.y)], edges: [...graph.edges, edge(`s${i - 1}`, `s${i}`)] };
    }
    const bounds = graphBounds(graph.nodes)!;
    expect(bounds.w).toBe(5 * 336 - 96);
    const s5 = graph.nodes.find((n) => n.id === "s5")!;
    expect(s5.x).toBe(48);
    expect(s5.y).toBe(48 + 64 + 96);
    for (const a of graph.nodes) for (const b of graph.nodes) if (a !== b) expect(overlaps(nodeBox(a), nodeBox(b))).toBe(false);
  });

  it("puts a node added after an output to its right, level with that output", () => {
    const start = node("start", "manual", 48, 48);
    const at = placeAfter({ nodes: [start], edges: [] }, "start", "out", "set");
    expect(at).toEqual({ x: 48 + NODE_W + 96, y: 48 });
    expect(inputAnchor(node("new", "set", at.x, at.y))).toEqual({ x: at.x, y: outputAnchor(start, "out").y });
  });

  it("puts a node added after a branch's output as level with it as the grid allows", () => {
    const check = node("check", "condition", 48, 48);
    const graph: Graph = { nodes: [check], edges: [] };
    const placed = ["true", "false"].map((port) => {
      const at = placeAfter(graph, "check", port, "set");
      expect(at.x).toBe(48 + NODE_W + 96);
      expect(at.y % GRID).toBe(0);
      expect(Math.abs(inputAnchor(node("new", "set", at.x, at.y)).y - outputAnchor(check, port).y)).toBeLessThanOrEqual(GRID / 2);
      return at.y;
    });
    expect(placed[0]).toBeLessThan(placed[1]);
  });

  it("moves a node added after an output down past the nodes in its way", () => {
    const graph: Graph = {
      nodes: [node("start", "manual", 48, 48), node("first", "call", 384, 48), node("second", "condition", 384, 128)],
      edges: [edge("start", "first"), edge("start", "second")],
    };
    const at = placeAfter(graph, "start", "out", "set");
    expect(at.x).toBe(384);
    expect(at.y % GRID).toBe(0);
    const box = { ...at, ...nodeSize({ kind: "set" }) };
    for (const other of graph.nodes) {
      const grown = { x: box.x - 16, y: box.y - 16, w: box.w + 32, h: box.h + 32 };
      expect(overlaps(grown, nodeBox(other))).toBe(false);
    }
    expect(at.y).toBe(128 + 128 + 16);
  });

  it("places a node after a source that does not exist as if near the origin", () => {
    const graph: Graph = { nodes: [], edges: [] };
    expect(placeAfter(graph, "ghost", "out", "call")).toEqual(placeNear(graph, { x: 0, y: 0 }, "call"));
  });

  it("centres a new unconnected node on the point it is dropped at", () => {
    expect(placeNear({ nodes: [], edges: [] }, { x: 500, y: 300 }, "call")).toEqual({ x: 384, y: 272 });
  });

  it("nudges a new unconnected node until it is clear of every node", () => {
    const graph: Graph = { nodes: [node("a", "call", 384, 272), node("b", "condition", 400, 320)], edges: [] };
    const at = placeNear(graph, { x: 500, y: 300 }, "call");
    expect(at.x % GRID).toBe(0);
    expect(at.y % GRID).toBe(0);
    const box = { ...at, ...nodeSize({ kind: "call" }) };
    for (const other of graph.nodes) expect(overlaps(box, nodeBox(other))).toBe(false);
  });
});
