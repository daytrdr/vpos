import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import client, { type Editor } from "../files/client.ts";
import { closeMenu } from "../files/lib/app.ts";
import { LIMITS, applyOps, starterMeta } from "../files/lib/model.ts";
import type { AnsweredEdit, BoardData, BoardEvent, BoardOp, ChangeEvent, EditResult, GadgetStub, PresenceMessage, Snapshot, Subscriber } from "../files/lib/protocol.ts";
import { L, S } from "./starter.ts";

const NOW = new Date(2026, 5, 10, 12).getTime();
const DAY = 86_400_000;

const unused = async (): Promise<never> => {
  throw new Error("The test does not expect this call.");
};

// The editor over a gadget that keeps its board in memory and applies edits with the real model,
// so what the editor draws after an edit is what a real gadget would have answered. jsdom lays
// nothing out, so these pin the wiring -- what a gesture asks of the gadget, and what an answer or
// an event puts on screen -- and leave the arithmetic to model.test.ts and metrics.test.ts.
function fakeGadget() {
  let data: BoardData = { meta: starterMeta(), cards: new Map() };
  // `seq` numbers events the way an earlier server did, from 0 again after each restart; the editor
  // must not trust it. `delay` holds each edit back that long before it is applied; `answerDelay`
  // applies it at once and holds back only the answer. `answered` records every edit applied with a
  // sender id, which `subscribe` reports to the page whose client id it starts with. The real
  // server's record of answered edits, and its replay of a retried one, are checked against the real
  // server class in server.test.ts and editor-server.test.ts; this fake only reports them.
  const state = { subscriber: undefined as Subscriber | undefined, seq: 0, subscribes: 0, refuse: null as string | null, sent: [] as BoardOp[][], presence: [] as unknown[], delay: 0, answerDelay: 0, answered: [] as AnsweredEdit[] };
  const emit = (event: BoardEvent) => state.subscriber?.(structuredClone(event));
  // Applies ops as the server does and tells the subscriber; `lost` numbers the change and drops it.
  const commit = (ops: BoardOp[], senderId?: string, lost = false): EditResult => {
    const result = applyOps(data, ops, { now: Date.now() });
    if (result.conflicts.length) return { revision: data.meta.revision, created: [], conflicts: result.conflicts, change: null };
    data = result.data;
    if (senderId) state.answered.push({ senderId, revision: data.meta.revision, created: result.created });
    const change = {
      type: "change",
      seq: ++state.seq,
      revision: data.meta.revision,
      ...(result.metaChanged && { meta: data.meta }),
      cards: result.changed.map((id) => data.cards.get(id)!),
      removed: result.removed,
      created: result.created,
      ...(senderId && { senderId }),
    } as ChangeEvent;
    if (!lost) emit(change);
    return { revision: data.meta.revision, created: result.created, conflicts: [], change: structuredClone(change) };
  };
  const snapshot = (): Snapshot => structuredClone({ meta: data.meta, cards: [...data.cards.values()], seq: state.seq } as Snapshot);
  const gadget: GadgetStub = {
    subscribe: async (callback, client) => {
      state.subscriber = callback;
      state.subscribes++;
      return { ...snapshot(), answered: state.answered.filter((edit) => edit.senderId.startsWith(`${client?.clientId}:`)) };
    },
    heartbeat: async () => ({ revision: data.meta.revision, seq: state.seq, subscribed: state.subscriber !== undefined }) as Awaited<ReturnType<GadgetStub["heartbeat"]>>,
    setPresence: async (_clientId, presence) => void state.presence.push(presence),
    snapshot: async () => snapshot(),
    applyOps: async (ops, senderId) => {
      state.sent.push(structuredClone(ops));
      if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
      if (state.refuse) throw new Error(`BoardError: ${state.refuse}`);
      const result = commit(ops, senderId);
      if (state.answerDelay) await new Promise((resolve) => setTimeout(resolve, state.answerDelay));
      return result;
    },
    getBoard: unused,
    listCards: unused,
    getCard: unused,
    getMetrics: unused,
    describe: unused,
    addCard: unused,
    updateCard: unused,
    moveCard: unused,
    archiveCard: unused,
    restoreCard: unused,
    deleteCard: unused,
    addState: unused,
    updateState: unused,
    moveState: unused,
    deleteState: unused,
    addLabel: unused,
    updateLabel: unused,
    deleteLabel: unused,
    addPerson: unused,
    renamePerson: unused,
    removePerson: unused,
    exportCsv: unused,
  };
  // The object restarts: it forgets its subscribers and numbers events from 0 again.
  const restart = () => {
    state.subscriber = undefined;
    state.seq = 0;
  };
  return { gadget, state, commit, emit, restart, data: () => data, card: (title: string) => [...data.cards.values()].find((card) => card.title === title)! };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const $$ = <T extends Element = HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)];
const titlesIn = (state: string) => $$(`.cards[data-state="${state}"] .card .card-title`).map((each) => each.textContent);
const cardEl = (title: string) => $$(".card").find((each) => each.querySelector(".card-title")?.textContent === title)!;
const key = (target: Element, keyName: string, init: KeyboardEventInit = {}) => target.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...init }));
const menuItem = (label: string) => $$(".menu .menu-item").find((each) => each.textContent?.includes(label))!;
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

// A pointer event as the board reads one. jsdom has no PointerEvent, so it is a mouse event that
// carries a pointer's id and type.
const pointer = (kind: string, target: EventTarget, x: number, y: number) =>
  target.dispatchEvent(Object.assign(new MouseEvent(kind, { bubbles: true, clientX: x, clientY: y, button: 0 }), { pointerId: 1, pointerType: "mouse" }));

// A layout for drag tests: the board's column area is 1500px wide and 800px tall; columns are
// 280px wide and 300px apart in the order they are on screen (shifted left by `scrolled`); cards
// are 80px apart from y=100; and each column's box ends just below its last card, so it is shorter
// than the area a drop on it lands in.
const view = { scrolled: 0 };
function layout() {
  view.scrolled = 0;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const element = this as HTMLElement;
    const box = (left: number, top: number, width: number, height: number) => ({ left, right: left + width, top, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) });
    if (element.classList.contains("board")) return box(0, 0, 1500, 800);
    const column = element.closest<HTMLElement>(".column");
    const left = Math.max(0, $$(".board > .column").indexOf(column!)) * 300 - view.scrolled;
    const cards = column ? [...column.querySelectorAll(".card")] : [];
    if (element.classList.contains("card")) return box(left, 100 + cards.indexOf(element) * 80, 280, 70);
    return box(left, 0, 280, 100 + cards.length * 80 + 60);
  });
}

let editor: Editor | undefined;
async function open(fake = fakeGadget()) {
  editor = await client.main(fake.gadget, { openAgentChat: vi.fn() } as never);
  await tick();
  return fake;
}

// A board with cards A, B and C in the Backlog.
async function three() {
  const fake = fakeGadget();
  fake.commit([
    { op: "addCard", card: { title: "A" } },
    { op: "addCard", card: { title: "B" } },
    { op: "addCard", card: { title: "C" } },
  ]);
  return open(fake);
}

// A board with one card, open in the card panel.
async function withCard() {
  const fake = fakeGadget();
  fake.commit([{ op: "addCard", card: { title: "Plan", description: "First draft" } }]);
  await open(fake);
  cardEl("Plan").click();
  await tick();
  return fake;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  editor?.stop();
  editor = undefined;
  // A menu left open keeps its document listeners.
  closeMenu();
  delete (globalThis as { gadgetExportFormatId?: unknown }).gadgetExportFormatId;
  document.head.replaceChildren();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("showing the board", () => {
  it("draws a column per state and the cards in board order, with an empty state", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addCard", card: { title: "First" } },
      { op: "addCard", card: { title: "Second" } },
      { op: "addCard", card: { title: "Started", state: S.doing } },
    ]);
    await open(fake);
    expect($$(".column .col-name").map((each) => each.textContent)).toEqual(["Backlog", "To do", "In progress", "Review", "Done"]);
    expect(titlesIn(S.backlog)).toEqual(["First", "Second"]);
    expect(titlesIn(S.doing)).toEqual(["Started"]);
    expect($(`.cards[data-state="${S.done}"] .col-empty`)?.textContent).toBe("No cards");
  });

  it("says how to start on an empty board", async () => {
    await open();
    expect($(`.cards[data-state="${S.backlog}"] .col-empty`)?.textContent).toBe("No cards yet. Add the first one below.");
  });

  it("shows labels, assignees and the due date, and marks an overdue card in words", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addPerson", person: { name: "Ann Lee" } },
      { op: "addCard", card: { title: "Late", labels: ["bug"], assignees: ["Ann Lee"], due: "2026-06-01" } },
      { op: "addCard", card: { title: "Late but done", state: S.done, due: "2026-06-01" } },
    ]);
    await open(fake);
    const late = cardEl("Late");
    expect(late.querySelector(".labels")?.textContent).toBe("Bug");
    expect(late.querySelector(".due")?.classList.contains("overdue")).toBe(true);
    expect(late.getAttribute("aria-label")).toMatch(/Labels: Bug\. Due .*, overdue\. Assigned to Ann Lee/);
    expect(cardEl("Late but done").querySelector(".due")?.classList.contains("overdue")).toBe(false);
  });

  it("marks a column over its WIP limit", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "updateState", id: S.doing, wipLimit: 1 },
      { op: "addCard", card: { title: "a", state: S.doing } },
      { op: "addCard", card: { title: "b", state: S.doing } },
    ]);
    await open(fake);
    const column = $(`.column[data-state="${S.doing}"]`)!;
    expect(column.classList.contains("over")).toBe(true);
    expect(column.querySelector(".col-count")?.textContent).toBe("2 / 1");
    expect(column.getAttribute("aria-label")).toContain("over the limit");
  });
});

describe("adding cards", () => {
  it("adds a card from the column's composer, and one per line", async () => {
    const fake = await open();
    $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!.click();
    const input = $<HTMLTextAreaElement>(`.column[data-state="${S.todo}"] .composer textarea`)!;
    input.value = "Write the plan";
    key(input, "Enter");
    // Shown before the server answers.
    expect(titlesIn(S.todo)).toEqual(["Write the plan"]);
    await tick();
    expect([...fake.data().cards.values()].map((card) => [card.title, card.state])).toEqual([["Write the plan", S.todo]]);
    input.value = "One\nTwo\n\n";
    key(input, "Enter");
    await tick();
    expect(titlesIn(S.todo)).toEqual(["Write the plan", "One", "Two"]);
    key(input, "Escape");
    expect($(`.column[data-state="${S.todo}"] .composer`)).toBeNull();
  });

  it("gives a card added while filtering the filter's labels", async () => {
    const fake = await open();
    $<HTMLButtonElement>('button[title="Filter by labels"]')!.click();
    menuItem("Bug").click();
    document.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    $<HTMLButtonElement>(`.column[data-state="${S.backlog}"] .quick-add`)!.click();
    const input = $<HTMLTextAreaElement>(".composer textarea")!;
    input.value = "Crash on save";
    key(input, "Enter");
    await tick();
    expect(fake.card("Crash on save").labels).toEqual([L.bug]);
    expect(titlesIn(S.backlog)).toEqual(["Crash on save"]);
  });
});

