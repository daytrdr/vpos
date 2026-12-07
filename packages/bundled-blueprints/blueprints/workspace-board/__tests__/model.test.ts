// @vitest-environment node
import { describe, expect, it } from "vitest";
import { BoardError, LIMITS, applyOps, entryAt, matches, parseOps, place, starterMeta } from "../files/lib/model.ts";
import type { BoardData, BoardOp } from "../files/lib/protocol.ts";

const T = Date.UTC(2026, 5, 1, 9);

function fresh(): BoardData {
  return { meta: starterMeta(), cards: new Map() };
}

let counter = 0;
const context = (now = T) => ({ now, newId: (prefix: string) => `${prefix}${++counter}` });

/** Apply `ops` as the server would: checked, then applied. */
function run(data: BoardData, ops: unknown[], now = T) {
  return applyOps(data, parseOps(ops), context(now));
}

function withCards(...ids: string[]): BoardData {
  return run(fresh(), ids.map((id) => ({ op: "addCard", card: { id, title: `Card ${id}` } }))).data;
}

const column = (data: BoardData, state: string) => data.meta.order[state];

describe("parseOps", () => {
  it.each<[string, unknown, RegExp]>([
    ["a batch that is not a list", { op: "addCard" }, /Expected a list/],
    ["an unknown op", [{ op: "explode" }], /ops\[0\]: unknown op "explode"/],
    ["an op without a name", [{ id: "a" }], /expected an object with an "op"/],
    ["a field the op does not take", [{ op: "archiveCard", id: "a", force: true }], /unknown field "force"/],
    ["a misspelt card field", [{ op: "addCard", card: { titel: "x" } }], /unknown field "titel"/],
    ["an empty title", [{ op: "addCard", card: { title: "   " } }], /title: must not be empty/],
    ["a title that is too long", [{ op: "addCard", card: { title: "x".repeat(301) } }], /longer than 300/],
    ["a description that is too long", [{ op: "updateCard", id: "a", description: "x".repeat(10_001) }], /longer than 10,000/],
    ["a malformed id", [{ op: "deleteCard", id: "../meta" }], /expected an id/],
    ["a numeric id", [{ op: "deleteCard", id: 7 }], /expected an id/],
    ["an impossible date", [{ op: "updateCard", id: "a", due: "2026-02-30" }], /YYYY-MM-DD/],
    ["a date with a time", [{ op: "updateCard", id: "a", due: "2026-02-03T10:00" }], /YYYY-MM-DD/],
    ["a colour off the palette", [{ op: "addLabel", label: { name: "x", color: "#ff0000" } }], /palette's colours/],
    ["a CSS injection as a colour", [{ op: "updateLabel", id: "bug", color: "red;background:url(x)" }], /palette's colours/],
    ["a WIP limit of zero", [{ op: "updateState", id: "doing", wipLimit: 0 }], /from 1 to 999/],
    ["a fractional WIP limit", [{ op: "updateState", id: "doing", wipLimit: 2.5 }], /from 1 to 999/],
    ["an unknown category", [{ op: "updateState", id: "doing", category: "blocked" }], /"todo", "doing" or "done"/],
    ["a negative index", [{ op: "moveState", id: "doing", index: -1 }], /whole number from 0/],
    ["a bad position", [{ op: "moveCard", id: "a", at: "middle" }], /"top" or "bottom"/],
    ["too many labels on a card", [{ op: "addCard", card: { title: "x", labels: Array(21).fill("bug") } }], /at most 20/],
    ["a name used as a reference that is too long", [{ op: "moveCard", id: "a", state: "x".repeat(61) }], /at most 60/],
    ["an op that is not an object", ["addCard"], /expected an object/],
  ])("refuses %s", (_name, input, message) => {
    expect(() => parseOps(input)).toThrow(BoardError);
    expect(() => parseOps(input)).toThrow(message);
  });

  it("refuses a batch longer than the limit", () => {
    expect(() => parseOps(Array.from({ length: LIMITS.ops + 1 }, () => ({ op: "deleteCard", id: "a" })))).toThrow(/at most 200/);
  });

  it("names the op that is wrong, and refuses the whole batch for it", () => {
    expect(() => parseOps([{ op: "deleteCard", id: "a" }, { op: "deleteCard", id: "b" }, { op: "nope" }])).toThrow(/^ops\[2\]/);
  });

  it("trims names and keeps only the fields it knows", () => {
    expect(parseOps([{ op: "addCard", card: { title: "  Ship it  ", due: null }, at: "top" }])).toEqual([{ op: "addCard", card: { title: "Ship it", due: null }, at: "top" }]);
  });
});

describe("applyOps", () => {
  it("never changes the board it is given", () => {
    const data = withCards("a");
    const frozen = JSON.stringify([data.meta, [...data.cards]]);
    run(data, [{ op: "moveCard", id: "a", state: "done" }, { op: "updateCard", id: "a", title: "New" }, { op: "deleteLabel", id: "bug" }]);
    expect(JSON.stringify([data.meta, [...data.cards]])).toBe(frozen);
  });

  it("applies a batch all or none: one op it cannot do refuses the rest", () => {
    const data = withCards("a");
    expect(() => run(data, [{ op: "updateCard", id: "a", title: "Changed" }, { op: "moveCard", id: "missing", state: "done" }])).toThrow(/ops\[1\] \(moveCard\): there is no card "missing"/);
    expect(data.cards.get("a")!.title).toBe("Card a");
  });

  it("answers with the same board, and no new revision, when nothing changed", () => {
    const data = withCards("a");
    const result = run(data, [{ op: "moveCard", id: "a", state: "backlog", at: "bottom" }, { op: "updateCard", id: "a", title: "Card a" }]);
    expect(result.data).toBe(data);
    expect(result.changed).toEqual([]);
  });

  it("counts revisions and stamps a changed card with the time it changed", () => {
    const data = withCards("a");
    const result = run(data, [{ op: "updateCard", id: "a", description: "More" }], T + 5000);
    expect(result.data.meta.revision).toBe(data.meta.revision + 1);
    expect(result.data.cards.get("a")!.updatedAt).toBe(T + 5000);
    expect(result.changed).toEqual(["a"]);
    expect(result.metaChanged).toBe(false);
  });

  describe("cards", () => {
    it("adds to the first not-started state, with labels, people and a state named by id or name", () => {
      let data = run(fresh(), [{ op: "addPerson", person: { id: "ann", name: "Ann Lee" } }]).data;
      const result = run(data, [
        { op: "addCard", card: { title: "One" } },
        { op: "addCard", card: { title: "Two", state: "in progress", labels: ["BUG", "feature"], assignees: ["ann lee"], due: "2026-06-10" } },
      ]);
      data = result.data;
      const [one, two] = result.created.map((id) => data.cards.get(id)!);
      expect(one.state).toBe("backlog");
      expect(two).toMatchObject({ state: "doing", labels: ["bug", "feature"], assignees: ["ann"], due: "2026-06-10", startedAt: T, shippedAt: null });
      expect(column(data, "doing")).toEqual([two.id]);
    });

    it("refuses a label, person or state that does not exist", () => {
      expect(() => run(fresh(), [{ op: "addCard", card: { title: "x", labels: ["nope"] } }])).toThrow(/no label "nope"/);
      expect(() => run(fresh(), [{ op: "addCard", card: { title: "x", assignees: ["Bob"] } }])).toThrow(/no person "Bob"/);
      expect(() => run(fresh(), [{ op: "addCard", card: { title: "x", state: "Limbo" } }])).toThrow(/no state "Limbo"/);
    });

    it("refuses an id that is taken", () => {
      expect(() => run(withCards("a"), [{ op: "addCard", card: { id: "a", title: "again" } }])).toThrow(/already a card "a"/);
    });

    it("lets two people change different things about one card: both land", () => {
      const base = withCards("a");
      // Each made against the same board, applied in the order they arrive.
      const rename: BoardOp[] = [{ op: "updateCard", id: "a", title: "Renamed" }];
      const move: BoardOp[] = [{ op: "moveCard", id: "a", state: "doing" }];
      const labels: BoardOp[] = [{ op: "updateCard", id: "a", addLabels: ["bug"] }];
      const labels2: BoardOp[] = [{ op: "updateCard", id: "a", addLabels: ["chore"] }];
      let data = base;
      for (const ops of [rename, move, labels, labels2]) data = applyOps(data, ops, context()).data;
      expect(data.cards.get("a")).toMatchObject({ title: "Renamed", state: "doing", labels: ["bug", "chore"] });
    });

    it("refuses an edit of text someone changed since it was read, and changes nothing", () => {
      let data = withCards("a");
      data = run(data, [{ op: "updateCard", id: "a", description: "Theirs", was: { description: "" } }]).data;
      const result = run(data, [{ op: "updateCard", id: "a", description: "Mine", was: { description: "" } }, { op: "moveCard", id: "a", state: "done" }]);
      expect(result.conflicts).toEqual([{ id: "a", field: "description", current: "Theirs" }]);
      expect(result.data).toBe(data);
      // Based on what is there now, it lands.
      expect(run(data, [{ op: "updateCard", id: "a", description: "Mine", was: { description: "Theirs" } }]).data.cards.get("a")!.description).toBe("Mine");
      // Without a base, the later write wins.
      expect(run(data, [{ op: "updateCard", id: "a", description: "Agent" }]).data.cards.get("a")!.description).toBe("Agent");
    });

    it("replaces, adds to and takes from labels and assignees", () => {
      let data = run(withCards("a"), [{ op: "addPerson", person: { id: "p1", name: "Ann" } }, { op: "addPerson", person: { id: "p2", name: "Bo" } }]).data;
      data = run(data, [{ op: "updateCard", id: "a", labels: ["bug", "feature"], assignees: ["p1", "p2"] }]).data;
      data = run(data, [{ op: "updateCard", id: "a", removeLabels: ["bug"], addLabels: ["chore", "chore"], removeAssignees: ["Ann"] }]).data;
      expect(data.cards.get("a")).toMatchObject({ labels: ["feature", "chore"], assignees: ["p2"] });
    });

    it("places a card before or after another, at an index, at the top or bottom, falling back to the bottom", () => {
      expect(place(["a", "b", "c"], "x", { before: "b" })).toEqual(["a", "x", "b", "c"]);
      expect(place(["a", "b", "c"], "x", { after: "b" })).toEqual(["a", "b", "x", "c"]);
      expect(place(["a", "b", "c"], "x", { at: "top" })).toEqual(["x", "a", "b", "c"]);
      expect(place(["a", "b", "c"], "x", { index: 1 })).toEqual(["a", "x", "b", "c"]);
      expect(place(["a", "b", "c"], "x", { index: 99 })).toEqual(["a", "b", "c", "x"]);
      expect(place(["a", "b", "c"], "x", { before: "gone" })).toEqual(["a", "b", "c", "x"]);
      expect(place(["a", "b", "c"], "x", { before: "gone", at: "top" })).toEqual(["x", "a", "b", "c"]);
      expect(place(["a", "x", "b"], "x", { after: "b" })).toEqual(["a", "b", "x"]);
    });

    it("moves within and between columns, recording a transition only between", () => {
      let data = withCards("a", "b", "c");
      data = run(data, [{ op: "moveCard", id: "c", at: "top" }]).data;
      expect(column(data, "backlog")).toEqual(["c", "a", "b"]);
      expect(data.cards.get("c")!.history).toHaveLength(1);
      data = run(data, [{ op: "moveCard", id: "a", state: "Review", before: "nothing" }], T + 10).data;
      expect(column(data, "backlog")).toEqual(["c", "b"]);
      expect(column(data, "review")).toEqual(["a"]);
      expect(data.cards.get("a")!.history.at(-1)).toEqual({ at: T + 10, state: "review", cat: "doing" });
    });

    it("archives off the board, refuses to move an archived card, and restores it", () => {
      let data = run(withCards("a"), [{ op: "archiveCard", id: "a" }], T + 1).data;
      expect(column(data, "backlog")).toEqual([]);
      expect(data.cards.get("a")).toMatchObject({ archived: true });
      expect(data.cards.get("a")!.history.at(-1)).toMatchObject({ archived: true, state: "backlog" });
      expect(() => run(data, [{ op: "moveCard", id: "a", state: "done" }])).toThrow(/archived. Restore it first/);
      expect(run(data, [{ op: "archiveCard", id: "a" }]).data).toBe(data);
      data = run(data, [{ op: "restoreCard", id: "a", state: "doing" }], T + 2).data;
      expect(data.cards.get("a")).toMatchObject({ archived: false, state: "doing", startedAt: T + 2 });
      expect(column(data, "doing")).toEqual(["a"]);
      expect(() => run(data, [{ op: "restoreCard", id: "a" }])).toThrow(/not archived/);
    });

    it("restores a card whose state was deleted to the first not-started state", () => {
      let data = run(withCards("a"), [{ op: "moveCard", id: "a", state: "review" }, { op: "archiveCard", id: "a" }]).data;
      data = run(data, [{ op: "deleteState", id: "review" }]).data;
      data = run(data, [{ op: "restoreCard", id: "a" }]).data;
      expect(data.cards.get("a")!.state).toBe("backlog");
    });

    it("deletes a card from the board and the store", () => {
      const result = run(withCards("a", "b"), [{ op: "deleteCard", id: "a" }]);
      expect(result.removed).toEqual(["a"]);
      expect(result.data.cards.has("a")).toBe(false);
      expect(column(result.data, "backlog")).toEqual(["b"]);
    });

    it("forgets a card made and deleted in the same batch", () => {
      const result = run(fresh(), [{ op: "addCard", card: { id: "t", title: "temp" } }, { op: "deleteCard", id: "t" }]);
      expect(result.removed).toEqual([]);
      expect(result.changed).toEqual([]);
    });

    it("refuses a card past the limit", () => {
      let data = fresh();
      for (let at = 0; at < LIMITS.cards; at += LIMITS.ops) {
        data = run(data, Array.from({ length: Math.min(LIMITS.ops, LIMITS.cards - at) }, (_, i) => ({ op: "addCard", card: { title: `c${at + i}` } }))).data;
      }
      expect(data.cards.size).toBe(LIMITS.cards);
      expect(() => run(data, [{ op: "addCard", card: { title: "one more" } }])).toThrow(/Delete some archived cards/);
    });
  });

  describe("states", () => {
    it("adds, renames, limits and reorders states, refusing a name already taken", () => {
      let data = run(fresh(), [{ op: "addState", state: { id: "qa", name: "QA", category: "doing", wipLimit: 3 }, index: 3 }]).data;
      expect(data.meta.states.map((s) => s.id)).toEqual(["backlog", "todo", "doing", "qa", "review", "done"]);
      expect(data.meta.order.qa).toEqual([]);
      data = run(data, [{ op: "updateState", id: "qa", name: "Testing", wipLimit: null }, { op: "moveState", id: "qa", index: 0 }]).data;
      expect(data.meta.states[0]).toEqual({ id: "qa", name: "Testing", category: "doing", wipLimit: null });
      expect(() => run(data, [{ op: "updateState", id: "qa", name: "done" }])).toThrow(/already a state named "done"/);
      expect(() => run(data, [{ op: "addState", state: { name: "BACKLOG", category: "todo" } }])).toThrow(/already a state/);
    });

    it("refuses more than the limit", () => {
      const ops = Array.from({ length: LIMITS.states - 5 + 1 }, (_, i) => ({ op: "addState", state: { name: `S${i}`, category: "doing" } }));
      expect(() => run(fresh(), ops)).toThrow(/at most 20 states/);
    });

    it("asks where a deleted state's cards go, and remembers its name and meaning", () => {
      const data = run(withCards("a"), [{ op: "moveCard", id: "a", state: "review" }]).data;
      expect(() => run(data, [{ op: "deleteState", id: "review" }])).toThrow(/holds 1 card; say which state/);
      expect(() => run(data, [{ op: "deleteState", id: "review", moveTo: "review" }])).toThrow(/state being deleted/);
      const after = run(data, [{ op: "deleteState", id: "review", moveTo: "Done" }], T + 9).data;
      expect(after.meta.retired).toEqual([{ id: "review", name: "Review", category: "doing" }]);
      expect(after.meta.order.review).toBeUndefined();
      expect(after.cards.get("a")).toMatchObject({ state: "done", shippedAt: T + 9 });
      // The id is never reused, so old history keeps meaning the old state.
      expect(() => run(after, [{ op: "addState", state: { id: "review", name: "Review again", category: "doing" } }])).toThrow(/id "review" is taken/);
    });

    it("keeps at least one state", () => {
      let data = fresh();
      for (const id of ["backlog", "todo", "doing", "review"]) data = run(data, [{ op: "deleteState", id }]).data;
      expect(() => run(data, [{ op: "deleteState", id: "done" }])).toThrow(/at least one state/);
    });

    it("records a change of meaning for the cards in the state, and not for archived ones", () => {
      let data = withCards("a", "b");
      data = run(data, [{ op: "moveCard", id: "a", state: "review" }, { op: "moveCard", id: "b", state: "review" }, { op: "archiveCard", id: "b" }]).data;
      const result = run(data, [{ op: "updateState", id: "review", category: "done" }], T + 50);
      expect(result.changed.toSorted()).toEqual(["a"]);
      expect(result.data.cards.get("a")!.history.at(-1)).toEqual({ at: T + 50, state: "review", cat: "done" });
      expect(result.data.cards.get("b")!.shippedAt).toBeNull();
    });
  });

  describe("labels and people", () => {
    it("finds the state, label or person an op is about by its name too", () => {
      let data = run(withCards("a"), [{ op: "addPerson", person: { id: "ann", name: "Ann Lee" } }, { op: "updateCard", id: "a", labels: ["bug"], assignees: ["ann"] }]).data;
      data = run(data, [
        { op: "updateState", id: "in progress", wipLimit: 2 },
        { op: "moveState", id: "Review", index: 0 },
        { op: "deleteState", id: "TO DO", moveTo: "Backlog" },
        { op: "updateLabel", id: "Feature", color: "green" },
        { op: "deleteLabel", id: "Bug" },
        { op: "updatePerson", id: "ann lee", name: "Ann Li" },
      ]).data;
      expect(data.meta.states.map((s) => [s.name, s.wipLimit])).toEqual([["Review", null], ["Backlog", null], ["In progress", 2], ["Done", null]]);
      expect(data.meta.labels.find((l) => l.id === "feature")!.color).toBe("green");
      expect(data.cards.get("a")!.labels).toEqual([]);
      data = run(data, [{ op: "removePerson", id: "Ann Li" }]).data;
      expect(data.cards.get("a")!.assignees).toEqual([]);
      expect(() => run(data, [{ op: "deleteLabel", id: "Nope" }])).toThrow(/there is no label "Nope"/);
    });

    it("deleting a label takes it off every card", () => {
      let data = run(withCards("a", "b"), [{ op: "updateCard", id: "a", labels: ["bug", "chore"] }, { op: "updateCard", id: "b", labels: ["bug"] }, { op: "archiveCard", id: "b" }]).data;
      const result = run(data, [{ op: "deleteLabel", id: "bug" }]);
      data = result.data;
      expect(data.meta.labels.map((l) => l.id)).toEqual(["feature", "chore"]);
      expect(data.cards.get("a")!.labels).toEqual(["chore"]);
      expect(data.cards.get("b")!.labels).toEqual([]);
      expect(result.changed.toSorted()).toEqual(["a", "b"]);
    });

    it("renames and recolours a label, refusing a name already taken", () => {
      const data = run(fresh(), [{ op: "updateLabel", id: "bug", name: "Defect", color: "orange" }]).data;
      expect(data.meta.labels[0]).toEqual({ id: "bug", name: "Defect", color: "orange" });
      expect(() => run(data, [{ op: "addLabel", label: { name: "defect", color: "red" } }])).toThrow(/already a label/);
    });

    it("removing a person unassigns them", () => {
      let data = run(withCards("a"), [{ op: "addPerson", person: { id: "p", name: "Pat" } }, { op: "updateCard", id: "a", assignees: ["p"] }]).data;
      data = run(data, [{ op: "removePerson", id: "p" }]).data;
      expect(data.meta.people).toEqual([]);
      expect(data.cards.get("a")!.assignees).toEqual([]);
    });

    it("refuses a second person of the same name, and more labels and people than the limits", () => {
      const data = run(fresh(), [{ op: "addPerson", person: { name: "Sam" } }]).data;
      expect(() => run(data, [{ op: "addPerson", person: { name: " sam " } }])).toThrow(/already a person named "sam"/);
      expect(() => run(fresh(), Array.from({ length: LIMITS.labels - 2 }, (_, i) => ({ op: "addLabel", label: { name: `L${i}`, color: "gray" } })))).toThrow(/at most 50 labels/);
      expect(() => run(fresh(), Array.from({ length: LIMITS.people + 1 }, (_, i) => ({ op: "addPerson", person: { name: `P${i}` } })))).toThrow(/at most 100 people/);
    });
  });
});

describe("reading", () => {
  it("filters by state, label, person, text and archive", () => {
    const data = run(withCards("a", "b"), [
      { op: "addPerson", person: { id: "p", name: "Pat" } },
      { op: "updateCard", id: "a", labels: ["bug"], assignees: ["p"], description: "Login fails on Safari" },
      { op: "archiveCard", id: "b" },
    ]).data;
    const a = data.cards.get("a")!;
    const b = data.cards.get("b")!;
    expect(matches(data.meta, a, { label: "Bug", assignee: "pat", text: "safari", state: "Backlog" })).toBe(true);
    expect(matches(data.meta, a, { label: "feature" })).toBe(false);
    expect(matches(data.meta, a, { label: "no such label" })).toBe(false);
    expect(matches(data.meta, b, {})).toBe(false);
    expect(matches(data.meta, b, { archived: true })).toBe(true);
    expect(matches(data.meta, a, { archived: "all" })).toBe(true);
  });

  it("finds the history entry in effect at a time", () => {
    const history = [{ at: 10, state: "a", cat: "todo" as const }, { at: 20, state: "b", cat: "doing" as const }];
    expect(entryAt(history, 5)).toBeNull();
    expect(entryAt(history, 10)!.state).toBe("a");
    expect(entryAt(history, 19)!.state).toBe("a");
    expect(entryAt(history, 25)!.state).toBe("b");
  });
});
