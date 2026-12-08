// The board's stylesheet. The tokens, surfaces and toolbar are the Docs, Slides and Workflows
// gadgets'; the columns, cards, panels and charts are this gadget's own. Label colours and chart
// series come from lib/palette.ts, stepped for each theme.

import { labelColorVars, seriesVars } from "./palette.ts";

export const APP_CSS = `
:root {
  color-scheme: light;
  --bg: #ffffff;
  --chrome: rgba(255,255,255,0.8);
  --raised: #ffffff;
  --sunken: #f4f4f6;
  --column: #f3f3f5;
  --text: #1b1b1f;
  --text-2: #46464e;
  --muted: #6e6e78;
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
  --bad-soft: rgba(208,71,63,0.1);
  --warn: #9a6500;
  --grid: #e7e7e7;
  --axis: #c2c2c2;
  --shadow-card: 0 0 0 1px rgba(24,24,32,0.07), 0 1px 2px rgba(24,24,32,0.05);
  --shadow-lift: 0 0 0 1px rgba(24,24,32,0.1), 0 12px 28px -8px rgba(24,24,32,0.3);
  --shadow-pop: 0 0 0 0.5px rgba(24,24,32,0.14), 0 2px 6px -1px rgba(24,24,32,0.06), 0 14px 36px -8px rgba(24,24,32,0.2);
  --ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --font-ui: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
  --bar-h: 48px;
  --col-w: 284px;
  ${labelColorVars("light")}
  ${seriesVars("light")}
}
@media screen and (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #19191c;
    --chrome: rgba(25,25,28,0.8);
    --raised: #26262b;
    --sunken: #141416;
    --column: #202024;
    --text: #ececef;
    --text-2: #c5c5cb;
    --muted: #9a9aa3;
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
    --bad-soft: rgba(239,107,98,0.14);
    --warn: #e0a83a;
    --grid: #303030;
    --axis: #474747;
    --shadow-card: 0 0 0 1px rgba(255,255,255,0.07);
    --shadow-lift: 0 0 0 1px rgba(255,255,255,0.12), 0 14px 32px -8px rgba(0,0,0,0.7);
    --shadow-pop: 0 0 0 0.5px rgba(255,255,255,0.12), 0 14px 36px -6px rgba(0,0,0,0.6);
    ${labelColorVars("dark")}
    ${seriesVars("dark")}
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
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* ── Frame ──────────────────────────────────────────────────────────────── */
#root { position: fixed; inset: 0; display: flex; flex-direction: column; }
.bar {
  position: relative; z-index: 30; flex: 0 0 auto;
  min-height: var(--bar-h); padding: 0 10px;
  display: flex; align-items: center; gap: 4px; flex-wrap: wrap;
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
.tb.on, .tb[aria-pressed="true"] { background: var(--press); color: var(--text); }
.tb svg { width: 17px; height: 17px; flex: 0 0 auto; }
.tb.labeled { padding: 0 10px 0 8px; font-weight: 500; }
.tb.primary { background: var(--accent); color: #fff; padding: 0 12px 0 9px; font-weight: 600; }
.tb.primary:hover { background: var(--accent); color: #fff; filter: brightness(1.06); }
.tb .count { min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px; background: var(--accent); color: #fff; font-size: 10.5px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; }
.seg { display: inline-flex; padding: 2px; gap: 2px; border-radius: 9px; background: var(--field); }
.seg button { height: 26px; padding: 0 11px; border: 0; border-radius: 7px; background: transparent; color: var(--muted); font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
.seg button svg { width: 15px; height: 15px; }
.seg button[aria-selected="true"], .seg button[aria-pressed="true"] { background: var(--raised); color: var(--text); box-shadow: var(--shadow-card); }
.search {
  height: 30px; width: 200px; max-width: 34vw; padding: 0 10px 0 30px; border: 0; border-radius: 8px;
  background: var(--field) no-repeat 9px 50% / 14px; outline: none;
}
.search:focus { box-shadow: 0 0 0 2px var(--accent-soft), inset 0 0 0 1px var(--accent); }
.search-wrap { position: relative; display: inline-flex; align-items: center; }
.search-wrap svg { position: absolute; left: 9px; width: 14px; height: 14px; color: var(--muted); pointer-events: none; }
.sync { font-size: 12px; color: var(--warn); padding: 0 6px; }
.faces { display: flex; align-items: center; padding: 0 4px; }
.faces .avatar { margin-left: -5px; box-shadow: 0 0 0 2px var(--bg); }
.faces .avatar:first-child { margin-left: 0; }
.avatar {
  flex: 0 0 auto; width: 22px; height: 22px; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 9.5px; font-weight: 700; letter-spacing: .02em; color: #fff; background: var(--muted);
  user-select: none;
}
.avatar.sm { width: 20px; height: 20px; font-size: 9px; }
.avatar.lg { width: 28px; height: 28px; font-size: 11px; }
.chip-filter { position: relative; }

/* ── Board ──────────────────────────────────────────────────────────────── */
.main { position: relative; flex: 1 1 auto; min-height: 0; display: flex; }
.board {
  flex: 1 1 auto; min-width: 0; overflow: auto;
  display: flex; align-items: flex-start; gap: 10px; padding: 12px 12px 16px;
  background: var(--bg);
}
.column {
  flex: 0 0 var(--col-w); width: var(--col-w); max-height: 100%;
  display: flex; flex-direction: column;
  background: var(--column); border-radius: 12px;
  transition: box-shadow .12s var(--ease), opacity .12s var(--ease);
}
.column.over { box-shadow: inset 0 0 0 1.5px var(--bad); }
.column.drop { box-shadow: inset 0 0 0 2px var(--accent); }
.column.lifting { opacity: .35; }
.col-head {
  flex: 0 0 auto; display: flex; align-items: center; gap: 6px;
  padding: 8px 6px 6px 10px; min-height: 38px; cursor: grab; user-select: none; touch-action: none;
}
.col-head:active { cursor: grabbing; }
.col-name { flex: 1 1 auto; min-width: 0; font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cat-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; }
.cat-dot.todo { background: transparent; box-shadow: inset 0 0 0 1.5px var(--muted); }
.cat-dot.doing { background: linear-gradient(90deg, var(--s1) 50%, transparent 50%); box-shadow: inset 0 0 0 1.5px var(--s1); }
.cat-dot.done { background: var(--ok); }
.col-count { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; padding: 1px 6px; border-radius: 6px; }
.col-count.over { color: var(--bad); background: var(--bad-soft); font-weight: 600; }
.icon-btn {
  flex: 0 0 auto; width: 26px; height: 26px; border: 0; border-radius: 6px; background: transparent;
  color: var(--muted); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
}
.icon-btn:hover { background: var(--hover); color: var(--text); }
.icon-btn svg { width: 16px; height: 16px; }
.cards {
  flex: 1 1 auto; min-height: 8px; overflow-y: auto; padding: 2px 8px 4px;
  display: flex; flex-direction: column; gap: 7px;
}
.col-empty { color: var(--faint); font-size: 12px; text-align: center; padding: 14px 6px; border: 1.5px dashed var(--line-strong); border-radius: 9px; }
.card {
  position: relative; flex: 0 0 auto;
  background: var(--raised); border-radius: 9px; box-shadow: var(--shadow-card);
  padding: 9px 10px 8px; cursor: pointer; user-select: none; touch-action: manipulation;
  transition: box-shadow .12s var(--ease), transform .12s var(--ease);
}
.card:hover { box-shadow: var(--shadow-card), 0 2px 8px -2px rgba(0,0,0,0.12); }
.card:hover .card-menu, .card:focus-within .card-menu { opacity: 1; }
.card.lifting { opacity: .35; }
.card.flash { box-shadow: 0 0 0 2px var(--accent); }
.card-title { font-size: 13px; line-height: 1.35; overflow-wrap: anywhere; padding-right: 20px; }
.card-menu { position: absolute; top: 5px; right: 4px; opacity: 0; width: 22px; height: 22px; }
.card-meta { display: flex; align-items: center; gap: 8px; margin-top: 7px; min-height: 20px; color: var(--muted); font-size: 11.5px; }
.card-meta:empty { display: none; }
.card-meta .grow { flex: 1 1 auto; }
.card-meta svg { width: 13px; height: 13px; }
.meta-item { display: inline-flex; align-items: center; gap: 3px; }
.due { display: inline-flex; align-items: center; gap: 3px; padding: 1px 5px; border-radius: 5px; font-variant-numeric: tabular-nums; }
.due.overdue { color: var(--bad); background: var(--bad-soft); font-weight: 600; }
.due.soon { color: var(--warn); }
.people { display: inline-flex; }
.people .avatar { margin-left: -4px; box-shadow: 0 0 0 2px var(--raised); }
.people .avatar:first-child { margin-left: 0; }
.viewers { position: absolute; top: -5px; left: -5px; display: flex; }
.viewers .avatar { width: 14px; height: 14px; font-size: 0; box-shadow: 0 0 0 2px var(--bg); }
.labels { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
.lbl {
  display: inline-flex; align-items: center; gap: 4px; max-width: 100%;
  height: 18px; padding: 0 6px; border-radius: 5px; font-size: 11px; font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.lbl::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .9; flex: 0 0 auto; }
.placeholder { flex: 0 0 auto; border-radius: 9px; background: var(--accent-soft); box-shadow: inset 0 0 0 1.5px var(--accent); }
.col-placeholder { flex: 0 0 var(--col-w); align-self: stretch; border-radius: 12px; background: var(--accent-soft); box-shadow: inset 0 0 0 1.5px var(--accent); }
.ghost { position: fixed; z-index: 100; pointer-events: none; box-shadow: var(--shadow-lift); transform: rotate(1.5deg); }
.quick { flex: 0 0 auto; padding: 4px 8px 8px; }
.quick-add {
  width: 100%; height: 32px; border: 0; border-radius: 8px; background: transparent; color: var(--muted);
  display: flex; align-items: center; gap: 6px; padding: 0 8px; cursor: pointer; font-weight: 500;
}
.quick-add:hover { background: var(--hover); color: var(--text); }
.quick-add svg { width: 15px; height: 15px; }
.composer textarea {
  width: 100%; min-height: 58px; resize: none; border: 0; border-radius: 9px; padding: 9px 10px;
  background: var(--raised); box-shadow: 0 0 0 1.5px var(--accent); outline: none; line-height: 1.35;
}
.composer-row { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.composer-row .hint { color: var(--muted); font-size: 11.5px; flex: 1 1 auto; }
.add-col {
  flex: 0 0 200px; height: 40px; border: 1.5px dashed var(--line-strong); border-radius: 12px;
  background: transparent; color: var(--muted); cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 6px; font-weight: 500;
}
.add-col:hover { color: var(--text); background: var(--hover); }
.add-col svg { width: 15px; height: 15px; }
.board-empty { margin: 12vh auto 0; text-align: center; color: var(--muted); max-width: 360px; }
.board-empty strong { display: block; color: var(--text); font-size: 15px; margin-bottom: 4px; }
.filter-note { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 20; padding: 6px 8px 6px 12px; border-radius: 10px; background: var(--tip-bg); color: var(--tip-text); display: flex; align-items: center; gap: 8px; font-size: 12.5px; box-shadow: var(--shadow-pop); }
.filter-note button { border: 0; background: rgba(127,127,127,0.25); color: inherit; border-radius: 6px; height: 24px; padding: 0 8px; cursor: pointer; }

/* ── Buttons, fields, menus ─────────────────────────────────────────────── */
.btn {
  height: 30px; padding: 0 12px; border: 0; border-radius: 8px; background: var(--field); color: var(--text);
  font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
}
.btn:hover { background: var(--press); }
.btn.primary { background: var(--accent); color: #fff; font-weight: 600; }
.btn.primary:hover { filter: brightness(1.06); }
.btn.danger { color: var(--bad); }
.btn.danger.solid { background: var(--bad); color: #fff; }
.btn.small { height: 26px; padding: 0 9px; font-size: 12px; }
.btn svg { width: 15px; height: 15px; }
.field, select.field {
  height: 30px; padding: 0 9px; border: 0; border-radius: 8px; background: var(--field); outline: none; min-width: 0;
}
.field:focus { box-shadow: 0 0 0 2px var(--accent-soft), inset 0 0 0 1px var(--accent); }
textarea.field { height: auto; padding: 8px 9px; resize: vertical; line-height: 1.45; }
.menu {
  position: fixed; z-index: 60; min-width: 190px; max-width: 300px; max-height: min(420px, 80vh); overflow: auto;
  padding: 5px; border-radius: 11px; background: var(--raised); box-shadow: var(--shadow-pop);
}
.menu-title { padding: 6px 9px 4px; font-size: 11px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
.menu-item {
  width: 100%; min-height: 30px; padding: 4px 9px; border: 0; border-radius: 7px; background: transparent;
  display: flex; align-items: center; gap: 8px; cursor: pointer; text-align: left;
}
.menu-item:hover, .menu-item:focus-visible { background: var(--hover); outline: none; }
.menu-item[aria-checked="true"] .tick { opacity: 1; }
.menu-item .tick { opacity: 0; width: 14px; height: 14px; color: var(--accent); flex: 0 0 auto; }
.menu-item .grow { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.menu-item .key { color: var(--faint); font-size: 11px; }
.menu-item.danger { color: var(--bad); }
.menu-item[disabled] { opacity: .45; cursor: default; }
.menu-sep { height: 1px; margin: 4px 6px; background: var(--line); }
.menu input.field { width: 100%; margin: 2px 0 4px; }
.toast {
  position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 90; max-width: min(560px, 90vw);
  padding: 9px 14px; border-radius: 10px; background: var(--tip-bg); color: var(--tip-text); box-shadow: var(--shadow-pop); font-size: 12.5px;
}

/* ── Side panels (card, settings, archive) ──────────────────────────────── */
.scrim { position: fixed; inset: 0; z-index: 40; background: rgba(10,10,14,0.18); }
.panel {
  position: fixed; top: 0; right: 0; bottom: 0; z-index: 41; width: min(480px, 100vw);
  display: flex; flex-direction: column; background: var(--bg); box-shadow: var(--shadow-pop);
  animation: slide .18s var(--ease);
}
@keyframes slide { from { transform: translateX(24px); opacity: 0; } }
.panel-head { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; padding: 10px 10px 10px 16px; border-bottom: 1px solid var(--line); min-height: var(--bar-h); }
.panel-head h2 { flex: 1 1 auto; margin: 0; font-size: 14px; font-weight: 600; }
.panel-body { flex: 1 1 auto; overflow: auto; padding: 14px 16px 24px; }
.panel-foot { flex: 0 0 auto; display: flex; gap: 8px; padding: 10px 16px; border-top: 1px solid var(--line); }
.title-input {
  width: 100%; border: 0; outline: none; resize: none; background: transparent; padding: 4px 6px; margin: 0 -6px;
  font-size: 18px; font-weight: 600; line-height: 1.3; border-radius: 7px; overflow: hidden;
}
.title-input:focus { background: var(--field); }
.props { display: grid; grid-template-columns: 96px 1fr; gap: 8px 10px; align-items: center; margin: 14px 0 16px; }
.props > .k { color: var(--muted); font-size: 12px; }
.props > .v { min-width: 0; display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
.toggle-chip {
  height: 24px; padding: 0 8px; border: 0; border-radius: 6px; background: var(--field); color: var(--text-2);
  display: inline-flex; align-items: center; gap: 5px; cursor: pointer; font-size: 12px;
}
.toggle-chip[aria-pressed="true"] { box-shadow: inset 0 0 0 1.5px currentColor; }
.toggle-chip.add { color: var(--muted); }
.desc { width: 100%; min-height: 140px; }
.section-title { font-size: 11px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; margin: 18px 0 8px; }
.facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 8px; }
.fact { padding: 8px 10px; border-radius: 9px; background: var(--sunken); }
.fact .k { color: var(--muted); font-size: 11.5px; }
.fact .v { font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; }
.timeline { list-style: none; margin: 0; padding: 0; }
.timeline li { display: flex; gap: 8px; align-items: baseline; padding: 4px 0; font-size: 12.5px; color: var(--text-2); }
.timeline time { color: var(--muted); font-size: 11.5px; white-space: nowrap; font-variant-numeric: tabular-nums; min-width: 118px; }
.notice { padding: 10px 12px; border-radius: 10px; background: var(--accent-soft); margin-bottom: 12px; font-size: 12.5px; }
.notice .row { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
.notice.bad { background: var(--bad-soft); }
/* The card panel's notice sits between its body and its foot: showing it shortens the body from below and moves nothing in it. */
.panel > .notice { flex: 0 0 auto; max-height: 45%; overflow-y: auto; margin: 0; border-radius: 0; border-top: 1px solid var(--line); padding: 10px 16px; }
.icon-btn.idle { opacity: .45; }
.field-error { color: var(--bad); font-size: 12px; }
[aria-invalid="true"] { box-shadow: inset 0 0 0 1.5px var(--bad); }
.stranded-list { position: absolute; left: 16px; bottom: 14px; z-index: 21; width: min(460px, calc(100% - 32px)); max-height: calc(100% - 28px); overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 8px; }
.stranded { flex: none; box-shadow: var(--shadow-pop); padding: 10px 12px; border-radius: 10px; background: var(--raised); border: 1px solid var(--bad); font-size: 12.5px; display: flex; flex-direction: column; gap: 6px; }
.stranded textarea { width: 100%; font: inherit; }
.stranded .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.held-adds { flex: 0 0 auto; padding: 0 8px; display: flex; flex-direction: column; gap: 6px; }
.held-adds:empty { display: none; }
.held-add { box-shadow: none; border-color: var(--warn); }
.quick .note { font-size: 12px; color: var(--muted); }
.quick .adding { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
.quick .adding ul { margin: 2px 0 0; padding-left: 16px; }
.quick .adding li { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.notices { position: fixed; right: 16px; bottom: 14px; z-index: 21; width: min(400px, calc(100% - 32px)); max-height: calc(100vh - 28px); overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 8px; }
.notices:empty { display: none; }
.prompt-status { font-size: 12px; color: var(--muted); min-height: 1em; }
.prompt-status:empty { display: none; }
.quick .note.bad { color: var(--bad); }
.confirm { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 10px 12px; border-radius: 10px; background: var(--bad-soft); }
.rows { display: flex; flex-direction: column; gap: 6px; }
.row-edit { display: flex; align-items: center; gap: 6px; }
.row-edit .field { flex: 1 1 auto; }
.row-edit .narrow { flex: 0 0 72px; width: 72px; }
.row-edit select.field { flex: 0 0 118px; }
.swatch { width: 18px; height: 18px; border-radius: 50%; border: 0; cursor: pointer; padding: 0; flex: 0 0 auto; }
.swatch[aria-pressed="true"] { box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--text); }
.swatches { display: flex; gap: 6px; flex-wrap: wrap; padding: 4px 2px; }
.empty-note { color: var(--muted); font-size: 12.5px; padding: 8px 0; }
.archived-row { display: flex; align-items: center; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--line); }
.archived-row .grow { flex: 1 1 auto; min-width: 0; }
.archived-row .sub { color: var(--muted); font-size: 11.5px; }

/* ── Reports ────────────────────────────────────────────────────────────── */
.reports { flex: 1 1 auto; overflow: auto; padding: 16px 18px 40px; background: var(--sunken); }
.reports-inner { max-width: 1180px; margin: 0 auto; }
.report-controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; }
.report-controls .note { color: var(--muted); font-size: 12px; flex: 1 1 auto; text-align: right; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; margin-bottom: 12px; }
.tile { padding: 12px 14px; border-radius: 12px; background: var(--bg); box-shadow: var(--shadow-card); }
.tile .k { color: var(--muted); font-size: 12px; }
.tile .v { font-size: 26px; font-weight: 650; margin-top: 2px; letter-spacing: -.01em; }
.tile .s { color: var(--muted); font-size: 11.5px; margin-top: 2px; }
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 460px), 1fr)); gap: 12px; }
.chart { position: relative; margin: 0; padding: 14px 16px 10px; border-radius: 12px; background: var(--bg); box-shadow: var(--shadow-card); min-width: 0; }
.chart.wide { grid-column: 1 / -1; }
/* The wide chart is drawn twice as wide; on a narrow screen it scrolls rather than shrinking its text. */
.chart.wide .plot { overflow-x: auto; }
.chart.wide svg { min-width: 760px; }
.chart h3 { margin: 0; font-size: 13.5px; font-weight: 600; }
.chart .sub { margin: 2px 0 8px; color: var(--muted); font-size: 12px; }
.chart svg { width: 100%; height: auto; overflow: visible; }
.chart svg text { fill: var(--muted); font-size: 11px; font-family: var(--font-ui); font-variant-numeric: tabular-nums; }
.chart svg text.ink { fill: var(--text); }
/* A label over lines and dots: a ring of the chart surface keeps it legible. */
.chart svg text.halo { paint-order: stroke; stroke: var(--bg); stroke-width: 4px; stroke-linejoin: round; }
.chart svg .grid { stroke: var(--grid); stroke-width: 1; }
.chart svg .axis { stroke: var(--axis); stroke-width: 1; }
.chart svg .ref { stroke: var(--text-2); stroke-width: 1.5; }
.chart svg .limit { stroke: var(--text); stroke-width: 2; }
.chart svg [data-tip] { cursor: default; }
.chart svg [data-tip]:focus { outline: none; }
.chart svg [data-tip]:focus > .mark, .chart svg [data-tip]:hover > .mark { filter: brightness(1.12); stroke: var(--text); stroke-width: 1.5; }
.chart svg .hit { fill: transparent; }
.chart svg [data-tip]:hover > .hit, .chart svg [data-tip]:focus > .hit { fill: var(--hover); }
.legend { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 2px 0 6px; font-size: 11.5px; color: var(--text-2); }
.legend span { display: inline-flex; align-items: center; gap: 5px; }
.legend i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; }
.legend i.line { height: 2px; border-radius: 1px; width: 14px; }
.legend i.hollow { background: transparent !important; box-shadow: inset 0 0 0 1.5px var(--s2); }
.chart-empty { display: flex; align-items: center; justify-content: center; min-height: 150px; color: var(--muted); font-size: 12.5px; text-align: center; padding: 0 20px; border-radius: 10px; background: var(--sunken); }
.chart details { margin-top: 6px; font-size: 12px; color: var(--muted); }
.chart summary { cursor: pointer; width: max-content; }
.chart table { width: 100%; border-collapse: collapse; margin-top: 6px; font-variant-numeric: tabular-nums; color: var(--text-2); }
.chart th, .chart td { text-align: left; padding: 3px 6px; border-bottom: 1px solid var(--line); }
.chart th { font-weight: 600; color: var(--muted); }
.tip {
  position: absolute; z-index: 5; pointer-events: none; max-width: 260px; padding: 6px 9px; border-radius: 8px;
  background: var(--tip-bg); color: var(--tip-text); font-size: 12px; line-height: 1.4; white-space: pre-line; box-shadow: var(--shadow-pop);
}
.status-over { display: inline-flex; align-items: center; gap: 3px; color: var(--bad); font-weight: 600; }
.status-over svg { width: 13px; height: 13px; }

@media (max-width: 640px) {
  :root { --col-w: 82vw; }
  .search { width: 130px; }
  /* The bar wraps here: pad its rows, and let the named filter buttons show only their icon and count. */
  .bar { padding: 6px 8px; row-gap: 4px; }
  .tb.labeled[aria-label] > span:not(.count) { display: none; }
  .wide-only { display: none !important; }
  .props { grid-template-columns: 80px 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
@media (forced-colors: active) {
  .lbl, .card, .column, .tile, .chart { border: 1px solid CanvasText; }
}
@media print {
  .bar, .quick, .card-menu, .icon-btn, .add-col, .scrim, .panel, .toast, .filter-note, .viewers, .notices, .stranded-list { display: none !important; }
  html, body { height: auto; overflow: visible; background: #fff; color: #000; }
  #root, .main { position: static; display: block; }
  .board { display: flex; flex-wrap: wrap; overflow: visible; gap: 8px; padding: 0; }
  .column { break-inside: avoid; max-height: none; background: #f4f4f6; }
  .cards { overflow: visible; }
  .card { box-shadow: 0 0 0 1px #bbb; break-inside: avoid; }
  .reports { overflow: visible; background: #fff; }
  .chart, .tile { box-shadow: 0 0 0 1px #ccc; break-inside: avoid; }
}
`;
