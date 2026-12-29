// The canvas's geometry: how big a node is and where its connection points sit, the curve or
// route an edge is drawn as, the pan/zoom view's math, and where nodes go when the graph is tidied
// or a node is added. Pure math over plain data, no DOM; the editor's CSS uses the same numbers.

import type { Graph, WorkflowEdge, WorkflowNode } from "./protocol.ts";
import { kindSpec } from "./graph.ts";

/* ── Sizes ──────────────────────────────────────────────────────────────── */

/** A node card's width, in canvas pixels. */
export const NODE_W = 240;
/** The height of a node's head (icon, title, one-line summary): all of a single-output node. */
export const NODE_HEAD_H = 64;
/** The height of each output row below the head of a node with several outputs. */
export const PORT_ROW_H = 28;
/** The space below the last output row. */
export const PORT_PAD = 8;
/** The grid node positions snap to. */
export const GRID = 8;
/** The smallest zoom (25%). */
export const MIN_ZOOM = 0.25;
/** The largest zoom (200%). */
export const MAX_ZOOM = 2;
/** The zoom levels the + and − buttons step through. */
export const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];

// The space between columns of a tidied graph, and between the nodes stacked in one.
const COLUMN_GAP = 96;
const ROW_GAP = 32;
// Where a tidied graph starts, and the padding `fitView` leaves by default.
const MARGIN = 48;
// A tidied graph more columns wide than this wraps into bands stacked top to bottom, each of
// about `BAND_COLUMNS` and at most `WRAP_AFTER` columns, `BAND_GAP` apart.
const WRAP_AFTER = 6;
const BAND_COLUMNS = 5;
const BAND_GAP = 96;
// The least height of a strip across the graph that no node reaches into for edges to be routed
// through it, and the room between two edges' lanes in one.
const GUTTER_MIN = 64;
const LANE_GAP = 12;
// How far a routed edge runs straight out of its source and into its target, how far instead where
// a node or another edge is in the way there, and its corners' radius.
const STUB = 24;
const LEGS = [STUB, 36, 48, 12, 30, 42, 18, 54, 6];
const CORNER = 12;
// How far a placed node keeps from the nodes already there.
const CLEARANCE = 16;
// How close to 100% a zoom snaps to exactly 100%.
const ONE_EPSILON = 1e-3;

/** A point, in canvas or screen pixels. */
export interface Point {
  x: number;
  y: number;
}

/** A width and height. */
export interface Size {
  w: number;
  h: number;
}

/** A rectangle: its top-left corner and its size. */
export interface Box extends Point, Size {}

/** Canvas → screen: `screen = canvas * scale + (x, y)`. */
export interface View {
  scale: number;
  x: number;
  y: number;
}

/** `value` rounded to the nearest multiple of `GRID`. */
export function snap(value: number): number {
  // `+ 0` turns -0 into 0.
  return Math.round(value / GRID) * GRID + 0;
}

/** The size of a node of this kind: the head, plus one row per output when it has several. */
export function nodeSize(node: Pick<WorkflowNode, "kind">): Size {
  const ports = kindSpec(node.kind).ports.length;
  if (ports <= 1) return { w: NODE_W, h: NODE_HEAD_H };
  return { w: NODE_W, h: NODE_HEAD_H + ports * PORT_ROW_H + PORT_PAD };
}

/** The rectangle `node` covers on the canvas. */
export function nodeBox(node: WorkflowNode): Box {
  return { x: node.x, y: node.y, ...nodeSize(node) };
}

/** Where connections arrive at `node`: the middle of its head's left edge. */
export function inputAnchor(node: WorkflowNode): Point {
  return { x: node.x, y: node.y + NODE_HEAD_H / 2 };
}

/** The anchor of `port`; an unknown port falls back to the node's first. */
export function outputAnchor(node: WorkflowNode, port: string): Point {
  const ports = kindSpec(node.kind).ports;
  if (ports.length <= 1) return { x: node.x + NODE_W, y: node.y + NODE_HEAD_H / 2 };
  const row = Math.max(0, ports.findIndex((p) => p.id === port));
  return { x: node.x + NODE_W, y: node.y + NODE_HEAD_H + row * PORT_ROW_H + PORT_ROW_H / 2 };
}

