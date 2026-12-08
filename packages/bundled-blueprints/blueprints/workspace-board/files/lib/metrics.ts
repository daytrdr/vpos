// The board's flow reports, as pure functions of its cards' recorded history. The editor calls
// `computeMetrics` in the viewer's own time zone; the server calls it for `getMetrics` in the time
// zone the caller names. Every definition below is the one README.md documents.
//
// - Times are the server's clock when each edit was applied (lib/model.ts `record`).
// - A card is shipped while it is in a done state; its shipping time is when it last arrived in
//   done from outside it (moving between done states, or being archived, keeps it). Moved back out
//   of done, it is no longer shipped; shipped again, the later time counts.
// - Lead time: creation to shipping. Cycle time: first arrival in an in-progress state to
//   shipping. A card that reached done without ever being in progress has a lead time and no
//   cycle time: it is counted as shipped and left out of the cycle-time figures (`skipped`).
// - Percentiles are nearest-rank: the p-th percentile is the smallest value at least p% of the
//   cards are at or below. With one card every percentile is its value; with none, `null`.
// - Days are the time zone's calendar days, found with Intl, so a day is 23 or 25 hours across a
//   daylight-saving change.

import { columnOf, entryAt } from "./model.ts";
import type { BoardMeta, Bucket, Card, Category, DurationStats, FlowBand, Metrics } from "./protocol.ts";

export const DAY_MS = 86_400_000;

/** The ranges the Reports view offers: days ending today, or all time. */
export const RANGES: readonly (number | null)[] = [7, 14, 30, 90, null];

/** Ranges at most this many days long are counted per day; longer ones per week. */
export const DAILY_UP_TO = 31;

/** The most periods a series holds: an all-time range longer than this many weeks starts later. */
export const MAX_BUCKETS = 520;

/** The most bands (states, deleted ones included) the flow diagram draws one each for; with more, it draws one per category. */
export const MAX_FLOW_BANDS = 8;

/* ── Calendar ───────────────────────────────────────────────────────────── */

/** Calendar days in one IANA time zone. */
export class Calendar {
  readonly timeZone: string;
  readonly #format: Intl.DateTimeFormat;

  /** Throws a RangeError for a time zone the runtime does not know. */
  constructor(timeZone: string) {
    this.#format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    this.timeZone = this.#format.resolvedOptions().timeZone;
  }

  /** The local wall-clock fields at `time`. */
  parts(time: number): { y: number; m: number; d: number; h: number; mi: number; s: number } {
    const out: Record<string, number> = {};
    for (const part of this.#format.formatToParts(new Date(time))) {
      if (part.type !== "literal") out[part.type] = Number(part.value);
    }
    return { y: out.year, m: out.month, d: out.day, h: out.hour % 24, mi: out.minute, s: out.second };
  }

  /** The local date at `time`, `YYYY-MM-DD`. */
  dayKey(time: number): string {
    const { y, m, d } = this.parts(time);
    return civilKey(y, m, d);
  }

  /** The first instant of the local day `time` falls in. */
  startOfDay(time: number): number {
    const { y, m, d } = this.parts(time);
    return this.#midnight(y, m, d);
  }

  /** The first instant of the local day `n` calendar days after the day `dayStart` is in. */
  addDays(dayStart: number, n: number): number {
    const { y, m, d } = this.parts(dayStart);
    const civil = new Date(Date.UTC(y, m - 1, d + n));
    return this.#midnight(civil.getUTCFullYear(), civil.getUTCMonth() + 1, civil.getUTCDate());
  }

  /** The first instant of the Monday on or before the local day `time` falls in. */
  startOfWeek(time: number): number {
    const { y, m, d } = this.parts(time);
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return this.addDays(this.#midnight(y, m, d), -((weekday + 6) % 7));
  }

  // How far the zone's wall clock is ahead of UTC at `time`.
  #offset(time: number): number {
    const { y, m, d, h, mi, s } = this.parts(time);
    return Date.UTC(y, m - 1, d, h, mi, s) - Math.floor(time / 1000) * 1000;
  }

