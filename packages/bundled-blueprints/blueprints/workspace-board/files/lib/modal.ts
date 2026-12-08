// The page's modal dialogs -- the card panel, the settings and archive panels, and one-line
// prompts -- and the one place that decides which is on top, where Tab goes, what Escape does, and
// where focus goes. A dialog opened over another (a prompt over the card panel) is on top until it
// closes; only the top one keeps Tab and hears Escape, so two dialogs never fight over focus. A
// dialog opened over another belongs to it: it closes first when that one closes, and is told so
// (`onParentClose`), to keep what was typed in it. Nothing else on the page moves focus itself: it
// asks `focusIn`, which refuses to focus anything outside the top dialog while one is open (a menu
// over it aside), so focus never lands behind a dialog where Enter would act unseen. Menus keep
// their own keys while open.

/** What can take focus: the controls `keeping` and the Tab trap look for. */
export const KEPT = "button, input, select, textarea, summary, a[href], [tabindex]";

/** Whether `element` is on the page and can take focus: not disabled, not hidden, not inert. */
export function usable(element: Element | null | undefined): element is HTMLElement {
  if (!element?.isConnected || !(element instanceof HTMLElement || element instanceof SVGElement)) return false;
  if (element === document.body || element === document.documentElement) return false;
  if ((element as HTMLButtonElement).disabled) return false;
  return !element.closest("[hidden], [inert], [aria-hidden='true']");
}

/** The controls in `container` Tab can reach, in order. */
export function tabbable(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(KEPT)].filter((each) => each.tabIndex >= 0 && usable(each));
}

/** An open modal dialog. */
export interface Modal {
  readonly element: HTMLElement;
  /** Whether it is still open. */
  readonly open: boolean;
  /**
   * Take it off the page's dialogs (the caller removes its elements). Focus goes back to what had
   * it when it opened, or to `fallback`, or into the dialog now on top, unless `focus` is false
   * (the caller puts it somewhere itself) or a dialog above it is still open.
   */
  close(options?: { focus?: boolean }): void;
}

interface Entry {
  modal: Modal;
  element: HTMLElement;
  onEscape: () => void;
  opener: HTMLElement | null;
  fallback?: () => HTMLElement | null | undefined;
  /** The dialog that was on top when this one opened: this one closes with it. */
  parent: Entry | null;
  onParentClose?: () => void;
}

const stack: Entry[] = [];

// The dialogs still on the page, the top one last. A dialog taken off the page without being closed
// (the editor stopped under it) is dropped here, so it never keeps Tab or decides where focus goes.
function live(): Entry[] {
  for (let at = stack.length - 1; at >= 0; at--) if (!stack[at].element.isConnected) stack.splice(at, 1);
  if (!stack.length) listen(false);
  return stack;
}

/** The dialog on top, if any. */
export function topModal(): HTMLElement | null {
  return live().at(-1)?.element ?? null;
}

/** Whether a modal dialog is open. */
export function modalOpen(): boolean {
  return live().length > 0;
}

/**
 * Focus `element`, unless a dialog is open that it is not in (or a menu over it): then focus
 * stays where the dialog has it, and the element is not focused. Every focus the page moves goes
 * through here. Answers whether `element` has focus now.
 */
export function focusIn(element: HTMLElement | null | undefined, options?: FocusOptions): boolean {
  if (!element) return false;
  const top = topModal();
  if (top && !top.contains(element) && !element.closest(".menu")) return false;
  element.focus(options);
  return document.activeElement === element;
}

// Tab and Shift+Tab go round the top dialog's controls, from its last to its first and back, and
// from anywhere outside it (focus a redraw dropped) to its first.
function trapTab(container: HTMLElement, event: KeyboardEvent): void {
  const stops = tabbable(container);
  const active = document.activeElement;
  event.preventDefault();
  if (!stops.length) return container.focus();
  const inside = active instanceof HTMLElement && container.contains(active);
  const at = inside ? stops.indexOf(active) : -1;
  if (!inside) return stops[event.shiftKey ? stops.length - 1 : 0].focus();
  const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : at < 0 || at === stops.length - 1 ? 0 : at + 1;
  stops[next].focus();
}

// Tab is taken before anything else sees it; Escape only once it has reached the document
// unhandled, so that a field inside the dialog may use it first (to put its text back).
function onTab(event: KeyboardEvent): void {
  const top = live().at(-1);
  // A menu over the dialog keeps its own keys.
  if (top && event.key === "Tab" && !document.querySelector(".menu")) trapTab(top.element, event);
}

function onEscape(event: KeyboardEvent): void {
  const top = live().at(-1);
  if (!top || event.key !== "Escape" || event.defaultPrevented || document.querySelector(".menu")) return;
  event.preventDefault();
  top.onEscape();
}

function listen(on: boolean): void {
  if (on) {
    document.addEventListener("keydown", onTab, true);
    document.addEventListener("keydown", onEscape);
  } else {
    document.removeEventListener("keydown", onTab, true);
    document.removeEventListener("keydown", onEscape);
  }
}

/**
 * Make `element` (already on the page) a modal dialog: Tab stays in it and Escape calls `onEscape`
 * while it is on top. `opener` is where focus goes back to when it closes (by default what has
 * focus now); `fallback` where it goes when that is gone. Opened over another dialog, it belongs
 * to that one: when that one closes, this one is closed first, by `onParentClose` (which closes
 * it, keeping what it holds) or else at once, without moving focus.
 */
export function openModal(element: HTMLElement, options: { onEscape: () => void; opener?: HTMLElement | null; fallback?: () => HTMLElement | null | undefined; onParentClose?: () => void }): Modal {
  const opener = options.opener !== undefined ? options.opener : document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (!element.hasAttribute("tabindex")) element.tabIndex = -1;
  let open = true;
  const modal: Modal = {
    element,
    get open() {
      return open;
    },
    close({ focus = true } = {}) {
      if (!open) return;
      open = false;
      // What was opened over it closes with it, the newest first.
      for (const child of live().filter((each) => each.parent === entry).toReversed()) {
        if (child.onParentClose) child.onParentClose();
        if (child.modal.open) child.modal.close({ focus: false });
      }
      const at = stack.findIndex((each) => each.modal === modal);
      // Not found: its element left the page first and `live` dropped it; nothing was opened over it since.
      const wasTop = at < 0 || at === stack.length - 1;
      if (at >= 0) stack.splice(at, 1);
      const now = live().at(-1);
      if (!focus || !wasTop) return;
      const back = [entry.opener, entry.fallback?.()].find((each) => usable(each) && (!now || now.element.contains(each)));
      if (back) back.focus();
      else if (now) (tabbable(now.element)[0] ?? now.element).focus();
    },
  };
  const entry: Entry = {
    modal,
    element,
    onEscape: options.onEscape,
    opener,
    parent: live().at(-1) ?? null,
    ...(options.fallback && { fallback: options.fallback }),
    ...(options.onParentClose && { onParentClose: options.onParentClose }),
  };
  if (!live().length) listen(true);
  stack.push(entry);
  return modal;
}