describe("moving cards", () => {
  it("moves a card with Alt and the arrow keys, and says where it went", async () => {
    const fake = await three();
    key(cardEl("C"), "ArrowUp", { altKey: true });
    expect(titlesIn(S.backlog)).toEqual(["A", "C", "B"]);
    key(cardEl("C"), "ArrowUp", { altKey: true, shiftKey: true });
    key(cardEl("A"), "ArrowRight", { altKey: true });
    await tick(50);
    expect(fake.data().meta.order[S.backlog].map((id) => fake.data().cards.get(id)!.title)).toEqual(["C", "B"]);
    expect(titlesIn(S.todo)).toEqual(["A"]);
    expect(document.activeElement).toBe(cardEl("A"));
    expect($('[role="status"].sr')?.textContent).toBe('Moved "A" to To do, position 1 of 1.');
  });

  it("moves focus between cards with the arrow keys alone", async () => {
    await three();
    cardEl("A").focus();
    key(cardEl("A"), "ArrowDown");
    expect(document.activeElement).toBe(cardEl("B"));
  });

  it("moves a card from its menu to another state, the top or the bottom", async () => {
    const fake = await three();
    key(cardEl("A"), "m");
    expect($('.menu[aria-label^="Options for"], .menu')).not.toBeNull();
    menuItem("In progress").click();
    await tick();
    expect(fake.card("A")).toMatchObject({ state: S.doing, startedAt: NOW });
    key(cardEl("B"), "m");
    menuItem("Move to bottom").click();
    await tick();
    expect(titlesIn(S.backlog)).toEqual(["C", "B"]);
    key(cardEl("C"), "m");
    expect(menuItem("Move up").hasAttribute("disabled")).toBe(true);
  });

  it("moves a card by dragging it into another column, between two cards", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addCard", card: { title: "A" } },
      { op: "addCard", card: { title: "X", state: S.todo } },
      { op: "addCard", card: { title: "Y", state: S.todo } },
    ]);
    await open(fake);
    layout();
    pointer("pointerdown", cardEl("A"), 20, 120);
    pointer("pointermove", window, 320, 170);
    expect($(".card.ghost")).not.toBeNull();
    expect($(`.column[data-state="${S.todo}"]`)!.classList.contains("drop")).toBe(true);
    pointer("pointermove", window, 320, 190);
    pointer("pointerup", window, 320, 190);
    await tick();
    expect($(".card.ghost")).toBeNull();
    expect(titlesIn(S.todo)).toEqual(["X", "A", "Y"]);
    expect(fake.state.sent.at(-1)).toEqual([{ op: "moveCard", id: fake.card("A").id, state: S.todo, before: fake.card("Y").id }]);
  });

  it("puts a dragged card back when the drag is cancelled with Escape", async () => {
    const fake = await three();
    pointer("pointerdown", cardEl("A"), 0, 0);
    pointer("pointermove", window, 40, 40);
    key(window as unknown as Element, "Escape");
    pointer("pointerup", window, 40, 40);
    await tick();
    expect(fake.state.sent).toEqual([]);
    expect($(".card.ghost")).toBeNull();
    expect(titlesIn(S.backlog)).toEqual(["A", "B", "C"]);
  });

  it("takes back an edit the server refuses, and says why", async () => {
    const fake = await three();
    fake.state.refuse = 'ops[0] (moveCard): no card "x".';
    key(cardEl("A"), "ArrowRight", { altKey: true });
    expect(titlesIn(S.todo)).toEqual(["A"]);
    await tick();
    expect(titlesIn(S.todo)).toEqual([]);
    expect(titlesIn(S.backlog)).toEqual(["A", "B", "C"]);
    expect($(".toast")?.hidden).toBe(false);
    expect($(".toast")?.textContent).toBe('"A" was not moved: no card "x".');
  });
});

describe("filtering", () => {
  it("shows only the cards whose text matches, and counts what is hidden", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addCard", card: { title: "Login bug" } },
      { op: "addCard", card: { title: "Docs", description: "explain the login" } },
      { op: "addCard", card: { title: "Other" } },
    ]);
    await open(fake);
    type($<HTMLInputElement>(".search")!, "login");
    expect(titlesIn(S.backlog)).toEqual(["Login bug", "Docs"]);
    expect($(`.column[data-state="${S.backlog}"] .col-count`)?.textContent).toBe("2 of 3");
    type($<HTMLInputElement>(".search")!, "nothing like it");
    expect($(".filter-note")?.hidden).toBe(false);
    $$<HTMLButtonElement>(".filter-note button")[0].click();
    expect(titlesIn(S.backlog)).toEqual(["Login bug", "Docs", "Other"]);
    expect($<HTMLInputElement>(".search")!.value).toBe("");
  });

  it("filters by assignee", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addPerson", person: { name: "Ann" } },
      { op: "addCard", card: { title: "Hers", assignees: ["Ann"] } },
      { op: "addCard", card: { title: "Nobody's" } },
    ]);
    await open(fake);
    $<HTMLButtonElement>('button[title="Filter by people"]')!.click();
    menuItem("Ann").click();
    expect(titlesIn(S.backlog)).toEqual(["Hers"]);
    expect($('button[title="People: 1 chosen"]')).not.toBeNull();
  });
});

describe("staying in step with the server", () => {
  it("shows another editor's changes as they arrive", async () => {
    const fake = await open();
    fake.commit([{ op: "addCard", card: { title: "From elsewhere", state: S.review } }], "someone-else");
    expect(titlesIn(S.review)).toEqual(["From elsewhere"]);
    fake.commit([{ op: "updateState", id: S.review, name: "Checking" }], "someone-else");
    expect($(`.column[data-state="${S.review}"] .col-name`)?.textContent).toBe("Checking");
  });

  it("reads the board again when an event goes missing", async () => {
    const fake = await open();
    fake.commit([{ op: "addCard", card: { title: "Lost" } }], "x", true);
    fake.commit([{ op: "addCard", card: { title: "Arrived" } }], "x");
    // Held until the one before it comes.
    expect(titlesIn(S.backlog)).toEqual([]);
    await tick(2_000);
    expect(fake.state.subscribes).toBe(2);
    expect(titlesIn(S.backlog)).toEqual(["Lost", "Arrived"]);
  });

  it("subscribes again when the heartbeat finds the server has forgotten it", async () => {
    const fake = await open();
    fake.state.subscriber = undefined;
    await tick(20_000);
    expect(fake.state.subscribes).toBe(2);
  });

  it("shows who else is here and which card they have open", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addCard", card: { title: "Watched" } }]);
    await open(fake);
    const cursor = (message: PresenceMessage) => fake.emit({ type: "presence", presence: message });
    cursor({ type: "cursor", clientId: "other", name: "Bo Diaz", color: "#336699", cardId: fake.card("Watched").id });
    expect($(".faces")?.getAttribute("aria-label")).toBe("Also here: Bo Diaz");
    expect(cardEl("Watched").querySelector(".viewers")?.getAttribute("title")).toBe("Open by Bo Diaz");
    cursor({ type: "leave", clientId: "other" });
    expect($(".faces")?.getAttribute("aria-label")).toBe("Nobody else is here");
  });
});

describe("the card panel", () => {
  it("saves text after a pause, saying what it was based on", async () => {
    const fake = await withCard();
    expect($('[role="dialog"]')).not.toBeNull();
    type($<HTMLTextAreaElement>('textarea[aria-label="Description"]')!, "Second draft");
    await tick(700);
    expect(fake.state.sent.at(-1)).toEqual([{ op: "updateCard", id: fake.card("Plan").id, description: "Second draft", was: { description: "First draft" } }]);
    expect(fake.card("Plan").description).toBe("Second draft");
  });

  it("tells the editor when someone else changed the text first, and lets them keep theirs", async () => {
    const fake = await withCard();
    const id = fake.card("Plan").id;
    // Someone else's edit is written but has not reached this page yet.
    fake.commit([{ op: "updateCard", id, description: "Their draft" }], "other", true);
    type($<HTMLTextAreaElement>('textarea[aria-label="Description"]')!, "My draft");
    await tick(700);
    expect(fake.card("Plan").description).toBe("Their draft");
    expect($(".notice")?.hidden).toBe(false);
    expect($(".notice")?.textContent).toContain('Theirs: "Their draft"');
    $$<HTMLButtonElement>(".notice button").find((each) => each.textContent === "Keep mine")!.click();
    await tick();
    expect(fake.card("Plan").description).toBe("My draft");
    expect($(".notice")?.hidden).toBe(true);
  });

  it("changes labels and the due date, and archives the card", async () => {
    const fake = await withCard();
    $$<HTMLButtonElement>(".toggle-chip").find((each) => each.textContent?.includes("Feature"))!.click();
    await tick();
    const due = $<HTMLInputElement>('input[aria-label="Due date"]')!;
    due.value = "2026-07-01";
    due.dispatchEvent(new Event("input", { bubbles: true }));
    // Saved once the box is left, not on change.
    due.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(fake.card("Plan").due).toBeNull();
    due.dispatchEvent(new FocusEvent("blur"));
    await tick();
    expect(fake.card("Plan")).toMatchObject({ labels: [L.feature], due: "2026-07-01" });
    $$<HTMLButtonElement>(".panel-foot button").find((each) => each.textContent?.includes("Archive"))!.click();
    await tick();
    expect(fake.card("Plan").archived).toBe(true);
    expect(cardEl("Plan")).toBeUndefined();
  });

  it("closes with Escape and tells the others it closed", async () => {
    const fake = await withCard();
    expect(fake.state.presence.at(-1)).toMatchObject({ cardId: fake.card("Plan").id });
    key($('[role="dialog"]')!, "Escape");
    await tick();
    expect($('[role="dialog"]')).toBeNull();
    expect(fake.state.presence.at(-1)).toMatchObject({ cardId: null });
  });
});

