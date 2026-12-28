// The canvas: the nodes as cards, the connections as curves, and the gestures on them -- panning
// and zooming the view, dragging a node, drawing a connection from a port, picking a node or a
// connection. It draws from the app's state and asks the app for every change; the arithmetic is
// lib/geometry.ts.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { GraphOp, WorkflowEdge, WorkflowNode } from "./protocol.ts";
import { type App, bornOf, describeStep, shownGraph, summarize, viewedRun } from "./app.ts";
import { isTrigger, kindSpec } from "./graph.ts";
import {
  GRID,
  NODE_W,
  type Point,
  type Size,
  edgeLanes,
  edgeMidpoint,
  edgePath,
  edgeRuns,
  fitView,
  graphBounds,
  inputAnchor,
  nodeBox,
  nodeSize,
  outputAnchor,
  snap,
  stepZoom,
  toCanvas,
  wheelZoomFactor,
  zoomAt,
} from "./geometry.ts";
import { KIND_ICONS, UI_ICONS } from "./icons.ts";

/** The canvas, as the editor's shell holds it. */
export interface Canvas {
  readonly element: HTMLElement;
  /** Redraws the nodes and connections from the app's state. */
  render(): void;
  /** Moves the drawing to the app's view. */
  applyView(): void;
  /** Shows the whole workflow; or, when `readable`, as much of it from its start as stays legible. */
  fit(readable?: boolean): void;
  zoom(direction: 1 | -1): void;
  /** The canvas point at the middle of what is visible. */
  center(): Point;
}

const SVG_NS = "http://www.w3.org/2000/svg";
/** How far a pointer travels before a press becomes a drag. */
const DRAG_SLOP = 4;
/** The smallest scale a workflow is first shown at, and the room left around it then. */
const READABLE_ZOOM = 0.5;
const FIT_MARGIN = 24;
/** How far short of the target's port a connection's arrow stops. */
const ARROW_GAP = 9;
const DOT_SPACING = 24;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

/** One node's card and the parts of it that change. */
interface NodeView {
  /** Which step the card was built for: its kind, and the step or the run's step it is (see `drawNodes`). */
  made: string;
  root: HTMLElement;
  title: HTMLElement;
  sub: HTMLElement;
  /** The mark of a setting the step cannot use as it stands (see `AppState.problems`). */
  warn: HTMLElement;
  state: HTMLElement;
}

/** One connection's curve. */
interface EdgeView {
  group: SVGGElement;
  hit: SVGPathElement;
  line: SVGPathElement;
}

type Gesture =
  | { type: "pan"; start: Point; origin: Point; moved: boolean }
  // `only` checks that the step moved is still the one that was pressed. Null when it is not the
  // workflow's to move: pressed on a viewed run's card, or a run came to be shown meanwhile.
  | { type: "drag"; id: string; born: number | undefined; start: Point; origin: Point; moved: boolean; only: GraphOp[] | null }
  // `only` checks that each end is still the step it was when the gesture picked it: `from` when
  // it was pressed, `target` when the pointer came over it (see `App.only`).
  | { type: "connect"; from: string; port: string; born: number | undefined; start: Point; moved: boolean; target: string | null; only: { from: GraphOp[]; target: GraphOp[] } }
  | { type: "pinch"; distance: number; middle: Point; view: App["state"]["view"] };

const STATE_ICONS: Record<string, string> = {
  succeeded: UI_ICONS.check,
  failed: UI_ICONS.close,
  waiting: UI_ICONS.wait,
  skipped: UI_ICONS.skip,
};

