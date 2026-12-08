/**
 * The contract between the Board gadget's two halves: the board `server.ts` stores and broadcasts,
 * the operations that edit it, the reports it computes, and the RPC surface `client.ts` and agents
 * call. Type-only -- both entries import it with `import type`, so nothing here ships.
 */

/* ── The board ──────────────────────────────────────────────────────────── */

/**
 * What a state (a column) means to the reports. `todo` is work not started (a backlog, a to-do
 * column), `doing` is work in progress, `done` is shipped. Lead time runs from a card's creation
 * to its shipping; cycle time from its first arrival in a `doing` state to its shipping.
 */
export type Category = "todo" | "doing" | "done";

/**
 * What a board gives ids to. Every id is the board's to give, never a caller's: the kind, a dash
 * and a number counted per kind from 1 (`card-12`, `state-3`, `label-2`, `person-1`), never given
 * twice while the board lives. No name may have that shape, so a reference in it is only ever an id.
 */
export type Kind = "card" | "state" | "label" | "person";

/** A column of the board. */
export interface BoardState {
  id: string;
  name: string;
  category: Category;
  /** How many cards the column should hold at most; `null` for no limit. Over it, the column is marked, never refused. */
  wipLimit: number | null;
}

/** A state that was deleted, kept so that reports can still name what cards passed through. */
export interface RetiredState {
  id: string;
  name: string;
  category: Category;
}

/** One of the label colours: a name from `LABEL_COLORS` (lib/palette.ts), drawn per theme. */
export type LabelColor = "gray" | "red" | "orange" | "amber" | "green" | "teal" | "blue" | "indigo" | "purple" | "pink";

/** A label a card may carry. */
export interface Label {
  id: string;
  name: string;
  color: LabelColor;
}

/** Someone cards can be assigned to. People are kept on the board, so assigning never depends on who is online. */
export interface Person {
  id: string;
  name: string;
}

/**
 * One entry of a card's history: from `at` on, the card was in `state`, which then meant `cat`,
 * and was archived or not. The first entry is the card's creation; each move, archive, restore and
 * change of its state's category adds one. `at` is the server's clock when the edit was applied.
 */
export interface Transition {
  at: number;
  state: string;
  cat: Category;
  /** Present (and true) while the card is archived. */
  archived?: true;
}

/**
 * Time a card spent in one state, folded together from history entries dropped at the bound (see
 * `Card.spent`). `cat` is the category the time was recorded under; `afterShip` marks time spent
 * after the card's current shipping, which counts only once it is reopened.
 */
export interface SpentTime {
  state: string;
  cat: Category;
  ms: number;
  afterShip?: true;
}

/** A card. */
export interface Card {
  id: string;
  title: string;
  /** Plain text. */
  description: string;
  /** Label ids, in the order they were added. */
  labels: string[];
  /** Person ids. */
  assignees: string[];
  /** A calendar date, `YYYY-MM-DD`, or `null`. */
  due: string | null;
  /** The state the card is in (for an archived card, the state it was archived from). */
  state: string;
  archived: boolean;
  /** Server time of creation. */
  createdAt: number;
  /** Server time of the last change to the card. */
  updatedAt: number;
  /** Server time it first entered a `doing` state, or `null` if it never has. Never reset. */
  startedAt: number | null;
  /** Server time it last arrived in `done` from outside it, while it is still done; `null` when it is not done. */
  shippedAt: number | null;
  /** Oldest first; at most `LIMITS.history` entries (see `trimmedUntil` and `spent`). */
  history: Transition[];
  /**
   * Set once the history has been trimmed: entries between the creation and this time were
   * dropped, so where the card was at any moment in that span is unknown to the cumulative flow
   * and the card's own history list. `createdAt`, `startedAt` and `shippedAt` are kept on the
   * card, and the time it spent in each state is kept in `spent`, so lead time, cycle time and
   * time in state stay exact.
   */
  trimmedUntil?: number;
  /** The time in each state of the dropped entries (and of the creation entry, once trimmed), not archived. */
  spent?: SpentTime[];
}

