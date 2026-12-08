// Board: a shared Kanban board with flow reports. Columns are states, each counted by the reports
// as not started, in progress or done; cards carry labels, assignees and a due date, and move by
// drag, keyboard or menu. Everyone with the gadget open edits it live.
//
// This file is the shell: the state, the toolbar, presence and identity, and the connection to the
// gadget's Durable Object. Every edit is an operation (lib/model.ts) applied here at once and sent
// to the server, whose answer -- and everyone else's edits, as events numbered by the board's
// revision -- replace this
// page's guess. The parts it assembles are in lib/: the board (board-view.ts), the card panel
// (card-panel.ts), the settings and archive panels (panels.ts) and the reports (reports-view.ts).

import { el, icon, PROMPT_STYLES } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type Collaborator, PresenceReporter, PresenceRoster, collaboratorFor } from "@gadgets/bundled-blueprints/libraries/sync/client";
import { type App, type AppState, type Here, type MenuEntry, avatar, closeMenu, iconButton, personColor, showMenu } from "./lib/app.ts";
import { type BoardView, createBoardView } from "./lib/board-view.ts";
import { type CardPanel, openCardPanel } from "./lib/card-panel.ts";
import { ICONS } from "./lib/icons.ts";
import { BoardError, applyOps, isUnsaved, parseOps, starterMeta } from "./lib/model.ts";
import { type SidePanel, openArchive, openSettings } from "./lib/panels.ts";
import type { BoardData, BoardEvent, BoardOp, ChangeEvent, EditResult, GadgetHost, GadgetStub, PresenceMessage, Snapshot, Viewing } from "./lib/protocol.ts";
import { type ReportsView, createReportsView } from "./lib/reports-view.ts";
import { APP_CSS } from "./lib/styles.ts";

/** How often the editor asks the server whether it is still subscribed and up to date. */
const HEARTBEAT_MS = 20_000;
/** How long an event may wait for the one before it before the board is read again. */
const GAP_MS = 2_000;
const TOAST_MS = 5_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The running editor: `stop` ends its timers and listeners. */
export interface Editor {
  stop(): void;
}

function randomId(): string {
  const letters = "abcdefghijkmnpqrstuvwxyz23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) => letters[byte % letters.length]).join("");
}

/** What `ops` refer to: the ids (or names) of the cards, states, labels and people they name. */
function referencesIn(ops: BoardOp[]): unknown[] {
  return ops.flatMap((op): unknown[] => {
    const position = "before" in op || "after" in op ? [(op as { before?: unknown }).before, (op as { after?: unknown }).after] : [];
    switch (op.op) {
      case "addCard": return [op.card.state, ...(op.card.labels ?? []), ...(op.card.assignees ?? []), ...position];
      case "updateCard": return [op.id, ...[op.labels, op.addLabels, op.removeLabels, op.assignees, op.addAssignees, op.removeAssignees].flatMap((list) => list ?? [])];
      case "moveCard":
      case "restoreCard": return [op.id, op.state, ...position];
      case "deleteState": return [op.id, op.moveTo];
      case "addState":
      case "addLabel":
      case "addPerson": return [];
      default: return [op.id];
    }
  });
}

/**
 * An `ApplyContext.mint` for this page's guess at an edit not yet answered: stand-ins (`~` and a
 * number per edit and per thing it adds) that never look like an id the board gives, so nothing
 * the page sends can name a thing before the server has said what it is.
 */
