// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Calendar, DAY_MS, computeMetrics, cumulativeFlow, cycleTime, durationStats, formatDuration, leadTime, percentile, timeInState } from "../files/lib/metrics.ts";
import { LIMITS, applyOps, parseOps, starterMeta } from "../files/lib/model.ts";
import type { BoardData, Card, Metrics } from "../files/lib/protocol.ts";
import { L, S } from "./starter.ts";

const HOUR = 3_600_000;
/** Monday 2 March 2026, noon UTC. */
const T0 = Date.UTC(2026, 2, 2, 12);
const day = (n: number) => T0 + n * DAY_MS;

// A board edited the way the server edits it: each batch applied with the time it lands at. The
// tests call a card by its title ("a", "early"), and a starter state or label by a short name
// ("doing", "bug"); `at` takes ops written so, and `id` is the id the board gave a card.
function board() {
  let data: BoardData = { meta: starterMeta(), cards: new Map() };
  const cards = new Map<string, string>();
  const short: Record<string, string> = { ...S, ...L };
  const ref = (key: unknown) => (typeof key === "string" ? cards.get(key) ?? short[key] ?? key : key);
  const at = (now: number, ops: Record<string, unknown>[]) => {
    const named = ops.map((op) => ({ ...op, ...("id" in op && { id: ref(op.id) }), ...("state" in op && typeof op.state === "string" && { state: ref(op.state) }), ...("moveTo" in op && { moveTo: ref(op.moveTo) }) }));
    const result = applyOps(data, parseOps(named), { now });
    data = result.data;
    return result;
  };
  return {
    at,
    add: (now: number, title: string, state = "todo", extra: Record<string, unknown> = {}) => {
      cards.set(title, at(now, [{ op: "addCard", card: { title, state: ref(state), ...extra } }]).created[0]);
    },
    move: (now: number, title: string, state: string) => at(now, [{ op: "moveCard", id: ref(title), state: ref(state) }]),
    id: (title: string): string => cards.get(title)!,
    card: (title: string): Card => data.cards.get(cards.get(title)!)!,
    get data() {
      return data;
    },
    metrics: (now: number, days: number | null = 30, options: { label?: string | null; timeZone?: string } = {}): Metrics =>
      computeMetrics({ meta: data.meta, cards: [...data.cards.values()], now, days, label: options.label ?? null, timeZone: options.timeZone ?? "UTC" }),
  };
}

describe("percentiles", () => {
  it("are null with no values", () => {
    expect(percentile([], 50)).toBeNull();
    expect(durationStats([])).toMatchObject({ count: 0, p50: null, p85: null, p95: null, mean: null, min: null, max: null, days: { p50: null, p85: null } });
  });

  it("are the one value with one card", () => {
    expect(durationStats([3 * DAY_MS])).toMatchObject({ count: 1, p50: 3 * DAY_MS, p85: 3 * DAY_MS, p95: 3 * DAY_MS, mean: 3 * DAY_MS, days: { p50: 3, p85: 3 } });
  });

  it("are nearest-rank with two cards: the median is the lower, the 85th the higher", () => {
    const stats = durationStats([9 * DAY_MS, 1 * DAY_MS]);
    expect(stats.p50).toBe(DAY_MS);
    expect(stats.p85).toBe(9 * DAY_MS);
    expect(stats.mean).toBe(5 * DAY_MS);
  });

  it("are the smallest value at least p% of the values are at or below", () => {
    const values = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(values, 50)).toBe(10);
    expect(percentile(values, 85)).toBe(17);
    expect(percentile(values, 95)).toBe(19);
    expect(percentile(values, 100)).toBe(20);
  });

  it("round days to two decimals", () => {
    expect(durationStats([1.234567 * DAY_MS]).days.p50).toBe(1.23);
  });
});