/** Everything about the board but its cards. */
export interface BoardMeta {
  /** Left to right. */
  states: BoardState[];
  labels: Label[];
  people: Person[];
  /** The board's cards by state, top first. Archived cards are in none. */
  order: Record<string, string[]>;
  /** Deleted states, newest last; the oldest are forgotten past `LIMITS.retired`. */
  retired: RetiredState[];
  /** For each kind, the number the next id of that kind gets: every number below it was given. */
  next: Record<Kind, number>;
  /** Counts accepted edits. Persisted, so it orders the change events across restarts of the object. */
  revision: number;
}

/** The whole board: what `applyOps` edits. */
export interface BoardData {
  meta: BoardMeta;
  cards: Map<string, Card>;
}

/* ── Operations ─────────────────────────────────────────────────────────── */

/**
 * Where a card goes in its column: right before or right after another card of that column (its
 * anchor), or at the top or bottom; one of them at most, and the bottom when none is given. An
 * anchor is the neighbour the sender saw: when it is no longer in that column (someone moved,
 * archived or deleted it meanwhile), the edit is refused as stale (its reason starts with `STALE`
 * in model.ts) and nothing is changed; it is never put somewhere else instead.
 */
export interface Position {
  before?: string;
  after?: string;
  at?: "top" | "bottom";
}

/**
 * Where a state goes among the columns: right before or right after another state (by id or
 * name), or first or last; one of them at most, and last when none is given. An anchor state that
 * was deleted meanwhile makes the edit stale, as for `Position`.
 */
export interface StatePosition {
  before?: string;
  after?: string;
  at?: "first" | "last";
}

/** A card as `addCard` takes it. States, labels and people may be named by id or by name. */
export interface CardInput {
  title: string;
  description?: string;
  labels?: string[];
  assignees?: string[];
  due?: string | null;
  /** Default: the first not-started state, or the first state. */
  state?: string;
}

/** What `updateCard` may change. */
export interface CardPatch {
  title?: string;
  description?: string;
  due?: string | null;
  /** Replace the labels. */
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  /** Replace the assignees. */
  assignees?: string[];
  addAssignees?: string[];
  removeAssignees?: string[];
  /**
   * The text the edit was based on, for a compare-and-set: when a field given here no longer has
   * this value on the board as it was before the batch, the batch is refused with a conflict
   * instead of overwriting someone else's edit.
   */
  was?: { title?: string; description?: string; due?: string | null };
}

/**
 * One edit. A batch of them is applied all or none. An op that adds something may say `as: "x"`:
 * later ops of the same batch then name it `"$x"`, wherever its id would go.
 */
export type BoardOp =
  | ({ op: "addCard"; card: CardInput; as?: string } & Position)
  | ({ op: "updateCard"; id: string } & CardPatch)
  | ({ op: "moveCard"; id: string; state?: string } & Position)
  | { op: "archiveCard"; id: string }
  | ({ op: "restoreCard"; id: string; state?: string } & Position)
  | { op: "deleteCard"; id: string }
  | ({ op: "addState"; state: { name: string; category: Category; wipLimit?: number | null }; as?: string } & StatePosition)
  | { op: "updateState"; id: string; name?: string; category?: Category; wipLimit?: number | null }
  | ({ op: "moveState"; id: string } & StatePosition)
  | { op: "deleteState"; id: string; moveTo?: string }
  | { op: "addLabel"; label: { name: string; color: LabelColor }; as?: string }
  | { op: "updateLabel"; id: string; name?: string; color?: LabelColor }
  | { op: "deleteLabel"; id: string }
  | { op: "addPerson"; person: { name: string }; as?: string }
  | { op: "updatePerson"; id: string; name: string }
  | { op: "removePerson"; id: string };

/** A compare-and-set that failed: `field` of card `id` is `current` on the board (as committed), not what the edit was based on. */
export interface Conflict {
  id: string;
  field: "title" | "description" | "due";
  current: string | null;
}

/** What an edit changed, as the server broadcasts it. */
export interface ChangeEvent {
  type: "change";
  /**
   * The board's revision after the edit: one more than the event before it, across restarts of
   * the object too (it is stored), so a gap means an event went missing.
   */
  revision: number;
  /** Present when anything but cards changed. */
  meta?: BoardMeta;
  /** Cards created or changed, whole. */
  cards: Card[];
  /** Cards deleted. */
  removed: string[];
  /** What the edit's sender gave as `senderId`, if anything: the page sends its client id and the edit's number. */
  senderId?: string;
  /** The ids of what the edit created, in op order, as its `EditResult.created`. */
  created: string[];
}

