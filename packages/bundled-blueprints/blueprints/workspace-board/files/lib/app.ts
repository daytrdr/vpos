// What the editor's parts share: the state they draw, the actions they call back into the shell
// for, and small helpers for people, labels, dates and menus. The shell (client.ts) builds the
// `App`; the board (board-view.ts), the card panel (card-panel.ts), the settings and archive
// panels (panels.ts) and the reports (reports-view.ts) are each handed it.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { ICONS } from "./icons.ts";
import { KEPT, focusIn, openModal, usable } from "./modal.ts";
import type { BoardMeta, BoardOp, Card, EditResult, GadgetStub, Label, Person } from "./protocol.ts";

/**
 * What the board shows: everything the server said, with this page's own edits to what is already
 * there (moves, renames, removals) on top until the board confirms them. Something this page adds
 * is not shown until the board has it, like anyone else's addition.
 */
export interface AppState {
  meta: BoardMeta;
  cards: Map<string, Card>;
  view: "board" | "reports";
  /** The board's filter: text, and label and person ids (any of each). */
  filter: { text: string; labels: Set<string>; people: Set<string> };
  /** The person on the board this viewer said they are, if any. */
  me: string | null;
  /** A browser export: nothing is editable. */
  readOnly: boolean;
}

/** Someone else here, as presence draws them. */
export interface Here {
  clientId: string;
  name: string;
  color: string;
  cardId: string | null;
}

/** The shell, as the parts see it. */
export interface App {
  state: AppState;
  gadget: GadgetStub;
  clientId: string;
  /**
   * Send `ops` (shown at once unless they add something); resolves once the board has them, or
   * `null` when it refused (said in a toast) or did not answer (kept in a notice: see `hold`).
   */
  edit(ops: BoardOp[]): Promise<EditResult | null>;
  /**
   * As `edit`, but the outcome is answered for the control that sent it to show: the board's
   * answer, why it refused, or `Unconfirmed` when the board did not answer. Resolves once the
   * outcome is known: its answer, its own change event or a snapshot listing it, whichever comes
   * first, confirms it; a failed answer that leaves the outcome unknown (the connection broke) is
   * settled by reading the board again, then by sending it again under the same id, and only then
   * answered `Unconfirmed`.
   */
  attempt(ops: BoardOp[]): Promise<Outcome>;
  /** Keep `text` and why it was refused where the person will see it, with what can be done (see `Notice`). */
  notice(notice: Notice): void;
  /**
   * Keep an edit the board did not answer in a notice of its own ("Not confirmed: `what`"), with
   * `text` if it carries typed text, Try again (under its id) and Discard, until it is settled.
   */
  hold(edit: Unconfirmed, what: string, text?: string): void;
  /** The board's revision as the server last told this page (without this page's unanswered edits). */
  synced(): number;
  /**
   * Opens the card's panel (once what is typed in the one open is saved). With `assign`, its Person
   * dialog opens over it with that text. Answers whether that happened.
   */
  openCard(id: string, assign?: string): Promise<boolean>;
  /** Redraw what shows the state. */
  refresh(): void;
  toast(message: string): void;
  /** Say `message` to a screen reader. */
  announce(message: string): void;
  /** The others here who have `cardId` open. */
  viewersOf(cardId: string): Here[];
  /** Focus the board's search box (and show the board). */
  focusSearch(): void;
}

/**
 * Text an edit lost on its way (a prompt closed before the board refused it, a field whose row was
 * deleted), kept on screen, selectable, until dismissed.
 */
export interface Notice {
  /** What was not done, and why. */
  message: string;
  /** What was typed, to copy or use again. */
  text: string;
  /**
   * Something to do with it, such as opening the dialog again with it. `run` answers whether it
   * happened (the dialog opened, with the text in it); only then does the notice go.
   */
  action?: { label: string; run: () => boolean | Promise<boolean> };
}

/**
 * An edit given up with its outcome unknown: the board did not answer, and sending it again under
 * its id did not settle it either. The board may or may not have it. It is never sent again under
 * another id, and its text is never put back into a field to be sent as something new: it stays
 * its own thing, which `retry` sends again under its id (the board answers a retry as it answered
 * the first send, while it remembers it; see README.md, "Sending again"). A board that turns out
 * to have answered it after all (its change event, or a snapshot that lists it) settles it, and
 * `onSettled` is told.
 */