describe("lead and cycle time", () => {
  it("run from creation, and from the first start, to shipping, all at the server's times", () => {
    const b = board();
    b.add(day(0), "a");
    b.move(day(1), "a", "doing");
    b.move(day(2), "a", "review");
    b.move(day(4), "a", "done");
    expect(b.card("a")).toMatchObject({ createdAt: day(0), startedAt: day(1), shippedAt: day(4) });
    expect(leadTime(b.card("a"))).toBe(4 * DAY_MS);
    expect(cycleTime(b.card("a"))).toBe(3 * DAY_MS);
    const m = b.metrics(day(5));
    expect(m.shipped.count).toBe(1);
    expect(m.leadTime.p50).toBe(4 * DAY_MS);
    expect(m.cycleTime.p50).toBe(3 * DAY_MS);
    expect(m.cycleTime.skipped).toBe(0);
  });

  it("no longer count a card moved back out of done, and count the later shipping when it ships again", () => {
    const b = board();
    b.add(day(0), "a");
    b.move(day(1), "a", "doing");
    b.move(day(2), "a", "done");
    b.move(day(3), "a", "doing");
    expect(b.card("a").shippedAt).toBeNull();
    expect(b.metrics(day(3) + HOUR).shipped.count).toBe(0);
    expect(leadTime(b.card("a"))).toBeNull();
    b.move(day(6), "a", "done");
    const m = b.metrics(day(7));
    expect(m.shipped.cards).toEqual([expect.objectContaining({ id: b.id("a"), shippedAt: day(6), leadMs: 6 * DAY_MS, cycleMs: 5 * DAY_MS })]);
  });

  it("keep the shipping time while a card moves between done states", () => {
    const b = board();
    b.at(day(0), [{ op: "addState", state: { name: "Released", category: "done" } }]);
    b.add(day(0), "a", "doing");
    b.move(day(2), "a", "done");
    b.move(day(5), "a", "Released");
    expect(b.card("a").shippedAt).toBe(day(2));
    expect(leadTime(b.card("a"))).toBe(2 * DAY_MS);
  });

  it("start the cycle at creation for a card created in progress", () => {
    const b = board();
    b.add(day(0), "a", "doing");
    b.move(day(3), "a", "done");
    expect(b.card("a").startedAt).toBe(day(0));
    expect(cycleTime(b.card("a"))).toBe(3 * DAY_MS);
    expect(leadTime(b.card("a"))).toBe(3 * DAY_MS);
  });

  it("count a card created in done as shipped then, with a lead time of zero and no cycle time", () => {
    const b = board();
    b.add(day(1), "a", "done");
    expect(b.card("a")).toMatchObject({ shippedAt: day(1), startedAt: null });
    const m = b.metrics(day(2));
    expect(m.shipped.count).toBe(1);
    expect(m.leadTime.p50).toBe(0);
    expect(m.cycleTime.count).toBe(0);
    expect(m.cycleTime.skipped).toBe(1);
  });

  it("give a card that went to done without being in progress a lead time and no cycle time", () => {
    const b = board();
    b.add(day(0), "a");
    b.add(day(0), "b");
    b.move(day(1), "b", "doing");
    b.move(day(2), "a", "done");
    b.move(day(3), "b", "done");
    expect(cycleTime(b.card("a"))).toBeNull();
    const m = b.metrics(day(4));
    expect(m.shipped.count).toBe(2);
    expect(m.leadTime.count).toBe(2);
    expect(m.cycleTime).toMatchObject({ count: 1, skipped: 1, p50: 2 * DAY_MS });
    expect(m.shipped.cards.find((card) => card.id === b.id("a"))!.cycleMs).toBeNull();
  });

  it("start the cycle at the first start of a card that went in and out of progress", () => {
    const b = board();
    b.add(day(0), "a");
    b.move(day(1), "a", "doing");
    b.move(day(2), "a", "todo");
    b.move(day(4), "a", "doing");
    b.move(day(5), "a", "review");
    b.move(day(6), "a", "doing");
    b.move(day(8), "a", "done");
    expect(b.card("a").startedAt).toBe(day(1));
    expect(cycleTime(b.card("a"))).toBe(7 * DAY_MS);
    // Every visit counts toward the time in its state.
    const rows = timeInState(b.data.meta, [b.card("a")]);
    expect(Object.fromEntries(rows.map((row) => [row.id, row.meanMs / DAY_MS]))).toEqual({ [S.todo]: 3, [S.doing]: 4, [S.review]: 1 });
  });
});

