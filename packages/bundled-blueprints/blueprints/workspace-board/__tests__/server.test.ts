// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExportHandler, Gadget, repair } from "../files/server.ts";
import { starterMeta } from "../files/lib/model.ts";
import type { BoardEvent, Card, ChangeEvent, GadgetStub, Subscriber } from "../files/lib/protocol.ts";

/* ── Harness ────────────────────────────────────────────────────────────── */

const T = Date.UTC(2026, 5, 1, 9);

// The board's Durable Object over in-memory storage that clones values in and out, as the
// runtime's does. `puts` lists the keys of each write; `storage.fail`, when set, may throw to
// refuse a write.
function harness(stored = new Map<string, unknown>()) {
  const puts: string[][] = [];
  const deletes: string[][] = [];
  const storage: { fail?: (op: string, keys: string[]) => void } = {};
  let ready: Promise<unknown> = Promise.resolve();
  const state = {
    storage: {
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (entries: Record<string, unknown>) => {
        const keys = Object.keys(entries);
        storage.fail?.("put", keys);
        if (keys.length > 128) throw new Error("too many keys in one put");
        for (const [key, value] of Object.entries(entries)) stored.set(key, structuredClone(value));
        puts.push(keys);
      },
      delete: async (keys: string[]) => {
        storage.fail?.("delete", keys);
        for (const key of keys) stored.delete(key);
        deletes.push(keys);
      },
      list: async ({ prefix, limit, startAfter }: { prefix: string; limit: number; startAfter?: string }) => {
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

// A stored card, as an older or damaged board might hold it.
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
    expect(card).toMatchObject({ title: "Write the spec", state: "doing", labels: ["feature"], startedAt: T });
    expect((await again.gadget.getBoard()).columns.find((c) => c.state === "doing")!.cards.map((c) => c.id)).toEqual(created);
  });

  it("takes every time from the server's clock when the edit is applied", async () => {
    const { gadget } = await open();
    const { created: [id] } = await gadget.addCard({ title: "x" });
    vi.setSystemTime(T + 3_600_000);
    await gadget.moveCard(id, "done");
    expect(await gadget.getCard(id)).toMatchObject({ createdAt: T, shippedAt: T + 3_600_000 });
    // A client cannot say when something happened: no op takes a time.
    await expect(gadget.applyOps([{ op: "moveCard", id, state: "doing", at: "top", shippedAt: 0 } as never])).rejects.toThrow(/unknown field "shippedAt"/);
  });

  it("refuses a malformed or unknown op and changes nothing, storing and telling nothing", async () => {
    const { gadget, puts } = await open();
    const sub = subscriber();
    await gadget.subscribe(sub.fn, { clientId: "a" });
    await expect(gadget.applyOps([{ op: "addCard", card: { title: "ok" } }, { op: "teleport" }] as never)).rejects.toThrow(/ops\[1\]: unknown op "teleport"/);
    await expect(gadget.applyOps("addCard" as never)).rejects.toThrow(/Expected a list/);
    await expect(gadget.applyOps([{ op: "addCard", card: { title: "ok" } }, { op: "moveCard", id: "missing" }])).rejects.toThrow(/no card "missing"/);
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
    expect(await gadget.getCard(id)).toMatchObject({ title: "Renamed", state: "review", labels: ["bug", "chore"] });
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
    expect((await gadget.getCard(id)).state).toBe("backlog");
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
    const { created: [stateId] } = await gadget.addState({ name: "QA", category: "doing", wipLimit: 2 }, 4);
    const { created: [id] } = await gadget.addCard({ title: "Ship", state: "QA", assignees: ["Ann Lee"], labels: ["Urgent"], due: "2026-06-03" });
    await gadget.updateState(stateId, { name: "Testing" });
    await gadget.moveState(stateId, 0);
    await gadget.updateLabel((await gadget.getBoard()).labels.find((l) => l.name === "Urgent")!.id, { color: "orange" });
    const ann = (await gadget.getBoard()).people[0].id;
    await gadget.renamePerson(ann, "Ann Li");
    await gadget.archiveCard(id);
    expect(await gadget.listCards()).toEqual([]);
    expect((await gadget.listCards({ archived: true })).map((c) => c.id)).toEqual([id]);
    await gadget.restoreCard(id, "Done");
    expect(await gadget.getCard(id)).toMatchObject({ state: "done", assignees: [ann], due: "2026-06-03" });
    await gadget.deleteState(stateId);
    await gadget.removePerson(ann);
    await gadget.deleteLabel("bug");
    const board = await gadget.getBoard();
    expect(board.states.map((s) => s.name)).toEqual(["Backlog", "To do", "In progress", "Review", "Done"]);
    expect(board.labels.map((l) => l.name)).toEqual(["Feature", "Chore", "Urgent"]);
    expect(board.people).toEqual([]);
    expect(board.columns.find((c) => c.state === "done")!.cards[0]).not.toHaveProperty("history");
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
    await expect(gadget.getCard("nope")).rejects.toThrow(/no card "nope"/);
  });
});

