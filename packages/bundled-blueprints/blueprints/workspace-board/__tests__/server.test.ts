// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANSWERS_KEPT, ExportHandler, Gadget, repair } from "../files/server.ts";
import { LIMITS, applyOps, parseOps, starterMeta } from "../files/lib/model.ts";
import type { BoardEvent, Card, ChangeEvent, GadgetStub, Subscriber } from "../files/lib/protocol.ts";
import { L, S } from "./starter.ts";

/* ── Harness ────────────────────────────────────────────────────────────── */

const T = Date.UTC(2026, 5, 1, 9);

// The board's Durable Object over in-memory storage that clones values in and out, as the
// runtime's does, and commits writes as the runtime does: every put and delete issued with no
// await between them is one atomic commit, made after the code that issued them yields, all of it
// or (when one is refused) none. `puts` lists the keys of each committed put; `storage.fail`, when
// set, may throw to refuse a write, which refuses its whole commit; `storage.crash`, when set,
// stops the object at the commit it is asked about, as a machine failure would: that commit and
// every later one are lost.
function harness(stored = new Map<string, unknown>()) {
  const puts: string[][] = [];
  const deletes: string[][] = [];
  const storage: { fail?: (op: string, keys: string[]) => void; crash?: (commit: number) => boolean } = {};
  let ready: Promise<unknown> = Promise.resolve();
  type Write = { op: "put" | "delete"; keys: string[]; entries?: Record<string, unknown>; settle: (error?: unknown) => void };
  let group: Write[] | null = null;
  let commits = 0;
  let crashed = false;
  const write = (each: Omit<Write, "settle">) => new Promise<void>((resolve, reject) => {
    if (!group) {
      const current: Write[] = (group = []);
      queueMicrotask(() => {
        group = null;
        if (crashed || storage.crash?.(++commits)) {
          crashed = true;
          return;
        }
        let refusal: unknown;
        try {
          for (const one of current) {
            storage.fail?.(one.op, one.keys);
            if (one.keys.length > 128) throw new Error(`too many keys in one ${one.op}`);
          }
        } catch (error) {
          refusal = error;
        }
        if (refusal === undefined) {
          for (const one of current) {
            if (one.op === "put") {
              for (const [key, value] of Object.entries(one.entries!)) stored.set(key, structuredClone(value));
              puts.push(one.keys);
            } else {
              for (const key of one.keys) stored.delete(key);
              deletes.push(one.keys);
            }
          }
        }
        for (const one of current) one.settle(refusal);
      });
    }
    group.push({ ...each, settle: (error) => (error === undefined ? resolve() : reject(error)) });
  });
  const state = {
    storage: {
      get: async (key: string) => structuredClone(stored.get(key)),
      put: (entries: Record<string, unknown>) => write({ op: "put", keys: Object.keys(entries), entries: structuredClone(entries) }),
      delete: (keys: string[]) => write({ op: "delete", keys: [...keys] }),
      list: async ({ prefix, limit, startAfter }: { prefix: string; limit?: number; startAfter?: string }) => {
        const keys = [...stored.keys()].filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter)).toSorted().slice(0, limit);
        return new Map(keys.map((key) => [key, structuredClone(stored.get(key))]));
      },
    },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => (ready = fn()),
  } as unknown as DurableObjectState;
  const gadget = new Gadget(state, {});
  return { gadget, stored, puts, deletes, storage, ready: () => ready };
}

// A subscriber as the RPC layer delivers one: a function stub that can be kept and broken.
function subscriber() {
  const events: BoardEvent[] = [];
  let broken: ((error: unknown) => void) | undefined;
  const fn = Object.assign((event: BoardEvent) => void events.push(structuredClone(event)), {
    dup: () => fn,
    onRpcBroken: (handler: (error: unknown) => void) => (broken = handler),
    [Symbol.dispose]: () => {},
  });
  return { fn: fn as unknown as Subscriber, events, changes: () => events.filter((e): e is ChangeEvent => e.type === "change"), breakIt: () => broken?.(new Error("gone")) };
}

// A stored card, as a damaged board might hold it.
const storedCard = (id: string, state: string, archived = false): Card => ({
  id, title: id, description: "", labels: [], assignees: [], due: null, state, archived, createdAt: T, updatedAt: T, startedAt: null, shippedAt: null,
  history: [{ at: T, state, cat: "todo" }],
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function open(stored?: Map<string, unknown>) {
  const h = harness(stored);
  await h.ready();
  return h;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T);
});
afterEach(() => vi.useRealTimers());

/* ── Tests ──────────────────────────────────────────────────────────────── */

describe("a new board", () => {
  it("starts with the default states and labels and stores nothing until edited", async () => {
    const { gadget, stored } = await open();
    const snapshot = await gadget.snapshot();
    expect(snapshot.meta.states.map((s) => s.name)).toEqual(["Backlog", "To do", "In progress", "Review", "Done"]);
    expect(snapshot.meta.states.map((s) => s.category)).toEqual(["todo", "todo", "doing", "doing", "done"]);
    expect(snapshot.cards).toEqual([]);
    expect(stored.size).toBe(0);
  });
});