describe("archived and deleted cards", () => {
  it("keep a shipped card shipped after it is archived, in the reports and the flow", () => {
    const b = board();
    b.add(day(0), "a", "doing");
    b.move(day(1), "a", "done");
    b.at(day(2), [{ op: "archiveCard", id: "a" }]);
    expect(b.card("a")).toMatchObject({ archived: true, shippedAt: day(1) });
    const m = b.metrics(day(5), 7);
    expect(m.shipped.count).toBe(1);
    const done = m.flow.bands.find((band) => band.id === S.done)!;
    expect(done.counts.at(-1)).toBe(1);
  });

  it("do not count an archived card that had not shipped as work in progress or in the flow from then on", () => {
    const b = board();
    b.add(day(0), "a", "doing");
    b.at(day(2), [{ op: "archiveCard", id: "a" }]);
    const m = b.metrics(day(4), 7);
    expect(m.aging).toEqual([]);
    expect(m.wip.find((row) => row.id === S.doing)!.count).toBe(0);
    const doing = m.flow.bands.find((band) => band.id === S.doing)!;
    // 7 days ending 6 March: 28 Feb .. 6 March. Made 2 March, archived 4 March.
    expect(doing.counts).toEqual([0, 0, 1, 1, 0, 0, 0]);
    expect(m.shipped.count).toBe(0);
  });

  it("leave nothing of a deleted card in the reports", () => {
    const b = board();
    b.add(day(0), "a", "doing");
    b.move(day(1), "a", "done");
    b.at(day(2), [{ op: "deleteCard", id: "a" }]);
    const m = b.metrics(day(3), 7);
    expect(m.shipped.count).toBe(0);
    expect(m.created).toBe(0);
    expect(m.flow.bands.every((band) => band.counts.every((count) => count === 0))).toBe(true);
  });
});

describe("states that change after cards passed through", () => {
  it("name a renamed state by its new name without changing any figure", () => {
    const b = board();
    b.add(day(0), "a", "doing");
    b.move(day(2), "a", "done");
    const before = b.metrics(day(3), 7);
    b.at(day(3), [{ op: "updateState", id: "doing", name: "Building" }]);
    const after = b.metrics(day(3), 7);
    expect(after.cycleTime).toEqual(before.cycleTime);
    expect(after.timeInState.find((row) => row.id === S.doing)!.name).toBe("Building");
  });

  it("record a category change from now on and leave what cards did before it as it was recorded", () => {
    const b = board();
    b.add(day(0), "early", "doing");
    b.move(day(1), "early", "review");
    b.move(day(3), "early", "done");
    b.add(day(0), "late", "doing");
    b.move(day(2), "late", "review");
    // Review becomes a done state: the card in it ships now; the one that passed through keeps its times.
    b.at(day(5), [{ op: "updateState", id: "review", category: "done" }]);
    expect(b.card("late")).toMatchObject({ shippedAt: day(5) });
    expect(b.card("early")).toMatchObject({ shippedAt: day(3), startedAt: day(0) });
    expect(b.card("early").history.map((entry) => entry.cat)).toEqual(["doing", "doing", "done"]);
    expect(b.card("late").history.map((entry) => entry.cat)).toEqual(["doing", "doing", "done"]);
    // Turned back, the card in it is no longer shipped.
    b.at(day(6), [{ op: "updateState", id: "review", category: "doing" }]);
    expect(b.card("late").shippedAt).toBeNull();
    expect(b.card("early").shippedAt).toBe(day(3));
  });

  it("keep a deleted state's cards and its name in the flow and the time in state", () => {
    const b = board();
    b.add(day(0), "a", "review");
    b.move(day(2), "a", "done");
    b.add(day(1), "b", "review");
    b.at(day(3), [{ op: "deleteState", id: "review", moveTo: "doing" }]);
    expect(b.card("b").state).toBe(S.doing);
    expect(b.card("b").history.at(-1)).toMatchObject({ at: day(3), state: S.doing, cat: "doing" });
    const m = b.metrics(day(4), 7);
    const band = m.flow.bands.find((each) => each.id === S.review)!;
    expect(band.name).toBe("Review (deleted)");
    expect(band.counts.slice(-5)).toEqual([1, 2, 1, 0, 0]);
    expect(m.timeInState.find((row) => row.id === S.review)).toMatchObject({ name: "Review (deleted)", cards: 1, meanMs: 2 * DAY_MS });
  });
});