describe("reports for an agent", () => {
  it("answers the flow metrics as numbers", async () => {
    const { gadget } = await open();
    const { created: [id] } = await gadget.addCard({ title: "x", labels: ["bug"] });
    vi.setSystemTime(T + 86_400_000);
    await gadget.moveCard(id, "doing");
    vi.setSystemTime(T + 3 * 86_400_000);
    await gadget.moveCard(id, "done");
    const metrics = await gadget.getMetrics({ days: 7, label: "Bug", timeZone: "Europe/Berlin" });
    expect(metrics.shipped.count).toBe(1);
    expect(metrics.leadTime.days).toMatchObject({ p50: 3, p85: 3 });
    expect(metrics.cycleTime.days).toMatchObject({ p50: 2, p85: 2 });
    expect(metrics.range).toMatchObject({ timeZone: "Europe/Berlin", label: "bug", bucket: "day" });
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
    const result = await gadget.applyOps([{ op: "addCard", card: { id: "k1", title: "Hello" } }], "ca");
    await gadget.updateLabel("bug", { name: "Defect" });
    for (const sub of [a, b]) {
      const [first, second] = sub.changes();
      expect(first).toMatchObject({ revision: 1, senderId: "ca", removed: [], cards: [expect.objectContaining({ id: "k1", title: "Hello" })] });
      expect(first.meta?.order.backlog).toEqual(["k1"]);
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
    await gadget.setPresence("ca", { name: "Ann Lee", cardId: "k1" });
    expect(b.events.at(-1)).toMatchObject({ type: "presence", presence: { type: "cursor", clientId: "ca", name: "Ann Lee", cardId: "k1" } });
    // What a client says about itself is bounded before it is repeated.
    await gadget.setPresence("ca", { name: "x".repeat(500), color: "url(javascript:x)", cardId: "<script>" });
    expect(b.events.at(-1)).toMatchObject({ presence: { name: "x".repeat(40), color: "#e1632e", cardId: null } });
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

describe("identity in storage", () => {
  it("stores a card deleted and added again under the same id in one batch, and tells editors it changed", async () => {
    const { gadget, stored } = await open();
    await gadget.addCard({ id: "k1", title: "First" });
    const sub = subscriber();
    await gadget.subscribe(sub.fn, { clientId: "a" });
    const { change } = await gadget.applyOps([{ op: "deleteCard", id: "k1" }, { op: "addCard", card: { id: "k1", title: "Second" } }]);
    expect(change?.removed).toEqual([]);
    expect(change?.cards.map((card) => card.title)).toEqual(["Second"]);
    expect(sub.changes().at(-1)?.removed).toEqual([]);
    const again = await open(stored);
    expect((await again.gadget.getCard("k1")).title).toBe("Second");
    expect((await again.gadget.getBoard()).columns[0].cards.map((card) => card.id)).toEqual(["k1"]);
  });

  it("refuses an id an object already has as a property, and loads what it stored", async () => {
    const { gadget, stored } = await open();
    for (const ops of [
      [{ op: "addState", state: { id: "__proto__", name: "Proto", category: "doing" } }],
      [{ op: "addCard", card: { id: "__proto__", title: "x" } }],
      [{ op: "addLabel", label: { id: "constructor", name: "x", color: "red" } }],
      [{ op: "addPerson", person: { id: "__proto__", name: "x" } }],
    ]) {
      await expect(gadget.applyOps(ops as never)).rejects.toThrow(/reserved|state ids are chosen by the board/);
    }
    await gadget.addCard({ title: "still fine" });
    const again = await open(stored);
    const snapshot = await again.gadget.snapshot();
    expect(snapshot.meta.states.map((state) => state.id)).toEqual(["backlog", "todo", "doing", "review", "done"]);
    expect(Object.getPrototypeOf(snapshot.meta.order)).toBe(Object.prototype);
    expect(snapshot.cards.map((card) => card.title)).toEqual(["still fine"]);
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
  it("repairs a column naming a card that is not stored and a card no column holds", () => {
    const meta = starterMeta();
    meta.order.todo = ["ghost", "a"];
    const cards = new Map([["a", storedCard("a", "todo")], ["b", storedCard("b", "doing")], ["c", storedCard("c", "gone")], ["z", storedCard("z", "todo", true)]]);
    const fixed = repair(meta, cards);
    expect(fixed.order.todo).toEqual(["a"]);
    expect(fixed.order.doing).toEqual(["b"]);
    expect(fixed.order.backlog).toEqual(["c"]);
    expect(Object.values(fixed.order).flat()).not.toContain("z");
  });

  it("gives a board stored without a state count one past the ids it used, and drops ids that are not safe", () => {
    const meta = starterMeta() as Partial<ReturnType<typeof starterMeta>>;
    delete meta.nextState;
    const full = meta as ReturnType<typeof starterMeta>;
    full.states.push({ id: "s7", name: "QA", category: "doing", wipLimit: null });
    full.retired.push({ id: "s9", name: "Old", category: "doing" });
    full.labels.push(JSON.parse('{"id":"__proto__","name":"Bad","color":"red"}'));
    full.order = JSON.parse('{"todo":["a"],"__proto__":["a"]}');
    const cards = new Map([["a", storedCard("a", "todo")], ["constructor", storedCard("constructor", "todo")]]);
    const fixed = repair(full, cards);
    expect(fixed.nextState).toBe(10);
    expect(fixed.labels.map((label) => label.id)).toEqual(["bug", "feature", "chore"]);
    expect(Object.getPrototypeOf(fixed.order)).toBe(Object.prototype);
    expect(Object.keys(fixed.order)).toEqual(["backlog", "todo", "doing", "review", "done", "s7"]);
    expect(fixed.order.todo).toEqual(["a"]);
    expect([...cards.keys()]).toEqual(["a"]);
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
    await gadget.moveCard(id, "doing");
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
