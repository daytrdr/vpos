import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import client, { type Editor } from "../files/client.ts";
import { closeMenu } from "../files/lib/app.ts";
import { applyOps, starterMeta } from "../files/lib/model.ts";
import type { BoardData, BoardEvent, BoardOp, ChangeEvent, EditResult, GadgetStub, PresenceMessage, Snapshot, Subscriber } from "../files/lib/protocol.ts";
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
  // must not trust it. `delay` holds each edit's answer back that long.
  const state = { subscriber: undefined as Subscriber | undefined, seq: 0, subscribes: 0, refuse: null as string | null, sent: [] as BoardOp[][], presence: [] as unknown[], delay: 0 };
  const emit = (event: BoardEvent) => state.subscriber?.(structuredClone(event));
  // Applies ops as the server does and tells the subscriber; `lost` numbers the change and drops it.
  const commit = (ops: BoardOp[], senderId?: string, lost = false): EditResult => {
    const result = applyOps(data, ops, { now: Date.now() });
    if (result.conflicts.length) return { revision: data.meta.revision, created: [], conflicts: result.conflicts, change: null };
    data = result.data;
    const change = {
      type: "change",
      seq: ++state.seq,
      revision: data.meta.revision,
      ...(result.metaChanged && { meta: data.meta }),
      cards: result.changed.map((id) => data.cards.get(id)!),
      removed: result.removed,
      ...(senderId && { senderId }),
    } as ChangeEvent;
    if (!lost) emit(change);
    return { revision: data.meta.revision, created: result.created, conflicts: [], change: structuredClone(change) };
  };
  const snapshot = (): Snapshot => structuredClone({ meta: data.meta, cards: [...data.cards.values()], seq: state.seq } as Snapshot);
  const gadget: GadgetStub = {
    subscribe: async (callback) => {
      state.subscriber = callback;
      state.subscribes++;
      return snapshot();
    },
    heartbeat: async () => ({ revision: data.meta.revision, seq: state.seq, subscribed: state.subscriber !== undefined }) as Awaited<ReturnType<GadgetStub["heartbeat"]>>,
    setPresence: async (_clientId, presence) => void state.presence.push(presence),
    snapshot: async () => snapshot(),
    applyOps: async (ops, senderId) => {
      state.sent.push(structuredClone(ops));
      if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
      if (state.refuse) throw new Error(`BoardError: ${state.refuse}`);
      return commit(ops, senderId);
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
    // A layout: columns 300px apart, cards 80px apart.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const element = this as HTMLElement;
      const column = element.closest<HTMLElement>(".column");
      const index = fake.data().meta.states.findIndex((state) => state.id === column?.dataset.state);
      const left = index * 300;
      if (element.classList.contains("card")) {
        const row = [...element.parentElement!.children].filter((each) => each.classList.contains("card")).indexOf(element);
        return { left, right: left + 280, top: 100 + row * 80, bottom: 170 + row * 80, width: 280, height: 70, x: left, y: 100 + row * 80, toJSON: () => ({}) };
      }
      return { left, right: left + 280, top: 0, bottom: 800, width: 280, height: 800, x: left, y: 0, toJSON: () => ({}) };
    });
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
    expect($(".toast")?.textContent).toBe('no card "x".');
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
    due.dispatchEvent(new Event("change", { bubbles: true }));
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
    expect($('[role="dialog"]')).toBeNull();
    expect(fake.state.presence.at(-1)).toMatchObject({ cardId: null });
  });
});

