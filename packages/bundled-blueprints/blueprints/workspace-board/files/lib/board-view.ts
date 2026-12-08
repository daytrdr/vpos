// The board itself: a column per state with its cards, drawn from `App.state` and redrawn in place
// (each column and card element is kept by id, so focus and an open composer survive a redraw).
//
// Cards move by dragging (mouse or pen), by keyboard (Alt+arrows on a focused card), or from the
// card's menu (its ⋯ button, the context menu, or M): to another state, up, down, top or bottom.
// Columns move by dragging their header or from the column menu. Each move is one `moveCard` or
// `moveState` op whose position is the neighbouring card the person saw, so a move made while
// someone else reorders the column still lands next to that card.
//
// A column or card this page added is shown at once, but until the server has said which id it
// gave, it has only a stand-in (`isUnsaved`) and nothing can be done with it: it is drawn as
// saving, offers no menu, takes no drop, and is never a move's target or anchor.

import { el, icon, promptInline } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, type MenuEntry, closeMenu, dueStatus, formatDue, iconButton, labelChip, personAvatar, showMenu } from "./app.ts";
import { ICONS } from "./icons.ts";
import { columnOf, isUnsaved, matches } from "./model.ts";
import { CATEGORY_NAMES } from "./palette.ts";
import type { BoardOp, BoardState, Card, Category, Position } from "./protocol.ts";

/** The board view: its element, and `render` to redraw it from the state. */
export interface BoardView {
  root: HTMLElement;
  render(): void;
  /** Focus a card's element, if it is shown. */
  focusCard(id: string): void;
  /** End a drag in progress, if any (the page is going away). */
  stop(): void;
}

interface ColumnParts {
  root: HTMLElement;
  head: HTMLElement;
  dot: HTMLElement;
  name: HTMLElement;
  count: HTMLElement;
  list: HTMLElement;
  quick: HTMLElement;
  empty: HTMLElement;
}

/** Whether the board's filter is narrowing it. */
export function filtering(app: App): boolean {
  const { filter } = app.state;
  return !!filter.text.trim() || filter.labels.size > 0 || filter.people.size > 0;
}

/** Whether `card` passes the board's filter (any chosen label, any chosen person, and the text). */
export function visible(app: App, card: Card): boolean {
  const { filter, meta } = app.state;
  if (filter.labels.size && !card.labels.some((id) => filter.labels.has(id))) return false;
  if (filter.people.size && !card.assignees.some((id) => filter.people.has(id))) return false;
  return !filter.text.trim() || matches(meta, card, { text: filter.text.trim(), archived: card.archived });
}

/** The cards of `stateId` the filter lets through, top first. */
export function shownIn(app: App, stateId: string): Card[] {
  const { meta, cards } = app.state;
  return columnOf(meta, stateId).flatMap((id) => {
    const card = cards.get(id);
    return card && visible(app, card) ? [card] : [];
  });
}

// The ids of the cards of `stateId` the filter lets through that the server has given ids: what a move may be placed against.
function savedIn(app: App, stateId: string): string[] {
  return shownIn(app, stateId).flatMap((each) => (isUnsaved(each.id) ? [] : [each.id]));
}

/**
 * Where to put a card so that it lands at `index` among the cards a person sees in a column
 * (`shown`, without the card itself): before the card that will follow it, or after the last.
 */
export function positionAmong(shown: readonly string[], index: number): Position {
  if (index < shown.length) return { before: shown[index] };
  if (shown.length) return { after: shown[shown.length - 1] };
  return { at: "bottom" };
}

