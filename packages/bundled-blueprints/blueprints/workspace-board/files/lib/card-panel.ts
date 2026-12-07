// The card panel: everything about one card, editable, beside the board.
//
// Fields that are picked (state, labels, assignees, due date) are sent as they change. Text
// (title, description) is sent a moment after typing stops, or when the field loses focus, as a
// compare-and-set against the text it was based on: if someone else changed it meanwhile, nothing
// is overwritten and the panel asks whether to keep this text or take theirs. While a field is not
// being edited, it follows the board live.

import { el, icon, promptInline } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, avatar, formatMoment, iconButton, personAvatar } from "./app.ts";
import { ICONS } from "./icons.ts";
import { cycleTime, formatDuration, leadTime } from "./metrics.ts";
import { categoryOf, stateName } from "./model.ts";
import { CATEGORY_NAMES } from "./palette.ts";
import type { Card, Conflict, Transition } from "./protocol.ts";

/** How long after the last keystroke typed text is saved. */
export const TEXT_SAVE_MS = 700;

type TextField = "title" | "description";

/** The open card panel. */
export interface CardPanel {
  cardId: string;
  /** Redraw from the state, keeping what is being typed. */
  render(): void;
  /** Save typed text now (the page is going away, or the panel is closing). */
  flush(): Promise<void>;
  /** Close the panel, saving typed text first unless `saving` is false. */
  close(saving?: boolean): void;
}

