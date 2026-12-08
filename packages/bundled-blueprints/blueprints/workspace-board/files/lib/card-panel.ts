// The card panel: everything about one card, editable, beside the board.
//
// Fields that are picked (state, labels, assignees, due date) are sent as they change. Text
// (title, description) is sent a moment after typing stops, or when the field loses focus, as a
// compare-and-set against the text it was based on: if someone else changed it meanwhile, nothing
// is overwritten and the panel asks whether to keep this text or take theirs. A field's saves go
// one after another, each based on what the one before saved. A field typed in since its last save
// was sent is edited, whatever its text (typing back the old text is an edit too); one that is not
// follows the board live.
//
// The typed text lives in a draft kept per card for as long as the page is open, not in the panel:
// text that comes back refused or in conflict after the panel closed is still there, with the
// question, when the card is opened again, and a toast says so.
//
// Nothing typed is given up but by deleting the card here. Every other way out of the panel
// (closing it, archiving the card, opening another card or a side panel) first saves what is
// unsaved, waiting for a save on its way and sending again if the text moved on since; when the
// last save is refused or in conflict, the panel stays open with the text and says why. A card
// someone else deletes leaves its typed text in the panel, to copy, until the person closes it.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, ask, avatar, formatMoment, holdFocus, iconButton, keeping, personAvatar, usable } from "./app.ts";
import { ICONS } from "./icons.ts";
import { cycleTime, formatDuration, leadTime } from "./metrics.ts";
import { categoryOf, isUnsaved, stateName } from "./model.ts";
import { CATEGORY_NAMES } from "./palette.ts";
import type { Card, Conflict, Transition } from "./protocol.ts";

/** How long after the last keystroke typed text is saved. */
export const TEXT_SAVE_MS = 700;

type TextField = "title" | "description";

const FIELD_NAMES: Record<TextField, string> = { title: "title", description: "description" };

/** A card's typed text, kept while the page is open. */
interface Draft {
  /** The text in each box, and the board's text it was based on. */
  text: Record<TextField, string>;
  base: Record<TextField, string>;
  /** How many times each box was typed in, and how many of those the board has (saved, or given up for its text). */
  typed: Record<TextField, number>;
  settled: Record<TextField, number>;
  /** A save the server answered with a conflict, with the revision whose text it reports. */
  conflicts: (Conflict & { revision: number })[];
  /** Why a field's last save was refused, until it is typed in or saved again. */
  errors: Partial<Record<TextField, string>>;
  /** Their text, taken from a conflict, shown until the page has the revision it came from. */
  taken: Partial<Record<TextField, { value: string; revision: number }>>;
  /** Each field's saves, one after another. */
  saving: Record<TextField, Promise<void>>;
  /** The open panel showing the draft, if any. */
  panel: { render(): void } | null;
  /** Typing given up (the panel closed without saving): saves still out are ignored. */
  dropped: boolean;
}

const drafts = new WeakMap<App, Map<string, Draft>>();

function draftsOf(app: App): Map<string, Draft> {
  let map = drafts.get(app);
  if (!map) drafts.set(app, (map = new Map()));
  return map;
}

/** The open card panel. */
export interface CardPanel {
  cardId: string;
  /** Redraw from the state, keeping what is being typed. */
  render(): void;
  /** Save typed text now (the page is going away). */
  flush(): Promise<void>;
  /**
   * Save what is typed, then close; resolves `true` once closed, or `false` when a save was
   * refused or is in conflict, and the panel stays open saying so.
   */
  requestClose(): Promise<boolean>;
  /** Close at once: the page is going away (typed text is sent, not waited for). */
  close(): void;
}

/**
 * Open the panel for `cardId`. `onClose` is told when it has closed, and whether it could not put
 * focus back on what had it when it opened (that is gone), so that the caller puts it somewhere.
 */