describe("editing", () => {
  it("stores the board and each card under its own key, and reads them back after a restart", async () => {
    const { gadget, stored, puts } = await open();
    const { created } = await gadget.addCard({ title: "Write the spec", labels: ["Feature"] });
    await gadget.moveCard(created[0], "In progress");
    expect(puts).toEqual([["meta", `card:${created[0]}`], ["meta", `card:${created[0]}`]]);
    const again = await open(stored);
    const card = await again.gadget.getCard(created[0]);
    expect(created).toEqual(["card-1"]);
    expect(card).toMatchObject({ title: "Write the spec", state: S.doing, labels: [L.feature], startedAt: T });
    expect((await again.gadget.getBoard()).columns.find((c) => c.state === S.doing)!.cards.map((c) => c.id)).toEqual(created);
  });

  it("takes every time from the server's clock when the edit is applied", async () => {
    const { gadget } = await open();
    const { created: [id] } = await gadget.addCard({ title: "x" });
    vi.setSystemTime(T + 3_600_000);
    await gadget.moveCard(id, "done");
    expect(await gadget.getCard(id)).toMatchObject({ createdAt: T, shippedAt: T + 3_600_000 });
    // A client cannot say when something happened: no op takes a time.
    await expect(gadget.applyOps([{ op: "moveCard", id, state: S.doing, at: "top", shippedAt: 0 } as never])).rejects.toThrow(/unknown field "shippedAt"/);
  });

  it("refuses a malformed or unknown op and changes nothing, storing and telling nothing", async () => {
    const { gadget, puts } = await open();
    const sub = subscriber();
    await gadget.subscribe(sub.fn, { clientId: "a" });
    await expect(gadget.applyOps([{ op: "addCard", card: { title: "ok" } }, { op: "teleport" }] as never)).rejects.toThrow(/ops\[1\]: unknown op "teleport"/);
    await expect(gadget.applyOps("addCard" as never)).rejects.toThrow(/Expected a list/);
    await expect(gadget.applyOps([{ op: "addCard", card: { title: "ok" } }, { op: "moveCard", id: "card-9" }])).rejects.toThrow(/no card "card-9"/);
    expect(puts).toEqual([]);
    expect(sub.changes()).toEqual([]);
    expect((await gadget.snapshot()).cards).toEqual([]);
  });

  it("refuses a conflicting text edit with the current text, and stores nothing", async () => {
    const { gadget, puts } = await open();
    const { created: [id] } = await gadget.addCard({ title: "x" });
    await gadget.updateCard(id, { description: "Theirs", was: { description: "" } });
    const result = await gadget.updateCard(id, { description: "Mine", was: { description: "" } });
    expect(result).toMatchObject({ conflicts: [{ id, field: "description", current: "Theirs" }], change: null });
    expect(puts).toHaveLength(2);
    expect((await gadget.getCard(id)).description).toBe("Theirs");
  });

  it("applies edits that arrive together one after another, each on the last one's board", async () => {
    const { gadget } = await open();
    const { created: [id] } = await gadget.addCard({ title: "x" });
    await Promise.all([gadget.updateCard(id, { title: "Renamed" }), gadget.moveCard(id, "review"), gadget.updateCard(id, { addLabels: ["bug"] }), gadget.updateCard(id, { addLabels: ["chore"] })]);
    expect(await gadget.getCard(id)).toMatchObject({ title: "Renamed", state: S.review, labels: [L.bug, L.chore] });
  });

  it("writes a large edit in batches the storage API accepts, and deletes removed cards", async () => {
    const { gadget, stored, puts, deletes } = await open();
    const result = await gadget.applyOps(Array.from({ length: 200 }, (_, i) => ({ op: "addCard" as const, card: { title: `c${i}` } })));
    expect(puts.map((keys) => keys.length)).toEqual([100, 100, 1]);
    expect([...stored.keys()].filter((key) => key.startsWith("card:"))).toHaveLength(200);
    await gadget.deleteCard(result.created[0]);
    expect(deletes).toEqual([[`card:${result.created[0]}`]]);
    expect(stored.has(`card:${result.created[0]}`)).toBe(false);
  });

  it("keeps the board as it was when a write fails", async () => {
    const { gadget, storage } = await open();
    const { created: [id] } = await gadget.addCard({ title: "x" });
    storage.fail = () => {
      throw new Error("disk full");
    };
    await expect(gadget.moveCard(id, "done")).rejects.toThrow(/disk full/);
    expect((await gadget.getCard(id)).state).toBe(S.backlog);
  });

  it("bounds what the board stores", async () => {
    const { gadget } = await open();
    const description = "x".repeat(10_000);
    const fill = (n: number) => Array.from({ length: n }, (_, i) => ({ op: "addCard" as const, card: { title: `c${i}`, description } }));
    await gadget.applyOps(fill(140));
    await gadget.applyOps(fill(140));
    await expect(gadget.applyOps(fill(20))).rejects.toThrow(/too large to save/);
    // Shrinking is always allowed.
    const [first] = await gadget.listCards();
    await gadget.updateCard(first.id, { description: "" });
  });

  it("offers every edit as a method an agent can call, by id or by name", async () => {
    const { gadget } = await open();
    await gadget.addPerson("Ann Lee");
    await gadget.addLabel({ name: "Urgent", color: "red" });
    const { created: [stateId] } = await gadget.addState({ name: "QA", category: "doing", wipLimit: 2 }, { before: "Done" });
    const { created: [id] } = await gadget.addCard({ title: "Ship", state: "QA", assignees: ["Ann Lee"], labels: ["Urgent"], due: "2026-06-03" });
    await gadget.updateState(stateId, { name: "Testing" });
    await gadget.moveState(stateId, { at: "first" });
    await gadget.updateLabel((await gadget.getBoard()).labels.find((l) => l.name === "Urgent")!.id, { color: "orange" });
    const ann = (await gadget.getBoard()).people[0].id;
    await gadget.renamePerson(ann, "Ann Li");
    await gadget.archiveCard(id);
    expect(await gadget.listCards()).toEqual([]);
    expect((await gadget.listCards({ archived: true })).map((c) => c.id)).toEqual([id]);
    await gadget.restoreCard(id, "Done");
    expect(await gadget.getCard(id)).toMatchObject({ state: S.done, assignees: [ann], due: "2026-06-03" });
    await gadget.deleteState(stateId);
    await gadget.removePerson(ann);
    await gadget.deleteLabel("bug");
    const board = await gadget.getBoard();
    expect(board.states.map((s) => s.name)).toEqual(["Backlog", "To do", "In progress", "Review", "Done"]);
    expect(board.labels.map((l) => l.name)).toEqual(["Feature", "Chore", "Urgent"]);
    expect(board.people).toEqual([]);
    expect(board.columns.find((c) => c.state === S.done)!.cards[0]).not.toHaveProperty("history");
  });

  it("places an agent's move exactly where it says, or refuses it as stale, telling nobody anything", async () => {
    const { gadget } = await open();
    const sub = subscriber();
    await gadget.subscribe(sub.fn, { clientId: "a" });
    const { created: [alpha, , charlie] } = await gadget.applyOps([{ op: "addCard", card: { title: "Alpha" } }, { op: "addCard", card: { title: "Bravo" } }, { op: "addCard", card: { title: "Charlie" } }]);
    await gadget.moveCard(alpha, "Backlog", { after: charlie });
    expect((await gadget.getBoard()).columns[0].cards.map((card) => card.title)).toEqual(["Bravo", "Charlie", "Alpha"]);
    await gadget.moveCard(charlie, "Done");
    const before = sub.changes().length;
    await expect(gadget.moveCard(alpha, "Backlog", { before: charlie })).rejects.toThrow(/the board changed: the card "Charlie" is no longer in Backlog\. Nothing was changed\./);
    await expect(gadget.moveState(S.backlog, { after: "Gone" })).rejects.toThrow(/there is no state "Gone"/);
    expect(sub.changes()).toHaveLength(before);
    expect((await gadget.getBoard()).columns[0].cards.map((card) => card.title)).toEqual(["Bravo", "Alpha"]);
  });

  it("filters cards for an agent, refusing an unknown filter", async () => {
    const { gadget } = await open();
    await gadget.addCard({ title: "Login bug", labels: ["bug"] });
    await gadget.addCard({ title: "Docs", state: "done" });
    expect((await gadget.listCards({ label: "Bug" })).map((c) => c.title)).toEqual(["Login bug"]);
    expect((await gadget.listCards({ text: "DOC" })).map((c) => c.title)).toEqual(["Docs"]);
    expect((await gadget.listCards({ state: "Done" })).map((c) => c.title)).toEqual(["Docs"]);
    await expect(gadget.listCards({ colour: "red" } as never)).rejects.toThrow(/unknown filter "colour"/);
    await expect(gadget.listCards({ text: 5 } as never)).rejects.toThrow(/text must be text/);
    await expect(gadget.getCard("card-7")).rejects.toThrow(/no card "card-7"/);
  });
});

