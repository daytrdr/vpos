// The editor against the board's real Durable Object (files/server.ts), through the controllable
// connection in wire.ts: what these check about lost answers, retries and edit identity is the
// real server's answer, so they would fail if the server stopped remembering how it answered.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import client, { type Editor } from "../files/client.ts";
import { closeMenu } from "../files/lib/app.ts";
import { type GadgetClass, wire } from "./wire.ts";
import { S } from "./starter.ts";

// server.ts is type-checked under the Workers types (tsconfig.server-tests.json), which cannot share
// a program with this test's DOM types; it is loaded by a path the type checker does not follow.
const serverPath = "../files/server.ts";
const { Gadget } = (await import(/* @vite-ignore */ serverPath)) as { Gadget: GadgetClass };

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const $$ = <T extends Element = HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)];
const titlesIn = (state: string) => $$(`.cards[data-state="${state}"] .card .card-title`).map((each) => each.textContent);
const cardEl = (title: string) => $$(".card").find((each) => each.querySelector(".card-title")?.textContent === title)!;
const button = (text: string) => $$<HTMLButtonElement>("button").find((each) => each.textContent === text)!;
const key = (target: Element, keyName: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true }));
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

let editor: Editor | undefined;
async function open(board = wire(Gadget)) {
  editor = await client.main(board.gadget, { openAgentChat: vi.fn() } as never);
  await tick();
  return board;
}

// Opens the Backlog's quick add and sends `title` from it.
function quickAdd(title: string) {
  if (!$(".composer textarea")) $<HTMLButtonElement>(`.column[data-state="${S.backlog}"] .quick-add`)!.click();
  const box = $<HTMLTextAreaElement>(".composer textarea")!;
  type(box, title);
  key(box, "Enter");
  return box;
}

const cardTitles = async (board: ReturnType<typeof wire>) => (await board.board()).cards.map((card) => card.title);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 5, 10, 12));
});

