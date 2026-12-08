// The editor's stylesheet. The tokens, surfaces and motion are the Docs and Slides gadgets'; the
// canvas, the nodes and the panels are this gadget's own. A node's width, head height and port
// rows are the numbers lib/geometry.ts computes connections from.

import { NODE_HEAD_H, NODE_W, PORT_PAD, PORT_ROW_H } from "./geometry.ts";

export const APP_CSS = `
:root {
  color-scheme: light;
  --bg: #ffffff;
  --chrome: rgba(255,255,255,0.8);
  --raised: #ffffff;
  --text: #1b1b1f;
  --text-2: #46464e;
  --muted: #7b7b84;
  --faint: #ababb3;
  --hover: rgba(24,24,32,0.055);
  --press: rgba(24,24,32,0.085);
  --line: rgba(24,24,32,0.08);
  --line-strong: rgba(24,24,32,0.15);
  --field: rgba(24,24,32,0.045);
  --accent: #e1632e;
  --accent-soft: rgba(225,99,46,0.12);
  --selection: rgba(225,99,46,0.2);
  --tip-bg: #1d1d21;
  --tip-text: #f4f4f5;
  --ok: #2f9e66;
  --bad: #d0473f;
  --warn: #b97a0c;
  --canvas: #f3f3f5;
  --dots: rgba(24,24,32,0.13);
  --edge: #a3a3ad;
  --k-trigger: #2f9e66;
  --k-action: #2f6fd6;
  --k-logic: #7d54cf;
  --shadow-node: 0 0 0 1px rgba(24,24,32,0.1), 0 1px 2px rgba(24,24,32,0.05), 0 6px 16px -8px rgba(24,24,32,0.18);
  --shadow-pop: 0 0 0 0.5px rgba(24,24,32,0.14), 0 2px 6px -1px rgba(24,24,32,0.06), 0 14px 36px -8px rgba(24,24,32,0.2);
  --ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --font-ui: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
  --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace;
  --bar-h: 48px;
  --panel-w: 336px;
}
@media screen and (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #19191c;
    --chrome: rgba(25,25,28,0.8);
    --raised: #242428;
    --text: #ececef;
    --text-2: #c5c5cb;
    --muted: #8f8f98;
    --faint: #5d5d66;
    --hover: rgba(255,255,255,0.06);
    --press: rgba(255,255,255,0.1);
    --line: rgba(255,255,255,0.08);
    --line-strong: rgba(255,255,255,0.15);
    --field: rgba(255,255,255,0.055);
    --accent: #f0743d;
    --accent-soft: rgba(240,116,61,0.16);
    --selection: rgba(240,116,61,0.32);
    --tip-bg: #f1f1f3;
    --tip-text: #19191c;
    --ok: #4cbf85;
    --bad: #ef6b62;
    --warn: #e0a83a;
    --canvas: #111113;
    --dots: rgba(255,255,255,0.11);
    --edge: #6c6c76;
    --k-trigger: #4cbf85;
    --k-action: #6aa0f2;
    --k-logic: #a98bea;
    --shadow-node: 0 0 0 1px rgba(255,255,255,0.1), 0 6px 16px -8px rgba(0,0,0,0.6);
    --shadow-pop: 0 0 0 0.5px rgba(255,255,255,0.12), 0 14px 36px -6px rgba(0,0,0,0.6);
  }
}

* { box-sizing: border-box; }
html, body {
  margin: 0; height: 100%;
  background: var(--bg); color: var(--text);
  font: 13px/1.4 var(--font-ui);
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
}
body { overflow: hidden; }
::selection { background: var(--selection); }
button, input, select, textarea { font: inherit; color: inherit; }
button { -webkit-tap-highlight-color: transparent; }
* { scrollbar-width: thin; scrollbar-color: var(--line-strong) transparent; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
[hidden] { display: none !important; }
svg { display: block; }

/* ── Frame ──────────────────────────────────────────────────────────────── */
#root { position: fixed; inset: 0; display: flex; flex-direction: column; }
.bar {
  position: relative; z-index: 30; flex: 0 0 auto;
  height: var(--bar-h); padding: 0 10px;
  display: flex; align-items: center; gap: 4px;
  background: var(--chrome);
  -webkit-backdrop-filter: saturate(1.8) blur(16px); backdrop-filter: saturate(1.8) blur(16px);
  box-shadow: 0 1px 0 var(--line);
}
.bar-space { flex: 1 1 auto; min-width: 4px; }
.sep { width: 1px; height: 18px; background: var(--line); margin: 0 6px; flex: 0 0 auto; }
.tb {
  position: relative; flex: 0 0 auto;
  height: 30px; min-width: 30px; padding: 0 6px;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  border: 0; border-radius: 7px; background: transparent;
  color: var(--text-2); cursor: pointer; white-space: nowrap;
  transition: background-color .12s var(--ease), color .12s var(--ease), transform .12s var(--ease);
}
.tb:hover { background: var(--hover); color: var(--text); }
.tb:active { transform: scale(0.96); background: var(--press); }
.tb.on { background: var(--press); color: var(--text); }
.tb svg { width: 17px; height: 17px; flex: 0 0 auto; }
.tb.labeled { padding: 0 10px 0 8px; font-weight: 500; }
.tb.primary { background: var(--accent); color: #fff; padding: 0 12px 0 9px; font-weight: 600; }
.tb.primary:hover { background: var(--accent); color: #fff; filter: brightness(1.06); }
.tb:disabled, .tb[aria-disabled="true"] { opacity: .5; cursor: default; }
.tb .count {
  min-width: 17px; height: 17px; padding: 0 5px; border-radius: 9px;
  display: inline-grid; place-items: center;
  background: var(--warn); color: #fff; font-size: 11px; font-weight: 700;
}
.zoom { min-width: 48px; font-variant-numeric: tabular-nums; font-size: 12.5px; }
.sync { display: inline-flex; align-items: center; gap: 6px; padding: 0 8px; font-size: 12.5px; color: var(--muted); white-space: nowrap; }
.sync::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); }
@media (pointer: coarse) { .tb { height: 36px; min-width: 36px; } :root { --bar-h: 52px; } }
@media (max-width: 760px) {
  .bar { padding: 0 6px; gap: 2px; }
  .tb.labeled .lbl, .wide-only { display: none; }
  .tb.labeled { padding: 0 6px; }
  .tb.primary .lbl { display: inline; }
  .tb.primary { padding: 0 11px 0 8px; }
}

.body { position: relative; flex: 1 1 auto; min-height: 0; display: flex; }

/* ── Canvas ─────────────────────────────────────────────────────────────── */
.stage {
  position: relative; flex: 1 1 auto; min-width: 0; overflow: hidden;
  background-color: var(--canvas);
  background-image: radial-gradient(circle, var(--dots) 1px, transparent 1.2px);
  cursor: grab; touch-action: none; outline: none; user-select: none; -webkit-user-select: none;
}
.stage.panning { cursor: grabbing; }
.stage.connecting, .stage.connecting .node { cursor: crosshair; }
.world { position: absolute; left: 0; top: 0; transform-origin: 0 0; will-change: transform; }
.edges { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; }
.edge-hit { fill: none; stroke: transparent; stroke-width: 18; pointer-events: stroke; cursor: pointer; }
.edge-line { fill: none; stroke: var(--edge); stroke-width: 1.75; pointer-events: none; transition: stroke .15s var(--ease); }
.edge:hover .edge-line { stroke: var(--text-2); }
.edge.selected .edge-line { stroke: var(--accent); stroke-width: 2.25; }
.edge.taken .edge-line { stroke: var(--ok); stroke-width: 2.25; }
.edge.dim .edge-line { opacity: .4; }
.edge-draft { fill: none; stroke: var(--accent); stroke-width: 2; stroke-dasharray: 5 4; pointer-events: none; }
.arrow { fill: var(--edge); }
.arrow.selected { fill: var(--accent); }
.arrow.taken { fill: var(--ok); }
.edge-del {
  position: absolute; width: 22px; height: 22px; margin: -11px 0 0 -11px; padding: 0;
  display: grid; place-items: center;
  border: 0; border-radius: 50%; background: var(--accent); color: #fff; cursor: pointer;
  box-shadow: var(--shadow-pop);
}
.edge-del svg { width: 13px; height: 13px; }

.node {
  --kind: var(--k-action);
  position: absolute; width: ${NODE_W}px;
  background: var(--raised); border-radius: 12px; box-shadow: var(--shadow-node);
  cursor: grab; outline: none;
  transition: box-shadow .15s var(--ease), opacity .15s var(--ease);
}
.node.g-trigger { --kind: var(--k-trigger); }
.node.g-logic { --kind: var(--k-logic); }
.node.multi { padding-bottom: ${PORT_PAD}px; }
.node:hover { box-shadow: 0 0 0 1px var(--line-strong), 0 8px 20px -8px rgba(24,24,32,0.26); }
.node.selected, .node:focus-visible { box-shadow: 0 0 0 2px var(--accent), 0 8px 20px -8px rgba(24,24,32,0.26); }
.node.dragging { cursor: grabbing; z-index: 5; }
.node.target { box-shadow: 0 0 0 2px var(--accent), 0 0 0 6px var(--accent-soft); }
.node-head { height: ${NODE_HEAD_H}px; display: flex; align-items: center; gap: 10px; padding: 0 16px 0 12px; }
.node-icon {
  flex: 0 0 auto; width: 32px; height: 32px; border-radius: 9px;
  display: grid; place-items: center;
  color: var(--kind); background: color-mix(in srgb, var(--kind) 14%, transparent);
}
.node-icon svg { width: 18px; height: 18px; }
.node-text { flex: 1 1 auto; min-width: 0; }
.node-title, .node-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.node-title { font-weight: 600; letter-spacing: -0.006em; }
.node-sub { font-size: 12px; color: var(--muted); }
.node-sub.problem { color: var(--bad); }
/* A setting the step cannot use as it stands: a mark of its own shape, its words in its title. */
.node-warn { flex: 0 0 auto; width: 20px; height: 20px; display: grid; place-items: center; color: var(--warn); }
.node-warn svg { width: 17px; height: 17px; stroke-width: 2.2; }
.node-state { flex: 0 0 auto; width: 20px; height: 20px; display: none; place-items: center; border-radius: 50%; color: #fff; }
.node-state svg { width: 13px; height: 13px; stroke-width: 2.6; }
.port-row {
  height: ${PORT_ROW_H}px; padding: 0 18px 0 12px;
  display: flex; align-items: center; justify-content: flex-end;
  font-size: 12px; color: var(--text-2);
}
.port {
  position: absolute; width: 14px; height: 14px; padding: 0;
  border: 2px solid var(--edge); border-radius: 50%; background: var(--raised);
}
.port.inlet { left: -7px; top: ${NODE_HEAD_H / 2 - 7}px; pointer-events: none; }
.port.out {
  right: -7px; display: grid; place-items: center; cursor: crosshair; color: transparent;
  transition: transform .12s var(--ease), background-color .12s var(--ease), border-color .12s var(--ease);
}
.port.out svg { width: 9px; height: 9px; stroke-width: 3.4; }
.port.out:hover, .port.out:focus-visible { transform: scale(1.5); background: var(--accent); border-color: var(--accent); color: #fff; }
/* A wider grab area than the dot, for a finger. */
.port.out::before { content: ""; position: absolute; inset: -9px; border-radius: 50%; }

/* A run's marks on the nodes it visited. */
.viewing .node { opacity: .5; }
.viewing .node.st-running, .viewing .node.st-waiting, .viewing .node.st-succeeded, .viewing .node.st-failed { opacity: 1; }
.viewing .node .node-state { display: grid; }
.viewing .node:not([class*="st-"]) .node-state { display: none; }
.viewing .port.out { display: none; }
.node.st-succeeded .node-state { background: var(--ok); }
.node.st-failed .node-state { background: var(--bad); }
.node.st-failed { box-shadow: 0 0 0 2px var(--bad), var(--shadow-node); }
.node.st-waiting .node-state { background: var(--warn); }
.node.st-waiting { box-shadow: 0 0 0 2px var(--warn), var(--shadow-node); }
.node.st-skipped .node-state { background: var(--faint); }
.node.st-running .node-state { background: transparent; border: 2.5px solid var(--accent-soft); border-top-color: var(--accent); animation: spin .8s linear infinite; }
.node.st-running { box-shadow: 0 0 0 2px var(--accent), var(--shadow-node); }
@keyframes spin { to { transform: rotate(360deg); } }

.banner {
  position: absolute; top: 12px; left: 50%; transform: translateX(-50%); z-index: 10;
  max-width: calc(100% - 24px);
  display: flex; align-items: center; gap: 6px; padding: 5px 6px 5px 12px;
  border-radius: 999px; background: var(--raised); box-shadow: var(--shadow-pop);
  font-size: 12.5px; white-space: nowrap;
}
.banner .what { overflow: hidden; text-overflow: ellipsis; color: var(--text-2); }
.banner.asking { width: max-content; max-width: min(560px, calc(100% - 24px)); border-radius: 14px; padding: 8px 8px 8px 14px; white-space: normal; }
.banner.asking .what { flex: 1; min-width: 0; color: var(--text); overflow-wrap: anywhere; }
.banner.asking .tb { flex: none; }
.hint {
  position: absolute; left: 50%; bottom: 20px; transform: translateX(-50%);
  width: max-content; max-width: min(460px, calc(100% - 32px));
  padding: 9px 14px; border-radius: 10px;
  background: var(--raised); box-shadow: var(--shadow-node);
  color: var(--text-2); font-size: 12.5px; text-align: center; pointer-events: none;
}

/* ── Panels ─────────────────────────────────────────────────────────────── */
.panel {
  flex: 0 0 var(--panel-w); width: var(--panel-w); min-height: 0;
  display: flex; flex-direction: column;
  background: var(--bg); box-shadow: -1px 0 0 var(--line); z-index: 20;
}
.panel-head { flex: 0 0 auto; height: 48px; padding: 0 8px 0 14px; display: flex; align-items: center; gap: 8px; box-shadow: 0 1px 0 var(--line); }
.panel-head .node-icon { width: 26px; height: 26px; border-radius: 7px; }
.panel-head .node-icon svg { width: 15px; height: 15px; }
.panel-title { flex: 1 1 auto; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.panel-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 14px; }
.panel-foot { flex: 0 0 auto; padding: 10px 14px; display: flex; gap: 8px; box-shadow: 0 -1px 0 var(--line); }
@media (max-width: 760px) {
  .panel {
    position: absolute; left: 0; right: 0; bottom: 0; width: auto; max-height: 64%;
    border-radius: 14px 14px 0 0; box-shadow: var(--shadow-pop);
  }
}

.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.field > label, .label { font-size: 12px; font-weight: 600; color: var(--text-2); }
.in {
  width: 100%; min-width: 0; border: 0; border-radius: 8px; padding: 7px 9px;
  background: var(--field); color: var(--text); outline: none;
  box-shadow: inset 0 0 0 1px transparent; transition: box-shadow .12s var(--ease);
}
.in:focus { box-shadow: inset 0 0 0 1.5px var(--accent); }
.in.bad { box-shadow: inset 0 0 0 1.5px var(--bad); }
select.in { height: 32px; padding: 0 6px; }
textarea.in { display: block; resize: vertical; min-height: 34px; line-height: 1.45; }
textarea.in.code, input.in.code { font-family: var(--font-mono); font-size: 12px; }
.help { font-size: 12px; color: var(--muted); }
.problem { font-size: 12px; color: var(--bad); }
.chips { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
.chips .help { margin-right: 2px; }
.chip {
  border: 0; border-radius: 6px; padding: 2px 7px; cursor: pointer;
  background: var(--hover); color: var(--text-2); font: 11.5px/1.5 var(--font-mono);
}
.chip:hover { background: var(--press); color: var(--text); }
.check { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.check input { width: 15px; height: 15px; margin: 0; accent-color: var(--accent); }
.days { display: flex; gap: 4px; }
.day {
  flex: 1 1 0; height: 30px; padding: 0; border: 0; border-radius: 7px; cursor: pointer;
  background: var(--field); color: var(--text-2); font-size: 12px; font-weight: 600;
}
.day.on { background: var(--accent); color: #fff; }
.btn {
  height: 30px; padding: 0 12px; border: 0; border-radius: 8px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  background: var(--hover); color: var(--text); font-weight: 500; white-space: nowrap;
}
.btn:hover { background: var(--press); }
.btn svg { width: 15px; height: 15px; }
.btn.primary { background: var(--accent); color: #fff; font-weight: 600; }
.btn.primary:hover { background: var(--accent); filter: brightness(1.06); }
.btn.danger { color: var(--bad); }
.btn.grow { flex: 1 1 0; }
.btn:disabled, .btn[aria-disabled="true"] { opacity: .5; cursor: default; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.wires { gap: 12px; }
.wire-group { display: flex; flex-direction: column; gap: 6px; }
.wire-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; }
.wire { display: flex; gap: 8px; align-items: center; min-width: 0; }
.wire-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wire select.in { flex: 1 1 auto; width: auto; }
.note { padding: 9px 11px; border-radius: 9px; background: var(--field); font-size: 12.5px; color: var(--text-2); }
.note.warn { background: color-mix(in srgb, var(--warn) 13%, transparent); color: var(--text); }
.note.bad { background: color-mix(in srgb, var(--bad) 12%, transparent); color: var(--text); }
/* Text as it was written, a step's or the server's: its lines kept, a long word broken. */
.msg { white-space: pre-wrap; overflow-wrap: anywhere; }
.pre {
  margin: 0; padding: 9px 10px; max-height: 260px; overflow: auto;
  border-radius: 8px; background: var(--field);
  font: 12px/1.45 var(--font-mono); white-space: pre-wrap; overflow-wrap: anywhere;
}
.pill {
  display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 9px;
  border-radius: 999px; font-size: 12px; font-weight: 600;
  color: var(--tone, var(--muted)); background: color-mix(in srgb, var(--tone, var(--muted)) 14%, transparent);
}
.s-succeeded { --tone: var(--ok); }
.s-failed { --tone: var(--bad); }
.s-waiting { --tone: var(--warn); }
.s-running { --tone: var(--accent); }
.s-cancelled, .s-skipped, .s-pending { --tone: var(--muted); }

.run-list { display: flex; flex-direction: column; gap: 2px; margin: -6px; }
.run-row { display: flex; align-items: center; gap: 6px; padding-right: 6px; }
.run-row .run-item { flex: 1 1 auto; min-width: 0; }
.run-item {
  width: 100%; padding: 9px 10px; border: 0; border-radius: 9px; cursor: pointer;
  display: flex; gap: 10px; align-items: flex-start; text-align: left; background: transparent;
}
.run-item:hover { background: var(--hover); }
.run-item.on { background: var(--accent-soft); }
.run-dot { flex: 0 0 auto; width: 8px; height: 8px; margin-top: 5px; border-radius: 50%; background: var(--tone, var(--muted)); }
.run-item.s-running .run-dot { animation: pulse 1s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .35; } }
.run-main { flex: 1 1 auto; min-width: 0; }
.run-title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.run-meta { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { padding: 28px 12px; text-align: center; color: var(--muted); }

/* ── Menu and toast ─────────────────────────────────────────────────────── */
.menu {
  position: fixed; z-index: 50; width: 300px; max-width: calc(100vw - 16px);
  max-height: min(calc(100vh - 16px), 620px); overflow-y: auto; padding: 6px;
  border-radius: 12px; background: var(--raised); box-shadow: var(--shadow-pop);
}
.menu-group { padding: 8px 10px 4px; font-size: 11px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; color: var(--muted); }
.menu-item {
  width: 100%; padding: 7px 10px; border: 0; border-radius: 8px; cursor: pointer;
  display: flex; gap: 10px; align-items: flex-start; text-align: left; background: transparent;
}
.menu-item:hover, .menu-item:focus-visible { background: var(--hover); outline: none; }
.menu-item .node-icon { --kind: var(--k-action); width: 28px; height: 28px; border-radius: 8px; }
.menu-item.g-trigger .node-icon { --kind: var(--k-trigger); }
.menu-item.g-logic .node-icon { --kind: var(--k-logic); }
.menu-item .node-icon svg { width: 16px; height: 16px; }
.menu-label { font-weight: 600; }
.menu-desc { font-size: 12px; color: var(--muted); }
.toast {
  position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 60;
  max-width: min(520px, calc(100vw - 32px)); padding: 9px 14px; border-radius: 10px;
  /* A refusal may list several problems, a line each. */
  max-height: 40vh; overflow-y: auto; white-space: pre-line; overflow-wrap: anywhere;
  background: var(--tip-bg); color: var(--tip-text); box-shadow: var(--shadow-pop);
}

/* ── A value, as a step's output or a review shows it ──────────────────── */
.vv { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.vv-tools { display: flex; justify-content: flex-end; }
.vv-body { min-width: 0; }
.vv-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.vv-text.code { padding: 9px 10px; border-radius: 8px; background: var(--field); font: 12px/1.45 var(--font-mono); max-height: 360px; overflow: auto; }
.vv-none { color: var(--muted); font-style: italic; }
.vv-long { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.vv-more {
  padding: 0; border: 0; background: none; cursor: pointer;
  color: var(--accent); font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 2px;
}
.vv-obj { margin: 0; display: flex; flex-direction: column; gap: 3px; }
.vv-obj dt { font-size: 12px; font-weight: 600; color: var(--text-2); }
.vv-obj dt:not(:first-child) { margin-top: 7px; }
.vv-obj dd { margin: 0; min-width: 0; }
.vv-obj .vv-obj, .vv-list .vv-obj { padding-left: 10px; box-shadow: inset 2px 0 0 var(--line); }
.vv-list { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; }
.vv-rest { list-style: none; }
.vv-block { display: flex; flex-direction: column; gap: 6px; }
.vv-gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 6px; align-items: start; }
.vv.large .vv-gallery { grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr)); gap: 10px; }
.vv-img {
  display: grid; place-items: center; min-height: 64px; width: 100%; max-width: 100%; padding: 0;
  border: 0; border-radius: 8px; overflow: hidden; cursor: zoom-in;
  background: var(--field); color: var(--muted); font-size: 12px;
}
.vv-img:disabled { cursor: default; }
.vv-img img { display: block; max-width: 100%; max-height: 220px; object-fit: contain; }
.vv.large .vv-img img { max-height: min(480px, 60vh); }
.vv-img.vv-ask { padding: 10px; cursor: pointer; color: var(--text-2); overflow-wrap: anywhere; }
.vv-wait { padding: 10px; }

/* ── Dialogs: the review, and an image shown large ─────────────────────── */
dialog {
  padding: 0; border: 0; border-radius: 14px;
  background: var(--bg); color: var(--text); box-shadow: var(--shadow-pop);
}
dialog::backdrop { background: rgba(12,12,16,0.5); overflow: hidden; overscroll-behavior: contain; }
dialog:modal { overscroll-behavior: contain; }
.review { width: min(760px, calc(100vw - 24px)); max-height: calc(100vh - 24px); }
.review[open] { display: flex; flex-direction: column; }
.review-head { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; padding: 10px 8px 10px 18px; box-shadow: 0 1px 0 var(--line); }
.review-title { flex: 1 1 auto; min-width: 0; margin: 0; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.review-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; }
.review-message { font-size: 14px; }
.review-foot { flex: 0 0 auto; padding: 12px 18px 16px; display: flex; flex-direction: column; gap: 8px; box-shadow: 0 -1px 0 var(--line); }
.viewer { max-width: calc(100vw - 24px); max-height: calc(100vh - 24px); }
.viewer[open] { display: flex; flex-direction: column; }
.viewer-head { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 14px; }
.viewer-title { flex: 1 1 auto; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.viewer-body { min-height: 0; overflow: auto; padding: 0 12px 12px; }
.viewer-img { display: block; max-width: 100%; max-height: calc(100vh - 100px); margin: 0 auto; object-fit: contain; }
@media (max-width: 760px) {
  .review { width: calc(100vw - 16px); max-height: calc(100vh - 16px); }
  .review-body, .review-foot { padding-left: 14px; padding-right: 14px; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; }
}

/* Printing shows the graph alone, on white. */
@media print {
  .bar, .panel, .banner, .hint, .toast, .menu, .edge-del, .port, dialog { display: none !important; }
  html, body { height: auto; overflow: visible; background: #fff; }
  #root, .body { position: static; display: block; }
  .stage { overflow: visible; background: #fff; min-height: 90vh; }
  .node { box-shadow: 0 0 0 1px #999; break-inside: avoid; }
}
`;
