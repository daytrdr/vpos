// The board's rules: what an operation may say (`parseOps`, which refuses anything malformed) and
// what it does (`applyOps`, pure). The server applies every edit through here with its own clock;
// the editor applies the same functions to show its own edits before the server answers, and then
// takes the server's result in their place.

import { isLabelColor } from "./palette.ts";
import type {
  BoardData,
  BoardMeta,
  BoardOp,
  BoardState,
  Card,
  CardFilter,
  CardSummary,
  Category,
  Conflict,
  LabelColor,
  Position,
  SpentTime,
  StateRef,
  Transition,
} from "./protocol.ts";

/** The bounds on everything the board stores. Each is enforced by `parseOps` or `applyOps`. */
export const LIMITS = {
  /** Cards, archived ones included. */
  cards: 3000,
  states: 20,
  labels: 50,
  people: 100,
  /** History entries kept per card (see `Card.trimmedUntil`). */
  history: 100,
  /** Deleted states remembered by name (their ids are never given again either way; see `BoardMeta.nextState`). */
  retired: 100,
  /** Operations in one batch. */
  ops: 200,
  title: 300,
  description: 10_000,
  stateName: 40,
  labelName: 40,
  personName: 60,
  labelsPerCard: 20,
  assigneesPerCard: 20,
  wipLimit: 999,
  /** Longest id, and longest name a reference may give. */
  id: 40,
  ref: 60,
} as const;

/** A refusal: the batch was malformed or asked something the board cannot do. Nothing was applied. */
export class BoardError extends Error {
  override name = "BoardError";
}

const ID = /^[A-Za-z0-9_-]{1,40}$/;
/** The ids of the states every board starts with. */
const STARTER_STATES = ["backlog", "todo", "doing", "review", "done"];
const CATEGORIES: readonly Category[] = ["todo", "doing", "done"];

/* ── The board a new gadget starts with ─────────────────────────────────── */

/** Backlog, To do, In progress, Review, Done; three labels; nobody yet. */
export function starterMeta(): BoardMeta {
  const states: BoardState[] = [
    { id: "backlog", name: "Backlog", category: "todo", wipLimit: null },
    { id: "todo", name: "To do", category: "todo", wipLimit: null },
    { id: "doing", name: "In progress", category: "doing", wipLimit: null },
    { id: "review", name: "Review", category: "doing", wipLimit: null },
    { id: "done", name: "Done", category: "done", wipLimit: null },
  ];
  return {
    states,
    labels: [
      { id: "bug", name: "Bug", color: "red" },
      { id: "feature", name: "Feature", color: "blue" },
      { id: "chore", name: "Chore", color: "gray" },
    ],
    people: [],
    order: Object.fromEntries(states.map((state) => [state.id, []])),
    retired: [],
    nextState: 1,
    revision: 0,
  };
}

/**
 * Whether `value` can be an id: 1 to 40 letters, digits, - or _, and not a name every object
 * answers to (`__proto__`, `constructor`, `toString` and the rest), which anything that keys an
 * object by id would trip over.
 */
export function isId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value) && !(value in Object.prototype);
}

/** Whether `key` is, or ever was, the id of a state on this board. Such a string never names a state by name. */
export function wasStateId(meta: BoardMeta, key: string): boolean {
  if (STARTER_STATES.includes(key) || meta.states.some((s) => s.id === key) || meta.retired.some((s) => s.id === key)) return true;
  const minted = /^s([1-9]\d{0,8})$/.exec(key);
  return minted !== null && Number(minted[1]) < meta.nextState;
}

/**
 * The live state `key` names, or why there is none. A string is an id; failing that, unless it is
 * or ever was a state id, a name (ignoring case). `{ id }` is an id only.
 */
export function findState(meta: BoardMeta, key: StateRef): BoardState | string {
  const stateId = typeof key === "string" ? key : key.id;
  const found = meta.states.find((s) => s.id === stateId);
  if (found) return found;
  if (wasStateId(meta, stateId)) return `state "${stateId}" was deleted.`;
  if (typeof key !== "string") return `there is no state with the id "${stateId}".`;
  return meta.states.find((s) => same(s.name, key)) ?? `there is no state "${key}".`;
}

/* ── Parsing ────────────────────────────────────────────────────────────── */

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(where: string, message: string): never {
  throw new BoardError(`${where}: ${message}`);
}