afterEach(() => {
  editor?.stop();
  editor = undefined;
  closeMenu();
  document.head.replaceChildren();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("an edit whose answer is lost", () => {
  it("is confirmed by the board read again, and the lost answer after it is ignored: no \"Not added\", nothing added twice", async () => {
    const board = await open();
    board.control.dropEvents = true;
    board.control.holdReplies = true;
    board.control.loseReplies = 1;
    const box = quickAdd("Mine");
    await tick();
    // Applied by the server; its event was dropped and its answer is held.
    expect(await cardTitles(board)).toEqual(["Mine"]);
    expect(titlesIn(S.backlog)).toEqual([]);
    expect($(".composer .adding")?.textContent).toContain("Mine");
    // Someone else's edit arrives a revision ahead: the page reads the board again, which lists "Mine" as its own.
    board.control.dropEvents = false;
    await board.other([{ op: "addCard", card: { title: "Theirs" } }]);
    await tick(2_000);
    expect(titlesIn(S.backlog)).toEqual(["Mine", "Theirs"]);
    expect($(".composer .adding")?.hidden).toBe(true);
    // Now its answer fails.
    board.release("replies");
    await tick(5_000);
    expect($(".composer .note")?.textContent).toBe("");
    expect(box.value).toBe("");
    expect(board.control.sent).toHaveLength(1);
    expect(await cardTitles(board)).toEqual(["Mine", "Theirs"]);
  });

  it("is sent again under the same id when the board read again does not list it", async () => {
    const board = await open();
    board.control.failEdits = 1;
    quickAdd("Mine");
    await tick(1_000);
    expect(board.control.sent.map((each) => each.senderId)).toHaveLength(2);
    expect(new Set(board.control.sent.map((each) => each.senderId)).size).toBe(1);
    expect(titlesIn(S.backlog)).toEqual(["Mine"]);
    expect(await cardTitles(board)).toEqual(["Mine"]);
  });

  it("is applied once when the first send reaches the board after the page sent it again", async () => {
    const board = await open();
    board.control.strandEdits = 1;
    quickAdd("Mine");
    await tick(1_000);
    expect(titlesIn(S.backlog)).toEqual(["Mine"]);
    // The first send, given up by the page, reaches the board now.
    board.release("edits");
    await tick(1_000);
    expect(await cardTitles(board)).toEqual(["Mine"]);
    expect(titlesIn(S.backlog)).toEqual(["Mine"]);
  });

  it("given up, stays its own item and never goes back into the box: more typed and Enter adds it once (regression)", async () => {
    const board = await open();
    // The first send and both resends are lost on their way, and reach the board later.
    board.control.strandEdits = 3;
    const box = quickAdd("Recover me");
    await tick(10_000);
    expect(board.control.sent).toHaveLength(3);
    // Not in the box, where Enter would send it again as a new edit: an item of its own.
    expect(box.value).toBe("");
    const held = $(".held-add")!;
    expect(held.querySelector("strong")!.textContent).toBe('Not confirmed: "Recover me"');
    expect(held.textContent).toContain("The board did not answer (Network connection lost), so it is not known whether this was done.");
    expect(held.querySelector("textarea")!.value).toBe("Recover me");
    // The person types one more title and adds it: a new edit, of that title only.
    type(box, "One more");
    key(box, "Enter");
    await tick(1_000);
    expect(board.control.sent.map((each) => [each.senderId, each.ops.map((op) => (op as { card: { title: string } }).card.title)])).toEqual([
      ...Array.from({ length: 3 }, () => [board.control.sent[0].senderId, ["Recover me"]]),
      [expect.not.stringMatching(new RegExp(`^${board.control.sent[0].senderId}$`)), ["One more"]],
    ]);
    // The stranded sends land: once, and the held item is settled by the change event.
    board.release("edits");
    await tick(1_000);
    expect((await cardTitles(board)).toSorted()).toEqual(["One more", "Recover me"]);
    expect($(".held-add")).toBeNull();
    expect(titlesIn(S.backlog).toSorted()).toEqual(["One more", "Recover me"]);
  });

  it("given up, is sent again by Try again under its own id only; Discard lets it go", async () => {
    const board = await open();
    board.control.failEdits = 3;
    quickAdd("Mine");
    await tick(10_000);
    const first = board.control.sent[0].senderId;
    button("Try again").click();
    await tick(1_000);
    expect(board.control.sent.map((each) => each.senderId)).toEqual(Array(4).fill(first));
    expect(await cardTitles(board)).toEqual(["Mine"]);
    expect($(".held-add")).toBeNull();
    expect(titlesIn(S.backlog)).toEqual(["Mine"]);
    // Another, given up and discarded: gone from the column, nothing sent for it again.
    board.control.failEdits = 3;
    quickAdd("Dropped");
    await tick(10_000);
    const sends = board.control.sent.length;
    button("Discard").click();
    await tick(1_000);
    expect($(".held-add")).toBeNull();
    expect(board.control.sent).toHaveLength(sends);
    expect($<HTMLTextAreaElement>(".composer textarea")!.value).toBe("");
  });

  it("refused by the board and its answer lost, is settled as refused by the snapshot that remembers the refusal", async () => {
    const board = await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    const field = $<HTMLInputElement>('input[aria-label="Name of Review"]')!;
    field.focus();
    // Someone adds a state "QA", and this page does not hear of it.
    board.control.dropEvents = true;
    await board.other([{ op: "addState", state: { name: "QA", category: "doing" } }]);
    board.control.dropEvents = false;
    // The rename to "QA" reaches the board, which refuses it; the refusal is lost on its way back.
    board.control.loseReplies = 1;
    type(field, "QA");
    field.dispatchEvent(new FocusEvent("blur"));
    await tick(1_000);
    // Settled by the snapshot, which remembers the refusal: not sent again, marked refused.
    expect(board.control.sent).toHaveLength(1);
    const now = $<HTMLInputElement>('input[aria-label="Name of Review"]')!;
    expect(now.value).toBe("QA");
    expect(now.getAttribute("aria-invalid")).toBe("true");
    expect(now.title).toMatch(/already a state named "QA"/);
    expect((await board.board()).meta.states.map((state) => state.name)).toContain("Review");
  });

  it("keeps its id for the card panel's \"Try again\"", async () => {
    const board = wire(Gadget);
    await board.other([{ op: "addCard", card: { title: "Plan", description: "First" } }]);
    await open(board);
    cardEl("Plan").click();
    await tick();
    const box = $<HTMLTextAreaElement>('textarea[aria-label="Description"]')!;
    board.control.failEdits = 3;
    type(box, "Second");
    box.dispatchEvent(new FocusEvent("blur"));
    await tick(10_000);
    expect($(".notice")?.textContent).toContain("Your description is not confirmed.The board did not answer");
    button("Try again").click();
    await tick(1_000);
    expect(board.control.sent).toHaveLength(4);
    expect(new Set(board.control.sent.map((each) => each.senderId)).size).toBe(1);
    expect($(".notice")?.hidden).toBe(true);
    expect((await board.board()).cards[0].description).toBe("Second");
  });
});

describe("Settings names and limits", () => {
  it("saves a rename back to the old name typed before the first rename was answered", async () => {
    const board = await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    const field = () => $<HTMLInputElement>('input[aria-label^="Name of "]')!;
    board.control.holdEdits = true;
    field().focus();
    type(field(), "One");
    key(field(), "Enter");
    await tick();
    type(field(), "Backlog");
    key(field(), "Enter");
    await tick();
    // The second waits for the first's answer (or its event).
    expect(board.control.sent).toHaveLength(1);
    board.release("edits");
    await tick();
    expect(board.control.sent.map((each) => each.ops[0])).toEqual([
      { op: "updateState", id: S.backlog, name: "One" },
      { op: "updateState", id: S.backlog, name: "Backlog" },
    ]);
    board.release("edits");
    await tick();
    expect((await board.board()).meta.states[0].name).toBe("Backlog");
    expect(field().value).toBe("Backlog");
    expect(field().getAttribute("aria-invalid")).toBeNull();
  });
});

describe("leaving the card panel", () => {
  it("waits for a save the board has not answered, says so, keeps the text read-only, and closes without archiving only on \"Discard changes and close\"", async () => {
    const board = wire(Gadget);
    await board.other([{ op: "addCard", card: { title: "Plan", description: "First" } }]);
    await open(board);
    cardEl("Plan").click();
    await tick();
    const box = $<HTMLTextAreaElement>('textarea[aria-label="Description"]')!;
    board.control.holdEdits = true;
    type(box, "Unsaved text");
    button("Archive").click();
    await tick(1_000);
    expect($('[role="dialog"]')).not.toBeNull();
    expect($(".notice")?.textContent).toContain("Archiving once your changes are saved…");
    expect(box.readOnly).toBe(true);
    // Escape and another card do not leave either.
    key($('[role="dialog"]')!, "Escape");
    await tick();
    expect($('[role="dialog"]')).not.toBeNull();
    button("Discard changes and close").click();
    await tick();
    expect($('[role="dialog"]')).toBeNull();
    board.release("edits");
    await tick(1_000);
    expect(board.control.sent.some((each) => each.ops[0].op === "archiveCard")).toBe(false);
    expect((await board.board()).cards[0].archived).toBe(false);
  });

  it("archives once the held save is answered, after the text", async () => {
    const board = wire(Gadget);
    await board.other([{ op: "addCard", card: { title: "Plan", description: "First" } }]);
    await open(board);
    cardEl("Plan").click();
    await tick();
    const box = $<HTMLTextAreaElement>('textarea[aria-label="Description"]')!;
    board.control.holdEdits = true;
    type(box, "Saved first");
    button("Archive").click();
    await tick(1_000);
    expect($(".notice")?.textContent).toContain("Archiving once your changes are saved…");
    board.control.holdEdits = false;
    board.release("edits");
    await tick(1_000);
    expect($('[role="dialog"]')).toBeNull();
    const [card] = (await board.board()).cards;
    expect(card).toMatchObject({ description: "Saved first", archived: true });
    expect(board.control.sent.map((each) => each.ops[0].op)).toEqual(["updateCard", "archiveCard"]);
  });
});

describe("a field whose save the board did not answer (regression)", () => {
  it("once a snapshot says it was refused, saving the same text again is a new edit, not the refused one again", async () => {
    const board = await open();
    $<HTMLButtonElement>('button[title^="Board settings"]')!.click();
    await tick();
    // Someone adds a state "QA", and this page does not hear of it.
    board.control.dropEvents = true;
    await board.other([{ op: "addState", state: { name: "QA", category: "doing" } }]);
    board.control.dropEvents = false;
    // The rename to "QA" fails for the page each time while the try is still on its way: given up.
    board.control.strandEdits = 3;
    const field = () => $<HTMLInputElement>('input[aria-label="Name of Review"]')!;
    field().focus();
    type(field(), "QA");
    key(field(), "Enter");
    await tick(10_000);
    expect(field().title).toMatch(/did not answer/);
    const first = board.control.sent[0].senderId;
    expect(new Set(board.control.sent.map((each) => each.senderId))).toEqual(new Set([first]));
    // The tries reach the board, which refuses the first and answers the others the same.
    board.release("edits");
    await tick(100);
    // Two edits by someone else, the first not heard of: the page sees the revision it missed,
    // reads the board again, and the snapshot remembers the refusal.
    board.control.dropEvents = true;
    await board.other([{ op: "updateState", id: S.todo, wipLimit: 4 }]);
    board.control.dropEvents = false;
    await board.other([{ op: "updateState", id: S.todo, wipLimit: 5 }]);
    await tick(10_000);
    expect(field().value).toBe("QA");
    expect(field().title).toMatch(/already a state named "QA"/);
    // Someone renames their "QA"; saving "QA" again is a new edit, which the board takes (the
    // refused one, sent again, would be answered with its refusal).
    const qa = (await board.board()).meta.states.find((state) => state.name === "QA")!.id;
    await board.other([{ op: "updateState", id: qa, name: "QA old" }]);
    await tick();
    const before = board.control.sent.length;
    key(field(), "Enter");
    await tick(1_000);
    const again = board.control.sent.slice(before);
    expect(again).toHaveLength(1);
    expect(again[0].senderId).not.toBe(first);
    expect((await board.board()).meta.states.find((state) => state.id === S.review)!.name).toBe("QA");
  });
});

describe("the due date, on the field saver (regression)", () => {
  async function withDue(due: string | null) {
    const board = wire(Gadget);
    await board.other([{ op: "addCard", card: { title: "Plan", ...(due && { due }) } }]);
    await open(board);
    cardEl("Plan").click();
    await tick();
    return { board, due: $<HTMLInputElement>('input[aria-label="Due date"]')!, saved: async () => (await board.board()).cards[0].due };
  }
  const change = (field: HTMLInputElement) => field.dispatchEvent(new Event("change", { bubbles: true }));
  const blur = (field: HTMLInputElement) => field.dispatchEvent(new FocusEvent("blur"));

  it("focused and not typed in: takes someone else's date, and leaving it sends nothing", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    due.focus();
    const id = (await board.board()).cards[0].id;
    await board.other([{ op: "updateCard", id, due: "2027-04-18" }]);
    await tick();
    expect(due.value).toBe("2027-04-18");
    // A redraw of the rest of the panel (someone adds a label) leaves the box where it is.
    await board.other([{ op: "updateCard", id, addLabels: ["Bug"] }]);
    await tick();
    expect(document.activeElement).toBe(due);
    blur(due);
    change(due);
    await tick(1_000);
    expect(board.control.sent).toEqual([]);
    expect(await saved()).toBe("2027-04-18");
  });

  it("not answered: held under its id, sent again only by Try again, never by leaving the box", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    board.control.failEdits = 3;
    due.focus();
    type(due, "2027-05-01");
    blur(due);
    await tick(10_000);
    expect($(".notice")?.textContent).toContain("Your due date is not confirmed.");
    expect(due.value).toBe("2027-05-01");
    const tries = board.control.sent.length;
    const ids = new Set(board.control.sent.map((each) => each.senderId));
    expect(ids.size).toBe(1);
    // Leaving the box, and coming back and leaving again, sends nothing.
    blur(due);
    due.focus();
    blur(due);
    change(due);
    await tick(10_000);
    expect(board.control.sent).toHaveLength(tries);
    button("Try again").click();
    await tick(1_000);
    expect(board.control.sent).toHaveLength(tries + 1);
    expect(new Set(board.control.sent.map((each) => each.senderId))).toEqual(ids);
    expect(await saved()).toBe("2027-05-01");
    expect($(".notice")?.hidden).toBe(true);
  });

  it("typed in: keeps the person's date through someone else's change, and asks which to keep", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    due.focus();
    type(due, "2027-06-30");
    const id = (await board.board()).cards[0].id;
    await board.other([{ op: "updateCard", id, due: "2027-04-18" }]);
    await tick();
    expect(due.value).toBe("2027-06-30");
    blur(due);
    await tick(1_000);
    expect(await saved()).toBe("2027-04-18");
    expect($(".notice")?.textContent).toContain("Someone else changed the due date while you were editing.");
    expect($(".notice")?.textContent).toContain('Theirs: "2027-04-18"');
    button("Keep mine").click();
    await tick(1_000);
    expect(await saved()).toBe("2027-06-30");
    expect(due.value).toBe("2027-06-30");
  });

  it("cleared and left: saves no due date; Clear does the same whatever the box holds", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    due.focus();
    type(due, "");
    blur(due);
    await tick(1_000);
    expect(await saved()).toBeNull();
    const id = (await board.board()).cards[0].id;
    await board.other([{ op: "updateCard", id, due: "2027-03-01" }]);
    await tick();
    expect(due.value).toBe("2027-03-01");
    $<HTMLButtonElement>('button[aria-label="Clear the due date"]')!.click();
    await tick(1_000);
    expect(await saved()).toBeNull();
    expect(due.value).toBe("");
    expect(due.hasAttribute("aria-invalid")).toBe(false);
  });

  // A box whose parts are only partly filled: the browser reads it as "" with bad input.
  function partly(due: HTMLInputElement) {
    let partial = false;
    Object.defineProperty(due, "validity", { get: () => ({ badInput: partial }) });
    return (on: boolean) => {
      partial = on;
      if (on) due.value = "";
      due.dispatchEvent(new Event("input", { bubbles: true }));
    };
  }
  const panelOpen = () => $(".panel") !== null;

  it("Escape on a date only partly there: stays open, marked, offering to keep editing or discard; Escape again does the same", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    const set = partly(due);
    due.focus();
    set(true);
    key(due, "Escape");
    await tick(1_000);
    expect(panelOpen()).toBe(true);
    expect($(".notice")?.textContent).toContain("Your due date is not a whole date, so it was not saved.");
    expect(due.getAttribute("aria-invalid")).toBe("true");
    expect(due.readOnly).toBe(false);
    expect(document.activeElement?.textContent).toBe("Keep editing");
    key(document.activeElement!, "Escape");
    await tick(1_000);
    expect(panelOpen()).toBe(true);
    expect(board.control.sent).toEqual([]);
    button("Keep editing").click();
    expect(document.activeElement).toBe(due);
    // Finished, then Escape: saved and closed.
    set(false);
    type(due, "2027-02-20");
    key(due, "Escape");
    await tick(1_000);
    expect(panelOpen()).toBe(false);
    expect(await saved()).toBe("2027-02-20");
  });

  it("Escape after leaving a date only partly there, and Discard: closes, the board's date kept", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    const set = partly(due);
    due.focus();
    set(true);
    blur(due);
    await tick(1_000);
    expect($(".notice")?.textContent).toContain("not a whole date");
    key($('[role="dialog"]')!, "Escape");
    await tick(1_000);
    expect(panelOpen()).toBe(true);
    button("Discard changes and close").click();
    await tick(1_000);
    expect(panelOpen()).toBe(false);
    expect(board.control.sent).toEqual([]);
    expect(await saved()).toBe("2027-02-09");
  });

  it("a date retyped while someone else saves one: no date in between is sent, and the person chooses", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    const id = (await board.board()).cards[0].id;
    due.focus();
    // Chromium fires input and change at the whole date a part passes through (the 2 of 28).
    key(due, "2");
    type(due, "2027-02-02");
    change(due);
    await tick(1_000);
    expect(board.control.sent).toEqual([]);
    await board.other([{ op: "updateCard", id, due: "2027-04-02" }]);
    await tick();
    expect(due.value).toBe("2027-02-02");
    key(due, "8");
    type(due, "2027-02-28");
    change(due);
    blur(due);
    await tick(1_000);
    expect(await saved()).toBe("2027-04-02");
    expect($(".notice")?.textContent).toContain("Someone else changed the due date while you were editing.");
    expect($(".notice")?.textContent).toContain('Theirs: "2027-04-02"');
    expect(due.value).toBe("2027-02-28");
    button("Keep mine").click();
    await tick(1_000);
    expect(await saved()).toBe("2027-02-28");
  });

  it("someone else's date before the first key: the person edits what the box shows, and it saves", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    const id = (await board.board()).cards[0].id;
    due.focus();
    await board.other([{ op: "updateCard", id, due: "2027-04-02" }]);
    await tick();
    expect(due.value).toBe("2027-04-02");
    key(due, "2");
    type(due, "2027-04-28");
    blur(due);
    await tick(1_000);
    expect(await saved()).toBe("2027-04-28");
    expect($(".notice")?.hidden).toBe(true);
  });

  it("a key that changes nothing yet still keeps the board's date out of the box", async () => {
    const { board, due } = await withDue("2027-02-09");
    const id = (await board.board()).cards[0].id;
    due.focus();
    key(due, "0");
    await board.other([{ op: "updateCard", id, due: "2027-04-02" }]);
    await tick();
    expect(due.value).toBe("2027-02-09");
    // Left as it was: nothing to send, and the box takes the board's date.
    blur(due);
    await tick(1_000);
    expect(board.control.sent).toEqual([]);
    expect(due.value).toBe("2027-04-02");
  });

  it("Enter in the box saves what it holds, and keeps focus there", async () => {
    const { due, saved } = await withDue("2027-02-09");
    due.focus();
    type(due, "2027-03-03");
    key(due, "Enter");
    await tick(1_000);
    expect(await saved()).toBe("2027-03-03");
    expect(document.activeElement).toBe(due);
    expect($(".panel")).not.toBeNull();
  });

  it("Clear from a held save: a new edit, no due date; from a date only partly there with no date saved: nothing to send", async () => {
    const { board, due, saved } = await withDue("2027-02-09");
    board.control.failEdits = 3;
    due.focus();
    type(due, "2027-05-01");
    blur(due);
    await tick(10_000);
    expect($(".notice")?.textContent).toContain("Your due date is not confirmed.");
    const held = new Set(board.control.sent.map((each) => each.senderId));
    const clear = $<HTMLButtonElement>('button[aria-label="Clear the due date"]')!;
    clear.click();
    await tick(1_000);
    expect(await saved()).toBeNull();
    expect(board.control.sent.at(-1)!.senderId).not.toBe([...held][0]);
    expect($(".notice")?.hidden).toBe(true);
    expect(document.activeElement).toBe(due);
    // No date saved, a partial one typed, then Clear: the box is empty and unmarked, nothing sent.
    const sent = board.control.sent.length;
    const set = partly(due);
    set(true);
    blur(due);
    await tick(1_000);
    expect(due.getAttribute("aria-invalid")).toBe("true");
    set(false);
    clear.click();
    await tick(1_000);
    expect(due.hasAttribute("aria-invalid")).toBe(false);
    expect(board.control.sent).toHaveLength(sent);
    expect($(".notice")?.hidden).toBe(true);
  });

  it("the card deleted while its date is being typed: closes, says the date was not saved, sends nothing", async () => {
    const { board, due } = await withDue("2027-02-09");
    const id = (await board.board()).cards[0].id;
    due.focus();
    type(due, "2027-07-07");
    await board.other([{ op: "deleteCard", id }]);
    await tick(1_000);
    expect(panelOpen()).toBe(false);
    expect($(".toast")?.textContent).toBe("That card was deleted. The due date you entered, 2027-07-07, was not saved.");
    expect(board.control.sent).toEqual([]);
  });
});
