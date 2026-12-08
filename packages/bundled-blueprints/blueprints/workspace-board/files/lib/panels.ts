// The side panels beside the board other than a card's: Board settings (states, labels, people)
// and the archive. Each redraws from the state when the board changes, keeping focus on the
// control in use, except while one of its text fields is being typed in, which it redraws after.
// A name or limit the board refuses stays in its field, marked, until it is changed or Escape
// puts the stored one back.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, type MenuEntry, closeMenu, holdFocus, iconButton, keeping, labelChip, personAvatar, showMenu, usable } from "./app.ts";
import { ICONS } from "./icons.ts";
import { columnOf, isUnsaved, stateName } from "./model.ts";
import { CATEGORY_NAMES, LABEL_COLORS } from "./palette.ts";
import type { BoardOp, Category, LabelColor } from "./protocol.ts";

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

// A settings row for something this page added that the server has not yet given an id: shown, not editable.
function row(id: string, children: HTMLElement[]): HTMLElement {
  const out = el("div", { class: "row-edit" }, children);
  if (isUnsaved(id)) {
    out.setAttribute("aria-busy", "true");
    for (const control of out.querySelectorAll<HTMLInputElement>("input, select, button")) control.disabled = true;
  }
  return out;
}

// A modal side panel: Tab stays in it, Escape and the scrim close it, and focus goes back to `opener`.
function frame(title: string, onClose: () => void, opener: HTMLElement | null): { panel: HTMLElement; body: HTMLElement; close: () => void; head: HTMLElement } {
  const scrim = el("div", { class: "scrim" });
  const body = el("div", { class: "panel-body" });
  const head = el("div", { class: "panel-head" }, [el("h2", { id: "side-panel-title" }, [title])]);
  const panel = el("div", { class: "panel", role: "dialog", "aria-modal": "true", "aria-labelledby": "side-panel-title", tabindex: "-1" }, [head, body]);
  let closed = false;
  const release = holdFocus(panel);
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey);
    release();
    scrim.remove();
    panel.remove();
    onClose();
    if (usable(opener)) opener.focus();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !document.querySelector(".menu, .prompt-overlay")) {
      event.preventDefault();
      close();
    }
  };
  head.append(iconButton("icon-btn", "Close (Esc)", ICONS.close, close));
  scrim.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  document.body.append(scrim, panel);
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

// What was typed into a panel's fields and is not on the board yet: on its way, or refused (with why), by field key.
type Typed = Map<string, { text: string; reason: string | null }>;

// A text field, found again by `key`, that sends `commit(value)` when Enter is pressed or it loses
// focus, if it changed. `commit` answers why it was refused, or `null`. Refused, the text stays in
// the field (redrawn too), marked and with the reason in a toast, until it is changed or Escape
// puts the stored `value` back. A field emptied gets the stored value back.
function committingInput(typed: Typed, key: string, value: string, label: string, max: number, commit: (value: string) => Promise<string | null>, redraw: () => void, className = "field"): HTMLInputElement {
  const kept = typed.get(key);
  const input = el("input", { class: className, value: kept?.text ?? value, "aria-label": label, maxlength: String(max), "data-keep": key });
  const mark = (reason: string | null) => {
    if (reason === null) {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("title");
    } else {
      input.setAttribute("aria-invalid", "true");
      input.title = reason;
    }
  };
  mark(kept?.reason ?? null);
  let sending: string | null = null;
  // `again`: Enter, which sends a refused text again; leaving the field does not.
  const send = async (again = false) => {
    const next = input.value.trim();
    if (!next) {
      typed.delete(key);
      input.value = value;
      mark(null);
      return;
    }
    if (next === value) {
      typed.delete(key);
      mark(null);
      return;
    }
    if (sending === next) return;
    const was = typed.get(key);
    if (!again && was?.reason && was.text === next) return;
    sending = next;
    typed.set(key, { text: next, reason: null });
    const reason = await commit(next);
    sending = null;
    if (reason === null) {
      if (typed.get(key)?.text === next) typed.delete(key);
      return;
    }
    typed.set(key, { text: next, reason });
    mark(reason);
    redraw();
  };
  input.addEventListener("input", () => {
    if (typed.has(key)) typed.set(key, { text: input.value, reason: null });
    mark(null);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void send(true);
    } else if (event.key === "Escape" && (input.value !== value || typed.has(key))) {
      // Escape puts the stored text back (and, with nothing to put back, closes the panel).
      event.stopPropagation();
      typed.delete(key);
      input.value = value;
      mark(null);
    }
  });
  input.addEventListener("blur", () => void send());
  return input;
}