describe("ranges and days", () => {
  it("count only what happened in the range's days, each in its own day", () => {
    const b = board();
    b.add(day(-10), "old", "doing");
    b.move(day(-8), "old", "done");
    b.add(day(-3), "new", "doing");
    b.move(day(-1), "new", "done");
    const m = b.metrics(day(0), 7);
    expect(m.range).toMatchObject({ days: 7, bucket: "day", start: Date.UTC(2026, 1, 24) });
    expect(m.buckets).toHaveLength(7);
    expect(m.shipped.cards.map((card) => card.title)).toEqual(["new"]);
    expect(m.created).toBe(1);
    expect(m.buckets.find((bucket) => bucket.day === "2026-03-01")).toMatchObject({ shipped: 1 });
    expect(m.buckets.find((bucket) => bucket.day === "2026-02-27")).toMatchObject({ created: 1 });
    expect(b.metrics(day(0), 14).shipped.count).toBe(2);
  });

  it("count long ranges per week from Monday", () => {
    const b = board();
    b.add(day(-40), "a", "doing");
    b.move(day(-2), "a", "done");
    const m = b.metrics(day(0), 90);
    expect(m.range.bucket).toBe("week");
    expect(m.buckets.every((bucket) => new Date(bucket.start).getUTCDay() === 1)).toBe(true);
    // 2 March 2026 is a Monday: the shipment on 28 February falls in the week of 23 February.
    expect(m.buckets.find((bucket) => bucket.shipped)!.day).toBe("2026-02-23");
    expect(m.buckets.at(-1)!.day).toBe("2026-03-02");
  });

  it("start all time on the day the first card was made", () => {
    const b = board();
    b.add(day(-5) + 5 * HOUR, "a");
    const m = b.metrics(day(0), null);
    expect(m.range.start).toBe(Date.UTC(2026, 1, 25));
    expect(m.buckets).toHaveLength(6);
    expect(board().metrics(day(0), null).buckets).toHaveLength(1);
  });

  it("counts days in the viewer's time zone, a 23-hour day where daylight saving starts", () => {
    // New York moves its clocks forward at 02:00 on Sunday 8 March 2026.
    const b = board();
    const lateSunday = Date.UTC(2026, 2, 9, 3, 30); // 23:30 on 8 March in New York (UTC-4)
    b.add(lateSunday - 2 * DAY_MS, "a", "doing");
    b.move(lateSunday, "a", "done");
    const m = b.metrics(Date.UTC(2026, 2, 10, 15), 7, { timeZone: "America/New_York" });
    const days = m.buckets.map((bucket) => bucket.day);
    expect(days).toEqual(["2026-03-04", "2026-03-05", "2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09", "2026-03-10"]);
    const lengths = m.buckets.slice(1).map((bucket, i) => (bucket.start - m.buckets[i].start) / HOUR);
    // Each day's length, 4 March to 9 March: the 8th is 23 hours.
    expect(lengths).toEqual([24, 24, 24, 24, 23, 24]);
    expect(m.buckets.find((bucket) => bucket.shipped)!.day).toBe("2026-03-08");
    // In UTC the same moment is already the 9th.
    expect(b.metrics(Date.UTC(2026, 2, 10, 15), 7).buckets.find((bucket) => bucket.shipped)!.day).toBe("2026-03-09");
  });

  it("has 25-hour days where daylight saving ends", () => {
    const calendar = new Calendar("Europe/London");
    const start = calendar.startOfDay(Date.UTC(2026, 9, 25, 12)); // Sunday 25 October 2026
    expect(calendar.addDays(start, 1) - start).toBe(25 * HOUR);
    expect(calendar.dayKey(start)).toBe("2026-10-25");
    expect(calendar.dayKey(start - 1)).toBe("2026-10-24");
  });

  it("starts a day where midnight does not exist at the first instant after the jump", () => {
    for (const zone of ["America/Santiago", "America/Havana", "Asia/Beirut", "America/Asuncion"]) {
      const calendar = new Calendar(zone);
      for (let n = 0; n < 366; n++) {
        const start = calendar.startOfDay(Date.UTC(2026, 0, 1, 12) + n * DAY_MS);
        expect(calendar.dayKey(start) > calendar.dayKey(start - 1)).toBe(true);
      }
    }
  });

  it("adds days across a year in a zone without losing or repeating one", () => {
    const calendar = new Calendar("Australia/Lord_Howe");
    let at = calendar.startOfDay(Date.UTC(2026, 0, 1));
    const seen = new Set<string>();
    for (let n = 0; n < 365; n++) {
      seen.add(calendar.dayKey(at));
      at = calendar.addDays(at, 1);
    }
    expect(seen.size).toBe(365);
    expect(calendar.startOfWeek(Date.UTC(2026, 2, 5, 3))).toBe(calendar.startOfDay(Date.UTC(2026, 2, 1, 14)));
  });

  it("rejects an unknown time zone", () => {
    expect(() => new Calendar("Mars/Olympus")).toThrow(RangeError);
  });
});

