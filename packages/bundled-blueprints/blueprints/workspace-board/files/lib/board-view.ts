// The board itself: a column per state with its cards, drawn from `App.state` and redrawn in place
// (each column and card element is kept by id, so focus and an open composer survive a redraw).
//
// Cards move by dragging (mouse or pen), by keyboard (Alt+arrows on a focused card), or from the
// card's menu (its ⋯ button, the context menu, or M): to another state, up, down, top or bottom.
// Columns move by dragging their header or from the column menu. Each move is one `moveCard` or
// `moveState` op that says everything the person saw: a card's move names the column it goes to
// and the neighbouring card there, a column's the neighbouring column, both by id. The board puts
// it exactly there, so a move made while someone else reorders the column still lands next to that
// card; when that neighbour has moved away or gone, the board refuses the move as stale and the
// person is told it was not moved, rather than it landing somewhere they did not choose.
//
// What this page adds (a card, a column) appears when the board has it, like anyone else's
// addition: until then it is said where it was asked for ("Adding…"). A card's drop target is the
// column under the pointer when it is released, by the layout as it is then (the board may have
// scrolled under a resting pointer): a column takes a drop anywhere from the top of the board's
// column area to the bottom, however few cards it holds, and below its last card appends. A drop
// anywhere else (a gap between columns, outside the board, a column deleted during the drag)
// moves nothing.
//
// What is typed into a column's quick add is kept in this view's state, not in the box. Adding
// takes the titles out of the box into a list of titles on their way, shown as "Adding…"; the box
// holds only what has not been sent, and nothing that arrives replaces it. An add's answer touches
// only its own titles: added, they go; refused, they go back to the front of the box. An add the
// board did not answer is neither: it stays its own item under the column, "Not confirmed", with
// Try again (the same edit, under its id) and Discard, and its titles never go back into the box,
// where Enter would send them again as a new edit. Closing the box keeps its text, and titles
// whose column someone else deleted are shown in a notice over the board, to put into another
// column or copy (an unconfirmed add of that column goes to a page notice of its own).

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, type MenuEntry, type Outcome, type Unconfirmed, ask, closeMenu, dueStatus, formatDue, iconButton, isUnconfirmed, keeping, labelChip, personAvatar, showMenu, usable } from "./app.ts";
import { ICONS } from "./icons.ts";
import { focusIn } from "./modal.ts";
import { LIMITS, columnOf, matches } from "./model.ts";
import { CATEGORY_NAMES } from "./palette.ts";
import type { BoardOp, BoardState, Card, Category, Position } from "./protocol.ts";