describe("listing a deleted state's cards (regression)", () => {
  it("finds the archived cards that still carry a deleted state's id", async () => {
    const { gadget } = await open();
    const { created: [id] } = await gadget.addCard({ title: "Reviewed", state: "Review" });
    await gadget.addCard({ title: "Still here" });
    await gadget.archiveCard(id);
    await gadget.deleteState(S.review);
    const listed = await gadget.listCards({ state: S.review, archived: true });
    expect(listed.map((card) => [card.id, card.state])).toEqual([[id, S.review]]);
    // By name a deleted state names nothing.
    expect(await gadget.listCards({ state: "Review", archived: "all" })).toEqual([]);
  });
});

describe("the README's examples (regression)", () => {
  // Every ```js block of files/README.md, run as written against a new board.
  const readme = readFileSync(decodeURIComponent(new URL("../files/README.md", import.meta.url).pathname), "utf8");
  const examples = [...readme.matchAll(/```js\n([\s\S]*?)```/g)].map((match) => match[1]);
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (env: unknown) => Promise<unknown>;

  it("has examples", () => {
    expect(examples.length).toBeGreaterThanOrEqual(4);
  });

  it.each(examples.map((code, index) => [index + 1, code]))("runs example %i on a new board", async (_n, code) => {
    const { gadget } = await open();
    const result = await new AsyncFunction("env", code as string)({ MY_BOARD: { rpc: gadget } });
    // An example that says what it returns ("return x; // <JSON> on a new board") returns exactly that.
    const claim = /\/\/ (.*) on a new board\s*$/.exec(code as string);
    if (claim) expect(result).toEqual(JSON.parse(claim[1]));
  });

  it("checks what the examples claim", () => {
    expect(examples.filter((code) => /on a new board\s*$/.test(code)).length).toBeGreaterThanOrEqual(3);
  });
});

describe("reports for an agent", () => {
  it("answers the flow metrics as numbers", async () => {
    const { gadget } = await open();
    const { created: [id] } = await gadget.addCard({ title: "x", labels: ["bug"] });
    vi.setSystemTime(T + 86_400_000);
    await gadget.moveCard(id, "In progress");
    vi.setSystemTime(T + 3 * 86_400_000);
    await gadget.moveCard(id, "done");
    const metrics = await gadget.getMetrics({ days: 7, label: "Bug", timeZone: "Europe/Berlin" });
    expect(metrics.shipped.count).toBe(1);
    expect(metrics.leadTime.days).toMatchObject({ p50: 3, p85: 3 });
    expect(metrics.cycleTime.days).toMatchObject({ p50: 2, p85: 2 });
    expect(metrics.range).toMatchObject({ timeZone: "Europe/Berlin", label: L.bug, bucket: "day" });
    expect((await gadget.getMetrics()).range).toMatchObject({ days: null, timeZone: "UTC" });
  });

  it("refuses options it does not understand", async () => {
    const { gadget } = await open();
    await expect(gadget.getMetrics({ days: 10 })).rejects.toThrow(/7, 14, 30, 90, or null/);
    await expect(gadget.getMetrics({ label: "nope" })).rejects.toThrow(/no label "nope"/);
    await expect(gadget.getMetrics({ timeZone: "Mars/Base" })).rejects.toThrow(/unknown time zone/);
    await expect(gadget.getMetrics({ range: 7 } as never)).rejects.toThrow(/unknown option "range"/);
  });

  it("describes the board", async () => {
    const { gadget } = await open();
    const described = (await gadget.describe()) as { states: unknown[]; ops: string[]; limits: { cards: number } };
    expect(described.states).toHaveLength(5);
    expect(described.ops).toContain("moveCard");
    expect(described.limits.cards).toBe(3000);
  });
});

describe("open editors", () => {
  it("tell every subscriber what changed, numbered by revision, with who sent it", async () => {
    const { gadget } = await open();
    const a = subscriber();
    const b = subscriber();
    const snapshot = await gadget.subscribe(a.fn, { clientId: "ca", name: "Ann" });
    await gadget.subscribe(b.fn, { clientId: "cb", name: "Bo" });
    expect(snapshot.meta.revision).toBe(0);
    const result = await gadget.applyOps([{ op: "addCard", card: { title: "Hello" } }], "ca");
    await gadget.updateLabel("bug", { name: "Defect" });
    for (const sub of [a, b]) {
      const [first, second] = sub.changes();
      expect(first).toMatchObject({ revision: 1, senderId: "ca", removed: [], cards: [expect.objectContaining({ id: "card-1", title: "Hello" })] });
      expect(first.meta?.order[S.backlog]).toEqual(["card-1"]);
      expect(second).toMatchObject({ revision: 2, cards: [] });
      expect(second.meta?.labels[0].name).toBe("Defect");
    }
    expect(result.change).toEqual(a.changes()[0]);
  });

  it("seeds a newcomer with who is here and tells everyone who arrives, moves and leaves", async () => {
    const { gadget } = await open();
    const a = subscriber();
    const b = subscriber();
    await gadget.subscribe(a.fn, { clientId: "ca", name: "Ann", color: "#123456" });
    await flush();
    await gadget.subscribe(b.fn, { clientId: "cb", name: "Bo" });
    await flush();
    expect(b.events).toContainEqual({ type: "presence", presence: { type: "cursor", clientId: "ca", name: "Ann", color: "#123456", cardId: null } });
    expect(a.events).toContainEqual({ type: "presence", presence: { type: "cursor", clientId: "cb", name: "Bo", color: expect.any(String), cardId: null } });
    await gadget.setPresence("ca", { name: "Ann Lee", cardId: "card-1" });
    expect(b.events.at(-1)).toMatchObject({ type: "presence", presence: { type: "cursor", clientId: "ca", name: "Ann Lee", cardId: "card-1" } });
    // What a client says about itself is taken whole or refused, and a refusal is not repeated.
    const told = b.events.length;
    await expect(gadget.setPresence("ca", { name: "x".repeat(500) })).rejects.toThrow(/name must be text of at most/);
    await expect(gadget.setPresence("ca", { color: "url(javascript:x)" })).rejects.toThrow(/color must be/);
    await expect(gadget.setPresence("ca", { cardId: "<script>" })).rejects.toThrow(/cardId must be a card id/);
    await flush();
    expect(b.events).toHaveLength(told);
    a.breakIt();
    expect(b.events.at(-1)).toEqual({ type: "presence", presence: { type: "leave", clientId: "ca" } });
  });

  it("answers a heartbeat with whether the editor is still subscribed", async () => {
    const { gadget } = await open();
    const a = subscriber();
    expect(await gadget.heartbeat("ca")).toEqual({ revision: 0, subscribed: false });
    await gadget.subscribe(a.fn, { clientId: "ca" });
    await gadget.addCard({ title: "x" });
    expect(await gadget.heartbeat("ca")).toEqual({ revision: 1, subscribed: true });
    a.breakIt();
    expect((await gadget.heartbeat("ca")).subscribed).toBe(false);
  });

  it("replaces an editor's earlier subscription when it subscribes again", async () => {
    const { gadget } = await open();
    const first = subscriber();
    const second = subscriber();
    await gadget.subscribe(first.fn, { clientId: "ca" });
    await gadget.subscribe(second.fn, { clientId: "ca" });
    await gadget.addCard({ title: "x" });
    expect(first.changes()).toEqual([]);
    expect(second.changes()).toHaveLength(1);
  });
});

