// The board's Durable Object. It keeps the board in storage (one key for the columns, labels and
// people, one per card), applies every edit through lib/model.ts in the mutation queue with its
// own clock, tells every open editor what changed, relays who is here, and answers the reports
// (lib/metrics.ts) and the CSV export (lib/csv.ts). The queue and the subscriber registry are the
// sync library's.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { type Collaborator, MutationQueue, SubscriberRegistry, normalizeCollaborator } from "@gadgets/bundled-blueprints/libraries/sync/server";
import { boardCsv } from "./lib/csv.ts";
import { RANGES, calendarFor, computeMetrics } from "./lib/metrics.ts";
import { BoardError, LIMITS, applyOps, columnOf, fieldsOf, isId, matches, parseOps, record, starterMeta, summarize } from "./lib/model.ts";
import type {
  AnsweredEdit,
  BoardData,
  Kind,
  BoardMeta,
  BoardOp,
  BoardState,
  Card,
  CardFilter,
  CardInput,
  CardPatch,
  CardSummary,
  Category,
  ChangeEvent,
  Conflict,
  EditResult,
  GadgetStub,
  Label,
  LabelColor,
  Metrics,
  MetricsOptions,
  Person,
  Position,
  Pulse,
  Snapshot,
  StatePosition,
  Subscriber,
} from "./lib/protocol.ts";

/* ── Storage ────────────────────────────────────────────────────────────── */

const META_KEY = "meta";
const CARD_PREFIX = "card:";
const cardKey = (id: string) => CARD_PREFIX + id;
// How the board answered each sender's edits, to answer a retry of one the same (see `EditResult`): one key per sender.
const ANSWERED_PREFIX = "answered:";
/** The most text the board keeps, as JSON, cards and all: an edit that would pass it is refused. */
const MAX_BOARD_CHARS = 3_000_000;
// The storage API reads, writes and deletes at most 128 keys in one call.
const KEY_BATCH = 100;
const LIST_PAGE = 500;
/**
 * How many answered edits are remembered for each sender (the newest, and no more than fit in
 * `chars` of JSON, well under the 128 KiB a stored value may hold), and for how many senders (those
 * that edited last). A retry of an edit older than that, or from a sender forgotten, is taken as a
 * new edit: a page has far fewer edits than that unanswered at once.
 */
export const ANSWERS_KEPT = { perSender: 100, senders: 50, chars: 60_000 };

/**
 * An answer as stored: a conflict is kept as the field it was on, not the text, which is read from
 * the board when the answer is given again (so that a record stays within `ANSWERS_KEPT.chars`: one
 * batch's conflicts could hold 200 descriptions).
 */
type StoredAnswer = Omit<AnsweredEdit, "conflicts"> & { conflicts?: Omit<Conflict, "current">[] };

/**
 * A sender's answered edits as stored: `at`, the place of its last answer among all the senders'
 * answers (counting up, so the senders' order survives a restart, ties impossible), and the edits,
 * oldest first.
 */
interface AnsweredRecord {
  at: number;
  edits: StoredAnswer[];
}

// What a caller gave as `senderId`: nothing, or text of 1 to `LIMITS.senderId` characters, taken
// whole. Longer is refused, never shortened: two ids that differ anywhere name two edits.
function senderIdOf(senderId: unknown): string | undefined {
  if (senderId === undefined || senderId === null) return undefined;
  if (typeof senderId !== "string" || !senderId || senderId.length > LIMITS.senderId) throw new BoardError(`senderId must be text of 1 to ${LIMITS.senderId} characters.`);
  return senderId;
}

// The fields each helper takes from an object it is given; anything else is refused, by name.
const CARD_FIELDS = ["title", "description", "labels", "assignees", "due", "state"] as const;
const CARD_PATCH = ["title", "description", "due", "labels", "addLabels", "removeLabels", "assignees", "addAssignees", "removeAssignees", "was"] as const;
const POSITION = ["before", "after", "at"] as const;
const STATE_FIELDS = ["name", "category", "wipLimit"] as const;
const LABEL_FIELDS = ["name", "color"] as const;

// A colour the presence list can draw: `#` and 3, 4, 6 or 8 hex digits, or `hsl()`.
function isColor(value: unknown): value is string {
  return typeof value === "string" && (!value.startsWith("#") || /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) && normalizeCollaborator({ color: value }).color === value;
}