describe("work in progress", () => {
  it("compares each column with its limit and ages each card from its first start", () => {
    const b = board();
    b.at(day(0), [{ op: "updateState", id: "doing", wipLimit: 1 }]);
    b.add(day(0), "a", "doing");
    b.add(day(1), "b", "todo");
    b.move(day(2), "b", "doing");
    b.add(day(0), "c");
    b.move(day(1), "c", "doing");
    b.move(day(2), "c", "todo"); // paused: not in progress now
    const m = b.metrics(day(3) + 12 * HOUR);
    expect(m.wip.find((row) => row.id === S.doing)).toMatchObject({ count: 2, total: 2, limit: 1, over: true });
    expect(m.wip.find((row) => row.id === S.todo)).toMatchObject({ count: 1, over: false });
    expect(m.aging.map((row) => [row.id, row.ageMs / HOUR])).toEqual([[b.id("a"), 84], [b.id("b"), 36]]);
  });
});

describe("the label filter", () => {
  it("counts only cards carrying the label, and limits against the whole column", () => {
    const b = board();
    b.at(day(0), [{ op: "updateState", id: "doing", wipLimit: 1 }]);
    b.add(day(0), "bug", "doing", { labels: ["Bug"] });
    b.add(day(0), "feat", "doing", { labels: ["feature"] });
    b.move(day(1), "bug", "done");
    const m = b.metrics(day(2), 7, { label: L.bug });
    expect(m.range.label).toBe(L.bug);
    expect(m.shipped.count).toBe(1);
    expect(m.wip.find((row) => row.id === S.doing)).toMatchObject({ count: 0, total: 1, over: false });
    expect(b.metrics(day(2), 7, { label: L.feature }).wip.find((row) => row.id === S.doing)).toMatchObject({ count: 1, total: 1 });
  });
});