describe("an edit sent again under its sender id", () => {
  it("is applied once: the retry answers what the first send did, and tells nobody anything", async () => {
    const { gadget, puts } = await open();
    const sub = subscriber();
    await gadget.subscribe(sub.fn, { clientId: "page" });
    const first = await gadget.applyOps([{ op: "addCard", card: { title: "Once" } }], "page:1");
    const writes = puts.length;
    const again = await gadget.applyOps([{ op: "addCard", card: { title: "Once" } }], "page:1");
    expect(first).toMatchObject({ revision: 1, created: ["card-1"], conflicts: [] });
    expect(again).toEqual({ revision: 1, created: ["card-1"], conflicts: [], change: null });
    expect((await gadget.snapshot()).cards.map((card) => card.title)).toEqual(["Once"]);
    expect(puts).toHaveLength(writes);
    expect(sub.changes()).toHaveLength(1);
    // Another number from the same page is another edit.
    expect(await gadget.applyOps([{ op: "addCard", card: { title: "Once" } }], "page:2")).toMatchObject({ revision: 2, created: ["card-2"] });
  });

  it("is applied once after a restart too, and the snapshot lists how the page's edits were answered", async () => {
    const { gadget, stored } = await open();
    await gadget.applyOps([{ op: "addCard", card: { title: "One" } }], "page:1");
    await gadget.applyOps([{ op: "addState", state: { name: "QA", category: "doing" } }], "page:2");
    await gadget.applyOps([{ op: "addCard", card: { title: "Theirs" } }], "other:1");
    await gadget.applyOps([{ op: "updateState", id: S.todo, wipLimit: null }], "page:3");
    await expect(gadget.applyOps([{ op: "deleteCard", id: "card-9" }], "page:4")).rejects.toThrow(/no card "card-9"/);
    // The record is stored with the board, one key per sender.
    expect(stored.get("answered:page")).toMatchObject({ edits: [{ senderId: "page:1" }, { senderId: "page:2" }, { senderId: "page:3" }, { senderId: "page:4" }] });
    const restarted = await open(stored);
    expect(await restarted.gadget.applyOps([{ op: "addCard", card: { title: "One" } }], "page:1")).toMatchObject({ revision: 1, created: ["card-1"], change: null });
    const snapshot = await restarted.gadget.subscribe(subscriber().fn, { clientId: "page" });
    expect(snapshot.answered).toEqual([
      { senderId: "page:1", revision: 1, created: ["card-1"] },
      { senderId: "page:2", revision: 2, created: ["state-6"] },
      { senderId: "page:3", revision: 3, created: [] },
      { senderId: "page:4", revision: 3, created: [], refused: 'ops[0] (deleteCard): there is no card "card-9".' },
    ]);
    expect(snapshot.cards.filter((card) => card.title === "One")).toHaveLength(1);
  });

  it("is answered the same when it changed nothing, so a retry cannot undo a later edit (regression)", async () => {
    const { gadget } = await open();
    // A WIP limit cleared on a column that has none: accepted, and nothing changes.
    const first = await gadget.applyOps([{ op: "updateState", id: S.todo, wipLimit: null }], "page:1");
    expect(first).toMatchObject({ revision: 0, created: [], conflicts: [], change: null });
    // Its answer was lost; meanwhile someone else sets a limit of 5.
    await gadget.applyOps([{ op: "updateState", id: S.todo, wipLimit: 5 }], "other:1");
    // The page sends it again: answered as before, and the 5 stays.
    expect(await gadget.applyOps([{ op: "updateState", id: S.todo, wipLimit: null }], "page:1")).toEqual({ revision: 0, created: [], conflicts: [], change: null });
    expect((await gadget.snapshot()).meta.states.find((state) => state.id === S.todo)!.wipLimit).toBe(5);
  });

  it("is answered the same conflict, though the text it was based on is back, with the board's text now", async () => {
    const { gadget } = await open();
    const { created: [id] } = await gadget.addCard({ title: "x" });
    await gadget.updateCard(id, { description: "Theirs" });
    const first = await gadget.applyOps([{ op: "updateCard", id, description: "Mine", was: { description: "" } }], "page:1");
    expect(first.conflicts).toEqual([{ id, field: "description", current: "Theirs" }]);
    const { revision } = await gadget.updateCard(id, { description: "" });
    // Still the conflict, not applied; its text is the board's as it is now.
    expect(await gadget.applyOps([{ op: "updateCard", id, description: "Mine", was: { description: "" } }], "page:1")).toEqual({ revision, created: [], conflicts: [{ id, field: "description", current: "" }], change: null });
    expect((await gadget.getCard(id)).description).toBe("");
    expect((await gadget.subscribe(subscriber().fn, { clientId: "page" })).answered).toEqual([{ senderId: "page:1", revision, created: [], conflicts: [{ id, field: "description", current: "" }] }]);
  });

  it("keeps a sender's record within its bound, even for one batch of long conflicts (regression)", async () => {
    const { gadget, stored } = await open();
    const long = "d".repeat(9_000);
    const { created } = await gadget.applyOps(Array.from({ length: 12 }, (_, n) => ({ op: "addCard" as const, card: { title: `c${n}`, description: long } })));
    const ops = created.map((id) => ({ op: "updateCard" as const, id, description: "Mine", was: { description: "" } }));
    const first = await gadget.applyOps(ops, "page:1");
    expect(first.conflicts).toHaveLength(12);
    expect(first.conflicts[0].current).toBe(long);
    expect(JSON.stringify(stored.get("answered:page")).length).toBeLessThanOrEqual(ANSWERS_KEPT.chars);
    // Sent again: still the conflicts, naming the same fields, with the board's text.
    expect((await gadget.applyOps(ops, "page:1")).conflicts).toEqual(first.conflicts);
  });

  it("forgets the senders answered least recently, in that order after a restart too (regression)", async () => {
    const { gadget, stored } = await open();
    // Answers that change nothing leave the revision where it is: every sender is answered at revision 0.
    for (let n = 0; n <= ANSWERS_KEPT.senders; n++) await gadget.applyOps([{ op: "updateState", id: S.todo, wipLimit: null }], `${String.fromCharCode(122 - (n % 26))}${n}:1`);
    const first = `${String.fromCharCode(122)}0`;
    expect(stored.has(`answered:${first}`)).toBe(false);
    const restarted = await open(stored);
    await restarted.gadget.applyOps([{ op: "updateState", id: S.todo, wipLimit: null }], "late:1");
    // After the restart the next forgotten is the one answered next after it, not the first by key.
    const second = `${String.fromCharCode(121)}1`;
    expect(stored.has(`answered:${second}`)).toBe(false);
    expect([...stored.keys()].filter((key) => key.startsWith("answered:"))).toHaveLength(ANSWERS_KEPT.senders);
  });

  it("is refused the same again when the board refused it, though the board would take it now", async () => {
    const { gadget, stored } = await open();
    await expect(gadget.applyOps([{ op: "updateLabel", id: L.bug, name: "Feature" }], "page:1")).rejects.toThrow(/already a label named "Feature"/);
    expect(stored.get("answered:page")).toMatchObject({ edits: [{ senderId: "page:1", refused: expect.stringMatching(/already a label named "Feature"/) }] });
    await gadget.applyOps([{ op: "updateLabel", id: L.feature, name: "Feature work" }], "other:1");
    const again = gadget.applyOps([{ op: "updateLabel", id: L.bug, name: "Feature" }], "page:1");
    await expect(again).rejects.toThrow(/already a label named "Feature"/);
    await expect(again).rejects.toHaveProperty("name", "BoardError");
    expect((await gadget.snapshot()).meta.labels.find((label) => label.id === L.bug)!.name).toBe("Bug");
    // A batch refused before it queues (malformed) is refused the same whenever it is sent: nothing to remember.
    await expect(gadget.applyOps([{ op: "teleport" }] as never, "page:2")).rejects.toThrow(/unknown op/);
    expect((stored.get("answered:page") as { edits: unknown[] }).edits).toHaveLength(1);
  });

  it("is stored with its answer in one commit: stopped at any commit, both are kept or neither", async () => {
    for (const stopAt of [1, 2]) {
      const { gadget, stored, storage } = await open();
      let commit = 0;
      storage.crash = () => ++commit >= stopAt;
      void gadget.applyOps([{ op: "addCard", card: { title: "Lost" } }], "page:1");
      for (let i = 0; i < 5; i++) await flush();
      const restarted = await open(stored);
      const cards = (await restarted.gadget.snapshot()).cards;
      // Split into two commits (the edit, then its answer), stopping at the second would keep the card alone.
      expect(cards.length === 1).toBe(stored.has("answered:page"));
      expect(cards.length).toBe(stopAt === 1 ? 0 : 1);
    }
  });

  it("is applied again, as a new edit, past the bound of what is remembered", async () => {
    const { gadget, stored } = await open();
    for (let n = 1; n <= ANSWERS_KEPT.perSender + 1; n++) await gadget.applyOps([{ op: "updateLabel", id: L.bug, name: `Bug ${n}` }], `page:${n}`);
    const record = stored.get("answered:page") as { edits: { senderId: string }[] };
    expect(record.edits).toHaveLength(ANSWERS_KEPT.perSender);
    expect(record.edits[0].senderId).toBe("page:2");
    // The oldest is forgotten: sent again, it is applied again.
    const replayed = await gadget.applyOps([{ op: "updateLabel", id: L.bug, name: "Bug 1" }], "page:1");
    expect(replayed.change).not.toBeNull();
    expect((await gadget.snapshot()).meta.labels.find((label) => label.id === L.bug)!.name).toBe("Bug 1");
  });

  it("forgets the senders that edited least recently, after a restart in the same order", async () => {
    const { gadget, stored } = await open();
    for (let n = 1; n <= ANSWERS_KEPT.senders; n++) await gadget.applyOps([{ op: "updateLabel", id: L.bug, name: `Bug ${n}` }], `page${String(n).padStart(2, "0")}:1`);
    // page01 edits again, so page02 is now the one that edited least recently.
    await gadget.applyOps([{ op: "updateLabel", id: L.bug, name: "Again" }], "page01:2");
    const restarted = await open(stored);
    await restarted.gadget.applyOps([{ op: "updateLabel", id: L.bug, name: "New" }], "newcomer:1");
    expect(stored.has("answered:page02")).toBe(false);
    expect(stored.has("answered:page01")).toBe(true);
    expect(stored.has("answered:newcomer")).toBe(true);
    expect([...stored.keys()].filter((key) => key.startsWith("answered:"))).toHaveLength(ANSWERS_KEPT.senders);
  });

  it("keeps a sender's record under the size a stored value may have", async () => {
    const { gadget, stored } = await open();
    for (let n = 1; n <= 30; n++) {
      const { created } = await gadget.applyOps(Array.from({ length: 200 }, (_, i) => ({ op: "addCard" as const, card: { title: `c${n}-${i}` } })), `page:${n}`);
      await gadget.applyOps(created.map((id) => ({ op: "deleteCard" as const, id })), `other:${n}`);
    }
    const record = stored.get("answered:page") as { edits: { senderId: string }[] };
    expect(JSON.stringify(record).length).toBeLessThanOrEqual(ANSWERS_KEPT.chars + 100);
    expect(record.edits.at(-1)!.senderId).toBe("page:30");
    expect(record.edits.length).toBeLessThan(30);
  });
});