/* ── Edges ──────────────────────────────────────────────────────────────── */

/**
 * The cubic Bézier an edge is drawn as: it leaves `from` heading right and arrives at `to`
 * heading right. The handles grow with the distance between the ends; a backward edge's grow
 * further, so it loops out past its source and back in from the left of its target.
 */
function edgeCurve(from: Point, to: Point): [Point, Point, Point, Point] {
  const dx = to.x - from.x;
  let reach = Math.max(40, Math.abs(dx) / 2);
  if (dx < 0) reach += Math.min(-dx, 80);
  return [from, { x: from.x + reach, y: from.y }, { x: to.x - reach, y: to.y }, to];
}

// One decimal place at most, so the path attribute does not change with float noise.
function round1(value: number): number {
  return Math.round(value * 10) / 10 + 0;
}

/**
 * The SVG path data of an edge from an output anchor to an input anchor: the curve, or with a
 * `run` (from `edgeRuns`) a route with rounded corners that leaves `from` heading right, turns to
 * the run, goes along it and comes back in heading right to `to`.
 */
export function edgePath(from: Point, to: Point, run?: [Point, Point]): string {
  if (run) return roundedPath([from, { x: run[0].x, y: from.y }, ...run, { x: run[1].x, y: to.y }, to]);
  const [p0, p1, p2, p3] = edgeCurve(from, to).map((p) => `${round1(p.x)} ${round1(p.y)}`);
  return `M ${p0} C ${p1}, ${p2}, ${p3}`;
}

/** The point halfway along that curve (t = 0.5), or along a route's run, where the edge's delete button sits. */
export function edgeMidpoint(from: Point, to: Point, run?: [Point, Point]): Point {
  if (run) return { x: (run[0].x + run[1].x) / 2, y: run[0].y };
  const [p0, p1, p2, p3] = edgeCurve(from, to);
  return {
    x: (p0.x + 3 * p1.x + 3 * p2.x + p3.x) / 8,
    y: (p0.y + 3 * p1.y + 3 * p2.y + p3.y) / 8,
  };
}

const pointText = (p: Point) => `${round1(p.x)} ${round1(p.y)}`;

// Straight lines between `points`, each corner rounded by up to `CORNER`.
function roundedPath(points: Point[]): string {
  const at = points.filter((p, i) => i === 0 || p.x !== points[i - 1].x || p.y !== points[i - 1].y);
  let d = `M ${pointText(at[0])}`;
  for (let i = 1; i < at.length - 1; i++) {
    const [a, p, b] = [at[i - 1], at[i], at[i + 1]];
    const inLength = Math.hypot(p.x - a.x, p.y - a.y), outLength = Math.hypot(b.x - p.x, b.y - p.y);
    const r = Math.min(CORNER, inLength / 2, outLength / 2);
    const enter = { x: p.x - ((p.x - a.x) / inLength) * r, y: p.y - ((p.y - a.y) / inLength) * r };
    const leave = { x: p.x + ((b.x - p.x) / outLength) * r, y: p.y + ((b.y - p.y) / outLength) * r };
    d += ` L ${pointText(enter)} Q ${pointText(p)} ${pointText(leave)}`;
  }
  return at.length > 1 ? `${d} L ${pointText(at[at.length - 1])}` : d;
}

/** A strip across the whole graph that no node reaches into: `top` and `bottom` are canvas y's. */
export interface Gutter {
  top: number;
  bottom: number;
}

/** The gutters between `boxes`, top to bottom: the strips at least `GUTTER_MIN` tall that no box reaches into. */
export function gutters(boxes: Box[]): Gutter[] {
  const found: Gutter[] = [];
  let reach = -Infinity;
  for (const box of boxes.toSorted((a, b) => a.y - b.y)) {
    if (reach > -Infinity && box.y - reach >= GUTTER_MIN) found.push({ top: reach, bottom: box.y });
    reach = Math.max(reach, box.y + box.h);
  }
  return found;
}