describe("cumulative flow", () => {
  it("counts each card in the state it was in at the end of each day", () => {
    const b = board();
    b.add(day(-2), "a");
    b.move(day(-1), "a", "doing");
    b.move(day(0), "a", "done");
    const m = b.metrics(day(0) + HOUR, 7);
    const row = (id: string) => m.flow.bands.find((band) => band.id === id)!.counts.slice(-3);
    expect(row(S.todo)).toEqual([1, 0, 0]);
    expect(row(S.doing)).toEqual([0, 1, 0]);
    expect(row(S.done)).toEqual([0, 0, 1]);
    expect(m.flow.byCategory).toBe(false);
  });

  it("draws one band per category when the board has more states than can be told apart", () => {
    const b = board();
    b.at(day(0), Array.from({ length: 4 }, (_, i) => ({ op: "addState", state: { name: `Extra ${i}`, category: "doing" } })));
    b.add(day(0), "a", "Extra 2");
    const m = b.metrics(day(0) + HOUR, 7);
    expect(m.flow.byCategory).toBe(true);
    expect(m.flow.bands.map((band) => [band.id, band.counts.at(-1)])).toEqual([["todo", 0], ["doing", 1], ["done", 0]]);
  });
});

describe("cumulative flow's band limit (regression)", () => {
  it("counts the deleted states it would draw, and then counts by each move's recorded category", () => {
    const b = board();
    b.at(day(0), [{ op: "addState", state: { name: "QA", category: "doing" } }, { op: "addState", state: { name: "Staging", category: "doing" } }]);
    // Ten cards shipped into ten done states, archived there, and the states deleted: the cards stay in the flow.
    for (let i = 0; i < 10; i++) {
      b.at(day(0), [{ op: "addState", state: { name: `Released ${i}`, category: "done" } }]);
      b.add(day(0), `shipped ${i}`, `Released ${i}`);
      b.at(day(0), [{ op: "archiveCard", id: `shipped ${i}` }]);
    }
    for (let i = 0; i < 10; i++) b.at(day(0), [{ op: "deleteState", id: `Released ${i}` }]);
    // A card in Review while it meant in progress; then Review means done: the flow counts it as it was recorded each day.
    b.add(day(-1), "reviewed", "review");
    b.at(day(0), [{ op: "updateState", id: "review", category: "done" }]);
    const m = b.metrics(day(0) + HOUR, 7);
    expect(b.data.meta.states).toHaveLength(7);
    expect(m.flow.byCategory).toBe(true);
    expect(m.flow.bands.map((band) => [band.id, band.counts.slice(-2)])).toEqual([["todo", [0, 0]], ["doing", [1, 0]], ["done", [0, 11]]]);
  });

  it("draws a band each for up to eight, deleted states included", () => {
    const b = board();
    b.at(day(0), [{ op: "addState", state: { name: "QA", category: "doing" } }, { op: "addState", state: { name: "Staging", category: "doing" } }, { op: "addState", state: { name: "Gone", category: "done" } }]);
    b.add(day(0), "a", "Gone");
    b.at(day(0), [{ op: "archiveCard", id: "a" }, { op: "deleteState", id: "Gone" }]);
    const m = b.metrics(day(0) + HOUR, 7);
    expect(m.flow.byCategory).toBe(false);
    expect(m.flow.bands.map((band) => band.name)).toEqual(["Backlog", "To do", "In progress", "Review", "Done", "QA", "Staging", "Gone (deleted)"]);
  });
});

describe("a card's history at its bound", () => {
  it("drops the oldest moves after the creation and keeps the card's times exact", () => {
    const b = board();
    b.add(day(0), "a");
    b.move(day(0) + 1000, "a", "doing");
    for (let n = 0; n < LIMITS.history + 20; n++) b.move(day(0) + 2000 + n * 1000, "a", n % 2 ? "doing" : "review");
    b.move(day(1), "a", "done");
    const card = b.card("a");
    expect(card.history).toHaveLength(LIMITS.history);
    expect(card.history[0]).toMatchObject({ at: day(0), state: S.todo });
    expect(card.trimmedUntil).toBe(card.history[1].at);
    expect(card).toMatchObject({ createdAt: day(0), startedAt: day(0) + 1000, shippedAt: day(1) });
    expect(cycleTime(card)).toBe(DAY_MS - 1000);
    // Before the kept moves the card's whereabouts are unknown: it is in no band then.
    const flow = cumulativeFlow(b.data.meta, [card], [card.trimmedUntil! - 1, day(1)]);
    expect(flow.bands.map((band) => band.counts[0]).reduce((sum, n) => sum + n, 0)).toBe(0);
    expect(flow.bands.find((band) => band.id === S.done)!.counts[1]).toBe(1);
  });
});