describe("identity in storage", () => {
  it("gives a card's id once, after a restart too, and takes none from a caller", async () => {
    const { gadget, stored } = await open();
    const { created: [first] } = await gadget.addCard({ title: "First" });
    await gadget.deleteCard(first);
    await expect(gadget.applyOps([{ op: "addCard", card: { id: first, title: "Again" } } as never])).rejects.toThrow(/ids are given by the board/);
    const again = await open(stored);
    const { created: [second] } = await again.gadget.addCard({ title: "Second" });
    expect([first, second]).toEqual(["card-1", "card-2"]);
    await expect(again.gadget.getCard(first)).rejects.toThrow(/no card "card-1"/);
  });

  it("numbers its events by the board's revision, which a restart keeps", async () => {
    const { gadget, stored } = await open();
    await gadget.addCard({ title: "one" });
    await gadget.addCard({ title: "two" });
    const again = await open(stored);
    const sub = subscriber();
    const snapshot = await again.gadget.subscribe(sub.fn, { clientId: "a" });
    expect(snapshot.meta.revision).toBe(2);
    await again.gadget.addCard({ title: "three" });
    expect(sub.changes().map((change) => change.revision)).toEqual([3]);
    expect(await again.gadget.heartbeat("a")).toMatchObject({ revision: 3, subscribed: true });
  });
});