export function openCardPanel(app: App, cardId: string, onClose: (lostFocus: boolean) => void): CardPanel {
  const returnFocus = document.activeElement as HTMLElement | null;
  const scrim = el("div", { class: "scrim" });
  const title = el("textarea", { class: "title-input", rows: "1", "aria-label": "Title", maxlength: "300" });
  const description = el("textarea", { class: "field desc", placeholder: "Add a description…", "aria-label": "Description", maxlength: "10000" });
  const notice = el("div", { class: "notice", role: "alert", hidden: true });
  const props = el("div", { class: "props" });
  const facts = el("div", { class: "facts" });
  const timeline = el("ol", { class: "timeline" });
  const presence = el("div", { class: "faces", "aria-label": "Also looking at this card" });
  const foot = el("div", { class: "panel-foot" });
  const heading = el("h2", { id: "card-panel-title" }, ["Card"]);
  const panel = el("div", { class: "panel", role: "dialog", "aria-modal": "true", "aria-labelledby": "card-panel-title", tabindex: "-1" }, [
    el("div", { class: "panel-head" }, [heading, presence, iconButton("icon-btn", "Close (Esc)", ICONS.close, () => void requestClose())]),
    el("div", { class: "panel-body" }, [
      notice,
      title,
      props,
      el("div", { class: "section-title" }, ["Description"]),
      description,
      el("div", { class: "section-title" }, ["Flow"]),
      facts,
      el("div", { class: "section-title" }, ["History"]),
      timeline,
    ]),
    foot,
  ]);
  document.body.append(scrim, panel);
  scrim.addEventListener("click", () => void requestClose());

  // The draft this card's text is typed into: kept from an earlier panel, or started from the card.
  const fields: Record<TextField, HTMLTextAreaElement> = { title, description };
  const timers: Partial<Record<TextField, ReturnType<typeof setTimeout>>> = {};
  const opening = app.state.cards.get(cardId);
  const draft: Draft = draftsOf(app).get(cardId) ?? {
    text: { title: opening?.title ?? "", description: opening?.description ?? "" },
    base: { title: opening?.title ?? "", description: opening?.description ?? "" },
    typed: { title: 0, description: 0 },
    settled: { title: 0, description: 0 },
    conflicts: [],
    errors: {},
    taken: {},
    saving: { title: Promise.resolve(), description: Promise.resolve() },
    panel: null,
    dropped: false,
  };
  draftsOf(app).set(cardId, draft);
  draft.panel = { render: () => render() };
  draft.dropped = false;
  for (const field of ["title", "description"] as const) fields[field].value = draft.text[field];
  let confirmingDelete = false;
  let closed = false;
  // Set while a way out waits for saves; a second one joins it.
  let closing: Promise<boolean> | null = null;
  // Someone else deleted the card while text typed here was unsaved: the panel shows only that text.
  let gone = false;
  // The due date box, kept across redraws so that a date being typed is not lost.
  const dueInput = el("input", { class: "field", type: "date", "aria-label": "Due date" });
  dueInput.addEventListener("change", () => {
    const value = dueInput.value || null;
    if (value !== card()?.due) void app.edit([{ op: "updateCard", id: cardId, due: value }]);
  });

  const card = (): Card | undefined => app.state.cards.get(cardId);
  const dirty = (field: TextField) => draft.typed[field] !== draft.settled[field];
  // The box follows the board again from `text`, which is what the board has.
  const follow = (field: TextField, text: string) => {
    draft.base[field] = draft.text[field] = text;
    draft.settled[field] = draft.typed[field];
  };

  for (const field of ["title", "description"] as const) {
    fields[field].addEventListener("input", () => {
      draft.typed[field]++;
      draft.text[field] = fields[field].value;
      if (draft.errors[field] !== undefined) {
        delete draft.errors[field];
        drawNotice();
      }
      if (field === "title") fitTitle();
      clearTimeout(timers[field]);
      timers[field] = setTimeout(() => void save(field), TEXT_SAVE_MS);
    });
    fields[field].addEventListener("blur", () => void save(field));
  }
  title.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      title.blur();
    }
  });

  function fitTitle(): void {
    title.style.height = "auto";
    title.style.height = `${title.scrollHeight}px`;
  }

  // Saves `field` once the saves of it already out are answered, so each is based on what the one
  // before it saved. `against` is the text the server last reported, when the person chose to
  // replace it.
  function save(field: TextField, against?: string): Promise<void> {
    clearTimeout(timers[field]);
    const next = draft.saving[field].then(() => send(field, against));
    draft.saving[field] = next.catch(() => undefined);
    return next;
  }

  async function send(field: TextField, against?: string): Promise<void> {
    const current = app.state.cards.get(cardId);
    if (draft.dropped || !current || !dirty(field)) return;
    // A conflict waits for the person's answer.
    if (against === undefined && draft.conflicts.some((each) => each.field === field)) return;
    let value = draft.text[field];
    if (field === "title") {
      value = value.replace(/\s+/g, " ").trim();
      if (!value) {
        follow("title", draft.base.title);
        draft.panel?.render();
        app.toast("A card needs a title.");
        return;
      }
    }
    const was = against ?? draft.base[field];
    // What has been typed when this save goes: typing after it keeps the field edited.
    const typed = draft.typed[field];
    if (value === was) {
      follow(field, value);
      draft.conflicts = draft.conflicts.filter((each) => each.field !== field);
      settle();
      return;
    }
    const named = `Your ${FIELD_NAMES[field]} of "${current.title}"`;
    const answer = await app.attempt([{ op: "updateCard", id: cardId, [field]: value, was: { [field]: was } }]);
    if (draft.dropped) return;
    if (typeof answer === "string") {
      draft.errors[field] = answer;
      if (!draft.panel) app.toast(`${named} did not save: ${answer} It is kept: open the card to try again.`);
    } else if (answer.conflicts.length) {
      delete draft.errors[field];
      draft.conflicts = [...draft.conflicts.filter((each) => each.field !== field), ...answer.conflicts.filter((each) => each.field === field).map((each) => ({ ...each, revision: answer.revision }))];
      if (!draft.panel) app.toast(`${named} did not save: someone else changed it meanwhile. It is kept: open the card to choose.`);
    } else {
      delete draft.errors[field];
      draft.conflicts = draft.conflicts.filter((each) => each.field !== field);
      draft.base[field] = value;
      // Typed in since this save went, the field is still edited, and its next save is based on this one.
      if (draft.typed[field] === typed) follow(field, value);
    }
    settle();
  }

  // After a save is answered: redraw the open panel, or forget a closed one's draft once nothing is left in it.
  function settle(): void {
    if (draft.panel) draft.panel.render();
    else if (!dirty("title") && !dirty("description") && !draft.conflicts.length && draftsOf(app).get(cardId) === draft) draftsOf(app).delete(cardId);
  }

  function drawNotice(): void {
    const conflict = draft.conflicts[0];
    const refused = (["title", "description"] as const).find((field) => draft.errors[field] !== undefined);
    notice.hidden = !conflict && !refused && !gone;
    notice.classList.toggle("bad", gone || (!conflict && !!refused));
    if (gone) {
      notice.replaceChildren(
        el("strong", {}, ["Someone else deleted this card."]),
        el("div", {}, ["What you typed is still below, to copy; it cannot be saved to this card. Closing the panel lets it go."]),
      );
      return;
    }
    if (!conflict && refused) {
      notice.replaceChildren(
        el("strong", {}, [`Your ${FIELD_NAMES[refused]} did not save.`]),
        el("div", {}, [draft.errors[refused]!]),
        el("div", {}, ["It is still in the box: change it, or try again."]),
        el("div", { class: "row" }, [
          el("button", { class: "btn small primary", type: "button", "data-keep": "retry", onclick: () => {
            delete draft.errors[refused];
            void save(refused).then(() => !closed && render());
          } }, ["Try again"]),
        ]),
      );
      return;
    }
    if (!conflict) return;
    const label = FIELD_NAMES[conflict.field as TextField];
    notice.replaceChildren(
      el("strong", {}, [`Someone else changed the ${label} while you were editing.`]),
      el("div", {}, [`Yours is still in the box. Theirs: "${(conflict.current ?? "").slice(0, 160)}${(conflict.current ?? "").length > 160 ? "…" : ""}"`]),
      el("div", { class: "row" }, [
        el("button", { class: "btn small primary", type: "button", onclick: () => void save(conflict.field as TextField, conflict.current ?? "") }, ["Keep mine"]),
        el("button", {
          class: "btn small",
          type: "button",
          onclick: () => {
            // The server's text, which this page may not have been told of yet: shown until it has.
            const field = conflict.field as TextField;
            const theirs = conflict.current ?? "";
            follow(field, theirs);
            draft.taken[field] = { value: theirs, revision: conflict.revision };
            draft.conflicts = draft.conflicts.filter((each) => each !== conflict);
            render();
          },
        }, ["Use theirs"]),
      ]),
    );
  }

  function render(focus?: string): void {
    if (closed) return;
    const current = card();
    if (!current) {
      // Deleted by someone else: with nothing typed, there is nothing to keep.
      if (!unsaved()) {
        app.toast("That card was deleted.");
        close();
        return;
      }
      if (!gone) {
        gone = true;
        for (const field of ["title", "description"] as const) {
          clearTimeout(timers[field]);
          fields[field].readOnly = true;
        }
        heading.textContent = "Deleted card";
        draft.dropped = true;
        props.replaceChildren();
        facts.replaceChildren();
        timeline.replaceChildren();
        keeping(panel, () => {
          drawNotice();
          foot.replaceChildren(el("span", { style: { flex: "1 1 auto" } }), el("button", { class: "btn", type: "button", onclick: () => close() }, ["Close"]));
        });
      }
      return;
    }
    heading.textContent = current.archived ? "Archived card" : "Card";
    panel.setAttribute("aria-label", `Card: ${current.title}`);
    // Text follows the board unless it is being edited; a conflict waits for the person's answer;
    // their text taken from a conflict stands until the page has caught up with it.
    for (const field of ["title", "description"] as const) {
      const taken = draft.taken[field];
      if (taken && app.synced() >= taken.revision) delete draft.taken[field];
      if (!dirty(field) && !draft.conflicts.some((each) => each.field === field)) follow(field, draft.taken[field]?.value ?? current[field]);
      if (fields[field].value !== draft.text[field]) fields[field].value = draft.text[field];
    }
    fitTitle();
    keeping(panel, () => {
      drawNotice();
      drawControls(current);
    }, undefined, focus);
  }

  // Whether anything typed is not on the board yet: unsaved, refused, or in conflict.
  function unsaved(): boolean {
    return dirty("title") || dirty("description") || draft.conflicts.length > 0;
  }

  function drawControls(current: Card): void {
    const { meta } = app.state;

    const viewers = app.viewersOf(cardId);
    presence.replaceChildren(...viewers.map((viewer) => avatar(viewer.name, viewer.color, "sm")));
    presence.title = viewers.length ? `Also here: ${viewers.map((viewer) => viewer.name).join(", ")}` : "";

    // State.
    const stateSelect = el("select", { class: "field", "aria-label": "State", disabled: current.archived });
    for (const state of meta.states.filter((each) => !isUnsaved(each.id))) stateSelect.append(el("option", { value: state.id, selected: state.id === current.state }, [`${state.name} · ${CATEGORY_NAMES[state.category]}`]));
    if (!meta.states.some((state) => state.id === current.state)) stateSelect.append(el("option", { value: current.state, selected: true, disabled: true }, [stateName(meta, current.state)]));
    stateSelect.addEventListener("change", () => void app.edit([{ op: "moveCard", id: cardId, state: stateSelect.value, at: "bottom" }]));

    // Labels: every label, pressed when the card carries it.
    const labelRow = meta.labels.filter((label) => !isUnsaved(label.id)).map((label) => {
      const on = current.labels.includes(label.id);
      const chip = el("button", { class: "toggle-chip", type: "button", "aria-pressed": String(on), "data-keep": `label:${label.id}`, style: { background: `var(--lbl-${label.color}-bg)`, color: `var(--lbl-${label.color}-fg)` } }, [on ? el("span", { html: icon(ICONS.check), style: { width: "12px", display: "inline-flex" } }) : null, label.name]);
      chip.addEventListener("click", () => void app.edit([{ op: "updateCard", id: cardId, ...(on ? { removeLabels: [label.id] } : { addLabels: [label.id] }) }]));
      return chip;
    });

    // Assignees: every person, pressed when assigned; and adding someone new.
    const peopleRow = meta.people.filter((person) => !isUnsaved(person.id)).map((person) => {
      const on = current.assignees.includes(person.id);
      const chip = el("button", { class: "toggle-chip", type: "button", "aria-pressed": String(on), "data-keep": `person:${person.id}`, title: on ? `Unassign ${person.name}` : `Assign ${person.name}` }, [personAvatar(person, "sm"), person.name]);
      chip.addEventListener("click", () => void app.edit([{ op: "updateCard", id: cardId, ...(on ? { removeAssignees: [person.id] } : { addAssignees: [person.id] }) }]));
      return chip;
    });
    const addPerson = el("button", { class: "toggle-chip add", type: "button", html: icon(ICONS.plus), "data-keep": "add-person" }, ["Person"]);
    addPerson.addEventListener("click", () => void ask("Who should this card be assigned to?", "", { placeholder: "Name", okLabel: "Assign" }, async (typed, sent) => {
      const name = typed.trim();
      if (!name) return null;
      const existing = app.state.meta.people.find((person) => person.name.toLowerCase() === name.toLowerCase());
      const answer = await app.attempt(existing
        ? [{ op: "updateCard", id: cardId, addAssignees: [existing.id] }]
        : [{ op: "addPerson", person: { name: name.slice(0, 60) }, as: "new" }, { op: "updateCard", id: cardId, addAssignees: ["$new"] }], { sent });
      return typeof answer === "string" ? answer : null;
    }));

    // Due date: the box is kept, and follows the board unless it is being typed in.
    if (document.activeElement !== dueInput) dueInput.value = current.due ?? "";
    const clearDue = current.due ? iconButton("icon-btn", "Clear the due date", ICONS.close, () => {
      void app.edit([{ op: "updateCard", id: cardId, due: null }]);
      dueInput.focus();
    }) : null;

    props.replaceChildren(
      el("div", { class: "k" }, ["State"]), el("div", { class: "v" }, [stateSelect]),
      el("div", { class: "k" }, ["Labels"]), el("div", { class: "v" }, labelRow.length ? labelRow : [el("span", { class: "empty-note" }, ["No labels yet: add them in Board settings."])]),
      el("div", { class: "k" }, ["Assignees"]), el("div", { class: "v" }, [...peopleRow, addPerson]),
      el("div", { class: "k" }, ["Due"]), el("div", { class: "v" }, [dueInput, clearDue]),
    );

    // Flow facts.
    const lead = leadTime(current);
    const cycle = cycleTime(current);
    const inProgress = current.shippedAt === null && current.startedAt !== null && categoryOf(meta, current.state) === "doing" && !current.archived;
    facts.replaceChildren(
      fact("Created", formatMoment(current.createdAt)),
      fact("Started", current.startedAt === null ? "Not yet" : formatMoment(current.startedAt)),
      fact("Shipped", current.shippedAt === null ? "Not yet" : formatMoment(current.shippedAt)),
      fact("Lead time", lead === null ? "—" : formatDuration(lead)),
      fact("Cycle time", cycle !== null ? formatDuration(cycle) : current.shippedAt !== null ? "Never in progress" : "—"),
      ...(inProgress ? [fact("In progress for", formatDuration(Date.now() - current.startedAt!))] : []),
    );

    // History, newest first.
    const entries = current.history.map((entry, index) => ({ entry, previous: current.history[index - 1] })).reverse();
    timeline.replaceChildren(...entries.map(({ entry, previous }) => el("li", {}, [el("time", { datetime: new Date(entry.at).toISOString() }, [formatMoment(entry.at)]), el("span", {}, [describe(entry, previous)])])));
    if (current.trimmedUntil !== undefined) timeline.append(el("li", {}, [el("span", { class: "empty-note" }, ["Older moves were dropped: a card keeps its last 100."])]));

    // Archive, restore, delete.
    foot.replaceChildren();
    if (confirmingDelete) {
      foot.append(el("div", { class: "confirm", role: "alert" }, [
        el("span", { style: { flex: "1 1 auto" } }, ["Delete this card for everyone? It leaves the reports too. Archive keeps it in them. Text you typed and did not save goes with it."]),
        el("button", { class: "btn small danger solid", type: "button", "data-keep": "delete-confirm", onclick: () => {
          // The one way out that gives up what was typed: the person asked for the card to go.
          draft.dropped = true;
          void app.edit([{ op: "deleteCard", id: cardId }]);
          app.announce(`Deleted "${current.title}".`);
          close();
        } }, ["Delete"]),
        el("button", { class: "btn small", type: "button", "data-keep": "delete-cancel", onclick: () => { confirmingDelete = false; render("delete"); } }, ["Cancel"]),
      ]));
    } else {
      foot.append(
        current.archived
          ? el("button", { class: "btn", type: "button", html: icon(ICONS.restore), "data-keep": "archive-toggle", onclick: () => void app.edit([{ op: "restoreCard", id: cardId }]) }, ["Restore to board"])
          : el("button", { class: "btn", type: "button", html: icon(ICONS.archive), "data-keep": "archive-toggle", onclick: (event: Event) => void archive(event.currentTarget as HTMLButtonElement) }, ["Archive"]),
        el("span", { style: { flex: "1 1 auto" } }),
        el("button", { class: "btn danger", type: "button", html: icon(ICONS.trash), "data-keep": "delete", onclick: () => { confirmingDelete = true; render("delete-cancel"); } }, ["Delete…"]),
      );
    }
  }

  // Archive once what is typed is saved; refused or in conflict, the panel stays, saying why.
  async function archive(button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    const saved = await settleAll();
    if (closed) return;
    button.disabled = false;
    if (!saved) return showWhy();
    const title = card()?.title ?? "";
    const answer = await app.attempt([{ op: "archiveCard", id: cardId }]);
    if (closed) return;
    if (typeof answer === "string") {
      app.toast(`The card was not archived: ${answer}`);
      return;
    }
    app.announce(`Archived "${title}".`);
    close();
  }

  function describe(entry: Transition, previous: Transition | undefined): string {
    const name = stateName(app.state.meta, entry.state);
    if (!previous) return `Created in ${name}`;
    if (entry.archived && !previous.archived) return "Archived";
    if (!entry.archived && previous.archived) return `Restored to ${name}`;
    if (entry.state === previous.state && entry.cat !== previous.cat) return `${name} now counts as ${CATEGORY_NAMES[entry.cat].toLowerCase()}`;
    return `Moved to ${name}${entry.cat === "done" ? " (shipped)" : ""}`;
  }

  function fact(key: string, value: string): HTMLElement {
    return el("div", { class: "fact" }, [el("div", { class: "k" }, [key]), el("div", { class: "v" }, [value])]);
  }

  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !document.querySelector(".menu, .prompt-overlay")) {
      event.preventDefault();
      void requestClose();
    }
  };
  document.addEventListener("keydown", onKey);
  // Tab and Shift+Tab stay inside the panel, from wherever focus is.
  const releaseFocus = holdFocus(panel);

  async function flush(): Promise<void> {
    await Promise.all([save("title"), save("description")]);
  }

  // Saves until nothing typed is unsaved: waits for saves on their way, and sends again what was
  // typed meanwhile. Answers whether everything typed is on the board (`false`: a save was refused
  // or is in conflict, or the card is gone).
  async function settleAll(): Promise<boolean> {
    const stuck = () => gone || closed || !card() || draft.conflicts.length > 0 || Object.keys(draft.errors).length > 0;
    for (;;) {
      if (stuck()) return false;
      await Promise.all([draft.saving.title, draft.saving.description]);
      if (stuck()) return false;
      if (!dirty("title") && !dirty("description")) return true;
      await flush();
    }
  }

  function showWhy(): void {
    render();
    if (gone) return;
    const field = draft.conflicts[0]?.field as TextField | undefined ?? (["title", "description"] as const).find((each) => draft.errors[each] !== undefined);
    (notice.querySelector<HTMLElement>("button") ?? (field ? fields[field] : panel)).focus();
  }

  function requestClose(): Promise<boolean> {
    if (closed) return Promise.resolve(true);
    if (gone) {
      close();
      return Promise.resolve(true);
    }
    closing ??= (async () => {
      const saved = await settleAll();
      closing = null;
      if (closed) return true;
      if (!saved) {
        showWhy();
        return false;
      }
      close();
      return true;
    })();
    return closing;
  }

  // Close now. Whatever is still typed and unsaved is sent, as when the page goes away.
  function close(): void {
    if (closed) return;
    if (!draft.dropped) void flush();
    closed = true;
    draft.panel = null;
    const clean = !unsaved();
    if ((draft.dropped || clean) && draftsOf(app).get(cardId) === draft) draftsOf(app).delete(cardId);
    for (const timer of Object.values(timers)) clearTimeout(timer);
    document.removeEventListener("keydown", onKey);
    releaseFocus();
    scrim.remove();
    panel.remove();
    const back = usable(returnFocus);
    if (back) returnFocus.focus();
    onClose(!back);
  }

  render();
  title.focus();
  title.setSelectionRange(title.value.length, title.value.length);
  return { cardId, render: () => render(), flush, requestClose, close };
}
