// The card panel: everything about one card, editable, beside the board.
//
// Fields that are picked (state, labels, assignees, due date) are sent as they change. Text
// (title, description) is sent a moment after typing stops, or when the field loses focus, as a
// compare-and-set against the text it was based on: if someone else changed it meanwhile, nothing
// is overwritten and the panel asks whether to keep this text or take theirs. Each text field is a
// `FieldSaver` (saver.ts), kept per card for as long as the page is open, not in the panel: text
// that comes back refused or in conflict after the panel closed is still there, with the question,
// when the card is opened again, and a toast says so.
//
// Nothing typed is given up but by "Discard changes and close" or by deleting the card. Every
// other way out (closing, archiving, opening another card or a side panel) first saves what is
// unsaved, waiting for saves on their way and sending again what was typed meanwhile, and only then
// acts. While it waits, the fields are read-only (so nothing is typed that the way out would not
// carry), the panel says what it is waiting for, and offers to discard. When the last save is
// refused or in conflict, the panel stays open with the text and says why. Whether a way out or
// any other action is under way is the panel's state, which every redraw reads, never a property of
// a button a redraw replaces. A card someone else deletes leaves its typed text in the panel, to
// copy, until the person closes it (a closed panel never holds unsaved text: every way out but
// discarding waits until the board has it). A prompt opened from the panel (Person) closes with it,
// and what was typed into it goes to a notice. A save the board did not answer is held by its field
// (see saver.ts): Try again sends that same edit again under its id.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, type Outcome, ask, avatar, formatMoment, iconButton, isUnconfirmed, keeping, personAvatar, usable } from "./app.ts";
import { ICONS } from "./icons.ts";
import { cycleTime, formatDuration, leadTime } from "./metrics.ts";
import { focusIn, openModal } from "./modal.ts";
import { LIMITS, categoryOf, stateName } from "./model.ts";
import { CATEGORY_NAMES } from "./palette.ts";
import type { Card, Transition } from "./protocol.ts";
import { FieldSaver, type SaveAnswer } from "./saver.ts";

/** How long after the last keystroke typed text is saved. */
export const TEXT_SAVE_MS = 700;
/** How long a way out may wait on saves before the panel says it is waiting and offers to discard. */
export const SLOW_EXIT_MS = 400;

type TextField = "title" | "description";

const FIELDS = ["title", "description"] as const;

/** A card's typed text, kept while the page is open. */
interface Draft {
  fields: Record<TextField, FieldSaver>;
  /** Their text, taken from a conflict, shown until the page has the revision it came from. */
  taken: Partial<Record<TextField, { value: string; revision: number }>>;
  /** The open panel showing the draft, if any. */
  panel: { render(): void } | null;
}

const drafts = new WeakMap<App, Map<string, Draft>>();

function draftsOf(app: App): Map<string, Draft> {
  let map = drafts.get(app);
  if (!map) drafts.set(app, (map = new Map()));
  return map;
}