export function createCanvas(app: App): Canvas {
  const edgeLayer = svg("svg", { class: "edges", "aria-hidden": "true" });
  const defs = svg("defs");
  for (const name of ["", "selected", "taken"]) {
    const marker = svg("marker", {
      id: `wf-arrow${name && "-" + name}`,
      viewBox: "0 0 10 10",
      refX: "8.5",
      refY: "5",
      markerWidth: "7",
      markerHeight: "7",
      orient: "auto-start-reverse",
      markerUnits: "userSpaceOnUse",
    });
    marker.append(svg("path", { class: `arrow ${name}`.trim(), d: "M1 1.5 9 5 1 8.5z" }));
    defs.append(marker);
  }
  const edgeGroup = svg("g");
  const draft = svg("path", { class: "edge-draft" });
  draft.style.display = "none";
  edgeLayer.append(defs, edgeGroup, draft);

  const nodeLayer = el("div", { class: "nodes" });
  const removeEdge = el("button", {
    class: "edge-del",
    type: "button",
    title: "Remove this connection",
    "aria-label": "Remove this connection",
    html: icon(UI_ICONS.close),
    hidden: true,
    onclick: () => app.removeSelection(),
  });
  const world = el("div", { class: "world" }, [edgeLayer, nodeLayer, removeEdge]);
  const stage = el("div", { class: "stage", tabindex: "0", role: "group", "aria-label": "Workflow canvas" }, [world]);

  const nodeViews = new Map<string, NodeView>();
  const edgeViews = new Map<string, EdgeView>();
  // Where a node being dragged is, until the server has the move: of the step that came to be at
  // `born`, not of another that takes its name meanwhile.
  const dragged = new Map<string, Point & { born: number | undefined }>();
  const pointers = new Map<number, Point>();
  let gesture: Gesture | null = null;

  const viewport = (): Size => ({ w: stage.clientWidth, h: stage.clientHeight });
  // A move not yet saved is of the workflow's step: a viewed run's step of that name stays put,
  // and so does a step put in the moved one's place.
  const placed = (node: WorkflowNode): WorkflowNode => {
    const at = viewing() ? undefined : dragged.get(node.id);
    return at && at.born === bornOf(app.state.workflow, node.id) ? { ...node, x: at.x, y: at.y } : node;
  };
  const nodeById = (id: string) => shownGraph(app.state).nodes.find((node) => node.id === id);
  // A viewed run is drawn as it ran, not as the workflow is now: nothing on it can be edited.
  function viewing(): boolean {
    return app.state.viewingRun !== null;
  }

  /* ── Drawing ──────────────────────────────────────────────────────────── */

  function buildNode(node: WorkflowNode): NodeView {
    const spec = kindSpec(node.kind);
    const title = el("div", { class: "node-title" });
    const sub = el("div", { class: "node-sub" });
    const warn = el("span", { class: "node-warn", html: icon(UI_ICONS.alert), hidden: true });
    const state = el("span", { class: "node-state" });
    const root = el("div", { class: `node g-${spec.group}${spec.ports.length > 1 ? " multi" : ""}`, tabindex: "0", role: "button", "data-id": node.id }, [
      el("div", { class: "node-head" }, [
        el("span", { class: "node-icon", html: icon(KIND_ICONS[node.kind]) }),
        el("div", { class: "node-text" }, [title, sub]),
        warn,
        state,
      ]),
      spec.ports.length > 1 && spec.ports.map((port) => el("div", { class: "port-row", text: port.label })),
      !isTrigger(node.kind) && el("span", { class: "port inlet" }),
      spec.ports.map((port) => {
        const top = outputAnchor({ ...node, x: 0, y: 0 }, port.id).y - 7;
        return el("button", {
          class: "port out",
          type: "button",
          tabindex: "-1",
          "data-port": port.id,
          title: "Drag to another step to connect, or click to add a step here",
          "aria-label": `Add a step after ${port.label}`,
          style: { top: `${top}px` },
          html: icon(UI_ICONS.plus),
        });
      }),
    ].flat());
    return { made: "", root, title, sub, warn, state };
  }

  function drawNodes(): void {
    const { state } = app;
    const run = viewedRun(state);
    const seen = new Set<string>();
    // The problems are of the workflow as it is now: a viewed run's steps, drawn in its place, may
    // only share names with its steps.
    const problems = new Map<string, string[]>();
    if (state.viewingRun === null) {
      for (const each of state.problems) problems.set(each.node, [...(problems.get(each.node) ?? []), each.problem]);
    }
    for (const node of shownGraph(state).nodes) {
      seen.add(node.id);
      // A card is for one step. Another under the same name -- the step that replaced it, or a
      // viewed run's -- gets its own, so that the focus does not pass from one to the other.
      const made = `${node.kind} ${state.viewingRun === null ? `step ${bornOf(state.workflow, node.id)}` : `run ${state.viewingRun}`}`;
      let view = nodeViews.get(node.id);
      if (view?.made !== made) {
        view?.root.remove();
        view = { ...buildNode(node), made };
        nodeViews.set(node.id, view);
        nodeLayer.append(view.root);
      }
      const at = placed(node);
      view.root.style.left = `${at.x}px`;
      view.root.style.top = `${at.y}px`;
      view.title.textContent = node.title;
      const step = run?.steps[node.id];
      const summary = step ? { text: describeStep(step), problem: step.status === "failed" } : summarize(node, state.surroundings);
      view.sub.textContent = summary.text;
      view.sub.classList.toggle("problem", !!summary.problem);
      view.sub.title = summary.text;
      view.state.innerHTML = step && STATE_ICONS[step.status] ? icon(STATE_ICONS[step.status]) : "";
      const wrong = problems.get(node.id) ?? [];
      const said = wrong.length ? `. ${wrong.length === 1 ? "1 problem" : `${wrong.length} problems`}: ${wrong.join(" ")}` : "";
      view.warn.hidden = !wrong.length;
      view.warn.title = wrong.join("\n");
      const selected = state.selection?.type === "node" && state.selection.id === node.id;
      const base = view.root.className.split(" ").filter((name) => !name.startsWith("st-") && name !== "selected").join(" ");
      view.root.className = `${base}${selected ? " selected" : ""}${step ? ` st-${step.status}` : ""}`;
      view.root.setAttribute("aria-label", `${kindSpec(node.kind).label}: ${node.title}. ${summary.text}${said}`);
    }
    for (const [id, view] of nodeViews) {
      if (seen.has(id)) continue;
      view.root.remove();
      nodeViews.delete(id);
    }
  }

  // Both ends of a connection, with the arrow stopping short of the target's port.
  function ends(edge: WorkflowEdge): [Point, Point] | null {
    const from = nodeById(edge.from), to = nodeById(edge.to);
    if (!from || !to) return null;
    const target = inputAnchor(placed(to));
    return [outputAnchor(placed(from), edge.port), { x: target.x - ARROW_GAP, y: target.y }];
  }

  // Where each connection drawn around the cards runs, for `fit` to keep in sight.
  let runs = new Map<string, [Point, Point]>();

  function drawEdges(): void {
    const { state } = app;
    const run = viewedRun(state);
    const seen = new Set<string>();
    let selectedMiddle: Point | null = null;
    const graph = shownGraph(state);
    const drawn = graph.edges.flatMap((edge) => {
      const points = ends(edge);
      return points ? [{ edge, points }] : [];
    });
    // An edge between rows, or one whose curve would pass behind a card, is routed around the cards.
    const edgeEnds = drawn.map(({ edge, points }) => ({ id: edge.id, from: points[0], to: points[1] }));
    const boxes = graph.nodes.map((node) => nodeBox(placed(node)));
    runs = edgeRuns(edgeEnds, edgeLanes(edgeEnds, boxes), boxes);
    for (const { edge, points } of drawn) {
      seen.add(edge.id);
      let view = edgeViews.get(edge.id);
      if (!view) {
        const group = svg("g", { "data-id": edge.id });
        const hit = svg("path", { class: "edge-hit" });
        const line = svg("path", { class: "edge-line" });
        group.append(hit, line);
        edgeGroup.append(group);
        view = { group, hit, line };
        edgeViews.set(edge.id, view);
      }
      const path = edgePath(points[0], points[1], runs.get(edge.id));
      view.hit.setAttribute("d", path);
      view.line.setAttribute("d", path);
      const selected = state.selection?.type === "edge" && state.selection.id === edge.id;
      const source = run?.steps[edge.from];
      const sourceKind = nodeById(edge.from)?.kind;
      const taken = !!source && !!sourceKind && (source.status === "succeeded" || (source.status === "failed" && source.continued === true)) &&
        (source.port ?? kindSpec(sourceKind).ports[0].id) === edge.port && run!.steps[edge.to] !== undefined && run!.steps[edge.to].status !== "skipped";
      const mark = selected ? "selected" : taken ? "taken" : "";
      view.group.setAttribute("class", `edge ${mark}${run && !taken ? " dim" : ""}`.trim());
      view.line.setAttribute("marker-end", `url(#wf-arrow${mark && "-" + mark})`);
      if (selected) selectedMiddle = edgeMidpoint(points[0], points[1], runs.get(edge.id));
    }
    for (const [id, view] of edgeViews) {
      if (seen.has(id)) continue;
      view.group.remove();
      edgeViews.delete(id);
    }
    removeEdge.hidden = selectedMiddle === null || run !== undefined;
    if (selectedMiddle) {
      removeEdge.style.left = `${selectedMiddle.x}px`;
      removeEdge.style.top = `${selectedMiddle.y}px`;
    }
  }

  function render(): void {
    // What was being drawn or dragged is the workflow's. A run's steps, shown in its place, are not
    // those: the gesture ends there, having changed nothing.
    if (gesture?.type === "connect" && viewing()) endGesture();
    else if (gesture?.type === "drag" && viewing()) {
      dragged.delete(gesture.id);
      gesture.only = null;
    }
    stage.classList.toggle("viewing", viewedRun(app.state) !== undefined);
    drawNodes();
    drawEdges();
  }

  function applyView(): void {
    const { scale, x, y } = app.state.view;
    world.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    stage.style.backgroundSize = `${DOT_SPACING * scale}px ${DOT_SPACING * scale}px`;
    stage.style.backgroundPosition = `${x}px ${y}px`;
  }

  /* ── Gestures ─────────────────────────────────────────────────────────── */

  const local = (event: { clientX: number; clientY: number }): Point => {
    const box = stage.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  // The node under a point of the page, when a connection could end on it.
  function connectTarget(event: PointerEvent, from: string): string | null {
    const under = document.elementFromPoint?.(event.clientX, event.clientY)?.closest?.(".node");
    const id = under?.getAttribute("data-id");
    const node = id ? nodeById(id) : undefined;
    return node && node.id !== from && !isTrigger(node.kind) ? node.id : null;
  }

  function markTarget(id: string | null): void {
    for (const [nodeId, view] of nodeViews) view.root.classList.toggle("target", nodeId === id);
  }

  function endGesture(): void {
    gesture = null;
    draft.style.display = "none";
    markTarget(null);
    stage.classList.remove("panning", "connecting");
    for (const view of nodeViews.values()) view.root.classList.remove("dragging");
  }

  function startPinch(): void {
    const [a, b] = Array.from(pointers.values());
    // Two fingers take over from whatever one was doing: a node half dragged goes back.
    if (gesture?.type === "drag") dragged.delete(gesture.id);
    endGesture();
    render();
    gesture = {
      type: "pinch",
      distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      view: app.state.view,
    };
  }

  // What a press that did not move does, once its click arrives. Not on pointerup: a touch's click
  // is aimed after the pointerup, and would land on whatever that had just opened under the finger.
  let onClick: (() => void) | null = null;
  stage.addEventListener("click", () => {
    const act = onClick;
    onClick = null;
    act?.();
  });

  stage.addEventListener("pointerdown", (event) => {
    const target = event.target as Element;
    onClick = null;
    // The controls drawn over the canvas are not part of it: their presses are their own.
    if (target.closest(".edge-del, .banner, .hint")) return;
    if (event.pointerType === "mouse" && event.button !== 0 && event.button !== 1) return;
    const at = local(event);
    pointers.set(event.pointerId, at);
    stage.setPointerCapture?.(event.pointerId);
    if (pointers.size === 2) {
      startPinch();
      return;
    }
    if (pointers.size > 2) return;

    const port = target.closest<HTMLElement>(".port.out");
    const card = target.closest<HTMLElement>(".node");
    const curve = target.closest<SVGGElement>(".edge");
    if (event.button === 1 || (!card && !curve)) {
      gesture = { type: "pan", start: at, origin: { x: app.state.view.x, y: app.state.view.y }, moved: false };
      stage.classList.add("panning");
      return;
    }
    if (card) {
      const id = card.getAttribute("data-id")!;
      const node = nodeById(id);
      if (!node) return;
      if (port && !viewing()) {
        const { born } = app.state.workflow;
        gesture = { type: "connect", from: id, port: port.getAttribute("data-port")!, born: Object.hasOwn(born, id) ? born[id] : undefined, start: at, moved: false, target: null, only: { from: app.only(id), target: [] } };
        // The press must not move focus into the port, which is not a tab stop.
        event.preventDefault();
        return;
      }
      const only = viewing() ? null : app.only(id);
      app.select({ type: "node", id });
      gesture = { type: "drag", id, born: bornOf(app.state.workflow, id), start: at, origin: { x: node.x, y: node.y }, moved: false, only };
      return;
    }
    if (curve) app.select({ type: "edge", id: curve.getAttribute("data-id")! });
  });

  stage.addEventListener("pointermove", (event) => {
    if (!pointers.has(event.pointerId)) return;
    const at = local(event);
    pointers.set(event.pointerId, at);
    if (!gesture) return;

    if (gesture.type === "pinch") {
      if (pointers.size < 2) return;
      const [a, b] = Array.from(pointers.values());
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const scaled = zoomAt(gesture.view, Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance, gesture.middle);
      app.setView({ ...scaled, x: scaled.x + middle.x - gesture.middle.x, y: scaled.y + middle.y - gesture.middle.y });
      return;
    }

    const dx = at.x - gesture.start.x, dy = at.y - gesture.start.y;
    if (!gesture.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
    gesture.moved = true;

    if (gesture.type === "pan") {
      app.setView({ ...app.state.view, x: gesture.origin.x + dx, y: gesture.origin.y + dy });
    } else if (gesture.type === "drag") {
      // Moving a step of a viewed run would move the workflow's step that has its name now.
      if (!gesture.only || viewing()) return;
      const { scale } = app.state.view;
      dragged.set(gesture.id, { x: snap(gesture.origin.x + dx / scale), y: snap(gesture.origin.y + dy / scale), born: gesture.born });
      nodeViews.get(gesture.id)?.root.classList.add("dragging");
      render();
    } else {
      const source = viewing() ? undefined : nodeById(gesture.from);
      if (!source) return;
      stage.classList.add("connecting");
      const aimed = connectTarget(event, gesture.from);
      // The step the pointer came over is the one meant, however long it is held there.
      if (aimed !== gesture.target) gesture.only.target = aimed ? app.only(aimed) : [];
      gesture.target = aimed;
      markTarget(gesture.target);
      const target = gesture.target ? nodeById(gesture.target) : undefined;
      const end = target ? inputAnchor(target) : toCanvas(app.state.view, at);
      draft.setAttribute("d", edgePath(outputAnchor(source, gesture.port), end));
      draft.style.display = "";
    }
  });

  function release(event: PointerEvent, cancelled: boolean): void {
    if (!pointers.delete(event.pointerId)) return;
    stage.releasePointerCapture?.(event.pointerId);
    const done = gesture;
    if (!done) return;
    if (done.type === "pinch") {
      if (pointers.size < 2) endGesture();
      return;
    }
    endGesture();

    if (done.type === "pan") {
      if (!done.moved && !cancelled) app.select(null);
    } else if (done.type === "drag") {
      const at = dragged.get(done.id);
      if (cancelled || !done.moved || !at || !done.only) {
        dragged.delete(done.id);
        if (!cancelled && !done.moved) onClick = () => app.openPanel("step");
        render();
        return;
      }
      // The node stays where it was dropped while the move is sent.
      void app.edit([...done.only, { op: "moveNodes", positions: { [done.id]: { x: at.x, y: at.y } } }]).then(() => {
        dragged.delete(done.id);
        render();
      });
    } else if (!cancelled && !viewing()) {
      if (!done.moved) onClick = () => app.offerSteps({ x: event.clientX, y: event.clientY }, { from: done.from, port: done.port, born: done.born });
      else if (done.target) void app.edit([...done.only.from, ...done.only.target, { op: "addEdge", from: done.from, port: done.port, to: done.target }]);
    }
  }
  stage.addEventListener("pointerup", (event) => release(event, false));
  stage.addEventListener("pointercancel", (event) => release(event, true));

  stage.addEventListener("wheel", (event) => {
    event.preventDefault();
    const { view } = app.state;
    if (event.ctrlKey || event.metaKey) {
      app.setView(zoomAt(view, wheelZoomFactor(event.deltaY, event.deltaMode), local(event)));
      return;
    }
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    app.setView({ ...view, x: view.x - event.deltaX * unit, y: view.y - event.deltaY * unit });
  }, { passive: false });

  // Tabbing to a node selects it, so the keys below and the panel act on what has the focus.
  stage.addEventListener("focusin", (event) => {
    const id = (event.target as Element).closest?.(".node")?.getAttribute("data-id");
    if (id && !gesture && !(app.state.selection?.type === "node" && app.state.selection.id === id)) app.select({ type: "node", id });
  });

  // Focusing a node the stage does not show makes the browser scroll the stage to it. The stage
  // moves one way only, by its view, so that scroll becomes a pan.
  stage.addEventListener("scroll", () => {
    const { scrollLeft, scrollTop } = stage;
    if (!scrollLeft && !scrollTop) return;
    stage.scrollLeft = 0;
    stage.scrollTop = 0;
    app.setView({ ...app.state.view, x: app.state.view.x - scrollLeft, y: app.state.view.y - scrollTop });
  });

  stage.addEventListener("keydown", (event) => {
    const { selection, view } = app.state;
    const command = event.metaKey || event.ctrlKey;
    if (command && (event.key === "=" || event.key === "+")) zoom(1);
    else if (command && event.key === "-") zoom(-1);
    else if (command && event.key === "0") fit();
    else if (command || event.altKey) return;
    else if (event.key === "Escape") {
      if (gesture) endGesture();
      else app.select(null);
    } else if (event.key === "Delete" || event.key === "Backspace") {
      if (!selection || viewing()) return;
      app.removeSelection();
    } else if ((event.key === "Enter" || event.key === " ") && selection?.type === "node") {
      app.openPanel("step");
    } else if (event.key.startsWith("Arrow")) {
      const step = event.shiftKey ? GRID * 5 : GRID;
      const dx = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      const dy = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
      const node = selection?.type === "node" && !viewing() ? nodeById(selection.id) : undefined;
      if (node) void app.edit([...app.only(node.id), { op: "moveNodes", positions: { [node.id]: { x: node.x + dx * step, y: node.y + dy * step } } }]);
      else app.setView({ ...view, x: view.x - dx * step * 4, y: view.y - dy * step * 4 });
    } else return;
    event.preventDefault();
  });

  /* ── The view ─────────────────────────────────────────────────────────── */

  function fit(readable = false): void {
    const bounds = graphBounds(shownGraph(app.state).nodes, [...runs.values()].flat());
    const port = viewport();
    const whole = fitView(bounds, port);
    if (!bounds || !readable || whole.scale >= READABLE_ZOOM) return app.setView(whole);
    // Too large to read whole: where it starts instead, at a size that can be read.
    const along = (start: number, length: number, room: number) =>
      length * READABLE_ZOOM > room - 2 * FIT_MARGIN ? FIT_MARGIN - start * READABLE_ZOOM : room / 2 - (start + length / 2) * READABLE_ZOOM;
    app.setView({ scale: READABLE_ZOOM, x: along(bounds.x, bounds.w, port.w), y: along(bounds.y, bounds.h, port.h) });
  }

  function zoom(direction: 1 | -1): void {
    app.setView(stepZoom(app.state.view, direction, viewport()));
  }

  function center(): Point {
    const { w, h } = viewport();
    // An unmeasured canvas (not yet laid out) still gives a spot within the first screenful.
    return toCanvas(app.state.view, { x: (w || 2 * NODE_W) / 2, y: (h || 2 * nodeSize({ kind: "call" }).h) / 2 });
  }

  return { element: stage, render, applyView, fit, zoom, center };
}