describe("who you are", () => {
  it("adds the viewer to the board's people and shows their name", async () => {
    const fake = await open();
    $<HTMLButtonElement>('button[title^="You are a guest"]')!.click();
    const name = $<HTMLInputElement>('.menu input[aria-label="Your name"]')!;
    type(name, "Cleo Park");
    key(name, "Enter");
    await tick();
    expect(fake.data().meta.people.map((person) => person.name)).toEqual(["Cleo Park"]);
    expect($('button[title="You are Cleo Park"]')).not.toBeNull();
    expect(fake.state.presence.at(-1)).toMatchObject({ name: "Cleo Park" });
  });
});

describe("reports", () => {
  it("says there is nothing yet on an empty board", async () => {
    await open();
    $$<HTMLButtonElement>(".bar .seg button").find((each) => each.textContent === "Reports")!.click();
    expect($(".search-wrap")?.hidden).toBe(true);
    expect($$(".tile .k").map((each) => each.textContent)).toEqual(["Shipped", "Lead time, median", "Cycle time, median", "In progress now", "Created"]);
    expect($$(".chart h3").map((each) => each.textContent)).toHaveLength(7);
    expect($$(".chart-empty").length).toBeGreaterThan(0);
  });

  it("draws every chart once work has flowed, with its numbers in a table", async () => {
    const fake = fakeGadget();
    vi.setSystemTime(NOW - 10 * DAY);
    fake.commit([{ op: "addCard", card: { title: "Shipped", labels: ["bug"] } }, { op: "addCard", card: { title: "Ongoing", state: S.doing } }]);
    vi.setSystemTime(NOW - 8 * DAY);
    fake.commit([{ op: "moveCard", id: fake.card("Shipped").id, state: S.doing }]);
    vi.setSystemTime(NOW - 2 * DAY);
    fake.commit([{ op: "moveCard", id: fake.card("Shipped").id, state: S.done }]);
    vi.setSystemTime(NOW);
    await open(fake);
    $$<HTMLButtonElement>(".bar .seg button").find((each) => each.textContent === "Reports")!.click();
    const tile = (name: string) => $$(".tile").find((each) => each.querySelector(".k")?.textContent === name)!;
    expect(tile("Shipped").querySelector(".v")?.textContent).toBe("1");
    expect(tile("Lead time, median").querySelector(".v")?.textContent).toBe("8.0 d");
    expect(tile("Cycle time, median").querySelector(".v")?.textContent).toBe("6.0 d");
    expect(tile("In progress now").querySelector(".v")?.textContent).toBe("1");
    const charts = $$<HTMLElement>("figure.chart");
    expect(charts).toHaveLength(7);
    for (const chart of charts) expect(chart.querySelector("svg"), chart.querySelector("h3")?.textContent ?? "").not.toBeNull();
    expect(charts.every((chart) => chart.querySelector("table"))).toBe(true);
    // With one card the median and the 85th percentile are the same line, labelled once.
    const cycle = charts.find((chart) => chart.querySelector("h3")?.textContent === "Cycle time")!;
    expect([...cycle.querySelectorAll("text.ink")].map((each) => each.textContent)).toEqual(["50% 6.0 d · 85% 6.0 d"]);
    // A mark says its value on focus.
    const mark = $<SVGElement>("figure.chart [data-tip]")!;
    mark.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(mark.closest("figure")!.querySelector<HTMLElement>(".tip")!.hidden).toBe(false);
    // A label with nothing shipped empties the shipped charts.
    const select = $<HTMLSelectElement>('select[aria-label="Only cards with label"]')!;
    select.value = L.feature;
    select.dispatchEvent(new Event("change"));
    expect(tile("Shipped").querySelector(".v")?.textContent).toBe("0");
  });
});

describe("review regressions", () => {
  const box = () => $<HTMLTextAreaElement>('textarea[aria-label="Description"]')!;
  const button = (text: string) => $$<HTMLButtonElement>("button").find((each) => each.textContent === text)!;
  const chart = (title: string) => $$<HTMLElement>("figure.chart").find((each) => each.querySelector("h3")?.textContent === title)!;

  it("stays in step when the gadget restarts while an event is held", async () => {
    const fake = await open();
    fake.commit([{ op: "addCard", card: { title: "A" } }], "x");
    fake.commit([{ op: "addCard", card: { title: "B" } }], "x", true);
    fake.commit([{ op: "addCard", card: { title: "C" } }], "x");
    expect(titlesIn(S.backlog)).toEqual(["A"]);
    fake.restart();
    // The gap: the board is read again, from the restarted object.
    await tick(2_000);
    expect(titlesIn(S.backlog)).toEqual(["A", "B", "C"]);
    for (const title of ["D", "E", "F"]) fake.commit([{ op: "addCard", card: { title } }], "x");
    expect(titlesIn(S.backlog)).toEqual(["A", "B", "C", "D", "E", "F"]);
    await tick(20_000);
    expect(titlesIn(S.backlog)).toEqual(["A", "B", "C", "D", "E", "F"]);
  });

  it("sends a field's saves one after another, so typing during a slow save does not conflict with itself", async () => {
    const fake = await withCard();
    fake.state.delay = 1_000;
    type(box(), "Second");
    await tick(700);
    type(box(), "Second draft");
    box().dispatchEvent(new FocusEvent("blur"));
    await tick(3_000);
    expect(fake.card("Plan").description).toBe("Second draft");
    expect($(".notice")?.hidden).toBe(true);
    expect(fake.state.sent.map((ops) => (ops[0] as { was?: unknown }).was)).toEqual([{ description: "First draft" }, { description: "Second" }]);
  });

  it("does not close while a save is out, and stays open with the question when it comes back in conflict", async () => {
    const fake = await withCard();
    const id = fake.card("Plan").id;
    fake.commit([{ op: "updateCard", id, description: "Their draft" }], "other", true);
    fake.state.delay = 1_000;
    type(box(), "My draft");
    key($('[role="dialog"]')!, "Escape");
    await tick();
    expect($('[role="dialog"]')).not.toBeNull();
    await tick(1_000);
    expect($('[role="dialog"]')).not.toBeNull();
    expect(box().value).toBe("My draft");
    expect($(".notice")?.textContent).toContain('Theirs: "Their draft"');
    expect(document.activeElement?.textContent).toBe("Keep mine");
  });

  it("stays open with text the server refused, says why, and closes once it is saved", async () => {
    const fake = await withCard();
    fake.state.refuse = "The board is too large to save this.";
    type(box(), "Long draft");
    key($('[role="dialog"]')!, "Escape");
    await tick();
    expect($('[role="dialog"]')).not.toBeNull();
    expect(box().value).toBe("Long draft");
    expect($(".notice")?.textContent).toContain("The board is too large to save this.");
    fake.state.refuse = null;
    button("Try again").click();
    await tick();
    expect(fake.card("Plan").description).toBe("Long draft");
    key($('[role="dialog"]')!, "Escape");
    await tick();
    expect($('[role="dialog"]')).toBeNull();
  });

  it("takes their text from the conflict when their change never reached this page", async () => {
    const fake = await withCard();
    const id = fake.card("Plan").id;
    fake.commit([{ op: "updateCard", id, description: "Their draft" }], "other", true);
    type(box(), "My draft");
    await tick(700);
    expect($(".notice")?.hidden).toBe(false);
    button("Use theirs").click();
    expect(box().value).toBe("Their draft");
    await tick(3_000);
    expect(box().value).toBe("Their draft");
    expect($(".notice")?.hidden).toBe(true);
    expect(fake.card("Plan").description).toBe("Their draft");
  });

  it("drops a dragged column where it is on screen after the columns were reordered", async () => {
    const fake = await open();
    fake.commit([{ op: "moveState", id: S.backlog, after: S.review }], "other");
    expect($$(".board > .column .col-name").map((each) => each.textContent)).toEqual(["To do", "In progress", "Review", "Backlog", "Done"]);
    // Columns 300px apart, in the order they are on screen.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const column = (this as HTMLElement).closest<HTMLElement>(".column");
      const left = Math.max(0, $$(".board > .column").indexOf(column!)) * 300;
      return { left, right: left + 280, top: 0, bottom: 800, width: 280, height: 800, x: left, y: 0, toJSON: () => ({}) };
    });
    pointer("pointerdown", $(`.column[data-state="${S.done}"] .col-head`)!, 1220, 20);
    pointer("pointermove", window, 600, 20);
    pointer("pointermove", window, 10, 20);
    pointer("pointerup", window, 10, 20);
    await tick();
    // Named by the column it now goes before, not by a place that a column deleted meanwhile would shift.
    expect(fake.state.sent.at(-1)?.[0]).toEqual({ op: "moveState", id: S.done, before: S.todo });
    expect(fake.data().meta.states.map((state) => state.id)).toEqual([S.done, S.todo, S.doing, S.review, S.backlog]);
  });

  it("keeps a table open, and focus where it was, when another editor's change redraws the reports", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addCard", card: { title: "Shipped", state: S.done } }]);
    await open(fake);
    button("Reports").click();
    const details = chart("Throughput").querySelector("details")!;
    details.open = true;
    details.querySelector("summary")!.focus();
    expect(document.activeElement).toBe(details.querySelector("summary"));
    fake.commit([{ op: "addCard", card: { title: "Elsewhere" } }], "other");
    expect(chart("Throughput").querySelector("details")!.open).toBe(true);
    expect(document.activeElement).toBe(chart("Throughput").querySelector("summary"));
    button("90 days").focus();
    fake.commit([{ op: "addCard", card: { title: "Elsewhere too" } }], "other");
    expect(document.activeElement?.textContent).toBe("90 days");
  });

  it("keeps focus on the control in use when another editor's change redraws the card panel", async () => {
    const fake = await withCard();
    $<HTMLSelectElement>('select[aria-label="State"]')!.focus();
    fake.commit([{ op: "updateCard", id: fake.card("Plan").id, labels: ["bug"] }], "other");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("State");
    $$<HTMLButtonElement>(".toggle-chip").find((each) => each.textContent?.includes("Feature"))!.focus();
    fake.commit([{ op: "updateCard", id: fake.card("Plan").id, due: "2026-07-01" }], "other");
    expect(document.activeElement?.textContent).toContain("Feature");
  });

  it("keeps focus in the settings panel when another editor's change redraws it", async () => {
    const fake = await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    $<HTMLSelectElement>('select[aria-label="What To do means"]')!.focus();
    fake.commit([{ op: "updateState", id: S.review, wipLimit: 4 }], "other");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("What To do means");
    $$<HTMLButtonElement>('.panel [role="tab"]').find((each) => each.textContent === "Labels")!.click();
    $<HTMLButtonElement>('button[aria-label^="Colour of Bug"]')!.focus();
    fake.commit([{ op: "addLabel", label: { name: "Docs", color: "teal" } }], "other");
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Colour of Bug/);
  });

  it("measures the time axes in minutes while every time is short", async () => {
    const fake = fakeGadget();
    vi.setSystemTime(NOW - 3 * 60_000);
    fake.commit([{ op: "addCard", card: { title: "Quick", state: S.doing } }, { op: "addCard", card: { title: "Ongoing", state: S.doing } }]);
    vi.setSystemTime(NOW - 60_000);
    fake.commit([{ op: "moveCard", id: fake.card("Quick").id, state: S.done }]);
    vi.setSystemTime(NOW);
    await open(fake);
    button("Reports").click();
    for (const title of ["Cycle time", "Aging work in progress", "Average time in each state"]) {
      const texts = [...chart(title).querySelectorAll("svg text")].map((each) => each.textContent ?? "");
      expect(texts, title).toContain("2 min");
      expect(texts.filter((text) => /^[\d.]+ ?d$/.test(text)), title).toEqual([]);
    }
  });
});