/** The board view: its element, and `render` to redraw it from the state. */
export interface BoardView {
  root: HTMLElement;
  render(): void;
  /** Focus a card's element, if it is shown. */
  focusCard(id: string): void;
  /** Focus a card, or when it is not shown any more, what is nearest where it was. */
  focusNear(id: string): void;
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
  /** The column's adds the board did not answer. */
  held: HTMLElement;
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

// The ids of the cards of `stateId` the filter lets through: what a move is placed against.
function idsIn(app: App, stateId: string): string[] {
  return shownIn(app, stateId).map((each) => each.id);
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
  const states = app.state.meta.states;
  const shown = idsIn(app, card.state);
  const at = shown.indexOf(card.id);
  const rest = shown.filter((id) => id !== card.id);
  const here = { op: "moveCard", id: card.id, state: card.state } as const;
  if (move === "up") return at > 0 ? { ...here, before: shown[at - 1] } : null;
  if (move === "down") return at >= 0 && at < shown.length - 1 ? { ...here, after: shown[at + 1] } : null;
  if (move === "top") return at > 0 ? { ...here, at: "top" } : null;
  if (move === "bottom") return at >= 0 && at < shown.length - 1 ? { ...here, at: "bottom" } : null;
  let target: BoardState | undefined;
  if (move === "left" || move === "right") {
    const column = states.findIndex((state) => state.id === card.state);
    target = states[column + (move === "left" ? -1 : 1)];
  } else {
    target = states.find((state) => state.id === move.state);
  }
  if (!target || target.id === card.state) return null;
  // Into the other column at the height it had here, among what is shown there.
  const there = idsIn(app, target.id);
  return { op: "moveCard", id: card.id, state: target.id, ...positionAmong(there, Math.max(0, Math.min(rest.length ? at : 0, there.length))) };
}

export function createBoardView(app: App): BoardView {
  const root = el("div", { class: "board", role: "region", "aria-label": "Board" });
  const columns = new Map<string, ColumnParts>();
  const cardEls = new Map<string, { root: HTMLElement; sig: string }>();
  const addColumn = el("button", { class: "add-col", type: "button", html: icon(ICONS.plus) }, ["Add state"]);
  addColumn.addEventListener("click", () => void newState());
  const emptyNote = el("div", { class: "filter-note", role: "status", hidden: true });
  const strandedBox = el("div", { class: "stranded-list" });
  // What is typed into each column's quick add, by state id; and the column whose box is open.
  const drafts = new Map<string, QuickDraft>();
  let composerFor: string | null = null;
  // Where each card was shown, to put focus near it once it is gone.
  const lastPlace = new Map<string, { state: string; index: number }>();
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
    // What had focus on the board, to keep it there (moving an element drops its focus) or near it.
    const active = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement : null;
    const focused = active?.closest<HTMLElement>(".card")?.dataset.id ?? null;
    const focusedColumn = active?.closest<HTMLElement>(".column")?.dataset.state ?? null;
    const columnIndex = focusedColumn === null ? -1 : meta.states.findIndex((state) => state.id === focusedColumn);
    if (composerFor !== null && !meta.states.some((state) => state.id === composerFor)) composerFor = null;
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
    for (const state of meta.states) shownIn(app, state.id).forEach((card, index) => lastPlace.set(card.id, { state: state.id, index }));
    drawStranded();
    // Only focus the redraw lost is put back: focus a part of the board took on purpose (a quick
    // add box it opened) stays where it is.
    const now = document.activeElement;
    if (!active || now === active || (now && now !== document.body)) return;
    if (usable(active)) return void focusIn(active, { preventScroll: true });
    if (focused) return focusAround(focused);
    if (focusedColumn !== null) focusColumnNear(focusedColumn, columnIndex);
  }

  function clearFilter(): void {
    app.state.filter = { text: "", labels: new Set(), people: new Set() };
    app.refresh();
    app.focusSearch();
  }

  // Focus card `id`, or the card now where it was in its column, or that column's add button, or
  // the nearest column's.
  function focusAround(id: string): void {
    if (usable(cardEls.get(id)?.root)) return focusCard(id);
    const place = lastPlace.get(id);
    const shown = place ? shownIn(app, place.state) : [];
    if (place && shown.length) return focusCard(shown[Math.min(place.index, shown.length - 1)].id);
    const index = place ? app.state.meta.states.findIndex((state) => state.id === place.state) : -1;
    focusColumnNear(place?.state ?? "", index);
  }