describe("time in state past the history's bound", () => {
  const MIN = 60_000;
  const meanOf = (rows: Metrics["timeInState"], id: string) => rows.find((row) => row.id === id)?.meanMs ?? 0;
  const total = (rows: Metrics["timeInState"]) => rows.reduce((sum, row) => sum + row.meanMs, 0);

  it("stays exact when the oldest moves are dropped", () => {
    const b = board();
    b.add(day(0), "a", "backlog");
    // Ten hours in the Backlog, then more quick moves than a card keeps, then shipped.
    b.move(day(0) + 10 * HOUR, "a", "doing");
    for (let n = 0; n < LIMITS.history + 20; n++) b.move(day(0) + 10 * HOUR + (n + 1) * MIN, "a", n % 2 ? "doing" : "review");
    b.move(day(0) + 110 * HOUR, "a", "done");
    const card = b.card("a");
    expect(card.trimmedUntil).toBeDefined();
    const rows = timeInState(b.data.meta, [card]);
    expect(meanOf(rows, S.backlog)).toBe(10 * HOUR);
    expect(meanOf(rows, S.review)).toBe(60 * MIN);
    expect(meanOf(rows, S.doing)).toBe(100 * HOUR - 60 * MIN);
    expect(total(rows)).toBe(leadTime(card));
  });

  it("leaves out time after shipping until the card is reopened, dropped moves included", () => {
    const b = board();
    b.at(day(0), [{ op: "addState", state: { name: "Released", category: "done" } }]);
    b.add(day(0), "a", "todo");
    b.move(day(0) + HOUR, "a", "doing");
    b.move(day(0) + 2 * HOUR, "a", "done");
    // Shipped, then moved between two done states more often than a card keeps.
    for (let n = 0; n < LIMITS.history + 10; n++) b.move(day(0) + 2 * HOUR + (n + 1) * MIN, "a", n % 2 ? "done" : "Released");
    let rows = timeInState(b.data.meta, [b.card("a")]);
    expect(b.card("a").trimmedUntil).toBeDefined();
    expect([meanOf(rows, S.todo), meanOf(rows, S.doing), total(rows)]).toEqual([HOUR, HOUR, 2 * HOUR]);
    // Reopened and shipped again: everything before the new shipping counts.
    b.move(day(0) + 5 * HOUR, "a", "doing");
    b.move(day(0) + 6 * HOUR, "a", "done");
    rows = timeInState(b.data.meta, [b.card("a")]);
    expect([meanOf(rows, S.todo), meanOf(rows, S.doing), total(rows)]).toEqual([HOUR, 2 * HOUR, 6 * HOUR]);
    expect(total(rows)).toBe(leadTime(b.card("a")));
  });
});

describe("the server's clock", () => {
  it("never records a move before the one it follows, even when the clock goes back", () => {
    const b = board();
    b.add(day(2), "a");
    b.move(day(1), "a", "doing");
    expect(b.card("a").history.map((entry) => entry.at)).toEqual([day(2), day(2)]);
    expect(b.card("a").startedAt).toBe(day(2));
  });
});

describe("formatDuration", () => {
  it("picks minutes, hours or days", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(12 * 60_000)).toBe("12 min");
    expect(formatDuration(0)).toBe("0 min");
    expect(formatDuration(20_000)).toBe("under 1 min");
    expect(formatDuration(5.25 * HOUR)).toBe("5.3 h");
    expect(formatDuration(3.44 * DAY_MS)).toBe("3.4 d");
  });
});