  // The first instant whose local date is y-m-d. Usually midnight at that day's offset; where a
  // zone skips midnight (a change at 00:00), the first instant after the jump.
  #midnight(y: number, m: number, d: number): number {
    const target = civilKey(y, m, d);
    const guess = Date.UTC(y, m - 1, d);
    let time = guess - this.#offset(guess);
    time = guess - this.#offset(time);
    if (this.dayKey(time) === target && this.dayKey(time - 1) < target) return time;
    // The first instant at or after which the local date is the target: dates only move forward.
    let lo = guess - 2 * DAY_MS;
    let hi = guess + 2 * DAY_MS;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.dayKey(mid) >= target) hi = mid;
      else lo = mid;
    }
    return hi;
  }
}

function civilKey(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const calendars = new Map<string, Calendar>();

/** A calendar for `timeZone`, kept for reuse. Throws a RangeError for an unknown zone. */
export function calendarFor(timeZone: string): Calendar {
  let calendar = calendars.get(timeZone);
  if (!calendar) {
    calendar = new Calendar(timeZone);
    if (calendars.size > 50) calendars.clear();
    calendars.set(timeZone, calendar);
  }
  return calendar;
}

/* ── Statistics ─────────────────────────────────────────────────────────── */

/** The nearest-rank `p`-th percentile of `sorted` (ascending), or `null` when it is empty. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

const toDays = (ms: number | null) => (ms === null ? null : Math.round(ms / (DAY_MS / 100)) / 100);

/** Count, nearest-rank percentiles, mean and extremes of `values` (ms). */
export function durationStats(values: readonly number[]): DurationStats {
  const sorted = [...values].sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p85 = percentile(sorted, 85);
  const p95 = percentile(sorted, 95);
  const mean = sorted.length ? sorted.reduce((sum, each) => sum + each, 0) / sorted.length : null;
  return {
    count: sorted.length,
    p50,
    p85,
    p95,
    mean,
    min: sorted.length ? sorted[0] : null,
    max: sorted.length ? sorted[sorted.length - 1] : null,
    days: { p50: toDays(p50), p85: toDays(p85), p95: toDays(p95), mean: toDays(mean) },
  };
}

/* ── Card times ─────────────────────────────────────────────────────────── */

/** A card's lead time (ms), or `null` while it is not shipped. */
export function leadTime(card: Card): number | null {
  return card.shippedAt === null ? null : card.shippedAt - card.createdAt;
}

/** A card's cycle time (ms), or `null` while it is not shipped or if it was never in progress. */
export function cycleTime(card: Card): number | null {
  if (card.shippedAt === null || card.startedAt === null || card.startedAt > card.shippedAt) return null;
  return card.shippedAt - card.startedAt;
}

/* ── The reports ────────────────────────────────────────────────────────── */

/** What `computeMetrics` reads. */
export interface MetricsInput {
  meta: BoardMeta;
  /** Every card, archived ones included. Deleted cards are gone and count for nothing. */
  cards: readonly Card[];
  now: number;
  /** 7, 14, 30 or 90 days ending today, or `null` for all time. */
  days: number | null;
  /** A label id: only cards carrying it count. `null` for all cards. */
  label: string | null;
  timeZone: string;
}

/** The reports for one range, label and time zone. See the module comment for the definitions. */
export function computeMetrics(input: MetricsInput): Metrics {
  const { meta, now, days, label } = input;
  const calendar = calendarFor(input.timeZone);
  const cards = label === null ? input.cards : input.cards.filter((card) => card.labels.includes(label));
  const today = calendar.startOfDay(now);

  // The range: the `days` local days ending today, or from the day the first card was made.
  let start: number;
  if (days !== null) {
    start = calendar.addDays(today, -(days - 1));
  } else {
    const first = cards.reduce((min, card) => Math.min(min, card.createdAt), Infinity);
    start = Number.isFinite(first) ? calendar.startOfDay(Math.min(first, now)) : today;
  }
  const spanDays = Math.round((today - start) / DAY_MS) + 1;
  const bucket: "day" | "week" = spanDays <= DAILY_UP_TO ? "day" : "week";

  // The periods, oldest first: each local day, or each week from the Monday the range starts in.
  let starts: number[] = [];
  for (let at = bucket === "day" ? start : calendar.startOfWeek(start); at <= today; at = calendar.addDays(at, bucket === "day" ? 1 : 7)) {
    starts.push(at);
  }
  if (starts.length > MAX_BUCKETS) {
    starts = starts.slice(-MAX_BUCKETS);
    start = starts[0];
  }
  const nexts = starts.map((at) => calendar.addDays(at, bucket === "day" ? 1 : 7));
  const buckets: Bucket[] = starts.map((at) => ({ start: at, day: calendar.dayKey(at), created: 0, shipped: 0 }));
  const bucketOf = (time: number): number => {
    if (time < start || time > now) return -1;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= time) lo = mid;
      else hi = mid - 1;
    }
    return time < nexts[lo] ? lo : -1;
  };

  // Shipped and created in the range.
  const shippedCards: Metrics["shipped"]["cards"] = [];
  let created = 0;
  for (const card of cards) {
    const made = bucketOf(card.createdAt);
    if (made >= 0) {
      buckets[made].created++;
      created++;
    }
    if (card.shippedAt === null) continue;
    const shipped = bucketOf(card.shippedAt);
    if (shipped < 0) continue;
    buckets[shipped].shipped++;
    shippedCards.push({
      id: card.id,
      title: card.title,
      state: card.state,
      createdAt: card.createdAt,
      startedAt: card.startedAt,
      shippedAt: card.shippedAt,
      leadMs: leadTime(card)!,
      cycleMs: cycleTime(card),
    });
  }
  shippedCards.sort((a, b) => a.shippedAt - b.shippedAt);
  const shippedIds = new Set(shippedCards.map((card) => card.id));
  const cycles = shippedCards.flatMap((card) => (card.cycleMs === null ? [] : [card.cycleMs]));

  // Work in progress now, against each column's limit (which counts every card in it).
  const byId = new Map(cards.map((card) => [card.id, card]));
  const wip = meta.states.map((state) => {
    const ids = columnOf(meta, state.id);
    const count = ids.filter((id) => byId.has(id)).length;
    return {
      id: state.id,
      name: state.name,
      category: state.category,
      count,
      total: ids.length,
      limit: state.wipLimit,
      over: state.wipLimit !== null && ids.length > state.wipLimit,
    };
  });

  // How long each card in progress has been, since it first started.
  const doing = new Set(meta.states.filter((state) => state.category === "doing").map((state) => state.id));
  const aging = cards
    .filter((card) => !card.archived && doing.has(card.state))
    .map((card) => {
      const startedAt = card.startedAt ?? card.history[card.history.length - 1]?.at ?? card.createdAt;
      return { id: card.id, title: card.title, state: card.state, startedAt, ageMs: Math.max(0, now - startedAt) };
    })
    .sort((a, b) => b.ageMs - a.ageMs);

  return {
    range: { days, start, end: now, bucket, timeZone: calendar.timeZone, label },
    shipped: { count: shippedCards.length, cards: shippedCards },
    created,
    leadTime: durationStats(shippedCards.map((card) => card.leadMs)),
    cycleTime: { ...durationStats(cycles), skipped: shippedCards.length - cycles.length },
    buckets,
    wip,
    aging,
    flow: cumulativeFlow(meta, cards, starts.map((_, index) => Math.min(nexts[index] - 1, now))),
    timeInState: timeInState(meta, cards.filter((card) => shippedIds.has(card.id))),
  };
}