  // Focus column `stateId`'s first card or add button, or, when it is gone, the column now at `index`'s.
  function focusColumnNear(stateId: string, index: number): void {
    const states = app.state.meta.states;
    const state = states.find((each) => each.id === stateId) ?? states[Math.max(0, Math.min(index, states.length - 1))];
    const parts = state && columns.get(state.id);
    const first = parts?.list.querySelector<HTMLElement>(".card");
    const target = first ?? parts?.quick.querySelector<HTMLElement>("button, textarea") ?? addColumn;
    if (usable(target)) focusIn(target);
    else if (usable(root.querySelector(".card"))) focusIn(root.querySelector<HTMLElement>(".card"));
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
    const held = el("div", { class: "held-adds" });
    const columnRoot = el("section", { class: "column", "data-state": stateId }, [head, list, held, quick]);
    if (!app.state.readOnly) {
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
    return { root: columnRoot, head, dot, name, count, list, held, quick, empty };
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
    if (!app.state.readOnly) {
      drawHeld(parts, state.id);
      drawQuick(parts, state.id);
    }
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
    if (!app.state.readOnly) {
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

  // The draft of `stateId`'s quick add, made when first needed; it remembers the column's name, to
  // say which one it was once it is deleted.
  function draftOf(stateId: string): QuickDraft {
    let draft = drafts.get(stateId);
    if (!draft) drafts.set(stateId, (draft = { text: "", column: "", adding: [], held: [], note: null, bad: false }));
    draft.column = app.state.meta.states.find((state) => state.id === stateId)?.name ?? draft.column;
    return draft;
  }

  // A draft with nothing in it and nothing on its way is forgotten.
  function tidy(stateId: string): void {
    const draft = drafts.get(stateId);
    if (draft && !draft.adding.length && !draft.held.length && !draft.text.trim() && composerFor !== stateId) drafts.delete(stateId);
  }

  const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  function drawQuick(parts: ColumnParts, stateId: string): void {
    const draft = drafts.get(stateId);
    if (composerFor !== stateId) {
      const waiting = draft?.adding.reduce((sum, batch) => sum + batch.length, 0) ?? 0;
      const label = waiting ? `Add card (adding ${waiting}…)` : draft?.text.trim() ? "Add card (draft kept)" : "Add card";
      let button = parts.quick.querySelector<HTMLButtonElement>(".quick-add");
      if (!button) {
        button = el("button", { class: "quick-add", type: "button", html: icon(ICONS.plus), onclick: () => openComposer(stateId) }, [el("span", {}, [label])]);
        parts.quick.replaceChildren(button);
      }
      button.lastElementChild!.textContent = label;
      return;
    }
    const current = draftOf(stateId);
    let composer = parts.quick.querySelector<HTMLElement>(".composer");
    if (!composer) {
      const input = el("textarea", { rows: "2", placeholder: "Card title" });
      const add = el("button", { class: "btn primary small", type: "button" }, ["Add"]);
      const cancel = iconButton("icon-btn", "Close (what you typed is kept)", ICONS.close, () => closeComposer(true));
      const hint = el("span", { class: "hint" });
      const note = el("div", { class: "note", role: "status" });
      const sending = el("div", { class: "adding", role: "status" });
      input.addEventListener("input", () => {
        const kept = draftOf(stateId);
        kept.text = input.value;
        if (kept.bad) {
          kept.note = null;
          kept.bad = false;
          note.textContent = "";
        }
      });
      add.addEventListener("click", () => {
        void submit(stateId);
        focusIn(input);
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void submit(stateId);
        } else if (event.key === "Escape") {
          event.preventDefault();
          closeComposer(true);
        }
      });
      // An empty box closes when focus leaves the column's add area.
      input.addEventListener("blur", () => {
        setTimeout(() => {
          if (composerFor === stateId && !input.value.trim() && !drafts.get(stateId)?.adding.length && !parts.quick.contains(document.activeElement)) closeComposer();
        }, 120);
      });
      composer = el("div", { class: "composer" }, [sending, input, note, el("div", { class: "composer-row" }, [hint, add, cancel])]);
      parts.quick.replaceChildren(composer);
      focusIn(input);
    }
    const input = composer.querySelector("textarea")!;
    const note = composer.querySelector<HTMLElement>(".note")!;
    const sending = composer.querySelector<HTMLElement>(".adding")!;
    input.setAttribute("aria-label", `New card in ${current.column || "this column"}`);
    if (input.value !== current.text) input.value = current.text;
    const titles = current.adding.flat();
    const sig = JSON.stringify(titles);
    if (sending.dataset.sig !== sig) {
      sending.dataset.sig = sig;
      sending.replaceChildren(...(titles.length ? [
        el("div", { class: "adding-head" }, [`Adding ${titles.length === 1 ? "1 card" : `${titles.length} cards`}…`]),
        el("ul", {}, [...titles.slice(0, 5).map((title) => el("li", {}, [title])), titles.length > 5 ? el("li", {}, [`and ${titles.length - 5} more`]) : null]),
      ] : []));
    }
    sending.hidden = !titles.length;
    note.textContent = current.note ?? "";
    note.classList.toggle("bad", current.bad && !!current.note);
    composer.querySelector(".hint")!.textContent = filtering(app) && (app.state.filter.labels.size || app.state.filter.people.size) ? "Gets the filter's labels and people" : "Enter to add · Esc to close";
  }

  // Adds the box's titles, one card each, at most `QUICK_ADD_MAX` at a time. The titles sent leave
  // the box for the list on their way; the answer touches only them: added, they go; refused, they
  // go back to the front of the box, with the reason. What is typed meanwhile stays as typed.
  async function submit(stateId: string): Promise<void> {
    const draft = draftOf(stateId);
    // The box is what was typed, even where no input event said so (autofill, a script).
    const box = columns.get(stateId)?.quick.querySelector("textarea");
    if (box) draft.text = box.value;
    const titles = lines(draft.text);
    if (!titles.length) return;
    const batch = titles.slice(0, QUICK_ADD_MAX);
    // A title the board would refuse as too long is said here, by its line, and nothing is sent:
    // the page never shortens what was typed.
    const typed = draft.text.split(/\r?\n/);
    const long = typed.findIndex((line) => line.trim().length > LIMITS.title);
    if (long >= 0) {
      draft.bad = true;
      draft.note = `Line ${long + 1} is ${typed[long].trim().length} characters long; a card title takes at most ${LIMITS.title}. Shorten it, then press Enter. Nothing was added.`;
      return render();
    }
    const rest = titles.slice(QUICK_ADD_MAX);
    const { filter } = app.state;
    const ops: BoardOp[] = batch.map((title) => ({
      op: "addCard",
      card: {
        title,
        state: stateId,
        ...(filter.labels.size && { labels: [...filter.labels] }),
        ...(filter.people.size && { assignees: [...filter.people] }),
      },
      at: "bottom",
    }));
    draft.text = rest.join("\n");
    draft.adding.push(batch);
    draft.bad = false;
    draft.note = rest.length ? `${rest.length} more ${rest.length === 1 ? "title stays" : "titles stay"} here: an add takes at most ${QUICK_ADD_MAX}. Press Enter to add ${rest.length === 1 ? "it" : "them"}.` : null;
    render();
    const answer = await app.attempt(ops);
    // The draft as it is now: the column may have been deleted, its titles put elsewhere.
    const now = draftOf(stateId);
    now.adding = now.adding.filter((each) => each !== batch);
    settleAdd(stateId, batch, answer);
  }

  // What an add of `titles` to `stateId` came to: refused, the titles go back to the front of the
  // box; not answered, they are held as their own item (see `holdAdd`); added, they go.
  function settleAdd(stateId: string, titles: string[], answer: Outcome): void {
    const now = draftOf(stateId);
    if (typeof answer === "string") {
      now.text = [...titles, ...lines(now.text)].join("\n");
      now.note = `Not added: ${answer}`;
      now.bad = true;
      render();
      return;
    }
    if (isUnconfirmed(answer)) {
      holdAdd(stateId, titles, answer);
      render();
      return;
    }
    app.announce(titles.length === 1 ? `Added "${titles[0]}".` : `Added ${titles.length} cards.`);
    tidy(stateId);
    render();
    requestAnimationFrame(() => columns.get(stateId)?.list.lastElementChild?.scrollIntoView?.({ block: "nearest" }));
  }

  let heldSeq = 0;
  // An add the board did not answer, kept under its column until it is settled: by Try again, by
  // its change event or a snapshot listing it, or by Discard.
  function holdAdd(stateId: string, titles: string[], edit: Unconfirmed): void {
    const held: HeldAdd = { id: ++heldSeq, titles, edit, trying: false };
    draftOf(stateId).held.push(held);
    edit.onSettled((outcome) => {
      if (!unhold(stateId, held)) return;
      settleAdd(stateId, titles, outcome);
    });
  }

  // Takes `held` off its column's list; answers whether it was there (it was not settled already).
  function unhold(stateId: string, held: HeldAdd): boolean {
    const draft = drafts.get(stateId);
    if (!draft?.held.includes(held)) return false;
    draft.held = draft.held.filter((each) => each !== held);
    return true;
  }

  async function retryAdd(stateId: string, held: HeldAdd): Promise<void> {
    held.trying = true;
    render();
    const answer = await held.edit.retry();
    held.trying = false;
    if (!unhold(stateId, held)) return;
    settleAdd(stateId, held.titles, answer);
  }

  // The column's adds the board did not answer, each with Try again and Discard.
  function drawHeld(parts: ColumnParts, stateId: string): void {
    const list = drafts.get(stateId)?.held ?? [];
    const sig = JSON.stringify(list.map((held) => [held.id, held.trying, held.edit.unconfirmed]));
    if (parts.held.dataset.sig === sig) return;
    parts.held.dataset.sig = sig;
    keeping(parts.held, () => {
      parts.held.replaceChildren(...list.map((held) => {
        const named = held.titles.length === 1 ? `"${held.titles[0]}"` : `${held.titles.length} cards`;
        const titles = el("textarea", { readonly: true, rows: String(Math.min(held.titles.length, 4)), "aria-label": `Titles not confirmed in ${draftOf(stateId).column}` });
        titles.value = held.titles.join("\n");
        return el("div", { class: "stranded held-add", role: "group", "aria-label": `Not confirmed: ${named}` }, [
          el("strong", {}, [`Not confirmed: ${named}`]),
          el("div", {}, [held.edit.unconfirmed.charAt(0).toUpperCase() + held.edit.unconfirmed.slice(1)]),
          titles,
          el("div", { class: "row" }, [
            el("button", { class: "btn small primary", type: "button", disabled: held.trying, "data-keep": `held-retry:${held.id}`, onclick: () => void retryAdd(stateId, held) }, [held.trying ? "Trying again…" : "Try again"]),
            el("button", { class: "btn small", type: "button", disabled: held.trying, "data-keep": `held-discard:${held.id}`, onclick: () => {
              held.edit.discard();
              unhold(stateId, held);
              tidy(stateId);
              render();
            } }, ["Discard"]),
          ]),
        ]);
      }));
    }, parts.quick.querySelector<HTMLElement>("button, textarea") ?? undefined);
  }

  function openComposer(stateId: string): void {
    composerFor = stateId;
    draftOf(stateId);
    render();
  }

  // Closes the open box; what is typed in it stays for the next time it is opened.
  function closeComposer(refocus = false): void {
    const was = composerFor;
    composerFor = null;
    if (was !== null) tidy(was);
    render();
    if (refocus && was) focusIn(columns.get(was)?.quick.querySelector<HTMLElement>(".quick-add"));
  }

  // Titles typed for a column someone else deleted: listed in a notice over the board, with a way to put
  // them into another column's box, until they are put there or discarded. Titles still on their
  // way to it join them if they are refused.
  function drawStranded(): void {
    const { meta } = app.state;
    for (const [stateId, draft] of drafts) {
      if (!draft.held.length || meta.states.some((state) => state.id === stateId)) continue;
      for (const held of draft.held.splice(0)) app.hold(held.edit, held.titles.length === 1 ? `adding "${held.titles[0]}" to ${draft.column}` : `adding ${held.titles.length} cards to ${draft.column}`, held.titles.join("\n"));
      tidy(stateId);
    }
    const stranded = [...drafts].filter(([stateId, draft]) => draft.text.trim() && !meta.states.some((state) => state.id === stateId));
    const sig = JSON.stringify([stranded.map(([id, draft]) => [id, draft.text, draft.column]), meta.states.map((state) => [state.id, state.name])]);
    if (strandedBox.dataset.sig === sig) return;
    strandedBox.dataset.sig = sig;
    keeping(strandedBox, () => {
      strandedBox.replaceChildren(...stranded.map(([stateId, draft]) => {
        const count = lines(draft.text).length;
        const text = el("textarea", { readonly: true, rows: String(Math.min(count, 6)), "aria-label": `Titles not added to ${draft.column}` });
        text.value = draft.text;
        const target = el("select", { class: "field", "aria-label": "Column to put them in", "data-keep": `stranded-target:${stateId}` }, meta.states.map((state) => el("option", { value: state.id }, [state.name])));
        const put = el("button", { class: "btn small primary", type: "button", "data-keep": `stranded-put:${stateId}`, disabled: !meta.states.length, onclick: () => {
          // Into the other box, after what is typed there: what is on its way from it is not touched.
          const into = draftOf(target.value);
          into.text = into.text.trim() ? `${into.text.trimEnd()}\n${draft.text}` : draft.text;
          draft.text = "";
          tidy(stateId);
          composerFor = target.value;
          render();
          focusIn(columns.get(target.value)?.quick.querySelector("textarea"));
        } }, ["Put them there"]);
        const discard = el("button", { class: "btn small", type: "button", "data-keep": `stranded-discard:${stateId}`, onclick: () => {
          draft.text = "";
          tidy(stateId);
          render();
          focusColumnNear("", 0);
        } }, ["Discard"]);
        return el("div", { class: "stranded", role: "group", "aria-label": `Cards not added to ${draft.column}` }, [
          el("strong", {}, [`Not added: someone else deleted the column "${draft.column}".`]),
          el("div", {}, [`${count === 1 ? "This title was" : `These ${count} titles were`} not added. Put ${count === 1 ? "it" : "them"} into another column's box, or copy ${count === 1 ? "it" : "them"}.`]),
          text,
          el("div", { class: "row" }, [target, put, discard]),
        ]);
      }));
    }, undefined);
  }

  /* ── Moving by keyboard and menu ──────────────────────────────────────── */

  // Sends a move of a card or a column. Refused (its neighbour moved away or went, say), the
  // person is told it was not moved, and why.
  async function sendMove(op: BoardOp): Promise<void> {
    const what = op.op === "moveCard" ? `"${app.state.cards.get(op.id)?.title ?? "the card"}"` : op.op === "moveState" ? `the column ${app.state.meta.states.find((state) => state.id === op.id)?.name ?? ""}`.trim() : "it";
    const answer = await app.attempt([op]);
    if (isUnconfirmed(answer)) app.hold(answer, `moving ${what}`);
    else if (typeof answer === "string") app.toast(`${what.charAt(0).toUpperCase() + what.slice(1)} was not moved: ${answer}`);
  }

  async function move(id: string, how: Parameters<typeof moveOps>[2]): Promise<void> {
    const card = app.state.cards.get(id);
    if (!card || app.state.readOnly) return;
    const op = moveOps(app, card, how);
    if (!op) {
      if (typeof how === "object" && !app.state.meta.states.some((state) => state.id === how.state)) app.toast("That column was deleted: the card was not moved.");
      return;
    }
    const pending = sendMove(op);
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
      focusIn(target);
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
      ...states.map((state): MenuEntry => ({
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

  // A prompt's text that the board refused (or did not answer) after its dialog was closed: kept in
  // a notice. Refused, it can open the dialog again with it, which takes the notice away only if
  // the dialog did open (its column may be gone); not answered, it is held as its own edit.
  const lateFor = (what: string, held: string, reopen: (text: string) => boolean) => (text: string, answer: string | Unconfirmed) => {
    if (isUnconfirmed(answer)) return app.hold(answer, `${held} "${text.trim()}"`, text);
    app.notice({ message: `${what} "${text.trim()}": ${answer}`, text, action: { label: "Open again", run: () => reopen(text) } });
  };

  // Asks for the name, and waits in the dialog for the board; refused (a name already taken, say),
  // the dialog stays with the name and why.
  async function newState(initial = ""): Promise<void> {
    await ask("Name the new state", initial, { placeholder: "QA, Blocked, Released…", maxLength: LIMITS.stateName, okLabel: "Add", busy: "Adding…", fallback: () => addColumn, late: lateFor("Not added: the state", "adding the state", (text) => (void newState(text), true)) }, async (typed) => {
      const name = typed.trim();
      if (!name) return "A state needs a name.";
      // In front of the first done state, as in progress: where most added columns go. Its menu changes either.
      const states = app.state.meta.states;
      const firstDone = states.findIndex((state) => state.category === "done");
      const answer = await app.attempt([{ op: "addState", state: { name, category: "doing" }, ...(firstDone >= 0 && { before: states[firstDone].id }) }]);
      if (typeof answer === "string" || isUnconfirmed(answer)) return answer;
      app.announce(`Added the state "${name}". Its menu sets what it means for the reports.`);
      return null;
    });
  }

  // Asks for the column's new name; answers whether the dialog opened (the column is still there).
  function rename(stateId: string, initial: string): boolean {
    const state = app.state.meta.states.find((each) => each.id === stateId);
    if (!state) return false;
    void ask("Rename the state", initial, { maxLength: LIMITS.stateName, okLabel: "Rename", busy: "Saving…", fallback: () => columnFallback(stateId), late: lateFor(`Not renamed: ${state.name} to`, `renaming ${state.name} to`, (text) => rename(stateId, text)) }, async (typed) => {
      const name = typed.trim();
      if (!name) return "A state needs a name.";
      if (name === app.state.meta.states.find((each) => each.id === stateId)?.name) return null;
      const answer = await app.attempt([{ op: "updateState", id: stateId, name }]);
      return typeof answer === "string" || isUnconfirmed(answer) ? answer : null;
    });
    return true;
  }

  // Asks for the column's WIP limit; answers whether the dialog opened (the column is still there).
  function setLimit(stateId: string, initial: string): boolean {
    const state = app.state.meta.states.find((each) => each.id === stateId);
    if (!state) return false;
    void ask("Most cards this column should hold (empty for no limit)", initial, { maxLength: String(LIMITS.wipLimit).length, inputMode: "numeric", okLabel: "Save", busy: "Saving…", fallback: () => columnFallback(stateId), late: lateFor(`Not saved: the WIP limit of ${state.name},`, `setting the WIP limit of ${state.name} to`, (text) => setLimit(stateId, text)) }, async (typed) => {
      const trimmed = typed.trim();
      const limit = trimmed === "" ? null : Number(trimmed);
      if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.wipLimit)) return `A WIP limit is a whole number from 1 to ${LIMITS.wipLimit}.`;
      const answer = await app.attempt([{ op: "updateState", id: stateId, wipLimit: limit }]);
      return typeof answer === "string" || isUnconfirmed(answer) ? answer : null;
    });
    return true;
  }

  function columnMenu(stateId: string, anchor: HTMLElement | { x: number; y: number }): void {
    const states = app.state.meta.states;
    const index = states.findIndex((state) => state.id === stateId);
    const state = states[index];
    if (!state) return;
    const holding = columnOf(app.state.meta, stateId).length;
    const setCategory = (category: Category) => () => {
      closeMenu();
      void app.edit([{ op: "updateState", id: stateId, category }]);
    };
    const entries: MenuEntry[] = [
      { label: "Rename…", onSelect: () => rename(stateId, state.name) },
      { label: state.wipLimit === null ? "Set WIP limit…" : `WIP limit: ${state.wipLimit}…`, onSelect: () => setLimit(stateId, state.wipLimit === null ? "" : String(state.wipLimit)) },
      { title: "Counts in reports as" },
      ...(["todo", "doing", "done"] as const).map((category): MenuEntry => ({ label: CATEGORY_NAMES[category], checked: state.category === category, onSelect: setCategory(category) })),
      { separator: true },
      { label: "Move left", icon: ICONS.left, disabled: index === 0, onSelect: () => void sendMove({ op: "moveState", id: stateId, before: states[index - 1].id }) },
      { label: "Move right", icon: ICONS.right, disabled: index === states.length - 1, onSelect: () => void sendMove({ op: "moveState", id: stateId, after: states[index + 1].id }) },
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
          const targets = states.filter((each) => each.id !== stateId);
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
    /** The pointer is over a column someone else deleted during the drag. */
    overDeleted: boolean;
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
      overDeleted: false,
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onDragKey, true);
    root.addEventListener("scroll", onScroll, true);
  }

  // The board (or a column's list) scrolled under the pointer: what is under it now is the target.
  function onScroll(): void {
    const drag = dragging;
    if (!drag?.started) return;
    if (drag.kind === "card") placeCard(drag, lastPointer.x, lastPointer.y);
    else placeColumn(drag, lastPointer.x);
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

  // A column a card can be dropped in: one still on the board.
  function droppable(stateId: string | undefined | null): boolean {
    return !!stateId && app.state.meta.states.some((state) => state.id === stateId);
  }

  // The column under the pointer, and the place in it nearest y. A column's drop area is its width
  // over the whole height of the board's column area, however few cards it holds; anywhere else (a
  // gap between columns, outside the board, a column since deleted) is no place, and a drop there
  // moves nothing. The highlighted column is always the one a release now would use.
  function placeCard(drag: Drag, x: number, y: number): void {
    let best: ColumnParts | null = null;
    drag.overDeleted = false;
    const area = root.getBoundingClientRect();
    if (y >= area.top && y <= area.bottom && x >= area.left && x <= area.right) {
      for (const [stateId, parts] of columns) {
        const box = parts.root.getBoundingClientRect();
        if (x >= box.left && x <= box.right) {
          best = droppable(stateId) ? parts : null;
          drag.overDeleted = !best;
          break;
        }
      }
    }
    if (!best) {
      drag.target = null;
      drag.placeholder.remove();
      for (const parts of columns.values()) parts.root.classList.remove("drop");
      return;
    }
    for (const parts of columns.values()) parts.root.classList.toggle("drop", parts === best);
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
    // The scroll event this fires places the drag again under the resting pointer (`onScroll`).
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
    // The target is what is under the pointer now, by the layout as it is now.
    lastPointer = { x: event.clientX, y: event.clientY };
    if (drag.kind === "card") placeCard(drag, event.clientX, event.clientY);
    else placeColumn(drag, event.clientX);
    const gone = drag.kind === "card" ? (drag.target !== null && !droppable(drag.target)) || (drag.target === null && drag.overDeleted) : !droppable(drag.id);
    const op = gone ? null : dropOp(drag);
    finish();
    justDragged = true;
    setTimeout(() => (justDragged = false), 0);
    if (gone) app.toast(drag.kind === "card" ? "That column was deleted while you dragged: the card was not moved." : "That column was deleted while you dragged it.");
    if (op) {
      void sendMove(op);
      if (op.op === "moveCard") {
        const card = app.state.cards.get(op.id);
        const state = app.state.meta.states.find((each) => each.id === card?.state);
        if (card && state) app.announce(`Moved "${card.title}" to ${state.name}.`);
      }
    }
  }

  // What the drop means, by what the person saw: the card into the column it was dropped on, next
  // to the card the placeholder ended up beside; or the column next to the column beside its
  // placeholder.
  function dropOp(drag: Drag): BoardOp | null {
    if (drag.kind === "card") {
      const card = app.state.cards.get(drag.id);
      const list = drag.placeholder.parentElement;
      const state = list?.dataset.state;
      if (!card || !state || drag.target === null || !droppable(state)) return null;
      const ids = [...list!.children].flatMap((child) => {
        const id = (child as HTMLElement).dataset.id;
        return child === drag.placeholder ? ["\u0000here"] : id && child !== drag.source ? [id] : [];
      });
      const at = ids.indexOf("\u0000here");
      const shown = ids.filter((id) => id !== "\u0000here");
      const position = positionAmong(shown, at);
      // Dropped back where it was.
      const before = idsIn(app, card.state).filter((id) => id !== card.id);
      const was = idsIn(app, card.state).indexOf(card.id);
      if (state === card.state && at === was && before.join() === shown.join()) return null;
      return { op: "moveCard", id: card.id, state, ...position };
    }
    const order = [...root.children].flatMap((child) => (child === drag.placeholder ? [drag.id] : (child as HTMLElement).classList.contains("column") && child !== drag.source ? [(child as HTMLElement).dataset.state!] : []));
    const index = order.indexOf(drag.id);
    if (index < 0 || order.length < 2) return null;
    // Dropped back where it was among the columns.
    const now = app.state.meta.states.map((state) => state.id).filter((id) => order.includes(id));
    if (now.join() === order.join()) return null;
    return index > 0 ? { op: "moveState", id: drag.id, after: order[index - 1] } : { op: "moveState", id: drag.id, before: order[1] };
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
    root.removeEventListener("scroll", onScroll, true);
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

  // Focus for a column's menu prompt once it closes, if what opened it is gone.
  function columnFallback(stateId: string): HTMLElement | null {
    return columns.get(stateId)?.head.querySelector<HTMLElement>("button") ?? addColumn;
  }

  const wrap = el("div", { style: { display: "contents" } }, [strandedBox, root, emptyNote]);
  return {
    root: wrap,
    render,
    focusCard,
    focusNear: focusAround,
    stop: () => finish(),
  };
}

/** The most titles one quick add sends at once (the rest stay in the box, to send next). */
export const QUICK_ADD_MAX = 50;

/** An add the board did not answer, kept under its column. */
interface HeldAdd {
  id: number;
  titles: string[];
  edit: Unconfirmed;
  /** Being sent again. */
  trying: boolean;
}

/** What is typed into a column's quick add, kept by the board view. */
interface QuickDraft {
  /** What is in the box: typed and not sent. */
  text: string;
  /** The column's name when last seen, to say which one it was once it is deleted. */
  column: string;
  /** The titles of each add on its way, oldest first. */
  adding: string[][];
  /** The adds the board did not answer, oldest first. */
  held: HeldAdd[];
  /** What the last add said (how many titles stay, or why it was refused). */
  note: string | null;
  bad: boolean;
}