// The draft of `cardId`: kept from an earlier panel, or started from the card.
function draftFor(app: App, cardId: string): Draft {
  const kept = draftsOf(app).get(cardId);
  if (kept) return kept;
  const opening = app.state.cards.get(cardId);
  const saver = (field: TextField) => new FieldSaver(opening?.[field] ?? "", {
    prepare: (typed) => {
      if (field === "description") return { value: typed };
      const value = typed.trim();
      if (value) return { value };
      app.toast("A card needs a title.");
      return { revert: true };
    },
    send: async (value, was) => answerOf(field)(await app.attempt([{ op: "updateCard", id: cardId, [field]: value, was: { [field]: was } }])),
    changed: () => {
      if (draft.panel) return draft.panel.render();
      const named = `Your ${field} of "${app.state.cards.get(cardId)?.title ?? draft.fields.title.text}"`;
      const each = draft.fields[field];
      if (each.held) app.toast(`${named} is not confirmed: ${each.error} It is kept: open the card to try again.`);
      else if (each.error !== null) app.toast(`${named} did not save: ${each.error} It is kept: open the card to try again.`);
      else if (each.conflict) app.toast(`${named} did not save: someone else changed it meanwhile. It is kept: open the card to choose.`);
      // A closed panel's draft is forgotten once nothing is left in it.
      if (!FIELDS.some((one) => draft.fields[one].unsaved) && draftsOf(app).get(cardId) === draft) draftsOf(app).delete(cardId);
    },
  });
  // A save's outcome as the field takes it; one the board did not answer keeps the way to send it again.
  const answerOf = (field: TextField) => function answer(outcome: Outcome): SaveAnswer {
    if (typeof outcome === "string") return { refused: outcome };
    if (isUnconfirmed(outcome)) return { unconfirmed: outcome.unconfirmed, retry: async () => answer(await outcome.retry()), onSettled: (listener) => outcome.onSettled((settled) => listener(answer(settled))) };
    const conflict = outcome.conflicts.find((each) => each.field === field);
    return conflict ? { conflict: conflict.current, revision: outcome.revision } : { ok: true };
  };
  const draft: Draft = { fields: { title: saver("title"), description: saver("description") }, taken: {}, panel: null };
  draftsOf(app).set(cardId, draft);
  return draft;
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
  /** Open the Person dialog over the panel with `text` in it; answers whether it opened. */
  assign(text: string): boolean;
}

/**
 * Open the panel for `cardId`. `onClose` is told when it has closed, and whether it could not put
 * focus back on what had it when it opened (that is gone), so that the caller puts it somewhere.
 */