// The third round: the board names every id, so a page never acts on an id it guessed.
// The fifth round: nothing is drawn under an id the server has not given. An add shows "Adding…"
// where it was asked for, and the thing appears when the server's change does.
describe("adds the server has not answered yet", () => {
  const box = () => $<HTMLTextAreaElement>('textarea[aria-label="Description"]')!;
  const button = (text: string) => $$<HTMLButtonElement>("button").find((each) => each.textContent === text)!;
  const chart = (title: string) => $$<HTMLElement>("figure.chart").find((each) => each.querySelector("h3")?.textContent === title)!;
  const column = (name: string) => $$(".board > .column").find((each) => each.querySelector(".col-name")?.textContent === name)!;
  const addColumn = (name: string) => {
    $<HTMLButtonElement>(".add-col")!.click();
    const input = $<HTMLInputElement>(".prompt-overlay input")!;
    input.value = name;
    key(input, "Enter");
  };

  it("keeps the Add state dialog open saying Adding… until the server answers, and moves a card into the new column by the id the server gave", async () => {
    const fake = await three();
    fake.state.delay = 1_000;
    addColumn("QA");
    await tick();
    const input = $<HTMLInputElement>(".prompt-overlay input")!;
    expect($(".prompt-overlay .prompt-status")?.textContent).toBe("Adding…");
    expect(input.readOnly).toBe(true);
    expect($$<HTMLButtonElement>(".prompt-overlay button").find((each) => each.textContent === "Add")!.disabled).toBe(true);
    // Enter again sends nothing twice.
    key(input, "Enter");
    // Another editor adds a column first, so the id this page might have expected goes to theirs.
    fake.commit([{ op: "addState", state: { name: "Blocked", category: "doing" } }], "other");
    // No column is drawn for QA until the server has it.
    expect(column("QA")).toBeUndefined();
    await tick(1_000);
    expect($(".prompt-overlay")).toBeNull();
    expect(fake.state.sent.filter((ops) => ops[0].op === "addState")).toHaveLength(1);
    const qa = fake.data().meta.states.find((state) => state.name === "QA")!.id;
    expect(qa).toBe("state-7");
    expect(column("QA").dataset.state).toBe(qa);
    key(cardEl("A"), "m");
    menuItem("QA").click();
    await tick(1_000);
    expect(fake.card("A").state).toBe(qa);
    expect(titlesIn(qa)).toEqual(["A"]);
    expect(JSON.stringify(fake.state.sent)).not.toContain('"~');
  });

  it("moves sent titles to an Adding… list, lets the box be typed in meanwhile, and puts refused titles back at its front", async () => {
    const fake = await open();
    $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!.click();
    const input = $<HTMLTextAreaElement>(`.column[data-state="${S.todo}"] .composer textarea`)!;
    const adding = () => $(`.column[data-state="${S.todo}"] .composer .adding`)!;
    fake.state.delay = 1_000;
    type(input, "Write tests");
    key(input, "Enter");
    await tick();
    expect(input.value).toBe("");
    expect(input.readOnly).toBe(false);
    expect(adding().hidden).toBe(false);
    expect(adding().textContent).toContain("Adding 1 card…");
    expect(adding().textContent).toContain("Write tests");
    // Nothing is drawn as a card until the server has it.
    expect(titlesIn(S.todo)).toEqual([]);
    // More is typed and sent while the first is on its way; the second is refused.
    type(input, "Second");
    key(input, "Enter");
    await tick();
    fake.state.refuse = "The board is too large to save this.";
    expect(adding().textContent).toContain("Adding 2 cards…");
    type(input, "Third, being typed");
    // Both are refused (the fake decides after its delay); each batch goes back to the front of the box, the last answered first.
    await tick(1_000);
    expect(input.value).toBe("Second\nWrite tests\nThird, being typed");
    expect($(".composer .note")?.textContent).toBe("Not added: The board is too large to save this.");
    expect(adding().hidden).toBe(true);
    fake.state.refuse = null;
    key(input, "Enter");
    await tick(1_000);
    expect(input.value).toBe("");
    expect(titlesIn(S.todo)).toEqual(["Second", "Write tests", "Third, being typed"]);
  });

  it("takes only its own titles out of the Adding… list when one of two adds is answered", async () => {
    const fake = await open();
    $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!.click();
    const input = $<HTMLTextAreaElement>(`.column[data-state="${S.todo}"] .composer textarea`)!;
    fake.state.delay = 1_000;
    type(input, "First");
    key(input, "Enter");
    await tick(500);
    type(input, "Second");
    key(input, "Enter");
    await tick(500);
    // The first is answered; the second is still on its way.
    expect(titlesIn(S.todo)).toEqual(["First"]);
    const list = () => [...$(`.column[data-state="${S.todo}"] .composer .adding ul`)!.querySelectorAll("li")].map((each) => each.textContent);
    expect(list()).toEqual(["Second"]);
    type(input, "Typed meanwhile");
    await tick(500);
    expect(titlesIn(S.todo)).toEqual(["First", "Second"]);
    expect(input.value).toBe("Typed meanwhile");
  });

  it("saves the old text when it is typed back while a save is on its way", async () => {
    const fake = await withCard();
    fake.state.delay = 1_000;
    type(box(), "Second");
    await tick(700);
    expect(fake.state.sent).toHaveLength(1);
    type(box(), "First draft");
    box().dispatchEvent(new FocusEvent("blur"));
    await tick(3_000);
    expect(fake.card("Plan").description).toBe("First draft");
    expect(box().value).toBe("First draft");
    expect($(".notice")?.hidden).toBe(true);
  });

  it("does not hand a deleted card's kept draft to the next card added", async () => {
    const fake = await withCard();
    const first = fake.card("Plan").id;
    fake.state.refuse = "The board is too large to save this.";
    type(box(), "Kept draft");
    key($('[role="dialog"]')!, "Escape");
    await tick();
    fake.state.refuse = null;
    fake.commit([{ op: "deleteCard", id: first }], "other");
    // The text stays, to copy, until the person closes the panel.
    expect(box().value).toBe("Kept draft");
    expect($(".notice")?.textContent).toContain("Someone else deleted this card.");
    key($('[role="dialog"]')!, "Escape");
    await tick();
    expect($('[role="dialog"]')).toBeNull();
    fake.commit([{ op: "addCard", card: { title: "Next" } }], "other");
    expect(fake.card("Next").id).not.toBe(first);
    cardEl("Next").click();
    await tick();
    expect(box().value).toBe("");
  });

  it("knows who the viewer is only once the server has said which id it gave them", async () => {
    const fake = await open();
    fake.state.delay = 1_000;
    $<HTMLButtonElement>('button[title^="You are a guest"]')!.click();
    const name = $<HTMLInputElement>('.menu input[aria-label="Your name"]')!;
    type(name, "Cleo Park");
    key(name, "Enter");
    await tick();
    expect($('button[title="You are Cleo Park"]')).toBeNull();
    await tick(1_000);
    expect($('button[title="You are Cleo Park"]')).not.toBeNull();
    expect(fake.state.presence.at(-1)).toMatchObject({ name: "Cleo Park" });
    expect(JSON.stringify(fake.state.presence)).not.toContain('"~');
  });

  it("keeps focus on the same archived card's button when the list is redrawn, and falls back to the search box", async () => {
    const fake = fakeGadget();
    fake.commit(["First", "Second", "Third"].map((title) => ({ op: "addCard", card: { title } })));
    fake.commit(["First", "Second", "Third"].map((title) => ({ op: "archiveCard", id: fake.card(title).id })));
    await open(fake);
    $$<HTMLButtonElement>("button").find((each) => each.title.startsWith("Archived cards"))!.click();
    await tick();
    const rows = () => $$(".archived-row").map((row) => row.querySelector(".grow > div")?.textContent);
    const restore = (title: string) => [...$$(".archived-row").find((row) => row.querySelector(".grow > div")?.textContent === title)!.querySelectorAll("button")].find((each) => each.textContent === "Restore")!;
    const second = fake.card("Second").id;
    expect(rows()).toEqual(["First", "Second", "Third"]);
    restore("Second").focus();
    // Another editor restores the card listed above it, so every row below moves up.
    fake.commit([{ op: "restoreCard", id: fake.card("First").id }], "other");
    expect(rows()).toEqual(["Second", "Third"]);
    expect(document.activeElement).toBe(restore("Second"));
    fake.commit([{ op: "deleteCard", id: second }], "other");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Search archived cards");
  });

  it("keeps focus on the same chart mark when another editor's change redraws the reports", async () => {
    const fake = fakeGadget();
    vi.setSystemTime(NOW - 3 * DAY);
    fake.commit([{ op: "addCard", card: { title: "Slow", state: S.doing } }]);
    vi.setSystemTime(NOW - DAY);
    fake.commit([{ op: "addCard", card: { title: "Quick", state: S.doing } }]);
    vi.setSystemTime(NOW);
    await open(fake);
    button("Reports").click();
    const mark = (title: string) => [...chart("Aging work in progress").querySelectorAll<SVGGElement>("g[tabindex]")].find((each) => each.getAttribute("aria-label")?.includes(title))!;
    const quick = fake.card("Quick").id;
    mark("Quick").focus();
    expect(document.activeElement).toBe(mark("Quick"));
    // Its name changes, and a card older than both comes in ahead of it.
    fake.commit([{ op: "updateCard", id: quick, title: "Quick fix" }], "other");
    vi.setSystemTime(NOW - 5 * DAY);
    fake.commit([{ op: "addCard", card: { title: "Oldest", state: S.doing } }], "other");
    vi.setSystemTime(NOW);
    fake.commit([{ op: "updateCard", id: fake.card("Slow").id, title: "Slow one" }], "other");
    expect(mark("Quick fix")).toBeDefined();
    expect(document.activeElement).toBe(mark("Quick fix"));
  });
});