/** An edge's id and its two ends, as `edgeLanes` takes them. */
export interface EdgeEnds {
  id: string;
  from: Point;
  to: Point;
}

// Whether the upright line at `x` from `y1` to `y2` passes through any of `boxes`.
function blocked(x: number, y1: number, y2: number, boxes: Box[]): boolean {
  const top = Math.min(y1, y2), bottom = Math.max(y1, y2);
  return boxes.some((box) => box.x < x && x < box.x + box.w && box.y < bottom && top < box.y + box.h);
}

// The places a route may turn, `LEGS` from the end at `x` (to its left for `side` -1), where its
// upright leg from `y1` to `y2` passes through none of `boxes`.
function clearLegs(x: number, side: 1 | -1, y1: number, y2: number, boxes: Box[]): number[] {
  return LEGS.map((leg) => x + side * leg).filter((at) => !blocked(at, y1, y2, boxes));
}

// Whether the cubic Bézier `curve` passes through `box`: its control points bound it, so each half
// is looked at in turn for as long as the bounds of its points still reach into the box.
function curveCrosses(curve: Point[], box: Box): boolean {
  const xs = curve.map((p) => p.x), ys = curve.map((p) => p.y);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
  if (right <= box.x || box.x + box.w <= left || bottom <= box.y || box.y + box.h <= top) return false;
  if (right - left < 1 && bottom - top < 1) return true;
  const middle = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const [p0, p1, p2, p3] = curve;
  const a = middle(p0, p1), b = middle(p1, p2), c = middle(p2, p3), d = middle(a, b), e = middle(b, c), half = middle(d, e);
  return curveCrosses([p0, a, d, half], box) || curveCrosses([half, e, c, p3], box);
}

/**
 * The lane (a canvas y) of each edge that has a gutter between its ends, by the edge's id: the
 * edge is routed along it rather than curved across the nodes between. An edge takes the gutter
 * nearest its target whose route's upright legs, beside its source and its target, pass through
 * no node (in a tidied graph they run down the gaps between columns), and is curved as before when
 * there is none. The edges in one gutter share it out `LANE_GAP` apart (closer when they would
 * not fit) about its middle, the one whose target is furthest left on top, so that where they come
 * down to their targets they cross none of the others. An edge whose curve would pass behind a
 * node takes, when there is no such gutter between its ends, the shortest way round it can reach:
 * along another gutter, or the space above or below the whole graph. Such edges run nearest the
 * row they go round, the shortest first, on either side of those that cross from row to row.
 */
export function edgeLanes(edges: EdgeEnds[], boxes: Box[]): Map<string, number> {
  const strips = gutters(boxes);
  const top = Math.min(...boxes.map((box) => box.y)), bottom = Math.max(...boxes.map((box) => box.y + box.h));
  const around = [...strips, { top: bottom, bottom: bottom + GUTTER_MIN }, { top: top - GUTTER_MIN, bottom: top }];
  const using = new Map<Gutter, EdgeEnds[]>();
  for (const edge of edges) {
    const high = Math.min(edge.from.y, edge.to.y), low = Math.max(edge.from.y, edge.to.y);
    const between = strips.filter((gutter) => high < gutter.top && gutter.bottom < low);
    if (edge.to.y > edge.from.y) between.reverse();
    const reached = (strip: Gutter) => {
      const middle = (strip.top + strip.bottom) / 2;
      return clearLegs(edge.from.x, 1, edge.from.y, middle, boxes).length && clearLegs(edge.to.x, -1, middle, edge.to.y, boxes).length;
    };
    let gutter = between.find(reached);
    if (!gutter && boxes.some((box) => curveCrosses(edgeCurve(edge.from, edge.to), box))) {
      const twice = ({ top, bottom }: Gutter) => Math.abs(top + bottom - 2 * edge.from.y) + Math.abs(top + bottom - 2 * edge.to.y);
      gutter = around.toSorted((a, b) => twice(a) - twice(b)).find(reached);
    }
    if (!gutter) continue;
    const list = using.get(gutter);
    if (list) list.push(edge);
    else using.set(gutter, [edge]);
  }
  const lanes = new Map<string, number>();
  for (const [gutter, list] of using) {
    const room = gutter.bottom - gutter.top - 2 * CORNER;
    const step = list.length > 1 ? Math.min(LANE_GAP, room / (list.length - 1)) : 0;
    const middle = (gutter.top + gutter.bottom) / 2;
    // -1 for an edge that goes round the row above, 1 round the row below, 0 from one to the other.
    const side = ({ from, to }: EdgeEnds) => (from.y < middle && to.y < middle ? -1 : from.y > middle && to.y > middle ? 1 : 0);
    const span = ({ from, to }: EdgeEnds) => Math.abs(to.x - from.x);
    list.sort((a, b) =>
      side(a) - side(b) || (side(a) ? side(a) * (span(b) - span(a)) : a.to.x - b.to.x) || compareIds(a.id, b.id));
    list.forEach((edge, i) => lanes.set(edge.id, middle + (i - (list.length - 1) / 2) * step));
  }
  return lanes;
}