/**
 * What an edit answers. An edit sent again with the `senderId` of one the board already answered
 * (a retry after its answer was lost) is not applied again: it gets the same answer again, with
 * `change: null` (the same `revision`, `created` and `conflicts`, or the same refusal), whether
 * the first send changed the board, changed nothing, or was refused.
 */
export interface EditResult {
  /** The board's revision after the edit; with conflicts, the revision whose text they report. */
  revision: number;
  /** The ids of the cards, states, labels and people the batch created, in op order. */
  created: string[];
  /** Non-empty when a compare-and-set failed: then nothing was applied. */
  conflicts: Conflict[];
  /** What changed, the same event the others are sent; `null` when nothing did. */
  change: ChangeEvent | null;
}

/* ── Presence ───────────────────────────────────────────────────────────── */

/** Where a collaborator is: the card they have open, if any. */
export interface Viewing {
  cardId: string | null;
}

/** A presence event: someone arrived, changed name or the card they have open, or left. */
export type PresenceMessage =
  | { type: "join"; clientId: string; name: string; color: string }
  | ({ type: "cursor"; clientId: string; name: string; color: string; at?: number } & Viewing)
  | { type: "leave"; clientId: string };

/** What the server tells each subscribed editor. */
export type BoardEvent = ChangeEvent | { type: "presence"; presence: PresenceMessage };

/** The callback an editor subscribes with. */
export type Subscriber = (event: BoardEvent) => void;

/** How the board answered an edit sent under a `senderId`, as it remembers it to answer a retry the same (see `EditResult`). */
export interface AnsweredEdit {
  senderId: string;
  /** The board's revision after it (the revision it was answered at, when it changed nothing). */
  revision: number;
  /** What it created: empty unless it changed the board. */
  created: string[];
  /**
   * Present when it met a conflict, and so changed nothing: the fields, each with the board's text
   * as it is when this is given (and `revision` is then the board's revision at that time).
   */
  conflicts?: Conflict[];
  /** Present when the board refused it: why, as the refusal said. */
  refused?: string;
}

/** What `subscribe` answers: the board as of `meta.revision`, the revision of the last event it already holds. */
export interface Snapshot {
  meta: BoardMeta;
  /** Every card, archived ones included (the reports read them). */
  cards: Card[];
  /**
   * From `subscribe` only: how the board answered the subscriber's own edits, those it still
   * remembers (whose `senderId` is its `clientId`, a colon and a number), so that an edit whose
   * answer and change event were both lost is known to be settled, and how. Every edit the board
   * holds is among them until forgotten. Stored with the board, so a restart keeps them; see
   * `ANSWERS_KEPT` in server.ts for how many.
   */
  answered?: AnsweredEdit[];
}

/** What `heartbeat` answers. */
export interface Pulse {
  revision: number;
  subscribed: boolean;
}

/* ── Reports ────────────────────────────────────────────────────────────── */

/** The spread of a set of durations, in milliseconds and in days. Percentiles are nearest-rank. */
export interface DurationStats {
  count: number;
  /** Half the cards took this long or less. `null` with no cards. */
  p50: number | null;
  /** 85% of the cards took this long or less. */
  p85: number | null;
  p95: number | null;
  mean: number | null;
  min: number | null;
  max: number | null;
  /** The same figures in days, to two decimals. */
  days: { p50: number | null; p85: number | null; p95: number | null; mean: number | null };
}

/** A card the range's reports counted as shipped. */
export interface ShippedCard {
  id: string;
  title: string;
  state: string;
  createdAt: number;
  startedAt: number | null;
  shippedAt: number;
  leadMs: number;
  /** `null` for a card that went to done without ever being in progress. */
  cycleMs: number | null;
}

/** One period of the time series: a local day, or a week starting Monday. */
export interface Bucket {
  /** Start of the period (server time, ms). */
  start: number;
  /** Its first day, `YYYY-MM-DD` in the report's time zone. */
  day: string;
  created: number;
  shipped: number;
}

/** A band of the cumulative flow diagram: how many cards were in `id` at the end of each bucket. */
export interface FlowBand {
  /** A state id, or a category when the board has more states than the chart can tell apart. */
  id: string;
  name: string;
  category: Category;
  counts: number[];
}