export interface Unconfirmed {
  /** Why it is not known, as a person reads it. */
  unconfirmed: string;
  /** Send it again under its id: answers as `App.attempt` does. */
  retry(): Promise<Outcome>;
  /** Called once if the board's answer turns up after all. */
  onSettled(listener: (outcome: EditResult | string) => void): void;
  /** Stop waiting for it: an answer that turns up later is ignored. */
  discard(): void;
}

/** How an edit ended: the board's answer, why it refused, or that it did not answer. */
export type Outcome = EditResult | string | Unconfirmed;

/** Whether `outcome` is an edit the board did not answer. */
export function isUnconfirmed(outcome: unknown): outcome is Unconfirmed {
  return typeof outcome === "object" && outcome !== null && "unconfirmed" in outcome;
}

/* ── People and labels ──────────────────────────────────────────────────── */

/** Up to two initials of a name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const letters = words.length === 1 ? Array.from(words[0]).slice(0, 2) : [Array.from(words[0])[0], Array.from(words[words.length - 1])[0]];
  return letters.join("").toUpperCase();
}

/** A stable colour for a person, from their id; dark enough for white initials in both themes. */
export function personColor(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 52% 44%)`;
}

/** An avatar: initials on a colour, named for assistive technology. */
export function avatar(name: string, color: string, size: "sm" | "md" | "lg" = "md"): HTMLElement {
  return el("span", { class: `avatar${size === "md" ? "" : " " + size}`, style: { background: color }, title: name, role: "img", "aria-label": name }, [initials(name)]);
}

export function personAvatar(person: Person, size: "sm" | "md" | "lg" = "md"): HTMLElement {
  return avatar(person.name, personColor(person.id), size);
}

/** A label chip, in the label's colour for the current theme. */
export function labelChip(label: Label): HTMLElement {
  return el("span", { class: "lbl", style: { background: `var(--lbl-${label.color}-bg)`, color: `var(--lbl-${label.color}-fg)` }, title: label.name }, [label.name]);
}

/* ── Dates ──────────────────────────────────────────────────────────────── */

/** Today's local date, `YYYY-MM-DD`. */
export function todayKey(now = Date.now()): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** How a due date stands: past it (and not done), within two days, or neither. */
export function dueStatus(due: string | null, done: boolean, now = Date.now()): "overdue" | "soon" | "normal" | null {
  if (!due) return null;
  if (done) return "normal";
  const today = todayKey(now);
  if (due < today) return "overdue";
  const soon = todayKey(now + 2 * 86_400_000);
  return due <= soon ? "soon" : "normal";
}

/** A due date as a card shows it: "Mar 5", with the year when it is not this year's. */
export function formatDue(due: string, now = Date.now()): string {
  const [y, m, d] = due.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  const sameYear = y === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

/** A moment as the card panel shows it. */
export function formatMoment(time: number): string {
  return new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/* ── Focus ──────────────────────────────────────────────────────────────── */

export { tabbable, usable } from "./modal.ts";

/* ── Redrawing ──────────────────────────────────────────────────────────── */

// What a control is called, to find it again once it has been drawn anew: its `data-keep` (what it
// is about and what it does, such as `restore:card-12`), else its kind and its label or text.
function keyOf(element: Element): string {
  const keep = element.getAttribute("data-keep");
  if (keep !== null) return keep;
  const text = element.tagName === "DETAILS" ? element.querySelector("summary")?.textContent : element.getAttribute("aria-label") ?? element.textContent;
  return `${element.tagName}|${(text ?? "").trim().slice(0, 80)}`;
}

// The one element in `container` called `key`; none when there is none or more than one, since
// then which of them is meant cannot be told.
function findOne(container: HTMLElement, key: string, selector: string): (Element & HTMLOrSVGElement) | undefined {
  const found = [...container.querySelectorAll(selector)].filter((each) => keyOf(each) === key);
  return found.length === 1 ? (found[0] as Element & HTMLOrSVGElement) : undefined;
}

/**
 * Run `draw`, which draws what is in `container` anew, keeping what the person was using there:
 * the control that had focus, found again by its key (see `keyOf`), and which disclosures
 * (`<details>`) were open. When the control is gone, disabled or hidden, or its key no longer says
 * which one it was, focus goes to `fallback` if it can take it, else to the dialog the container
 * is in (or the container itself): never to another thing's control, and never out of a dialog.
 * `focus` names the control to focus afterwards instead, by key, when the person's action moves
 * it (Delete… to Cancel).
 */
export function keeping(container: HTMLElement, draw: () => void, fallback?: HTMLElement, focus?: string): void {
  const active = document.activeElement;
  const inside = !!active && container.contains(active);
  const focused = focus ?? (inside && active !== container && active!.matches(KEPT) ? keyOf(active!) : null);
  const open = [...container.querySelectorAll<HTMLDetailsElement>("details")].filter((each) => each.open).map((each) => keyOf(each));
  draw();
  for (const key of open) {
    const details = findOne(container, key, "details") as HTMLDetailsElement | undefined;
    if (details) details.open = true;
  }
  if (focused === null) return;
  if (focus === undefined && usable(active) && document.activeElement === active) return;
  // Focus `draw` moved on purpose (to a box it opened) stays there.
  const now = document.activeElement;
  if (focus === undefined && now !== active && usable(now) && container.contains(now)) return;
  const target = findOne(container, focused, KEPT);
  if (usable(target) && focusIn(target, { preventScroll: true })) return;
  if (usable(fallback) && focusIn(fallback, { preventScroll: true })) return;
  const home = container.closest<HTMLElement>("[role='dialog']") ?? container;
  if (!home.hasAttribute("tabindex")) home.tabIndex = -1;
  focusIn(home, { preventScroll: true });
}

/**
 * Ask for one line of text in a modal dialog, and hand it to `submit`, which answers `null` once
 * the board has it, why it cannot, or `Unconfirmed` when the board did not answer. The dialog stays
 * open until then, saying `busy` ("Adding…"), with the text read-only, so what the answer is about
 * is what is shown; refused, the text stays, with the reason under it. Not answered, the dialog
 * says so and holds the edit as it was sent: the text stays read-only, Try again sends it again
 * under its id, and Discard gives it up and lets the text be changed. Cancel and Escape discard
 * the text; while the board has not answered they only close the dialog (the button says Close),
 * and if the answer then is a refusal or no answer, `late` is told the text and the answer, to keep
 * them somewhere the person will see; so is an edit held when the dialog closes. Opened over another
 * dialog (the card panel), it closes when that one does, and what was typed goes to `late`. Tab
 * stays in the dialog, and focus goes back where it was when it closes (or to `fallback()` when that
 * is gone). `maxLength` is the board's limit for the text, so the box takes no more; `inputMode`
 * picks the keyboard. `saved` is the text the board already has, when the dialog edits it: closed
 * from under the person, the dialog keeps its text in a notice unless it is empty or that (what
 * it opened with may be unsaved text, given back from a notice). Answers whether the board has the text.
 */
export function ask(
  message: string,
  initial: string,
  options: { okLabel: string; busy: string; placeholder?: string; maxLength?: number; inputMode?: "numeric"; saved?: string; fallback?: () => HTMLElement | null | undefined; late?: (text: string, answer: string | Unconfirmed) => void },
  submit: (value: string) => Promise<string | null | Unconfirmed> | string | null,
): Promise<boolean> {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // A redraw may have drawn the opener anew meanwhile: found again by its `data-keep`.
  const openerKey = opener?.dataset.keep;
  const openerNow = () => (usable(opener) ? opener : [...document.querySelectorAll<HTMLElement>("[data-keep]")].find((each) => each.dataset.keep === openerKey && usable(each)));
  return new Promise((resolve) => {
    const input = el("input", { value: initial, placeholder: options.placeholder ?? "", "aria-label": message, ...(options.maxLength !== undefined && { maxlength: String(options.maxLength) }), ...(options.inputMode && { inputmode: options.inputMode }) });
    const error = el("div", { class: "field-error", role: "alert", hidden: true });
    const status = el("div", { class: "prompt-status", role: "status" });
    const ok = el("button", { class: "text-btn primary", type: "button" }, [options.okLabel]);
    const cancel = el("button", { class: "text-btn", type: "button" }, ["Cancel"]);
    const card = el("div", { class: "prompt-card", role: "dialog", "aria-modal": "true", "aria-label": message, tabindex: "-1" }, [
      el("div", { class: "muted" }, [message]), input, error, status, el("div", { class: "composer-actions" }, [cancel, ok]),
    ]);
    const overlay = el("div", { class: "prompt-overlay" }, [card]);
    let busy = false;
    // The edit sent that the board did not answer, held as it was sent.
    let held: Unconfirmed | null = null;
    let settled = false;
    document.body.append(overlay);
    const modal = openModal(card, {
      onEscape: () => dismiss(),
      opener,
      fallback: () => openerNow() ?? options.fallback?.(),
      // Closed with what it was opened from: what was typed is kept by `late`.
      onParentClose: () => {
        const text = input.value;
        overlay.remove();
        modal.close({ focus: false });
        if (held) options.late?.(text, held);
        else if (!busy && text.trim() && text.trim() !== options.saved?.trim()) options.late?.(text, "It was closed with what it was opened from, before it was sent.");
        if (!busy) finish(false);
      },
    });
    const finish = (has: boolean) => {
      if (settled) return;
      settled = true;
      resolve(has);
    };
    const hide = () => {
      if (!modal.open) return;
      overlay.remove();
      modal.close();
    };
    // Cancel, Escape, or Close while the board has not answered. An edit held goes to `late`.
    const dismiss = () => {
      const text = input.value;
      hide();
      if (held) {
        options.late?.(text, held);
        held = null;
      }
      if (!busy) finish(false);
    };
    const draw = () => {
      input.readOnly = busy || held !== null;
      ok.disabled = busy;
      ok.textContent = held ? "Try again" : options.okLabel;
      cancel.textContent = busy ? "Close" : held ? "Discard" : "Cancel";
      status.textContent = busy ? options.busy : "";
    };
    const send = async () => {
      if (busy) return;
      const text = input.value;
      const retrying = held;
      busy = true;
      error.hidden = true;
      draw();
      let answer: string | null | Unconfirmed;
      try {
        if (retrying) {
          const outcome = await retrying.retry();
          answer = typeof outcome === "string" || isUnconfirmed(outcome) ? outcome : null;
        } else {
          answer = await submit(text);
        }
      } catch (thrown) {
        answer = thrown instanceof Error ? thrown.message : String(thrown);
      }
      busy = false;
      held = null;
      if (answer === null) {
        hide();
        return finish(true);
      }
      if (!modal.open) {
        options.late?.(text, typeof answer === "string" ? capital(answer) : answer);
        return finish(false);
      }
      if (isUnconfirmed(answer)) {
        held = answer;
        // Answered after all (its change event, or a snapshot that lists it): settled here too.
        answer.onSettled((outcome) => {
          if (held !== answer || !modal.open) return;
          held = null;
          if (typeof outcome !== "string") {
            hide();
            return finish(true);
          }
          draw();
          shown(capital(outcome));
        });
      }
      draw();
      shown(capital(typeof answer === "string" ? answer : `Not confirmed: ${answer.unconfirmed}`));
    };
    const shown = (said: string) => {
      error.textContent = said;
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
      focusIn(input);
    };
    ok.addEventListener("click", () => void send());
    cancel.addEventListener("click", () => {
      if (!held) return dismiss();
      // Discard: the edit is given up, and the text is the person's to change.
      held.discard();
      held = null;
      error.hidden = true;
      input.removeAttribute("aria-invalid");
      draw();
      focusIn(input);
    });
    input.addEventListener("input", () => {
      error.hidden = true;
      input.removeAttribute("aria-invalid");
    });
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.target === input && !event.isComposing) {
        event.preventDefault();
        void send();
      }
    });
    draw();
    focusIn(input);
    input.select();
  });
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/* ── Menus ──────────────────────────────────────────────────────────────── */

/** One entry of a popup menu. */
export type MenuEntry =
  | { label: string; icon?: string; onSelect: () => void; checked?: boolean; danger?: boolean; disabled?: boolean; key?: string; swatch?: HTMLElement }
  | { separator: true }
  | { title: string }
  | { element: HTMLElement };

let openMenu: { root: HTMLElement; close: () => void; opener: HTMLElement | null } | null = null;

/** Close the open popup menu, if any. */
export function closeMenu(): void {
  openMenu?.close();
}

/**
 * Open a popup menu under `anchor` (or at a point). Arrow keys move between items, and a click
 * outside closes it. However it closes with focus in it (choosing an item, Escape, Tab,
 * `closeMenu`), focus goes back to the anchor, or for a menu opened at a point to what had focus
 * when it opened; an item acts after that, so one that opens something else takes focus from there.
 */
export function showMenu(anchor: HTMLElement | { x: number; y: number }, entries: MenuEntry[], label: string): HTMLElement {
  // A menu opened from another (a submenu) goes back where that one would have.
  const opener = openMenu?.opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  closeMenu();
  const back = () => {
    const home = anchor instanceof HTMLElement && usable(anchor) ? anchor : opener;
    if (usable(home)) focusIn(home);
  };
  const items: HTMLButtonElement[] = [];
  const root = el("div", { class: "menu", role: "menu", "aria-label": label });
  for (const entry of entries) {
    if ("separator" in entry) root.append(el("div", { class: "menu-sep", role: "separator" }));
    else if ("title" in entry) root.append(el("div", { class: "menu-title" }, [entry.title]));
    else if ("element" in entry) root.append(entry.element);
    else {
      const item = el("button", {
        class: `menu-item${entry.danger ? " danger" : ""}`,
        type: "button",
        role: entry.checked === undefined ? "menuitem" : "menuitemcheckbox",
        ...(entry.checked !== undefined && { "aria-checked": String(entry.checked) }),
        disabled: entry.disabled ?? false,
      });
      if (entry.checked !== undefined) item.append(el("span", { class: "tick", html: icon(ICONS.check) }));
      else if (entry.icon) item.append(el("span", { class: "tick", style: { opacity: "1", color: "var(--muted)" }, html: icon(entry.icon) }));
      if (entry.swatch) item.append(entry.swatch);
      item.append(el("span", { class: "grow" }, [entry.label]));
      if (entry.key) item.append(el("span", { class: "key" }, [entry.key]));
      item.addEventListener("click", (event) => {
        event.stopPropagation();
        // A checkbox item keeps the menu open, so several can be toggled.
        if (entry.checked === undefined) close();
        entry.onSelect();
      });
      items.push(item);
      root.append(item);
    }
  }
  document.body.append(root);
  const box = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : { left: anchor.x, bottom: anchor.y, right: anchor.x, top: anchor.y };
  const width = root.offsetWidth || 200;
  const height = root.offsetHeight || 0;
  const left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8));
  const top = box.bottom + 4 + height > window.innerHeight && box.top - height - 4 > 0 ? box.top - height - 4 : box.bottom + 4;
  Object.assign(root.style, { left: `${left}px`, top: `${top}px` });

  const onDown = (event: Event) => {
    if (!root.contains(event.target as Node) && event.target !== anchor) close();
  };
  const onKey = (event: KeyboardEvent) => {
    const enabled = items.filter((item) => !item.disabled);
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if ((document.activeElement as HTMLElement | null)?.tagName === "INPUT" && event.key === "ArrowUp") return;
      event.preventDefault();
      const next = event.key === "ArrowDown" ? (at + 1) % enabled.length : (at - 1 + enabled.length) % enabled.length;
      focusIn(enabled[next < 0 ? 0 : next]);
    } else if (event.key === "Tab") {
      event.preventDefault();
      close();
    }
  };
  // Closing with focus in the menu puts it back on the anchor (see `back`).
  function close(): void {
    if (openMenu?.root !== root) return;
    const active = document.activeElement;
    const had = !active || active === document.body || root.contains(active);
    openMenu = null;
    root.remove();
    if (had) back();
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
  }
  openMenu = { root, close, opener };
  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("keydown", onKey, true);
  const first = root.querySelector<HTMLElement>("input") ?? items.find((item) => !item.disabled);
  focusIn(first);
  return root;
}

/** A toolbar or panel button with an icon and an accessible name. */
export function iconButton(className: string, title: string, paths: string, onClick: (event: MouseEvent) => void, label?: string): HTMLButtonElement {
  const button = el("button", { class: className, type: "button", title, "aria-label": title, html: icon(paths) });
  if (label) button.append(el("span", {}, [label]));
  button.addEventListener("click", onClick);
  return button;
}
