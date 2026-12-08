// The side panels beside the board other than a card's: Board settings (states, labels, people)
// and the archive. Each redraws from the state when the board changes, keeping focus on the
// control in use, except while one of its text fields is being typed in, which it redraws after.
// Each name and WIP limit is a `FieldSaver` (saver.ts) kept by the page, not the panel, so that it
// outlives both the panel and its row: what is sent is compared with what the board last
// confirmed, never with what the field first showed, and a value the board refuses (or does not
// answer) stays in its field, marked, until it is changed or Escape puts the stored one back,
// whether the panel was open when the answer came or is opened again later. A field whose state,
// label or person someone else deleted can never take its text back: unsaved, the text goes to a
// notice (`strandSettings`). Something added (a state, a label, a person) appears once the board
// has it; its button says "Adding…" meanwhile, and a second press waits for it; one the board did
// not answer is held in a notice of its own, never put back in the box to be sent again as new.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, type MenuEntry, type Outcome, closeMenu, iconButton, isUnconfirmed, keeping, labelChip, personAvatar, showMenu } from "./app.ts";
import { ICONS } from "./icons.ts";
import { focusIn, openModal } from "./modal.ts";
import { LIMITS, columnOf, stateName } from "./model.ts";
import { CATEGORY_NAMES, LABEL_COLORS } from "./palette.ts";
import type { BoardOp, Category, LabelColor } from "./protocol.ts";
import { FieldSaver, type Prepared, type SaveAnswer } from "./saver.ts";

/** An open side panel. */
export interface SidePanel {
  kind: "settings" | "archive";
  render(): void;
  close(): void;
}

// `element`, found again after a redraw by `key` (see `keeping`).
function keyed<T extends HTMLElement>(element: T, key: string): T {
  element.dataset.keep = key;
  return element;
}

// A modal side panel: Tab stays in it, Escape and the scrim close it, and focus goes back to `opener`.
function frame(title: string, onClose: () => void, opener: HTMLElement | null): { panel: HTMLElement; body: HTMLElement; close: () => void; head: HTMLElement } {
  const scrim = el("div", { class: "scrim" });
  const body = el("div", { class: "panel-body" });
  const head = el("div", { class: "panel-head" }, [el("h2", { id: "side-panel-title" }, [title])]);
  const panel = el("div", { class: "panel", role: "dialog", "aria-modal": "true", "aria-labelledby": "side-panel-title", tabindex: "-1" }, [head, body]);
  head.append(iconButton("icon-btn", "Close (Esc)", ICONS.close, () => close()));
  scrim.addEventListener("click", () => close());
  document.body.append(scrim, panel);
  const modal = openModal(panel, { onEscape: () => close(), opener });
  function close(): void {
    if (!modal.open) return;
    scrim.remove();
    panel.remove();
    onClose();
    modal.close();
  }
  return { panel, body, close, head };
}

// Redraws `draw` into `body` now, or once its text field is left when one has focus.
function redrawer(body: HTMLElement, draw: () => void): () => void {
  let waiting = false;
  body.addEventListener("focusout", () => {
    if (!waiting) return;
    setTimeout(() => {
      if (waiting && !body.contains(document.activeElement)) {
        waiting = false;
        draw();
      }
    }, 0);
  });
  return () => {
    const active = document.activeElement as HTMLElement | null;
    if (active && body.contains(active) && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
      waiting = true;
      return;
    }
    draw();
  };
}

// An answer to a settings edit as a field's save takes it; one the board did not answer keeps the
// way to send it again under its id.
function answerOf(outcome: Outcome): SaveAnswer {
  if (typeof outcome === "string") return { refused: outcome };
  if (isUnconfirmed(outcome)) return { unconfirmed: outcome.unconfirmed, retry: async () => answerOf(await outcome.retry()), onSettled: (listener) => outcome.onSettled((settled) => listener(answerOf(settled))) };
  return { ok: true };
}

async function saved(app: App, ops: BoardOp[]): Promise<SaveAnswer> {
  return answerOf(await app.attempt(ops));
}