describe("who you are", () => {
  it("adds the viewer to the board's people and shows their name", async () => {
    const fake = await open();
    $<HTMLButtonElement>('button[title^="You are a guest"]')!.click();
    const name = $<HTMLInputElement>('.menu input[aria-label="Your name"]')!;
    name.value = "Cleo Park";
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

  it("keeps a draft that comes back in conflict after the panel closed, for when the card is opened again", async () => {
    const fake = await withCard();
    const id = fake.card("Plan").id;
    fake.commit([{ op: "updateCard", id, description: "Their draft" }], "other", true);
    fake.state.delay = 1_000;
    type(box(), "My draft");
    key($('[role="dialog"]')!, "Escape");
    expect($('[role="dialog"]')).toBeNull();
    await tick(1_000);
    expect($(".toast")?.textContent).toMatch(/did not save/);
    cardEl("Plan").click();
    expect(box().value).toBe("My draft");
    expect($(".notice")?.textContent).toContain('Theirs: "Their draft"');
  });

  it("keeps a draft the server refused after the panel closed, and sends it again", async () => {
    const fake = await withCard();
    fake.state.refuse = "The board is too large to save this.";
    type(box(), "Long draft");
    key($('[role="dialog"]')!, "Escape");
    await tick();
    fake.state.refuse = null;
    cardEl("Plan").click();
    expect(box().value).toBe("Long draft");
    box().dispatchEvent(new FocusEvent("blur"));
    await tick();
    expect(fake.card("Plan").description).toBe("Long draft");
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
    fake.commit([{ op: "moveState", id: S.backlog, index: 3 }], "other");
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
    expect(fake.state.sent.at(-1)?.[0]).toMatchObject({ op: "moveState", index: 0 });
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
describe("ids the page has not been given yet", () => {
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

  it("draws a column that is still being saved as unusable, and moves a card into it by the id the server gave", async () => {
    const fake = await three();
    fake.state.delay = 1_000;
    addColumn("QA");
    await tick();
    // Another editor adds a column first, so the id this page might have expected goes to theirs.
    fake.commit([{ op: "addState", state: { name: "Blocked", category: "doing" } }], "other");
    const pending = column("QA");
    expect(pending.classList.contains("unsaved")).toBe(true);
    expect(pending.getAttribute("aria-busy")).toBe("true");
    expect(pending.querySelectorAll("button")).toHaveLength(0);
    expect(pending.querySelector(".quick")?.textContent).toBe("Saving…");
    key(cardEl("A"), "m");
    expect(menuItem("Blocked")).toBeDefined();
    expect(menuItem("QA")).toBeUndefined();
    closeMenu();

    await tick(1_000);
    const qa = fake.data().meta.states.find((state) => state.name === "QA")!.id;
    expect(qa).toBe("state-7");
    expect(column("QA").dataset.state).toBe(qa);
    expect(column("QA").classList.contains("unsaved")).toBe(false);
    expect($$(".column.unsaved")).toHaveLength(0);
    key(cardEl("A"), "m");
    menuItem("QA").click();
    await tick(1_000);
    expect(fake.card("A").state).toBe(qa);
    expect(titlesIn(qa)).toEqual(["A"]);
    expect(titlesIn("state-6")).toEqual([]);
    expect(JSON.stringify(fake.state.sent)).not.toContain('"~');
  });

  it("keeps the quick-add text, unchangeable, until the server has added the cards", async () => {
    const fake = await open();
    $<HTMLButtonElement>(`.column[data-state="${S.todo}"] .quick-add`)!.click();
    const input = $<HTMLTextAreaElement>(`.column[data-state="${S.todo}"] .composer textarea`)!;
    fake.state.refuse = "The board is too large to save this.";
    input.value = "Write tests";
    key(input, "Enter");
    await tick();
    expect(input.value).toBe("Write tests");
    expect(input.readOnly).toBe(false);
    expect(fake.data().cards.size).toBe(0);

    fake.state.refuse = null;
    fake.state.delay = 1_000;
    key(input, "Enter");
    await tick();
    expect(input.value).toBe("Write tests");
    expect(input.readOnly).toBe(true);
    // Enter again while it is sending adds nothing twice.
    key(input, "Enter");
    await tick(1_000);
    expect(input.value).toBe("");
    expect(input.readOnly).toBe(false);
    expect(titlesIn(S.todo)).toEqual(["Write tests"]);
    expect(fake.state.sent.filter((ops) => ops[0]?.op === "addCard")).toHaveLength(2);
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
    fake.commit([{ op: "addCard", card: { title: "Next" } }], "other");
    expect(fake.card("Next").id).not.toBe(first);
    cardEl("Next").click();
    expect(box().value).toBe("");
  });

  it("knows who the viewer is only once the server has said which id it gave them", async () => {
    const fake = await open();
    fake.state.delay = 1_000;
    $<HTMLButtonElement>('button[title^="You are a guest"]')!.click();
    const name = $<HTMLInputElement>('.menu input[aria-label="Your name"]')!;
    name.value = "Cleo Park";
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
