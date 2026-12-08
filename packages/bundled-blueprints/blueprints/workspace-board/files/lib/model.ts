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
  Kind,
  Label,
  LabelColor,
  Person,
  Position,
  StatePosition,
  SpentTime,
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
  /** Deleted states remembered by name (their ids are never given again either way; see `BoardMeta.next`). */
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
  /** Longest `as` name, and longest name a reference may give. */
  id: 40,
  ref: 60,
  /** Longest `senderId` an edit may be sent under, and longest client id an editor may give. */
  senderId: 100,
  clientId: 64,
} as const;

const WIP_TEXT = new RegExp(`^\\s*([0-9]{1,${String(LIMITS.wipLimit).length}})\\s*$`);

/**
 * A WIP limit as a person typed it, read whole and never repaired: one to three ASCII digits
 * (leading zeros are fine: "007" is 7), with white space around them or not, from 1 to
 * `LIMITS.wipLimit`. The empty string, and only it, is no limit (`null`). Anything else (white
 * space alone, a sign, a decimal point, an exponent, hex, other digits, a fourth digit) is not a
 * limit, and the answer says why.
 */
export function wipLimitOf(typed: string): number | null | { invalid: string } {
  if (typed === "") return null;
  const digits = WIP_TEXT.exec(typed)?.[1];
  const value = digits === undefined ? 0 : Number(digits);
  return value >= 1 && value <= LIMITS.wipLimit ? value : { invalid: `A WIP limit is a whole number from 1 to ${LIMITS.wipLimit}, or nothing for no limit.` };
}

/** A refusal: the batch was malformed or asked something the board cannot do. Nothing was applied. */
export class BoardError extends Error {
  override name = "BoardError";
}

/** An id as the board gives them: its kind, a dash and a number from 1. */
const ID = /^(card|state|label|person)-([1-9][0-9]{0,8})$/;
/** Text in the shape of an id, in any case and with any number: never a name, so only ever an id. */
const ID_SHAPED = /^(card|state|label|person)-[0-9]+$/i;
/** A name given with `as`, and the `$name` later ops of the batch refer to it by. */
const LOCAL = /^[A-Za-z0-9_-]{1,40}$/;
const KIND_NAMES: Record<Kind, string> = { card: "card", state: "state", label: "label", person: "person" };
const CATEGORIES: readonly Category[] = ["todo", "doing", "done"];

/* ── The board a new gadget starts with ─────────────────────────────────── */

/** Backlog, To do, In progress, Review, Done; three labels; nobody yet. */
export function starterMeta(): BoardMeta {
  const states: BoardState[] = [
    { id: "state-1", name: "Backlog", category: "todo", wipLimit: null },
    { id: "state-2", name: "To do", category: "todo", wipLimit: null },
    { id: "state-3", name: "In progress", category: "doing", wipLimit: null },
    { id: "state-4", name: "Review", category: "doing", wipLimit: null },
    { id: "state-5", name: "Done", category: "done", wipLimit: null },
  ];
  return {
    states,
    labels: [
      { id: "label-1", name: "Bug", color: "red" },
      { id: "label-2", name: "Feature", color: "blue" },
      { id: "label-3", name: "Chore", color: "gray" },
    ],
    people: [],
    order: Object.fromEntries(states.map((state) => [state.id, []])),
    retired: [],
    next: { card: 1, state: 6, label: 4, person: 1 },
    revision: 0,
  };
}

/** Whether `value` is an id the board gives, of `kind` when one is named: `card-12`, `state-3`. */
export function isId(value: unknown, kind?: Kind): value is string {
  if (typeof value !== "string") return false;
  const match = ID.exec(value);
  return match !== null && (kind === undefined || match[1] === kind);
}

/** Whether `text` has the shape of an id (whatever its case or number), which no name may have. */
export function idShaped(text: string): boolean {
  return ID_SHAPED.test(text.trim());
}