/** What Board settings keeps for the page, whether or not the panel is open. */
interface SettingsDrafts {
  /** Each field's saver by its key, with what it names and whether that is still on the board. */
  savers: Map<string, { saver: FieldSaver; what: string; exists: () => boolean }>;
  /** What is being added (a state, a label, a person), until the board has it. */
  adding: Set<"state" | "label" | "person">;
  /** The new person's name, until the board has them, and whether it was refused. */
  newPerson: string;
  newPersonRefused: boolean;
  /** The open panel's redraw, if it is open. */
  render: (() => void) | null;
}

const settingsDrafts = new WeakMap<App, SettingsDrafts>();

function settingsOf(app: App): SettingsDrafts {
  let kept = settingsDrafts.get(app);
  if (!kept) settingsDrafts.set(app, (kept = { savers: new Map(), adding: new Set(), newPerson: "", newPersonRefused: false, render: null }));
  return kept;
}

/**
 * Moves the unsaved text of each settings field whose state, label or person someone else deleted
 * into a notice, where it can be copied: it can never go back into its field. Called on every redraw.
 */
export function strandSettings(app: App): void {
  const { savers } = settingsOf(app);
  for (const [key, { saver, what, exists }] of savers) {
    if (exists()) continue;
    savers.delete(key);
    if (!saver.unsaved) continue;
    const text = saver.text;
    saver.drop();
    app.notice({ message: `${what} was not saved: someone else deleted it.`, text });
  }
}

// A text field drawn from `saver`, found again by `key`, that saves when Enter is pressed or it
// loses focus. Refused, the text stays (redrawn too), marked, with the reason as its title and in a
// toast, until it is changed or Escape puts the stored text back.
function savingInput(saver: FieldSaver, key: string, label: string, max: number, attrs: Record<string, string> = {}): HTMLInputElement {
  const input = el("input", { class: "field", value: saver.text, "aria-label": label, maxlength: String(max), "data-keep": key, ...attrs });
  showSaver(input, saver);
  input.addEventListener("input", () => {
    saver.input(input.value);
    input.removeAttribute("aria-invalid");
    input.removeAttribute("title");
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void saver.save();
    } else if (event.key === "Escape" && (saver.unsaved || input.value !== saver.text)) {
      // Escape puts the stored text back (and, with nothing to put back, closes the panel).
      event.stopPropagation();
      event.preventDefault();
      saver.revert();
      input.value = saver.text;
      input.removeAttribute("aria-invalid");
      input.removeAttribute("title");
    }
  });
  input.addEventListener("blur", () => void saver.save());
  return input;
}

// What a field's saver holds, on its box: the text (which changes only where nothing was typed
// since) and why it was refused.
function showSaver(input: HTMLInputElement, saver: FieldSaver): void {
  if (input.value !== saver.text) input.value = saver.text;
  if (saver.error !== null) {
    input.setAttribute("aria-invalid", "true");
    input.title = saver.error;
  } else {
    input.removeAttribute("aria-invalid");
    input.removeAttribute("title");
  }
}

/* ── Board settings ─────────────────────────────────────────────────────── */

