// The side panels beside the board other than a card's: Board settings (states, labels, people)
// and the archive. Each redraws from the state when the board changes, keeping focus on the
// control in use, except while one of its text fields is being typed in, which it redraws after.
// Each name and WIP limit is a `FieldSaver` (saver.ts) kept by the panel across redraws: what is
// sent is compared with what the board last confirmed, never with what the field first showed,
// and a value the board refuses stays in its field, marked, until it is changed or Escape puts
// the stored one back. Something added (a state, a label, a person) appears once the board has
// it; its button says "Adding…" meanwhile, and a second press waits for it.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, type MenuEntry, closeMenu, iconButton, keeping, labelChip, personAvatar, showMenu } from "./app.ts";
import { ICONS } from "./icons.ts";
import { openModal } from "./modal.ts";
import { columnOf, stateName } from "./model.ts";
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

// An answer to a settings edit as a field's save takes it.
async function saved(app: App, ops: BoardOp[]): Promise<SaveAnswer> {
  const answer = await app.attempt(ops);
  return typeof answer === "string" ? { refused: answer } : { ok: true };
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
  const { panel, body, close, head } = frame("Board settings", onClose, opener);
  let current = tab;
  // Each field's saver, by its key, for as long as the panel is open.
  const savers = new Map<string, FieldSaver>();
  // What is being added (a state, a label, a person), until the board has it.
  const adding = new Set<"state" | "label" | "person">();
  // The new person's name, kept across redraws until the board has them, and why it was refused.
  let newPerson = "";
  let newPersonRefused = false;
  const tabs = el("div", { class: "seg", role: "tablist", "aria-label": "Settings" });
  head.insertBefore(tabs, head.lastElementChild);

  const draw = () => keeping(panel, () => {
    tabs.replaceChildren(...(["states", "labels", "people"] as const).map((key) =>
      el("button", { type: "button", role: "tab", "aria-selected": String(current === key), onclick: () => { current = key; draw(); } }, [{ states: "States", labels: "Labels", people: "People" }[key]])));
    body.replaceChildren(...(current === "states" ? states() : current === "labels" ? labels() : people()));
  });
  const render = redrawer(body, draw);

  // The saver of the field `key`, made once, following the board's `value`. A refusal is said in a
  // toast and redraws the panel, which marks the field.
  function saverFor(key: string, value: string, what: string, send: (value: string) => Promise<SaveAnswer>, prepare?: (typed: string) => Prepared): FieldSaver {
    let saver = savers.get(key);
    if (!saver) {
      saver = new FieldSaver(value, {
        prepare: prepare ?? ((typed) => (typed.trim() ? { value: typed.trim() } : { revert: true })),
        send: (next) => send(next),
        changed: () => {
          if (saver!.error !== null) app.toast(`${what} was not saved: ${saver!.error} What you typed is kept in the field.`);
          // Its box now, even while a redraw waits for focus to leave another field.
          const box = body.querySelector<HTMLInputElement>(`input[data-keep="${key}"]`);
          if (box) showSaver(box, saver!);
          render();
        },
      });
      savers.set(key, saver);
    }
    saver.follow(value);
    return saver;
  }

  // Adds something, once at a time per kind; `then` is given what the board created.
  async function add(kind: "state" | "label" | "person", ops: BoardOp[], then?: (created: string[]) => void): Promise<void> {
    if (adding.has(kind)) return;
    adding.add(kind);
    draw();
    const answer = await app.edit(ops);
    adding.delete(kind);
    render();
    if (answer) then?.(answer.created);
  }

  // Once the board has something added, its name field, to name it.
  const selectName = (key: string) => () => {
    draw();
    body.querySelector<HTMLInputElement>(`[data-keep="${key}"]`)?.select();
  };

  function states(): HTMLElement[] {
    const { meta } = app.state;
    const rows = meta.states.map((state, index) => {
      const holding = columnOf(meta, state.id).length;
      const category = el("select", { class: "field", "aria-label": `What ${state.name} means`, "data-keep": `state-category:${state.id}` });
      for (const cat of ["todo", "doing", "done"] as const) category.append(el("option", { value: cat, selected: cat === state.category }, [CATEGORY_NAMES[cat]]));
      category.addEventListener("change", () => void app.edit([{ op: "updateState", id: state.id, category: category.value as Category }]));
      const name = saverFor(`state-name:${state.id}`, state.name, `The name of ${state.name}`, (value) => saved(app, [{ op: "updateState", id: state.id, name: value }]));
      const limit = saverFor(`state-limit:${state.id}`, state.wipLimit === null ? "" : String(state.wipLimit), `The WIP limit of ${state.name}`, (value) => saved(app, [{ op: "updateState", id: state.id, wipLimit: value === "" ? null : Number(value) }]), (typed) => {
        const text = typed.trim();
        if (text === "") return { value: "" };
        const value = Number(text);
        return Number.isInteger(value) && value >= 1 && value <= 999 ? { value: String(value) } : { invalid: "A WIP limit is a whole number from 1 to 999." };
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
        savingInput(name, `state-name:${state.id}`, `Name of ${state.name}`, 40),
        category,
        savingInput(limit, `state-limit:${state.id}`, `WIP limit of ${state.name}`, 3, { class: "field narrow", type: "number", min: "1", max: "999", placeholder: "No limit" }),
        keyed(iconButton("icon-btn", `Move ${state.name} left`, ICONS.left, () => index > 0 && void app.edit([{ op: "moveState", id: state.id, index: index - 1 }])), `state-left:${state.id}`),
        keyed(iconButton("icon-btn", `Move ${state.name} right`, ICONS.right, () => index < meta.states.length - 1 && void app.edit([{ op: "moveState", id: state.id, index: index + 1 }])), `state-right:${state.id}`),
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
      const name = saverFor(`label-name:${label.id}`, label.name, `The name of ${label.name}`, (value) => saved(app, [{ op: "updateLabel", id: label.id, name: value }]));
      return el("div", { class: "row-edit" }, [
        swatch,
        savingInput(name, `label-name:${label.id}`, `Name of ${label.name}`, 40),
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
      const name = saverFor(`person-name:${person.id}`, person.name, `The name of ${person.name}`, (value) => saved(app, [{ op: "updatePerson", id: person.id, name: value }]));
      return el("div", { class: "row-edit" }, [
        personAvatar(person, "lg"),
        savingInput(name, `person-name:${person.id}`, `Name of ${person.name}`, 60),
        el("span", { class: "empty-note", style: { flex: "0 0 80px", textAlign: "right" } }, [`${assigned} open card${assigned === 1 ? "" : "s"}`]),
        keyed(iconButton("icon-btn", `Remove ${person.name}`, ICONS.trash, () => void app.edit([{ op: "removePerson", id: person.id }])), `person-remove:${person.id}`),
      ]);
    });
    const busy = adding.has("person");
    const nameBox = el("input", { class: "field", placeholder: "Name", "aria-label": "New person's name", maxlength: "60", value: newPerson, readonly: busy, "data-keep": "new-person" });
    if (newPersonRefused) nameBox.setAttribute("aria-invalid", "true");
    nameBox.addEventListener("input", () => {
      newPerson = nameBox.value;
      newPersonRefused = false;
      nameBox.removeAttribute("aria-invalid");
    });
    // The name stays in the box until the board has the person; refused, it stays, marked.
    const addPerson = async () => {
      const value = nameBox.value.trim();
      if (!value || adding.has("person")) return;
      if (app.state.meta.people.some((person) => person.name.toLowerCase() === value.toLowerCase())) {
        newPersonRefused = true;
        nameBox.setAttribute("aria-invalid", "true");
        return app.toast(`${value} is already on the board.`);
      }
      adding.add("person");
      draw();
      const answer = await app.attempt([{ op: "addPerson", person: { name: value } }]);
      adding.delete("person");
      if (typeof answer === "string") {
        app.toast(`${value} was not added: ${answer}`);
        newPersonRefused = true;
      } else {
        if (newPerson.trim() === value) newPerson = "";
        app.announce(`Added ${value}.`);
      }
      draw();
    };
    nameBox.addEventListener("keydown", (event) => event.key === "Enter" && void addPerson());
    return [
      el("p", { class: "empty-note" }, ["The people cards can be assigned to. Anyone who says who they are with the You button is added here; you can add people who have not opened the board too. Removing someone unassigns them."]),
      rows.length ? el("div", { class: "rows" }, rows) : el("p", { class: "empty-note" }, ["Nobody yet."]),
      el("div", { class: "row-edit", style: { marginTop: "12px" } }, [nameBox, el("button", { class: "btn", type: "button", html: icon(ICONS.plus), disabled: busy, "data-keep": "add-person", onclick: () => void addPerson() }, [busy ? "Adding…" : "Add person"])]),
    ];
  }

  draw();
  body.querySelector<HTMLElement>("input, select, button")?.focus();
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
      anchor.focus();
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
  search.focus();
  return { kind: "archive", render, close };
}
