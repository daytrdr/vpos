// The card panel: everything about one card, editable, beside the board.
//
// Fields that are picked (state, labels, assignees) are sent as they change. The title, the
// description and the due date are each a `FieldSaver` (saver.ts): what the person typed is sent as
// a compare-and-set against what it was based on, so that if someone else changed it meanwhile,
// nothing is overwritten and the panel asks whether to keep this or take theirs. Text is sent a
// moment after typing stops, or when the field loses focus; the due date when the person is done
// with its box: they leave it, press Enter in it, or the panel is closing. A field nobody typed in
// sends nothing, whatever focus does, and shows the board's value even while it has focus; one typed
// in keeps what was typed, whatever the board does meanwhile. The savers are kept per card for as long as
// the page is open, not in the panel: what comes back refused or in conflict after the panel
// closed is still there, with the question, when the card is opened again, and a toast says so.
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
// discarding waits until the board has it). Waiting ends by construction (see `settle`). The notice
// sits between the panel's body and its foot, so that showing it never moves what is in the body,
// a button being pressed included. A prompt opened from the panel (Person) closes with it,
// and what was typed into it goes to a notice. A save the board did not answer is held by its field
// (see saver.ts): Try again sends that same edit again under its id.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, type Outcome, ask, avatar, formatMoment, iconButton, isUnconfirmed, keeping, personAvatar, usable } from "./app.ts";
import { ICONS } from "./icons.ts";
import { cycleTime, formatDuration, leadTime } from "./metrics.ts";
import { focusIn, openModal } from "./modal.ts";
import { LIMITS, categoryOf, isDate, stateName } from "./model.ts";
import { CATEGORY_NAMES } from "./palette.ts";
import type { Card, Transition } from "./protocol.ts";
import { FieldSaver, type SaveAnswer, settle } from "./saver.ts";

/** How long after the last keystroke typed text is saved. */
export const TEXT_SAVE_MS = 700;
/** How long a way out may wait on saves before the panel says it is waiting and offers to discard. */
export const SLOW_EXIT_MS = 400;

type TextField = "title" | "description";
type Field = TextField | "due";

const TEXT_FIELDS = ["title", "description"] as const;
const FIELDS = ["title", "description", "due"] as const;
const FIELD_NAMES: Record<Field, string> = { title: "title", description: "description", due: "due date" };

/**
 * The due date's text while its box holds a date only partly there (which the browser reports as
 * an empty value with bad input): not a date, so it is marked and never sent. Otherwise the text is
 * the date, `YYYY-MM-DD`, or "" for no due date.
 */
const PARTIAL = "partial";
const DUE_INVALID = "A due date is a whole date from 1970 on: finish it, or clear every part for no due date.";

/** What the board has in `field`, as its saver holds it ("" for no due date). */
function boardText(card: Card, field: Field): string {
  return card[field] ?? "";
}