/** `value`, an object with no keys but `allowed`. */
function shape(value: unknown, where: string, allowed: readonly string[]): Obj {
  if (!isObj(value)) fail(where, "expected an object.");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(where, `unknown field "${key}". Allowed: ${allowed.join(", ")}.`);
  }
  return value;
}

/** Text that must say something: trimmed, non-empty, at most `max` characters. */
function name(value: unknown, where: string, max: number): string {
  if (typeof value !== "string") fail(where, "expected text.");
  const text = value.trim();
  if (!text) fail(where, "must not be empty.");
  if (text.length > max) fail(where, `is longer than ${max} characters.`);
  return text;
}

function text(value: unknown, where: string, max: number): string {
  if (typeof value !== "string") fail(where, "expected text.");
  if (value.length > max) fail(where, `is longer than ${max.toLocaleString("en-US")} characters.`);
  return value;
}

function id(value: unknown, where: string): string {
  if (typeof value !== "string" || !ID.test(value)) fail(where, "expected an id: 1 to 40 letters, digits, - or _.");
  if (!isId(value)) fail(where, `"${value}" is reserved; choose another id.`);
  return value;
}

/** A state, label or person named by id or by name. */
function ref(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > LIMITS.ref) fail(where, `expected an id or a name of at most ${LIMITS.ref} characters.`);
  return value;
}

/** A state named by id or name, or `{ id }`: by id only. */
function stateRef(value: unknown, where: string): StateRef {
  if (isObj(value)) return { id: id(shape(value, where, ["id"]).id, `${where}.id`) };
  return ref(value, where);
}

function refs(value: unknown, where: string, max: number): string[] {
  if (!Array.isArray(value)) fail(where, "expected a list.");
  if (value.length > max) fail(where, `may name at most ${max}.`);
  return value.map((each, index) => ref(each, `${where}[${index}]`));
}

function category(value: unknown, where: string): Category {
  if (!CATEGORIES.includes(value as Category)) fail(where, 'expected "todo", "doing" or "done".');
  return value as Category;
}

function wipLimit(value: unknown, where: string): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > LIMITS.wipLimit) fail(where, `expected a whole number from 1 to ${LIMITS.wipLimit}, or null.`);
  return value as number;
}

function index(value: unknown, where: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 100_000) fail(where, "expected a whole number from 0.");
  return value as number;
}

/** Whether `value` is a calendar date written `YYYY-MM-DD`, between 1970 and 9999. */
export function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 1970 && date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function due(value: unknown, where: string): string | null {
  if (value === null) return null;
  if (!isDate(value)) fail(where, 'expected a date written "YYYY-MM-DD", or null.');
  return value;
}

const POSITION_KEYS = ["before", "after", "at", "index"] as const;

function position(value: Obj, where: string): Position {
  const out: Position = {};
  if (value.before !== undefined) out.before = id(value.before, `${where}.before`);
  if (value.after !== undefined) out.after = id(value.after, `${where}.after`);
  if (value.at !== undefined) {
    if (value.at !== "top" && value.at !== "bottom") fail(`${where}.at`, 'expected "top" or "bottom".');
    out.at = value.at;
  }
  if (value.index !== undefined) out.index = index(value.index, `${where}.index`);
  return out;
}

/**
 * The batch `input` describes, checked field by field: any operation that is unknown, malformed,
 * out of bounds or carries a field it does not take refuses the whole batch with a `BoardError`
 * naming it. Accepts anything, since what arrives over RPC is whatever the caller sent.
 */