/** The ops of each keyboard and menu move of `card`, or `null` where it cannot go. */
export function moveOps(app: App, card: Card, move: "up" | "down" | "top" | "bottom" | "left" | "right" | { state: string }): BoardOp | null {
  if (isUnsaved(card.id)) return null;
  const states = app.state.meta.states.filter((state) => !isUnsaved(state.id));
  const shown = savedIn(app, card.state);
  const at = shown.indexOf(card.id);
  const rest = shown.filter((id) => id !== card.id);
  if (move === "up") return at > 0 ? { op: "moveCard", id: card.id, before: shown[at - 1] } : null;
  if (move === "down") return at >= 0 && at < shown.length - 1 ? { op: "moveCard", id: card.id, after: shown[at + 1] } : null;
  if (move === "top") return at > 0 ? { op: "moveCard", id: card.id, at: "top" } : null;
  if (move === "bottom") return at >= 0 && at < shown.length - 1 ? { op: "moveCard", id: card.id, at: "bottom" } : null;
  let target: BoardState | undefined;
  if (move === "left" || move === "right") {
    const column = states.findIndex((state) => state.id === card.state);
    target = states[column + (move === "left" ? -1 : 1)];
  } else {
    target = states.find((state) => state.id === move.state);
  }
  if (!target || target.id === card.state) return null;
  // Into the other column at the height it had here, among what is shown there.
  const there = savedIn(app, target.id);
  return { op: "moveCard", id: card.id, state: target.id, ...positionAmong(there, Math.max(0, Math.min(rest.length ? at : 0, there.length))) };
}