// `ops` sent, answering why they were refused (said in a toast too), or `null`.
async function refusal(app: App, what: string, ops: BoardOp[]): Promise<string | null> {
  const answer = await app.attempt(ops);
  if (typeof answer !== "string") return null;
  app.toast(`${what} was not saved: ${answer} What you typed is kept in the field.`);
  return answer;
}

/* ── Board settings ─────────────────────────────────────────────────────── */

export function openSettings(app: App, onClose: () => void, opener: HTMLElement | null, tab: "states" | "labels" | "people" = "states"): SidePanel {
  const { panel, body, close, head } = frame("Board settings", onClose, opener);
  let current = tab;
  const typed: Typed = new Map();
  // The new person's name, kept across redraws until the board has them.
  let newPerson = "";
  const tabs = el("div", { class: "seg", role: "tablist", "aria-label": "Settings" });
  head.insertBefore(tabs, head.lastElementChild);

  const draw = () => keeping(panel, () => {
    tabs.replaceChildren(...(["states", "labels", "people"] as const).map((key) =>
      el("button", { type: "button", role: "tab", "aria-selected": String(current === key), onclick: () => { current = key; draw(); } }, [{ states: "States", labels: "Labels", people: "People" }[key]])));
    body.replaceChildren(...(current === "states" ? states() : current === "labels" ? labels() : people()));
  });
  const render = redrawer(body, draw);

  function states(): HTMLElement[] {
    const { meta } = app.state;
    const rows = meta.states.map((state, index) => {
      const holding = columnOf(meta, state.id).length;
      const category = el("select", { class: "field", "aria-label": `What ${state.name} means`, "data-keep": `state-category:${state.id}` });
      for (const cat of ["todo", "doing", "done"] as const) category.append(el("option", { value: cat, selected: cat === state.category }, [CATEGORY_NAMES[cat]]));
      category.addEventListener("change", () => void app.edit([{ op: "updateState", id: state.id, category: category.value as Category }]));
      const limitKey = `state-limit:${state.id}`;
      const keptLimit = typed.get(limitKey);
      const limit = el("input", { class: "field narrow", type: "number", min: "1", max: "999", placeholder: "No limit", value: keptLimit?.text ?? (state.wipLimit === null ? "" : String(state.wipLimit)), "aria-label": `WIP limit of ${state.name}`, "data-keep": limitKey });
      if (keptLimit?.reason) limit.setAttribute("aria-invalid", "true");
      limit.addEventListener("input", () => limit.removeAttribute("aria-invalid"));
      limit.addEventListener("change", async () => {
        const text = limit.value.trim();
        const value = text === "" ? null : Number(text);
        if (value !== null && (!Number.isInteger(value) || value < 1 || value > 999)) {
          // Kept as typed, to fix.
          typed.set(limitKey, { text: limit.value, reason: "A WIP limit is a whole number from 1 to 999." });
          limit.setAttribute("aria-invalid", "true");
          app.toast("A WIP limit is a whole number from 1 to 999.");
          return;
        }
        typed.delete(limitKey);
        limit.removeAttribute("aria-invalid");
        if (value === state.wipLimit) return;
        typed.set(limitKey, { text: limit.value, reason: null });
        const reason = await refusal(app, `The WIP limit of ${state.name}`, [{ op: "updateState", id: state.id, wipLimit: value }]);
        if (reason === null) typed.delete(limitKey);
        else {
          typed.set(limitKey, { text: text, reason });
          render();
        }
      });
      const remove = keyed(iconButton("icon-btn", `Delete ${state.name}`, ICONS.trash, (event) => {
        if (meta.states.length === 1) return app.toast("A board needs at least one state.");
        if (!holding) return void app.edit([{ op: "deleteState", id: state.id }]);
        showMenu(event.currentTarget as HTMLElement, [
          { title: `Move its ${holding} card${holding === 1 ? "" : "s"} to` },
          ...meta.states.filter((each) => each.id !== state.id && !isUnsaved(each.id)).map((target): MenuEntry => ({ label: target.name, onSelect: () => void app.edit([{ op: "deleteState", id: state.id, moveTo: target.id }]) })),
        ], `Delete ${state.name}`);
      }), `state-delete:${state.id}`);
      return row(state.id, [
        committingInput(typed, `state-name:${state.id}`, state.name, `Name of ${state.name}`, 40, (name) => refusal(app, `The name of ${state.name}`, [{ op: "updateState", id: state.id, name }]), () => render()),
        category,
        limit,
        keyed(iconButton("icon-btn", `Move ${state.name} left`, ICONS.left, () => index > 0 && void app.edit([{ op: "moveState", id: state.id, index: index - 1 }])), `state-left:${state.id}`),
        keyed(iconButton("icon-btn", `Move ${state.name} right`, ICONS.right, () => index < meta.states.length - 1 && void app.edit([{ op: "moveState", id: state.id, index: index + 1 }])), `state-right:${state.id}`),
        remove,
      ]);
    });
    const add = el("button", { class: "btn", type: "button", html: icon(ICONS.plus) }, ["Add state"]);
    add.addEventListener("click", () => {
      const name = uniqueName("New state", meta.states.map((state) => state.name));
      void app.edit([{ op: "addState", state: { name, category: "doing" } }]).then(() => {
        body.querySelector<HTMLInputElement>(".row-edit:last-of-type input")?.select();
      });
    });
    return [
      el("p", { class: "empty-note" }, ["Each state is a column. What it counts as tells the reports what it means: lead time runs from a card's creation to its arrival in a Done state, cycle time from its first arrival In progress. Changing a state's meaning applies from now on; cards' past moves keep the meaning they had."]),
      el("div", { class: "row-edit empty-note", "aria-hidden": "true" }, [el("span", { style: { flex: "1 1 auto" } }, ["Name"]), el("span", { style: { flex: "0 0 118px" } }, ["Counts as"]), el("span", { style: { flex: "0 0 72px" } }, ["WIP limit"]), el("span", { style: { flex: "0 0 84px" } })]),
      el("div", { class: "rows" }, rows),
      el("div", { style: { marginTop: "12px" } }, [add]),
    ];
  }

  function labels(): HTMLElement[] {
    const { meta, cards } = app.state;
    const rows = meta.labels.map((label) => {
      const used = [...cards.values()].filter((card) => card.labels.includes(label.id)).length;
      const swatch = el("button", { class: "swatch", type: "button", title: `Colour: ${label.color}`, "aria-label": `Colour of ${label.name}: ${label.color}`, "data-keep": `label-color:${label.id}`, style: { background: `var(--lbl-${label.color}-dot)` } });
      swatch.addEventListener("click", () => colorMenu(swatch, label.color, (color) => void app.edit([{ op: "updateLabel", id: label.id, color }])));
      return row(label.id, [
        swatch,
        committingInput(typed, `label-name:${label.id}`, label.name, `Name of ${label.name}`, 40, (name) => refusal(app, `The name of ${label.name}`, [{ op: "updateLabel", id: label.id, name }]), () => render()),
        labelChip(label),
        el("span", { class: "empty-note", style: { flex: "0 0 64px", textAlign: "right" } }, [`${used} card${used === 1 ? "" : "s"}`]),
        keyed(iconButton("icon-btn", `Delete ${label.name}`, ICONS.trash, () => {
          void app.edit([{ op: "deleteLabel", id: label.id }]);
          app.announce(`Deleted the label "${label.name}"${used ? ` from ${used} card${used === 1 ? "" : "s"}` : ""}.`);
        }), `label-delete:${label.id}`),
      ]);
    });
    const add = el("button", { class: "btn", type: "button", html: icon(ICONS.plus) }, ["Add label"]);
    add.addEventListener("click", () => {
      const taken = new Set(meta.labels.map((label) => label.color));
      const color = LABEL_COLORS.find((each) => !taken.has(each.id))?.id ?? "gray";
      void app.edit([{ op: "addLabel", label: { name: uniqueName("New label", meta.labels.map((label) => label.name)), color } }]);
    });
    return [
      el("p", { class: "empty-note" }, ["Deleting a label takes it off every card. Reports can be narrowed to one label."]),
      rows.length ? el("div", { class: "rows" }, rows) : el("p", { class: "empty-note" }, ["No labels yet."]),
      el("div", { style: { marginTop: "12px" } }, [add]),
    ];
  }

  function people(): HTMLElement[] {
    const { meta, cards } = app.state;
    const rows = meta.people.map((person) => {
      const assigned = [...cards.values()].filter((card) => !card.archived && card.assignees.includes(person.id)).length;
      return row(person.id, [
        personAvatar(person, "lg"),
        committingInput(typed, `person-name:${person.id}`, person.name, `Name of ${person.name}`, 60, (name) => refusal(app, `The name of ${person.name}`, [{ op: "updatePerson", id: person.id, name }]), () => render()),
        el("span", { class: "empty-note", style: { flex: "0 0 80px", textAlign: "right" } }, [`${assigned} open card${assigned === 1 ? "" : "s"}`]),
        keyed(iconButton("icon-btn", `Remove ${person.name}`, ICONS.trash, () => void app.edit([{ op: "removePerson", id: person.id }])), `person-remove:${person.id}`),
      ]);
    });
    const name = el("input", { class: "field", placeholder: "Name", "aria-label": "New person's name", maxlength: "60", value: newPerson, "data-keep": "new-person" });
    name.addEventListener("input", () => {
      newPerson = name.value;
      name.removeAttribute("aria-invalid");
    });
    // The name stays in the box until the board has the person; refused, it stays, marked.
    const add = async () => {
      const value = name.value.trim();
      if (!value) return;
      if (meta.people.some((person) => person.name.toLowerCase() === value.toLowerCase())) {
        name.setAttribute("aria-invalid", "true");
        return app.toast(`${value} is already on the board.`);
      }
      const answer = await app.attempt([{ op: "addPerson", person: { name: value } }]);
      const box = body.querySelector<HTMLInputElement>('[data-keep="new-person"]');
      if (typeof answer === "string") {
        app.toast(`${value} was not added: ${answer}`);
        box?.setAttribute("aria-invalid", "true");
        return;
      }
      if (newPerson.trim() === value) {
        newPerson = "";
        if (box) box.value = "";
      }
      app.announce(`Added ${value}.`);
    };
    name.addEventListener("keydown", (event) => event.key === "Enter" && void add());
    return [
      el("p", { class: "empty-note" }, ["The people cards can be assigned to. Anyone who says who they are with the You button is added here; you can add people who have not opened the board too. Removing someone unassigns them."]),
      rows.length ? el("div", { class: "rows" }, rows) : el("p", { class: "empty-note" }, ["Nobody yet."]),
      el("div", { class: "row-edit", style: { marginTop: "12px" } }, [name, el("button", { class: "btn", type: "button", html: icon(ICONS.plus), onclick: () => void add() }, ["Add person"])]),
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