function standIns(edit: number): (kind: string) => string {
  let added = 0;
  return () => `~${edit}.${++added}`;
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
  // What the server last said, and this page's edits it has not answered yet.
  let server: BoardData = { meta: state.meta, cards: state.cards };
  const pending: { ops: BoardOp[]; n: number }[] = [];
  let edits = 0;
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

  const viewTabs = el("div", { class: "seg", role: "group", "aria-label": "View" });
  const search = el("input", { class: "search", type: "search", placeholder: "Filter cards", "aria-label": "Filter cards by text" });
  const searchWrap = el("div", { class: "search-wrap" }, [el("span", { html: icon(ICONS.search) }), search]);
  const labelFilter = iconButton("tb labeled chip-filter", "Filter by label", ICONS.tag, (event) => filterMenu("labels", event.currentTarget as HTMLElement), "Labels");
  const peopleFilter = iconButton("tb labeled chip-filter", "Filter by assignee", ICONS.users, (event) => filterMenu("people", event.currentTarget as HTMLElement), "People");
  const youButton = el("button", { class: "tb labeled", type: "button", title: "Say who you are", "aria-haspopup": "menu" });
  youButton.addEventListener("click", () => identityMenu());
  const archiveButton = iconButton("tb", "Archived cards", ICONS.archive, () => openSide("archive"));
  const settingsButton = iconButton("tb", "Board settings: states, labels, people", ICONS.settings, () => openSide("settings"));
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
  const root = el("div", { id: "root" }, [bar, main, live, toastBox]);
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

  function identityMenu(): void {
    const name = el("input", { class: "field", placeholder: "Your name", "aria-label": "Your name", maxlength: "60" });
    const join = () => {
      const value = name.value.trim();
      if (!value) return;
      closeMenu();
      const existing = state.meta.people.find((person) => !isUnsaved(person.id) && person.name.toLowerCase() === value.toLowerCase());
      if (existing) return becomeMe(existing.id);
      // Who this is becomes known once the server has said which id it gave.
      void edit([{ op: "addPerson", person: { name: value.slice(0, 60) } }]).then((result) => {
        if (result?.created[0]) becomeMe(result.created[0]);
      });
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
      ...state.meta.people.filter((person) => !isUnsaved(person.id)).map((person): MenuEntry => ({ label: person.name, checked: state.me === person.id, onSelect: () => { closeMenu(); becomeMe(person.id); } })),
      { element: el("div", { style: { padding: "4px 6px" } }, [name]) },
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

  function filterMenu(kind: "labels" | "people", anchor: HTMLElement): void {
    const chosen = state.filter[kind];
    const toggle = (id: string) => () => {
      if (chosen.has(id)) chosen.delete(id);
      else chosen.add(id);
      refresh();
      filterMenu(kind, anchor);
    };
    const entries: MenuEntry[] = kind === "labels"
      ? state.meta.labels.filter((label) => !isUnsaved(label.id)).map((label): MenuEntry => ({
        label: label.name,
        checked: chosen.has(label.id),
        swatch: el("span", { class: "swatch", "aria-hidden": "true", style: { background: `var(--lbl-${label.color}-dot)`, width: "10px", height: "10px" } }),
        onSelect: toggle(label.id),
      }))
      : [
        ...(state.me !== null ? [{ label: "Assigned to me", checked: chosen.size === 1 && chosen.has(state.me), onSelect: () => { chosen.clear(); chosen.add(state.me!); refresh(); filterMenu(kind, anchor); } } as MenuEntry, { separator: true } as MenuEntry] : []),
        ...state.meta.people.filter((person) => !isUnsaved(person.id)).map((person): MenuEntry => ({ label: person.name, checked: chosen.has(person.id), onSelect: toggle(person.id) })),
      ];
    if (!entries.length) entries.push({ title: kind === "labels" ? "No labels yet" : "Nobody on the board yet" });
    if (chosen.size) entries.push({ separator: true }, { label: "Clear", onSelect: () => { chosen.clear(); refresh(); } });
    showMenu(anchor, entries, kind === "labels" ? "Filter by label" : "Filter by assignee");
  }

  /* ── The app the parts are handed ─────────────────────────────────────── */

  const app: App = {
    state,
    gadget,
    clientId,
    edit,
    synced: () => server.meta.revision,
    openCard,
    refresh,
    toast,
    announce,
    viewersOf,
  };
  const board: BoardView = createBoardView(app);
  const reports: ReportsView = createReportsView(app);

  function drawToolbar(): void {
    // A filter cleared elsewhere (the board's "Clear filter") empties the box too.
    if (search.value !== state.filter.text) search.value = state.filter.text;
    viewTabs.replaceChildren(
      el("button", { type: "button", "aria-pressed": String(state.view === "board"), html: icon(ICONS.board), onclick: () => setView("board") }, ["Board"]),
      el("button", { type: "button", "aria-pressed": String(state.view === "reports"), html: icon(ICONS.chart), onclick: () => setView("reports") }, ["Reports"]),
    );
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

  function openCard(id: string): void {
    if (state.readOnly || isUnsaved(id) || !state.cards.has(id)) return;
    sidePanel?.close();
    cardPanel?.close();
    cardPanel = openCardPanel(app, id, () => {
      cardPanel = null;
      reporter.sendNow();
    });
    reporter.sendNow();
  }

  function openSide(kind: SidePanel["kind"]): void {
    cardPanel?.close();
    const was = sidePanel?.kind;
    sidePanel?.close();
    if (was === kind) return;
    sidePanel = (kind === "settings" ? openSettings : openArchive)(app, () => (sidePanel = null));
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

  /* ── Edits ────────────────────────────────────────────────────────────── */

  // The board as shown: the server's, with this page's unanswered edits applied on top. An edit
  // that no longer applies (someone deleted its card) is simply not shown; the server's answer says why.
  function recompute(): void {
    let data = server;
    for (const each of pending) {
      try {
        const result = applyOps(data, each.ops, { now: Date.now(), mint: standIns(each.n) });
        if (!result.conflicts.length) data = result.data;
      } catch {
        // Shown as refused when the server says so.
      }
    }
    state.meta = data.meta;
    state.cards = data.cards;
  }

  async function edit(ops: BoardOp[], options: { refused?: (reason: string) => string } = {}): Promise<EditResult | null> {
    if (state.readOnly) return null;
    const refuse = (reason: string) => {
      toast(options.refused?.(reason) ?? reason);
      return null;
    };
    // Something this page added has no id until the server answers, so nothing may name it yet.
    if (referencesIn(ops).some((each) => typeof each === "string" && isUnsaved(each))) {
      return refuse("That is still being saved. Try again in a moment.");
    }
    const n = ++edits;
    let parsed: BoardOp[];
    try {
      parsed = parseOps(ops);
      applyOps(state, parsed, { now: Date.now(), mint: standIns(n) });
    } catch (error) {
      return refuse(error instanceof BoardError ? error.message.replace(/^ops\[\d+\] \(\w+\): /, "") : String(error));
    }
    const entry = { ops: parsed, n };
    pending.push(entry);
    recompute();
    refresh();
    try {
      // Tagged with the edit, so that its change event, which may come before this answer, takes its place.
      const result = await gadget.applyOps(parsed, `${clientId}:${n}`);
      if (result.change) takeChange(result.change);
      // A conflict reports the board at a revision this page has not seen: it missed an event.
      else if (result.conflicts.length && result.revision > server.meta.revision) void connect();
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return refuse(message.replace(/^(BoardError|Error): /, "").replace(/^ops\[\d+\] \(\w+\): /, ""));
    } finally {
      settle(entry);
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
    // This page's own edit is now in the server's board: its guess (and its stand-ins) must not show twice.
    const own = pending.find((each) => event.senderId === `${clientId}:${each.n}`);
    if (own) pending.splice(pending.indexOf(own), 1);
  }

  // An edit answered: its guess goes, if its change event has not already taken it away.
  function settle(entry: { ops: BoardOp[]; n: number }): void {
    const at = pending.indexOf(entry);
    if (at >= 0) pending.splice(at, 1);
    recompute();
    refresh();
  }

  function takeSnapshot(snapshot: Snapshot): void {
    server = { meta: snapshot.meta, cards: new Map(snapshot.cards.map((card) => [card.id, card])) };
    for (const key of held.keys()) if (key <= server.meta.revision) held.delete(key);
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
      cardPanel?.close(false);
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