/**
 * How many cards were in each state at each of `ends`. An archived card stays in its band while
 * it is shipped and leaves the diagram while it is not; a card whose history was trimmed is left
 * out where its whereabouts are unknown. A band is drawn for each state on the board and each
 * deleted state cards were in during the range; when that is more than `MAX_FLOW_BANDS`, the bands
 * are the three categories instead, each card counted by the category its history recorded.
 */
export function cumulativeFlow(meta: BoardMeta, cards: readonly Card[], ends: readonly number[]): Metrics["flow"] {
  const zeros = () => ends.map(() => 0);
  const byState = new Map<string, { cat: Category; counts: number[] }>();
  const byCat = new Map<Category, number[]>((["todo", "doing", "done"] as const).map((cat) => [cat, zeros()]));
  for (const card of cards) {
    ends.forEach((end, index) => {
      if (card.trimmedUntil !== undefined && end < card.trimmedUntil) return;
      const entry = entryAt(card.history, end);
      if (!entry || (entry.archived && entry.cat !== "done")) return;
      let row = byState.get(entry.state);
      if (!row) byState.set(entry.state, (row = { cat: entry.cat, counts: zeros() }));
      row.counts[index]++;
      byCat.get(entry.cat)![index]++;
    });
  }
  const bands: FlowBand[] = meta.states.map((state) => ({ id: state.id, name: state.name, category: state.category, counts: byState.get(state.id)?.counts ?? zeros() }));
  for (const [id, row] of byState) {
    if (meta.states.some((state) => state.id === id)) continue;
    const retired = meta.retired.find((state) => state.id === id);
    // A deleted state is named while the board remembers it (see LIMITS.retired).
    bands.push({ id, name: retired ? `${retired.name} (deleted)` : "Deleted state", category: retired?.category ?? row.cat, counts: row.counts });
  }
  if (bands.length <= MAX_FLOW_BANDS) return { ends: [...ends], bands, byCategory: false };
  const names: Record<Category, string> = { todo: "Not started", doing: "In progress", done: "Done" };
  return { ends: [...ends], bands: (["todo", "doing", "done"] as const).map((cat) => ({ id: cat, name: names[cat], category: cat, counts: byCat.get(cat)! })), byCategory: true };
}