export function createBoardView(app: App): BoardView {
  const root = el("div", { class: "board", role: "region", "aria-label": "Board" });
  const columns = new Map<string, ColumnParts>();
  const cardEls = new Map<string, { root: HTMLElement; sig: string }>();
  const addColumn = el("button", { class: "add-col", type: "button", html: icon(ICONS.plus) }, ["Add state"]);
  addColumn.addEventListener("click", () => void newState());
  const emptyNote = el("div", { class: "filter-note", role: "status", hidden: true });
  let composerFor: string | null = null;
  let dragging: Drag | null = null;
  let deferred = false;

  /* ── Drawing ──────────────────────────────────────────────────────────── */

  function render(): void {
    if (dragging) {
      deferred = true;
      return;
    }
    deferred = false;
    const { meta, readOnly } = app.state;
    const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".card")?.dataset.id ?? null;
    const wanted: HTMLElement[] = [];
    for (const state of meta.states) {
      const parts = columns.get(state.id) ?? makeColumn(state.id);
      columns.set(state.id, parts);
      drawColumn(parts, state);
      wanted.push(parts.root);
    }
    for (const [id, parts] of columns) {
      if (!meta.states.some((state) => state.id === id)) {
        parts.root.remove();
        columns.delete(id);
      }
    }
    if (!readOnly) wanted.push(addColumn);
    sync(root, wanted);
    for (const [id, entry] of cardEls) {
      if (!entry.root.isConnected) cardEls.delete(id);
    }
    const anyShown = meta.states.some((state) => shownIn(app, state.id).length > 0);
    emptyNote.hidden = !(filtering(app) && !anyShown);
    if (!emptyNote.hidden && !emptyNote.childNodes.length) {
      emptyNote.append(el("span", {}, ["No cards match the filter."]), el("button", { type: "button", onclick: () => clearFilter() }, ["Clear filter"]));
    }
    if (focused && document.activeElement !== cardEls.get(focused)?.root) cardEls.get(focused)?.root.focus({ preventScroll: false });
  }

  function clearFilter(): void {
    app.state.filter = { text: "", labels: new Set(), people: new Set() };
    app.refresh();
  }

  // Makes `parent`'s children exactly `wanted`, in order, moving only what is out of place.
  function sync(parent: HTMLElement, wanted: HTMLElement[]): void {
    wanted.forEach((child, index) => {
      if (parent.children[index] !== child) parent.insertBefore(child, parent.children[index] ?? null);
    });
    while (parent.children.length > wanted.length) parent.lastElementChild!.remove();
  }

  function makeColumn(stateId: string): ColumnParts {
    const dot = el("span", { class: "cat-dot", "aria-hidden": "true" });
    const name = el("span", { class: "col-name" });
    const count = el("span", { class: "col-count" });
    const head = el("div", { class: "col-head", "data-state": stateId }, [dot, name, count]);
    const list = el("div", { class: "cards", role: "list", "data-state": stateId });
    const empty = el("div", { class: "col-empty" });
    const quick = el("div", { class: "quick" });
    const columnRoot = el("section", { class: "column", "data-state": stateId }, [head, list, quick]);
    if (isUnsaved(stateId)) {
      columnRoot.classList.add("unsaved");
      columnRoot.setAttribute("aria-busy", "true");
    } else if (!app.state.readOnly) {
      head.append(iconButton("icon-btn", "Column options", ICONS.more, (event) => {
        event.stopPropagation();
        columnMenu(stateId, event.currentTarget as HTMLElement);
      }));
      head.addEventListener("pointerdown", (event) => startColumnDrag(event, stateId));
      head.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        columnMenu(stateId, { x: event.clientX, y: event.clientY });
      });
    }
    return { root: columnRoot, head, dot, name, count, list, quick, empty };
  }

  function drawColumn(parts: ColumnParts, state: BoardState): void {
    const total = columnOf(app.state.meta, state.id).length;
    const shown = shownIn(app, state.id);
    const over = state.wipLimit !== null && total > state.wipLimit;
    parts.dot.className = `cat-dot ${state.category}`;
    parts.dot.title = CATEGORY_NAMES[state.category];
    parts.name.textContent = state.name;
    parts.name.title = `${state.name} — ${CATEGORY_NAMES[state.category]}`;
    const countText = (filtering(app) ? `${shown.length} of ${total}` : String(total)) + (state.wipLimit !== null ? ` / ${state.wipLimit}` : "");
    parts.count.textContent = countText;
    parts.count.className = `col-count${over ? " over" : ""}`;
    parts.count.title = state.wipLimit !== null ? `${total} card${total === 1 ? "" : "s"}, limit ${state.wipLimit}${over ? " — over the limit" : ""}` : `${total} card${total === 1 ? "" : "s"}`;
    parts.root.classList.toggle("over", over);
    parts.root.setAttribute("aria-label", `${state.name}, ${CATEGORY_NAMES[state.category].toLowerCase()}, ${total} card${total === 1 ? "" : "s"}${state.wipLimit !== null ? `, limit ${state.wipLimit}${over ? ", over the limit" : ""}` : ""}`);
    parts.list.setAttribute("aria-label", `${state.name} cards`);

    const wanted = shown.map((card) => cardElement(card));
    if (!wanted.length) {
      const boardEmpty = app.state.cards.size === 0 && state.id === app.state.meta.states.find((each) => each.category === "todo")?.id;
      parts.empty.textContent = filtering(app) && total ? "No cards match" : boardEmpty ? "No cards yet. Add the first one below." : "No cards";
      wanted.push(parts.empty);
    }
    sync(parts.list, wanted);
    if (!app.state.readOnly) drawQuick(parts, state.id);
  }

  function cardElement(card: Card): HTMLElement {
    const { meta } = app.state;
    const labels = card.labels.flatMap((id) => meta.labels.filter((label) => label.id === id));
    const people = card.assignees.flatMap((id) => meta.people.filter((person) => person.id === id));
    const viewers = app.viewersOf(card.id);
    const done = meta.states.find((state) => state.id === card.state)?.category === "done";
    const due = dueStatus(card.due, done);
    const sig = JSON.stringify([card.title, card.due, done, !!card.description, labels, people, viewers.map((v) => [v.name, v.color]), new Date().toDateString()]);
    const cached = cardEls.get(card.id);
    if (cached && cached.sig === sig) return cached.root;
    const cardRoot = cached?.root ?? makeCard(card.id);
    cardRoot.replaceChildren();
    if (viewers.length) {
      cardRoot.append(el("div", { class: "viewers", title: `Open by ${viewers.map((v) => v.name).join(", ")}` }, viewers.slice(0, 3).map((v) => el("span", { class: "avatar", style: { background: v.color } }))));
    }
    if (labels.length) cardRoot.append(el("div", { class: "labels" }, labels.map(labelChip)));
    cardRoot.append(el("div", { class: "card-title" }, [card.title]));
    const metaRow = el("div", { class: "card-meta" });
    if (card.due) {
      metaRow.append(el("span", { class: `due ${due}`, title: `Due ${card.due}${due === "overdue" ? " — overdue" : ""}`, html: icon(due === "overdue" ? ICONS.alert : ICONS.calendar) }, [formatDue(card.due), due === "overdue" ? el("span", { class: "sr" }, [", overdue"]) : null]));
    }
    if (card.description.trim()) metaRow.append(el("span", { class: "meta-item", title: "Has a description", html: icon(ICONS.text) }));
    if (people.length) {
      metaRow.append(el("span", { class: "grow" }), el("span", { class: "people" }, people.slice(0, 4).map((person) => personAvatar(person, "sm"))));
    }
    cardRoot.append(metaRow);
    if (!app.state.readOnly && !isUnsaved(card.id)) {
      const menuButton = iconButton("icon-btn card-menu", "Card options", ICONS.more, (event) => {
        event.stopPropagation();
        cardMenu(card.id, event.currentTarget as HTMLElement);
      });
      menuButton.tabIndex = -1;
      cardRoot.append(menuButton);
    }
    const said = [
      card.title,
      labels.length ? `Labels: ${labels.map((label) => label.name).join(", ")}` : "",
      card.due ? `Due ${formatDue(card.due)}${due === "overdue" ? ", overdue" : ""}` : "",
      people.length ? `Assigned to ${people.map((person) => person.name).join(", ")}` : "",
    ].filter(Boolean).join(". ");
    cardRoot.setAttribute("aria-label", said);
    cardEls.set(card.id, { root: cardRoot, sig });
    return cardRoot;
  }

  function makeCard(id: string): HTMLElement {
    if (isUnsaved(id)) return el("div", { class: "card unsaved", role: "listitem", "data-id": id, "aria-roledescription": "card", "aria-busy": "true", title: "Saving…" });
    const cardRoot = el("div", { class: "card", role: "listitem", tabindex: "0", "data-id": id, "aria-roledescription": "card" });
    cardRoot.addEventListener("click", () => {
      if (!justDragged) app.openCard(id);
    });
    cardRoot.addEventListener("keydown", (event) => onCardKey(event, id));
    if (!app.state.readOnly) {
      cardRoot.addEventListener("pointerdown", (event) => startCardDrag(event, id));
      cardRoot.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        cardMenu(id, { x: event.clientX, y: event.clientY });
      });
    }
    return cardRoot;
  }

  /* ── Quick add ────────────────────────────────────────────────────────── */

  function drawQuick(parts: ColumnParts, stateId: string): void {
    if (isUnsaved(stateId)) {
      if (!parts.quick.querySelector(".saving")) parts.quick.replaceChildren(el("span", { class: "saving" }, ["Saving…"]));
      return;
    }
    const open = composerFor === stateId;
    if (open && parts.quick.querySelector(".composer")) return;
    if (!open && parts.quick.querySelector(".quick-add")) return;
    if (!open) {
      parts.quick.replaceChildren(el("button", { class: "quick-add", type: "button", html: icon(ICONS.plus), onclick: () => openComposer(stateId) }, ["Add card"]));
      return;
    }
    const input = el("textarea", { rows: "2", placeholder: "Card title", "aria-label": `New card in ${app.state.meta.states.find((s) => s.id === stateId)?.name ?? "this column"}` });
    const add = el("button", { class: "btn primary small", type: "button" }, ["Add"]);
    const cancel = iconButton("icon-btn", "Close", ICONS.close, () => closeComposer());
    const hint = el("span", { class: "hint" }, [filtering(app) && (app.state.filter.labels.size || app.state.filter.people.size) ? "Gets the filter's labels and people" : "Enter to add · Esc to close"]);
    // The text stays in the box, which cannot be typed in meanwhile, until the server has added
    // the cards: refused, it is still there to fix or try again.
    const submit = async () => {
      const lines = input.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 50);
      if (!lines.length || input.readOnly) return;
      const { filter } = app.state;
      const ops: BoardOp[] = lines.map((title) => ({
        op: "addCard",
        card: {
          title: title.slice(0, 300),
          state: stateId,
          ...(filter.labels.size && { labels: [...filter.labels] }),
          ...(filter.people.size && { assignees: [...filter.people] }),
        },
        at: "bottom",
      }));
      input.readOnly = true;
      add.disabled = true;
      const result = await app.edit(ops);
      input.readOnly = false;
      add.disabled = false;
      if (!result) return;
      input.value = "";
      app.announce(lines.length === 1 ? `Added "${lines[0]}".` : `Added ${lines.length} cards.`);
      requestAnimationFrame(() => columns.get(stateId)?.list.lastElementChild?.scrollIntoView({ block: "nearest" }));
    };
    add.addEventListener("click", () => {
      void submit();
      input.focus();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void submit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeComposer(true);
      }
    });
    input.addEventListener("blur", () => {
      setTimeout(() => {
        if (composerFor === stateId && !input.value.trim() && !parts.quick.contains(document.activeElement)) closeComposer();
      }, 120);
    });
    parts.quick.replaceChildren(el("div", { class: "composer" }, [input, el("div", { class: "composer-row" }, [hint, add, cancel])]));
    input.focus();
  }

  function openComposer(stateId: string): void {
    composerFor = stateId;
    render();
  }

  function closeComposer(refocus = false): void {
    const was = composerFor;
    composerFor = null;
    render();
    if (refocus && was) columns.get(was)?.quick.querySelector<HTMLElement>(".quick-add")?.focus();
  }

  /* ── Moving by keyboard and menu ──────────────────────────────────────── */

  async function move(id: string, how: Parameters<typeof moveOps>[2]): Promise<void> {
    const card = app.state.cards.get(id);
    if (!card || app.state.readOnly) return;
    const op = moveOps(app, card, how);
    if (!op) return;
    const pending = app.edit([op]);
    focusCard(id);
    const after = app.state.cards.get(id);
    if (after) {
      const state = app.state.meta.states.find((each) => each.id === after.state);
      const shown = shownIn(app, after.state).map((each) => each.id);
      app.announce(`Moved "${after.title}" to ${state?.name ?? "its column"}, position ${shown.indexOf(id) + 1} of ${shown.length}.`);
    }
    await pending;
  }

  function onCardKey(event: KeyboardEvent, id: string): void {
    if (event.target !== event.currentTarget) return;
    const card = app.state.cards.get(id);
    if (!card) return;
    const moving = event.altKey && !app.state.readOnly;
    const keys: Record<string, () => void> = {
      Enter: () => app.openCard(id),
      " ": () => app.openCard(id),
      ArrowUp: () => (moving ? void move(id, event.shiftKey ? "top" : "up") : focusNear(id, 0, -1)),
      ArrowDown: () => (moving ? void move(id, event.shiftKey ? "bottom" : "down") : focusNear(id, 0, 1)),
      ArrowLeft: () => (moving ? void move(id, "left") : focusNear(id, -1, 0)),
      ArrowRight: () => (moving ? void move(id, "right") : focusNear(id, 1, 0)),
      m: () => !app.state.readOnly && cardMenu(id, cardEls.get(id)!.root),
      ContextMenu: () => !app.state.readOnly && cardMenu(id, cardEls.get(id)!.root),
    };
    const action = keys[event.key];
    if (!action || (event.key === "m" && (event.altKey || event.ctrlKey || event.metaKey))) return;
    event.preventDefault();
    action();
  }

  // Focus the card `dy` places away in this column, or the nearest card `dx` columns away.
  function focusNear(id: string, dx: number, dy: number): void {
    const card = app.state.cards.get(id)!;
    const states = app.state.meta.states;
    const column = states.findIndex((state) => state.id === card.state);
    const shown = shownIn(app, card.state);
    const at = shown.findIndex((each) => each.id === id);
    if (dy) {
      const next = shown[at + dy];
      if (next) focusCard(next.id);
      return;
    }
    for (let c = column + dx; c >= 0 && c < states.length; c += dx) {
      const there = shownIn(app, states[c].id);
      if (there.length) {
        focusCard(there[Math.min(at, there.length - 1)].id);
        return;
      }
    }
  }

  function focusCard(id: string): void {
    const target = cardEls.get(id)?.root;
    if (target?.isConnected) {
      target.focus();
      target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  function cardMenu(id: string, anchor: HTMLElement | { x: number; y: number }): void {
    const card = app.state.cards.get(id);
    if (!card) return;
    const { states } = app.state.meta;
    const can = (how: Parameters<typeof moveOps>[2]) => moveOps(app, card, how) !== null;
    const entries: MenuEntry[] = [
      { label: "Open", icon: ICONS.text, key: "Enter", onSelect: () => app.openCard(id) },
      { separator: true },
      { title: "Move to" },
      ...states.filter((state) => !isUnsaved(state.id)).map((state): MenuEntry => ({
        label: state.name,
        checked: state.id === card.state,
        onSelect: () => {
          closeMenu();
          void move(id, { state: state.id });
        },
      })),
      { separator: true },
      { label: "Move up", icon: ICONS.up, key: "Alt+↑", disabled: !can("up"), onSelect: () => void move(id, "up") },
      { label: "Move down", icon: ICONS.down, key: "Alt+↓", disabled: !can("down"), onSelect: () => void move(id, "down") },
      { label: "Move to top", icon: ICONS.top, key: "Alt+Shift+↑", disabled: !can("top"), onSelect: () => void move(id, "top") },
      { label: "Move to bottom", icon: ICONS.bottom, key: "Alt+Shift+↓", disabled: !can("bottom"), onSelect: () => void move(id, "bottom") },
      { separator: true },
      {
        label: "Archive",
        icon: ICONS.archive,
        onSelect: () => {
          void app.edit([{ op: "archiveCard", id }]);
          app.announce(`Archived "${card.title}".`);
        },
      },
    ];
    showMenu(anchor, entries, `Options for ${card.title}`);
  }

  /* ── Columns ──────────────────────────────────────────────────────────── */

  async function newState(): Promise<void> {
    const name = (await promptInline("Name the new state", "", { placeholder: "QA, Blocked, Released…", okLabel: "Add" }))?.trim();
    if (!name) return;
    // In front of the first done state, as in progress: where most added columns go. Its menu changes either.
    const states = app.state.meta.states;
    const firstDone = states.findIndex((state) => state.category === "done");
    const result = await app.edit([{ op: "addState", state: { name: name.slice(0, 40), category: "doing" }, index: firstDone < 0 ? states.length : firstDone }]);
    if (result) app.announce(`Added the state "${name}". Its menu sets what it means for the reports.`);
  }

  function columnMenu(stateId: string, anchor: HTMLElement | { x: number; y: number }): void {
    const states = app.state.meta.states.filter((each) => !isUnsaved(each.id));
    const index = states.findIndex((state) => state.id === stateId);
    const state = states[index];
    if (!state) return;
    const holding = columnOf(app.state.meta, stateId).length;
    const setCategory = (category: Category) => () => {
      closeMenu();
      void app.edit([{ op: "updateState", id: stateId, category }]);
    };
    const entries: MenuEntry[] = [
      {
        label: "Rename…",
        onSelect: async () => {
          const name = (await promptInline("Rename the state", state.name, { okLabel: "Rename" }))?.trim();
          if (name && name !== state.name) void app.edit([{ op: "updateState", id: stateId, name: name.slice(0, 40) }]);
        },
      },
      {
        label: state.wipLimit === null ? "Set WIP limit…" : `WIP limit: ${state.wipLimit}…`,
        onSelect: async () => {
          const answer = await promptInline("Most cards this column should hold (empty for no limit)", state.wipLimit === null ? "" : String(state.wipLimit), { okLabel: "Save" });
          if (answer === null) return;
          const trimmed = answer.trim();
          const limit = trimmed === "" ? null : Number(trimmed);
          if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 999)) {
            app.toast("A WIP limit is a whole number from 1 to 999.");
            return;
          }
          void app.edit([{ op: "updateState", id: stateId, wipLimit: limit }]);
        },
      },
      { title: "Counts in reports as" },
      ...(["todo", "doing", "done"] as const).map((category): MenuEntry => ({ label: CATEGORY_NAMES[category], checked: state.category === category, onSelect: setCategory(category) })),
      { separator: true },
      { label: "Move left", icon: ICONS.left, disabled: index === 0, onSelect: () => void app.edit([{ op: "moveState", id: stateId, index: index - 1 }]) },
      { label: "Move right", icon: ICONS.right, disabled: index === states.length - 1, onSelect: () => void app.edit([{ op: "moveState", id: stateId, index: index + 1 }]) },
      { separator: true },
      {
        label: "Delete state…",
        icon: ICONS.trash,
        danger: true,
        disabled: states.length === 1,
        onSelect: () => {
          if (!holding) {
            void app.edit([{ op: "deleteState", id: stateId }]);
            app.announce(`Deleted the state "${state.name}".`);
            return;
          }
          const targets = states.filter((each) => each.id !== stateId && !isUnsaved(each.id));
          showMenu(anchor, [
            { title: `Move its ${holding} card${holding === 1 ? "" : "s"} to` },
            ...targets.map((target): MenuEntry => ({
              label: target.name,
              onSelect: () => {
                void app.edit([{ op: "deleteState", id: stateId, moveTo: target.id }]);
                app.announce(`Deleted "${state.name}" and moved its cards to ${target.name}.`);
              },
            })),
          ], `Delete ${state.name}`);
        },
      },
    ];
    showMenu(anchor, entries, `Options for ${state.name}`);
  }

  /* ── Dragging ─────────────────────────────────────────────────────────── */

  interface Drag {
    kind: "card" | "column";
    id: string;
    source: HTMLElement;
    ghost: HTMLElement | null;
    placeholder: HTMLElement;
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
    pointerId: number;
    started: boolean;
    target: string | null;
  }
  let justDragged = false;
  let autoScroll: ReturnType<typeof setInterval> | undefined;
  let lastPointer = { x: 0, y: 0 };

  function startCardDrag(event: PointerEvent, id: string): void {
    if (event.button !== 0 || event.pointerType === "touch" || (event.target as HTMLElement).closest("button")) return;
    const source = cardEls.get(id)?.root;
    if (!source) return;
    begin(event, "card", id, source, el("div", { class: "placeholder" }));
  }

  function startColumnDrag(event: PointerEvent, stateId: string): void {
    if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
    const source = columns.get(stateId)?.root;
    if (!source) return;
    begin(event, "column", stateId, source, el("div", { class: "col-placeholder" }));
  }

  function begin(event: PointerEvent, kind: Drag["kind"], id: string, source: HTMLElement, placeholder: HTMLElement): void {
    const box = source.getBoundingClientRect();
    dragging = {
      kind,
      id,
      source,
      ghost: null,
      placeholder,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - box.left,
      offsetY: event.clientY - box.top,
      pointerId: event.pointerId,
      started: false,
      target: null,
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onDragKey, true);
  }

  function lift(drag: Drag): void {
    drag.started = true;
    closeMenu();
    const box = drag.source.getBoundingClientRect();
    const ghost = drag.source.cloneNode(true) as HTMLElement;
    ghost.classList.add("ghost");
    ghost.removeAttribute("tabindex");
    ghost.setAttribute("aria-hidden", "true");
    Object.assign(ghost.style, { width: `${box.width}px`, height: drag.kind === "card" ? `${box.height}px` : `${Math.min(box.height, 420)}px`, overflow: "hidden" });
    document.body.append(ghost);
    drag.ghost = ghost;
    if (drag.kind === "card") drag.placeholder.style.height = `${box.height}px`;
    drag.source.after(drag.placeholder);
    drag.source.hidden = true;
    document.body.style.cursor = "grabbing";
    autoScroll = setInterval(scrollNearEdges, 16);
  }

  function onMove(event: PointerEvent): void {
    const drag = dragging;
    if (!drag || event.pointerId !== drag.pointerId) return;
    lastPointer = { x: event.clientX, y: event.clientY };
    if (!drag.started) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
      lift(drag);
    }
    event.preventDefault();
    Object.assign(drag.ghost!.style, { left: `${event.clientX - drag.offsetX}px`, top: `${event.clientY - drag.offsetY}px` });
    if (drag.kind === "card") placeCard(drag, event.clientX, event.clientY);
    else placeColumn(drag, event.clientX);
  }

  // The column under x (or the nearest), and the place in it nearest y.
  function placeCard(drag: Drag, x: number, y: number): void {
    let best: ColumnParts | null = null;
    let bestDistance = Infinity;
    for (const [stateId, parts] of columns) {
      if (isUnsaved(stateId)) continue;
      const box = parts.root.getBoundingClientRect();
      const distance = x < box.left ? box.left - x : x > box.right ? x - box.right : 0;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = parts;
      }
    }
    if (!best) return;
    for (const parts of columns.values()) parts.root.classList.toggle("drop", parts === best && best.root !== drag.source.closest(".column"));
    const cardsThere = [...best.list.querySelectorAll<HTMLElement>(".card")].filter((each) => each !== drag.source);
    const before = cardsThere.find((each) => {
      const box = each.getBoundingClientRect();
      return y < box.top + box.height / 2;
    });
    if (before) {
      if (drag.placeholder.nextElementSibling !== before) best.list.insertBefore(drag.placeholder, before);
    } else if (best.list.lastElementChild !== drag.placeholder) {
      best.list.append(drag.placeholder);
    }
    best.empty.remove();
    drag.target = best.list.dataset.state ?? null;
  }

  // Before the first column, in the order they are on screen, whose middle is right of x.
  function placeColumn(drag: Drag, x: number): void {
    const others = [...root.children].filter((each): each is HTMLElement => each.classList.contains("column") && each !== drag.source && each !== drag.placeholder);
    const before = others.find((each) => {
      const box = each.getBoundingClientRect();
      return x < box.left + box.width / 2;
    });
    if (before) {
      if (drag.placeholder.nextElementSibling !== before) root.insertBefore(drag.placeholder, before);
    } else if (addColumn.previousElementSibling !== drag.placeholder) {
      root.insertBefore(drag.placeholder, addColumn.isConnected ? addColumn : null);
    }
  }

  function scrollNearEdges(): void {
    const drag = dragging;
    if (!drag?.started) return;
    const box = root.getBoundingClientRect();
    const edge = 48;
    if (lastPointer.x < box.left + edge) root.scrollLeft -= 12;
    else if (lastPointer.x > box.right - edge) root.scrollLeft += 12;
    if (drag.kind === "card") {
      const list = drag.placeholder.parentElement;
      if (list) {
        const listBox = list.getBoundingClientRect();
        if (lastPointer.y < listBox.top + edge) list.scrollTop -= 10;
        else if (lastPointer.y > listBox.bottom - edge) list.scrollTop += 10;
      }
    }
  }

  function onUp(event: PointerEvent): void {
    const drag = dragging;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.started) {
      finish();
      return;
    }
    const op = dropOp(drag);
    finish();
    justDragged = true;
    setTimeout(() => (justDragged = false), 0);
    if (op) {
      void app.edit([op]);
      if (op.op === "moveCard") {
        const card = app.state.cards.get(op.id);
        const state = app.state.meta.states.find((each) => each.id === card?.state);
        if (card && state) app.announce(`Moved "${card.title}" to ${state.name}.`);
      }
    }
  }

  // What the drop means: the card between the cards the placeholder ended up between, or the
  // column at the placeholder's place among the others.
  function dropOp(drag: Drag): BoardOp | null {
    if (drag.kind === "card") {
      const card = app.state.cards.get(drag.id);
      const list = drag.placeholder.parentElement;
      const state = list?.dataset.state;
      if (!card || !state) return null;
      const ids = [...list!.children].flatMap((child) => {
        const id = (child as HTMLElement).dataset.id;
        return child === drag.placeholder ? ["\u0000here"] : id && child !== drag.source && !isUnsaved(id) ? [id] : [];
      });
      const at = ids.indexOf("\u0000here");
      const shown = ids.filter((id) => id !== "\u0000here");
      const position = positionAmong(shown, at);
      // Dropped back where it was.
      const before = savedIn(app, card.state).filter((id) => id !== card.id);
      const was = savedIn(app, card.state).indexOf(card.id);
      if (state === card.state && at === was && before.join() === shown.join()) return null;
      return { op: "moveCard", id: card.id, ...(state !== card.state && { state: state }), ...position };
    }
    // The index among the columns the server has: a stand-in is not one of them yet.
    const order = [...root.children].flatMap((child) => (child === drag.placeholder ? [drag.id] : (child as HTMLElement).classList.contains("column") && child !== drag.source && !isUnsaved((child as HTMLElement).dataset.state!) ? [(child as HTMLElement).dataset.state!] : []));
    const index = order.indexOf(drag.id);
    const current = app.state.meta.states.filter((state) => !isUnsaved(state.id)).findIndex((state) => state.id === drag.id);
    return index < 0 || index === current ? null : { op: "moveState", id: drag.id, index };
  }

  function onCancel(): void {
    finish();
  }

  function onDragKey(event: KeyboardEvent): void {
    if (event.key === "Escape" && dragging?.started) {
      event.preventDefault();
      event.stopPropagation();
      finish();
    }
  }

  function finish(): void {
    const drag = dragging;
    dragging = null;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onDragKey, true);
    clearInterval(autoScroll);
    document.body.style.cursor = "";
    if (drag?.started) {
      drag.ghost?.remove();
      drag.placeholder.remove();
      drag.source.hidden = false;
      for (const parts of columns.values()) parts.root.classList.remove("drop");
      render();
    } else if (deferred) {
      render();
    }
  }

  const wrap = el("div", { style: { display: "contents" } }, [root, emptyNote]);
  return {
    root: wrap,
    render,
    focusCard,
    stop: () => finish(),
  };
}