/**
 * The stretch of its lane each edge with one runs along, between its two turns, by the edge's id.
 * It turns `STUB` from its ends, or at the first of `LEGS` where the upright leg passes through no
 * node and, beside its source, overlaps none leaving the same column, the shorter leg choosing
 * first; when all are taken there, at the first through no node.
 */
export function edgeRuns(edges: EdgeEnds[], lanes: Map<string, number>, boxes: Box[]): Map<string, [Point, Point]> {
  const legs = edges.flatMap(({ id, from, to }) => {
    const lane = lanes.get(id);
    return lane === undefined ? [] : [{ id, from, to, lane, top: Math.min(from.y, lane), bottom: Math.max(from.y, lane), x: from.x + STUB }];
  });
  legs.sort((a, b) => a.bottom - a.top - (b.bottom - b.top) || compareIds(a.id, b.id));
  legs.forEach((leg, i) => {
    const taken = new Set<number>();
    for (const other of legs.slice(0, i)) {
      if (other.from.x === leg.from.x && other.top < leg.bottom && leg.top < other.bottom) taken.add(other.x);
    }
    const clear = clearLegs(leg.from.x, 1, leg.top, leg.bottom, boxes);
    leg.x = clear.find((x) => !taken.has(x)) ?? clear[0] ?? leg.x;
  });
  return new Map(legs.map(({ id, to, lane, x }) =>
    [id, [{ x, y: lane }, { x: clearLegs(to.x, -1, lane, to.y, boxes)[0] ?? to.x - STUB, y: lane }]]));
}

/* ── View ───────────────────────────────────────────────────────────────── */

/** The box around every node and the `turns` of the edges routed around them, or null for an empty graph. */
export function graphBounds(nodes: WorkflowNode[], turns: Point[] = []): Box | null {
  if (!nodes.length) return null;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const box of [...nodes.map(nodeBox), ...turns.map((turn) => ({ ...turn, w: 0, h: 0 }))]) {
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.w);
    bottom = Math.max(bottom, box.y + box.h);
  }
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/** The canvas point shown at `screen`. */
export function toCanvas(view: View, screen: Point): Point {
  return { x: (screen.x - view.x) / view.scale, y: (screen.y - view.y) / view.scale };
}

/** Where the canvas point `canvas` is shown on screen. */
export function toScreen(view: View, canvas: Point): Point {
  return { x: canvas.x * view.scale + view.x, y: canvas.y * view.scale + view.y };
}

function clampScale(scale: number): number {
  const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
  return Math.abs(clamped - 1) < ONE_EPSILON ? 1 : clamped;
}

/** `view` at `scale` (clamped), keeping the canvas point under `screen` where it is. */
function zoomTo(view: View, scale: number, screen: Point): View {
  const next = clampScale(scale);
  const k = next / view.scale;
  return { scale: next, x: screen.x - (screen.x - view.x) * k, y: screen.y - (screen.y - view.y) * k };
}

