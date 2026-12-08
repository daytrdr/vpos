// What the editor's parts share: the state they draw, the actions they call back into the shell
// for, and small helpers for people, labels, dates and menus. The shell (client.ts) builds the
// `App`; the board (board-view.ts), the card panel (card-panel.ts), the settings and archive
// panels (panels.ts) and the reports (reports-view.ts) are each handed it.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { ICONS } from "./icons.ts";
import type { BoardMeta, BoardOp, Card, EditResult, GadgetStub, Label, Person } from "./protocol.ts";

/** What the board shows: everything the server said, with this page's own edits on top until it answers. */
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
   * Apply `ops` now and send them; resolves to the server's answer, or `null` when it refused (said
   * in a toast, which `refused` may reword at the time).
   */
  edit(ops: BoardOp[], options?: { refused?: (reason: string) => string }): Promise<EditResult | null>;
  /** The board's revision as the server last told this page (without this page's unanswered edits). */
  synced(): number;
  openCard(id: string): void;
  /** Redraw what shows the state. */
  refresh(): void;
  toast(message: string): void;
  /** Say `message` to a screen reader. */
  announce(message: string): void;
  /** The others here who have `cardId` open. */
  viewersOf(cardId: string): Here[];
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

/* ── Redrawing ──────────────────────────────────────────────────────────── */

const KEPT = "button, input, select, textarea, summary, a[href], [tabindex]";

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
 * (`<details>`) were open. When the control is gone, or its key no longer says which one it was,
 * focus goes to `fallback` (default: the container itself), never to another thing's control.
 */
export function keeping(container: HTMLElement, draw: () => void, fallback?: HTMLElement): void {
  const active = document.activeElement;
  const focused = active && active !== container && container.contains(active) && active.matches(KEPT) ? keyOf(active) : null;
  const open = [...container.querySelectorAll<HTMLDetailsElement>("details")].filter((each) => each.open).map((each) => keyOf(each));
  draw();
  for (const key of open) {
    const details = findOne(container, key, "details") as HTMLDetailsElement | undefined;
    if (details) details.open = true;
  }
  if (focused === null || active!.isConnected) return;
  const target = findOne(container, focused, KEPT);
  if (target) return target.focus({ preventScroll: true });
  const home = fallback?.isConnected ? fallback : container;
  if (home === container && !home.hasAttribute("tabindex")) home.tabIndex = -1;
  home.focus({ preventScroll: true });
}

/* ── Menus ──────────────────────────────────────────────────────────────── */

/** One entry of a popup menu. */
export type MenuEntry =
  | { label: string; icon?: string; onSelect: () => void; checked?: boolean; danger?: boolean; disabled?: boolean; key?: string; swatch?: HTMLElement }
  | { separator: true }
  | { title: string }
  | { element: HTMLElement };

let openMenu: { root: HTMLElement; close: () => void } | null = null;

/** Close the open popup menu, if any. */
export function closeMenu(): void {
  openMenu?.close();
}

/**
 * Open a popup menu under `anchor` (or at a point). Arrow keys move between items, Escape closes
 * it and returns focus to the anchor, and a click outside closes it.
 */
export function showMenu(anchor: HTMLElement | { x: number; y: number }, entries: MenuEntry[], label: string): HTMLElement {
  closeMenu();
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
      if (anchor instanceof HTMLElement) anchor.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if ((document.activeElement as HTMLElement | null)?.tagName === "INPUT" && event.key === "ArrowUp") return;
      event.preventDefault();
      const next = event.key === "ArrowDown" ? (at + 1) % enabled.length : (at - 1 + enabled.length) % enabled.length;
      enabled[next < 0 ? 0 : next]?.focus();
    } else if (event.key === "Tab") {
      close();
    }
  };
  function close(): void {
    if (openMenu?.root !== root) return;
    openMenu = null;
    root.remove();
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
  }
  openMenu = { root, close };
  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("keydown", onKey, true);
  const first = root.querySelector<HTMLElement>("input") ?? items.find((item) => !item.disabled);
  first?.focus();
  return root;
}

/** A toolbar or panel button with an icon and an accessible name. */
export function iconButton(className: string, title: string, paths: string, onClick: (event: MouseEvent) => void, label?: string): HTMLButtonElement {
  const button = el("button", { class: className, type: "button", title, "aria-label": title, html: icon(paths) });
  if (label) button.append(el("span", {}, [label]));
  button.addEventListener("click", onClick);
  return button;
}