// The fourth round: nothing typed is lost to anything but an explicit discard, and focus always
// lands on a control in use.
describe("input that is unsaved or on its way", () => {
  const box = () => $<HTMLTextAreaElement>('textarea[aria-label="Description"]')!;
  const button = (text: string) => $$<HTMLButtonElement>("button").find((each) => each.textContent === text)!;

  it("shows an add once, and not as refused, when a reconnect's snapshot already holds it before its answer comes", async () => {
    const fake = await open();
    fake.state.answerDelay = 5_000;
    // Someone else's change is lost, so this page's own change event is held behind it.
    fake.commit([{ op: "addCard", card: { title: "Theirs" } }], "other", true);
    $<HTMLButtonElement>(`.column[data-state="${S.backlog}"] .quick-add`)!.click();
    const input = $<HTMLTextAreaElement>(".composer textarea")!;
    type(input, "Mine");
    key(input, "Enter");
    await tick();
    // An add is not drawn until the server has it.
    expect(titlesIn(S.backlog)).toEqual([]);
    expect($(".composer .adding")?.textContent).toContain("Mine");
    // The gap: the board is read again, and the snapshot lists "Mine" as applied before its answer is in.
    await tick(2_000);
    expect(fake.state.subscribes).toBe(2);
    expect(titlesIn(S.backlog)).toEqual(["Theirs", "Mine"]);
    expect($(".composer .adding")?.hidden).toBe(true);
    await tick(5_000);
    expect(titlesIn(S.backlog)).toEqual(["Theirs", "Mine"]);
    expect(input.value).toBe("");
    expect($(".composer .note")?.textContent).toBe("");
  });

  it("archives only once a save on its way, and the text typed since, are saved", async () => {
    const fake = await withCard();
    fake.state.delay = 1_000;
    type(box(), "Second");
    await tick(700);
    // A save of "Second" is on its way; more is typed; then Archive.
    type(box(), "Second, and more");
    button("Archive").click();
    await tick();
    expect(fake.card("Plan").archived).toBe(false);
    expect($('[role="dialog"]')).not.toBeNull();
    await tick(3_000);
    expect(fake.card("Plan").description).toBe("Second, and more");
    expect(fake.card("Plan").archived).toBe(true);
    expect($('[role="dialog"]')).toBeNull();
    // The archive went after the last save of the text.
    expect(fake.state.sent.map((ops) => ops[0].op)).toEqual(["updateCard", "updateCard", "archiveCard"]);
  });

  it("does not archive, and stays open saying why, when the last save is refused", async () => {
    const fake = await withCard();
    fake.state.refuse = "The board is too large to save this.";
    type(box(), "Too long");
    button("Archive").click();
    await tick(1_000);
    expect(fake.card("Plan").archived).toBe(false);
    expect(fake.state.sent.some((ops) => ops[0].op === "archiveCard")).toBe(false);
    expect(box().value).toBe("Too long");
    expect($(".notice")?.textContent).toContain("The board is too large to save this.");
    expect(document.activeElement?.textContent).toBe("Try again");
  });

  it("opens another card or a side panel only once the text is saved, and not at all when it is refused", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addCard", card: { title: "Plan" } }, { op: "addCard", card: { title: "Other" } }]);
    await open(fake);
    cardEl("Plan").click();
    await tick();
    fake.state.refuse = "The board is too large to save this.";
    type(box(), "Refused text");
    cardEl("Other").click();
    await tick(1_000);
    expect($('[role="dialog"]')?.getAttribute("aria-label")).toBe("Card: Plan");
    expect(box().value).toBe("Refused text");
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick(1_000);
    expect($$(".panel")).toHaveLength(1);
    expect($('[role="dialog"]')?.getAttribute("aria-label")).toBe("Card: Plan");
    fake.state.refuse = null;
    fake.state.delay = 500;
    type(box(), "Fixed text");
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    expect($('[role="dialog"]')?.getAttribute("aria-label")).toBe("Card: Plan");
    await tick(1_000);
    expect(fake.card("Plan").description).toBe("Fixed text");
    expect($("#side-panel-title")?.textContent).toBe("Board settings");
    // Closed, focus goes back to the settings button that opened it, not to the card.
    key($('[role="dialog"]')!, "Escape");
    expect(document.activeElement?.getAttribute("title")).toMatch(/^Board settings/);
  });

  it("closes for a card someone else deleted when nothing typed is unsaved, with focus on the card that took its place", async () => {
    const fake = await three();
    cardEl("B").focus();
    cardEl("B").click();
    await tick();
    fake.commit([{ op: "deleteCard", id: fake.card("B").id }], "other");
    expect($('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(cardEl("C"));
  });

  it("keeps the due date box, and the date being typed in it, when someone else's change redraws the panel", async () => {
    const fake = await withCard();
    const due = $<HTMLInputElement>('input[aria-label="Due date"]')!;
    due.focus();
    // Typed, not yet committed (no change event).
    due.value = "2026-07-01";
    due.dispatchEvent(new Event("input", { bubbles: true }));
    fake.commit([{ op: "updateCard", id: fake.card("Plan").id, title: "Plan B" }], "other");
    expect($<HTMLInputElement>('input[aria-label="Due date"]')).toBe(due);
    expect(due.value).toBe("2026-07-01");
    expect(document.activeElement).toBe(due);
  });

  it("keeps a refused name in the Person dialog, with the reason, and puts focus back when it closes", async () => {
    const fake = await withCard();
    const addPerson = $$<HTMLButtonElement>(".toggle-chip.add")[0];
    addPerson.focus();
    addPerson.click();
    const input = $<HTMLInputElement>(".prompt-overlay input")!;
    fake.state.refuse = "The board holds 100 people, which is as many as it can.";
    input.value = "Dana Ortiz";
    key(input, "Enter");
    await tick();
    expect($(".prompt-overlay")).not.toBeNull();
    expect(input.value).toBe("Dana Ortiz");
    expect($(".prompt-overlay .field-error")?.textContent).toContain("as many as it can");
    // The dialog over the card panel is the only one Tab goes round, and Escape in it closes only it.
    const stops = [...$(".prompt-card")!.querySelectorAll<HTMLElement>("input, button")];
    key(input, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(stops.at(-1));
    key(document.activeElement!, "Tab");
    expect(document.activeElement).toBe(input);
    expect($(".prompt-overlay")).not.toBeNull();
    fake.state.refuse = null;
    key(input, "Enter");
    await tick();
    expect($(".prompt-overlay")).toBeNull();
    expect($('[role="dialog"]')?.getAttribute("aria-label")).toBe("Card: Plan");
    expect(fake.card("Plan").assignees).toHaveLength(1);
    expect((document.activeElement as HTMLElement).dataset.keep).toBe("add-person");
    (document.activeElement as HTMLElement).click();
    expect($(".prompt-overlay")).not.toBeNull();
    key($<HTMLInputElement>(".prompt-overlay input")!, "Escape");
    expect($(".prompt-overlay")).toBeNull();
    expect($('[role="dialog"]')).not.toBeNull();
  });

  /* ── Quick add: the draft is the page's, and only what the server added leaves it ── */

  it("keeps the titles past the batch limit in the box, and says how many were added and how many remain", async () => {
    const fake = await open();
    $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!.click();
    const input = $<HTMLTextAreaElement>(".composer textarea")!;
    type(input, Array.from({ length: 51 }, (_, i) => `Task ${i + 1}`).join("\n"));
    key(input, "Enter");
    await tick();
    expect(fake.data().cards.size).toBe(50);
    expect(input.value).toBe("Task 51");
    expect($(".composer .note")?.textContent).toBe("1 more title stays here: an add takes at most 50. Press Enter to add it.");
    key(input, "Enter");
    await tick();
    expect(fake.data().cards.size).toBe(51);
    expect(input.value).toBe("");
  });

  it("shows the titles of an add whose column someone else deleted meanwhile, and puts them into another column", async () => {
    const fake = await open();
    fake.state.delay = 1_000;
    $<HTMLButtonElement>(`.column[data-state="${S.review}"] .quick-add`)!.click();
    type($<HTMLTextAreaElement>(".composer textarea")!, "Check copy\nCheck links");
    key($<HTMLTextAreaElement>(".composer textarea")!, "Enter");
    await tick();
    fake.commit([{ op: "deleteState", id: S.review }], "other");
    await tick(1_000);
    expect(fake.data().cards.size).toBe(0);
    const stranded = $(".stranded")!;
    expect(stranded.textContent).toContain('someone else deleted the column "Review"');
    expect(stranded.querySelector("textarea")!.value).toBe("Check copy\nCheck links");
    // Still there after more redraws.
    fake.commit([{ op: "addCard", card: { title: "Elsewhere" } }], "other");
    expect($<HTMLTextAreaElement>(".stranded textarea")!.value).toBe("Check copy\nCheck links");
    const target = $<HTMLSelectElement>(".stranded select")!;
    target.value = S.done;
    $$<HTMLButtonElement>(".stranded button").find((each) => each.textContent === "Put them there")!.click();
    expect($(".stranded")).toBeNull();
    const box2 = $<HTMLTextAreaElement>(`.column[data-state="${S.done}"] .composer textarea`)!;
    expect(box2.value).toBe("Check copy\nCheck links");
    expect(document.activeElement).toBe(box2);
  });

  it("keeps what is typed when the box is closed with Escape or its close button", async () => {
    await open();
    $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!.click();
    type($<HTMLTextAreaElement>(".composer textarea")!, "Half a thought");
    key($<HTMLTextAreaElement>(".composer textarea")!, "Escape");
    expect($(".composer")).toBeNull();
    const reopen = $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!;
    expect(document.activeElement).toBe(reopen);
    expect(reopen.textContent).toBe("Add card (draft kept)");
    reopen.click();
    expect($<HTMLTextAreaElement>(".composer textarea")!.value).toBe("Half a thought");
    $<HTMLButtonElement>('.composer button[title^="Close"]')!.click();
    $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!.click();
    expect($<HTMLTextAreaElement>(".composer textarea")!.value).toBe("Half a thought");
  });

  /* ── Moves: only into a column that is unambiguously there ── */

  it("moves nothing for a drop in a gap or on a column deleted during the drag", async () => {
    const fake = await three();
    layout();
    // Into the gap between To do and In progress.
    pointer("pointerdown", cardEl("A"), 20, 120);
    pointer("pointermove", window, 590, 120);
    expect($$(".column.drop")).toHaveLength(0);
    pointer("pointerup", window, 590, 120);
    await tick();
    expect(fake.state.sent.filter((ops) => ops[0].op === "moveCard")).toEqual([]);
    // Into To do, which someone else deletes before the drop.
    pointer("pointerdown", cardEl("A"), 20, 120);
    pointer("pointermove", window, 320, 120);
    expect($(`.column[data-state="${S.todo}"]`)!.classList.contains("drop")).toBe(true);
    fake.commit([{ op: "deleteState", id: S.todo }], "other");
    pointer("pointerup", window, 320, 120);
    await tick();
    expect(fake.state.sent.filter((ops) => ops[0].op === "moveCard")).toEqual([]);
    expect($(".toast")?.textContent).toContain("deleted while you dragged");
    expect(titlesIn(S.backlog)).toEqual(["A", "B", "C"]);
  });

  it("drops below a short column's last card at its end, anywhere down the board's column area", async () => {
    const fake = fakeGadget();
    fake.commit([
      { op: "addCard", card: { title: "A" } },
      { op: "addCard", card: { title: "X", state: S.todo } },
    ]);
    await open(fake);
    layout();
    // To do's own box ends at y=240; the drop is at y=700, still inside the board's column area.
    pointer("pointerdown", cardEl("A"), 20, 120);
    pointer("pointermove", window, 320, 700);
    expect($(`.column[data-state="${S.todo}"]`)!.classList.contains("drop")).toBe(true);
    pointer("pointerup", window, 320, 700);
    await tick();
    expect(fake.state.sent.at(-1)).toEqual([{ op: "moveCard", id: fake.card("A").id, state: S.todo, after: fake.card("X").id }]);
    expect(titlesIn(S.todo)).toEqual(["X", "A"]);
  });

  it("drops where the pointer is at release when the board scrolled under a still pointer", async () => {
    const fake = await three();
    layout();
    pointer("pointerdown", cardEl("A"), 20, 120);
    pointer("pointermove", window, 320, 120);
    expect($(`.column[data-state="${S.todo}"]`)!.classList.contains("drop")).toBe(true);
    // The board scrolls one column along without the pointer moving: In progress is now under it.
    view.scrolled = 300;
    $(".board")!.dispatchEvent(new Event("scroll"));
    expect($(`.column[data-state="${S.todo}"]`)!.classList.contains("drop")).toBe(false);
    expect($(`.column[data-state="${S.doing}"]`)!.classList.contains("drop")).toBe(true);
    pointer("pointerup", window, 320, 120);
    await tick();
    expect(fake.card("A").state).toBe(S.doing);
  });

  it("moves nothing from \"Move to\" when the column was deleted while the menu was open", async () => {
    const fake = await three();
    key(cardEl("A"), "m");
    fake.commit([{ op: "deleteState", id: S.review }], "other");
    menuItem("Review").click();
    await tick();
    expect(fake.state.sent).toEqual([]);
    expect($(".toast")?.textContent).toContain("That column was deleted");
  });

  /* ── Prompts and settings fields keep refused text ── */

  it("keeps a refused state name in the Add state dialog, keeps Tab inside it, and puts focus back when it closes", async () => {
    await open();
    const addState = $<HTMLButtonElement>(".add-col")!;
    addState.focus();
    addState.click();
    const input = $<HTMLInputElement>(".prompt-overlay input")!;
    input.value = "Review";
    key(input, "Enter");
    await tick();
    expect($(".prompt-overlay")).not.toBeNull();
    expect(input.value).toBe("Review");
    expect($(".prompt-overlay .field-error")?.textContent).toContain('already a state named "Review"');
    expect(document.activeElement).toBe(input);
    // Shift+Tab from the field goes round to OK, and Tab from OK back to the field.
    key(input, "Tab", { shiftKey: true });
    expect(document.activeElement?.textContent).toBe("Add");
    key(document.activeElement!, "Tab");
    expect(document.activeElement).toBe(input);
    key(input, "Escape");
    expect($(".prompt-overlay")).toBeNull();
    expect(document.activeElement).toBe(addState);
  });

  it("keeps the Add state dialog open while the column is on its way, and shows the board's refusal in it", async () => {
    const fake = await open();
    fake.state.delay = 1_000;
    fake.state.refuse = "The board holds 20 states, which is as many as it can.";
    $<HTMLButtonElement>(".add-col")!.click();
    const input = $<HTMLInputElement>(".prompt-overlay input")!;
    type(input, "QA");
    key(input, "Enter");
    await tick();
    expect($(".prompt-overlay .prompt-status")?.textContent).toBe("Adding…");
    await tick(1_000);
    expect($(".prompt-overlay")).not.toBeNull();
    expect(input.value).toBe("QA");
    expect(input.readOnly).toBe(false);
    expect($(".prompt-overlay .field-error")?.textContent).toContain("as many as it can");
    expect(document.activeElement).toBe(input);
  });

  it("keeps a refused name from an Add state dialog closed while it was on its way, in a notice that opens it again", async () => {
    const fake = await open();
    fake.state.delay = 1_000;
    fake.state.refuse = "The board holds 20 states, which is as many as it can.";
    $<HTMLButtonElement>(".add-col")!.click();
    type($<HTMLInputElement>(".prompt-overlay input")!, "QA");
    key($<HTMLInputElement>(".prompt-overlay input")!, "Enter");
    await tick();
    const close = $$<HTMLButtonElement>(".prompt-overlay button").find((each) => each.textContent === "Close")!;
    close.click();
    expect($(".prompt-overlay")).toBeNull();
    fake.state.delay = 0;
    await tick(1_000);
    const notice = $(".notices .stranded")!;
    expect(notice.textContent).toContain('Not added: the state "QA": The board holds 20 states');
    expect(notice.querySelector("textarea")!.value).toBe("QA");
    $$<HTMLButtonElement>(".notices button").find((each) => each.textContent === "Open again")!.click();
    await tick();
    expect($<HTMLInputElement>(".prompt-overlay input")!.value).toBe("QA");
    expect($(".notices .stranded")).toBeNull();
  });

  it("keeps focus in the quick add box it opens, so typing goes there", async () => {
    await open();
    const add = $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!;
    add.focus();
    add.click();
    expect(document.activeElement).toBe($(`.column[data-state="${S.todo}"] .composer textarea`));
  });

  it("keeps a WIP limit that is not a number in the column's dialog, saying why", async () => {
    const fake = await open();
    $<HTMLButtonElement>(`.column[data-state="${S.doing}"] .col-head button`)!.click();
    menuItem("Set WIP limit").click();
    const input = $<HTMLInputElement>(".prompt-overlay input")!;
    input.value = "three";
    key(input, "Enter");
    await tick();
    expect(input.value).toBe("three");
    expect($(".prompt-overlay .field-error")?.textContent).toContain("whole number");
    input.value = "3";
    key(input, "Enter");
    await tick();
    expect(fake.data().meta.states.find((state) => state.id === S.doing)!.wipLimit).toBe(3);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Column options");
  });

  it("keeps a name the board refused in its settings field, marked, after the panel redraws", async () => {
    const fake = await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    const field = () => $<HTMLInputElement>('input[aria-label="Name of To do"]')!;
    field().focus();
    type(field(), "Review");
    key(field(), "Enter");
    await tick();
    $<HTMLSelectElement>('select[aria-label="What To do means"]')!.focus();
    await tick();
    fake.commit([{ op: "addCard", card: { title: "Elsewhere" } }], "other");
    expect(field().value).toBe("Review");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect($(".toast")?.textContent).toContain("What you typed is kept in the field.");
    // Escape puts the stored name back.
    field().focus();
    key(field(), "Escape");
    expect(field().value).toBe("To do");
  });

  it("clears the new person's name only once the board has them", async () => {
    const fake = await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    $$<HTMLButtonElement>('.panel [role="tab"]').find((each) => each.textContent === "People")!.click();
    const name = () => $<HTMLInputElement>('input[aria-label="New person\'s name"]')!;
    fake.state.refuse = "The board holds 100 people, which is as many as it can.";
    type(name(), "Ezra Lin");
    button("Add person").click();
    await tick();
    expect(name().value).toBe("Ezra Lin");
    expect(name().getAttribute("aria-invalid")).toBe("true");
    fake.state.refuse = null;
    button("Add person").click();
    await tick();
    expect(fake.data().meta.people.map((person) => person.name)).toEqual(["Ezra Lin"]);
    expect(name().value).toBe("");
  });

  it("keeps a WIP limit that is not a whole number in its settings field", async () => {
    await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    const limit = () => $<HTMLInputElement>('input[aria-label="WIP limit of In progress"]')!;
    type(limit(), "0");
    key(limit(), "Enter");
    await tick();
    expect(limit().value).toBe("0");
    expect(limit().getAttribute("aria-invalid")).toBe("true");
  });

  it("opens \"Who are you?\" again with a name the board refused, and the reason", async () => {
    const fake = await open();
    fake.state.refuse = "The board holds 100 people, which is as many as it can.";
    $<HTMLButtonElement>('button[title^="You are a guest"]')!.click();
    const name = $<HTMLInputElement>('.menu input[aria-label="Your name"]')!;
    type(name, "Cleo Park");
    key(name, "Enter");
    await tick();
    const again = $<HTMLInputElement>('.menu input[aria-label="Your name"]')!;
    expect(again.value).toBe("Cleo Park");
    expect($(".menu .field-error")?.textContent).toContain("as many as it can");
  });
});

describe("reports filtered by a label someone else deletes", () => {
  it("shows every label's cards, and says why, rather than none", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addCard", card: { title: "Shipped", state: S.done } }]);
    await open(fake);
    $$<HTMLButtonElement>(".bar .seg button").find((each) => each.textContent === "Reports")!.click();
    const tile = (name: string) => $$(".tile").find((each) => each.querySelector(".k")?.textContent === name)!;
    const select = () => $<HTMLSelectElement>('select[aria-label="Only cards with label"]')!;
    select().value = L.feature;
    select().dispatchEvent(new Event("change"));
    expect(tile("Shipped").querySelector(".v")?.textContent).toBe("0");
    fake.commit([{ op: "deleteLabel", id: L.feature }], "other");
    expect(select().value).toBe("");
    expect(tile("Shipped").querySelector(".v")?.textContent).toBe("1");
    expect($(".report-controls")?.textContent).toContain("The label chosen was deleted: showing all labels.");
  });
});

describe("where focus goes", () => {
  const button = (text: string) => $$<HTMLButtonElement>("button").find((each) => each.textContent === text)!;

  it("stays on the view button that switched the view", async () => {
    await open();
    button("Reports").focus();
    button("Reports").click();
    expect(document.activeElement).toBe(button("Reports"));
    expect(button("Reports").getAttribute("aria-pressed")).toBe("true");
    button("Board").focus();
    button("Board").click();
    expect(document.activeElement).toBe(button("Board"));
  });

  it("keeps Tab and Shift+Tab inside the archive and the settings panels", async () => {
    await open();
    for (const opener of ['button[title^="Archived cards"]', 'button[title^="Board settings"]']) {
      $<HTMLButtonElement>(opener)!.click();
      await tick();
      const panel = $('[role="dialog"]')!;
      const stops = [...panel.querySelectorAll<HTMLElement>("button, input, select, textarea")].filter((each) => !(each as HTMLButtonElement).disabled);
      stops[0].focus();
      key(stops[0], "Tab", { shiftKey: true });
      expect(document.activeElement).toBe(stops.at(-1));
      key(stops.at(-1)!, "Tab");
      expect(document.activeElement).toBe(stops[0]);
      // From outside the panel (focus a redraw dropped), Tab goes into it.
      document.body.focus();
      key(document.body, "Tab");
      expect(panel.contains(document.activeElement)).toBe(true);
      key(document.activeElement!, "Escape");
      expect(document.activeElement).toBe($(opener));
    }
  });

  it("keeps Tab inside the card panel", async () => {
    await withCard();
    const panel = $('[role="dialog"]')!;
    const stops = [...panel.querySelectorAll<HTMLElement>("button, input, select, textarea")].filter((each) => !(each as HTMLButtonElement).disabled);
    stops[0].focus();
    key(stops[0], "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(stops.at(-1));
    key(stops.at(-1)!, "Tab");
    expect(document.activeElement).toBe(stops[0]);
  });

  it("does not leave focus on a control a redraw disabled, nor send it out of the dialog", async () => {
    const fake = await withCard();
    $<HTMLSelectElement>('select[aria-label="State"]')!.focus();
    fake.commit([{ op: "archiveCard", id: fake.card("Plan").id }], "other");
    expect($<HTMLSelectElement>('select[aria-label="State"]')!.disabled).toBe(true);
    expect(document.activeElement).toBe($('[role="dialog"]'));
  });

  it("moves focus to Cancel on Delete…, and back to Delete… on Cancel", async () => {
    await withCard();
    button("Delete…").focus();
    button("Delete…").click();
    expect(document.activeElement?.textContent).toBe("Cancel");
    button("Cancel").click();
    expect(document.activeElement?.textContent).toBe("Delete…");
  });

  it("moves focus to Keep when an archived card's delete is asked, and back on Keep", async () => {
    const fake = fakeGadget();
    fake.commit([{ op: "addCard", card: { title: "Old" } }]);
    fake.commit([{ op: "archiveCard", id: fake.card("Old").id }]);
    await open(fake);
    $<HTMLButtonElement>('button[title^="Archived cards"]')!.click();
    await tick();
    $<HTMLButtonElement>('button[aria-label="Delete Old"]')!.click();
    expect(document.activeElement?.textContent).toBe("Keep");
    button("Keep").click();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete Old");
  });

  it("returns focus to the menu's button when an item closes it, and keeps it on a toggled filter", async () => {
    await open();
    const labels = $<HTMLButtonElement>('button[title^="Filter by label"]')!;
    labels.click();
    menuItem("Feature").click();
    expect(document.activeElement?.textContent).toContain("Feature");
    menuItem("Clear").click();
    expect(document.activeElement).toBe(labels);
  });

  it("puts focus on a neighbouring card when a card is archived from its menu", async () => {
    await three();
    const card = cardEl("B");
    card.focus();
    key(card, "m");
    menuItem("Archive").click();
    expect(document.activeElement).toBe(cardEl("C"));
  });

  it("puts focus in the search box after Clear filter", async () => {
    await three();
    const search = $<HTMLInputElement>('input[aria-label="Filter cards by text"]')!;
    type(search, "nothing like this");
    button("Clear filter").focus();
    button("Clear filter").click();
    expect(document.activeElement).toBe(search);
  });

  it("keeps focus on a column's button when another editor moves the column", async () => {
    const fake = await open();
    const options = $<HTMLButtonElement>(`.column[data-state="${S.review}"] .col-head button`)!;
    options.focus();
    fake.commit([{ op: "moveState", id: S.review, at: "first" }], "other");
    expect(document.activeElement).toBe(options);
  });
});

describe("the fifth review's rules (regression)", () => {
  it("names the column in every keyboard move, so a card someone else moved is not followed there", async () => {
    const fake = await three();
    key(cardEl("A"), "ArrowDown", { altKey: true });
    await tick();
    expect(fake.state.sent.at(-1)).toEqual([{ op: "moveCard", id: fake.card("A").id, state: S.backlog, after: fake.card("B").id }]);
    key(cardEl("C"), "ArrowUp", { altKey: true, shiftKey: true });
    await tick();
    expect(fake.state.sent.at(-1)).toEqual([{ op: "moveCard", id: fake.card("C").id, state: S.backlog, at: "top" }]);
  });

  it("closes the Person prompt with the card panel when someone deletes the card, keeping what was typed, with focus nowhere behind it", async () => {
    const fake = await withCard();
    $<HTMLButtonElement>('.panel button[data-keep="add-person"]')!.click();
    const input = $<HTMLInputElement>(".prompt-card input")!;
    type(input, "Zed Typed");
    fake.commit([{ op: "deleteCard", id: fake.card("Plan").id }], "other");
    await tick();
    expect($(".prompt-card")).toBeNull();
    expect($(".panel")).toBeNull();
    const kept = $$(".notices .stranded").find((each) => each.querySelector("textarea")?.value === "Zed Typed");
    expect(kept?.querySelector("strong")?.textContent).toBe("Zed Typed was not assigned: It was closed with what it was opened from, before it was sent.");
    expect(document.activeElement?.closest(".panel, .prompt-card")).toBeNull();
  });

  it("keeps a refused rename's notice when Open again cannot open, because its column is gone", async () => {
    const fake = await open();
    $<HTMLButtonElement>(`.column[data-state="${S.review}"] [aria-label="Column options"]`)!.click();
    menuItem("Rename…").click();
    fake.state.delay = 1_000;
    const input = $<HTMLInputElement>(".prompt-card input")!;
    type(input, "Checking");
    key(input, "Enter");
    await tick();
    $$<HTMLButtonElement>(".prompt-card button").find((each) => each.textContent === "Close")!.click();
    fake.commit([{ op: "deleteState", id: S.review }], "other");
    await tick(1_000);
    const notice = () => $$(".notices .stranded").find((each) => each.querySelector("textarea")?.value === "Checking");
    expect(notice()?.querySelector("strong")?.textContent).toMatch(/^Not renamed: Review to "Checking": /);
    $$<HTMLButtonElement>("button").find((each) => each.textContent === "Open again" && notice()?.contains(each))!.click();
    expect($(".prompt-card")).toBeNull();
    expect(notice()).toBeDefined();
  });

  it("keeps a Settings name the board refused after Settings closed, in its field when Settings opens again", async () => {
    const fake = await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    fake.state.delay = 1_000;
    const field = $<HTMLInputElement>('input[aria-label="Name of Review"]')!;
    type(field, "QA");
    field.dispatchEvent(new FocusEvent("blur"));
    key(document.body, "Escape");
    fake.state.refuse = 'ops[0] (updateState): there is already a state named "QA".';
    await tick(1_000);
    expect($(".panel")).toBeNull();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    const again = $<HTMLInputElement>(`input[data-keep="state-name:${S.review}"]`)!;
    expect(again.value).toBe("QA");
    expect(again.getAttribute("aria-invalid")).toBe("true");
  });

  it("moves a WIP limit typed for a column someone deletes into a notice, to copy", async () => {
    const fake = await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    const limit = $<HTMLInputElement>('input[aria-label="WIP limit of In progress"]')!;
    limit.focus();
    type(limit, "7");
    fake.commit([{ op: "deleteState", id: S.doing }], "other");
    limit.blur();
    await tick();
    const kept = $$(".notices .stranded").find((each) => each.querySelector("textarea")?.value === "7");
    expect(kept?.querySelector("strong")?.textContent).toBe("The WIP limit of In progress was not saved: someone else deleted it.");
    expect(fake.state.sent).toEqual([]);
  });
});

describe("export", () => {
  it("draws the board once, read-only, without subscribing", async () => {
    (globalThis as { gadgetExportFormatId?: unknown }).gadgetExportFormatId = "pdf";
    const fake = fakeGadget();
    fake.commit([{ op: "addCard", card: { title: "Printed" } }]);
    await open(fake);
    expect(fake.state.subscribes).toBe(0);
    expect($(".bar")).toBeNull();
    expect(titlesIn(S.backlog)).toEqual(["Printed"]);
    expect($(".quick-add")).toBeNull();
    expect($(".card-menu")).toBeNull();
    cardEl("Printed").click();
    expect($('[role="dialog"]')).toBeNull();
  });
});

describe("the sixth review's rules (regression)", () => {
  it("never reads a WIP limit it cannot read as no limit: the field keeps what was typed, marked, and sends nothing", async () => {
    const fake = await open();
    fake.commit([{ op: "updateState", id: S.review, wipLimit: 7 }], "other");
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    const limit = () => $<HTMLInputElement>('input[aria-label="WIP limit of Review"]')!;
    // A text box: a number box the browser cannot read reports "", which reads as no limit.
    expect(limit().type).toBe("text");
    expect(limit().getAttribute("inputmode")).toBe("numeric");
    // No maxlength: a number is read as typed, whole, never cut to fit.
    expect(limit().hasAttribute("maxlength")).toBe(false);
    limit().focus();
    type(limit(), "e");
    key(limit(), "Enter");
    await tick();
    expect(limit().value).toBe("e");
    expect(limit().getAttribute("aria-invalid")).toBe("true");
    expect(limit().title).toBe(`A WIP limit is a whole number from 1 to ${LIMITS.wipLimit}, or nothing for no limit.`);
    expect(fake.state.sent).toEqual([]);
    expect(fake.data().meta.states.find((state) => state.id === S.review)!.wipLimit).toBe(7);
    // Emptied, it means no limit.
    type(limit(), "");
    key(limit(), "Enter");
    await tick();
    expect(fake.data().meta.states.find((state) => state.id === S.review)!.wipLimit).toBeNull();
  });

  it("refuses a quick-add title longer than the board takes, naming its line and the limit, and sends nothing", async () => {
    const fake = await open();
    $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!.click();
    const input = $<HTMLTextAreaElement>(`.column[data-state="${S.todo}"] .composer textarea`)!;
    const typed = `First\n\n${"x".repeat(LIMITS.title + 1)}\nLast`;
    type(input, typed);
    key(input, "Enter");
    await tick();
    expect(fake.state.sent).toEqual([]);
    expect(input.value).toBe(typed);
    expect($(`.column[data-state="${S.todo}"] .composer .note`)!.textContent).toBe(`Line 3 is ${LIMITS.title + 1} characters long; a card title takes at most ${LIMITS.title}. Shorten it, then press Enter. Nothing was added.`);
    // At the limit, it is added whole.
    type(input, `First\n${"x".repeat(LIMITS.title)}`);
    key(input, "Enter");
    await tick();
    expect([...fake.data().cards.values()].map((card) => card.title.length)).toContain(LIMITS.title);
  });

  it("gives every one-value box the board's limit, so nothing typed is cut before it is sent", async () => {
    const fake = await withCard();
    expect($<HTMLTextAreaElement>('textarea[aria-label="Title"]')!.maxLength).toBe(LIMITS.title);
    expect($<HTMLTextAreaElement>('textarea[aria-label="Description"]')!.maxLength).toBe(LIMITS.description);
    $<HTMLButtonElement>('.panel button[data-keep="add-person"]')!.click();
    const person = $<HTMLInputElement>(".prompt-card input")!;
    expect(person.maxLength).toBe(LIMITS.personName);
    // What fits is sent as typed.
    type(person, "P".repeat(LIMITS.personName));
    key(person, "Enter");
    await tick();
    expect(fake.data().meta.people.map((each) => each.name)).toContain("P".repeat(LIMITS.personName));
    key(document.body, "Escape");
    await tick();
    $<HTMLButtonElement>(".add-col")!.click();
    expect($<HTMLInputElement>(".prompt-card input")!.maxLength).toBe(LIMITS.stateName);
  });

  it("brings a refused Person draft back in the Person dialog of its card; only then does its notice go", async () => {
    const fake = await withCard();
    $<HTMLButtonElement>('.panel button[data-keep="add-person"]')!.click();
    const input = $<HTMLInputElement>(".prompt-card input")!;
    type(input, "Zed");
    fake.state.delay = 1_000;
    fake.state.refuse = 'ops[0] (updateCard): no person "Zed".';
    key(input, "Enter");
    await tick();
    $$<HTMLButtonElement>(".prompt-card button").find((each) => each.textContent === "Close")!.click();
    await tick(1_000);
    fake.state.delay = 0;
    const notice = () => $$(".notices .stranded").find((each) => each.querySelector("textarea")?.value === "Zed");
    expect(notice()).toBeDefined();
    key(document.body, "Escape");
    await tick();
    expect($(".panel")).toBeNull();
    $$<HTMLButtonElement>("button").find((each) => each.textContent === "Open the card" && notice()?.contains(each))!.click();
    await tick();
    expect($(".panel")).not.toBeNull();
    expect($<HTMLInputElement>(".prompt-card input")!.value).toBe("Zed");
    expect(notice()).toBeUndefined();
  });

  it("keeps a refused Person draft's notice when its card is gone", async () => {
    const fake = await withCard();
    $<HTMLButtonElement>('.panel button[data-keep="add-person"]')!.click();
    type($<HTMLInputElement>(".prompt-card input")!, "Zed");
    fake.state.delay = 1_000;
    fake.state.refuse = 'ops[0] (updateCard): no person "Zed".';
    key($<HTMLInputElement>(".prompt-card input")!, "Enter");
    await tick();
    $$<HTMLButtonElement>(".prompt-card button").find((each) => each.textContent === "Close")!.click();
    await tick(1_000);
    fake.state.delay = 0;
    key(document.body, "Escape");
    await tick();
    fake.commit([{ op: "deleteCard", id: fake.card("Plan").id }], "other");
    await tick();
    const notice = () => $$(".notices .stranded").find((each) => each.querySelector("textarea")?.value === "Zed");
    $$<HTMLButtonElement>("button").find((each) => each.textContent === "Open the card" && notice()?.contains(each))!.click();
    await tick();
    expect($(".prompt-card")).toBeNull();
    expect(notice()).toBeDefined();
  });
});

describe("the seventh review's rules (regression)", () => {
  const WIP_REASON = `A WIP limit is a whole number from 1 to ${LIMITS.wipLimit}, or nothing for no limit.`;
  const limitOf = (fake: { data(): BoardData }) => fake.data().meta.states.find((state) => state.id === S.review)!.wipLimit;

  it("reads the Settings WIP limit whole: never cut, rounded, or read as another number", async () => {
    const fake = await open();
    fake.commit([{ op: "updateState", id: S.review, wipLimit: 7 }], "other");
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    const limit = () => $<HTMLInputElement>('input[aria-label="WIP limit of Review"]')!;
    expect(limit().hasAttribute("maxlength")).toBe(false);
    for (const typed of ["1000", "12.5", " ", "1e2", "0xA", "0", "-3"]) {
      limit().focus();
      type(limit(), typed);
      key(limit(), "Enter");
      await tick();
      expect(limit().value, JSON.stringify(typed)).toBe(typed);
      expect(limit().getAttribute("aria-invalid")).toBe("true");
      expect(limit().title).toBe(WIP_REASON);
      expect(limitOf(fake)).toBe(7);
    }
    expect(fake.state.sent).toEqual([]);
    for (const [typed, saved] of [["007", 7], ["999", 999], [" 12 ", 12], ["", null]] as const) {
      type(limit(), typed);
      key(limit(), "Enter");
      await tick();
      expect(limitOf(fake), JSON.stringify(typed)).toBe(saved);
      expect(limit().hasAttribute("aria-invalid")).toBe(false);
    }
  });

  it("reads the column's WIP limit dialog the same way", async () => {
    const fake = await open();
    fake.commit([{ op: "updateState", id: S.review, wipLimit: 7 }], "other");
    $<HTMLButtonElement>(`.column[data-state="${S.review}"] [aria-label="Column options"]`)!.click();
    menuItem("WIP limit: 7…").click();
    const input = $<HTMLInputElement>(".prompt-overlay input")!;
    expect(input.hasAttribute("maxlength")).toBe(false);
    for (const typed of ["1000", "12.5", " ", "1e2", "0xA", "0"]) {
      input.value = typed;
      key(input, "Enter");
      await tick();
      expect(input.value).toBe(typed);
      expect($(".prompt-overlay .field-error")!.textContent).toBe(WIP_REASON);
      expect(limitOf(fake)).toBe(7);
    }
    expect(fake.state.sent).toEqual([]);
    input.value = "007";
    key(input, "Enter");
    await tick();
    expect(limitOf(fake)).toBe(7);
    expect($(".prompt-overlay")).toBeNull();
    $<HTMLButtonElement>(`.column[data-state="${S.review}"] [aria-label="Column options"]`)!.click();
    menuItem("WIP limit: 7…").click();
    $<HTMLInputElement>(".prompt-overlay input")!.value = "999";
    key($<HTMLInputElement>(".prompt-overlay input")!, "Enter");
    await tick();
    expect(limitOf(fake)).toBe(999);
  });

  it("keeps a recovered Person draft when its card is deleted under the dialog that recovered it", async () => {
    const fake = await withCard();
    $<HTMLButtonElement>('.panel button[data-keep="add-person"]')!.click();
    type($<HTMLInputElement>(".prompt-card input")!, "Zed");
    fake.state.delay = 1_000;
    fake.state.refuse = 'ops[0] (updateCard): no person "Zed".';
    key($<HTMLInputElement>(".prompt-card input")!, "Enter");
    await tick();
    $$<HTMLButtonElement>(".prompt-card button").find((each) => each.textContent === "Close")!.click();
    await tick(1_000);
    fake.state.delay = 0;
    const notice = () => $$(".notices .stranded").find((each) => each.querySelector("textarea")?.value === "Zed");
    $$<HTMLButtonElement>("button").find((each) => each.textContent === "Open the card" && notice()?.contains(each))!.click();
    await tick();
    expect($<HTMLInputElement>(".prompt-card input")!.value).toBe("Zed");
    expect(notice()).toBeUndefined();
    // Someone deletes the card before the recovered text is touched: it goes back to a notice.
    fake.commit([{ op: "deleteCard", id: fake.card("Plan").id }], "other");
    await tick();
    expect($(".prompt-card")).toBeNull();
    expect(notice()).toBeDefined();
  });

  it("saves the due date the box shows when it is left: a partial date is marked, every part cleared is no date", async () => {
    const fake = await withCard();
    fake.commit([{ op: "updateCard", id: fake.card("Plan").id, due: "2027-03-15" }], "other");
    await tick();
    const due = $<HTMLInputElement>('input[aria-label="Due date"]')!;
    let partial = true;
    Object.defineProperty(due, "validity", { get: () => ({ badInput: partial }) });
    due.focus();
    // The first part cleared: the browser reads the box as "" with bad input, and fires change.
    due.value = "";
    due.dispatchEvent(new Event("input", { bubbles: true }));
    due.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(due.getAttribute("aria-invalid")).toBe("true");
    expect(fake.card("Plan").due).toBe("2027-03-15");
    // The last part cleared: an input event only, and then the box is left.
    partial = false;
    due.dispatchEvent(new Event("input", { bubbles: true }));
    due.blur();
    await tick();
    expect(due.hasAttribute("aria-invalid")).toBe(false);
    expect(fake.card("Plan").due).toBeNull();
    // A partial date left as it is stays marked, and nothing is sent.
    fake.commit([{ op: "updateCard", id: fake.card("Plan").id, due: "2027-04-01" }], "other");
    await tick();
    const sent = fake.state.sent.length;
    due.focus();
    partial = true;
    due.value = "";
    due.dispatchEvent(new Event("input", { bubbles: true }));
    due.blur();
    await tick();
    expect(due.getAttribute("aria-invalid")).toBe("true");
    expect(fake.state.sent).toHaveLength(sent);
    // Clear saves no date and takes the mark away.
    partial = false;
    $<HTMLButtonElement>('button[aria-label="Clear the due date"]')!.click();
    await tick();
    expect(fake.card("Plan").due).toBeNull();
    expect(due.hasAttribute("aria-invalid")).toBe(false);
  });
});