/**
 * The average time `shipped` cards spent in each state before they shipped, over the cards that
 * spent any time there; time archived counts nowhere. A trimmed history's dropped entries count
 * through the totals the card kept of them (`Card.spent`).
 */
export function timeInState(meta: BoardMeta, shipped: readonly Card[]): Metrics["timeInState"] {
  const totals = new Map<string, { ms: number; cards: number; cat: Category }>();
  for (const card of shipped) {
    if (card.shippedAt === null) continue;
    const perState = new Map<string, { ms: number; cat: Category }>();
    const add = (state: string, cat: Category, ms: number) => {
      const sum = perState.get(state);
      if (sum) sum.ms += ms;
      else perState.set(state, { ms, cat });
    };
    for (const spent of card.spent ?? []) {
      if (!spent.afterShip) add(spent.state, spent.cat, spent.ms);
    }
    card.history.forEach((entry, index) => {
      if (entry.at >= card.shippedAt! || entry.archived) return;
      // Once trimmed, the creation entry's own time is among the kept totals.
      if (index === 0 && card.trimmedUntil !== undefined) return;
      const until = Math.min(card.history[index + 1]?.at ?? card.shippedAt!, card.shippedAt!);
      if (until > entry.at) add(entry.state, entry.cat, until - entry.at);
    });
    for (const [state, { ms, cat }] of perState) {
      const total = totals.get(state) ?? { ms: 0, cards: 0, cat };
      total.ms += ms;
      total.cards++;
      totals.set(state, total);
    }
  }
  const known = [...meta.states, ...meta.retired.map((state) => ({ ...state, name: `${state.name} (deleted)` }))];
  const rows = known.flatMap((state) => {
    const total = totals.get(state.id);
    return total ? [{ id: state.id, name: state.name, category: state.category, cards: total.cards, meanMs: total.ms / total.cards }] : [];
  });
  for (const [id, total] of totals) {
    if (!rows.some((row) => row.id === id)) rows.push({ id, name: "Deleted state", category: total.cat, cards: total.cards, meanMs: total.ms / total.cards });
  }
  return rows;
}

/** A duration as the reports print it: "45 min", "5.2 h", "3.4 d". */
export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms > 0 && ms < 30_000) return "under 1 min";
  if (ms < 3_600_000) return `${Math.max(0, Math.round(ms / 60_000))} min`;
  if (ms < DAY_MS) return `${(ms / 3_600_000).toFixed(1)} h`;
  return `${(ms / DAY_MS).toFixed(1)} d`;
}