describe("loading a stored board", () => {
  it("repairs a column naming a card that is not stored, a card no column holds, and a card whose state is gone, and writes it back", async () => {
    const meta = starterMeta();
    meta.order[S.todo] = ["card-9", "card-1"];
    meta.next.card = 5;
    const stored = new Map<string, unknown>([
      ["meta", meta],
      ["card:card-1", storedCard("card-1", S.todo)],
      ["card:card-2", storedCard("card-2", S.doing)],
      ["card:card-3", storedCard("card-3", "state-40")],
      ["card:card-4", storedCard("card-4", S.todo, true)],
    ]);
    const { gadget } = await open(stored);
    const { meta: fixed, cards } = await gadget.snapshot();
    expect(fixed.order[S.todo]).toEqual(["card-1"]);
    expect(fixed.order[S.doing]).toEqual(["card-2"]);
    expect(fixed.order[S.backlog]).toEqual(["card-3"]);
    expect(Object.values(fixed.order).flat()).not.toContain("card-4");
    // The card is in the state its column says, with the move recorded, and stored so.
    const moved = cards.find((card) => card.id === "card-3")!;
    expect(moved).toMatchObject({ state: S.backlog });
    expect(moved.history.at(-1)).toMatchObject({ state: S.backlog, cat: "todo" });
    expect(stored.get("card:card-3")).toMatchObject({ state: S.backlog });
    expect((stored.get("meta") as typeof meta).order[S.todo]).toEqual(["card-1"]);
  });

  it("keeps each count past the ids in use, and cards to the labels and people the board has", () => {
    const meta = starterMeta();
    meta.next = { card: 1, state: 1, label: 1, person: 1 };
    meta.retired.push({ id: "state-8", name: "Old", category: "doing" });
    meta.people.push({ id: "person-2", name: "Ann" });
    const card = { ...storedCard("card-7", S.todo), labels: [L.bug, "label-30"], assignees: ["person-2", "person-5"] };
    const cards = new Map([["card-7", card]]);
    const { meta: fixed, metaChanged, changed } = repair(meta, cards, T);
    // Past the label and person the card names too, though it is cleared of them below: an id
    // something stored once carried is never given to something else.
    expect(fixed.next).toEqual({ card: 8, state: 9, label: 31, person: 6 });
    expect(metaChanged).toBe(true);
    expect(changed).toEqual(["card-7"]);
    expect(cards.get("card-7")).toMatchObject({ labels: [L.bug], assignees: ["person-2"] });
  });

  it("keeps each count past ids only an archived card, a history entry, kept time or a column names", () => {
    const meta = starterMeta();
    // The board lost state-6..8 and card-12 from its own lists, and its counts went back.
    meta.next = { card: 3, state: 6, label: 4, person: 1 };
    meta.order[S.todo] = ["card-12"];
    const archived = { ...storedCard("card-2", "state-6", true) };
    const moved = storedCard("card-1", S.todo);
    moved.history.unshift({ at: T - 2, state: "state-7", cat: "doing" });
    moved.spent = [{ state: "state-8", cat: "doing", ms: 5 }];
    const cards = new Map([["card-1", moved], ["card-2", archived]]);
    const { meta: fixed } = repair(meta, cards, T);
    expect(fixed.next).toEqual({ card: 13, state: 9, label: 4, person: 1 });
    // So the next state added is state-9, not state-6, which the archived card still carries.
    const data = applyOps({ meta: fixed, cards }, parseOps([{ op: "addState", state: { name: "New", category: "doing" } }]), { now: T });
    expect(data.created).toEqual(["state-9"]);
  });

  it("keeps each count past ids that only a storage key names", () => {
    const meta = starterMeta();
    meta.next.card = 1;
    // A card stored under card-7's key, holding card-7's id, that neither the board nor a column names.
    const cards = new Map([["card-7", storedCard("card-7", S.backlog)]]);
    const { meta: fixed } = repair(meta, cards, T);
    expect(fixed.next.card).toBe(8);
  });

  it("stores a card whose key names another id under a new id, past every id a key or a card holds", async () => {
    const meta = starterMeta();
    meta.next.card = 2;
    meta.order[S.backlog] = ["card-1"];
    // card:card-2 holds a copy of card-1: a write under it would have overwritten card-2's own card.
    const copy = { ...storedCard("card-1", S.backlog), title: "Under the wrong key" };
    const stored = new Map<string, unknown>([
      ["meta", meta],
      ["card:card-1", storedCard("card-1", S.backlog)],
      ["card:card-2", copy],
    ]);
    const { gadget } = await open(stored);
    const { cards, meta: fixed } = await gadget.snapshot();
    expect(cards.map((card) => [card.id, card.title]).toSorted()).toEqual([["card-1", "card-1"], ["card-3", "Under the wrong key"]]);
    expect(stored.has("card:card-2")).toBe(false);
    expect(stored.get("card:card-3")).toMatchObject({ id: "card-3", title: "Under the wrong key" });
    expect(fixed.order[S.backlog]).toEqual(["card-1", "card-3"]);
    expect(fixed.next.card).toBe(4);
    // The next card added gets an id no key or card has held.
    const { created } = await gadget.addCard({ title: "Next" });
    expect(created).toEqual(["card-4"]);
  });

  it("repairs in one commit: a start stopped part way stores all of the repair or none, so no card is live twice (regression)", async () => {
    const damaged = () => {
      const meta = starterMeta();
      meta.next.card = 2;
      meta.order[S.backlog] = ["card-1"];
      return new Map<string, unknown>([
        ["meta", meta],
        ["card:card-1", storedCard("card-1", S.backlog)],
        // A copy of card-1 under card-2's key: repair gives it a new key and deletes this one.
        ["card:card-2", { ...storedCard("card-1", S.backlog), title: "Under the wrong key" }],
      ]);
    };
    for (const stopAt of [1, 2]) {
      const stored = damaged();
      const first = harness(stored);
      first.storage.crash = (commit) => commit >= stopAt;
      for (let i = 0; i < 10; i++) await flush();
      // Stopped at the first commit, nothing of the repair is stored; past it, all of it is.
      expect(stored.has("card:card-2")).toBe(stopAt === 1);
      const { gadget } = await open(stored);
      const cards = (await gadget.snapshot()).cards;
      expect(cards.map((card) => card.title).toSorted()).toEqual(["Under the wrong key", "card-1"]);
      expect(new Set(cards.map((card) => card.id)).size).toBe(2);
    }
  });

  it("keeps each count past the ids the remembered answers name, so a retry's answer never names another's thing (regression)", async () => {
    const { gadget, stored } = await open();
    const { created: [id] } = await gadget.applyOps([{ op: "addCard", card: { title: "Mine" } }], "page:1");
    await gadget.deleteCard(id);
    // Storage damaged: the count goes back, and card-1 is named only by page:1's remembered answer.
    (stored.get("meta") as { next: { card: number } }).next.card = 1;
    const again = await open(stored);
    expect((await again.gadget.addCard({ title: "Someone else's" })).created).toEqual(["card-2"]);
    expect((await again.gadget.applyOps([{ op: "addCard", card: { title: "Mine" } }], "page:1")).created).toEqual([id]);
    expect(repair(starterMeta(), new Map(), T, ["card-7", "label-9"]).meta.next).toMatchObject({ card: 8, label: 10 });
  });

  it("changes nothing on a board that is whole", () => {
    const meta = starterMeta();
    const cards = new Map([["card-1", storedCard("card-1", S.backlog)]]);
    meta.order[S.backlog] = ["card-1"];
    meta.next.card = 2;
    expect(repair(meta, cards, T)).toMatchObject({ metaChanged: false, changed: [] });
  });

  it("reads more cards than one page of the storage list", async () => {
    const { gadget, stored } = await open();
    for (let at = 0; at < 1200; at += 200) await gadget.applyOps(Array.from({ length: 200 }, (_, i) => ({ op: "addCard" as const, card: { title: `c${at + i}` } })));
    const again = await open(stored);
    expect((await again.gadget.snapshot()).cards).toHaveLength(1200);
  });
});