// A client id as an editor gave it: text of at most `LIMITS.clientId` characters, taken whole.
function clientIdOf(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length > LIMITS.clientId) throw new BoardError(`${where}: clientId must be text of at most ${LIMITS.clientId} characters.`);
  return value;
}

// Who an editor says it is, taken as given: refused, never shortened or replaced, when it is not
// what the board takes (an object of a client id of at most `LIMITS.clientId` characters, a name of
// at most `LIMITS.personName` once its surrounding white space is trimmed, and a colour the presence
// list can draw). No name is the guest name, and no colour the default one.
function editorOf(input: unknown, where: string): Collaborator {
  const { clientId = "", name = "", color } = fieldsOf(input, where, ["clientId", "name", "color"]);
  const id = clientIdOf(clientId, where);
  if (typeof name !== "string" || name.trim().length > LIMITS.personName) throw new BoardError(`${where}: name must be text of at most ${LIMITS.personName} characters.`);
  if (color !== undefined && !isColor(color)) throw new BoardError(`${where}: color must be a #hex colour of 3, 4, 6 or 8 digits, or hsl().`);
  const fallback = normalizeCollaborator({ clientId: id });
  return { clientId: id, name: name.trim() || fallback.name, color: color ?? fallback.color };
}

// Who sent an edit named `senderId`: the part before its last colon (a page's client id), or all of it.
function senderOf(senderId: string): string {
  const colon = senderId.lastIndexOf(":");
  return colon > 0 ? senderId.slice(0, colon) : senderId;
}

/** The senders' records with one more answer, and the writes and deletes that store them. */
interface Remembered {
  answered: Map<string, AnsweredRecord>;
  writes: [string, AnsweredRecord][];
  deletes: string[];
}

/** Who an open editor is, as the others are told: kept up to date by `setPresence`. */
interface Present {
  clientId: string;
  name: string;
  color: string;
  cardId: string | null;
}

type Env = Record<string, unknown>;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

const charsOf = (value: unknown) => JSON.stringify(value).length;

/**
 * The board as storage held it, made consistent again in case storage was damaged (a value changed
 * by hand). `cards` is keyed by the id in each card's storage key; `named` is every other id
 * storage holds (the ids the remembered answers say their edits created).
 * Afterwards: each kind's count is past every id of that kind stored anywhere (storage keys, cards,
 * archived cards, histories, kept time, columns, remembered answers), so that no id is given twice
 * (a retry answered from memory names only what its edit made) and no new card's
 * write lands on a key that holds another; a card whose key does not name its own id is given a
 * new id past the count, so that each card is stored once under its id (`moved` lists the keys
 * given up); each card not archived is in exactly one column, its own state's, which is a state
 * the board has (a card whose state is gone is moved, with a history entry, to the first state);
 * no column names a card that is not there; and cards carry only labels and people the board has.
 * Changes `cards` in place; answers the board's meta, whether it changed, the ids of the cards it
 * changed, and the old keys of the cards it gave new ids, to be written back.
 */