export function openSettings(app: App, onClose: () => void, opener: HTMLElement | null, tab: "states" | "labels" | "people" = "states"): SidePanel {
  const kept = settingsOf(app);
  const { panel, body, close, head } = frame("Board settings", () => {
    kept.render = null;
    onClose();
  }, opener);
  let current = tab;
  const { savers, adding } = kept;
  const tabs = el("div", { class: "seg", role: "tablist", "aria-label": "Settings" });
  head.insertBefore(tabs, head.lastElementChild);

  const draw = () => keeping(panel, () => {
    tabs.replaceChildren(...(["states", "labels", "people"] as const).map((key) =>
      el("button", { type: "button", role: "tab", "aria-selected": String(current === key), onclick: () => { current = key; draw(); } }, [{ states: "States", labels: "Labels", people: "People" }[key]])));
    body.replaceChildren(...(current === "states" ? states() : current === "labels" ? labels() : people()));
  });
  const render = redrawer(body, draw);
  kept.render = render;

  // The saver of the field `key`, made once for the page, following the board's `value`. A refusal
  // (or no answer) is said in a toast and redraws the panel if it is open, which marks the field;
  // closed, the field is marked when it is opened again. `exists` says whether what it names is
  // still on the board (see `strandSettings`).
  function saverFor(key: string, value: string, what: string, exists: () => boolean, send: (value: string) => Promise<SaveAnswer>, prepare?: (typed: string) => Prepared): FieldSaver {
    let saver = savers.get(key)?.saver;
    if (!saver) {
      const made: FieldSaver = new FieldSaver(value, {
        prepare: prepare ?? ((typed) => (typed.trim() ? { value: typed.trim() } : { revert: true })),
        send: (next) => send(next),
        changed: () => {
          // Taken to a notice already (what it names was deleted).
          if (savers.get(key)?.saver !== made) return;
          if (made.held) app.toast(`${what} is not confirmed: ${made.error} What you typed is kept in the field; saving it again sends the same edit.`);
          else if (made.error !== null) app.toast(`${what} was not saved: ${made.error} What you typed is kept in the field.`);
          // Its box now, even while a redraw waits for focus to leave another field.
          const box = document.querySelector<HTMLInputElement>(`.panel input[data-keep="${key}"]`);
          if (box) showSaver(box, made);
          kept.render?.();
        },
      });
      saver = made;
      savers.set(key, { saver, what, exists });
    }
    saver.follow(value);
    return saver;
  }

  // Adds something, once at a time per kind; `then` is given what the board created, if the panel
  // is still open. Not answered, it is held in a notice (see `App.edit`).
  async function add(kind: "state" | "label" | "person", ops: BoardOp[], then?: (created: string[]) => void): Promise<void> {
    if (adding.has(kind)) return;
    adding.add(kind);
    draw();
    const answer = await app.edit(ops);
    adding.delete(kind);
    kept.render?.();
    if (answer && kept.render === render) then?.(answer.created);
  }

  // Moves a state next to the one the person saw beside it; refused (that one was deleted
  // meanwhile, say), they are told it was not moved.
  async function moveState(id: string, position: { before: string } | { after: string }): Promise<void> {
    const name = app.state.meta.states.find((state) => state.id === id)?.name ?? "the state";
    const answer = await app.attempt([{ op: "moveState", id, ...position }]);
    if (typeof answer === "string") app.toast(`${name} was not moved: ${answer}`);
    else if (isUnconfirmed(answer)) app.hold(answer, `moving the state ${name}`);
  }

  // Once the board has something added, its name field, to name it.
  const selectName = (key: string) => () => {
    draw();
    const box = body.querySelector<HTMLInputElement>(`[data-keep="${key}"]`);
    if (focusIn(box)) box!.select();
  };

  function states(): HTMLElement[] {
    const { meta } = app.state;
    const rows = meta.states.map((state, index) => {
      const holding = columnOf(meta, state.id).length;
      const category = el("select", { class: "field", "aria-label": `What ${state.name} means`, "data-keep": `state-category:${state.id}` });
      for (const cat of ["todo", "doing", "done"] as const) category.append(el("option", { value: cat, selected: cat === state.category }, [CATEGORY_NAMES[cat]]));
      category.addEventListener("change", () => void app.edit([{ op: "updateState", id: state.id, category: category.value as Category }]));
      const live = () => app.state.meta.states.some((each) => each.id === state.id);
      const name = saverFor(`state-name:${state.id}`, state.name, `The name of ${state.name}`, live, (value) => saved(app, [{ op: "updateState", id: state.id, name: value }]));
      // Its box is text, not type=number: a number box the browser cannot read gives "" (badInput),
      // which would read as "no limit"; as text, what was typed is what is checked here.
      const limit = saverFor(`state-limit:${state.id}`, state.wipLimit === null ? "" : String(state.wipLimit), `The WIP limit of ${state.name}`, live, (value) => saved(app, [{ op: "updateState", id: state.id, wipLimit: value === "" ? null : Number(value) }]), (typed) => {
        const text = typed.trim();
        if (text === "") return { value: "" };
        const value = Number(text);
        return Number.isInteger(value) && value >= 1 && value <= LIMITS.wipLimit ? { value: String(value) } : { invalid: `A WIP limit is a whole number from 1 to ${LIMITS.wipLimit}.` };
      });
      const remove = keyed(iconButton("icon-btn", `Delete ${state.name}`, ICONS.trash, (event) => {
        if (meta.states.length === 1) return app.toast("A board needs at least one state.");
        if (!holding) return void app.edit([{ op: "deleteState", id: state.id }]);
        showMenu(event.currentTarget as HTMLElement, [
          { title: `Move its ${holding} card${holding === 1 ? "" : "s"} to` },
          ...meta.states.filter((each) => each.id !== state.id).map((target): MenuEntry => ({ label: target.name, onSelect: () => void app.edit([{ op: "deleteState", id: state.id, moveTo: target.id }]) })),
        ], `Delete ${state.name}`);
      }), `state-delete:${state.id}`);
      return el("div", { class: "row-edit" }, [
        savingInput(name, `state-name:${state.id}`, `Name of ${state.name}`, LIMITS.stateName),
        category,
        savingInput(limit, `state-limit:${state.id}`, `WIP limit of ${state.name}`, String(LIMITS.wipLimit).length, { class: "field narrow", inputmode: "numeric", placeholder: "No limit" }),
        keyed(iconButton("icon-btn", `Move ${state.name} left`, ICONS.left, () => index > 0 && void moveState(state.id, { before: meta.states[index - 1].id })), `state-left:${state.id}`),
        keyed(iconButton("icon-btn", `Move ${state.name} right`, ICONS.right, () => index < meta.states.length - 1 && void moveState(state.id, { after: meta.states[index + 1].id })), `state-right:${state.id}`),
        remove,
      ]);
    });
    const addButton = el("button", { class: "btn", type: "button", html: icon(ICONS.plus), disabled: adding.has("state"), "data-keep": "add-state" }, [adding.has("state") ? "Adding…" : "Add state"]);
    addButton.addEventListener("click", () => {
      const name = uniqueName("New state", app.state.meta.states.map((state) => state.name));
      void add("state", [{ op: "addState", state: { name, category: "doing" } }], (created) => created[0] && selectName(`state-name:${created[0]}`)());
    });
    return [
      el("p", { class: "empty-note" }, ["Each state is a column. What it counts as tells the reports what it means: lead time runs from a card's creation to its arrival in a Done state, cycle time from its first arrival In progress. Changing a state's meaning applies from now on; cards' past moves keep the meaning they had."]),
      el("div", { class: "row-edit empty-note", "aria-hidden": "true" }, [el("span", { style: { flex: "1 1 auto" } }, ["Name"]), el("span", { style: { flex: "0 0 118px" } }, ["Counts as"]), el("span", { style: { flex: "0 0 72px" } }, ["WIP limit"]), el("span", { style: { flex: "0 0 84px" } })]),
      el("div", { class: "rows" }, rows),
      el("div", { style: { marginTop: "12px" } }, [addButton]),
    ];
  }

  function labels(): HTMLElement[] {
    const { meta, cards } = app.state;
    const rows = meta.labels.map((label) => {
      const used = [...cards.values()].filter((card) => card.labels.includes(label.id)).length;
      const swatch = el("button", { class: "swatch", type: "button", title: `Colour: ${label.color}`, "aria-label": `Colour of ${label.name}: ${label.color}`, "data-keep": `label-color:${label.id}`, style: { background: `var(--lbl-${label.color}-dot)` } });
      swatch.addEventListener("click", () => colorMenu(swatch, label.color, (color) => void app.edit([{ op: "updateLabel", id: label.id, color }])));
      const name = saverFor(`label-name:${label.id}`, label.name, `The name of ${label.name}`, () => app.state.meta.labels.some((each) => each.id === label.id), (value) => saved(app, [{ op: "updateLabel", id: label.id, name: value }]));
      return el("div", { class: "row-edit" }, [
        swatch,
        savingInput(name, `label-name:${label.id}`, `Name of ${label.name}`, LIMITS.labelName),
        labelChip(label),
        el("span", { class: "empty-note", style: { flex: "0 0 64px", textAlign: "right" } }, [`${used} card${used === 1 ? "" : "s"}`]),
        keyed(iconButton("icon-btn", `Delete ${label.name}`, ICONS.trash, () => {
          void app.edit([{ op: "deleteLabel", id: label.id }]);
          app.announce(`Deleted the label "${label.name}"${used ? ` from ${used} card${used === 1 ? "" : "s"}` : ""}.`);
        }), `label-delete:${label.id}`),
      ]);
    });
    const addButton = el("button", { class: "btn", type: "button", html: icon(ICONS.plus), disabled: adding.has("label"), "data-keep": "add-label" }, [adding.has("label") ? "Adding…" : "Add label"]);
    addButton.addEventListener("click", () => {
      const taken = new Set(app.state.meta.labels.map((label) => label.color));
      const color = LABEL_COLORS.find((each) => !taken.has(each.id))?.id ?? "gray";
      void add("label", [{ op: "addLabel", label: { name: uniqueName("New label", app.state.meta.labels.map((label) => label.name)), color } }], (created) => created[0] && selectName(`label-name:${created[0]}`)());
    });
    return [
      el("p", { class: "empty-note" }, ["Deleting a label takes it off every card. Reports can be narrowed to one label."]),
      rows.length ? el("div", { class: "rows" }, rows) : el("p", { class: "empty-note" }, ["No labels yet."]),
      el("div", { style: { marginTop: "12px" } }, [addButton]),
    ];
  }

  function people(): HTMLElement[] {
    const { meta, cards } = app.state;
    const rows = meta.people.map((person) => {
      const assigned = [...cards.values()].filter((card) => !card.archived && card.assignees.includes(person.id)).length;
      const name = saverFor(`person-name:${person.id}`, person.name, `The name of ${person.name}`, () => app.state.meta.people.some((each) => each.id === person.id), (value) => saved(app, [{ op: "updatePerson", id: person.id, name: value }]));
      return el("div", { class: "row-edit" }, [
        personAvatar(person, "lg"),
        savingInput(name, `person-name:${person.id}`, `Name of ${person.name}`, LIMITS.personName),
        el("span", { class: "empty-note", style: { flex: "0 0 80px", textAlign: "right" } }, [`${assigned} open card${assigned === 1 ? "" : "s"}`]),
        keyed(iconButton("icon-btn", `Remove ${person.name}`, ICONS.trash, () => void app.edit([{ op: "removePerson", id: person.id }])), `person-remove:${person.id}`),
      ]);
    });
    const busy = adding.has("person");
    const nameBox = el("input", { class: "field", placeholder: "Name", "aria-label": "New person's name", maxlength: String(LIMITS.personName), value: kept.newPerson, readonly: busy, "data-keep": "new-person" });
    if (kept.newPersonRefused) nameBox.setAttribute("aria-invalid", "true");
    nameBox.addEventListener("input", () => {
      kept.newPerson = nameBox.value;
      kept.newPersonRefused = false;
      nameBox.removeAttribute("aria-invalid");
    });
    // The name stays in the box until the board has the person; refused, it stays, marked. Not
    // answered, it leaves the box for a notice of its own, whose Try again sends the same edit.
    const addPerson = async () => {
      const value = nameBox.value.trim();
      if (!value || adding.has("person")) return;
      if (app.state.meta.people.some((person) => person.name.toLowerCase() === value.toLowerCase())) {
        kept.newPersonRefused = true;
        nameBox.setAttribute("aria-invalid", "true");
        return app.toast(`${value} is already on the board.`);
      }
      adding.add("person");
      draw();
      const answer = await app.attempt([{ op: "addPerson", person: { name: value } }]);
      adding.delete("person");
      if (typeof answer === "string") {
        app.toast(`${value} was not added: ${answer}`);
        kept.newPersonRefused = true;
      } else {
        if (kept.newPerson.trim() === value) kept.newPerson = "";
        if (isUnconfirmed(answer)) app.hold(answer, `adding ${value}`, value);
        else app.announce(`Added ${value}.`);
      }
      if (kept.render === render) draw();
    };
    nameBox.addEventListener("keydown", (event) => event.key === "Enter" && void addPerson());
    return [
      el("p", { class: "empty-note" }, ["The people cards can be assigned to. Anyone who says who they are with the You button is added here; you can add people who have not opened the board too. Removing someone unassigns them."]),
      rows.length ? el("div", { class: "rows" }, rows) : el("p", { class: "empty-note" }, ["Nobody yet."]),
      el("div", { class: "row-edit", style: { marginTop: "12px" } }, [nameBox, el("button", { class: "btn", type: "button", html: icon(ICONS.plus), disabled: busy, "data-keep": "add-person", onclick: () => void addPerson() }, [busy ? "Adding…" : "Add person"])]),
    ];
  }

  draw();
  focusIn(body.querySelector<HTMLElement>("input, select, button"));
  return { kind: "settings", render, close };
}