/** `view` scaled by `factor` (clamped to the zoom range) so the canvas point under `screen` stays put. */
export function zoomAt(view: View, factor: number, screen: Point): View {
  if (!Number.isFinite(factor) || factor <= 0) return view;
  return zoomTo(view, view.scale * factor, screen);
}

/** The next step above (`direction` 1) or below (-1) the view's scale, zooming about the viewport's centre. */
export function stepZoom(view: View, direction: 1 | -1, viewport: Size): View {
  // A scale within a hair of a step counts as on it, so a step is never one too small.
  const scale =
    direction > 0
      ? (ZOOM_STEPS.find((s) => s > view.scale * (1 + ONE_EPSILON)) ?? MAX_ZOOM)
      : (ZOOM_STEPS.toReversed().find((s) => s < view.scale / (1 + ONE_EPSILON)) ?? MIN_ZOOM);
  return zoomTo(view, scale, { x: viewport.w / 2, y: viewport.h / 2 });
}

/**
 * The view that shows all of `bounds` centred in `viewport` with `padding` screen pixels around
 * it, never above 100%. An empty graph (null) gets scale 1 with the origin near the top left.
 */
export function fitView(bounds: Box | null, viewport: Size, padding = MARGIN): View {
  if (!bounds) return { scale: 1, x: 0, y: 0 };
  if (!(viewport.w > 0 && viewport.h > 0)) return { scale: 1, x: padding - bounds.x, y: padding - bounds.y };
  const room = { w: Math.max(1, viewport.w - 2 * padding), h: Math.max(1, viewport.h - 2 * padding) };
  const fit = Math.min(room.w / Math.max(1, bounds.w), room.h / Math.max(1, bounds.h));
  const scale = clampScale(Math.min(1, fit));
  return {
    scale,
    x: viewport.w / 2 - (bounds.x + bounds.w / 2) * scale,
    y: viewport.h / 2 - (bounds.y + bounds.h / 2) * scale,
  };
}

/**
 * A wheel event's zoom factor from its deltaY (and deltaMode): smooth for trackpad pinches,
 * bounded per event. Negative deltaY (pinching out, or wheeling up) zooms in.
 */
export function wheelZoomFactor(deltaY: number, deltaMode = 0): number {
  const pixels = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  if (!Number.isFinite(pixels)) return 1;
  return Math.exp(-Math.max(-30, Math.min(30, pixels)) * 0.01);
}

/* ── Layout ─────────────────────────────────────────────────────────────── */