export function repair(meta: BoardMeta, cards: Map<string, Card>, now: number, named: Iterable<string> = []): { meta: BoardMeta; metaChanged: boolean; changed: string[]; moved: string[] } {
  const fixed = structuredClone(meta);
  const changed = new Set<string>();
  const moved: string[] = [];
  // Every id stored anywhere, whatever it is stored as, so that no count gives one out again:
  // each card's key and its own id, a card's state, labels and people (before the ones the board
  // lacks are dropped below), the states in its history and kept time, the columns' keys and
  // the cards they name, and what the remembered answers say was created.
  const referenced = new Set<string>([
    ...named,
    ...[...fixed.states, ...fixed.retired].map((state) => state.id),
    ...fixed.labels.map((label) => label.id),
    ...fixed.people.map((person) => person.id),
    ...Object.keys(fixed.order),
    ...Object.values(fixed.order).flat(),
  ]);
  for (const [key, card] of cards) {
    for (const id of [key, card.id, card.state, ...card.labels, ...card.assignees]) referenced.add(id);
    for (const entry of card.history) referenced.add(entry.state);
    for (const entry of card.spent ?? []) referenced.add(entry.state);
  }
  for (const kind of Object.keys(fixed.next) as Kind[]) {
    for (const id of referenced) {
      if (isId(id, kind)) fixed.next[kind] = Math.max(fixed.next[kind], Number(id.slice(kind.length + 1)) + 1);
    }
  }
  // A card stored under a key that is not its id (or not an id at all) gets a new one, past every id given.
  for (const [key, card] of [...cards]) {
    if (key === card.id && isId(key, "card")) continue;
    const id = `card-${fixed.next.card++}`;
    cards.delete(key);
    cards.set(id, { ...structuredClone(card), id });
    moved.push(key);
    changed.add(id);
  }
  if (!fixed.states.length) fixed.states.push({ id: `state-${fixed.next.state++}`, name: "Backlog", category: "todo", wipLimit: null });
  const labels = new Set(fixed.labels.map((label) => label.id));
  const people = new Set(fixed.people.map((person) => person.id));
  for (const [id, stored] of cards) {
    let card = stored;
    const edit = () => {
      if (card === stored) cards.set(id, (card = structuredClone(stored)));
      changed.add(id);
      return card;
    };
    if (!card.archived && !fixed.states.some((state) => state.id === card.state)) {
      const to = fixed.states[0];
      record(edit(), to.id, to.category, false, now);
      card.state = to.id;
    }
    if (card.labels.some((each) => !labels.has(each))) edit().labels = card.labels.filter((each) => labels.has(each));
    if (card.assignees.some((each) => !people.has(each))) edit().assignees = card.assignees.filter((each) => people.has(each));
  }
  const stored = fixed.order;
  const placed = new Set<string>();
  fixed.order = Object.fromEntries(fixed.states.map((state) => [
    state.id,
    (Object.hasOwn(stored, state.id) ? stored[state.id] : []).filter((id) => {
      const card = cards.get(id);
      if (!card || card.archived || card.state !== state.id || placed.has(id)) return false;
      placed.add(id);
      return true;
    }),
  ]));
  for (const card of cards.values()) {
    if (!card.archived && !placed.has(card.id)) fixed.order[card.state].push(card.id);
  }
  const metaChanged = JSON.stringify(fixed.next) !== JSON.stringify(meta.next)
    || fixed.states.length !== meta.states.length
    || Object.keys(meta.order).length !== fixed.states.length
    || fixed.states.some((state) => !Object.hasOwn(meta.order, state.id) || meta.order[state.id].join() !== fixed.order[state.id].join());
  return { meta: fixed, metaChanged, changed: [...changed], moved };
}

/* ── The Durable Object ─────────────────────────────────────────────────── */

export class Gadget extends DurableObject<Env, unknown> implements GadgetStub {
  mutations = new MutationQueue();
  subscribers = new SubscriberRegistry<Subscriber, Present>({
    // A newcomer hears of each person already here with the card they have open.
    join: (subscriber, who) => subscriber({ type: "presence", presence: { type: "cursor", ...who } }),
    leave: (subscriber, who) => subscriber({ type: "presence", presence: { type: "leave", clientId: who.clientId } }),
  });

