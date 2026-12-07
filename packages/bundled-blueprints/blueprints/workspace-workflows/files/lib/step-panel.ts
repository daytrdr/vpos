// The side panel for the selected step. While editing it is the step's settings: one control per
// field of the step's kind, saved a moment after each change. While a run is viewed it is what that
// step did in the run: how it went, what it was given and what it produced, and the buttons a
// waiting step needs.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { JsonValue, Run, StepState, WorkflowNode } from "./protocol.ts";
import { type App, duration, selectedNode, viewedRun, visibleFields } from "./app.ts";
import { type FieldSpec, checkNodeId, isTrigger, kindSpec, upstreamOf } from "./graph.ts";
import { checkExpression, checkJson, checkTemplate, referencedNames } from "./expr.ts";
import { nodeSize } from "./geometry.ts";
import { KIND_ICONS, UI_ICONS } from "./icons.ts";

/** The step panel, as the editor's shell holds it. */
export interface StepPanel {
  readonly element: HTMLElement;
  /** Redraws from the app's state, keeping what is being typed. */
  render(): void;
  /** Sends any change not yet saved. */
  flush(): Promise<void>;
}

/** How long after the last keystroke a setting is saved. */
const SAVE_DELAY_MS = 400;
const DAYS: [string, string][] = [["MO", "M"], ["TU", "T"], ["WE", "W"], ["TH", "T"], ["FR", "F"], ["SA", "S"], ["SU", "S"]];
const DAY_NAMES: Record<string, string> = { MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday", SU: "Sunday" };

/** One setting's control: its element, and how the form puts a value from the server into it. */
interface Control {
  element: HTMLElement;
  /** Shows `value`, unless the control has the focus (the person is typing in it). */
  show(value: string | number | boolean): void;
}

const isCode = (field: FieldSpec) => field.type === "template" || field.type === "json" || field.type === "data" || field.type === "expression";

/** A problem with what a templated setting says, or null. */
function problemIn(field: FieldSpec, text: string, known: Set<string>): string | null {
  if (field.type === "data") return checkJson(text, false);
  if (field.type === "expression" && !text.trim()) return null;
  const syntax = field.type === "template" ? checkTemplate(text) : field.type === "json" ? checkJson(text) : checkExpression(text);
  if (syntax) return syntax;
  const unknown = referencedNames(text, field.type === "expression").filter((name) => !known.has(name));
  return unknown.length ? `There is no step named ${unknown.map((name) => `"${name}"`).join(" or ")}.` : null;
}

function fitRows(area: HTMLTextAreaElement): void {
  area.rows = Math.max(2, Math.min(12, area.value.split("\n").length));
}

function pretty(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function createStepPanel(app: App): StepPanel {
  const head = el("div", { class: "panel-head" });
  const body = el("div", { class: "panel-body" });
  const foot = el("div", { class: "panel-foot" });
  const element = el("aside", { class: "panel", "aria-label": "Step", hidden: true }, [head, body, foot]);

  // What the panel shows now: rebuilt when this changes, otherwise only refreshed in place.
  let shape = "";
  let controls = new Map<string, Control>();
  // The node the unsaved changes belong to, and the changes: a title, and settings by key.
  let pendingFor: string | null = null;
  let pendingTitle: string | undefined;
  let pendingConfig: Record<string, string | number | boolean> = {};
  let timer: ReturnType<typeof setTimeout> | undefined;

  const hasPending = () => pendingTitle !== undefined || Object.keys(pendingConfig).length > 0;

  async function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (pendingFor === null || !hasPending()) return;
    const id = pendingFor;
    const patch = {
      ...(pendingTitle !== undefined && { title: pendingTitle }),
      ...(Object.keys(pendingConfig).length > 0 && { config: pendingConfig }),
    };
    pendingTitle = undefined;
    pendingConfig = {};
    // The step may have been removed meanwhile; then there is nothing to save.
    if (app.state.workflow.nodes.some((node) => node.id === id)) await app.edit([{ op: "updateNode", id, patch }]);
  }

  function change(node: WorkflowNode, key: string | null, value: string | number | boolean, now = false): void {
    if (pendingFor !== node.id) void flush();
    pendingFor = node.id;
    if (key === null) pendingTitle = String(value);
    else pendingConfig[key] = value;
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
      return { element: wrap(input), show: (value) => { if (document.activeElement !== input) input.value = String(value); } };
    }

    if (!isCode(field)) {
      const input = el("input", { class: "in", id, type: "text", placeholder: field.placeholder, autocomplete: "off", spellcheck: "false" });
      input.addEventListener("input", () => change(node, field.key, input.value));
      return { element: wrap(input), show: (value) => { if (document.activeElement !== input) input.value = String(value); } };
    }

    // A templated setting: a text area, the problem with what it says, and the names it can read.
    const area = el("textarea", { class: `in${field.type === "template" ? "" : " code"}`, id, placeholder: field.placeholder, spellcheck: field.type === "template" ? "true" : "false", autocapitalize: "off" });
    const problem = el("div", { class: "problem", role: "status", hidden: true });
    const check = () => {
      const found = problemIn(field, area.value, known);
      problem.textContent = found ?? "";
      problem.hidden = !found;
      area.classList.toggle("bad", !!found);
      fitRows(area);
    };
    area.addEventListener("input", () => {
      check();
      change(node, field.key, area.value);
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
          change(node, field.key, area.value);
        });
        return chip;
      }),
    ]);
    return {
      element: wrap(area, [problem, chips]),
      show: (value) => {
        if (document.activeElement !== area) area.value = String(value);
        check();
      },
    };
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
      await flush();
      const result = await app.edit([{ op: "updateNode", id: current.id, patch: { id: next } }]);
      if (result) app.select({ type: "node", id: next });
      else name.value = current.id;
    });
    const nameHelp = isTrigger(node.kind)
      ? "Steps read this trigger's output as {{trigger}}."
      : `Later steps read this step's output as {{${node.id}}}.`;
    controls.set("#name", {
      element: el("div", { class: "field" }, [el("label", { for: "f-name", text: "Name" }), name, nameProblem, el("div", { class: "help", text: nameHelp })]),
      show: (value) => { if (document.activeElement !== name) name.value = String(value); },
    });

    for (const field of visibleFields(node)) controls.set(field.key, fieldControl(node, field, known, insertable));

    const parts: (HTMLElement | null | false)[] = [
      controls.get("#title")!.element,
      ...visibleFields(node).map((field) => controls.get(field.key)!.element),
    ];

    if (node.kind === "schedule") {
      const registered = app.state.surroundings.schedules[node.id];
      const text = !registered
        ? "Not registered yet. Registering makes a hook in this gadget's Connections tab, which you then turn on."
        : registered.current
          ? "Registered. Turn its hook on in the Connections tab, under Hooks, if you have not yet."
          : "The schedule changed since it was registered. Register it again, then delete the earlier hook in the Connections tab.";
      const button = el("button", { class: "btn", type: "button", text: registered ? "Register again" : "Register schedule" });
      button.addEventListener("click", async () => {
        button.disabled = true;
        await flush();
        const done = await app.attempt(() => app.gadget.registerSchedule(node.id));
        button.disabled = false;
        if (done) app.toast("Registered. Turn the hook on in the Connections tab, under Hooks.");
      });
      parts.push(el("div", { class: `note${registered?.current ? "" : " warn"}`, text }), el("div", { class: "row" }, [button]));
    }
    if (node.kind === "event") {
      parts.push(el("div", { class: "note", text: `Ask the agent to connect this trigger, for example: “Start the ${node.id} trigger of this workflow when a new email arrives.” Each event becomes a run, and its data is {{trigger}}.` }));
    }
    if (node.kind === "manual") {
      const run = el("button", { class: "btn primary", type: "button", html: icon(UI_ICONS.play) });
      run.append("Run with this input");
      run.addEventListener("click", async () => {
        await flush();
        app.startRun(node.id);
      });
      parts.push(el("div", { class: "row" }, [run]));
    }

    parts.push(el("div", { class: "help", text: `Output: ${spec.output}` }), controls.get("#name")!.element);

    if (!isTrigger(node.kind)) {
      const box = el("input", { type: "checkbox", id: "f-continue" });
      box.addEventListener("change", () => void app.edit([{ op: "updateNode", id: node.id, patch: { continueOnError: box.checked } }]));
      controls.set("#continue", {
        element: el("div", { class: "field" }, [
          el("label", { class: "check", for: "f-continue" }, [box, "Carry on if this step fails"]),
          el("div", { class: "help", text: "The run goes on, and this step's output is { error }." }),
        ]),
        show: (value) => { box.checked = value === true; },
      });
      parts.push(controls.get("#continue")!.element);
    }

    body.replaceChildren(...parts.filter((part): part is HTMLElement => !!part));

    const duplicate = el("button", { class: "btn grow", type: "button", html: icon(UI_ICONS.copy) });
    duplicate.append("Duplicate");
    duplicate.addEventListener("click", async () => {
      await flush();
      const source = selectedNode(app.state);
      if (!source) return;
      const result = await app.edit([{
        op: "addNode",
        node: { kind: source.kind, title: source.title, config: source.config, continueOnError: source.continueOnError, x: source.x + 32, y: source.y + nodeSize(source).h + 24 },
      }]);
      if (result?.created[0]) app.select({ type: "node", id: result.created[0] });
    });
    const remove = el("button", { class: "btn grow danger", type: "button", html: icon(UI_ICONS.trash) });
    remove.append("Delete");
    remove.addEventListener("click", () => app.removeSelection());
    foot.replaceChildren(duplicate, remove);
    foot.hidden = false;
  }

  function refreshEditor(node: WorkflowNode): void {
    // A setting changed here and not yet saved is newer than what the server last sent.
    const mine = pendingFor === node.id;
    controls.get("#title")?.show(mine && pendingTitle !== undefined ? pendingTitle : node.title);
    controls.get("#name")?.show(node.id);
    controls.get("#continue")?.show(node.continueOnError === true);
    for (const field of visibleFields(node)) {
      controls.get(field.key)?.show(mine && field.key in pendingConfig ? pendingConfig[field.key] : node.config[field.key]);
    }
  }

  /* ── A step in a run ──────────────────────────────────────────────────── */

  function buildRunStep(node: WorkflowNode, run: Run, step: StepState | undefined): void {
    const parts: (HTMLElement | null)[] = [];
    if (!step) {
      parts.push(el("div", { class: "note", text: "This run has not reached this step." }));
    } else {
      const took = step.startedAt !== undefined && step.finishedAt !== undefined ? duration(step.finishedAt - step.startedAt) : "";
      parts.push(el("div", { class: "row" }, [
        el("span", { class: `pill s-${step.status}`, text: step.status === "succeeded" ? "Done" : step.status[0].toUpperCase() + step.status.slice(1) }),
        took && el("span", { class: "help", text: took }),
        step.continued && el("span", { class: "help", text: "The run carried on." }),
      ]));
      if (step.error) parts.push(el("div", { class: "note bad", text: step.error }));

      if (step.status === "waiting" && step.wait?.kind === "approval") {
        const comment = el("textarea", { class: "in", rows: "2", placeholder: "Add a comment (optional)", "aria-label": "Comment" });
        const decide = (approved: boolean) => async () => {
          approve.disabled = reject.disabled = true;
          await app.attempt(() => app.gadget.decide(run.id, node.id, { approved, comment: comment.value }));
        };
        const approve = el("button", { class: "btn primary grow", type: "button", text: "Approve", onclick: decide(true) });
        const reject = el("button", { class: "btn grow", type: "button", text: "Reject", onclick: decide(false) });
        parts.push(el("div", { class: "note warn", text: step.wait.message }), comment, el("div", { class: "row" }, [approve, reject]));
      }
      if (step.status === "waiting" && step.wait?.kind === "agent") {
        const token = step.wait.chatToken;
        const open = token ? el("button", { class: "btn", type: "button", html: icon(UI_ICONS.chat) }) : null;
        open?.append("Open the agent's chat");
        open?.addEventListener("click", () => void app.attempt(() => app.host.openAgentChat(token!)));
        parts.push(el("div", { class: "note warn", text: "An agent is working on this step. The run carries on when it reports its result." }), open && el("div", { class: "row" }, [open]));
      }

      if (step.input !== undefined) parts.push(el("div", { class: "field" }, [el("div", { class: "label", text: "Input" }), el("pre", { class: "pre", text: step.input })]));
      const whole = app.state.runDetail?.id === run.id ? app.state.runDetail.outputs[node.id] : undefined;
      const output = whole !== undefined ? pretty(whole) : step.output;
      if (output !== undefined) parts.push(el("div", { class: "field" }, [el("div", { class: "label", text: "Output" }), el("pre", { class: "pre", text: output })]));
    }
    body.replaceChildren(...parts.filter((part): part is HTMLElement => !!part));

    const edit = el("button", { class: "btn grow", type: "button", text: "Edit this step" });
    edit.addEventListener("click", () => app.viewRun(null));
    foot.replaceChildren(edit);
    foot.hidden = false;
  }

  /* ── Drawing ──────────────────────────────────────────────────────────── */

  function render(): void {
    const { state } = app;
    const node = selectedNode(state);
    if (state.panel !== "step" || !node) {
      element.hidden = true;
      shape = "";
      void flush();
      return;
    }
    element.hidden = false;
    const spec = kindSpec(node.kind);
    const run = viewedRun(state);
    const step = run?.steps[node.id];
    const whole = run && state.runDetail?.id === run.id ? state.runDetail.outputs[node.id] : undefined;
    // Everything a rebuild would draw differently. A value typed in is not among them: that is
    // put into the control it belongs to.
    const next = run
      ? JSON.stringify(["run", run.id, node.id, step ?? null, whole !== undefined])
      : JSON.stringify([
        "edit",
        node.id,
        node.kind,
        visibleFields(node).map((field) => field.key),
        state.surroundings,
        state.workflow.nodes.map((each) => each.id),
        upstreamOf(state.workflow, node.id),
      ]);
    if (next !== shape) {
      if (pendingFor !== node.id) void flush();
      shape = next;
      const close = el("button", { class: "tb", type: "button", title: "Close", "aria-label": "Close", html: icon(UI_ICONS.close), onclick: () => app.openPanel("none") });
      head.replaceChildren(
        el("span", { class: `node-icon`, html: icon(KIND_ICONS[node.kind]), style: { color: `var(--k-${spec.group})`, background: `color-mix(in srgb, var(--k-${spec.group}) 14%, transparent)` } }),
        el("div", { class: "panel-title", text: run ? node.title : spec.label }),
        close,
      );
      if (run) buildRunStep(node, run, step);
      else buildEditor(node);
    }
    if (!run) refreshEditor(node);
  }

  return { element, render, flush };
}
