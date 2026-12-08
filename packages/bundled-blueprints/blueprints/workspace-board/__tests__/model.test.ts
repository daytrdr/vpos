// @vitest-environment node
import { describe, expect, it } from "vitest";
import { BoardError, LIMITS, STALE, applyOps, entryAt, matches, parseOps, place, starterMeta, wipLimitOf } from "../files/lib/model.ts";
import type { BoardData, BoardOp } from "../files/lib/protocol.ts";
import { L, S } from "./starter.ts";

const T = Date.UTC(2026, 5, 1, 9);

function fresh(): BoardData {
  return { meta: starterMeta(), cards: new Map() };
}

/** Apply `ops` as the server would: checked, then applied. */
function run(data: BoardData, ops: unknown[], now = T) {
  return applyOps(data, parseOps(ops), { now });
}

/** A new board with `count` cards in Backlog: `card-1`, `card-2` and so on, titled "Card 1", "Card 2". */
function withCards(count: number): BoardData {
  return run(fresh(), Array.from({ length: count }, (_, i) => ({ op: "addCard", card: { title: `Card ${i + 1}` } }))).data;
}

const column = (data: BoardData, state: string) => data.meta.order[state];

describe("parseOps", () => {
  it.each<[string, unknown, RegExp]>([
    ["a batch that is not a list", { op: "addCard" }, /Expected a list/],
    ["an unknown op", [{ op: "explode" }], /ops\[0\]: unknown op "explode"/],
    ["an op without a name", [{ id: "card-1" }], /expected an object with an "op"/],
    ["a field the op does not take", [{ op: "archiveCard", id: "card-1", force: true }], /unknown field "force"/],
    ["a misspelt card field", [{ op: "addCard", card: { titel: "x" } }], /unknown field "titel"/],
    ["an empty title", [{ op: "addCard", card: { title: "   " } }], /title: must not be empty/],
    ["a title that is too long", [{ op: "addCard", card: { title: "x".repeat(301) } }], /longer than 300/],
    ["a description that is too long", [{ op: "updateCard", id: "card-1", description: "x".repeat(10_001) }], /longer than 10,000/],
    ["a card named by anything but its id", [{ op: "deleteCard", id: "../meta" }], /expected a card id such as "card-12"/],
    ["a card named by a title", [{ op: "moveCard", id: "Fix the login", state: "Done" }], /expected a card id/],
    ["a card named by another kind's id", [{ op: "archiveCard", id: "state-1" }], /expected a card id/],
    ["a numeric id", [{ op: "deleteCard", id: 7 }], /expected a card id/],
    ["an impossible date", [{ op: "updateCard", id: "card-1", due: "2026-02-30" }], /YYYY-MM-DD/],
    ["a date with a time", [{ op: "updateCard", id: "card-1", due: "2026-02-03T10:00" }], /YYYY-MM-DD/],
    ["a colour off the palette", [{ op: "addLabel", label: { name: "x", color: "#ff0000" } }], /palette's colours/],
    ["a CSS injection as a colour", [{ op: "updateLabel", id: L.bug, color: "red;background:url(x)" }], /palette's colours/],
    ["a WIP limit of zero", [{ op: "updateState", id: S.doing, wipLimit: 0 }], /from 1 to 999/],
    ["a fractional WIP limit", [{ op: "updateState", id: S.doing, wipLimit: 2.5 }], /from 1 to 999/],
    ["an unknown category", [{ op: "updateState", id: S.doing, category: "blocked" }], /"todo", "doing" or "done"/],
    ["an index, which a position no longer takes", [{ op: "moveState", id: S.doing, index: 0 }], /unknown field "index"/],
    ["a card position by index", [{ op: "moveCard", id: "card-1", index: 0 }], /unknown field "index"/],
    ["two places at once", [{ op: "moveCard", id: "card-1", before: "card-1", at: "top" }], /one of before, after and at, not before and at/],
    ["a bad position", [{ op: "moveCard", id: "card-1", at: "middle" }], /"top" or "bottom"/],
    ["a state's place said as a card's", [{ op: "moveState", id: S.doing, at: "top" }], /"first" or "last"/],
    ["too many labels on a card", [{ op: "addCard", card: { title: "x", labels: Array(21).fill("Bug") } }], /at most 20/],
    ["a name used as a reference that is too long", [{ op: "moveCard", id: "card-1", state: "x".repeat(61) }], /at most 60/],
    ["an op that is not an object", ["addCard"], /expected an object/],
    ["an as name that is not a word", [{ op: "addCard", card: { title: "x" }, as: "a b" }], /\.as: expected 1 to 40 letters/],
  ])("refuses %s", (_name, input, message) => {
    expect(() => parseOps(input)).toThrow(BoardError);
    expect(() => parseOps(input)).toThrow(message);
  });

  it("refuses a batch longer than the limit", () => {
    expect(() => parseOps(Array.from({ length: LIMITS.ops + 1 }, () => ({ op: "deleteCard", id: "card-1" })))).toThrow(/at most 200/);
  });

  it("names the op that is wrong, and refuses the whole batch for it", () => {
    expect(() => parseOps([{ op: "deleteCard", id: "card-1" }, { op: "deleteCard", id: "card-2" }, { op: "nope" }])).toThrow(/^ops\[2\]/);
  });

  it("trims names and keeps only the fields it knows", () => {
    expect(parseOps([{ op: "addCard", card: { title: "  Ship it  ", due: null }, at: "top" }])).toEqual([{ op: "addCard", card: { title: "Ship it", due: null }, at: "top" }]);
  });
});

describe("applyOps", () => {
  it("never changes the board it is given", () => {
    const data = withCards(1);
    const frozen = JSON.stringify([data.meta, [...data.cards]]);
    run(data, [{ op: "moveCard", id: "card-1", state: S.done }, { op: "updateCard", id: "card-1", title: "New" }, { op: "deleteLabel", id: L.bug }]);
    expect(JSON.stringify([data.meta, [...data.cards]])).toBe(frozen);
  });

  it("applies a batch all or none: one op it cannot do refuses the rest", () => {
    const data = withCards(1);
    expect(() => run(data, [{ op: "updateCard", id: "card-1", title: "Changed" }, { op: "moveCard", id: "card-9", state: S.done }])).toThrow(/ops\[1\] \(moveCard\): there is no card "card-9"/);
    expect(data.cards.get("card-1")!.title).toBe("Card 1");
  });

  it("answers with the same board, and no new revision, when nothing changed", () => {
    const data = withCards(1);
    const result = run(data, [{ op: "moveCard", id: "card-1", state: S.backlog, at: "bottom" }, { op: "updateCard", id: "card-1", title: "Card 1" }]);
    expect(result.data).toBe(data);
    expect(result.changed).toEqual([]);
  });

  it("counts revisions and stamps a changed card with the time it changed", () => {
    const data = withCards(1);
    const result = run(data, [{ op: "updateCard", id: "card-1", description: "More" }], T + 5000);
    expect(result.data.meta.revision).toBe(data.meta.revision + 1);
    expect(result.data.cards.get("card-1")!.updatedAt).toBe(T + 5000);
    expect(result.changed).toEqual(["card-1"]);
    expect(result.metaChanged).toBe(false);
  });

  describe("cards", () => {
    it("adds to the first not-started state, with labels, people and a state named by id or name", () => {
      let data = run(fresh(), [{ op: "addPerson", person: { name: "Ann Lee" } }]).data;
      const result = run(data, [
        { op: "addCard", card: { title: "One" } },
        { op: "addCard", card: { title: "Two", state: "in progress", labels: ["BUG", L.feature], assignees: ["ann lee"], due: "2026-06-10" } },
      ]);
      data = result.data;
      expect(result.created).toEqual(["card-1", "card-2"]);
      const [one, two] = result.created.map((id) => data.cards.get(id)!);
      expect(one.state).toBe(S.backlog);
      expect(two).toMatchObject({ state: S.doing, labels: [L.bug, L.feature], assignees: ["person-1"], due: "2026-06-10", startedAt: T, shippedAt: null });
      expect(column(data, S.doing)).toEqual([two.id]);
    });

    it("refuses a label, person or state that does not exist", () => {
      expect(() => run(fresh(), [{ op: "addCard", card: { title: "x", labels: ["nope"] } }])).toThrow(/no label "nope"/);
      expect(() => run(fresh(), [{ op: "addCard", card: { title: "x", assignees: ["Bob"] } }])).toThrow(/no person "Bob"/);
      expect(() => run(fresh(), [{ op: "addCard", card: { title: "x", state: "Limbo" } }])).toThrow(/no state "Limbo"/);
    });

    it("lets two people change different things about one card: both land", () => {
      const base = withCards(1);
      // Each made against the same board, applied in the order they arrive.
      const rename: BoardOp[] = [{ op: "updateCard", id: "card-1", title: "Renamed" }];
      const move: BoardOp[] = [{ op: "moveCard", id: "card-1", state: S.doing }];
      const labels: BoardOp[] = [{ op: "updateCard", id: "card-1", addLabels: [L.bug] }];
      const labels2: BoardOp[] = [{ op: "updateCard", id: "card-1", addLabels: [L.chore] }];
      let data = base;
      for (const ops of [rename, move, labels, labels2]) data = applyOps(data, ops, { now: T }).data;
      expect(data.cards.get("card-1")).toMatchObject({ title: "Renamed", state: S.doing, labels: [L.bug, L.chore] });
    });

    it("refuses an edit of text someone changed since it was read, and changes nothing", () => {
      let data = withCards(1);
      data = run(data, [{ op: "updateCard", id: "card-1", description: "Theirs", was: { description: "" } }]).data;
      const result = run(data, [{ op: "updateCard", id: "card-1", description: "Mine", was: { description: "" } }, { op: "moveCard", id: "card-1", state: S.done }]);
      expect(result.conflicts).toEqual([{ id: "card-1", field: "description", current: "Theirs" }]);
      expect(result.data).toBe(data);
      // Based on what is there now, it lands.
      expect(run(data, [{ op: "updateCard", id: "card-1", description: "Mine", was: { description: "Theirs" } }]).data.cards.get("card-1")!.description).toBe("Mine");
      // Without a base, the later write wins.
      expect(run(data, [{ op: "updateCard", id: "card-1", description: "Agent" }]).data.cards.get("card-1")!.description).toBe("Agent");
    });

    it("replaces, adds to and takes from labels and assignees", () => {
      let data = run(withCards(1), [{ op: "addPerson", person: { name: "Ann" } }, { op: "addPerson", person: { name: "Bo" } }]).data;
      data = run(data, [{ op: "updateCard", id: "card-1", labels: [L.bug, L.feature], assignees: ["person-1", "person-2"] }]).data;
      data = run(data, [{ op: "updateCard", id: "card-1", removeLabels: [L.bug], addLabels: [L.chore, L.chore], removeAssignees: ["Ann"] }]).data;
      expect(data.cards.get("card-1")).toMatchObject({ labels: [L.feature, L.chore], assignees: ["person-2"] });
    });

    it("places a card right before or after another, or at the top or bottom, and nowhere when its anchor is not there", () => {
      expect(place(["a", "b", "c"], "x", { before: "b" })).toEqual(["a", "x", "b", "c"]);
      expect(place(["a", "b", "c"], "x", { after: "b" })).toEqual(["a", "b", "x", "c"]);
      expect(place(["a", "b", "c"], "x", { at: "top" })).toEqual(["x", "a", "b", "c"]);
      expect(place(["a", "b", "c"], "x", {})).toEqual(["a", "b", "c", "x"]);
      expect(place(["a", "x", "b"], "x", { after: "b" })).toEqual(["a", "b", "x"]);
      // No fallback: the place asked for is not there.
      expect(place(["a", "b", "c"], "x", { before: "gone" })).toBeNull();
    });

    it("refuses a move whose neighbour is no longer in the column it names as stale, changing nothing (regression)", () => {
      // Alpha (card-1) was dropped below Charlie (card-3) in Backlog while someone moved Charlie to Done.
      const data = run(withCards(3), [{ op: "moveCard", id: "card-3", state: S.done }]).data;
      expect(() => run(data, [{ op: "moveCard", id: "card-1", state: S.backlog, after: "card-3" }])).toThrow(new BoardError(`ops[0] (moveCard): ${STALE} the card "Card 3" is no longer in Backlog. Nothing was changed.`));
      // Named by a neighbour that was deleted, it says so.
      const deleted = run(data, [{ op: "deleteCard", id: "card-3" }]).data;
      expect(() => run(deleted, [{ op: "moveCard", id: "card-1", state: S.backlog, before: "card-3" }])).toThrow(/the board changed: card "card-3" is no longer in Backlog \(it was deleted\)/);
      // Its own column, when the move names none: a card someone else moved is not followed there.
      const moved = run(withCards(3), [{ op: "moveCard", id: "card-1", state: S.todo, at: "top" }]).data;
      expect(() => run(moved, [{ op: "moveCard", id: "card-1", after: "card-3" }])).toThrow(/the board changed: the card "Card 3" is no longer in To do/);
      // Saying its column, it goes exactly where it was dropped.
      expect(run(moved, [{ op: "moveCard", id: "card-1", state: S.backlog, after: "card-3" }]).data.meta.order[S.backlog]).toEqual(["card-2", "card-3", "card-1"]);
      expect(() => run(moved, [{ op: "moveCard", id: "card-1", state: S.backlog, after: "card-1" }])).toThrow(/next to itself/);
      // An add next to a card that has gone is stale too.
      expect(() => run(data, [{ op: "addCard", card: { title: "x", state: S.backlog }, after: "card-3" }])).toThrow(/the board changed/);
    });

    it("moves within and between columns, recording a transition only between", () => {
      let data = withCards(3);
      data = run(data, [{ op: "moveCard", id: "card-3", at: "top" }]).data;
      expect(column(data, S.backlog)).toEqual(["card-3", "card-1", "card-2"]);
      expect(data.cards.get("card-3")!.history).toHaveLength(1);
      data = run(data, [{ op: "moveCard", id: "card-1", state: "Review", at: "top" }], T + 10).data;
      expect(column(data, S.backlog)).toEqual(["card-3", "card-2"]);
      expect(column(data, S.review)).toEqual(["card-1"]);
      expect(data.cards.get("card-1")!.history.at(-1)).toEqual({ at: T + 10, state: S.review, cat: "doing" });
    });

    it("archives off the board, refuses to move an archived card, and restores it", () => {
      let data = run(withCards(1), [{ op: "archiveCard", id: "card-1" }], T + 1).data;
      expect(column(data, S.backlog)).toEqual([]);
      expect(data.cards.get("card-1")).toMatchObject({ archived: true });
      expect(data.cards.get("card-1")!.history.at(-1)).toMatchObject({ archived: true, state: S.backlog });
      expect(() => run(data, [{ op: "moveCard", id: "card-1", state: S.done }])).toThrow(/archived. Restore it first/);
      expect(run(data, [{ op: "archiveCard", id: "card-1" }]).data).toBe(data);
      data = run(data, [{ op: "restoreCard", id: "card-1", state: S.doing }], T + 2).data;
      expect(data.cards.get("card-1")).toMatchObject({ archived: false, state: S.doing, startedAt: T + 2 });
      expect(column(data, S.doing)).toEqual(["card-1"]);
      expect(() => run(data, [{ op: "restoreCard", id: "card-1" }])).toThrow(/not archived/);
    });

    it("restores a card whose state was deleted to the first not-started state", () => {
      let data = run(withCards(1), [{ op: "moveCard", id: "card-1", state: S.review }, { op: "archiveCard", id: "card-1" }]).data;
      data = run(data, [{ op: "deleteState", id: S.review }]).data;
      data = run(data, [{ op: "restoreCard", id: "card-1" }]).data;
      expect(data.cards.get("card-1")!.state).toBe(S.backlog);
    });

    it("deletes a card from the board and the store", () => {
      const result = run(withCards(2), [{ op: "deleteCard", id: "card-1" }]);
      expect(result.removed).toEqual(["card-1"]);
      expect(result.data.cards.has("card-1")).toBe(false);
      expect(column(result.data, S.backlog)).toEqual(["card-2"]);
    });

    it("forgets a card made and deleted in the same batch, but not the id it gave it", () => {
      const result = run(fresh(), [{ op: "addCard", card: { title: "temp" }, as: "t" }, { op: "deleteCard", id: "$t" }]);
      expect(result.removed).toEqual([]);
      expect(result.changed).toEqual([]);
      expect(result.data.cards.size).toBe(0);
      expect(run(result.data, [{ op: "addCard", card: { title: "next" } }]).created).toEqual(["card-2"]);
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
      const added = run(fresh(), [{ op: "addState", state: { name: "QA", category: "doing", wipLimit: 3 }, before: S.review }]);
      expect(added.created).toEqual(["state-6"]);
      let data = added.data;
      expect(data.meta.states.map((s) => s.id)).toEqual([S.backlog, S.todo, S.doing, "state-6", S.review, S.done]);
      expect(data.meta.order["state-6"]).toEqual([]);
      data = run(data, [{ op: "updateState", id: "state-6", name: "Testing", wipLimit: null }, { op: "moveState", id: "Testing", at: "first" }]).data;
      expect(data.meta.states[0]).toEqual({ id: "state-6", name: "Testing", category: "doing", wipLimit: null });
      expect(() => run(data, [{ op: "updateState", id: "state-6", name: "done" }])).toThrow(/already a state named "done"/);
      expect(() => run(data, [{ op: "addState", state: { name: "BACKLOG", category: "todo" } }])).toThrow(/already a state/);
    });

    it("moves a state next to the one named, and refuses as stale a move next to one deleted meanwhile (regression)", () => {
      let data = fresh();
      // Dropped between Review and Done; added last with nothing said.
      data = run(data, [{ op: "moveState", id: S.backlog, after: S.review }, { op: "addState", state: { name: "Later", category: "todo" } }]).data;
      expect(data.meta.states.map((s) => s.name)).toEqual(["To do", "In progress", "Review", "Backlog", "Done", "Later"]);
      data = run(data, [{ op: "moveState", id: "Later", before: "To do" }, { op: "moveState", id: S.done, at: "last" }]).data;
      expect(data.meta.states.map((s) => s.name)).toEqual(["Later", "To do", "In progress", "Review", "Backlog", "Done"]);
      // A column deleted before the drop lands does not shift where it goes: it is refused.
      const without = run(data, [{ op: "deleteState", id: S.doing }]).data;
      expect(() => run(without, [{ op: "moveState", id: S.backlog, after: S.doing }])).toThrow(/ops\[0\] \(moveState\): the board changed: state "state-3" was deleted, so it is not beside it any more\. Nothing was changed\./);
      expect(() => run(without, [{ op: "moveState", id: S.backlog, after: "Nowhere" }])).toThrow(/there is no state "Nowhere"/);
      expect(() => run(without, [{ op: "moveState", id: S.backlog, after: S.backlog }])).toThrow(/next to itself/);
    });

    it("refuses more than the limit", () => {
      const ops = Array.from({ length: LIMITS.states - 5 + 1 }, (_, i) => ({ op: "addState", state: { name: `S${i}`, category: "doing" } }));
      expect(() => run(fresh(), ops)).toThrow(/at most 20 states/);
    });

    it("asks where a deleted state's cards go, and remembers its name and meaning", () => {
      const data = run(withCards(1), [{ op: "moveCard", id: "card-1", state: S.review }]).data;
      expect(() => run(data, [{ op: "deleteState", id: S.review }])).toThrow(/holds 1 card; say which state/);
      expect(() => run(data, [{ op: "deleteState", id: S.review, moveTo: S.review }])).toThrow(/state being deleted/);
      const after = run(data, [{ op: "deleteState", id: S.review, moveTo: "Done" }], T + 9).data;
      expect(after.meta.retired).toEqual([{ id: S.review, name: "Review", category: "doing" }]);
      expect(after.meta.order[S.review]).toBeUndefined();
      expect(after.cards.get("card-1")).toMatchObject({ state: S.done, shippedAt: T + 9 });
      // The id is never given again, so old history keeps meaning the old state, and never names another.
      const again = run(after, [{ op: "addState", state: { name: "Review", category: "doing" } }]);
      expect(again.created).toEqual(["state-6"]);
      expect(() => run(again.data, [{ op: "moveCard", id: "card-1", state: S.review }])).toThrow(/state "state-4" was deleted/);
    });

    it("keeps at least one state", () => {
      let data = fresh();
      for (const id of [S.backlog, S.todo, S.doing, S.review]) data = run(data, [{ op: "deleteState", id }]).data;
      expect(() => run(data, [{ op: "deleteState", id: S.done }])).toThrow(/at least one state/);
    });

    it("records a change of meaning for the cards in the state, and not for archived ones", () => {
      let data = withCards(2);
      data = run(data, [{ op: "moveCard", id: "card-1", state: S.review }, { op: "moveCard", id: "card-2", state: S.review }, { op: "archiveCard", id: "card-2" }]).data;
      const result = run(data, [{ op: "updateState", id: S.review, category: "done" }], T + 50);
      expect(result.changed.toSorted()).toEqual(["card-1"]);
      expect(result.data.cards.get("card-1")!.history.at(-1)).toEqual({ at: T + 50, state: S.review, cat: "done" });
      expect(result.data.cards.get("card-2")!.shippedAt).toBeNull();
    });
  });

  describe("labels and people", () => {
    it("finds the state, label or person an op is about by its name too", () => {
      let data = run(withCards(1), [{ op: "addPerson", person: { name: "Ann Lee" }, as: "ann" }, { op: "updateCard", id: "card-1", labels: [L.bug], assignees: ["$ann"] }]).data;
      data = run(data, [
        { op: "updateState", id: "in progress", wipLimit: 2 },
        { op: "moveState", id: "Review", at: "first" },
        { op: "deleteState", id: "TO DO", moveTo: "Backlog" },
        { op: "updateLabel", id: "Feature", color: "green" },
        { op: "deleteLabel", id: "Bug" },
        { op: "updatePerson", id: "ann lee", name: "Ann Li" },
      ]).data;
      expect(data.meta.states.map((s) => [s.name, s.wipLimit])).toEqual([["Review", null], ["Backlog", null], ["In progress", 2], ["Done", null]]);
      expect(data.meta.labels.find((l) => l.id === L.feature)!.color).toBe("green");
      expect(data.cards.get("card-1")!.labels).toEqual([]);
      data = run(data, [{ op: "removePerson", id: "Ann Li" }]).data;
      expect(data.cards.get("card-1")!.assignees).toEqual([]);
      expect(() => run(data, [{ op: "deleteLabel", id: "Nope" }])).toThrow(/there is no label "Nope"/);
    });

    it("deleting a label takes it off every card", () => {
      let data = run(withCards(2), [{ op: "updateCard", id: "card-1", labels: [L.bug, L.chore] }, { op: "updateCard", id: "card-2", labels: [L.bug] }, { op: "archiveCard", id: "card-2" }]).data;
      const result = run(data, [{ op: "deleteLabel", id: L.bug }]);
      data = result.data;
      expect(data.meta.labels.map((l) => l.id)).toEqual([L.feature, L.chore]);
      expect(data.cards.get("card-1")!.labels).toEqual([L.chore]);
      expect(data.cards.get("card-2")!.labels).toEqual([]);
      expect(result.changed.toSorted()).toEqual(["card-1", "card-2"]);
    });

    it("renames and recolours a label, refusing a name already taken", () => {
      const data = run(fresh(), [{ op: "updateLabel", id: L.bug, name: "Defect", color: "orange" }]).data;
      expect(data.meta.labels[0]).toEqual({ id: L.bug, name: "Defect", color: "orange" });
      expect(() => run(data, [{ op: "addLabel", label: { name: "defect", color: "red" } }])).toThrow(/already a label/);
    });

    it("removing a person unassigns them", () => {
      let data = run(withCards(1), [{ op: "addPerson", person: { name: "Pat" } }, { op: "updateCard", id: "card-1", assignees: ["Pat"] }]).data;
      data = run(data, [{ op: "removePerson", id: "person-1" }]).data;
      expect(data.meta.people).toEqual([]);
      expect(data.cards.get("card-1")!.assignees).toEqual([]);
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
    const data = run(withCards(2), [
      { op: "addPerson", person: { name: "Pat" } },
      { op: "updateCard", id: "card-1", labels: [L.bug], assignees: ["Pat"], description: "Login fails on Safari" },
      { op: "archiveCard", id: "card-2" },
    ]).data;
    const a = data.cards.get("card-1")!;
    const b = data.cards.get("card-2")!;
    expect(matches(data.meta, a, { label: "Bug", assignee: "pat", text: "safari", state: "Backlog" })).toBe(true);
    expect(matches(data.meta, a, { label: L.bug, assignee: "person-1", state: S.backlog })).toBe(true);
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

/* ── Regression tests for the second review (each fails on 1a85349a) ─────── */

describe("identity", () => {
  it.each([
    ["a card", { op: "addCard", card: { id: "a", title: "x" } }, /card\.id: ids are given by the board/],
    ["a state", { op: "addState", state: { id: "qa", name: "QA", category: "doing" } }, /state\.id: ids are given by the board/],
    ["a label", { op: "addLabel", label: { id: "urgent", name: "Urgent", color: "red" } }, /label\.id: ids are given by the board/],
    ["a person", { op: "addPerson", person: { id: "ann", name: "Ann" } }, /person\.id: ids are given by the board/],
  ])("takes no id for %s from a caller", (_kind, op, message) => {
    expect(() => parseOps([op])).toThrow(message);
  });

  it("gives every id from a count kept with the board, never twice, even after what had it is deleted", () => {
    let data = withCards(2);
    data = run(data, [{ op: "deleteCard", id: "card-2" }]).data;
    const again = run(data, [{ op: "addCard", card: { title: "Again" } }, { op: "addLabel", label: { name: "Urgent", color: "red" } }, { op: "addPerson", person: { name: "Ann" } }]);
    expect(again.created).toEqual(["card-3", "label-4", "person-1"]);
    expect(again.data.meta.next).toEqual({ card: 4, state: 6, label: 5, person: 2 });
    // Asking about the deleted card says so, rather than finding another.
    expect(() => run(again.data, [{ op: "moveCard", id: "card-2", state: S.done }])).toThrow(/card "card-2" was deleted/);
  });

  it("refers to what a batch added earlier by the name it was added as", () => {
    const result = run(withCards(1), [
      { op: "addState", state: { name: "QA", category: "doing" }, as: "qa" },
      { op: "addLabel", label: { name: "Urgent", color: "orange" }, as: "urgent" },
      { op: "addPerson", person: { name: "Ann" }, as: "ann" },
      { op: "addCard", card: { title: "Test it", state: "$qa", labels: ["$urgent"], assignees: ["$ann"] }, as: "test" },
      { op: "addCard", card: { title: "Before it", state: "$qa" }, before: "$test" },
      { op: "moveCard", id: "card-1", state: "$qa", after: "$test" },
      { op: "updateCard", id: "$test", description: "In the QA column." },
    ]);
    const { data, created } = result;
    expect(created).toEqual(["state-6", "label-4", "person-1", "card-2", "card-3"]);
    expect(data.meta.order["state-6"]).toEqual(["card-3", "card-2", "card-1"]);
    expect(data.cards.get("card-2")).toMatchObject({ labels: ["label-4"], assignees: ["person-1"], description: "In the QA column." });
    expect(() => run(data, [{ op: "moveCard", id: "$test", state: S.done }])).toThrow(/no card was added as "test" earlier in this batch/);
    expect(() => run(data, [{ op: "addCard", card: { title: "x" }, as: "x" }, { op: "addLabel", label: { name: "y", color: "red" }, as: "x" }])).toThrow(/"x" already names something added earlier/);
    expect(() => run(data, [{ op: "addLabel", label: { name: "y", color: "red" }, as: "y" }, { op: "moveCard", id: "card-1", state: "$y" }])).toThrow(/no state was added as "y"/);
  });

  it.each([
    ["a state", (name: string) => ({ op: "addState", state: { name, category: "doing" } })],
    ["a renamed state", (name: string) => ({ op: "updateState", id: S.doing, name })],
    ["a label", (name: string) => ({ op: "addLabel", label: { name, color: "red" } })],
    ["a renamed label", (name: string) => ({ op: "updateLabel", id: L.bug, name })],
    ["a person", (name: string) => ({ op: "addPerson", person: { name } })],
    ["a renamed person", (name: string) => ({ op: "updatePerson", id: "Ann", name })],
  ])("refuses a name for %s in the shape of an id, or starting with $", (_kind, op) => {
    for (const name of ["state-2", "State-7", "card-1", "label-03", "person-12", "$qa"]) {
      expect(() => parseOps([op(name)])).toThrow(/looks like an id or a reference; choose another name/);
    }
    // Names that merely resemble one are fine.
    for (const name of ["P1", "s2", "State 2", "card-1a"]) expect(() => parseOps([op(name)])).not.toThrow();
  });

  it("never lets one reference change meaning: text in the shape of an id is only ever that id", () => {
    let data = run(withCards(1), [{ op: "addState", state: { name: "QA", category: "doing" } }]).data;
    // Adding another state never makes "state-6" mean anything but QA.
    data = run(data, [{ op: "addState", state: { name: "Shipped", category: "done" } }]).data;
    expect(run(data, [{ op: "moveCard", id: "card-1", state: "state-6" }]).data.cards.get("card-1")!.state).toBe("state-6");
    // Deleted, it names nothing; never given, it names nothing either.
    data = run(data, [{ op: "deleteState", id: "state-6" }]).data;
    expect(() => run(data, [{ op: "moveCard", id: "card-1", state: "state-6" }])).toThrow(/state "state-6" was deleted/);
    expect(() => run(data, [{ op: "moveCard", id: "card-1", state: "state-99" }])).toThrow(/there is no state with the id "state-99"/);
    expect(() => run(data, [{ op: "updateCard", id: "card-1", addLabels: ["State-7"] }])).toThrow(/there is no label with the id "State-7"/);
  });

  it.each(["__proto__", "constructor", "toString", "hasOwnProperty"])("takes %s as no card, and as a name that matches nothing", (bad) => {
    expect(() => parseOps([{ op: "moveCard", id: bad }])).toThrow(/expected a card id/);
    expect(() => run(withCards(1), [{ op: "moveCard", id: "card-1", state: bad }])).toThrow(`there is no state "${bad}"`);
    expect(() => run(withCards(1), [{ op: "updateCard", id: "card-1", addLabels: [bad] }])).toThrow(`there is no label "${bad}"`);
  });
});

describe("compare-and-set within a batch", () => {
  it("checks `was` against the board as committed, and reports the committed value", () => {
    const data = run(withCards(1), [{ op: "updateCard", id: "card-1", title: "Stored" }]).data;
    const refused = run(data, [
      { op: "updateCard", id: "card-1", title: "Staged" },
      { op: "updateCard", id: "card-1", title: "Final", was: { title: "Other" } },
    ]);
    expect(refused.data).toBe(data);
    expect(refused.conflicts).toEqual([{ id: "card-1", field: "title", current: "Stored" }]);
    // A retry based on what it reported lands.
    const retried = run(data, [
      { op: "updateCard", id: "card-1", title: "Staged" },
      { op: "updateCard", id: "card-1", title: "Final", was: { title: refused.conflicts[0].current } },
    ]);
    expect(retried.conflicts).toEqual([]);
    expect(retried.data.cards.get("card-1")!.title).toBe("Final");
  });

  it("refuses `was` on a card the same batch adds, with no `current`", () => {
    const data = withCards(1);
    const batch = [
      { op: "addCard", card: { title: "Fresh" }, as: "fresh" },
      { op: "updateCard", id: "$fresh", title: "Final", was: { title: "Fresh" } },
    ];
    expect(() => run(data, batch)).toThrow(BoardError);
    expect(() => run(data, batch)).toThrow(/ops\[1\] \(updateCard\): "was" checks a card against the board as it was before the batch, and this card is added by the same batch/);
    // Without `was` the same batch lands.
    const landed = run(data, [batch[0], { op: "updateCard", id: "$fresh", title: "Final" }]);
    expect(landed.conflicts).toEqual([]);
    expect(landed.data.cards.get(landed.created[0])!.title).toBe("Final");
  });
});

describe("filtering by a deleted state", () => {
  it("finds the archived cards that still carry its id", () => {
    let data = run(withCards(2), [{ op: "moveCard", id: "card-1", state: S.review }, { op: "archiveCard", id: "card-1" }]).data;
    data = run(data, [{ op: "deleteState", id: S.review }]).data;
    const archived = data.cards.get("card-1")!;
    expect(archived.state).toBe(S.review);
    expect(matches(data.meta, archived, { state: S.review, archived: true })).toBe(true);
    expect(matches(data.meta, data.cards.get("card-2")!, { state: S.review })).toBe(false);
  });
});

describe("a WIP limit as typed (wipLimitOf)", () => {
  const invalid = { invalid: `A WIP limit is a whole number from 1 to ${LIMITS.wipLimit}, or nothing for no limit.` };

  it("takes one to three ASCII digits from 1 to 999, white space around them and leading zeros allowed", () => {
    expect(wipLimitOf("1")).toBe(1);
    expect(wipLimitOf("999")).toBe(999);
    expect(wipLimitOf("007")).toBe(7);
    expect(wipLimitOf("05")).toBe(5);
    expect(wipLimitOf(" 12 ")).toBe(12);
    expect(wipLimitOf("\t5\n")).toBe(5);
  });

  it("reads the empty string, and only it, as no limit", () => {
    expect(wipLimitOf("")).toBeNull();
    for (const blank of [" ", "   ", "\t", "\n"]) expect(wipLimitOf(blank)).toEqual(invalid);
  });

  it("never repairs anything else into a number", () => {
    for (const typed of ["0", "000", "1000", "0999", "12.5", "12.", ".5", "1e2", "1E2", "0xA", "0b1", "-5", "+5", "1,0", "5 5", "five", "١٢", "１２", "12a", "Infinity", "NaN"]) {
      expect(wipLimitOf(typed), JSON.stringify(typed)).toEqual(invalid);
    }
  });
});