export function parseOps(input: unknown): BoardOp[] {
  if (!Array.isArray(input)) throw new BoardError("Expected a list of operations.");
  if (input.length > LIMITS.ops) throw new BoardError(`A batch may hold at most ${LIMITS.ops} operations.`);
  return input.map((raw, at): BoardOp => {
    const where = `ops[${at}]`;
    if (!isObj(raw) || typeof raw.op !== "string") fail(where, 'expected an object with an "op".');
    const w = `${where} (${raw.op})`;
    switch (raw.op) {
      case "addCard": {
        const op = shape(raw, w, ["op", "card", ...POSITION_KEYS]);
        const card = shape(op.card, `${w}.card`, ["id", "title", "description", "labels", "assignees", "due", "state"]);
        return {
          op: "addCard",
          card: {
            title: name(card.title, `${w}.card.title`, LIMITS.title),
            ...(card.id !== undefined && { id: id(card.id, `${w}.card.id`) }),
            ...(card.description !== undefined && { description: text(card.description, `${w}.card.description`, LIMITS.description) }),
            ...(card.labels !== undefined && { labels: refs(card.labels, `${w}.card.labels`, LIMITS.labelsPerCard) }),
            ...(card.assignees !== undefined && { assignees: refs(card.assignees, `${w}.card.assignees`, LIMITS.assigneesPerCard) }),
            ...(card.due !== undefined && { due: due(card.due, `${w}.card.due`) }),
            ...(card.state !== undefined && { state: stateRef(card.state, `${w}.card.state`) }),
          },
          ...position(op, w),
        };
      }
      case "updateCard": {
        const op = shape(raw, w, ["op", "id", "title", "description", "due", "labels", "addLabels", "removeLabels", "assignees", "addAssignees", "removeAssignees", "was"]);
        const was = op.was === undefined ? undefined : shape(op.was, `${w}.was`, ["title", "description", "due"]);
        return {
          op: "updateCard",
          id: id(op.id, `${w}.id`),
          ...(op.title !== undefined && { title: name(op.title, `${w}.title`, LIMITS.title) }),
          ...(op.description !== undefined && { description: text(op.description, `${w}.description`, LIMITS.description) }),
          ...(op.due !== undefined && { due: due(op.due, `${w}.due`) }),
          ...(op.labels !== undefined && { labels: refs(op.labels, `${w}.labels`, LIMITS.labelsPerCard) }),
          ...(op.addLabels !== undefined && { addLabels: refs(op.addLabels, `${w}.addLabels`, LIMITS.labelsPerCard) }),
          ...(op.removeLabels !== undefined && { removeLabels: refs(op.removeLabels, `${w}.removeLabels`, LIMITS.labels) }),
          ...(op.assignees !== undefined && { assignees: refs(op.assignees, `${w}.assignees`, LIMITS.assigneesPerCard) }),
          ...(op.addAssignees !== undefined && { addAssignees: refs(op.addAssignees, `${w}.addAssignees`, LIMITS.assigneesPerCard) }),
          ...(op.removeAssignees !== undefined && { removeAssignees: refs(op.removeAssignees, `${w}.removeAssignees`, LIMITS.people) }),
          ...(was && {
            was: {
              ...(was.title !== undefined && { title: text(was.title, `${w}.was.title`, LIMITS.title) }),
              ...(was.description !== undefined && { description: text(was.description, `${w}.was.description`, LIMITS.description) }),
              ...(was.due !== undefined && { due: due(was.due, `${w}.was.due`) }),
            },
          }),
        };
      }
      case "moveCard": {
        const op = shape(raw, w, ["op", "id", "state", ...POSITION_KEYS]);
        return { op: "moveCard", id: id(op.id, `${w}.id`), ...(op.state !== undefined && { state: stateRef(op.state, `${w}.state`) }), ...position(op, w) };
      }
      case "restoreCard": {
        const op = shape(raw, w, ["op", "id", "state", ...POSITION_KEYS]);
        return { op: "restoreCard", id: id(op.id, `${w}.id`), ...(op.state !== undefined && { state: stateRef(op.state, `${w}.state`) }), ...position(op, w) };
      }
      case "archiveCard":
      case "deleteCard": {
        const op = shape(raw, w, ["op", "id"]);
        return { op: raw.op, id: id(op.id, `${w}.id`) };
      }
      case "deleteLabel":
      case "removePerson": {
        const op = shape(raw, w, ["op", "id"]);
        return { op: raw.op, id: ref(op.id, `${w}.id`) };
      }
      case "addState": {
        const op = shape(raw, w, ["op", "state", "index"]);
        const state = shape(op.state, `${w}.state`, ["id", "name", "category", "wipLimit"]);
        if (state.id !== undefined) fail(`${w}.state.id`, "state ids are chosen by the board, and never given twice; leave it out and read the new id from the result's `created`.");
        return {
          op: "addState",
          state: {
            name: name(state.name, `${w}.state.name`, LIMITS.stateName),
            category: category(state.category, `${w}.state.category`),
            ...(state.wipLimit !== undefined && { wipLimit: wipLimit(state.wipLimit, `${w}.state.wipLimit`) }),
          },
          ...(op.index !== undefined && { index: index(op.index, `${w}.index`) }),
        };
      }
      case "updateState": {
        const op = shape(raw, w, ["op", "id", "name", "category", "wipLimit"]);
        return {
          op: "updateState",
          id: stateRef(op.id, `${w}.id`),
          ...(op.name !== undefined && { name: name(op.name, `${w}.name`, LIMITS.stateName) }),
          ...(op.category !== undefined && { category: category(op.category, `${w}.category`) }),
          ...(op.wipLimit !== undefined && { wipLimit: wipLimit(op.wipLimit, `${w}.wipLimit`) }),
        };
      }
      case "moveState": {
        const op = shape(raw, w, ["op", "id", "index"]);
        return { op: "moveState", id: stateRef(op.id, `${w}.id`), index: index(op.index, `${w}.index`) };
      }
      case "deleteState": {
        const op = shape(raw, w, ["op", "id", "moveTo"]);
        return { op: "deleteState", id: stateRef(op.id, `${w}.id`), ...(op.moveTo !== undefined && { moveTo: stateRef(op.moveTo, `${w}.moveTo`) }) };
      }
      case "addLabel": {
        const op = shape(raw, w, ["op", "label"]);
        const label = shape(op.label, `${w}.label`, ["id", "name", "color"]);
        if (!isLabelColor(label.color)) fail(`${w}.label.color`, "expected one of the palette's colours: gray, red, orange, amber, green, teal, blue, indigo, purple, pink.");
        return {
          op: "addLabel",
          label: { name: name(label.name, `${w}.label.name`, LIMITS.labelName), color: label.color, ...(label.id !== undefined && { id: id(label.id, `${w}.label.id`) }) },
        };
      }
      case "updateLabel": {
        const op = shape(raw, w, ["op", "id", "name", "color"]);
        if (op.color !== undefined && !isLabelColor(op.color)) fail(`${w}.color`, "expected one of the palette's colours: gray, red, orange, amber, green, teal, blue, indigo, purple, pink.");
        return {
          op: "updateLabel",
          id: ref(op.id, `${w}.id`),
          ...(op.name !== undefined && { name: name(op.name, `${w}.name`, LIMITS.labelName) }),
          ...(op.color !== undefined && { color: op.color as LabelColor }),
        };
      }
      case "addPerson": {
        const op = shape(raw, w, ["op", "person"]);
        const person = shape(op.person, `${w}.person`, ["id", "name"]);
        return { op: "addPerson", person: { name: name(person.name, `${w}.person.name`, LIMITS.personName), ...(person.id !== undefined && { id: id(person.id, `${w}.person.id`) }) } };
      }
      case "updatePerson": {
        const op = shape(raw, w, ["op", "id", "name"]);
        return { op: "updatePerson", id: ref(op.id, `${w}.id`), name: name(op.name, `${w}.name`, LIMITS.personName) };
      }
      default:
        fail(where, `unknown op "${String(raw.op).slice(0, 40)}".`);
    }
  });
}

