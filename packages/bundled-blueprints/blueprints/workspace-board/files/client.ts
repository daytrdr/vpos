// Board: a shared Kanban board with flow reports. Columns are states, each counted by the reports
// as not started, in progress or done; cards carry labels, assignees and a due date, and move by
// drag, keyboard or menu. Everyone with the gadget open edits it live.
//
// This file is the shell: the state, the toolbar, presence and identity, and the connection to the
// gadget's Durable Object. Every edit is a batch of operations (lib/model.ts) sent to the server
// under this page's id and the edit's number. An edit to what is already on the board (a move, a
// rename, a removal) is shown at once, on top of what the server last said; an edit that adds
// something is shown only once the server has it, like anyone else's addition. An edit is
// confirmed by whichever comes first of its answer, its own change event, or a snapshot that lists
// it; an answer that fails after that is ignored. One that fails before it with the outcome unknown
// (the connection broke) is settled by reading the board again, and, when the board does not list
// it, by sending it again under the same id; given up after that, it keeps its id for a person's
// "Try again" of the same ops. The server applies one id at most once (see `EditResult`), so
// neither resend can apply an edit twice. The parts it assembles are in
// lib/: the board (board-view.ts), the card panel (card-panel.ts), the settings and archive panels
// (panels.ts) and the reports (reports-view.ts).

import { el, icon, PROMPT_STYLES } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type Collaborator, PresenceReporter, PresenceRoster, collaboratorFor } from "@gadgets/bundled-blueprints/libraries/sync/client";
import { type App, type AppState, type Here, type MenuEntry, type Notice, avatar, closeMenu, iconButton, personColor, showMenu } from "./lib/app.ts";
import { type BoardView, createBoardView } from "./lib/board-view.ts";
import { type CardPanel, openCardPanel } from "./lib/card-panel.ts";
import { ICONS } from "./lib/icons.ts";
import { modalOpen } from "./lib/modal.ts";
import { BoardError, applyOps, parseOps, starterMeta } from "./lib/model.ts";
import { type SidePanel, openArchive, openSettings } from "./lib/panels.ts";
import { FieldSaver } from "./lib/saver.ts";
import type { BoardData, BoardEvent, BoardOp, ChangeEvent, EditResult, GadgetHost, GadgetStub, PresenceMessage, Snapshot, Viewing } from "./lib/protocol.ts";
import { type ReportsView, createReportsView } from "./lib/reports-view.ts";
import { APP_CSS } from "./lib/styles.ts";

/** How often the editor asks the server whether it is still subscribed and up to date. */
const HEARTBEAT_MS = 20_000;
/** How long an event may wait for the one before it before the board is read again. */
const GAP_MS = 2_000;
const TOAST_MS = 5_000;
/** How many times an edit whose answer was lost is sent again, under its id, before it is given up. */
const RESENDS = 2;
/** How many given-up edits keep their id for a person's retry of the same ops. */
const UNSETTLED_KEPT = 20;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One of this page's edits until its outcome is known. */
interface Pending {
  /** Its number: with the page's client id, its `senderId`. */
  n: number;
  ops: BoardOp[];
  /** Shown on the board meanwhile: an edit that adds nothing. */
  shown: boolean;
  done: boolean;
  /** Settle it with its outcome, once: the first of its answer, its event or a snapshot listing it. */
  finish(outcome: EditResult | string, quiet?: boolean): void;
}

/** The running editor: `stop` ends its timers and listeners. */
export interface Editor {
  stop(): void;
}

function randomId(): string {
  const letters = "abcdefghijkmnpqrstuvwxyz23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => letters[byte % letters.length]).join("");
}

// Why an edit was refused, as a person reads it: without the error's name or the op's place in the batch.
function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^(BoardError|Error): /, "").replace(/^ops\[\d+\] \(\w+\): /, "");
}

// Whether a failed edit was refused by the board (so it was not applied), rather than lost on the
// way with its outcome unknown. A refusal reaches the page named in its message.
function refused(error: unknown): boolean {
  return error instanceof BoardError || (error instanceof Error && error.message.startsWith("BoardError: "));
}