// Higher on the canvas first, then further left, then by id.
function byPosition(a: WorkflowNode, b: WorkflowNode): number {
  return a.y - b.y || a.x - b.x || compareIds(a.id, b.id);
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

/**
 * `edges` without those that close a loop, found by a walk from the nodes nothing leads to (in
 * `nodes`' order), then from the rest. An acyclic graph keeps every edge.
 */
function withoutLoops(nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowEdge[] {
  const outgoing = groupBy(edges, (edge) => edge.from);
  const led = new Set(edges.map((edge) => edge.to));
  const starts = [...nodes.filter((node) => !led.has(node.id)), ...nodes.filter((node) => led.has(node.id))];
  const state = new Map<string, "open" | "done">();
  const loops = new Set<WorkflowEdge>();
  const visit = (id: string): void => {
    state.set(id, "open");
    for (const edge of outgoing.get(id) ?? []) {
      const seen = state.get(edge.to);
      if (seen === "open") loops.add(edge);
      else if (!seen) visit(edge.to);
    }
    state.set(id, "done");
  };
  for (const node of starts) if (!state.has(node.id)) visit(node.id);
  return edges.filter((edge) => !loops.has(edge));
}

/** Each node's column: the length of the longest path to it from a node nothing leads to. */
function columnsOf(nodes: WorkflowNode[], edges: WorkflowEdge[]): Map<string, number> {
  const outgoing = groupBy(edges, (edge) => edge.from);
  const column = new Map(nodes.map((node) => [node.id, 0]));
  const waitingOn = new Map(nodes.map((node) => [node.id, 0]));
  for (const edge of edges) waitingOn.set(edge.to, (waitingOn.get(edge.to) ?? 0) + 1);
  const ready = nodes.filter((node) => waitingOn.get(node.id) === 0).map((node) => node.id);
  for (const id of ready) {
    for (const edge of outgoing.get(id) ?? []) {
      column.set(edge.to, Math.max(column.get(edge.to) ?? 0, (column.get(id) ?? 0) + 1));
      const left = (waitingOn.get(edge.to) ?? 0) - 1;
      waitingOn.set(edge.to, left);
      if (left === 0) ready.push(edge.to);
    }
  }
  return column;
}

/**
 * Where each node goes when the graph is tidied, by id: a layered layout, flowing left to right.
 * A node's column is the longest path to it; within a column, nodes sit level with the outputs
 * that lead to them (true above false), and the nodes nothing leads to keep their order from top
 * to bottom. A loop is laid out as if its closing edge were absent. A graph more than
 * `WRAP_AFTER` columns wide wraps, like text, into bands stacked top to bottom (see `bandStarts`):
 * each band is that one-row layout's columns moved by the same distance, and a gutter of at least
 * `BAND_GAP` lies between two bands, for the edges between them to be routed through.
 */
export function autoLayout(graph: Graph): Record<string, Point> {
  const nodes = graph.nodes.toSorted(byPosition);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const edges = withoutLoops(
    nodes,
    graph.edges.filter((edge) => edge.from !== edge.to && byId.has(edge.from) && byId.has(edge.to)),
  );
  const column = columnsOf(nodes, edges);
  const columns: WorkflowNode[][] = [];
  for (const node of nodes) (columns[column.get(node.id) ?? 0] ??= []).push(node);

  const heightOf = (members: WorkflowNode[]) =>
    members.reduce((sum, node) => sum + nodeSize(node).h, 0) + ROW_GAP * (members.length - 1);
  const tallest = Math.max(0, ...columns.map(heightOf));
  const incoming = groupBy(edges, (edge) => edge.to);
  const placed = new Map<string, Point>();

  // Where a node's incoming edges leave from, on average, and the earliest output they leave by.
  const pull = (node: WorkflowNode) => {
    let total = 0, count = 0, port = Infinity;
    for (const edge of incoming.get(node.id) ?? []) {
      const source = byId.get(edge.from);
      if (!source) continue;
      total += outputAnchor({ ...source, ...placed.get(source.id) }, edge.port).y;
      count++;
      port = Math.min(port, Math.max(0, kindSpec(source.kind).ports.findIndex((p) => p.id === edge.port)));
    }
    return { node, level: count ? total / count : 0, port };
  };

  columns.forEach((members, index) => {
    const ordered =
      index === 0
        ? members
        : members
            .map(pull)
            .sort((a, b) => a.level - b.level || a.port - b.port || byPosition(a.node, b.node))
            .map((entry) => entry.node);
    const x = MARGIN + index * (NODE_W + COLUMN_GAP);
    let y = snap(MARGIN + (tallest - heightOf(members)) / 2);
    for (const node of ordered) {
      placed.set(node.id, { x, y });
      y += nodeSize(node).h + ROW_GAP;
    }
  });

  const starts = bandStarts(columns.length, column, edges);
  let top = MARGIN;
  starts.forEach((start, band) => {
    const members = columns.slice(start, starts[band + 1] ?? columns.length).flat();
    const highest = Math.min(...members.map((node) => placed.get(node.id)!.y));
    let bottom = top;
    for (const node of members) {
      const at = placed.get(node.id)!;
      const y = at.y - highest + top;
      placed.set(node.id, { x: at.x - start * (NODE_W + COLUMN_GAP), y });
      bottom = Math.max(bottom, y + nodeSize(node).h);
    }
    top = Math.ceil((bottom + BAND_GAP) / GRID) * GRID;
  });
  return Object.fromEntries(placed);
}

/**
 * The first column of each band `count` columns wrap into: one band of them all up to
 * `WRAP_AFTER`; otherwise `ceil(count / BAND_COLUMNS)` bands of balanced widths, each cut moved a
 * column either way when fewer edges cross it there, and no band wider than `WRAP_AFTER`.
 */
function bandStarts(count: number, column: Map<string, number>, edges: WorkflowEdge[]): number[] {
  if (count <= WRAP_AFTER) return [0];
  const bands = Math.ceil(count / BAND_COLUMNS);
  const crossing = (cut: number) =>
    edges.filter((edge) => (column.get(edge.from) ?? 0) < cut && (column.get(edge.to) ?? 0) >= cut).length;
  const starts = [0];
  for (let band = 1; band < bands; band++) {
    const previous = starts[band - 1];
    const balanced = Math.round((band * count) / bands);
    // The balanced cut first, so it wins a tie.
    const fits = (cut: number) =>
      cut - previous >= 1 && cut - previous <= WRAP_AFTER && count - cut >= bands - band && count - cut <= (bands - band) * WRAP_AFTER;
    const options = [balanced, balanced - 1, balanced + 1].filter(fits);
    let best = options[0] ?? balanced;
    for (const cut of options) if (crossing(cut) < crossing(best)) best = cut;
    starts.push(best);
  }
  return starts;
}

/* ── Placing a new node ─────────────────────────────────────────────────── */

// The first node `box`, grown by the clearance, overlaps.
function overlapping(nodes: WorkflowNode[], box: Box): WorkflowNode | undefined {
  return nodes.find((node) => {
    const other = nodeBox(node);
    return (
      box.x - CLEARANCE < other.x + other.w &&
      other.x < box.x + box.w + CLEARANCE &&
      box.y - CLEARANCE < other.y + other.h &&
      other.y < box.y + box.h + CLEARANCE
    );
  });
}

/**
 * Where a new node connected from `source`'s `port` goes: to the source's right, level with that
 * output -- or, when that is past the `BAND_COLUMNS`th column from the graph's left edge, back at
 * that edge below the whole graph, a band's gap down, as a tidied graph wraps -- then moved down
 * past whichever node it would overlap, until it is clear of every node.
 */
export function placeAfter(graph: Graph, sourceId: string, port: string, kind: WorkflowNode["kind"]): Point {
  const source = graph.nodes.find((node) => node.id === sourceId);
  if (!source) return placeNear(graph, { x: 0, y: 0 }, kind);
  const size = nodeSize({ kind });
  const bounds = graphBounds(graph.nodes)!;
  let x = snap(source.x + NODE_W + COLUMN_GAP);
  let y = snap(outputAnchor(source, port).y - NODE_HEAD_H / 2);
  if (x - bounds.x >= BAND_COLUMNS * (NODE_W + COLUMN_GAP)) {
    x = snap(bounds.x);
    y = Math.ceil((bounds.y + bounds.h + BAND_GAP) / GRID) * GRID;
  }
  // Each move puts the node below the one it overlapped, so it meets each node at most once.
  for (let tries = 0; tries <= graph.nodes.length; tries++) {
    const other = overlapping(graph.nodes, { x, y, ...size });
    if (!other) break;
    y = Math.ceil((other.y + nodeSize(other).h + CLEARANCE) / GRID) * GRID;
  }
  return { x, y };
}

/**
 * Where a new unconnected node goes: at `near` (a canvas point, taken as the node's centre),
 * moved down and to the right until it is clear of every node.
 */
export function placeNear(graph: Graph, near: Point, kind: WorkflowNode["kind"]): Point {
  const size = nodeSize({ kind });
  let x = snap(near.x - size.w / 2), y = snap(near.y - size.h / 2);
  for (let tries = 0; tries < 64 && overlapping(graph.nodes, { x, y, ...size }); tries++) {
    x += 32;
    y += 32;
  }
  return { x, y };
}