/* ── Applying ───────────────────────────────────────────────────────────── */

/** What `applyOps` is given besides the board and the batch. */
export interface ApplyContext {
  /** The time the edit is applied (the server's clock). */
  now: number;
  /** A fresh id with `prefix`; may repeat, in which case another is asked for. */
  newId: (prefix: string) => string;
}

/** What `applyOps` did. With `conflicts`, it did nothing else: `data` is the board as given. */
export interface ApplyResult {
  data: BoardData;
  /** Ids of cards created or changed. */
  changed: string[];
  /** Ids of cards deleted. */
  removed: string[];
  metaChanged: boolean;
  /** Ids of what the batch created, in op order. */
  created: string[];
  conflicts: Conflict[];
}

/** The category `stateId` has now, or had when it was deleted; `todo` for a state the board never knew. */
export function categoryOf(meta: BoardMeta, stateId: string): Category {
  return (meta.states.find((s) => s.id === stateId) ?? meta.retired.find((s) => s.id === stateId))?.category ?? "todo";
}

/** The name of `stateId`, live or deleted. */
export function stateName(meta: BoardMeta, stateId: string): string {
  return (meta.states.find((s) => s.id === stateId) ?? meta.retired.find((s) => s.id === stateId))?.name ?? "Deleted state";
}

/** The cards in `stateId`'s column, top first; none for a state the board does not have. */
export function columnOf(meta: BoardMeta, stateId: string): string[] {
  return Object.hasOwn(meta.order, stateId) ? meta.order[stateId] : [];
}

/** The state a new card goes to when none is named: the first not-started one, else the first. */
export function defaultState(meta: BoardMeta): BoardState {
  return meta.states.find((s) => s.category === "todo") ?? meta.states[0];
}