describe("export", () => {
  it("offers the cards as CSV and the board as a PDF", async () => {
    const formats = await new ExportHandler({} as never, {} as never).getExportFormats();
    expect(formats.map((format) => [format.id, format.mode, format.contentType])).toEqual([["csv", "server", "text/csv"], ["pdf", "browser", "application/pdf"]]);
  });

  it("writes every card with its times and its lead and cycle time", async () => {
    const { gadget } = await open();
    await gadget.addPerson("Ann");
    const { created: [id] } = await gadget.addCard({ title: '=HYPERLINK("x"), "quoted"', labels: ["bug"], assignees: ["Ann"], description: "line one\nline two" });
    vi.setSystemTime(T + 86_400_000);
    await gadget.moveCard(id, "In progress");
    vi.setSystemTime(T + 2 * 86_400_000);
    await gadget.moveCard(id, "done");
    await gadget.addCard({ title: "Later" });
    const handler = new ExportHandler({} as never, {} as never);
    const text = await new Response(await handler.export(gadget as unknown as GadgetStub, "csv")).text();
    const lines = text.replace(/^﻿/, "").split("\r\n");
    expect(lines[0]).toBe("id,title,state,category,labels,assignees,due,archived,created,started,shipped,lead_time_days,cycle_time_days,description");
    // Cards come in board order: the Backlog's before Done's.
    expect(lines[1]).toMatch(/,Later,Backlog,todo,,,,no,2026-06-03T09:00:00\.000Z,,,,,$/);
    expect(lines[2]).toBe(`${id},"'=HYPERLINK(""x""), ""quoted""",Done,done,Bug,Ann,,no,2026-06-01T09:00:00.000Z,2026-06-02T09:00:00.000Z,2026-06-03T09:00:00.000Z,2.00,1.00,"line one\nline two"`);
    expect(lines).toHaveLength(4);
    await expect(handler.export(gadget as unknown as GadgetStub, "xlsx")).rejects.toThrow(/Unsupported/);
  });
});

describe("what a caller sends is taken whole or refused, never shortened (regression)", () => {
  it("refuses a senderId over the limit, so two that share their first 100 characters never share an answer", async () => {
    const { gadget, stored } = await open();
    const base = "x".repeat(LIMITS.senderId);
    for (const senderId of [`${base}:1`, `${base}:2`]) {
      await expect(gadget.applyOps([{ op: "addCard", card: { title: senderId.slice(-1) } }], senderId)).rejects.toThrow(`senderId must be text of 1 to ${LIMITS.senderId} characters.`);
    }
    expect((await gadget.snapshot()).cards).toEqual([]);
    expect([...stored.keys()].some((key) => key.startsWith("answered:"))).toBe(false);
    // At the limit, two ids that differ only at the end are two edits.
    const a = `${"y".repeat(LIMITS.senderId - 2)}:1`;
    const b = `${"y".repeat(LIMITS.senderId - 2)}:2`;
    await gadget.applyOps([{ op: "addCard", card: { title: "A" } }], a);
    await gadget.applyOps([{ op: "addCard", card: { title: "B" } }], b);
    expect((await gadget.snapshot()).cards.map((card) => card.title)).toEqual(["A", "B"]);
  });

  it("refuses a senderId that is not text, or is empty", async () => {
    const { gadget } = await open();
    for (const senderId of ["", 7, {}]) {
      await expect(gadget.applyOps([{ op: "addCard", card: { title: "x" } }], senderId as never)).rejects.toThrow(/senderId must be text/);
    }
    expect((await gadget.snapshot()).cards).toEqual([]);
  });

  it("refuses a getMetrics label longer than any id or name, instead of matching its start", async () => {
    const { gadget } = await open();
    await expect(gadget.getMetrics({ label: `Bug${" ".repeat(LIMITS.ref)}x` })).rejects.toThrow(`getMetrics: label must be a label's id or name, of at most ${LIMITS.ref} characters.`);
    await expect(gadget.getMetrics({ label: 7 as never })).rejects.toThrow(/label must be/);
    expect((await gadget.getMetrics({ label: "Bug" })).range).toMatchObject({ label: L.bug });
  });

  it("takes an editor's client id, name and colour whole, or refuses them", async () => {
    const { gadget } = await open();
    const long = "N".repeat(LIMITS.personName);
    const a = subscriber();
    await gadget.subscribe(a.fn, { clientId: "ca", name: long, color: "#123456" });
    await flush();
    const b = subscriber();
    await gadget.subscribe(b.fn, { clientId: "cb" });
    await flush();
    expect(b.events).toContainEqual({ type: "presence", presence: { type: "cursor", clientId: "ca", name: long, color: "#123456", cardId: null } });
    await expect(gadget.subscribe(subscriber().fn, { clientId: "c".repeat(LIMITS.clientId + 1) })).rejects.toThrow(`subscribe: clientId must be text of at most ${LIMITS.clientId} characters.`);
    await expect(gadget.subscribe(subscriber().fn, { clientId: "cc", name: `${long}N` })).rejects.toThrow(`subscribe: name must be text of at most ${LIMITS.personName} characters.`);
    await expect(gadget.subscribe(subscriber().fn, { clientId: "cc", color: "red; background: url(x)" })).rejects.toThrow("subscribe: color must be a #hex colour of 3, 4, 6 or 8 digits, or hsl().");
    await expect(gadget.setPresence("ca", { name: `${long}N` })).rejects.toThrow(/setPresence: name must be/);
    await expect(gadget.setPresence("ca", { cardId: "not a card" })).rejects.toThrow("setPresence: cardId must be a card id, or null.");
    await flush();
    expect(b.events.filter((event) => event.type === "presence" && event.presence.type === "cursor" && event.presence.clientId === "ca")).toHaveLength(1);
  });
});