export function openCardPanel(app: App, cardId: string, onClose: (lostFocus: boolean) => void): CardPanel {
  const returnFocus = document.activeElement as HTMLElement | null;
  const scrim = el("div", { class: "scrim" });
  const title = el("textarea", { class: "title-input", rows: "1", "aria-label": "Title", maxlength: String(LIMITS.title) });
  const description = el("textarea", { class: "field desc", placeholder: "Add a description…", "aria-label": "Description", maxlength: String(LIMITS.description) });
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
  const modal = openModal(panel, { onEscape: () => void requestClose(), opener: returnFocus });

  const boxes: Record<TextField, HTMLTextAreaElement> = { title, description };
  const timers: Partial<Record<TextField, ReturnType<typeof setTimeout>>> = {};
  const draft = draftFor(app, cardId);
  draft.panel = { render: () => render() };
  const savers = draft.fields;
  for (const field of FIELDS) boxes[field].value = savers[field].text;

  let confirmingDelete = false;
  let closed = false;
  let markClosed!: () => void;
  const whenClosed = new Promise<void>((resolve) => (markClosed = resolve));
  // The way out under way, if any: what it does, and whether it has waited long enough to say so.
  let exit: { kind: "close" | "archive"; slow: boolean; promise: Promise<boolean> } | null = null;
  // Restoring the card: sent, not answered yet.
  let restoring = false;
  // Someone else deleted the card while text typed here was unsaved: the panel shows only that text.
  let gone = false;
  // The due date box, kept across redraws so that a date being typed is not lost.
  const dueInput = el("input", { class: "field", type: "date", "aria-label": "Due date" });
  // What the box shows is what is saved, or marked: a whole date is saved, and so is an empty box
  // (every part cleared: no due date); a date only partly there, which the browser reads as empty,
  // is marked and sends nothing. Read on every input (the browser fires no change when the last
  // part is cleared), change and blur; an input saves only an emptied box, since a date being
  // typed passes through whole dates on its way.
  const takeDue = (send: boolean) => {
    if (dueInput.validity.badInput) {
      dueInput.setAttribute("aria-invalid", "true");
      dueInput.title = "Not a whole date: finish it, or clear every part for no due date.";
      return;
    }
    dueInput.removeAttribute("aria-invalid");
    dueInput.removeAttribute("title");
    const value = dueInput.value || null;
    if (send && value !== card()?.due) void app.edit([{ op: "updateCard", id: cardId, due: value }]);
  };
  dueInput.addEventListener("input", () => takeDue(dueInput.value === ""));
  dueInput.addEventListener("change", () => takeDue(true));
  dueInput.addEventListener("blur", () => takeDue(true));

  const card = (): Card | undefined => app.state.cards.get(cardId);
  // Whether the person may change anything now: not while a way out is under way.
  const editable = () => !exit && !gone && !closed;

  for (const field of FIELDS) {
    boxes[field].addEventListener("input", () => {
      if (!editable()) return;
      const hadError = savers[field].error !== null;
      savers[field].input(boxes[field].value);
      if (hadError) drawNotice();
      if (field === "title") fitTitle();
      clearTimeout(timers[field]);
      timers[field] = setTimeout(() => void save(field), TEXT_SAVE_MS);
    });
    boxes[field].addEventListener("blur", () => void save(field));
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

  function save(field: TextField, against?: string): Promise<void> {
    clearTimeout(timers[field]);
    if (gone) return Promise.resolve();
    return savers[field].save(against);
  }

  function drawNotice(): void {
    const conflict = FIELDS.find((field) => savers[field].conflict);
    const refused = FIELDS.find((field) => savers[field].error !== null);
    const discard = () => el("button", { class: "btn small", type: "button", "data-keep": "discard", onclick: () => discardAndClose() }, ["Discard changes and close"]);
    notice.hidden = false;
    notice.classList.toggle("bad", gone || (!exit && !conflict && !!refused));
    if (gone) {
      notice.replaceChildren(
        el("strong", {}, ["Someone else deleted this card."]),
        el("div", {}, ["What you typed is still below, to copy; it cannot be saved to this card. Closing the panel lets it go."]),
      );
      return;
    }
    if (exit?.slow) {
      notice.replaceChildren(
        el("strong", {}, [exit.kind === "archive" ? "Archiving once your changes are saved…" : "Closing once your changes are saved…"]),
        el("div", {}, ["The board has not answered yet. Your text is kept, read-only, until it does."]),
        el("div", { class: "row" }, [discard()]),
      );
      return;
    }
    if (refused && !conflict) {
      notice.replaceChildren(
        el("strong", {}, [savers[refused].held ? `Your ${refused} is not confirmed.` : `Your ${refused} did not save.`]),
        el("div", {}, [savers[refused].error!.charAt(0).toUpperCase() + savers[refused].error!.slice(1)]),
        el("div", {}, ["It is still in the box: change it, or try again."]),
        el("div", { class: "row" }, [
          el("button", { class: "btn small primary", type: "button", "data-keep": "retry", disabled: !editable(), onclick: () => {
            savers[refused].error = null;
            void save(refused).then(() => !closed && render());
          } }, ["Try again"]),
          discard(),
        ]),
      );
      return;
    }
    if (!conflict) {
      notice.hidden = true;
      return;
    }
    const theirs = savers[conflict].conflict!;
    const text = theirs.current ?? "";
    notice.replaceChildren(
      el("strong", {}, [`Someone else changed the ${conflict} while you were editing.`]),
      el("div", {}, [`Yours is still in the box. Theirs: "${text.slice(0, 160)}${text.length > 160 ? "…" : ""}"`]),
      el("div", { class: "row" }, [
        el("button", { class: "btn small primary", type: "button", disabled: !editable(), onclick: () => void save(conflict, text) }, ["Keep mine"]),
        el("button", {
          class: "btn small",
          type: "button",
          disabled: !editable(),
          onclick: () => {
            // The server's text, which this page may not have been told of yet: shown until it has.
            savers[conflict].revert(text);
            draft.taken[conflict] = { value: text, revision: theirs.revision };
            render();
          },
        }, ["Use theirs"]),
        discard(),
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
        exit = null;
        for (const field of FIELDS) {
          clearTimeout(timers[field]);
          boxes[field].readOnly = true;
        }
        heading.textContent = "Deleted card";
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
    for (const field of FIELDS) {
      const taken = draft.taken[field];
      if (taken && app.synced() >= taken.revision) delete draft.taken[field];
      savers[field].follow(draft.taken[field]?.value ?? current[field]);
      if (boxes[field].value !== savers[field].text) boxes[field].value = savers[field].text;
      boxes[field].readOnly = !editable();
    }
    fitTitle();
    keeping(panel, () => {
      drawNotice();
      drawControls(current);
    }, undefined, focus);
  }

  // Whether anything typed is not on the board yet: unsaved, refused, or in conflict.
  function unsaved(): boolean {
    return FIELDS.some((field) => savers[field].unsaved);
  }

  // What the controls were last drawn from: a redraw that would draw the same keeps them, so a
  // click whose button is pressed while something redraws the panel (a save sent on blur, someone
  // else's edit) is not lost with the button.
  const drawn = { props: "", foot: "" };

  function drawControls(current: Card): void {
    const { meta } = app.state;
    const locked = !editable();

    const viewers = app.viewersOf(cardId);
    presence.replaceChildren(...viewers.map((viewer) => avatar(viewer.name, viewer.color, "sm")));
    presence.title = viewers.length ? `Also here: ${viewers.map((viewer) => viewer.name).join(", ")}` : "";

    const propsSig = JSON.stringify([locked, meta.states, meta.labels, meta.people, current.state, current.archived, current.labels, current.assignees, current.due]);
    if (propsSig !== drawn.props) {
      drawn.props = propsSig;
      drawProps(current, locked);
    }
    drawFacts(current);
    const footSig = JSON.stringify([locked, current.archived, restoring, exit?.kind ?? null, confirmingDelete]);
    if (footSig !== drawn.foot) {
      drawn.foot = footSig;
      drawFoot(current, locked);
    }
  }

  function drawProps(current: Card, locked: boolean): void {
    const { meta } = app.state;

    // State.
    const stateSelect = el("select", { class: "field", "aria-label": "State", disabled: current.archived || locked });
    for (const state of meta.states) stateSelect.append(el("option", { value: state.id, selected: state.id === current.state }, [`${state.name} · ${CATEGORY_NAMES[state.category]}`]));
    if (!meta.states.some((state) => state.id === current.state)) stateSelect.append(el("option", { value: current.state, selected: true, disabled: true }, [stateName(meta, current.state)]));
    stateSelect.addEventListener("change", () => void app.edit([{ op: "moveCard", id: cardId, state: stateSelect.value, at: "bottom" }]));

    // Labels: every label, pressed when the card carries it.
    const labelRow = meta.labels.map((label) => {
      const on = current.labels.includes(label.id);
      const chip = el("button", { class: "toggle-chip", type: "button", disabled: locked, "aria-pressed": String(on), "data-keep": `label:${label.id}`, style: { background: `var(--lbl-${label.color}-bg)`, color: `var(--lbl-${label.color}-fg)` } }, [on ? el("span", { html: icon(ICONS.check), style: { width: "12px", display: "inline-flex" } }) : null, label.name]);
      chip.addEventListener("click", () => void app.edit([{ op: "updateCard", id: cardId, ...(on ? { removeLabels: [label.id] } : { addLabels: [label.id] }) }]));
      return chip;
    });

    // Assignees: every person, pressed when assigned; and adding someone new.
    const peopleRow = meta.people.map((person) => {
      const on = current.assignees.includes(person.id);
      const chip = el("button", { class: "toggle-chip", type: "button", disabled: locked, "aria-pressed": String(on), "data-keep": `person:${person.id}`, title: on ? `Unassign ${person.name}` : `Assign ${person.name}` }, [personAvatar(person, "sm"), person.name]);
      chip.addEventListener("click", () => void app.edit([{ op: "updateCard", id: cardId, ...(on ? { removeAssignees: [person.id] } : { addAssignees: [person.id] }) }]));
      return chip;
    });
    const addPerson = el("button", { class: "toggle-chip add", type: "button", disabled: locked, html: icon(ICONS.plus), "data-keep": "add-person" }, ["Person"]);
    addPerson.addEventListener("click", () => void assignSomeone(""));

    // Due date: the box is kept, and follows the board unless it is being typed in or holds a
    // date only partly there (marked: what the person left is shown until they finish or clear it).
    if (document.activeElement !== dueInput && !dueInput.hasAttribute("aria-invalid")) dueInput.value = current.due ?? "";
    dueInput.disabled = locked;
    const clearDue = current.due ? iconButton("icon-btn", "Clear the due date", ICONS.close, () => {
      dueInput.value = "";
      takeDue(true);
      focusIn(dueInput);
    }) : null;
    if (clearDue) clearDue.disabled = locked;

    props.replaceChildren(
      el("div", { class: "k" }, ["State"]), el("div", { class: "v" }, [stateSelect]),
      el("div", { class: "k" }, ["Labels"]), el("div", { class: "v" }, labelRow.length ? labelRow : [el("span", { class: "empty-note" }, ["No labels yet: add them in Board settings."])]),
      el("div", { class: "k" }, ["Assignees"]), el("div", { class: "v" }, [...peopleRow, addPerson]),
      el("div", { class: "k" }, ["Due"]), el("div", { class: "v" }, [dueInput, clearDue]),
    );

  }

  function drawFacts(current: Card): void {
    const { meta } = app.state;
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
  }

  // Archive, restore, delete.
  function drawFoot(current: Card, locked: boolean): void {
    foot.replaceChildren();
    if (confirmingDelete) {
      foot.append(el("div", { class: "confirm", role: "alert" }, [
        el("span", { style: { flex: "1 1 auto" } }, ["Delete this card for everyone? It leaves the reports too. Archive keeps it in them. Text you typed and did not save goes with it."]),
        el("button", { class: "btn small danger solid", type: "button", "data-keep": "delete-confirm", disabled: locked, onclick: () => {
          // A way out that gives up what was typed: the person asked for the card to go.
          for (const field of FIELDS) savers[field].drop();
          draftsOf(app).delete(cardId);
          void app.edit([{ op: "deleteCard", id: cardId }]);
          app.announce(`Deleted "${current.title}".`);
          close();
        } }, ["Delete"]),
        el("button", { class: "btn small", type: "button", "data-keep": "delete-cancel", onclick: () => { confirmingDelete = false; render("delete"); } }, ["Cancel"]),
      ]));
    } else {
      foot.append(
        current.archived
          ? el("button", { class: "btn", type: "button", html: icon(ICONS.restore), "data-keep": "archive-toggle", disabled: locked || restoring, onclick: () => void restore() }, [restoring ? "Restoring…" : "Restore to board"])
          : el("button", { class: "btn", type: "button", html: icon(ICONS.archive), "data-keep": "archive-toggle", disabled: locked || restoring, onclick: () => void leave("archive") }, [exit?.kind === "archive" ? "Archiving…" : "Archive"]),
        el("span", { style: { flex: "1 1 auto" } }),
        el("button", { class: "btn danger", type: "button", html: icon(ICONS.trash), "data-keep": "delete", disabled: locked, onclick: () => { confirmingDelete = true; render("delete-cancel"); } }, ["Delete…"]),
      );
    }
  }

  // Asks whom to assign; a name nobody on the board has adds them. The dialog waits for the board.
  async function assignSomeone(initial: string): Promise<void> {
    await ask("Who should this card be assigned to?", initial, {
      placeholder: "Name",
      maxLength: LIMITS.personName,
      okLabel: "Assign",
      busy: "Assigning…",
      late: (text, answer) => {
        if (isUnconfirmed(answer)) return app.hold(answer, `assigning ${text.trim()}`, text);
        // Opens the card with its Person dialog, the text in it; the notice goes only then.
        app.notice({ message: `${text.trim()} was not assigned: ${answer}`, text, action: { label: "Open the card", run: () => app.openCard(cardId, text) } });
      },
    }, async (typed) => {
      const name = typed.trim();
      if (!name) return null;
      const existing = app.state.meta.people.find((person) => person.name.toLowerCase() === name.toLowerCase());
      const answer = await app.attempt(existing
        ? [{ op: "updateCard", id: cardId, addAssignees: [existing.id] }]
        : [{ op: "addPerson", person: { name }, as: "new" }, { op: "updateCard", id: cardId, addAssignees: ["$new"] }]);
      return typeof answer === "string" || isUnconfirmed(answer) ? answer : null;
    });
  }

  async function restore(): Promise<void> {
    restoring = true;
    render("archive-toggle");
    await app.edit([{ op: "restoreCard", id: cardId }]);
    restoring = false;
    render("archive-toggle");
  }

  // Leave the panel, archiving the card first for `archive`, once what is typed is saved. A second
  // way out while one is under way joins it. Answers whether the panel closed.
  function leave(kind: "close" | "archive"): Promise<boolean> {
    if (closed) return Promise.resolve(true);
    if (gone) {
      close();
      return Promise.resolve(true);
    }
    if (exit) return exit.promise;
    const run = async (): Promise<boolean> => {
      const slow = setTimeout(() => {
        if (!exit || closed) return;
        exit.slow = true;
        render("discard");
      }, SLOW_EXIT_MS);
      try {
        const saved = await settleAll();
        if (closed) return true;
        if (!saved) {
          exit = null;
          showWhy();
          return false;
        }
        if (kind === "archive") {
          const titleNow = card()?.title ?? "";
          const answer = await Promise.race([app.attempt([{ op: "archiveCard", id: cardId }]), whenClosed.then(() => null)]);
          if (closed || answer === null) return true;
          if (typeof answer === "string" || isUnconfirmed(answer)) {
            exit = null;
            render("archive-toggle");
            if (isUnconfirmed(answer)) app.hold(answer, `archiving "${titleNow}"`);
            else app.toast(`The card was not archived: ${answer}`);
            return false;
          }
          app.announce(`Archived "${titleNow}".`);
        }
        close();
        return true;
      } finally {
        clearTimeout(slow);
      }
    };
    const promise = run();
    exit ??= { kind, slow: false, promise };
    render();
    return promise;
  }

  function requestClose(): Promise<boolean> {
    return leave("close");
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

  async function flush(): Promise<void> {
    await Promise.all([save("title"), save("description")]);
  }

  // Saves until nothing typed is unsaved: waits for saves on their way, and sends again what was
  // typed meanwhile. Answers whether everything typed is on the board (`false`: a save was refused
  // or is in conflict, the card is gone, or the panel was closed by discarding).
  async function settleAll(): Promise<boolean> {
    const stuck = () => gone || closed || !card() || FIELDS.some((field) => savers[field].conflict || savers[field].error !== null);
    for (;;) {
      if (stuck()) return false;
      await Promise.race([Promise.all([savers.title.saving, savers.description.saving]), whenClosed]);
      if (stuck()) return false;
      if (!savers.title.dirty && !savers.description.dirty) return true;
      await Promise.race([flush(), whenClosed]);
    }
  }

  function showWhy(): void {
    render();
    if (gone) return;
    const field = FIELDS.find((each) => savers[each].conflict) ?? FIELDS.find((each) => savers[each].error !== null);
    focusIn(notice.querySelector<HTMLElement>("button") ?? (field ? boxes[field] : panel));
  }

  // The one way out that gives up what is typed and not saved (a save already on its way may
  // still be applied: it cannot be called back).
  function discardAndClose(): void {
    for (const field of FIELDS) savers[field].drop();
    draftsOf(app).delete(cardId);
    close();
  }

  // Close now. Whatever is still typed and unsaved is sent, as when the page goes away.
  function close(): void {
    if (closed) return;
    if (draftsOf(app).get(cardId) === draft && !gone) void flush();
    closed = true;
    markClosed();
    draft.panel = null;
    if ((gone || !unsaved()) && draftsOf(app).get(cardId) === draft) draftsOf(app).delete(cardId);
    for (const timer of Object.values(timers)) clearTimeout(timer);
    modal.close({ focus: false });
    scrim.remove();
    panel.remove();
    const back = usable(returnFocus);
    if (back) focusIn(returnFocus);
    onClose(!back);
  }

  render();
  focusIn(title);
  title.setSelectionRange(title.value.length, title.value.length);
  // The Person dialog, open over the panel with `text`; answers whether it opened.
  function assign(text: string): boolean {
    if (closed || !editable() || !card()) return false;
    void assignSomeone(text);
    return true;
  }

  return { cardId, render: () => render(), flush, requestClose, close, assign };
}