/** Whether `id` is one the board has given to something of `kind` (which may since have been deleted). */
export function wasGiven(meta: BoardMeta, kind: Kind, id: string): boolean {
  const match = ID.exec(id);
  return match !== null && match[1] === kind && Number(match[2]) < meta.next[kind];
}

/**
 * The live state, label or person `key` names, or why there is none. Text in the shape of an id
 * is that id and nothing else; any other text is a name, ignoring case.
 */
export function find<T extends { id: string; name: string }>(meta: BoardMeta, kind: Exclude<Kind, "card">, key: string): T | string {
  const list = (kind === "state" ? meta.states : kind === "label" ? meta.labels : meta.people) as unknown as T[];
  if (!idShaped(key)) return list.find((each) => same(each.name, key)) ?? `there is no ${KIND_NAMES[kind]} "${key}".`;
  return list.find((each) => each.id === key) ?? (wasGiven(meta, kind, key) ? `${KIND_NAMES[kind]} "${key}" was deleted.` : `there is no ${KIND_NAMES[kind]} with the id "${key}".`);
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

/**
 * The fields `allowed` of `value`, an object a caller gave a helper (absent: none), each read on
 * its own into a new object; a field it does not take is refused, naming it. Nothing else in
 * `value` reaches what is built from it.
 */
export function fieldsOf(value: unknown, where: string, allowed: readonly string[]): Obj {
  if (value === undefined || value === null) return {};
  const given = shape(value, where, allowed);
  const fields: Obj = {};
  for (const key of allowed) if (given[key] !== undefined) fields[key] = given[key];
  return fields;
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

/** A card: its id, or `$name` for one added earlier in the batch `as` name. */
function cardRef(value: unknown, where: string): string {
  if (isId(value, "card") || (typeof value === "string" && value.startsWith("$") && LOCAL.test(value.slice(1)))) return value as string;
  fail(where, 'expected a card id such as "card-12", or "$name" for a card added earlier in the batch with as: "name".');
}

/** A state, label or person: its id, its name, or `$name`. */
function ref(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > LIMITS.ref) fail(where, `expected an id or a name of at most ${LIMITS.ref} characters.`);
  return value;
}

/** The name of a state, label or person: never in the shape of an id, nor starting with `$`. */
function entityName(value: unknown, where: string, max: number): string {
  const text = name(value, where, max);
  if (idShaped(text) || text.startsWith("$")) fail(where, `"${text}" looks like an id or a reference; choose another name.`);
  return text;
}

/** The `as` name an add op may give what it adds. */
function local(op: Obj, where: string): { as?: string } {
  if (op.as === undefined) return {};
  if (typeof op.as !== "string" || !LOCAL.test(op.as)) fail(`${where}.as`, "expected 1 to 40 letters, digits, - or _.");
  return { as: op.as };
}

/** Ids are the board's to give: an add op that brings one is refused, saying where the id comes from. */
function noId(value: Obj, where: string): void {
  if (value.id !== undefined) fail(`${where}.id`, 'ids are given by the board, never twice; leave "id" out and read the new id from the result\'s "created", or give the op as: "name" and refer to it as "$name" later in the same batch.');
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

const POSITION_KEYS = ["before", "after", "at"] as const;

// A card's place (`ends` "top" and "bottom") or a state's ("first" and "last"): at most one of its keys.
function position<P extends Position | StatePosition>(value: Obj, where: string, anchor: (value: unknown, where: string) => string, ends: readonly [string, string]): P {
  const given = POSITION_KEYS.filter((key) => value[key] !== undefined);
  if (given.length > 1) fail(where, `takes one of before, after and at, not ${given.join(" and ")}.`);
  if (value.before !== undefined) return { before: anchor(value.before, `${where}.before`) } as P;
  if (value.after !== undefined) return { after: anchor(value.after, `${where}.after`) } as P;
  if (value.at !== undefined) {
    if (!ends.includes(value.at as string)) fail(`${where}.at`, `expected "${ends[0]}" or "${ends[1]}".`);
    return { at: value.at } as P;
  }
  return {} as P;
}
const cardPosition = (value: Obj, where: string) => position<Position>(value, where, cardRef, ["top", "bottom"]);
const statePosition = (value: Obj, where: string) => position<StatePosition>(value, where, ref, ["first", "last"]);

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
        const op = shape(raw, w, ["op", "card", "as", ...POSITION_KEYS]);
        const card = shape(op.card, `${w}.card`, ["id", "title", "description", "labels", "assignees", "due", "state"]);
        noId(card, `${w}.card`);
        return {
          op: "addCard",
          card: {
            title: name(card.title, `${w}.card.title`, LIMITS.title),
            ...(card.description !== undefined && { description: text(card.description, `${w}.card.description`, LIMITS.description) }),
            ...(card.labels !== undefined && { labels: refs(card.labels, `${w}.card.labels`, LIMITS.labelsPerCard) }),
            ...(card.assignees !== undefined && { assignees: refs(card.assignees, `${w}.card.assignees`, LIMITS.assigneesPerCard) }),
            ...(card.due !== undefined && { due: due(card.due, `${w}.card.due`) }),
            ...(card.state !== undefined && { state: ref(card.state, `${w}.card.state`) }),
          },
          ...local(op, w),
          ...cardPosition(op, w),
        };
      }
      case "updateCard": {
        const op = shape(raw, w, ["op", "id", "title", "description", "due", "labels", "addLabels", "removeLabels", "assignees", "addAssignees", "removeAssignees", "was"]);
        const was = op.was === undefined ? undefined : shape(op.was, `${w}.was`, ["title", "description", "due"]);
        return {
          op: "updateCard",
          id: cardRef(op.id, `${w}.id`),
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
        return { op: "moveCard", id: cardRef(op.id, `${w}.id`), ...(op.state !== undefined && { state: ref(op.state, `${w}.state`) }), ...cardPosition(op, w) };
      }
      case "restoreCard": {
        const op = shape(raw, w, ["op", "id", "state", ...POSITION_KEYS]);
        return { op: "restoreCard", id: cardRef(op.id, `${w}.id`), ...(op.state !== undefined && { state: ref(op.state, `${w}.state`) }), ...cardPosition(op, w) };
      }
      case "archiveCard":
      case "deleteCard": {
        const op = shape(raw, w, ["op", "id"]);
        return { op: raw.op, id: cardRef(op.id, `${w}.id`) };
      }
      case "deleteLabel":
      case "removePerson": {
        const op = shape(raw, w, ["op", "id"]);
        return { op: raw.op, id: ref(op.id, `${w}.id`) };
      }
      case "addState": {
        const op = shape(raw, w, ["op", "state", "as", ...POSITION_KEYS]);
        const state = shape(op.state, `${w}.state`, ["id", "name", "category", "wipLimit"]);
        noId(state, `${w}.state`);
        return {
          op: "addState",
          state: {
            name: entityName(state.name, `${w}.state.name`, LIMITS.stateName),
            category: category(state.category, `${w}.state.category`),
            ...(state.wipLimit !== undefined && { wipLimit: wipLimit(state.wipLimit, `${w}.state.wipLimit`) }),
          },
          ...statePosition(op, w),
          ...local(op, w),
        };
      }
      case "updateState": {
        const op = shape(raw, w, ["op", "id", "name", "category", "wipLimit"]);
        return {
          op: "updateState",
          id: ref(op.id, `${w}.id`),
          ...(op.name !== undefined && { name: entityName(op.name, `${w}.name`, LIMITS.stateName) }),
          ...(op.category !== undefined && { category: category(op.category, `${w}.category`) }),
          ...(op.wipLimit !== undefined && { wipLimit: wipLimit(op.wipLimit, `${w}.wipLimit`) }),
        };
      }
      case "moveState": {
        const op = shape(raw, w, ["op", "id", ...POSITION_KEYS]);
        return { op: "moveState", id: ref(op.id, `${w}.id`), ...statePosition(op, w) };
      }
      case "deleteState": {
        const op = shape(raw, w, ["op", "id", "moveTo"]);
        return { op: "deleteState", id: ref(op.id, `${w}.id`), ...(op.moveTo !== undefined && { moveTo: ref(op.moveTo, `${w}.moveTo`) }) };
      }
      case "addLabel": {
        const op = shape(raw, w, ["op", "label", "as"]);
        const given = shape(op.label, `${w}.label`, ["id", "name", "color"]);
        noId(given, `${w}.label`);
        if (!isLabelColor(given.color)) fail(`${w}.label.color`, "expected one of the palette's colours: gray, red, orange, amber, green, teal, blue, indigo, purple, pink.");
        return { op: "addLabel", label: { name: entityName(given.name, `${w}.label.name`, LIMITS.labelName), color: given.color }, ...local(op, w) };
      }
      case "updateLabel": {
        const op = shape(raw, w, ["op", "id", "name", "color"]);
        if (op.color !== undefined && !isLabelColor(op.color)) fail(`${w}.color`, "expected one of the palette's colours: gray, red, orange, amber, green, teal, blue, indigo, purple, pink.");
        return {
          op: "updateLabel",
          id: ref(op.id, `${w}.id`),
          ...(op.name !== undefined && { name: entityName(op.name, `${w}.name`, LIMITS.labelName) }),
          ...(op.color !== undefined && { color: op.color as LabelColor }),
        };
      }
      case "addPerson": {
        const op = shape(raw, w, ["op", "person", "as"]);
        const person = shape(op.person, `${w}.person`, ["id", "name"]);
        noId(person, `${w}.person`);
        return { op: "addPerson", person: { name: entityName(person.name, `${w}.person.name`, LIMITS.personName) }, ...local(op, w) };
      }
      case "updatePerson": {
        const op = shape(raw, w, ["op", "id", "name"]);
        return { op: "updatePerson", id: ref(op.id, `${w}.id`), name: entityName(op.name, `${w}.name`, LIMITS.personName) };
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

/**
 * `list` with `id` put where `position` says (taken out of where it was first): right before or
 * after its anchor, at the top (or first), or at the bottom (or last) when nothing is said. `null`
 * when the anchor is not in `list`: the place asked for is not there, and nowhere else is it.
 */
export function place(list: readonly string[], id: string, position: Position | StatePosition): string[] | null {
  const rest = list.filter((each) => each !== id);
  const anchor = position.before ?? position.after;
  let at = position.at === "top" || position.at === "first" ? 0 : rest.length;
  if (anchor !== undefined) {
    if (!rest.includes(anchor)) return null;
    at = rest.indexOf(anchor) + (position.before !== undefined ? 0 : 1);
  }
  rest.splice(at, 0, id);
  return rest;
}

/**
 * How a refusal of a stale edit starts (after the op it names): one whose place was given by a
 * neighbour that is no longer there. A move or an add says where it goes by what was next to it
 * when it was sent; when that has moved or gone, the board refuses it rather than put it anywhere
 * else.
 */
export const STALE = "the board changed:";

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
  // Each card as it was before the batch: what `was` is checked against.
  const before = new Map<string, Card>();
  // Cards this batch added, which have no committed value for `was` to check.
  const addedHere = new Set<string>();
  // What the batch added `as` a name, for `$name`.
  const locals = new Map<string, { kind: Kind; id: string }>();

  const mint = (kind: Kind, taken: (id: string) => boolean): string => {
    let id: string;
    do id = `${kind}-${meta.next[kind]++}`;
    while (taken(id));
    return id;
  };
  const remember = (as: string | undefined, kind: Kind, id: string, where: string) => {
    created.push(id);
    if (as === undefined) return;
    if (locals.has(as)) throw new BoardError(`${where}: "${as}" already names something added earlier in this batch.`);
    locals.set(as, { kind, id });
  };
  // The id a `$name` stands for, or the key as given.
  const unlocal = (kind: Kind, key: string, where: string): string => {
    if (!key.startsWith("$")) return key;
    const found = locals.get(key.slice(1));
    if (!found || found.kind !== kind) throw new BoardError(`${where}: no ${KIND_NAMES[kind]} was added as "${key.slice(1)}" earlier in this batch.`);
    return found.id;
  };
  const cardId = (key: string, where: string) => unlocal("card", key, where);
  const card = (key: string, where: string): Card => {
    const id = cardId(key, where);
    const found = cards.get(id);
    if (!found) throw new BoardError(`${where}: ${wasGiven(meta, "card", id) ? `card "${id}" was deleted.` : `there is no card "${id}".`}`);
    if (touched.has(id)) return found;
    const copy = structuredClone(found);
    cards.set(id, copy);
    touched.add(id);
    if (!before.has(id)) before.set(id, found);
    return copy;
  };
  const lookup = <T extends { id: string; name: string }>(kind: Exclude<Kind, "card">, key: string, where: string): T => {
    const found = find<T>(meta, kind, unlocal(kind, key, where));
    if (typeof found === "string") throw new BoardError(`${where}: ${found}`);
    return found;
  };
  const stateOf = (key: string, where: string) => lookup<BoardState>("state", key, where);
  // Puts card `id` into `state`'s column where `position` says, or refuses the edit as stale.
  const putCard = (id: string, state: BoardState, position: Position, where: string) => {
    const key = position.before ?? position.after;
    const anchor = key === undefined ? undefined : cardId(key, where);
    if (anchor === id) throw new BoardError(`${where}: a card cannot be placed next to itself.`);
    const placed = place(column(state.id), id, anchor === undefined ? position : position.before !== undefined ? { before: anchor } : { after: anchor });
    if (placed) return void (meta.order[state.id] = placed);
    const other = cards.get(anchor!);
    const which = other ? `the card "${other.title}"` : `card "${anchor}"`;
    throw new BoardError(`${where}: ${STALE} ${which} is no longer in ${state.name}${other || !wasGiven(meta, "card", anchor!) ? "" : " (it was deleted)"}. Nothing was changed.`);
  };
  // Puts `state` among the columns where `position` says, or refuses the edit as stale.
  const putState = (state: BoardState, position: StatePosition, where: string) => {
    const key = position.before ?? position.after;
    let anchor: string | undefined;
    if (key !== undefined) {
      const found = find<BoardState>(meta, "state", unlocal("state", key, where));
      if (typeof found === "string") {
        if (!/was deleted/.test(found)) throw new BoardError(`${where}: ${found}`);
        throw new BoardError(`${where}: ${STALE} ${found.replace(/\.$/, "")}, so it is not beside it any more. Nothing was changed.`);
      }
      if (found.id === state.id) throw new BoardError(`${where}: a state cannot be placed next to itself.`);
      anchor = found.id;
    }
    const ids = place(meta.states.map((each) => each.id), state.id, anchor === undefined ? position : position.before !== undefined ? { before: anchor } : { after: anchor })!;
    meta.states = ids.map((id) => (id === state.id ? state : meta.states.find((each) => each.id === id)!));
  };
  const column = (stateId: string): string[] => columnOf(meta, stateId);
  const unique = <T extends { id: string; name: string }>(list: T[], wanted: string, self: string | null, kind: string, where: string) => {
    if (list.some((each) => each.id !== self && same(each.name, wanted))) throw new BoardError(`${where}: there is already a ${kind} named "${wanted}".`);
  };
  const labelIds = (keys: string[], where: string) => keys.map((key) => lookup<Label>("label", key, where).id);
  const personIds = (keys: string[], where: string) => keys.map((key) => lookup<Person>("person", key, where).id);
  const lastCat = (c: Card) => c.history[c.history.length - 1]?.cat ?? categoryOf(meta, c.state);

  ops.forEach((op, at) => {
    const w = `ops[${at}] (${op.op})`;
    switch (op.op) {
      case "addCard": {
        if (cards.size >= LIMITS.cards) throw new BoardError(`${w}: the board holds ${LIMITS.cards} cards, archived ones included, which is as many as it can. Delete some archived cards first.`);
        const input = op.card;
        const state = input.state !== undefined ? stateOf(input.state, w) : defaultState(meta);
        const labels = [...new Set(labelIds(input.labels ?? [], w))];
        const assignees = [...new Set(personIds(input.assignees ?? [], w))];
        const cardId_ = mint("card", (id) => cards.has(id));
        const fresh: Card = {
          id: cardId_,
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
        record(fresh, state.id, state.category, false, now);
        fresh.createdAt = fresh.history[0].at;
        cards.set(cardId_, fresh);
        touched.add(cardId_);
        addedHere.add(cardId_);
        putCard(cardId_, state, op, w);
        remember(op.as, "card", cardId_, w);
        break;
      }
      case "updateCard": {
        const c = card(op.id, w);
        if (op.was && addedHere.has(c.id)) {
          throw new BoardError(`${w}: "was" checks a card against the board as it was before the batch, and this card is added by the same batch, so there is nothing stored to check. Leave "was" out.`);
        }
        const base = before.get(c.id)!;
        for (const field of ["title", "description", "due"] as const) {
          if (op.was && Object.hasOwn(op.was, field) && op.was[field] !== base[field]) {
            conflicts.push({ id: c.id, field, current: base[field] });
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
        const target = op.state !== undefined ? stateOf(op.state, w) : stateOf(c.state, w);
        if (target.id !== c.state) {
          meta.order[c.state] = column(c.state).filter((each) => each !== c.id);
          record(c, target.id, target.category, false, now);
          c.state = target.id;
        }
        putCard(c.id, target, op, w);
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
        putCard(c.id, target, op, w);
        break;
      }
      case "deleteCard": {
        const c = card(op.id, w);
        if (!c.archived) meta.order[c.state] = column(c.state).filter((each) => each !== c.id);
        cards.delete(c.id);
        touched.delete(c.id);
        removed.add(c.id);
        break;
      }
      case "addState": {
        if (meta.states.length >= LIMITS.states) throw new BoardError(`${w}: a board may have at most ${LIMITS.states} states.`);
        unique(meta.states, op.state.name, null, "state", w);
        const stateId = mint("state", (id) => meta.states.some((s) => s.id === id) || meta.retired.some((s) => s.id === id));
        const state: BoardState = { id: stateId, name: op.state.name, category: op.state.category, wipLimit: op.state.wipLimit ?? null };
        meta.states.push(state);
        putState(state, op, w);
        meta.order[stateId] = [];
        remember(op.as, "state", stateId, w);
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
          for (const id of column(state.id)) record(card(id, w), state.id, op.category, false, now);
        }
        break;
      }
      case "moveState": {
        putState(stateOf(op.id, w), op, w);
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
        for (const id of holding) {
          const c = card(id, w);
          record(c, target!.id, target!.category, false, now);
          c.state = target!.id;
          meta.order[target!.id] = [...column(target!.id), id];
        }
        delete meta.order[state.id];
        meta.states = meta.states.filter((s) => s !== state);
        meta.retired = [...meta.retired, { id: state.id, name: state.name, category: state.category }].slice(-LIMITS.retired);
        break;
      }
      case "addLabel": {
        if (meta.labels.length >= LIMITS.labels) throw new BoardError(`${w}: a board may have at most ${LIMITS.labels} labels.`);
        unique(meta.labels, op.label.name, null, "label", w);
        const labelId = mint("label", (id) => meta.labels.some((l) => l.id === id));
        meta.labels.push({ id: labelId, name: op.label.name, color: op.label.color });
        remember(op.as, "label", labelId, w);
        break;
      }
      case "updateLabel": {
        const found = lookup<Label>("label", op.id, w);
        if (op.name !== undefined) {
          unique(meta.labels, op.name, found.id, "label", w);
          found.name = op.name;
        }
        if (op.color !== undefined) found.color = op.color;
        break;
      }
      case "deleteLabel": {
        const labelId = lookup<Label>("label", op.id, w).id;
        meta.labels = meta.labels.filter((l) => l.id !== labelId);
        for (const [id, c] of cards) {
          if (c.labels.includes(labelId)) card(id, w).labels = c.labels.filter((each) => each !== labelId);
        }
        break;
      }
      case "addPerson": {
        if (meta.people.length >= LIMITS.people) throw new BoardError(`${w}: a board may list at most ${LIMITS.people} people.`);
        unique(meta.people, op.person.name, null, "person", w);
        const personId = mint("person", (id) => meta.people.some((p) => p.id === id));
        meta.people.push({ id: personId, name: op.person.name });
        remember(op.as, "person", personId, w);
        break;
      }
      case "updatePerson": {
        const person = lookup<Person>("person", op.id, w);
        unique(meta.people, op.name, person.id, "person", w);
        person.name = op.name;
        break;
      }
      case "removePerson": {
        const personId = lookup<Person>("person", op.id, w).id;
        meta.people = meta.people.filter((p) => p.id !== personId);
        for (const [id, c] of cards) {
          if (c.assignees.includes(personId)) card(id, w).assignees = c.assignees.filter((each) => each !== personId);
        }
        break;
      }
    }
  });

  if (conflicts.length) return { data, changed: [], removed: [], metaChanged: false, created: [], conflicts };

  // A card counts as changed only when something about it did; then it was updated now.
  const changed: string[] = [];
  for (const id of touched) {
    const was = data.cards.get(id);
    const after = cards.get(id)!;
    if (was && JSON.stringify(was) === JSON.stringify(after)) {
      cards.set(id, was);
      continue;
    }
    if (was) after.updatedAt = Math.max(now, after.history[after.history.length - 1]?.at ?? now);
    changed.push(id);
  }
  const gone = [...removed].filter((id) => data.cards.has(id));
  // Ids given are never given again, so the count moving is a change even when what was added is gone.
  const metaChanged = JSON.stringify(meta) !== JSON.stringify(data.meta);
  if (!changed.length && !gone.length && !metaChanged) return { data, changed, removed: [], metaChanged: false, created, conflicts };
  meta.revision = data.meta.revision + 1;
  return { data: { meta, cards }, changed, removed: gone, metaChanged, created, conflicts };
}

/* ── Reading ────────────────────────────────────────────────────────────── */

/** A card without its history, as lists show it. */
export function summarize(card: Card): CardSummary {
  const { history: _history, trimmedUntil: _trimmed, spent: _spent, ...summary } = card;
  return summary;
}

/**
 * Whether `card` passes `filter`. A state, label or person is named by id or by name; an id is
 * taken as it is, so a deleted state's id still finds the archived cards that carry it.
 */
export function matches(meta: BoardMeta, card: Card, filter: CardFilter): boolean {
  const archived = filter.archived ?? false;
  if (archived !== "all" && card.archived !== archived) return false;
  const pick = (kind: "state" | "label" | "person", key: string | undefined): string | undefined => {
    if (key === undefined) return undefined;
    if (idShaped(key)) return key.trim();
    const found = find(meta, kind, key);
    return typeof found === "string" ? "\u0000none" : found.id;
  };
  const state = pick("state", filter.state);
  if (state !== undefined && card.state !== state) return false;
  const label = pick("label", filter.label);
  if (label !== undefined && !card.labels.includes(label)) return false;
  const person = pick("person", filter.assignee);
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