function uniqueName(base: string, taken: string[]): string {
  const lower = new Set(taken.map((each) => each.toLowerCase()));
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`;
    if (!lower.has(name.toLowerCase())) return name;
  }
}

/** The palette, as a menu of swatches. */
export function colorMenu(anchor: HTMLElement, current: LabelColor, pick: (color: LabelColor) => void): void {
  showMenu(anchor, LABEL_COLORS.map((color): MenuEntry => ({
    label: color.name,
    checked: color.id === current,
    swatch: el("span", { class: "swatch", style: { background: `var(--lbl-${color.id}-dot)`, width: "14px", height: "14px" } }),
    onSelect: () => {
      closeMenu();
      pick(color.id);
      focusIn(anchor);
    },
  })), "Label colour");
}

/* ── Archive ────────────────────────────────────────────────────────────── */

export function openArchive(app: App, onClose: () => void, opener: HTMLElement | null): SidePanel {
  const { body, close } = frame("Archived cards", onClose, opener);
  const search = el("input", { class: "field", type: "search", placeholder: "Search archived cards", "aria-label": "Search archived cards", style: { width: "100%", marginBottom: "8px" } });
  const list = el("div", { role: "list" });
  let confirming: string | null = null;
  search.addEventListener("input", () => draw());
  body.append(
    el("p", { class: "empty-note" }, ["Archived cards are off the board but stay in the reports: a shipped card still counts as shipped. Delete removes a card from the reports too."]),
    search,
    list,
  );

  function draw(): void {
    const { meta, cards } = app.state;
    const needle = search.value.trim().toLowerCase();
    const archived = [...cards.values()]
      .filter((card) => card.archived && (!needle || card.title.toLowerCase().includes(needle) || card.description.toLowerCase().includes(needle)))
      .sort((a, b) => (b.history[b.history.length - 1]?.at ?? 0) - (a.history[a.history.length - 1]?.at ?? 0));
    if (!archived.length) {
      list.replaceChildren(el("p", { class: "empty-note" }, [needle ? "No archived card matches." : "Nothing is archived. Archive a card from its menu to take it off the board and keep it in the reports."]));
      return;
    }
    list.replaceChildren(...archived.slice(0, 300).map((card) => {
      const when = card.history[card.history.length - 1]?.at ?? card.updatedAt;
      const actions: HTMLElement[] = confirming === card.id
        ? [
          el("button", { class: "btn small danger solid", type: "button", "data-keep": `confirm-delete:${card.id}`, onclick: () => { confirming = null; void app.edit([{ op: "deleteCard", id: card.id }] satisfies BoardOp[]); } }, ["Delete"]),
          el("button", { class: "btn small", type: "button", "data-keep": `keep:${card.id}`, onclick: () => { confirming = null; keeping(list, draw, search, `delete:${card.id}`); } }, ["Keep"]),
        ]
        : [
          el("button", { class: "btn small", type: "button", "data-keep": `open:${card.id}`, onclick: () => app.openCard(card.id) }, ["Open"]),
          el("button", { class: "btn small", type: "button", "data-keep": `restore:${card.id}`, onclick: () => void app.edit([{ op: "restoreCard", id: card.id }]) }, ["Restore"]),
          keyed(iconButton("icon-btn", `Delete ${card.title}`, ICONS.trash, () => { confirming = card.id; keeping(list, draw, search, `keep:${card.id}`); }), `delete:${card.id}`),
        ];
      return el("div", { class: "archived-row", role: "listitem" }, [
        el("div", { class: "grow" }, [
          el("div", {}, [card.title]),
          el("div", { class: "sub" }, [`${stateName(meta, card.state)}${card.shippedAt !== null ? " · shipped" : ""} · archived ${new Date(when).toLocaleDateString()}`]),
        ]),
        ...actions,
      ]);
    }));
    if (archived.length > 300) list.append(el("p", { class: "empty-note" }, [`Showing the 300 most recent of ${archived.length}. Search to find older ones.`]));
  }

  // A row gone from the list (restored, deleted, by anyone) leaves focus in the search box.
  const render = redrawer(list, () => keeping(list, draw, search));
  draw();
  focusIn(search);
  return { kind: "archive", render, close };
}