/**
 * Append to `card`'s history that it is now in `state`, meaning `cat`, archived or not, and keep
 * `startedAt` and `shippedAt` in step: `startedAt` is set the first time it enters `doing`;
 * `shippedAt` is set when it enters `done` from outside it, kept while it stays done (moving
 * between done states, being archived), and cleared when it leaves. Entries never go back in time,
 * even if the clock does. The oldest entries after the creation go once there are more than
 * `LIMITS.history`; the time each spent in its state is folded into `spent` first (the creation
 * entry's too, the first time), so time in state survives the trimming.
 */
export function record(card: Card, state: string, cat: Category, archived: boolean, now: number): void {
  const last = card.history[card.history.length - 1];
  const at = last ? Math.max(now, last.at) : now;
  const shippedBefore = card.shippedAt;
  card.history.push({ at, state, cat, ...(archived && { archived: true as const }) });
  if (cat === "doing" && card.startedAt === null) card.startedAt = at;
  if (cat === "done") {
    if (!last || last.cat !== "done" || card.shippedAt === null) card.shippedAt = at;
  } else {
    card.shippedAt = null;
  }
  // Time after a shipping counts once the card is shipped again later, which it now is (or will be).
  if (card.shippedAt !== shippedBefore && card.spent?.some((each) => each.afterShip)) {
    const spent = card.spent;
    card.spent = [];
    for (const each of spent) addSpent(card.spent, each.state, each.cat, each.ms, false);
  }
  const excess = card.history.length - LIMITS.history;
  if (excess > 0) {
    card.spent ??= [];
    for (let index = card.trimmedUntil === undefined ? 0 : 1; index <= excess; index++) {
      const entry = card.history[index];
      const ms = card.history[index + 1].at - entry.at;
      if (entry.archived || ms <= 0) continue;
      addSpent(card.spent, entry.state, entry.cat, ms, card.shippedAt !== null && entry.at >= card.shippedAt);
    }
    card.history.splice(1, excess);
    card.trimmedUntil = card.history[1].at;
  }
}

function addSpent(spent: SpentTime[], state: string, cat: Category, ms: number, afterShip: boolean): void {
  const same_ = spent.find((each) => each.state === state && each.cat === cat && !each.afterShip === !afterShip);
  if (same_) same_.ms += ms;
  else spent.push({ state, cat, ms, ...(afterShip && { afterShip: true as const }) });
}

/** Put `cardId` into `list` where `position` says, taking it out of where it was first. */
export function place(list: string[], cardId: string, position: Position): string[] {
  const rest = list.filter((each) => each !== cardId);
  let at = rest.length;
  if (position.before !== undefined && rest.includes(position.before)) at = rest.indexOf(position.before);
  else if (position.after !== undefined && rest.includes(position.after)) at = rest.indexOf(position.after) + 1;
  else if (position.index !== undefined) at = Math.min(position.index, rest.length);
  else if (position.at === "top") at = 0;
  rest.splice(at, 0, cardId);
  return rest;
}