/** A card's typed text and due date, kept while the page is open. */
interface Draft {
  fields: Record<Field, FieldSaver>;
  /** Their text, taken from a conflict, shown until the page has the revision it came from. */
  taken: Partial<Record<Field, { value: string; revision: number }>>;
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
  const saver = (field: Field) => new FieldSaver(opening?.[field] ?? "", {
    prepare: (typed) => {
      if (field === "due") return typed === "" || isDate(typed) ? { value: typed } : { invalid: DUE_INVALID };
      if (field === "description") return { value: typed };
      const value = typed.trim();
      if (value) return { value };
      app.toast("A card needs a title.");
      return { revert: true };
    },
    send: async (value, was) => answerOf(field)(await app.attempt([field === "due"
      ? { op: "updateCard", id: cardId, due: value || null, was: { due: was || null } }
      : { op: "updateCard", id: cardId, [field]: value, was: { [field]: was } }])),
    changed: () => {
      if (draft.panel) return draft.panel.render();
      const named = `Your ${FIELD_NAMES[field]} of "${app.state.cards.get(cardId)?.title ?? draft.fields.title.text}"`;
      const each = draft.fields[field];
      if (each.held) app.toast(`${named} is not confirmed: ${each.error} It is kept: open the card to try again.`);
      else if (each.error !== null) app.toast(`${named} did not save: ${each.error} It is kept: open the card to try again.`);
      else if (each.conflict) app.toast(`${named} did not save: someone else changed it meanwhile. It is kept: open the card to choose.`);
      // A closed panel's draft is forgotten once nothing is left in it.
      if (!FIELDS.some((one) => draft.fields[one].unsaved) && draftsOf(app).get(cardId) === draft) draftsOf(app).delete(cardId);
    },
  });
  // A save's outcome as the field takes it; one the board did not answer keeps the way to send it again.
  const answerOf = (field: Field) => function answer(outcome: Outcome): SaveAnswer {
    if (typeof outcome === "string") return { refused: outcome };
    if (isUnconfirmed(outcome)) return { unconfirmed: outcome.unconfirmed, retry: async () => answer(await outcome.retry()), onSettled: (listener) => outcome.onSettled((settled) => listener(answer(settled))) };
    const conflict = outcome.conflicts.find((each) => each.field === field);
    return conflict ? { conflict: conflict.current === null ? null : String(conflict.current), revision: outcome.revision } : { ok: true };
  };
  const draft: Draft = { fields: { title: saver("title"), description: saver("description"), due: saver("due") }, taken: {}, panel: null };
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
      title,
      props,
      el("div", { class: "section-title" }, ["Description"]),
      description,
      el("div", { class: "section-title" }, ["Flow"]),
      facts,
      el("div", { class: "section-title" }, ["History"]),
      timeline,
    ]),
    notice,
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
  for (const field of TEXT_FIELDS) boxes[field].value = savers[field].text;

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
  // The due date: its box and Clear stay in the panel across redraws (never taken out and put back,
  // which would blur the box). The person's own input makes the field edited, from the first key: an
  // input event, or a key that edits a part of the date (a box filled part by part fires no input
  // until the date is whole, and clearing the last parts fires none), even one that changes nothing
  // yet, so that the board's date is never written into a box whose parts the person is typing. An
  // edited field keeps what the box holds until the person is done with it: they leave the box,
  // press Enter in it, or the panel is closing. Only then is the box read and sent: a whole date is
  // saved, an empty box saves no due date, and a date only partly there is marked and sends nothing.
  // A date picked from the browser's calendar is sent the same way, once the box is left. Clear
  // empties the box and saves no due date, whatever its parts held. A field nobody typed in shows the
  // board's date, even while it has focus.
  const dueInput = el("input", { class: "field", type: "date", "aria-label": "Due date" });
  const clearDue = iconButton("icon-btn", "Clear the due date", ICONS.close, () => {
    if (!editable()) return;
    dueTyped = false;
    stalled = false;
    savers.due.input("");
    showDue("", true);
    render();
    void save("due");
    focusIn(dueInput);
  });
  const dueKey = el("div", { class: "k" }, ["Due"]);
  const dueRow = el("div", { class: "v" }, [dueInput, clearDue]);
  props.append(dueKey, dueRow);
  // Typed in since the box was last read for sending.
  let dueTyped = false;
  const readDue = () => (dueInput.validity.badInput ? PARTIAL : dueInput.value);
  const noteDue = () => {
    if (!editable()) return;
    const said = savers.due.error !== null || stalled;
    savers.due.input(readDue());
    dueTyped = true;
    stalled = false;
    drawDue();
    if (said) drawNotice();
  };
  dueInput.addEventListener("input", noteDue);
  dueInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void commitDue();
      return;
    }
    if ((event.key.length === 1 || /^(?:Backspace|Delete|ArrowUp|ArrowDown|PageUp|PageDown|Home|End)$/.test(event.key)) && !event.altKey && !event.metaKey && !event.ctrlKey) {
      // Edited from this key on, whether or not it changes the box yet (a part half typed holds its
      // first digit inside the browser); read again once the browser has taken it.
      noteDue();
      setTimeout(() => !closed && readDue() !== savers.due.text && noteDue(), 0);
    }
  });
  dueInput.addEventListener("blur", () => void commitDue());

  // The person is done with the due date box: what they entered is read as it is now, and sent.
  // Nothing if they entered nothing since it was last read.
  function commitDue(): Promise<void> {
    if (!dueTyped || gone || closed) return Promise.resolve();
    dueTyped = false;
    const now = readDue();
    if (now !== savers.due.text) savers.due.input(now);
    return save("due");
  }

  // Put `text` in the due date box. Setting "" alone leaves a date only partly there in WebKit, so
  // the box is given a whole date first.
  function showDue(text: string, force = false): void {
    if (text === PARTIAL || (!force && readDue() === text)) return;
    if (text === "") dueInput.value = "1970-01-01";
    dueInput.value = text;
  }

  // The due date box from its saver: the board's date unless the person typed in it; marked with why
  // when it holds a date only partly there or its save was refused. Clear stays where it is, always
  // there (a button that vanished while pressed would drop the press and the focus); it is dimmed
  // when there is nothing to clear.
  function drawDue(): void {
    const saver = savers.due;
    if (!saver.dirty) showDue(saver.text);
    const why = dueUnsendable() ? DUE_INVALID : saver.error;
    if (why === null) {
      dueInput.removeAttribute("aria-invalid");
      dueInput.removeAttribute("title");
    } else {
      dueInput.setAttribute("aria-invalid", "true");
      dueInput.title = why;
    }
    const locked = !editable();
    dueInput.readOnly = locked;
    clearDue.classList.toggle("idle", !(card()?.due || saver.text !== ""));
    clearDue.disabled = locked;
  }

  // The due date holds what cannot be sent: a date only partly there, or not from 1970 on.
  function dueUnsendable(): boolean {
    const { text } = savers.due;
    return text !== "" && !isDate(text);
  }

  const card = (): Card | undefined => app.state.cards.get(cardId);
  // Whether the person may change anything now: not while a way out is under way.
  const editable = () => !exit && !gone && !closed;
  // The last way out ended with nothing left to try but something still unsaved (see `settle`).
  let stalled = false;

  for (const field of TEXT_FIELDS) {
    boxes[field].addEventListener("input", () => {
      if (!editable()) return;
      const said = savers[field].error !== null || stalled;
      stalled = false;
      savers[field].input(boxes[field].value);
      if (said) drawNotice();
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

  function save(field: Field, against?: string): Promise<void> {
    if (field !== "due") clearTimeout(timers[field]);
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
        el("div", {}, [`What you typed is still in the panel, to copy; it cannot be saved to this card.${dueLost()} Closing the panel lets it go.`]),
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
    if (refused === "due" && !conflict && dueUnsendable()) {
      // Not a date: nothing was sent, and nothing can be until the person finishes or clears it.
      notice.replaceChildren(
        el("strong", {}, ["Your due date is not a whole date, so it was not saved."]),
        el("div", {}, ["Finish it, or clear it for no due date."]),
        el("div", { class: "row" }, [
          el("button", { class: "btn small primary", type: "button", "data-keep": "keep-editing", disabled: !editable(), onclick: () => focusIn(dueInput) }, ["Keep editing"]),
          discard(),
        ]),
      );
      return;
    }
    if (refused && !conflict) {
      notice.replaceChildren(
        el("strong", {}, [savers[refused].held ? `Your ${FIELD_NAMES[refused]} is not confirmed.` : `Your ${FIELD_NAMES[refused]} did not save.`]),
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
    if (!conflict && stalled && unsaved()) {
      notice.replaceChildren(
        el("strong", {}, ["Your changes are not saved yet."]),
        el("div", {}, ["Nothing more could be sent for now. Keep editing, or discard your changes and close."]),
        el("div", { class: "row" }, [discard()]),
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
      el("strong", {}, [`Someone else changed the ${FIELD_NAMES[conflict]} while you were editing.`]),
      el("div", {}, [`Yours is still in the box. Theirs: ${conflict === "due" && !text ? "no due date" : `"${text.slice(0, 160)}${text.length > 160 ? "…" : ""}"`}`]),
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
      // Deleted by someone else: with no text typed, there is nothing to keep (a date is not kept,
      // and is not sent to a card that is gone).
      if (!TEXT_FIELDS.some((field) => savers[field].unsaved)) {
        app.toast(`That card was deleted.${dueLost()}`);
        discardAndClose();
        return;
      }
      if (!gone) {
        gone = true;
        exit = null;
        for (const field of TEXT_FIELDS) {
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
      savers[field].follow(draft.taken[field]?.value ?? boardText(current, field));
    }
    for (const field of TEXT_FIELDS) {
      if (boxes[field].value !== savers[field].text) boxes[field].value = savers[field].text;
      boxes[field].readOnly = !editable();
    }
    drawDue();
    fitTitle();
    keeping(panel, () => {
      drawNotice();
      drawControls(current);
    }, undefined, focus);
  }

  // What a deleted card's panel says of a due date entered and not saved.
  function dueLost(): string {
    if (!savers.due.unsaved && !dueTyped) return "";
    const entered = dueTyped ? readDue() : savers.due.text;
    return isDate(entered) ? ` The due date you entered, ${entered}, was not saved.` : " The due date you were entering was not saved.";
  }

  // Whether anything typed or entered is not on the board yet: unsaved, refused, or in conflict.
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

    const propsSig = JSON.stringify([locked, meta.states, meta.labels, meta.people, current.state, current.archived, current.labels, current.assignees]);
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

    // Everything but the due date's row, which stays (see `drawDue`).
    for (const child of [...props.children]) if (child !== dueKey && child !== dueRow) child.remove();
    dueKey.before(
      el("div", { class: "k" }, ["State"]), el("div", { class: "v" }, [stateSelect]),
      el("div", { class: "k" }, ["Labels"]), el("div", { class: "v" }, labelRow.length ? labelRow : [el("span", { class: "empty-note" }, ["No labels yet: add them in Board settings."])]),
      el("div", { class: "k" }, ["Assignees"]), el("div", { class: "v" }, [...peopleRow, addPerson]),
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
    // Closing is done with the due date box: what it holds is read now, before the panel locks.
    void commitDue();
    stalled = false;
    const run = async (): Promise<boolean> => {
      const slow = setTimeout(() => {
        if (!exit || closed) return;
        exit.slow = true;
        render("discard");
      }, SLOW_EXIT_MS);
      try {
        const settled = await settle(FIELDS.map((field) => savers[field]), flush, () => gone || closed || !card(), whenClosed);
        if (closed) return true;
        if (settled !== "saved") {
          exit = null;
          stalled = settled === "stalled";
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

  // Sends what is typed and not sent: the text fields, and the due date as its box holds it.
  async function flush(): Promise<void> {
    await Promise.all([save("title"), save("description"), dueTyped ? commitDue() : save("due")]);
  }

  function showWhy(): void {
    render();
    if (gone) return;
    const field = FIELDS.find((each) => savers[each].conflict) ?? FIELDS.find((each) => savers[each].error !== null) ?? FIELDS.find((each) => savers[each].unsaved);
    focusIn(notice.querySelector<HTMLElement>("button") ?? (field === "due" ? dueInput : field ? boxes[field] : panel));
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