/** The reports for a range. */
export interface Metrics {
  range: {
    /** 7, 14, 30 or 90 days ending today, or `null` for all time. */
    days: number | null;
    start: number;
    end: number;
    bucket: "day" | "week";
    timeZone: string;
    label: string | null;
  };
  shipped: { count: number; cards: ShippedCard[] };
  created: number;
  leadTime: DurationStats;
  cycleTime: DurationStats & {
    /** Shipped cards that never were in progress, which therefore have no cycle time. */
    skipped: number;
  };
  buckets: Bucket[];
  wip: { id: string; name: string; category: Category; count: number; total: number; limit: number | null; over: boolean }[];
  aging: { id: string; title: string; state: string; startedAt: number; ageMs: number }[];
  flow: { ends: number[]; bands: FlowBand[]; byCategory: boolean };
  timeInState: { id: string; name: string; category: Category; cards: number; meanMs: number }[];
}

/** What `getMetrics` takes. */
export interface MetricsOptions {
  /** 7, 14, 30 or 90; `null` or absent for all time. */
  days?: number | null;
  /** A label id or name: only cards carrying it count. */
  label?: string | null;
  /** IANA time zone whose days the report counts in; default UTC. */
  timeZone?: string;
}

/* ── The RPC surface ────────────────────────────────────────────────────── */

/** A card as `listCards` and `getBoard` return it: everything but its history. */
export type CardSummary = Omit<Card, "history" | "trimmedUntil" | "spent">;

/** What `listCards` filters by. States, labels and people by id or name. */
export interface CardFilter {
  state?: string;
  label?: string;
  assignee?: string;
  /** Matches title or description, case-insensitively. */
  text?: string;
  /** `false` (default): the board's cards; `true`: archived ones only; `"all"`: both. */
  archived?: boolean | "all";
}

/** The gadget's server, as the editor and agents call it. */
export interface GadgetStub {
  subscribe(callback: Subscriber, client?: { clientId?: string; name?: string; color?: string }): Promise<Snapshot>;
  heartbeat(clientId: string): Promise<Pulse>;
  setPresence(clientId: string, presence: { name?: string; color?: string; cardId?: string | null }): Promise<void>;
  snapshot(): Promise<Snapshot>;
  getBoard(): Promise<{ revision: number; states: BoardState[]; labels: Label[]; people: Person[]; columns: { state: string; cards: CardSummary[] }[] }>;
  listCards(filter?: CardFilter): Promise<CardSummary[]>;
  getCard(id: string): Promise<Card>;
  getMetrics(options?: MetricsOptions): Promise<Metrics>;
  describe(): Promise<unknown>;
  /**
   * Apply a batch. `senderId` names the edit, as the sender's id, a colon and the edit's number:
   * an edit the board has answered under that name is answered the same again, and not applied
   * again (see `EditResult`).
   */
  applyOps(ops: BoardOp[], senderId?: string): Promise<EditResult>;
  addCard(card: CardInput, position?: Position): Promise<EditResult>;
  updateCard(id: string, patch: CardPatch): Promise<EditResult>;
  moveCard(id: string, state?: string, position?: Position): Promise<EditResult>;
  archiveCard(id: string): Promise<EditResult>;
  restoreCard(id: string, state?: string, position?: Position): Promise<EditResult>;
  deleteCard(id: string): Promise<EditResult>;
  addState(state: { name: string; category: Category; wipLimit?: number | null }, position?: StatePosition): Promise<EditResult>;
  updateState(id: string, patch: { name?: string; category?: Category; wipLimit?: number | null }): Promise<EditResult>;
  moveState(id: string, position: StatePosition): Promise<EditResult>;
  deleteState(id: string, moveTo?: string): Promise<EditResult>;
  addLabel(label: { name: string; color: LabelColor }): Promise<EditResult>;
  updateLabel(id: string, patch: { name?: string; color?: LabelColor }): Promise<EditResult>;
  deleteLabel(id: string): Promise<EditResult>;
  addPerson(name: string): Promise<EditResult>;
  renamePerson(id: string, name: string): Promise<EditResult>;
  removePerson(id: string): Promise<EditResult>;
  exportCsv(): Promise<string>;
}

/** The page running the editor (unused by the board, passed by the Workshop). */
export interface GadgetHost {
  openAgentChat(chatToken: string): Promise<void>;
}