export function openCardPanel(app: App, cardId: string, onClose: () => void): CardPanel {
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
  const panel = el("div", { class: "panel", role: "dialog", "aria-modal": "true", "aria-labelledby": "card-panel-title" }, [
    el("div", { class: "panel-head" }, [heading, presence, iconButton("icon-btn", "Close (Esc)", ICONS.close, () => close())]),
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
  scrim.addEventListener("click", () => close());

  // The text each field was based on (the board's, when last taken), and the save waiting to go.
  const base: Record<TextField, string> = { title: "", description: "" };
  const fields: Record<TextField, HTMLTextAreaElement> = { title, description };
  const timers: Partial<Record<TextField, ReturnType<typeof setTimeout>>> = {};
  let conflicts: Conflict[] = [];
  let confirmingDelete = false;
  let closed = false;

  const card = (): Card | undefined => app.state.cards.get(cardId);
  const dirty = (field: TextField) => fields[field].value !== base[field];

  for (const field of ["title", "description"] as const) {
    fields[field].addEventListener("input", () => {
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

  // `against` is the text the server last reported, when the person chose to replace it.
  async function save(field: TextField, against?: string): Promise<void> {
    clearTimeout(timers[field]);
    const current = card();
    if (!current || !dirty(field)) return;
    let value = fields[field].value;
    if (field === "title") {
      value = value.replace(/\s+/g, " ").trim();
      if (!value) {
        fields.title.value = base.title;
        app.toast("A card needs a title.");
        return;
      }
    }
    const was = against ?? base[field];
    const sent = fields[field].value;
    const result = await app.edit([{ op: "updateCard", id: cardId, [field]: value, was: { [field]: was } }]);
    if (!result || closed) return;
    if (result.conflicts.length) {
      conflicts = [...conflicts.filter((each) => each.field !== field), ...result.conflicts.filter((each) => each.field === field)];
    } else {
      conflicts = conflicts.filter((each) => each.field !== field);
      base[field] = value;
      // What was typed since this save went stays dirty against what it saved.
      if (fields[field].value === sent) fields[field].value = value;
    }
    render();
  }

  function drawNotice(): void {
    const conflict = conflicts[0];
    notice.hidden = !conflict;
    if (!conflict) return;
    const label = conflict.field === "title" ? "title" : "description";
    notice.replaceChildren(
      el("strong", {}, [`Someone else changed the ${label} while you were editing.`]),
      el("div", {}, [`Yours is still in the box. Theirs: "${(conflict.current ?? "").slice(0, 160)}${(conflict.current ?? "").length > 160 ? "…" : ""}"`]),
      el("div", { class: "row" }, [
        el("button", { class: "btn small primary", type: "button", onclick: () => void save(conflict.field as TextField, conflict.current ?? "") }, ["Keep mine"]),
        el("button", {
          class: "btn small",
          type: "button",
          onclick: () => {
            // The server's text, which this page may not have been told of yet.
            base[conflict.field as TextField] = conflict.current ?? "";
            fields[conflict.field as TextField].value = conflict.current ?? "";
            conflicts = conflicts.filter((each) => each !== conflict);
            render();
          },
        }, ["Use theirs"]),
      ]),
    );
  }

  function render(): void {
    const current = card();
    if (!current) {
      app.toast("That card was deleted.");
      close(false);
      return;
    }
    const { meta } = app.state;
    heading.textContent = current.archived ? "Archived card" : "Card";
    panel.setAttribute("aria-label", `Card: ${current.title}`);
    // Text follows the board unless it is being edited; a conflict waits for the person's answer.
    for (const field of ["title", "description"] as const) {
      if (!dirty(field) && !conflicts.some((each) => each.field === field)) {
        base[field] = current[field];
        if (fields[field].value !== current[field]) fields[field].value = current[field];
      }
    }
    fitTitle();
    drawNotice();

    const viewers = app.viewersOf(cardId);
    presence.replaceChildren(...viewers.map((viewer) => avatar(viewer.name, viewer.color, "sm")));
    presence.title = viewers.length ? `Also here: ${viewers.map((viewer) => viewer.name).join(", ")}` : "";

    // State.
    const stateSelect = el("select", { class: "field", "aria-label": "State", disabled: current.archived });
    for (const state of meta.states) stateSelect.append(el("option", { value: state.id, selected: state.id === current.state }, [`${state.name} · ${CATEGORY_NAMES[state.category]}`]));
    if (!meta.states.some((state) => state.id === current.state)) stateSelect.append(el("option", { value: current.state, selected: true, disabled: true }, [stateName(meta, current.state)]));
    stateSelect.addEventListener("change", () => void app.edit([{ op: "moveCard", id: cardId, state: stateSelect.value, at: "bottom" }]));

    // Labels: every label, pressed when the card carries it.
    const labelRow = meta.labels.map((label) => {
      const on = current.labels.includes(label.id);
      const chip = el("button", { class: "toggle-chip", type: "button", "aria-pressed": String(on), style: { background: `var(--lbl-${label.color}-bg)`, color: `var(--lbl-${label.color}-fg)` } }, [on ? el("span", { html: icon(ICONS.check), style: { width: "12px", display: "inline-flex" } }) : null, label.name]);
      chip.addEventListener("click", () => void app.edit([{ op: "updateCard", id: cardId, ...(on ? { removeLabels: [label.id] } : { addLabels: [label.id] }) }]));
      return chip;
    });

    // Assignees: every person, pressed when assigned; and adding someone new.
    const peopleRow = meta.people.map((person) => {
      const on = current.assignees.includes(person.id);
      const chip = el("button", { class: "toggle-chip", type: "button", "aria-pressed": String(on), title: on ? `Unassign ${person.name}` : `Assign ${person.name}` }, [personAvatar(person, "sm"), person.name]);
      chip.addEventListener("click", () => void app.edit([{ op: "updateCard", id: cardId, ...(on ? { removeAssignees: [person.id] } : { addAssignees: [person.id] }) }]));
      return chip;
    });
    const addPerson = el("button", { class: "toggle-chip add", type: "button", html: icon(ICONS.plus) }, ["Person"]);
    addPerson.addEventListener("click", async () => {
      const name = (await promptInline("Who should this card be assigned to?", "", { placeholder: "Name", okLabel: "Assign" }))?.trim();
      if (!name) return;
      const existing = app.state.meta.people.find((person) => person.name.toLowerCase() === name.toLowerCase());
      const personId = existing?.id ?? app.newId("p");
      void app.edit([...(existing ? [] : [{ op: "addPerson" as const, person: { id: personId, name: name.slice(0, 60) } }]), { op: "updateCard", id: cardId, addAssignees: [personId] }]);
    });

    // Due date.
    const dueInput = el("input", { class: "field", type: "date", value: current.due ?? "", "aria-label": "Due date" });
    dueInput.addEventListener("change", () => {
      const value = dueInput.value || null;
      if (value !== current.due) void app.edit([{ op: "updateCard", id: cardId, due: value }]);
    });
    const clearDue = current.due ? iconButton("icon-btn", "Clear the due date", ICONS.close, () => void app.edit([{ op: "updateCard", id: cardId, due: null }])) : null;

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
        el("span", { style: { flex: "1 1 auto" } }, ["Delete this card for everyone? It leaves the reports too. Archive keeps it in them."]),
        el("button", { class: "btn small danger solid", type: "button", onclick: () => {
          void app.edit([{ op: "deleteCard", id: cardId }]);
          app.announce(`Deleted "${current.title}".`);
          close(false);
        } }, ["Delete"]),
        el("button", { class: "btn small", type: "button", onclick: () => { confirmingDelete = false; render(); } }, ["Cancel"]),
      ]));
    } else {
      foot.append(
        current.archived
          ? el("button", { class: "btn", type: "button", html: icon(ICONS.restore), onclick: () => void app.edit([{ op: "restoreCard", id: cardId }]) }, ["Restore to board"])
          : el("button", { class: "btn", type: "button", html: icon(ICONS.archive), onclick: () => {
            void app.edit([{ op: "archiveCard", id: cardId }]);
            app.announce(`Archived "${current.title}".`);
            close(false);
          } }, ["Archive"]),
        el("span", { style: { flex: "1 1 auto" } }),
        el("button", { class: "btn danger", type: "button", html: icon(ICONS.trash), onclick: () => { confirmingDelete = true; render(); } }, ["Delete…"]),
      );
    }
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
      close();
    }
    // Keep Tab inside the panel while it is open.
    if (event.key === "Tab") {
      const focusable = [...panel.querySelectorAll<HTMLElement>("button, input, select, textarea")].filter((each) => !(each as HTMLButtonElement).disabled && each.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };
  document.addEventListener("keydown", onKey);

  async function flush(): Promise<void> {
    await Promise.all([save("title"), save("description")]);
  }

  function close(saving = true): void {
    if (closed) return;
    if (saving) void flush();
    closed = true;
    for (const timer of Object.values(timers)) clearTimeout(timer);
    document.removeEventListener("keydown", onKey);
    scrim.remove();
    panel.remove();
    onClose();
    if (returnFocus?.isConnected) returnFocus.focus();
  }

  render();
  title.focus();
  title.setSelectionRange(title.value.length, title.value.length);
  return { cardId, render, flush, close };
}
