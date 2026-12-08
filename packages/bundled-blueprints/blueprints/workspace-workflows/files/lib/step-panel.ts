// The side panel for the selected step. While editing it is the step's settings: one control per
// field of the step's kind, saved a moment after each change. While a run is viewed it is what that
// step did in the run: how it went, what it was given and what it produced, and the buttons a
// waiting step needs.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { GraphOp, JsonValue, Run, ScheduleState, StepState, WorkflowNode } from "./protocol.ts";
import { type App, askingKey, bornOf as bornIn, detailOf, duration, inRun, planRetry, reviewShown, selectedNode, titled, viewedRun, visibleFields } from "./app.ts";
import { type FieldSpec, MAX_SETTING_CHARS, checkNodeId, isTrigger, kindSpec, settingProblem, upstreamOf } from "./graph.ts";
import { checkExpression, checkJson, checkTemplate, referencedNames } from "./expr.ts";
import { nodeSize } from "./geometry.ts";
import { KIND_ICONS, UI_ICONS } from "./icons.ts";
import { gateKey, reviewBlocks, reviewGate } from "./review.ts";
import { type ImageProgress, sameValue, valueView } from "./value-view.ts";

/** The step panel, as the editor's shell holds it. */
export interface StepPanel {
  readonly element: HTMLElement;
  /** Redraws from the app's state, keeping what is being typed. */
  render(): void;
  /**
   * Sends every change not yet saved, and answers whether all of them are saved now. When one is
   * not, a toast has said why and the changes are kept, in the controls too: they are sent again
   * with the next change, the next flush, or when the editor reconnects. A change made to a step
   * since removed, or replaced by another of its name, is dropped: it is not that step's.
   */
  flush(): Promise<boolean>;
}