function same(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Apply `ops` (as `parseOps` returned them) to `data`, without changing `data`. Throws a
 * `BoardError` when an operation cannot be done (a card that does not exist, a name already
 * taken, a limit reached); answers with `conflicts` and no change when a compare-and-set failed.
 */
export function applyOps(data: BoardData, ops: BoardOp[], context: ApplyContext): ApplyResult {
  const { now } = context;
  const meta: BoardMeta = structuredClone(data.meta);
  const cards = new Map(data.cards);
  const touched = new Set<string>();
  const removed = new Set<string>();
  const created: string[] = [];
  const conflicts: Conflict[] = [];

  const fresh = (prefix: string, taken: (candidate: string) => boolean): string => {
    for (let tries = 0; tries < 50; tries++) {
      const candidate = context.newId(prefix);
      if (isId(candidate) && !taken(candidate)) return candidate;
    }
    throw new BoardError("Could not make a new id.");
  };
  const card = (cardId: string, where: string): Card => {
    const found = cards.get(cardId);
    if (!found) throw new BoardError(`${where}: there is no card "${cardId}".`);
    if (touched.has(cardId)) return found;
    const copy = structuredClone(found);
    cards.set(cardId, copy);
    touched.add(cardId);
    return copy;
  };
  // A label or person by id, else by name (names are unique, ignoring case).
  const resolve = <T extends { id: string; name: string }>(list: T[], key: string, kind: string, where: string): T => {
    const found = list.find((each) => each.id === key) ?? list.find((each) => same(each.name, key));
    if (!found) throw new BoardError(`${where}: there is no ${kind} "${key}".`);
    return found;
  };
  const stateOf = (key: StateRef, where: string): BoardState => {
    const found = findState(meta, key);
    if (typeof found === "string") throw new BoardError(`${where}: ${found}`);
    return found;
  };
  const column = (stateId: string): string[] => columnOf(meta, stateId);
  const unique = <T extends { id: string; name: string }>(list: T[], wanted: string, self: string | null, kind: string, where: string) => {
    if (list.some((each) => each.id !== self && same(each.name, wanted))) throw new BoardError(`${where}: there is already a ${kind} named "${wanted}".`);
  };
  const labelIds = (keys: string[], where: string) => keys.map((key) => resolve(meta.labels, key, "label", where).id);
  const personIds = (keys: string[], where: string) => keys.map((key) => resolve(meta.people, key, "person", where).id);
  const lastCat = (c: Card) => c.history[c.history.length - 1]?.cat ?? categoryOf(meta, c.state);
  const liveCount = () => cards.size;

  ops.forEach((op, at) => {
    const w = `ops[${at}] (${op.op})`;
    switch (op.op) {
      case "addCard": {
        if (liveCount() >= LIMITS.cards) throw new BoardError(`${w}: the board holds ${LIMITS.cards} cards, archived ones included, which is as many as it can. Delete some archived cards first.`);
        const input = op.card;
        let cardId: string;
        if (input.id !== undefined) {
          if (cards.has(input.id)) throw new BoardError(`${w}: there is already a card "${input.id}".`);
          cardId = input.id;
        } else {
          cardId = fresh("c", (candidate) => cards.has(candidate));
        }
        const state = input.state !== undefined ? stateOf(input.state, w) : defaultState(meta);
        const labels = [...new Set(labelIds(input.labels ?? [], w))];
        const assignees = [...new Set(personIds(input.assignees ?? [], w))];
        const fresh_: Card = {
          id: cardId,
          title: input.title,
          description: input.description ?? "",
          labels,
          assignees,
          due: input.due ?? null,
          state: state.id,
          archived: false,
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          shippedAt: null,
          history: [],
        };
        record(fresh_, state.id, state.category, false, now);
        fresh_.createdAt = fresh_.history[0].at;
        cards.set(cardId, fresh_);
        touched.add(cardId);
        meta.order[state.id] = place(column(state.id), cardId, op);
        created.push(cardId);
        break;
      }
      case "updateCard": {
        const c = card(op.id, w);
        for (const field of ["title", "description", "due"] as const) {
          if (op.was && Object.hasOwn(op.was, field) && op.was[field] !== c[field]) {
            conflicts.push({ id: c.id, field, current: c[field] });
          }
        }
        if (op.title !== undefined) c.title = op.title;
        if (op.description !== undefined) c.description = op.description;
        if (op.due !== undefined) c.due = op.due;
        let labels = op.labels !== undefined ? labelIds(op.labels, w) : c.labels;
        labels = [...labels, ...labelIds(op.addLabels ?? [], w)];
        const dropLabels = new Set(labelIds(op.removeLabels ?? [], w));
        labels = [...new Set(labels)].filter((each) => !dropLabels.has(each));
        if (labels.length > LIMITS.labelsPerCard) throw new BoardError(`${w}: a card may carry at most ${LIMITS.labelsPerCard} labels.`);
        c.labels = labels;
        let assignees = op.assignees !== undefined ? personIds(op.assignees, w) : c.assignees;
        assignees = [...assignees, ...personIds(op.addAssignees ?? [], w)];
        const dropPeople = new Set(personIds(op.removeAssignees ?? [], w));
        assignees = [...new Set(assignees)].filter((each) => !dropPeople.has(each));
        if (assignees.length > LIMITS.assigneesPerCard) throw new BoardError(`${w}: a card may have at most ${LIMITS.assigneesPerCard} assignees.`);
        c.assignees = assignees;
        break;
      }
      case "moveCard": {
        const c = card(op.id, w);
        if (c.archived) throw new BoardError(`${w}: card "${c.id}" is archived. Restore it first.`);
        const target = op.state !== undefined ? stateOf(op.state, w) : stateOf({ id: c.state }, w);
        if (target.id !== c.state) {
          meta.order[c.state] = column(c.state).filter((each) => each !== c.id);
          record(c, target.id, target.category, false, now);
          c.state = target.id;
        }
        meta.order[target.id] = place(column(target.id), c.id, op);
        break;
      }
      case "archiveCard": {
        const c = card(op.id, w);
        if (c.archived) break;
        meta.order[c.state] = column(c.state).filter((each) => each !== c.id);
        c.archived = true;
        record(c, c.state, lastCat(c), true, now);
        break;
      }
      case "restoreCard": {
        const c = card(op.id, w);
        if (!c.archived) throw new BoardError(`${w}: card "${c.id}" is not archived.`);
        const target = op.state !== undefined
          ? stateOf(op.state, w)
          : (meta.states.find((s) => s.id === c.state) ?? defaultState(meta));
        c.archived = false;
        c.state = target.id;
        record(c, target.id, target.category, false, now);
        meta.order[target.id] = place(column(target.id), c.id, op);
        break;
      }
      case "deleteCard": {
        const c = cards.get(op.id);
        if (!c) throw new BoardError(`${w}: there is no card "${op.id}".`);
        if (!c.archived) meta.order[c.state] = column(c.state).filter((each) => each !== c.id);
        cards.delete(op.id);
        touched.delete(op.id);
        removed.add(op.id);
        break;
      }
      case "addState": {
        if (meta.states.length >= LIMITS.states) throw new BoardError(`${w}: a board may have at most ${LIMITS.states} states.`);
        unique(meta.states, op.state.name, null, "state", w);
        // Minted from a count kept with the board, so no state id is ever given twice.
        let stateId: string;
        do stateId = `s${meta.nextState++}`;
        while (meta.states.some((s) => s.id === stateId) || meta.retired.some((s) => s.id === stateId));
        const state: BoardState = { id: stateId, name: op.state.name, category: op.state.category, wipLimit: op.state.wipLimit ?? null };
        meta.states.splice(Math.min(op.index ?? meta.states.length, meta.states.length), 0, state);
        meta.order[stateId] = [];
        created.push(stateId);
        break;
      }
      case "updateState": {
        const state = stateOf(op.id, w);
        if (op.name !== undefined) {
          unique(meta.states, op.name, state.id, "state", w);
          state.name = op.name;
        }
        if (op.wipLimit !== undefined) state.wipLimit = op.wipLimit;
        if (op.category !== undefined && op.category !== state.category) {
          state.category = op.category;
          // The cards in it are recorded as having changed meaning now, so they ship (or stop
          // being shipped) at this moment; what they were before stays as it was recorded.
          for (const cardId of column(state.id)) record(card(cardId, w), state.id, op.category, false, now);
        }
        break;
      }
      case "moveState": {
        const state = stateOf(op.id, w);
        const rest = meta.states.filter((s) => s !== state);
        rest.splice(Math.min(op.index, rest.length), 0, state);
        meta.states = rest;
        break;
      }
      case "deleteState": {
        const state = stateOf(op.id, w);
        if (meta.states.length === 1) throw new BoardError(`${w}: a board needs at least one state.`);
        const holding = column(state.id);
        let target: BoardState | null = null;
        if (op.moveTo !== undefined) {
          target = stateOf(op.moveTo, w);
          if (target.id === state.id) throw new BoardError(`${w}: cards cannot be moved to the state being deleted.`);
        } else if (holding.length) {
          throw new BoardError(`${w}: "${state.name}" holds ${holding.length} card${holding.length === 1 ? "" : "s"}; say which state they go to with moveTo.`);
        }
        for (const cardId of holding) {
          const c = card(cardId, w);
          record(c, target!.id, target!.category, false, now);
          c.state = target!.id;
          meta.order[target!.id] = place(column(target!.id), cardId, { at: "bottom" });
        }
        delete meta.order[state.id];
        meta.states = meta.states.filter((s) => s !== state);
        meta.retired = [...meta.retired, { id: state.id, name: state.name, category: state.category }].slice(-LIMITS.retired);
        break;
      }
      case "addLabel": {
        if (meta.labels.length >= LIMITS.labels) throw new BoardError(`${w}: a board may have at most ${LIMITS.labels} labels.`);
        unique(meta.labels, op.label.name, null, "label", w);
        const taken = (candidate: string) => meta.labels.some((l) => l.id === candidate);
        if (op.label.id !== undefined && taken(op.label.id)) throw new BoardError(`${w}: the id "${op.label.id}" is taken.`);
        const labelId = op.label.id ?? fresh("l", taken);
        meta.labels.push({ id: labelId, name: op.label.name, color: op.label.color });
        created.push(labelId);
        break;
      }
      case "updateLabel": {
        const label = resolve(meta.labels, op.id, "label", w);
        if (op.name !== undefined) {
          unique(meta.labels, op.name, label.id, "label", w);
          label.name = op.name;
        }
        if (op.color !== undefined) label.color = op.color;
        break;
      }
      case "deleteLabel": {
        const labelId = resolve(meta.labels, op.id, "label", w).id;
        meta.labels = meta.labels.filter((l) => l.id !== labelId);
        for (const [cardId, c] of cards) {
          if (c.labels.includes(labelId)) card(cardId, w).labels = c.labels.filter((each) => each !== labelId);
        }
        break;
      }
      case "addPerson": {
        if (meta.people.length >= LIMITS.people) throw new BoardError(`${w}: a board may list at most ${LIMITS.people} people.`);
        unique(meta.people, op.person.name, null, "person", w);
        const taken = (candidate: string) => meta.people.some((p) => p.id === candidate);
        if (op.person.id !== undefined && taken(op.person.id)) throw new BoardError(`${w}: the id "${op.person.id}" is taken.`);
        const personId = op.person.id ?? fresh("p", taken);
        meta.people.push({ id: personId, name: op.person.name });
        created.push(personId);
        break;
      }
      case "updatePerson": {
        const person = resolve(meta.people, op.id, "person", w);
        unique(meta.people, op.name, person.id, "person", w);
        person.name = op.name;
        break;
      }
      case "removePerson": {
        const personId = resolve(meta.people, op.id, "person", w).id;
        meta.people = meta.people.filter((p) => p.id !== personId);
        for (const [cardId, c] of cards) {
          if (c.assignees.includes(personId)) card(cardId, w).assignees = c.assignees.filter((each) => each !== personId);
        }
        break;
      }
    }
  });

  if (conflicts.length) return { data, changed: [], removed: [], metaChanged: false, created: [], conflicts };

  // A card counts as changed only when something about it did; then it was updated now. A card
  // deleted and made again in the batch is changed, not removed: the lists are of the end state.
  const changed: string[] = [];
  for (const cardId of touched) {
    if (!cards.has(cardId)) continue;
    const before = data.cards.get(cardId);
    const after = cards.get(cardId)!;
    if (before && JSON.stringify(before) === JSON.stringify(after)) {
      cards.set(cardId, before);
      continue;
    }
    if (before) after.updatedAt = Math.max(now, after.history[after.history.length - 1]?.at ?? now);
    changed.push(cardId);
  }
  const metaChanged = JSON.stringify(meta) !== JSON.stringify(data.meta);
  const removedIds = [...removed].filter((each) => data.cards.has(each) && !cards.has(each));
  if (!changed.length && !removedIds.length && !metaChanged) return { data, changed, removed: [], metaChanged: false, created, conflicts };
  meta.revision = data.meta.revision + 1;
  return { data: { meta, cards }, changed, removed: removedIds, metaChanged, created, conflicts };
}

/* ── Reading ────────────────────────────────────────────────────────────── */

/** A card without its history, as lists show it. */
export function summarize(card: Card): CardSummary {
  const { history: _history, trimmedUntil: _trimmed, spent: _spent, ...summary } = card;
  return summary;
}

/** Whether `card` passes `filter`, whose states, labels and people are named by id or name. */
export function matches(meta: BoardMeta, card: Card, filter: CardFilter): boolean {
  const archived = filter.archived ?? false;
  if (archived !== "all" && card.archived !== archived) return false;
  const pick = <T extends { id: string; name: string }>(list: T[], key: string | undefined) =>
    key === undefined ? undefined : (list.find((each) => each.id === key) ?? list.find((each) => same(each.name, key)))?.id ?? "\u0000none";
  const found = filter.state === undefined ? undefined : findState(meta, filter.state);
  const state = found === undefined ? undefined : typeof found === "string" ? "\u0000none" : found.id;
  if (state !== undefined && card.state !== state) return false;
  const label = pick(meta.labels, filter.label);
  if (label !== undefined && !card.labels.includes(label)) return false;
  const person = pick(meta.people, filter.assignee);
  if (person !== undefined && !card.assignees.includes(person)) return false;
  if (filter.text) {
    const needle = filter.text.toLowerCase();
    if (!card.title.toLowerCase().includes(needle) && !card.description.toLowerCase().includes(needle)) return false;
  }
  return true;
}

/** The transition in effect at `time`, or `null` before the card existed. */
export function entryAt(history: Transition[], time: number): Transition | null {
  let lo = 0;
  let hi = history.length - 1;
  let found: Transition | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (history[mid].at <= time) {
      found = history[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}