describe("a helper builds its op from its own arguments (regression)", () => {
  // Each helper call, given an object with one field more than it takes; none may change the board.
  const calls = (ids: { a: string; b: string; s: string }): [string, (g: Gadget, extra: Record<string, unknown>) => Promise<unknown>][] => [
    ["addCard: card", (g, extra) => g.addCard({ title: "Extra", ...extra } as never)],
    ["addCard: position", (g, extra) => g.addCard({ title: "Extra" }, { at: "top", ...extra } as never)],
    ["updateCard: patch", (g, extra) => g.updateCard(ids.a, { title: "Changed", ...extra } as never)],
    ["moveCard: position", (g, extra) => g.moveCard(ids.a, ids.s, { at: "top", ...extra } as never)],
    ["restoreCard: position", (g, extra) => g.restoreCard(ids.b, ids.s, { at: "top", ...extra } as never)],
    ["addState: state", (g, extra) => g.addState({ name: "Extra", category: "doing", ...extra } as never)],
    ["addState: position", (g, extra) => g.addState({ name: "Extra", category: "doing" }, { at: "first", ...extra } as never)],
    ["updateState: patch", (g, extra) => g.updateState(ids.s, { name: "Changed", ...extra } as never)],
    ["moveState: position", (g, extra) => g.moveState(ids.s, { at: "first", ...extra } as never)],
    ["addLabel: label", (g, extra) => g.addLabel({ name: "Extra", color: "red", ...extra } as never)],
    ["updateLabel: patch", (g, extra) => g.updateLabel(L.bug, { name: "Changed", ...extra } as never)],
  ];

  async function board() {
    const h = await open();
    const { created: [a] } = await h.gadget.addCard({ title: "A" });
    const { created: [b] } = await h.gadget.addCard({ title: "B" });
    await h.gadget.archiveCard(b);
    return { ...h, ids: { a, b, s: S.review } };
  }

  it.each(["op", "id", "card", "state", "colour"])("refuses a %s the helper does not take, naming it, and changes nothing", async (field) => {
    const { gadget, ids } = await board();
    const before = JSON.stringify(await gadget.snapshot());
    const extra = { [field]: field === "op" ? "deleteCard" : field === "id" ? ids.b : field === "card" ? { title: "Smuggled" } : field === "state" ? S.done : "red" };
    for (const [where, call] of calls(ids)) {
      // A field the op itself takes is not "extra" for that helper (addCard's card takes a state).
      if (where === "addCard: card" && field === "state") continue;
      await expect(call(gadget, extra), `${where} with ${field}`).rejects.toThrow(`${where}: unknown field "${field}".`);
    }
    expect(JSON.stringify(await gadget.snapshot())).toBe(before);
  });

  it("takes the fields it does take: the reviewer's three calls now do what they say or are refused", async () => {
    const { gadget, ids } = await board();
    await expect(gadget.moveCard(ids.a, S.todo, { at: "top", id: ids.b } as never)).rejects.toThrow('moveCard: position: unknown field "id".');
    await expect(gadget.moveCard(ids.a, S.todo, { at: "top", state: S.done } as never)).rejects.toThrow('moveCard: position: unknown field "state".');
    await expect(gadget.updateCard(ids.a, { op: "archiveCard" } as never)).rejects.toThrow('updateCard: patch: unknown field "op".');
    const card = (await gadget.snapshot()).cards.find((each) => each.id === ids.a)!;
    expect(card).toMatchObject({ state: S.backlog, archived: false });
    await gadget.moveCard(ids.a, S.todo, { at: "top" });
    await gadget.updateCard(ids.a, { title: "A2", addLabels: ["Bug"] });
    expect((await gadget.snapshot()).cards.find((each) => each.id === ids.a)).toMatchObject({ state: S.todo, title: "A2", labels: [L.bug] });
  });

  it("refuses, in applyOps, an operation with a field its kind does not take", async () => {
    const { gadget, ids } = await board();
    await expect(gadget.applyOps([{ op: "moveCard", id: ids.a, state: S.todo, card: "x" } as never])).rejects.toThrow('ops[0] (moveCard): unknown field "card".');
    await expect(gadget.applyOps([{ op: "archiveCard", id: ids.a, state: S.done } as never])).rejects.toThrow('ops[0] (archiveCard): unknown field "state".');
  });
});

describe("what an editor says about itself is checked before anything else (regression)", () => {
  it("refuses a presence that is not an object of name, color and cardId, instead of keeping the old one", async () => {
    const { gadget } = await open();
    const a = subscriber();
    await gadget.subscribe(a.fn, { clientId: "ca", name: "Ann" });
    const b = subscriber();
    await gadget.subscribe(b.fn, { clientId: "cb" });
    await flush();
    const told = b.events.length;
    for (const bad of [null, undefined, "Ann", 42, ["Ann"]]) {
      await expect(gadget.setPresence("ca", bad as never), JSON.stringify(bad)).rejects.toThrow(/setPresence: expected an object/);
    }
    await expect(gadget.setPresence("ca", { nickname: "A" } as never)).rejects.toThrow('setPresence: unknown field "nickname".');
    await expect(gadget.setPresence("ca", { name: null } as never)).rejects.toThrow(/setPresence: name must be text/);
    await expect(gadget.setPresence("ca", { color: null } as never)).rejects.toThrow(/setPresence: color must be/);
    await expect(gadget.subscribe(subscriber().fn, "ca" as never)).rejects.toThrow(/subscribe: expected an object/);
    await expect(gadget.subscribe(subscriber().fn, { clientId: "cc", role: "admin" } as never)).rejects.toThrow('subscribe: unknown field "role".');
    await flush();
    expect(b.events).toHaveLength(told);
  });

  it("refuses a client id that is not one before looking it up, whether or not anyone has it", async () => {
    const { gadget } = await open();
    await expect(gadget.setPresence("x".repeat(LIMITS.clientId + 1), { name: "A" })).rejects.toThrow(`setPresence: clientId must be text of at most ${LIMITS.clientId} characters.`);
    await expect(gadget.setPresence(42 as never, { name: "A" })).rejects.toThrow(/setPresence: clientId must be text/);
    await expect(gadget.setPresence("nobody", { name: "x".repeat(LIMITS.personName + 1) })).rejects.toThrow(/setPresence: name must be text/);
    await expect(gadget.setPresence("nobody", { color: "#12345" })).rejects.toThrow(/setPresence: color must be/);
    // A well-formed presence for a client nobody has is nothing to do.
    await expect(gadget.setPresence("nobody", { name: "A" })).resolves.toBeUndefined();
  });

  it("takes a #hex colour of 3, 4, 6 or 8 digits only", async () => {
    const { gadget } = await open();
    for (const color of ["#abc", "#abcd", "#aabbcc", "#aabbccdd", "hsl(210 62% 48%)"]) {
      await expect(gadget.subscribe(subscriber().fn, { clientId: `c${color.length}`, color }), color).resolves.toBeDefined();
    }
    for (const color of ["#ab", "#12345", "#1234567", "#123456789", "#ggg"]) {
      await expect(gadget.subscribe(subscriber().fn, { clientId: "cx", color }), color).rejects.toThrow(/subscribe: color must be a #hex colour of 3, 4, 6 or 8 digits/);
    }
  });
});