/** How long after the last keystroke a setting is saved. */
const SAVE_DELAY_MS = 400;
const DAYS: [string, string][] = [["MO", "M"], ["TU", "T"], ["WE", "W"], ["TH", "T"], ["FR", "F"], ["SA", "S"], ["SU", "S"]];
const DAY_NAMES: Record<string, string> = { MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday", SU: "Sunday" };

/** One setting's control: its element, and how the form puts a value from the server into it. */
interface Control {
  element: HTMLElement;
  /** Shows `value`, unless the control has the focus (the person is typing in it) and it is not to be `forced`. */
  show(value: string | number | boolean, force?: boolean): void;
}

/**
 * A step's changes not yet saved: its title, and its settings by key. `born` says which step they
 * were made to (see `Workflow.born`): another step that has since taken its name is not theirs.
 * `reads` says the same of the steps a setting's text reads by name: for each such setting, the
 * steps its text has named since the change to it began, and the revision each came to be at when
 * the text first named it.
 */
interface Draft {
  born: number | undefined;
  title?: string;
  config: Record<string, string | number | boolean>;
  reads: Record<string, Map<string, number>>;
}

/** `newer` laid over `older`, key by key, when both were made to the same step; otherwise the newer of them. */
function overlay(older: Draft | undefined, newer: Draft | undefined): Draft | undefined {
  if (!older || !newer || older.born !== newer.born) return newer ?? older;
  const title = newer.title ?? older.title;
  return { born: newer.born, ...(title !== undefined && { title }), config: { ...older.config, ...newer.config }, reads: { ...older.reads, ...newer.reads } };
}

const isCode = (field: FieldSpec) => field.type === "template" || field.type === "json" || field.type === "data" || field.type === "expression";
/** Whether a setting's text reads steps' outputs by name. */
const readsSteps = (field: FieldSpec) => field.type === "template" || field.type === "json" || field.type === "expression";

/** Why the text of a setting that reads steps cannot be read as it stands, or null. */
function syntaxProblem(field: FieldSpec, text: string): string | null {
  return field.type === "template" ? checkTemplate(text) : field.type === "json" ? checkJson(text) : checkExpression(text);
}

/** What to do with the hooks of a trigger's registrations before `registered`, when it had any; else nothing. */
function earlierHooks(registered: ScheduleState): string {
  const labels = registered.superseded;
  if (!labels.length) return "";
  const named = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  return ` Delete ${labels.length === 1 ? "the hook" : "the hooks"} marked ${named}: ${labels.length === 1 ? "it was this trigger's earlier registration and starts" : "they were this trigger's earlier registrations and start"} nothing now.`;
}

/** That `text` is longer than a setting may be, and so is refused whole when saved; or null. */
function tooLong(text: string): string | null {
  return text.length > MAX_SETTING_CHARS
    ? `This is ${(text.length - MAX_SETTING_CHARS).toLocaleString("en-US")} characters too long to save: a setting may hold ${MAX_SETTING_CHARS.toLocaleString("en-US")}.`
    : null;
}

/**
 * The words in `text` that may name a step, where an expression goes: all of an expression, and
 * in a template or a `json` setting what follows each `{{` up to its `}}`, or to the end when it
 * has none yet. Read by spelling alone, so that text which cannot be read as an expression yet
 * (half typed, or pasted in part) still says which steps it speaks of.
 */
function wordsIn(text: string, bare: boolean): string[] {
  const parts = bare ? [text] : Array.from(text.matchAll(/\{\{([\s\S]*?)(?:\}\}|$)/g), (match) => match[1]);
  return parts.flatMap((part) => part.match(/(?<![\w$.])[a-z][a-z0-9_]*(?![\w$])/g) ?? []);
}

function fitRows(area: HTMLTextAreaElement): void {
  area.rows = Math.max(2, Math.min(12, area.value.split("\n").length));
}

export function createStepPanel(app: App): StepPanel {
  const head = el("div", { class: "panel-head" });
  const body = el("div", { class: "panel-body" });
  const foot = el("div", { class: "panel-foot" });
  const element = el("aside", { class: "panel", "aria-label": "Step", hidden: true }, [head, body, foot]);

  // What the panel shows now: rebuilt when this changes, otherwise only refreshed in place.
  let shape = "";
  let wired = "";
  let controls = new Map<string, Control>();
  // Where the editor shows the problems the server reported with the step's settings: under each
  // setting shown, and together at the top for the others (see `showProblems`).
  let reported = new Map<string, HTMLElement>();
  let others = el("div");
  // The changes not yet saved, by node id, and the ones being saved now. A change stays a draft
  // until the server has taken it: a save that fails puts it back, under whatever was typed since.
  let drafts = new Map<string, Draft>();
  let sending = new Map<string, Draft>();
  let saving: Promise<boolean> | null = null;
  // Whether the last save failed. Its drafts are then sent again on the next change, an explicit
  // flush or a reconnect, not on every redraw, so a refusal is shown once rather than on each event.
  let failed = false;
  // The revision of the workflow the last save here left.
  let savedAt = 0;
  // How many times the run's step has been drawn: what an earlier drawing is still told of its
  // images is no longer about what is shown. And what draws again what keeps its approval from
  // being decided, while it shows one (see `reviewGate`).
  let drawings = 0;
  let regate: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // How many times a change has been let go unsaved (see `letGo`): an action that waits for what
  // was typed to be saved does not go ahead when that happened while it waited.
  let lost = 0;

  // Which step is named `id` now, if any (see `Workflow.born`).
  const bornOf = (id: string): number | undefined => bornIn(app.state.workflow, id);
  // Whether `draft` was made to the step now named `id`: not to one since removed, nor to one
  // whose name another step has taken.
  const meantFor = (id: string, draft: Draft): boolean => draft.born !== undefined && draft.born === bornOf(id);

  const draftOf = (id: string): Draft | undefined => {
    const draft = overlay(sending.get(id), drafts.get(id));
    return draft && meantFor(id, draft) ? draft : undefined;
  };

  async function send(): Promise<boolean> {
    sending = drafts;
    drafts = new Map();
    const ops: GraphOp[] = [];
    for (const [id, draft] of sending) {
      // The step may have been removed meanwhile, or replaced by another of its name; then there
      // is nothing to save the change to. The server checks the same, for what this page has not
      // heard of yet.
      if (!meantFor(id, draft)) {
        sending.delete(id);
        continue;
      }
      // Nor is a setting saved whose text reads a step that is no longer the one it named.
      letGo(id, draft);
      if (draft.title === undefined && !Object.keys(draft.config).length) {
        sending.delete(id);
        continue;
      }
      // The server checks those steps too, for what this page has not heard of yet.
      for (const reads of Object.values(draft.reads)) {
        for (const [name, born] of reads) ops.push({ op: "updateNode", id: name, born, patch: {} });
      }
      // (A copy: the draft may yet be pruned while this is on its way.)
      const patch = { ...(draft.title !== undefined && { title: draft.title }), ...(Object.keys(draft.config).length > 0 && { config: { ...draft.config } }) };
      ops.push({ op: "updateNode", id, born: draft.born, patch });
    }
    // One batch: the server takes every step's changes or none of them.
    const result = ops.length ? await app.edit(ops) : undefined;
    const saved = result !== null;
    if (result) savedAt = result.workflow.revision;
    if (!saved) for (const [id, draft] of sending) drafts.set(id, overlay(draft, drafts.get(id))!);
    sending = new Map();
    failed = !saved;
    // The form shows what is saved now, no longer what was on its way. And what a refusal was
    // about may be known here by now: the form then lets that change go.
    render();
    return saved;
  }

  // Drops from `draft` the settings whose text reads a step that has since been removed, renamed
  // or replaced by another of its name, and answers which: saved, the text would read whatever
  // has the name now, and would undo what a rename wrote into the setting.
  function prune(draft: Draft): string[] {
    const dropped = Object.keys(draft.reads).filter((key) => Array.from(draft.reads[key]).some(([name, born]) => bornOf(name) !== born));
    for (const key of dropped) {
      delete draft.config[key];
      delete draft.reads[key];
    }
    return dropped;
  }

  // The same of a change not yet sent, which is then lost: says so, to the person and to
  // whatever waits for the change to be saved.
  function letGo(id: string, draft: Draft): string[] {
    const dropped = prune(draft);
    if (!dropped.length) return dropped;
    lost++;
    const node = app.state.workflow.nodes.find((each) => each.id === id);
    const fields = node ? kindSpec(node.kind).fields.filter((field) => dropped.includes(field.key)).map((field) => field.label) : [];
    app.toast(`“${node?.title ?? id}”: the change to ${fields.join(" and ") || "its settings"} was not saved, because a step it reads was renamed, removed or replaced meanwhile. Look at what it says now.`);
    return dropped;
  }

  async function flush(): Promise<boolean> {
    clearTimeout(timer);
    timer = undefined;
    const before = lost;
    for (;;) {
      // One save at a time, so the server takes changes in the order they were made. A save that
      // fails has put back what this flush would send, and has said why.
      if (saving) {
        if (!(await saving)) return false;
        continue;
      }
      // Saved, unless some of it was let go meanwhile: then what is saved is not what was typed.
      if (!drafts.size) return lost === before;
      saving = send().finally(() => { saving = null; });
    }
  }

  // What a redraw sends: drafts a failed save left are kept for a change or an explicit flush.
  function autosave(): void {
    if (!failed) void flush();
  }

  // Adds to `reads` the steps `text` names that it did not hold yet, as they are now: those it
  // reads and, while it cannot be read as it stands, any it spells out where an expression goes.
  // (A reference half typed, such as a pasted `person["`, reads nothing yet; the step it means is
  // the one named so now, not one that has the name by the time it is finished.)
  function noteReads(reads: Map<string, number>, text: string, field: FieldSpec): void {
    const bare = field.type === "expression";
    const spelled = syntaxProblem(field, text) === null ? [] : wordsIn(text, bare);
    for (const name of new Set([...referencedNames(text, bare, field.type === "json"), ...spelled])) {
      const born = reads.has(name) ? undefined : bornOf(name);
      if (born !== undefined) reads.set(name, born);
    }
  }

  function change(node: WorkflowNode, key: string | null, value: string | number | boolean, now = false, field?: FieldSpec): void {
    const born = bornOf(node.id);
    const earlier = drafts.get(node.id);
    const draft: Draft = earlier && earlier.born === born ? earlier : { born, config: {}, reads: {} };
    if (key === null) draft.title = String(value);
    else draft.config[key] = value;
    if (key !== null && field && readsSteps(field)) {
      // Every step the text has named since the change began: in what was saved then, and in
      // each thing typed since, whether or not the text names it still (half typed, a setting
      // often says nothing that can be read). Each keeps the step it meant when first named,
      // through a save on its way too.
      let reads = draft.reads[key];
      if (!reads) {
        const onItsWay = sending.get(node.id);
        reads = new Map(onItsWay && onItsWay.born === born ? onItsWay.reads[key] : undefined);
        const saved = app.state.workflow.nodes.find((each) => each.id === node.id)?.config[key];
        noteReads(reads, String(saved ?? ""), field);
        draft.reads[key] = reads;
      }
      noteReads(reads, String(value), field);
    }
    drafts.set(node.id, draft);
    failed = false;
    clearTimeout(timer);
    if (now) void flush();
    else timer = setTimeout(() => void flush(), SAVE_DELAY_MS);
  }

  /* ── Controls ─────────────────────────────────────────────────────────── */

  function fieldControl(node: WorkflowNode, field: FieldSpec, known: Set<string>, insertable: string[]): Control {
    const id = `f-${field.key}`;
    const label = el("label", { for: id, text: field.label });
    const help = field.help ? el("div", { class: "help", text: field.help }) : null;
    const wrap = (input: HTMLElement, extra: (HTMLElement | null)[] = []) =>
      el("div", { class: "field" }, [label, input, ...extra, help]);

    if (field.type === "boolean") {
      const box = el("input", { type: "checkbox", id });
      box.addEventListener("change", () => change(node, field.key, box.checked, true));
      return {
        element: el("div", { class: "field" }, [el("label", { class: "check", for: id }, [box, field.label]), help]),
        show: (value) => { box.checked = value === true; },
      };
    }

    if (field.type === "days") {
      let picked = new Set<string>();
      const buttons = DAYS.map(([day, letter]) => {
        const button = el("button", { class: "day", type: "button", text: letter, title: DAY_NAMES[day], "aria-label": DAY_NAMES[day], "aria-pressed": "false" });
        button.addEventListener("click", () => {
          if (picked.has(day)) picked.delete(day);
          else picked.add(day);
          paint();
          change(node, field.key, DAYS.map(([each]) => each).filter((each) => picked.has(each)).join(","), true);
        });
        return button;
      });
      const paint = () => buttons.forEach((button, i) => {
        const on = picked.has(DAYS[i][0]);
        button.classList.toggle("on", on);
        button.setAttribute("aria-pressed", String(on));
      });
      return {
        element: el("div", { class: "field" }, [el("div", { class: "label", text: field.label }), el("div", { class: "days", role: "group", "aria-label": field.label }, buttons), help]),
        show: (value) => {
          picked = new Set(String(value).split(",").filter(Boolean));
          paint();
        },
      };
    }

    if (field.type === "select" || field.type === "binding" || field.type === "step") {
      const select = el("select", { class: "in", id });
      select.addEventListener("change", () => change(node, field.key, select.value, true));
      const choices: [string, string][] = field.type === "select"
        ? field.options!
        : field.type === "binding"
          ? app.state.surroundings.bindings.map((name): [string, string] => [name, name])
          : app.state.surroundings.customSteps.map((step): [string, string] => [step.name, step.description ? `${step.name}: ${step.description}` : step.name]);
      const empty = field.type === "binding"
        ? "This gadget has no connections yet. Add one in the Connections panel, or ask the agent to connect one."
        : "No custom steps yet. Ask the agent to write one.";
      const note = field.type !== "select" && !choices.length ? el("div", { class: "help", text: empty }) : null;
      return {
        element: wrap(select, [note]),
        show: (value) => {
          const current = String(value);
          const listed = choices.some(([choice]) => choice === current);
          select.replaceChildren(
            ...(field.type === "select" ? [] : [el("option", { value: "", text: "Choose…" })]),
            ...choices.map(([choice, text]) => el("option", { value: choice, text })),
            // What the step is set to, even when it is not among the choices any more.
            ...(current && !listed ? [el("option", { value: current, text: `${current} (missing)` })] : []),
          );
          select.value = current;
          select.classList.toggle("bad", !!current && !listed);
        },
      };
    }

    if (field.type === "number") {
      const input = el("input", { class: "in", id, type: "number", min: field.min, max: field.max, inputmode: "numeric" });
      input.addEventListener("input", () => {
        if (input.value !== "" && Number.isFinite(Number(input.value))) change(node, field.key, Number(input.value));
      });
      return { element: wrap(input), show: (value, force) => { if (force || document.activeElement !== input) input.value = String(value); } };
    }

    if (!isCode(field)) {
      const input = el("input", { class: "in", id, type: "text", placeholder: field.placeholder, autocomplete: "off", spellcheck: "false" });
      const problem = el("div", { class: "problem", role: "status", hidden: true });
      const check = () => {
        const found = tooLong(input.value);
        problem.textContent = found ?? "";
        problem.hidden = !found;
        input.classList.toggle("bad", !!found);
      };
      input.addEventListener("input", () => {
        check();
        change(node, field.key, input.value);
      });
      return {
        element: wrap(input, [problem]),
        show: (value, force) => {
          if (force || document.activeElement !== input) input.value = String(value);
          check();
        },
      };
    }

    // A templated setting: a text area, the problem with what it says, and the names it can read.
    const area = el("textarea", { class: `in${field.type === "template" ? "" : " code"}`, id, placeholder: field.placeholder, spellcheck: field.type === "template" ? "true" : "false", autocapitalize: "off" });
    const problem = el("div", { class: "problem", role: "status", hidden: true });
    const check = () => {
      const found = settingProblem(field, area.value, known);
      problem.textContent = found ?? "";
      problem.hidden = !found;
      area.classList.toggle("bad", !!found);
      fitRows(area);
    };
    area.addEventListener("input", () => {
      check();
      change(node, field.key, area.value, false, field);
    });
    const bare = field.type === "expression";
    const chips = field.type === "data" || !insertable.length ? null : el("div", { class: "chips" }, [
      el("span", { class: "help", text: "Insert" }),
      ...insertable.map((name) => {
        const chip = el("button", { class: "chip", type: "button", text: name, title: `Insert ${name}'s output` });
        // Keeps the caret where it is in the text area.
        chip.addEventListener("mousedown", (event) => event.preventDefault());
        chip.addEventListener("click", () => {
          const text = bare ? name : `{{${name}}}`;
          const start = area.selectionStart ?? area.value.length, end = area.selectionEnd ?? start;
          area.value = area.value.slice(0, start) + text + area.value.slice(end);
          area.focus();
          area.setSelectionRange(start + text.length, start + text.length);
          check();
          change(node, field.key, area.value, false, field);
        });
        return chip;
      }),
    ]);
    return {
      element: wrap(area, [problem, chips]),
      show: (value, force) => {
        if (force || document.activeElement !== area) area.value = String(value);
        check();
      },
    };
  }

  /* ── Connections ──────────────────────────────────────────────────────── */

  // The step's connections as buttons and lists, so that they can be made and removed from the
  // keyboard and read out, not only drawn with a pointer. Kept across rebuilds of the editor, and
  // rebuilt on its own when only the connections change.
  const wires = el("div", { class: "field wires", role: "group", "aria-labelledby": "wires-label" });

  // A structural edit waits for the settings typed before it: the server takes them first. It is
  // for the steps `guard` checks (see `App.only`), not for any that takes one of their names
  // while it waits.
  async function rewire(guard: GraphOp[], ops: GraphOp[]): Promise<void> {
    if (await flush()) await app.edit([...guard, ...ops]);
  }

  function buildConnections(node: WorkflowNode): void {
    const graph = app.state.workflow;
    const ports = kindSpec(node.kind).ports;
    const nameOf = (id: string) => {
      const each = graph.nodes.find((candidate) => candidate.id === id);
      // Two steps of a kind start with the same title; the name tells them apart.
      return each ? (graph.nodes.some((other) => other !== each && other.title === each.title) ? `${each.title} (${each.id})` : each.title) : id;
    };
    // Each control names where the focus goes when a rebuild has removed it (see `render`).
    const tag = <T extends HTMLElement>(control: T, key: string, fallback?: string): T => {
      control.dataset.focus = key;
      if (fallback) control.dataset.fallback = fallback;
      return control;
    };
    const parts: HTMLElement[] = [el("div", { class: "label", id: "wires-label", tabindex: "-1", "data-focus": "wires-label", text: "Connections" })];

    for (const port of ports) {
      const heading = ports.length > 1 ? `If ${port.label.toLowerCase()}` : "Next steps";
      const out = graph.edges.filter((edge) => edge.from === node.id && edge.port === port.id);
      const rows = out.map((edge) => {
        const remove = tag(el("button", { class: "btn", type: "button", text: "Remove", "aria-label": `Remove the connection to ${nameOf(edge.to)}` }), `out-${edge.id}`, `connect-${port.id}`);
        remove.addEventListener("click", () => void rewire(app.only(node.id), [{ op: "removeEdges", ids: [edge.id] }]));
        return el("li", { class: "wire" }, [el("span", { class: "wire-name", text: nameOf(edge.to) }), remove]);
      });
      // Nothing connects into a trigger or into itself; the server refuses a loop, and says so.
      const open = graph.nodes.filter((each) => each.id !== node.id && !isTrigger(each.kind) && !out.some((edge) => edge.to === each.id));
      // Each choice is the step listed here, not one that takes its name before Connect is pressed.
      const listed = new Map(open.map((each) => [each.id, app.only(each.id)]));
      const target = tag(el("select", { class: "in", "aria-label": ports.length > 1 ? `Connect “${port.label}” to` : "Connect to", disabled: !open.length }), `connect-${port.id}`);
      target.append(
        el("option", { value: "", text: open.length ? "Connect to…" : "No other steps to connect to" }),
        ...open.map((each) => el("option", { value: each.id, text: nameOf(each.id) })),
      );
      const connect = tag(el("button", { class: "btn", type: "button", text: "Connect", disabled: !open.length }), `connect-button-${port.id}`, `connect-${port.id}`);
      connect.addEventListener("click", () => {
        if (!target.value) return app.toast("Choose a step to connect to first.");
        void rewire([...app.only(node.id), ...(listed.get(target.value) ?? [])], [{ op: "addEdge", from: node.id, port: port.id, to: target.value }]);
      });
      const add = tag(el("button", { class: "btn", type: "button", html: icon(UI_ICONS.plus), "aria-label": ports.length > 1 ? `Add a step if ${port.label.toLowerCase()}` : "Add a step after this one" }), `add-${port.id}`);
      add.append("Add step");
      add.addEventListener("click", () => {
        const box = add.getBoundingClientRect();
        app.offerSteps({ x: box.left, y: box.bottom + 6 }, { from: node.id, port: port.id });
      });
      const id = `wires-${port.id}`;
      parts.push(el("div", { class: "wire-group", role: "group", "aria-labelledby": id }, [
        el("div", { class: "help", id, text: heading }),
        rows.length ? el("ul", { class: "wire-list" }, rows) : el("div", { class: "help", text: "Not connected yet." }),
        el("div", { class: "wire" }, [target, connect]),
        el("div", { class: "row" }, [add]),
      ]));
    }

    if (!isTrigger(node.kind)) {
      const into = graph.edges.filter((edge) => edge.to === node.id);
      const rows = into.map((edge) => {
        const source = graph.nodes.find((each) => each.id === edge.from);
        const sourcePorts = source ? kindSpec(source.kind).ports : [];
        const branch = sourcePorts.length > 1 ? sourcePorts.find((each) => each.id === edge.port)?.label : undefined;
        const text = branch ? `${nameOf(edge.from)}, if ${branch.toLowerCase()}` : nameOf(edge.from);
        const remove = tag(el("button", { class: "btn", type: "button", text: "Remove", "aria-label": `Remove the connection from ${text}` }), `in-${edge.id}`, "wires-label");
        remove.addEventListener("click", () => void rewire(app.only(node.id), [{ op: "removeEdges", ids: [edge.id] }]));
        return el("li", { class: "wire" }, [el("span", { class: "wire-name", text }), remove]);
      });
      parts.push(el("div", { class: "wire-group", role: "group", "aria-labelledby": "wires-in" }, [
        el("div", { class: "help", id: "wires-in", text: "Comes after" }),
        rows.length ? el("ul", { class: "wire-list" }, rows) : el("div", { class: "help", text: "Nothing leads here yet, so no run reaches this step." }),
      ]));
    }
    wires.replaceChildren(...parts);
  }

  /* ── Editing a step ───────────────────────────────────────────────────── */

  function buildEditor(node: WorkflowNode): void {
    const spec = kindSpec(node.kind);
    const graph = app.state.workflow;
    const known = new Set(["trigger", "run", ...graph.nodes.map((each) => each.id)]);
    const upstream = upstreamOf(graph, node.id).filter((id) => !isTrigger(graph.nodes.find((each) => each.id === id)!.kind));
    const insertable = isTrigger(node.kind) ? [] : ["trigger", ...upstream.toReversed()];
    controls = new Map();

    const title = el("input", { class: "in", id: "f-title", type: "text", autocomplete: "off" });
    title.addEventListener("input", () => change(node, null, title.value));
    controls.set("#title", { element: el("div", { class: "field" }, [el("label", { for: "f-title", text: "Title" }), title]), show: (value) => { if (document.activeElement !== title) title.value = String(value); } });

    const name = el("input", { class: "in code", id: "f-name", type: "text", autocomplete: "off", spellcheck: "false", autocapitalize: "off" });
    const nameProblem = el("div", { class: "problem", role: "status", hidden: true });
    name.addEventListener("change", async () => {
      const next = name.value.trim();
      const current = selectedNode(app.state);
      if (!current || next === current.id) return;
      const problem = checkNodeId(next);
      nameProblem.textContent = problem ?? "";
      nameProblem.hidden = !problem;
      if (problem) return;
      // Renamed with a change still unsaved, that change would be left under the old name. The
      // save takes a moment: the rename is for this step, not one that takes its name meanwhile.
      const born = bornOf(current.id);
      if (!(await flush())) {
        name.value = current.id;
        return;
      }
      const result = await app.edit([{ op: "updateNode", id: current.id, born, patch: { id: next } }]);
      // The renamed step is shown again, unless another has been put under its new name already.
      if (result && bornOf(next) === bornIn(result.workflow, next)) {
        app.select({ type: "node", id: next });
        app.openPanel("step");
      } else if (!result) name.value = current.id;
    });
    const nameHelp = isTrigger(node.kind)
      ? "Steps read this trigger's output as {{trigger}}."
      : `Later steps read this step's output as {{${node.id}}}.`;
    controls.set("#name", {
      element: el("div", { class: "field" }, [el("label", { for: "f-name", text: "Name" }), name, nameProblem, el("div", { class: "help", text: nameHelp })]),
      show: (value) => { if (document.activeElement !== name) name.value = String(value); },
    });

    for (const field of visibleFields(node)) controls.set(field.key, fieldControl(node, field, known, insertable));
    reported = new Map();
    for (const field of visibleFields(node)) {
      const box = el("div", { class: "problem msg", role: "status", "data-reported": "", hidden: true });
      const { element: control } = controls.get(field.key)!;
      control.append(box);
      // What the server said is of the setting as saved: changed, it may no longer be so.
      const changed = () => { box.hidden = true; };
      control.addEventListener("input", changed);
      control.addEventListener("change", changed);
      reported.set(field.key, box);
    }
    others = el("div", { class: "note bad msg", role: "status", hidden: true });

    const parts: (HTMLElement | null | false)[] = [
      others,
      controls.get("#title")!.element,
      ...visibleFields(node).map((field) => controls.get(field.key)!.element),
    ];

    if (node.kind === "schedule") {
      const registered = app.state.surroundings.schedules[node.id];
      // Each registration made a hook, and only the latest starts runs: the mark a hook's title
      // begins with in the Connections tab says which registration's it is.
      const marked = registered?.label ? `the hook marked ${registered.label}` : "its hook";
      const text = !registered
        ? "Not registered yet. Registering makes a hook in this gadget's Connections tab, which you then turn on."
        : registered.current
          ? `Registered. In the Connections tab, under Hooks, turn on ${marked} if you have not yet.${earlierHooks(registered)}`
          : `The schedule changed since it was registered: ${marked}, if it is on, still starts runs at the old times. Register again, then turn on the new hook and delete the earlier one.${earlierHooks(registered)}`;
      const button = el("button", { class: "btn", type: "button", text: registered ? "Register again" : "Register schedule" });
      button.addEventListener("click", async () => {
        button.disabled = true;
        // What is registered is the schedule as saved, of this trigger and no other of its name.
        const born = bornOf(node.id);
        const done = await flush() && await app.attempt(() => app.gadget.registerSchedule(node.id, born));
        button.disabled = false;
        // (A registration the schedule was changed during is refused, and says what to do.)
        if (done) app.toast(`Registered. In the Connections tab, under Hooks, turn on the hook marked ${done.label}.${earlierHooks(done)}`);
      });
      parts.push(el("div", { class: `note${registered?.current ? "" : " warn"}`, text }), el("div", { class: "row" }, [button]));
    }
    if (node.kind === "event") {
      parts.push(el("div", { class: "note", text: `Ask the agent to connect this trigger, for example: “Start the ${node.id} trigger of this workflow when a new email arrives.” Each event becomes a run, and its data is {{trigger}}.` }));
    }
    if (node.kind === "manual") {
      const run = el("button", { class: "btn primary", type: "button", html: icon(UI_ICONS.play) });
      run.append("Run with this input");
      run.addEventListener("click", () => app.startRun(node.id));
      parts.push(el("div", { class: "row" }, [run]));
    }

    parts.push(el("div", { class: "help", text: `Output: ${spec.output}` }), controls.get("#name")!.element);

    if (!isTrigger(node.kind)) {
      const box = el("input", { type: "checkbox", id: "f-continue" });
      box.addEventListener("change", () => void app.edit([{ op: "updateNode", id: node.id, born: bornOf(node.id), patch: { continueOnError: box.checked } }]));
      controls.set("#continue", {
        element: el("div", { class: "field" }, [
          el("label", { class: "check", for: "f-continue" }, [box, "Carry on if this step fails"]),
          el("div", { class: "help", text: "The run goes on, and this step's output is { error }." }),
        ]),
        show: (value) => { box.checked = value === true; },
      });
      parts.push(controls.get("#continue")!.element);
    }
    parts.push(wires);

    body.replaceChildren(...parts.filter((part): part is HTMLElement => !!part));

    const duplicate = el("button", { class: "btn grow", type: "button", html: icon(UI_ICONS.copy) });
    duplicate.append("Duplicate");
    duplicate.addEventListener("click", async () => {
      // The step the button was pressed for, as the save leaves it, whatever is selected by then.
      const guard = app.only(node.id);
      if (!(await flush())) return;
      const source = app.state.workflow.nodes.find((each) => each.id === node.id);
      if (!source) return;
      const result = await app.edit([...guard, {
        op: "addNode",
        node: { kind: source.kind, title: source.title, config: source.config, continueOnError: source.continueOnError, x: source.x + 32, y: source.y + nodeSize(source).h + 24 },
      }]);
      // The copy is shown, unless the person has picked another step meanwhile.
      const copy = result?.created[0];
      if (copy && selectedNode(app.state)?.id === node.id && bornOf(copy) === bornIn(result.workflow, copy)) app.select({ type: "node", id: copy });
    });
    const remove = el("button", { class: "btn grow danger", type: "button", html: icon(UI_ICONS.trash) });
    remove.append("Delete");
    remove.addEventListener("click", () => app.removeSelection());
    foot.replaceChildren(duplicate, remove);
    foot.hidden = false;
  }

  function refreshEditor(node: WorkflowNode): void {
    // A setting changed here and not yet saved is newer than what the server last sent.
    // One whose text reads a step that is no longer the one it named is let go, and the control
    // shows what is saved, even while it is being typed in.
    // The same of one being saved: saved, it is in what the server sent, as a rename left it;
    // refused, the refusal says so.
    const unsaved = drafts.get(node.id);
    const onItsWay = sending.get(node.id);
    const dropped = [
      ...(unsaved && meantFor(node.id, unsaved) ? letGo(node.id, unsaved) : []),
      ...(onItsWay && meantFor(node.id, onItsWay) ? prune(onItsWay) : []),
    ];
    const draft = draftOf(node.id);
    controls.get("#title")?.show(draft?.title ?? node.title);
    controls.get("#name")?.show(node.id);
    controls.get("#continue")?.show(node.continueOnError === true);
    for (const field of visibleFields(node)) {
      controls.get(field.key)?.show(draft && field.key in draft.config ? draft.config[field.key] : node.config[field.key], dropped.includes(field.key));
    }
    showProblems(node, draft?.config ?? {});
  }

  // The problems the server reported with `node`'s settings as saved, where a control's own check
  // does not show one already (a connection the gadget lacks, say), and none of a setting being
  // changed, which they may no longer be true of.
  function showProblems(node: WorkflowNode, unsaved: Record<string, unknown>): void {
    const mine = app.state.problems.filter((each) => each.node === node.id);
    for (const [key, box] of reported) {
      const own = controls.get(key)?.element.querySelector(".problem:not([data-reported]):not([hidden])");
      const said = own || key in unsaved ? "" : mine.filter((each) => each.field === key).map((each) => each.problem).join("\n");
      box.textContent = said;
      box.hidden = !said;
    }
    const rest = mine.filter((each) => !reported.has(each.field)).map((each) => each.problem).join("\n");
    others.textContent = rest;
    others.hidden = !rest;
  }

  /* ── A step in a run ──────────────────────────────────────────────────── */

  // The comment box of the waiting approval shown, if one is, and the asking it is for (see
  // `askingKey`): it shows what was typed for that asking, here or in the review.
  let commentBox: { box: HTMLTextAreaElement; key: string } | null = null;
  // What the panel last drew of the run's detail, and a count that moves on when that changes. The
  // detail is fetched again on each of the run's events, and redrawn only when it says something
  // new, so that the place read to stays.
  let seen: { whole: JsonValue | undefined; review: JsonValue | undefined } = { whole: undefined, review: undefined };
  let seenCount = 0;

  function buildRunStep(node: WorkflowNode, run: Run, step: StepState | undefined, whole: JsonValue | undefined, review: JsonValue | undefined): void {
    commentBox = null;
    const parts: (HTMLElement | null | false)[] = [];
    if (!step) {
      parts.push(el("div", { class: "note", text: "This run has not reached this step." }));
    } else {
      const took = step.startedAt !== undefined && step.finishedAt !== undefined ? duration(step.finishedAt - step.startedAt) : "";
      parts.push(el("div", { class: "row" }, [
        el("span", { class: `pill s-${step.status}`, text: step.status === "succeeded" ? "Done" : step.status[0].toUpperCase() + step.status.slice(1) }),
        took && el("span", { class: "help", text: took }),
        step.continued && el("span", { class: "help", text: "The run carried on." }),
      ]));
      if (step.error) parts.push(el("div", { class: "note bad msg", text: step.error }));
      parts.push(runAgainFrom(node, run));

      const shown = (label: string, value: JsonValue) => el("div", { class: "field" }, [el("div", { class: "label", text: label }), valueView(value, app, { label: node.title })]);
      if (step.status === "waiting" && step.wait?.kind === "approval") {
        const { attempt } = step.wait;
        const key = askingKey(run.id, node.id, attempt);
        const comment = el("textarea", { class: "in", rows: "2", placeholder: "Add a comment (optional)", "aria-label": "Comment" });
        comment.value = app.comments.get(key) ?? "";
        comment.addEventListener("input", () => app.comments.set(key, comment.value));
        commentBox = { box: comment, key };
        const decide = (approved: boolean) => async () => {
          // Not before what is decided on has been seen, or the reviewer chose not to see it.
          if (reviewBlocks(app, viewedRun(app.state) ?? run, node.id, images)) return;
          approve.disabled = reject.disabled = true;
          // The answer is to what is asked here: not to the same step asked again in a retry.
          if (await app.attempt(() => app.gadget.decide(run.id, node.id, { approved, comment: comment.value, attempt }))) app.comments.delete(key);
          // Refused, the toast says why, and the step may be decided yet.
          else approve.disabled = reject.disabled = false;
        };
        const approve = el("button", { class: "btn primary grow", type: "button", "data-focus": "approve", text: "Approve", onclick: decide(true) });
        const reject = el("button", { class: "btn grow", type: "button", "data-focus": "reject", text: "Reject", onclick: decide(false) });
        // Drawn again as how far the review has come changes: its detail (see `render`) and the
        // images of what it shows.
        const mine = drawings;
        let images: ImageProgress | null = null;
        let gated: string | null = null;
        const gate = el("div");
        const regateHere = () => {
          const latest = viewedRun(app.state);
          if (mine !== drawings || latest?.id !== run.id) return;
          const key = gateKey(app, latest, node.id, images);
          if (gated === key) return;
          gated = key;
          const had = gate.contains(document.activeElement);
          gate.replaceChildren(...[reviewGate(app, latest, node.id, "panel-review-gate", [approve, reject], images)].filter((each) => each !== null));
          if (had && !gate.contains(document.activeElement)) approve.focus();
        };
        regate = regateHere;
        const onImages = (progress: ImageProgress) => {
          if (mine !== drawings) return;
          images = progress;
          regateHere();
        };
        const looked = review !== undefined && el("div", { class: "field" }, [
          el("div", { class: "label", text: "Shown for review" }),
          valueView(review, app, { label: node.title, onImages }),
        ]);
        regateHere();
        const open = el("button", { class: "btn", type: "button", "data-review-open": "", "data-focus": "review-open", html: icon(UI_ICONS.expand) });
        open.append("Open review");
        open.addEventListener("click", () => app.openReview(node.id, run.id));
        parts.push(
          el("div", { class: "note warn msg", text: step.wait.message }),
          looked,
          el("div", { class: "row" }, [open]),
          comment,
          gate,
          el("div", { class: "row" }, [approve, reject]),
        );
      }
      if (step.status === "waiting" && step.wait?.kind === "agent") {
        const token = step.wait.chatToken;
        const open = token ? el("button", { class: "btn", type: "button", html: icon(UI_ICONS.chat) }) : null;
        open?.append("Open the agent's chat");
        open?.addEventListener("click", () => void app.attempt(() => app.host.openAgentChat(token!)));
        parts.push(el("div", { class: "note warn", text: "An agent is working on this step. The run carries on when it reports its result." }), open && el("div", { class: "row" }, [open]));
      }

      // A decided approval says how it was decided, and keeps what was put before the reviewer.
      const decision = node.kind === "approval" && whole && typeof whole === "object" && !Array.isArray(whole) && typeof whole.approved === "boolean" ? whole : null;
      if (decision) {
        const said = typeof decision.comment === "string" && decision.comment.trim() ? `: ${decision.comment}` : "";
        parts.push(el("div", { class: "note msg", text: `${decision.approved ? "Approved" : "Rejected"}${said}` }));
      }
      if (step.status !== "waiting" && review !== undefined) parts.push(shown("What was reviewed", review));

      if (step.input !== undefined) parts.push(el("div", { class: "field" }, [el("div", { class: "label", text: "Input" }), el("pre", { class: "pre", text: step.input })]));
      if (whole !== undefined && !decision) parts.push(shown("Output", whole));
      else if (whole === undefined && step.output !== undefined) parts.push(el("div", { class: "field" }, [el("div", { class: "label", text: "Output" }), el("pre", { class: "pre", text: step.output })]));
    }
    body.replaceChildren(...parts.filter((part): part is HTMLElement => !!part));

    const edit = el("button", { class: "btn grow", type: "button", text: "Edit this step" });
    edit.addEventListener("click", () => app.viewRun(null));
    foot.replaceChildren(edit);
    foot.hidden = false;
  }

  // How far the review of step `id` of `run`, when it waits for approval, has come (see `reviewShown`).
  const reviewState = (run: Run, id: string) =>
    run.steps[id]?.status === "waiting" && run.steps[id].wait?.kind === "approval" ? reviewShown(app, run, id) : null;

  // Whether running the finished `run` again from `node` is on offer: not for a trigger, or a step
  // the workflow no longer has (see `inRun`), since the run carries on with the workflow as it is now.
  const offered = (node: WorkflowNode, run: Run): boolean =>
    (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled") && !isTrigger(node.kind) && inRun(app.state, run, node.id);

  // "Run again from this step": the run takes up the workflow as it is now, keeps what the steps
  // before this one produced, and runs this one and those after it again -- to try a step that was
  // fixed without running the whole workflow again. Steps that acted in this run and would act
  // again (see `planRetry`) are named, and the button, saying so, is the go-ahead for that.
  function runAgainFrom(node: WorkflowNode, run: Run): HTMLElement | null {
    if (!offered(node, run)) return null;
    // Null until the run's detail is here.
    const plan = planRetry(app.state, run, node.id);
    if (plan && "refused" in plan) return el("div", { class: "field" }, [el("div", { class: "help", text: plan.refused })]);
    const acted = plan?.acted ?? [];
    const again = el("button", { class: "btn", type: "button", "data-focus": "run-again", html: icon(UI_ICONS.retry) });
    again.append(acted.length ? "Run again from this step anyway" : "Run again from this step");
    const warning = acted.length > 0 && el("div", {
      class: "note warn msg",
      id: "run-again-warning",
      text: `${titled(acted)} already did what ${acted.length > 1 ? "they do" : "it does"} in this run, and will do it again.`,
    });
    if (warning) again.setAttribute("aria-describedby", warning.id);
    if (!plan) {
      // Which steps would run again is not known before the run's detail is here.
      again.setAttribute("aria-disabled", "true");
      again.title = "Working out which steps would run again…";
    }
    again.addEventListener("click", async () => {
      if (!plan) {
        app.toast("Working out which steps would run again. Try again in a moment.");
        return app.reloadRun();
      }
      // The retry is of the run as shown, which the gadget refuses once it has been retried
      // since; and of the workflow as shown, or as what was typed and is saved first left it.
      // The gadget refuses that too if the workflow changed otherwise meanwhile.
      const retries = run.retries ?? 0;
      const shown = app.state.workflow.revision;
      const before = savedAt;
      again.disabled = true;
      const saved = await flush();
      const revision = savedAt !== before ? savedAt : shown;
      // What was saved may run again a step that acted, which the button did not say: every step
      // the plan now names is one it named, by its name in the run. (Unless the run has been
      // retried meanwhile: the gadget refuses this retry then, and says so.)
      const latest = app.state.runs.find((each) => each.id === run.id) ?? run;
      const now = revision === shown || (latest.retries ?? 0) !== retries ? plan : planRetry(app.state, run, node.id);
      const warned = new Set(acted.map((step) => step.id));
      if (saved && !now) {
        again.disabled = false;
        return app.toast("Working out which steps would run again. Try again in a moment.");
      }
      if (saved && !(now && "acted" in now && now.acted.every((step) => warned.has(step.id)))) {
        again.disabled = false;
        return app.toast("What was saved changes which steps run again. Look at what the step says now, and press again.");
      }
      const done = saved && await app.attempt(() => app.gadget.retryRun(run.id, retries, { from: node.id, revision }));
      if (!done) again.disabled = false;
    });
    const changed = run.revision !== app.state.workflow.revision ? " The run takes up the workflow as it is now, with the changes made since." : "";
    return el("div", { class: "field" }, [
      ...(warning ? [warning] : []),
      el("div", { class: "row" }, [again]),
      el("div", { class: "help", text: `This step and the steps after it run again, on what the steps before it already produced.${changed}${plan ? "" : " Working out which steps those are…"}` }),
    ]);
  }

  /* ── Drawing ──────────────────────────────────────────────────────────── */

  function render(): void {
    const { state } = app;
    const node = selectedNode(state);
    if (state.panel !== "step" || !node) {
      element.hidden = true;
      shape = "";
      autosave();
      return;
    }
    element.hidden = false;
    const spec = kindSpec(node.kind);
    const run = viewedRun(state);
    const step = run?.steps[node.id];
    // The run's whole output of the step, and what the step put before its reviewer, once fetched
    // for the step as it stands (not an earlier attempt at it).
    const detail = run && detailOf(state, run, node.id);
    const whole = detail && Object.hasOwn(detail.outputs, node.id) ? detail.outputs[node.id] : undefined;
    const review = detail && Object.hasOwn(detail.reviews, node.id) ? detail.reviews[node.id] : undefined;
    if (!sameValue(whole, seen.whole) || !sameValue(review, seen.review)) {
      seen = { whole, review };
      seenCount++;
    }
    // Everything a rebuild would draw differently. A value typed in is not among them: that is
    // put into the control it belongs to.
    const next = run
      ? JSON.stringify(["run", run.id, run.status, run.revision === state.workflow.revision, run.retries ?? 0, offered(node, run) && planRetry(state, run, node.id), reviewState(run, node.id), node.id, node.kind, node.title, step ?? null, seenCount])
      : JSON.stringify([
        "edit",
        node.id,
        // Another step under the same name is another step: its controls start from its own values.
        bornOf(node.id),
        node.kind,
        visibleFields(node).map((field) => field.key),
        // (Not the problems, which are shown in place: see `showProblems`.)
        [state.surroundings.bindings, state.surroundings.customSteps, state.surroundings.schedules],
        state.workflow.nodes.map((each) => each.id),
        upstreamOf(state.workflow, node.id),
      ]);
    // The connections, and every step's name and title, which the connections list.
    const wiring = run ? "" : JSON.stringify([
      state.workflow.edges.filter((edge) => edge.from === node.id || edge.to === node.id),
      state.workflow.nodes.map((each) => [each.id, each.title, each.kind, bornOf(each.id)]),
    ]);
    // A rebuild takes the focus from the control that had it; it goes to that control's
    // replacement, or, when the control went with what it did (a removed connection's button),
    // to the one it names instead.
    const focused = wires.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset : undefined;
    const commenting = commentBox && document.activeElement === commentBox.box ? commentBox : null;
    const runFocus = run && body.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset : undefined;
    const rewired = next !== shape || wiring !== wired;
    wired = wiring;
    if (next !== shape) {
      autosave();
      shape = next;
      const close = el("button", { class: "tb", type: "button", title: "Close", "aria-label": "Close", html: icon(UI_ICONS.close), onclick: () => app.openPanel("none") });
      head.replaceChildren(
        el("span", { class: `node-icon`, html: icon(KIND_ICONS[node.kind]), style: { color: `var(--k-${spec.group})`, background: `color-mix(in srgb, var(--k-${spec.group}) 14%, transparent)` } }),
        el("div", { class: "panel-title", text: run ? node.title : spec.label }),
        close,
      );
      drawings++;
      regate = null;
      if (run) buildRunStep(node, run, step, whole, review);
      else buildEditor(node);
      // A comment being typed is typed on in the comment box that replaced its box, when that is for the same asking.
      if (commenting && commentBox?.key === commenting.key) {
        commentBox.box.focus();
        commentBox.box.setSelectionRange(commentBox.box.value.length, commentBox.box.value.length);
      } else if (runFocus && !body.contains(document.activeElement)) {
        // A control of the run's step goes to its replacement, or the one it names instead.
        const find = (key: string | undefined) => key === undefined ? null : body.querySelector<HTMLElement>(`[data-focus="${key}"]:not(:disabled)`);
        (find(runFocus.focus) ?? find(runFocus.fallback))?.focus();
      }
    } else if (run && commentBox && document.activeElement !== commentBox.box) {
      // What was typed in the review meanwhile.
      commentBox.box.value = app.comments.get(commentBox.key) ?? "";
    }
    // What keeps a decision waiting may change without the step's drawing (a choice made in the review).
    if (run) regate?.();
    if (!run && rewired) {
      buildConnections(node);
      if (focused) {
        const find = (key: string | undefined) => key === undefined ? null : wires.querySelector<HTMLElement>(`[data-focus="${key}"]:not(:disabled)`);
        (find(focused.focus) ?? find(focused.fallback) ?? find("wires-label"))?.focus();
      }
    }
    if (!run) refreshEditor(node);
  }

  return { element, render, flush };
}