  #data: BoardData = { meta: starterMeta(), cards: new Map() };
  // Each card's stored size, and the board's, kept to bound what is stored.
  #sizes = new Map<string, number>();
  #chars = 0;
  // The editors' subscriptions by client id.
  #editors = new Map<string, Subscriber>();
  // How the board answered each sender's edits, as stored under `answered:<sender>` (see `ANSWERS_KEPT`).
  #answered = new Map<string, AnsweredRecord>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(() => this.#load());
  }

  // Reads the whole board into memory, where every read is answered from and every edit applied.
  // A start that cannot read it fails, and the next call starts the object again.
  async #load(): Promise<void> {
    const meta = (await this.ctx.storage.get<BoardMeta>(META_KEY)) ?? starterMeta();
    // Each card by the id its key names, so that a key holding another card's id is seen (see `repair`).
    const cards = new Map<string, Card>();
    let startAfter: string | undefined;
    for (;;) {
      const page = await this.ctx.storage.list<Card>({ prefix: CARD_PREFIX, limit: LIST_PAGE, ...(startAfter !== undefined && { startAfter }) });
      for (const [key, card] of page) {
        cards.set(key.slice(CARD_PREFIX.length), card);
        startAfter = key;
      }
      if (page.size < LIST_PAGE) break;
    }
    const answered = await this.ctx.storage.list<AnsweredRecord>({ prefix: ANSWERED_PREFIX });
    // In the order the senders were last answered (storage lists them by key), the order eviction goes by.
    this.#answered = new Map([...answered].toSorted(([, a], [, b]) => a.at - b.at).map(([key, record]) => [key.slice(ANSWERED_PREFIX.length), record]));
    const repaired = repair(meta, cards, Date.now(), [...this.#answered.values()].flatMap((record) => record.edits.flatMap((edit) => edit.created)));
    if (repaired.metaChanged || repaired.changed.length || repaired.moved.length) {
      const writes = [[META_KEY, repaired.meta] as const, ...repaired.changed.map((id) => [cardKey(id), cards.get(id)] as const)];
      // Every put and delete issued together, with no await between them: the runtime commits
      // them as one, so a start that stops part way stores all of the repair or none of it.
      await Promise.all([
        ...chunks(writes, KEY_BATCH).map((batch) => this.ctx.storage.put(Object.fromEntries(batch))),
        ...chunks(repaired.moved.map(cardKey), KEY_BATCH).map((batch) => this.ctx.storage.delete(batch)),
      ]);
    }
    this.#data = { meta: repaired.meta, cards };
    this.#sizes = new Map([...cards].map(([id, card]) => [id, charsOf(card)]));
    this.#chars = charsOf(this.#data.meta) + [...this.#sizes.values()].reduce((sum, each) => sum + each, 0);
  }

  #broadcast(event: ChangeEvent): void {
    this.subscribers.broadcast((send) => send(event));
  }

  /* ── Editing ──────────────────────────────────────────────────────────── */

  // Every edit goes through here, in the queue's order. The batch is checked before it queues (a
  // malformed one is refused there, the same each time it is sent); it is applied to the board as
  // the edits before it left it, with the server's clock; what it changed, and the record of the
  // answer under its sender id, are written in one batch of storage calls issued together (which
  // the runtime commits atomically), and only then taken as the board and told to the editors. An
  // edit under a sender id is answered once: whether it changed the board, changed nothing, met a
  // conflict or was refused, the answer is remembered (see `ANSWERS_KEPT`), and the same id sent
  // again gets the same answer without being applied again.
  async #edit(input: unknown, senderId?: unknown): Promise<EditResult> {
    const ops = parseOps(input);
    const sender = senderIdOf(senderId);
    return this.mutations.run(async () => {
      const done = sender === undefined ? undefined : this.#answered.get(senderOf(sender))?.edits.find((each) => each.senderId === sender);
      if (done) {
        if (done.refused !== undefined) throw new BoardError(done.refused);
        const { revision, created, conflicts = [] } = this.#answerOf(done);
        return { revision, created, conflicts, change: null };
      }
      let result: ReturnType<typeof applyOps>;
      let sizes = this.#sizes;
      let chars = this.#chars;
      try {
        result = applyOps(this.#data, ops, { now: Date.now() });
        if (!result.conflicts.length && result.data !== this.#data) {
          sizes = new Map(this.#sizes);
          for (const id of result.changed) sizes.set(id, charsOf(result.data.cards.get(id)));
          for (const id of result.removed) sizes.delete(id);
          chars = charsOf(result.data.meta) + [...sizes.values()].reduce((sum, each) => sum + each, 0);
          if (chars > MAX_BOARD_CHARS && chars > this.#chars) {
            throw new BoardError(`The board is too large to save this: it would hold ${chars.toLocaleString("en-US")} characters, more than ${MAX_BOARD_CHARS.toLocaleString("en-US")}. Shorten descriptions or delete archived cards.`);
          }
        }
      } catch (error) {
        if (sender !== undefined && error instanceof BoardError) {
          await this.#store([], [], this.#remember({ senderId: sender, revision: this.#data.meta.revision, created: [], refused: error.message }));
        }
        throw error;
      }
      const revision = result.data.meta.revision;
      const changed = !result.conflicts.length && result.data !== this.#data;
      const created = changed ? result.created : [];
      const remembered = sender === undefined ? undefined : this.#remember({ senderId: sender, revision, created, ...(result.conflicts.length > 0 && { conflicts: result.conflicts.map(({ id, field }) => ({ id, field })) }) });
      if (!changed) {
        if (remembered) await this.#store([], [], remembered);
        return { revision, created, conflicts: result.conflicts, change: null };
      }
      const { meta, cards } = result.data;
      await this.#store([[META_KEY, meta], ...result.changed.map((id) => [cardKey(id), cards.get(id)] as const)], result.removed.map(cardKey), remembered);

      this.#data = result.data;
      this.#sizes = sizes;
      this.#chars = chars;
      const change: ChangeEvent = {
        type: "change",
        revision,
        ...(result.metaChanged && { meta }),
        cards: result.changed.map((id) => cards.get(id)!),
        removed: result.removed,
        ...(sender !== undefined && { senderId: sender }),
        created: result.created,
      };
      this.#broadcast(change);
      return { revision, created: result.created, conflicts: [], change };
    });
  }

  // A remembered answer as it is given again: a conflict with the board's text as it is now (and
  // the revision that text is from).
  #answerOf(stored: StoredAnswer): AnsweredEdit {
    if (!stored.conflicts) return stored as AnsweredEdit;
    const { cards, meta } = this.#data;
    return { ...stored, revision: meta.revision, conflicts: stored.conflicts.map(({ id, field }) => ({ id, field, current: cards.get(id)?.[field] ?? null })) };
  }

  // The senders' records with `answer` added to its sender's, the oldest forgotten past the bounds.
  // One answer is far within `ANSWERS_KEPT.chars` (a refusal's reason, ids, conflicts' fields), so
  // a record never passes it.
  #remember(answer: StoredAnswer): Remembered {
    const answered = new Map(this.#answered);
    const from = senderOf(answer.senderId);
    const edits = [...(answered.get(from)?.edits ?? []), answer].slice(-ANSWERS_KEPT.perSender);
    while (JSON.stringify(edits).length > ANSWERS_KEPT.chars) edits.shift();
    const record: AnsweredRecord = { at: ([...answered.values()].at(-1)?.at ?? 0) + 1, edits };
    answered.delete(from);
    answered.set(from, record);
    // The senders answered least recently are forgotten past the bound (the map is in the order they were last answered).
    const deletes: string[] = [];
    for (const old of [...answered.keys()].slice(0, Math.max(0, answered.size - ANSWERS_KEPT.senders))) {
      answered.delete(old);
      deletes.push(ANSWERED_PREFIX + old);
    }
    return { answered, writes: [[ANSWERED_PREFIX + from, record]], deletes };
  }

  // Stores `writes` and `deletes`, with the answer remembered if there is one, as one commit: every
  // put and delete issued together with no await between them, which the runtime submits
  // atomically (all of them are stored, or none). Only once it is stored is the answer remembered here.
  async #store(writes: (readonly [string, unknown])[], deletes: string[], remembered?: Remembered): Promise<void> {
    const puts = [...writes, ...(remembered?.writes ?? [])];
    const gone = [...deletes, ...(remembered?.deletes ?? [])];
    await Promise.all([
      ...chunks(puts, KEY_BATCH).map((batch) => this.ctx.storage.put(Object.fromEntries(batch))),
      ...chunks(gone, KEY_BATCH).map((batch) => this.ctx.storage.delete(batch)),
    ]);
    if (remembered) this.#answered = remembered.answered;
  }

  /**
   * Apply a batch of operations: all of them, or none when one is refused (see README.md). With
   * `senderId`, a batch the board already answered under that id is answered the same again, and
   * not applied again.
   */
  applyOps(ops: BoardOp[], senderId?: string): Promise<EditResult> {
    return this.#edit(ops, senderId);
  }

  /** Add a card; `result.created[0]` is its id. */
  async addCard(card: CardInput, position?: Position): Promise<EditResult> {
    return this.#edit([{ ...fieldsOf(position, "addCard: position", POSITION), op: "addCard", card: fieldsOf(card, "addCard: card", CARD_FIELDS) }]);
  }

  /** Change a card's fields; label and assignee lists may be replaced, added to or taken from. */
  async updateCard(id: string, patch: CardPatch): Promise<EditResult> {
    return this.#edit([{ ...fieldsOf(patch, "updateCard: patch", CARD_PATCH), op: "updateCard", id }]);
  }

  /**
   * Move a card to `state` (default: its own column), where `position` says (default: the bottom).
   * A position by a neighbour that is no longer in that column is refused as stale (see `Position`).
   */
  async moveCard(id: string, state?: string, position?: Position): Promise<EditResult> {
    return this.#edit([{ ...fieldsOf(position, "moveCard: position", POSITION), op: "moveCard", id, ...(state !== undefined && { state }) }]);
  }

  archiveCard(id: string): Promise<EditResult> {
    return this.#edit([{ op: "archiveCard", id }]);
  }

  async restoreCard(id: string, state?: string, position?: Position): Promise<EditResult> {
    return this.#edit([{ ...fieldsOf(position, "restoreCard: position", POSITION), op: "restoreCard", id, ...(state !== undefined && { state }) }]);
  }

  deleteCard(id: string): Promise<EditResult> {
    return this.#edit([{ op: "deleteCard", id }]);
  }

  /** Add a state where `position` says (default: last); `result.created[0]` is its id. */
  async addState(state: { name: string; category: Category; wipLimit?: number | null }, position?: StatePosition): Promise<EditResult> {
    return this.#edit([{ ...fieldsOf(position, "addState: position", POSITION), op: "addState", state: fieldsOf(state, "addState: state", STATE_FIELDS) }]);
  }

  async updateState(id: string, patch: { name?: string; category?: Category; wipLimit?: number | null }): Promise<EditResult> {
    return this.#edit([{ ...fieldsOf(patch, "updateState: patch", STATE_FIELDS), op: "updateState", id }]);
  }

  /** Move a state before or after another, or first or last (see `StatePosition`). */
  async moveState(id: string, position: StatePosition): Promise<EditResult> {
    return this.#edit([{ ...fieldsOf(position, "moveState: position", POSITION), op: "moveState", id }]);
  }

  deleteState(id: string, moveTo?: string): Promise<EditResult> {
    return this.#edit([{ op: "deleteState", id, ...(moveTo !== undefined && { moveTo }) }]);
  }

  async addLabel(label: { name: string; color: LabelColor }): Promise<EditResult> {
    return this.#edit([{ op: "addLabel", label: fieldsOf(label, "addLabel: label", LABEL_FIELDS) }]);
  }

  async updateLabel(id: string, patch: { name?: string; color?: LabelColor }): Promise<EditResult> {
    return this.#edit([{ ...fieldsOf(patch, "updateLabel: patch", LABEL_FIELDS), op: "updateLabel", id }]);
  }

  deleteLabel(id: string): Promise<EditResult> {
    return this.#edit([{ op: "deleteLabel", id }]);
  }

  addPerson(name: string): Promise<EditResult> {
    return this.#edit([{ op: "addPerson", person: { name } }]);
  }

  renamePerson(id: string, name: string): Promise<EditResult> {
    return this.#edit([{ op: "updatePerson", id, name }]);
  }

  removePerson(id: string): Promise<EditResult> {
    return this.#edit([{ op: "removePerson", id }]);
  }

  /* ── Reading ──────────────────────────────────────────────────────────── */

  /** The board as it stands: everything, archived cards and histories included. */
  async snapshot(): Promise<Snapshot> {
    return { meta: this.#data.meta, cards: [...this.#data.cards.values()] };
  }

  /** The columns, labels and people, and each column's cards top first (without their histories). */
  async getBoard(): Promise<{ revision: number; states: BoardState[]; labels: Label[]; people: Person[]; columns: { state: string; cards: CardSummary[] }[] }> {
    const { meta, cards } = this.#data;
    return {
      revision: meta.revision,
      states: meta.states,
      labels: meta.labels,
      people: meta.people,
      columns: meta.states.map((state) => ({ state: state.id, cards: columnOf(meta, state.id).map((id) => summarize(cards.get(id)!)) })),
    };
  }

  /** The cards passing `filter`, without their histories: the board's by default, in board order. */
  async listCards(filter?: CardFilter): Promise<CardSummary[]> {
    const checked = this.#filter(filter);
    const { meta, cards } = this.#data;
    const onBoard = meta.states.flatMap((state) => columnOf(meta, state.id));
    const archived = [...cards.values()].filter((card) => card.archived).sort((a, b) => b.updatedAt - a.updatedAt).map((card) => card.id);
    return [...onBoard, ...archived].map((id) => cards.get(id)!).filter((card) => matches(meta, card, checked)).map(summarize);
  }

  #filter(input: unknown): CardFilter {
    if (input === undefined || input === null) return {};
    if (typeof input !== "object" || Array.isArray(input)) throw new BoardError("listCards: expected a filter object.");
    const raw = input as Record<string, unknown>;
    const out: CardFilter = {};
    for (const key of Object.keys(raw)) {
      if (!["state", "label", "assignee", "text", "archived"].includes(key)) throw new BoardError(`listCards: unknown filter "${key}".`);
    }
    for (const key of ["state", "label", "assignee", "text"] as const) {
      if (raw[key] === undefined) continue;
      if (typeof raw[key] !== "string" || (raw[key] as string).length > 200) throw new BoardError(`listCards: ${key} must be text of at most 200 characters.`);
      out[key] = raw[key] as string;
    }
    if (raw.archived !== undefined) {
      if (raw.archived !== true && raw.archived !== false && raw.archived !== "all") throw new BoardError('listCards: archived must be true, false or "all".');
      out.archived = raw.archived;
    }
    return out;
  }

  /** One card, with its history. */
  async getCard(id: string): Promise<Card> {
    const card = typeof id === "string" ? this.#data.cards.get(id) : undefined;
    if (!card) throw new BoardError(`There is no card "${String(id).slice(0, 60)}".`);
    return card;
  }

  /** The flow reports for a range (see README.md for every definition). */
  async getMetrics(options?: MetricsOptions): Promise<Metrics> {
    const raw = (options ?? {}) as Record<string, unknown>;
    if (typeof raw !== "object" || Array.isArray(raw)) throw new BoardError("getMetrics: expected an options object.");
    for (const key of Object.keys(raw)) {
      if (!["days", "label", "timeZone"].includes(key)) throw new BoardError(`getMetrics: unknown option "${key}".`);
    }
    const days = raw.days ?? null;
    if (!RANGES.includes(days as number | null)) throw new BoardError("getMetrics: days must be 7, 14, 30, 90, or null for all time.");
    const { meta } = this.#data;
    let label: string | null = null;
    if (raw.label !== undefined && raw.label !== null) {
      // Taken whole: longer than any id or name the board gives is refused, never shortened.
      if (typeof raw.label !== "string" || raw.label.length > LIMITS.ref) throw new BoardError(`getMetrics: label must be a label's id or name, of at most ${LIMITS.ref} characters.`);
      const key = raw.label;
      const found = meta.labels.find((each) => each.id === key) ?? meta.labels.find((each) => each.name.toLowerCase() === key.trim().toLowerCase());
      if (!found) throw new BoardError(`getMetrics: there is no label "${key}".`);
      label = found.id;
    }
    const timeZone = raw.timeZone ?? "UTC";
    if (typeof timeZone !== "string" || timeZone.length > 64) throw new BoardError("getMetrics: timeZone must be an IANA time zone name.");
    try {
      calendarFor(timeZone);
    } catch {
      throw new BoardError(`getMetrics: unknown time zone "${timeZone}".`);
    }
    return computeMetrics({ meta, cards: [...this.#data.cards.values()], now: Date.now(), days: days as number | null, label, timeZone });
  }

  /** The cards as CSV, archived ones included: what the CSV export downloads. */
  async exportCsv(): Promise<string> {
    return boardCsv(this.#data.meta, [...this.#data.cards.values()]);
  }

  /** What the board is made of and what it accepts. */
  async describe(): Promise<unknown> {
    const { meta, cards } = this.#data;
    return {
      states: meta.states.map((state) => ({ ...state, cards: columnOf(meta, state.id).length })),
      labels: meta.labels,
      people: meta.people,
      cards: { onBoard: meta.states.reduce((sum, state) => sum + columnOf(meta, state.id).length, 0), total: cards.size },
      categories: {
        todo: "Not started (a backlog or to-do column). Time here counts toward lead time only.",
        doing: "In progress. A card's first arrival in one starts its cycle time.",
        done: "Shipped. A card's arrival here ends its lead and cycle time; moved out again, it is no longer shipped.",
      },
      labelColors: ["gray", "red", "orange", "amber", "green", "teal", "blue", "indigo", "purple", "pink"],
      limits: { ...LIMITS, boardChars: MAX_BOARD_CHARS },
      ops: ["addCard", "updateCard", "moveCard", "archiveCard", "restoreCard", "deleteCard", "addState", "updateState", "moveState", "deleteState", "addLabel", "updateLabel", "deleteLabel", "addPerson", "updatePerson", "removePerson"],
      reports: "getMetrics({ days: 7 | 14 | 30 | 90 | null, label?, timeZone? })",
    };
  }

  /* ── Editors ──────────────────────────────────────────────────────────── */

  /**
   * Subscribe an editor: `callback` hears every change and who comes and goes, and the answer is
   * the board as of the last event it will not hear.
   */
  async subscribe(callback: Subscriber, client?: { clientId?: string; name?: string; color?: string }): Promise<Snapshot> {
    const who = editorOf(client, "subscribe");
    const present: Present = { ...who, cardId: null };
    // An editor that subscribes again (it missed an event) replaces its earlier subscription.
    for (const [id, handle] of this.#editors) {
      if (id === who.clientId) this.subscribers.remove(handle);
      if (id === who.clientId || !this.subscribers.has(handle)) this.#editors.delete(id);
    }
    const handle = this.subscribers.add(callback, present);
    if (who.clientId) this.#editors.set(who.clientId, handle);
    // Read in the edits' queue, so that the board is as of an event's revision, and holds every edit `answered` names.
    return this.mutations.run(async () => ({
      ...(await this.snapshot()),
      ...(who.clientId && { answered: (this.#answered.get(who.clientId)?.edits ?? []).map((edit) => this.#answerOf(edit)) }),
    }));
  }

  /**
   * Tell the others who this editor is and which card it has open. Sent on a heartbeat, which is
   * also what keeps it in their list of who is here.
   */
  async setPresence(clientId: string, presence: { name?: string; color?: string; cardId?: string | null }): Promise<void> {
    // Everything is checked before anything is looked up: what is not what the board takes is refused.
    const id = clientIdOf(clientId, "setPresence");
    if (typeof presence !== "object" || presence === null) throw new BoardError("setPresence: expected an object of name, color and cardId.");
    const given = fieldsOf(presence, "setPresence", ["name", "color", "cardId"]);
    const cardId = given.cardId === undefined ? null : given.cardId;
    if (cardId !== null && !isId(cardId, "card")) throw new BoardError("setPresence: cardId must be a card id, or null.");
    if (given.name !== undefined) editorOf({ name: given.name }, "setPresence");
    if (given.color !== undefined) editorOf({ color: given.color }, "setPresence");
    const present = this.subscribers.members().find((member) => member.clientId === id);
    if (!present) return;
    const who = editorOf({ clientId: id, name: given.name ?? present.name, color: given.color ?? present.color }, "setPresence");
    present.name = who.name;
    present.color = who.color;
    present.cardId = cardId;
    this.subscribers.broadcast((send) => send({ type: "presence", presence: { type: "cursor", ...present, at: Date.now() } }));
  }

  // A function subscriber is not told when the object forgets it (a restart does), so an editor
  // asks now and then, and subscribes again when the answer is no or the board is ahead of it.
  async heartbeat(clientId: string): Promise<Pulse> {
    return {
      revision: this.#data.meta.revision,
      subscribed: this.subscribers.members().some((member) => member.clientId === clientId),
    };
  }
}

/* ── Export ─────────────────────────────────────────────────────────────── */

/** An export format as the Workshop lists it. */
interface ExportFormat {
  id: string;
  label: string;
  mode: "server" | "browser";
  contentType: string;
  fileExtension: string;
}

const BOARD_EXPORT_FORMATS: ExportFormat[] = [
  { id: "csv", label: "Cards (CSV)", mode: "server", contentType: "text/csv", fileExtension: ".csv" },
  { id: "pdf", label: "PDF", mode: "browser", contentType: "application/pdf", fileExtension: ".pdf" },
];

export class ExportHandler extends WorkerEntrypoint {
  async getExportFormats(): Promise<ExportFormat[]> {
    return BOARD_EXPORT_FORMATS;
  }

  // Every card with its timestamps and its lead and cycle time.
  async export(gadget: GadgetStub, id: string): Promise<ReadableStream<Uint8Array>> {
    if (id !== "csv") throw new Error("Unsupported board export format: " + id);
    const csv = await gadget.exportCsv();
    return new Response(csv).body!;
  }
}