/** Whether the page is being rendered for a browser export (PDF), which is read-only. */
function exportFormat(): string | null {
  const format = (globalThis as { gadgetExportFormatId?: unknown }).gadgetExportFormatId;
  return typeof format === "string" ? format : null;
}

async function start(gadget: GadgetStub, _host: GadgetHost): Promise<Editor> {
  const clientId = "c" + randomId();
  const guest = collaboratorFor(clientId);
  const readOnly = exportFormat() !== null;
  const state: AppState = {
    meta: starterMeta(),
    cards: new Map(),
    view: "board",
    filter: { text: "", labels: new Set(), people: new Set() },
    me: null,
    readOnly,
  };
  // What the server last said, and this page's edits whose outcome is not known yet.
  let server: BoardData = { meta: state.meta, cards: state.cards };
  const pending: Pending[] = [];
  let edits = 0;
  // Edits given up with their outcome unknown, by their ops, to the number they were sent under: a
  // retry of the same ops goes under it again, so the board applies it once whichever of the two
  // reaches it.
  const unsettled = new Map<string, number>();
  let stopped = false;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let cardPanel: CardPanel | null = null;
  let sidePanel: SidePanel | null = null;

  /* ── Shell ────────────────────────────────────────────────────────────── */

  document.head.append(el("style", { text: APP_CSS + PROMPT_STYLES }));
  document.documentElement.lang ||= "en";

  const live = el("div", { class: "sr", role: "status", "aria-live": "polite" });
  const toastBox = el("div", { class: "toast", role: "alert", hidden: true });
  const sync = el("div", { class: "sync", role: "status", hidden: true }, ["Reconnecting…"]);
  const faces = el("div", { class: "faces", "aria-label": "Who else is here" });

  // The view buttons stay the same elements, so the one pressed keeps focus as the view changes.
  const viewButtons = {
    board: el("button", { type: "button", html: icon(ICONS.board), onclick: () => setView("board") }, ["Board"]),
    reports: el("button", { type: "button", html: icon(ICONS.chart), onclick: () => setView("reports") }, ["Reports"]),
  };
  const viewTabs = el("div", { class: "seg", role: "group", "aria-label": "View" }, [viewButtons.board, viewButtons.reports]);
  const search = el("input", { class: "search", type: "search", placeholder: "Filter cards", "aria-label": "Filter cards by text" });
  const searchWrap = el("div", { class: "search-wrap" }, [el("span", { html: icon(ICONS.search) }), search]);
  const labelFilter = iconButton("tb labeled chip-filter", "Filter by label", ICONS.tag, (event) => filterMenu("labels", event.currentTarget as HTMLElement), "Labels");
  const peopleFilter = iconButton("tb labeled chip-filter", "Filter by assignee", ICONS.users, (event) => filterMenu("people", event.currentTarget as HTMLElement), "People");
  const youButton = el("button", { class: "tb labeled", type: "button", title: "Say who you are", "aria-haspopup": "menu" });
  youButton.addEventListener("click", () => identityMenu());
  const archiveButton = iconButton("tb", "Archived cards", ICONS.archive, () => void openSide("archive"));
  const settingsButton = iconButton("tb", "Board settings: states, labels, people", ICONS.settings, () => void openSide("settings"));
  const bar = el("header", { class: "bar" }, [
    viewTabs,
    el("div", { class: "sep" }),
    searchWrap,
    labelFilter,
    peopleFilter,
    el("div", { class: "bar-space" }),
    sync,
    faces,
    youButton,
    el("div", { class: "sep wide-only" }),
    archiveButton,
    settingsButton,
  ]);
  const main = el("main", { class: "main" });
  const notices = el("div", { class: "notices", role: "region", "aria-label": "Not saved" });
  const root = el("div", { id: "root" }, [bar, main, notices, live, toastBox]);
  document.body.append(root);
  if (readOnly) {
    bar.remove();
    document.documentElement.classList.add("board-export");
  }

  search.addEventListener("input", () => {
    state.filter.text = search.value;
    refresh();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && search.value) {
      search.value = "";
      state.filter.text = "";
      refresh();
    }
  });

  /* ── Presence and identity ────────────────────────────────────────────── */

  const roster = new PresenceRoster<Viewing>(clientId);
  function me(): Collaborator {
    const person = state.me === null ? undefined : state.meta.people.find((each) => each.id === state.me);
    return person ? { clientId, name: person.name, color: personColor(person.id) } : guest;
  }
  const reporter = new PresenceReporter<{ name: string; color: string; cardId: string | null }>(
    () => ({ name: me().name, color: me().color, cardId: cardPanel?.cardId ?? null }),
    (update) => gadget.setPresence(clientId, update),
  );

  function viewersOf(cardId: string): Here[] {
    return roster.entries().filter((entry) => entry.cursor?.cardId === cardId).map((entry) => ({ clientId: entry.clientId, name: entry.name, color: entry.color, cardId }));
  }

  function drawPresence(): void {
    const people = roster.entries();
    faces.replaceChildren(...people.slice(0, 6).map((entry) => avatar(entry.name, entry.color, "sm")));
    if (people.length > 6) faces.append(el("span", { class: "avatar sm", style: { background: "var(--muted)" } }, [`+${people.length - 6}`]));
    faces.title = people.length ? `Also here: ${people.map((entry) => entry.name).join(", ")}` : "";
    faces.setAttribute("aria-label", people.length ? `Also here: ${people.map((entry) => entry.name).join(", ")}` : "Nobody else is here");
    const who = me();
    youButton.replaceChildren(avatar(who.name, who.color, "sm"), el("span", {}, [state.me === null ? "Who are you?" : who.name]));
    youButton.title = state.me === null ? "You are a guest. Say who you are so others see your name and you can find your cards." : `You are ${who.name}`;
  }

  // The name typed into "Who are you?", kept while the page is open until the board has it, and why it was refused.
  const typedName = new FieldSaver("", {
    prepare: (typed) => (typed.trim() ? { value: typed.trim().slice(0, 60) } : { revert: true }),
    send: async (value) => {
      const existing = state.meta.people.find((person) => person.name.toLowerCase() === value.toLowerCase());
      if (existing) {
        becomeMe(existing.id);
        return { ok: true };
      }
      // Who this is becomes known once the board has said which id it gave.
      const answer = await attempt([{ op: "addPerson", person: { name: value } }]);
      if (typeof answer === "string") return { refused: answer };
      if (answer.created[0]) becomeMe(answer.created[0]);
      return { ok: true };
    },
    changed: () => {
      // Added: the box is empty for next time. Refused: the menu opens again with the name and why,
      // unless something else is open, which a menu would cover.
      if (typedName.error === null) return typedName.follow("");
      if (!document.querySelector(".menu") && !modalOpen()) identityMenu();
      else toast(`You were not added: ${typedName.error} Your name is kept in the You menu.`);
    },
  });

  function identityMenu(): void {
    const name = el("input", { class: "field", placeholder: "Your name", "aria-label": "Your name", maxlength: "60", value: typedName.text });
    const why = el("div", { class: "field-error", role: "alert", hidden: typedName.error === null, style: { maxWidth: "260px", marginTop: "4px" } }, [typedName.error ?? ""]);
    if (typedName.error !== null) name.setAttribute("aria-invalid", "true");
    name.addEventListener("input", () => {
      typedName.input(name.value);
      why.hidden = true;
      name.removeAttribute("aria-invalid");
    });
    const join = () => {
      if (!name.value.trim()) return;
      closeMenu();
      void typedName.save();
    };
    name.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        join();
      }
    });
    const entries: MenuEntry[] = [
      { title: "Who are you?" },
      { element: el("p", { class: "empty-note", style: { margin: "0 9px 4px", maxWidth: "260px" } }, ["The board does not know who is viewing it. Pick your name so others see it beside you, and so you can filter to your cards. It is kept while this page is open."]) },
      ...state.meta.people.map((person): MenuEntry => ({ label: person.name, checked: state.me === person.id, onSelect: () => { closeMenu(); becomeMe(person.id); } })),
      { element: el("div", { style: { padding: "4px 6px" } }, [name, why]) },
      { label: "Add me with this name", icon: ICONS.plus, onSelect: join },
      { separator: true },
      { label: `Stay a guest (${guest.name})`, checked: state.me === null, onSelect: () => { closeMenu(); becomeMe(null); } },
    ];
    showMenu(youButton, entries, "Who are you?");
  }

  function becomeMe(personId: string | null): void {
    state.me = personId;
    reporter.sendNow();
    refresh();
  }

  // `focus` names the item to focus when the menu opens again after one was toggled.
  function filterMenu(kind: "labels" | "people", anchor: HTMLElement, focus?: string): void {
    const chosen = state.filter[kind];
    const toggle = (id: string, label: string) => () => {
      if (chosen.has(id)) chosen.delete(id);
      else chosen.add(id);
      refresh();
      filterMenu(kind, anchor, label);
    };
    const entries: MenuEntry[] = kind === "labels"
      ? state.meta.labels.map((label): MenuEntry => ({
        label: label.name,
        checked: chosen.has(label.id),
        swatch: el("span", { class: "swatch", "aria-hidden": "true", style: { background: `var(--lbl-${label.color}-dot)`, width: "10px", height: "10px" } }),
        onSelect: toggle(label.id, label.name),
      }))
      : [
        ...(state.me !== null ? [{ label: "Assigned to me", checked: chosen.size === 1 && chosen.has(state.me), onSelect: () => { chosen.clear(); chosen.add(state.me!); refresh(); filterMenu(kind, anchor, "Assigned to me"); } } as MenuEntry, { separator: true } as MenuEntry] : []),
        ...state.meta.people.map((person): MenuEntry => ({ label: person.name, checked: chosen.has(person.id), onSelect: toggle(person.id, person.name) })),
      ];
    if (!entries.length) entries.push({ title: kind === "labels" ? "No labels yet" : "Nobody on the board yet" });
    if (chosen.size) entries.push({ separator: true }, { label: "Clear", onSelect: () => { chosen.clear(); refresh(); } });
    const menu = showMenu(anchor, entries, kind === "labels" ? "Filter by label" : "Filter by assignee");
    if (focus !== undefined) [...menu.querySelectorAll<HTMLElement>(".menu-item")].find((item) => item.querySelector(".grow")?.textContent === focus)?.focus();
  }

  /* ── The app the parts are handed ─────────────────────────────────────── */

  const app: App = {
    state,
    gadget,
    clientId,
    edit,
    attempt,
    synced: () => server.meta.revision,
    openCard,
    refresh,
    toast,
    announce,
    viewersOf,
    notice,
    focusSearch: () => {
      if (state.view !== "board") setView("board");
      search.focus();
    },
  };
  const board: BoardView = createBoardView(app);
  const reports: ReportsView = createReportsView(app);

  function drawToolbar(): void {
    // A filter cleared elsewhere (the board's "Clear filter") empties the box too.
    if (search.value !== state.filter.text) search.value = state.filter.text;
    for (const view of ["board", "reports"] as const) viewButtons[view].setAttribute("aria-pressed", String(state.view === view));
    for (const [button, chosen, word] of [[labelFilter, state.filter.labels, "Labels"], [peopleFilter, state.filter.people, "People"]] as const) {
      button.setAttribute("aria-pressed", String(chosen.size > 0));
      const count = button.querySelector(".count") ?? el("span", { class: "count" });
      count.textContent = String(chosen.size);
      if (chosen.size) button.append(count);
      else count.remove();
      button.title = chosen.size ? `${word}: ${chosen.size} chosen` : `Filter by ${word.toLowerCase()}`;
    }
    const filters = state.view === "board";
    searchWrap.hidden = !filters;
    labelFilter.hidden = !filters;
    peopleFilter.hidden = !filters;
    const archived = [...state.cards.values()].filter((card) => card.archived).length;
    archiveButton.title = archived ? `Archived cards (${archived})` : "Archived cards";
  }

  function setView(view: AppState["view"]): void {
    state.view = view;
    refresh();
  }

  function refresh(): void {
    if (stopped) return;
    // A person who was removed from the board is a guest again.
    if (state.me !== null && !state.meta.people.some((person) => person.id === state.me)) state.me = null;
    for (const kind of ["labels", "people"] as const) {
      const known = new Set((kind === "labels" ? state.meta.labels : state.meta.people).map((each) => each.id));
      for (const id of state.filter[kind]) if (!known.has(id)) state.filter[kind].delete(id);
    }
    drawToolbar();
    drawPresence();
    const shown = state.view === "board" ? board.root : reports.root;
    if (main.firstChild !== shown) main.replaceChildren(shown);
    if (state.view === "board") board.render();
    else reports.render();
    cardPanel?.render();
    sidePanel?.render();
  }

  // The card panel lets go once what is typed in it is saved; `false` when it stays open (a save
  // was refused or is in conflict), and then nothing else opens in its place.
  async function leaveCard(): Promise<boolean> {
    return cardPanel ? cardPanel.requestClose() : true;
  }

  async function openCard(id: string): Promise<void> {
    if (state.readOnly || !state.cards.has(id)) return;
    if (cardPanel?.cardId === id) return;
    if (!(await leaveCard()) || stopped || !state.cards.has(id)) return;
    sidePanel?.close();
    const panel = openCardPanel(app, id, (lostFocus) => {
      if (cardPanel === panel) cardPanel = null;
      reporter.sendNow();
      // What opened it is gone (the card was archived or deleted): focus goes to the board.
      if (lostFocus) {
        if (state.view === "board") board.focusNear(id);
        else viewButtons.reports.focus();
      }
    });
    cardPanel = panel;
    reporter.sendNow();
  }

  async function openSide(kind: SidePanel["kind"]): Promise<void> {
    const opener = kind === "settings" ? settingsButton : archiveButton;
    if (!(await leaveCard()) || stopped) return;
    const was = sidePanel?.kind;
    sidePanel?.close();
    if (was === kind) return;
    sidePanel = (kind === "settings" ? openSettings : openArchive)(app, () => (sidePanel = null), opener);
  }

  function toast(message: string): void {
    toastBox.textContent = message;
    toastBox.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastBox.hidden = true), TOAST_MS);
  }

  function announce(message: string): void {
    live.textContent = "";
    setTimeout(() => (live.textContent = message), 30);
  }

  // Text an edit lost on its way, with why and what can be done, until it is used or dismissed.
  function notice({ message, text, action }: Notice): void {
    const box = el("textarea", { readonly: true, rows: String(Math.min(4, text.split("\n").length)), "aria-label": "What you typed" });
    box.value = text;
    const item: HTMLElement = el("div", { class: "stranded", role: "group", "aria-label": message }, [
      el("strong", {}, [message]),
      box,
      el("div", { class: "row" }, [
        action ? el("button", { class: "btn small primary", type: "button", onclick: () => { item.remove(); action.run(); } }, [action.label]) : null,
        el("button", { class: "btn small", type: "button", onclick: () => item.remove() }, ["Dismiss"]),
      ]),
    ]);
    notices.append(item);
  }

  /* ── Edits ────────────────────────────────────────────────────────────── */

  // The board as shown: the server's, with this page's edits to what is already there on top until
  // their outcome is known. An edit that no longer applies (someone deleted its card) is simply
  // not shown; its answer says why.
  function recompute(): void {
    let data = server;
    for (const each of pending) {
      if (!each.shown) continue;
      try {
        const result = applyOps(data, each.ops, { now: Date.now() });
        if (!result.conflicts.length) data = result.data;
      } catch {
        // Shown as refused when the server says so.
      }
    }
    state.meta = data.meta;
    state.cards = data.cards;
  }

  async function edit(ops: BoardOp[]): Promise<EditResult | null> {
    const answer = await attempt(ops);
    if (typeof answer !== "string") return answer;
    toast(answer);
    return null;
  }

  // Send `ops`: the board's answer once the edit's outcome is known, or why it was refused.
  function attempt(ops: BoardOp[]): Promise<EditResult | string> {
    if (state.readOnly) return Promise.resolve("The board is read-only here.");
    let parsed: BoardOp[];
    try {
      parsed = parseOps(ops);
      applyOps(state, parsed, { now: Date.now() });
    } catch (error) {
      return Promise.resolve(reasonOf(error));
    }
    const key = JSON.stringify(parsed);
    const n = unsettled.get(key) ?? ++edits;
    unsettled.delete(key);
    // Something added has an id only once the board gives it one: it shows when the board has it.
    const shown = !parsed.some((op) => op.op === "addCard" || op.op === "addState" || op.op === "addLabel" || op.op === "addPerson");
    return new Promise((resolve) => {
      const entry: Pending = {
        n,
        ops: parsed,
        shown,
        done: false,
        finish(outcome, quiet = false) {
          if (entry.done) return;
          entry.done = true;
          const at = pending.indexOf(entry);
          if (at >= 0) pending.splice(at, 1);
          if (!quiet) {
            recompute();
            refresh();
          }
          resolve(outcome);
        },
      };
      pending.push(entry);
      if (shown) {
        recompute();
        refresh();
      }
      void deliver(entry);
    });
  }

  // Sends an edit and settles it by its answer, unless its event or a snapshot did first. An answer
  // lost on the way (anything but a refusal) is settled by the board read again after it was sent;
  // not listed there, the edit is sent again under the same id, and given up after `RESENDS`.
  async function deliver(entry: Pending): Promise<void> {
    for (let sends = 0; ; sends++) {
      try {
        const result = await gadget.applyOps(entry.ops, `${clientId}:${entry.n}`);
        if (result.change) takeChange(result.change);
        // An answer about a revision this page has not seen (a conflict, or a retry the board had
        // already applied): it missed an event.
        else if (result.revision > server.meta.revision) void connect();
        return entry.finish(result);
      } catch (error) {
        if (entry.done) return;
        if (refused(error)) return entry.finish(reasonOf(error));
        await connecting;
        await connect();
        if (entry.done || stopped) return;
        if (sends < RESENDS) continue;
        unsettled.set(JSON.stringify(entry.ops), entry.n);
        if (unsettled.size > UNSETTLED_KEPT) unsettled.delete(unsettled.keys().next().value!);
        return entry.finish(`The board did not answer (${reasonOf(error).replace(/\.$/, "")}). Trying again will not apply it twice.`);
      }
    }
  }

  /* ── Events from the server ───────────────────────────────────────────── */

  // Events that arrived ahead of one still missing, by revision. The revision taken is the
  // server board's (`server.meta.revision`): the board stores it, so it counts on across restarts.
  const held = new Map<number, ChangeEvent>();
  let gapTimer: ReturnType<typeof setTimeout> | undefined;
  let subscribing = false;

  function onEvent(event: BoardEvent): void {
    if (stopped) return;
    if (event.type === "presence") {
      takePresence(event.presence);
      return;
    }
    takeChange(event);
  }

  function takePresence(message: PresenceMessage): void {
    if (roster.apply(message)) {
      drawPresence();
      if (state.view === "board") board.render();
      cardPanel?.render();
    }
  }

  // Takes events in revision order: one ahead of a missing event waits for it, and if it never
  // comes the board is read again.
  function takeChange(event: ChangeEvent): void {
    if (event.revision <= server.meta.revision) return;
    held.set(event.revision, event);
    if (subscribing) return;
    drain();
  }

  function drain(): void {
    let took = false;
    for (let next = held.get(server.meta.revision + 1); next; next = held.get(server.meta.revision + 1)) {
      held.delete(next.revision);
      apply(next);
      took = true;
    }
    for (const key of held.keys()) if (key <= server.meta.revision) held.delete(key);
    clearTimeout(gapTimer);
    if (held.size) gapTimer = setTimeout(() => held.size && void connect(), GAP_MS);
    if (took) {
      recompute();
      refresh();
    }
  }

  function apply(event: ChangeEvent): void {
    const cards = new Map(server.cards);
    for (const card of event.cards) cards.set(card.id, card);
    for (const id of event.removed) cards.delete(id);
    server = { meta: event.meta ?? { ...server.meta, revision: event.revision }, cards };
    // This page's own edit is now in the server's board: it is confirmed.
    pending.find((each) => event.senderId === `${clientId}:${each.n}`)?.finish({ revision: event.revision, created: event.created ?? [], conflicts: [], change: event }, true);
  }

  function takeSnapshot(snapshot: Snapshot): void {
    server = { meta: snapshot.meta, cards: new Map(snapshot.cards.map((card) => [card.id, card])) };
    for (const key of held.keys()) if (key <= server.meta.revision) held.delete(key);
    // This page's edits the snapshot holds are confirmed, whether or not their change event
    // (perhaps dropped above, or lost) or their answer ever comes.
    for (const done of snapshot.applied ?? []) {
      pending.find((each) => done.senderId === `${clientId}:${each.n}`)?.finish({ revision: done.revision, created: done.created, conflicts: [], change: null }, true);
    }
    recompute();
    refresh();
  }

  let connecting: Promise<void> | null = null;
  function connect(): Promise<void> {
    connecting ??= (async () => {
      for (let tries = 0; !stopped; tries++) {
        subscribing = true;
        try {
          const who = me();
          const snapshot = await gadget.subscribe(onEvent, { clientId, name: who.name, color: who.color });
          if (stopped) return;
          subscribing = false;
          takeSnapshot(snapshot);
          drain();
          sync.hidden = true;
          reporter.sendNow();
          return;
        } catch (error) {
          subscribing = false;
          console.error("Board: could not reach the gadget", error);
          sync.hidden = false;
        }
        await sleep(Math.min(10_000, 500 * 2 ** tries));
      }
    })().finally(() => {
      connecting = null;
      subscribing = false;
    });
    return connecting;
  }

  // The server calls a plain function back, so nothing tells this page when the server has
  // forgotten it (the object restarted) or when an event went missing. It asks, and subscribes
  // again for a fresh snapshot when either happened.
  async function heartbeat(): Promise<void> {
    if (stopped || connecting || document.hidden) return;
    try {
      const pulse = await gadget.heartbeat(clientId);
      if (!pulse.subscribed || pulse.revision !== server.meta.revision) await connect();
      sync.hidden = true;
    } catch {
      sync.hidden = false;
      await connect();
    }
  }

  /* ── Start ────────────────────────────────────────────────────────────── */

  if (readOnly) {
    // An export draws the board once, as it stands, with nothing to edit and nobody to tell.
    try {
      takeSnapshot(await gadget.snapshot());
    } catch (error) {
      console.error("Board: could not read the board for export", error);
      refresh();
    }
    return { stop: () => root.remove() };
  }

  const beat = setInterval(() => void heartbeat(), HEARTBEAT_MS);
  const stopPresence = reporter.startHeartbeat(() => {
    if (roster.expire()) {
      drawPresence();
      if (state.view === "board") board.render();
    }
  });
  const onVisible = () => void heartbeat();
  document.addEventListener("visibilitychange", onVisible);
  // Text still waiting out its delay is sent before the page goes away.
  const onHide = () => void cardPanel?.flush();
  window.addEventListener("pagehide", onHide);
  const onKey = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement;
    const typing = target.closest("input, textarea, select, [contenteditable]");
    if (!typing && event.key === "/" && state.view === "board" && !cardPanel && !sidePanel) {
      event.preventDefault();
      search.focus();
    }
  };
  document.addEventListener("keydown", onKey);

  refresh();
  void connect();

  return {
    stop() {
      stopped = true;
      closeMenu();
      clearInterval(beat);
      clearTimeout(toastTimer);
      clearTimeout(gapTimer);
      stopPresence();
      board.stop();
      cardPanel?.close();
      sidePanel?.close();
      document.removeEventListener("visibilitychange", onVisible);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("pagehide", onHide);
      root.remove();
    },
  };
}

export default {
  main(gadget: GadgetStub, host: GadgetHost): Promise<Editor> {
    return start(gadget, host);
  },
};
