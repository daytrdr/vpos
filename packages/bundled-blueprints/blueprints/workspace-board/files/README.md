# Board

A shared Kanban board with flow reports. Columns are **states**; each state
counts as *not started*, *in progress* or *done*, and that is what the
reports measure by. Cards carry a title, a description, labels, assignees and
a due date, and move between columns by drag, keyboard or menu. Everyone with
the board open sees each change as it lands, and who else is looking. The
Reports view shows what shipped, lead and cycle time, work in progress
against its limits, a cumulative flow diagram, aging work and time per state.

People edit it in the page; agents edit it through the RPC API below, and the
person watching sees the cards appear and move.

## Files

- `server.js` — Durable Object that owns the board. It applies edits one at a
  time with the server's clock, stores each card under its own key, answers
  the reports and tells open editors what changed.
- `client.js` — The board and reports. Every edit it makes is an operation
  (below) sent to the server under an id of its own. A move, rename or
  removal shows on the page at once, until the server's answer replaces the
  page's guess; anything added shows once the server has added it.
- `lib/model.ts` (bundled into both) — the operations: checking them and
  applying them. `lib/metrics.ts` — every report figure, as pure functions.

## Reaching the board

In `executeCode` a gadget is `env.<NAME>`, where `<NAME>` is the binding name
the workspace gave it (read it from the chat's binding list; the examples
call it `MY_BOARD`). The methods below are on its `.rpc` stub, and
`env.<NAME>.exports` exports it as a file.

```js
const board = env.MY_BOARD.rpc; // use this gadget's binding name
const { states, labels, people, columns } = await board.getBoard();
return columns.map((column) => ({
  state: states.find((s) => s.id === column.state).name,
  cards: column.cards.map((card) => card.title),
}));
```

## How agents should work on a board (read this first)

1. **Read it first.** `getBoard()` is the columns left to right, the labels,
   the people and each column's cards top first. `describe()` adds the
   operations and limits.
2. **Name things by name.** Wherever an argument is a state, label or person,
   its id or its name (any case) will do: `moveCard(id, "In progress")`,
   `updateState("Review", { wipLimit: 3 })`,
   `addCard({ title, labels: ["Bug"], assignees: ["Ann Lee"] })`. Cards are
   always named by id. A name that matches nothing is refused; nothing is
   created by mentioning it, so add a missing label or person first.
3. **Ids are the board's.** The board gives every card, state, label and
   person its id when it is added: the kind, a dash and a number
   (`card-12`, `state-6`, `label-4`, `person-1`), never given twice, not even
   after the thing is deleted. Read the new id from the result's `created`.
   An id cannot be chosen (`id` on an add is refused), and no name may have
   the shape of an id or start with `$` (`"State-2"`, `"$qa"` are refused as
   names), so text in the shape of an id is only ever that id: `"state-6"`
   after that state was deleted is refused (`state "state-6" was deleted.`)
   and never finds another.
4. **Batch related edits.** `applyOps([...])` applies several operations
   together, all or none, and the person watching sees them land at once.
   One that is refused (a misspelt state, a card someone deleted) refuses
   the batch with a message naming it (`ops[2] (moveCard): there is no
   state "Doing".`) and changes nothing. To use something the same batch
   adds, give its add op `as: "name"` and write `"$name"` where its id would
   go in a later op of the batch.
5. **Do not set times.** Every time on the board is the server's clock when
   the edit was applied. No operation takes a time, so history cannot be
   back-dated; to report on past work, add the cards and move them now.
6. **Archive rather than delete.** An archived card leaves the board but
   still counts in the reports and appears in the CSV; a deleted card is
   gone from both. Delete only what should never have existed.
7. **Use the reports' numbers.** `getMetrics({ days: 30, timeZone })` answers
   every figure the Reports view draws, so a summary need not recompute them.
   Pass the person's time zone when you know it: days and weeks are counted in it.

## The board

- **States** (`{ id, name, category, wipLimit }`), left to right. `category`
  is `"todo"` (not started), `"doing"` (in progress) or `"done"`. A new board
  has Backlog and To do (not started), In progress and Review (in progress),
  and Done, `state-1` to `state-5`; states added later are `state-6` on.
  Since no id is given twice, a card's history always means the state it
  recorded. `wipLimit` is a number of cards or `null`; a column holding more
  is shown over its limit (nothing stops a card entering it). Names are
  unique on the board. There is always at least one state.
- **Labels** (`{ id, name, color }`). `color` is one of `gray`, `red`,
  `orange`, `amber`, `green`, `teal`, `blue`, `indigo`, `purple`, `pink`; the
  page picks shades of it readable in light and dark. A new board has Bug
  (red), Feature (blue) and Chore (gray), `label-1` to `label-3`.
- **People** (`{ id, name }`): who cards can be assigned to. The board does
  not know who is viewing it (the platform does not tell gadgets), so each
  viewer picks their name from this list, or adds it, to show it to others
  and filter to their cards. That choice lasts while their page is open.
- **Cards**: `{ id, title, description, labels, assignees, due, state,
  archived, createdAt, updatedAt, startedAt, shippedAt, history,
  trimmedUntil?, spent? }`. `labels`
  and `assignees` are ids; `due` is a date, `YYYY-MM-DD`, or `null`, and is
  shown as overdue after that day unless the card is done. `history` is the
  card's moves, oldest first: `{ at, state, cat, archived? }`, with the
  state's category recorded at the time; at most 100 (see **History** under
  Reports).
- **Order**: each column's cards top first. Archived cards are in no column.

## API

Every edit answers `{ revision, created, conflicts, change }`: `created` is
the ids of what the call added (cards, states, labels, people), in order;
`conflicts` is non-empty when a compare-and-set failed (below), and then
nothing changed.

Cards:

- `addCard({ title, description?, labels?, assignees?, due?, state? }, position?)`
  — `state` defaults to the first not-started state; `position` defaults to the bottom.
- `updateCard(id, { title?, description?, due?, labels?, addLabels?, removeLabels?, assignees?, addAssignees?, removeAssignees?, was? })`
  — `labels`/`assignees` replace the lists; `add…`/`remove…` change them.
  Different fields edited at the same time by different people both land.
- `moveCard(id, state?, position?)` — to another column, or within its own
  (when `state` is left out).
- `archiveCard(id)`, `restoreCard(id, state?, position?)` (to the state it
  was archived from, or the first not-started state if that was deleted),
  `deleteCard(id)`.

Every helper builds its operation from its own arguments: an object it is
given (a card, a patch, a position) may hold only the fields listed for it,
and one holding anything else (`op`, `id`, `state` in a position, …) is
refused, naming the field. `applyOps` refuses an operation with a field its
kind does not take the same way.

A **position** is one of `{ before: cardId }`, `{ after: cardId }` and
`{ at: "top" | "bottom" }`; none means the bottom. A neighbour (`before` or
`after`) is the card you saw beside the place: the card goes right next to
it, in the column the call names. **Stale**: when that card is no longer in
that column (someone moved, archived or deleted it since you looked), the
call is refused with a reason starting `the board changed:`, and nothing
changes; it is never put somewhere else instead. Read the board again and
choose again. A move that leaves out `state` is in the card's column as it
is now, so a neighbour in the column the card was in before someone else
moved it is stale too.

```js
const board = env.MY_BOARD.rpc;
const { created: [alpha, bravo] } = await board.applyOps([
  { op: "addCard", card: { title: "Alpha" } },
  { op: "addCard", card: { title: "Bravo" } },
]);
// Someone moves Bravo to Done; this call still places Alpha after Bravo in the Backlog.
await board.moveCard(bravo, "Done");
const why = await board.moveCard(alpha, "Backlog", { after: bravo }).then(() => null, (error) => error.message);
return [why.includes("the board changed:"), (await board.getCard(alpha)).state]; // [true, "state-1"] on a new board
```

```js
const board = env.MY_BOARD.rpc;
const { people } = await board.getBoard();
if (!people.some((person) => person.name === "Ann Lee")) await board.addPerson("Ann Lee");
const { created: [id] } = await board.addCard(
  { title: "Fix the login redirect", labels: ["Bug"], assignees: ["Ann Lee"], due: "2026-12-12" },
  { at: "top" },
);
await board.moveCard(id, "In progress");
await board.updateCard(id, { addLabels: ["Feature"], description: "Redirect loops after SSO." });
```

States, labels and people:

- `addState({ name, category, wipLimit? }, position?)` (`created[0]` is its
  id), `updateState(id, { name?, category?, wipLimit? })`,
  `moveState(id, position)`, `deleteState(id, moveTo?)` — a state holding
  cards needs `moveTo`, the state they go to. A card archived from a deleted
  state is restored to the first not-started state. A state's **position**
  is one of `{ before: state }`, `{ after: state }` (by id or name) and
  `{ at: "first" | "last" }`; none means last. A neighbour deleted since is
  stale, as for cards.
- `addLabel({ name, color })`, `updateLabel(id, { name?, color? })`,
  `deleteLabel(id)` (taken off every card).
- `addPerson(name)`, `renamePerson(id, name)`, `removePerson(id)` (taken off every card).

Several at once — the ops are the methods above as objects:

```js
const board = env.MY_BOARD.rpc;
const { created } = await board.applyOps([
  { op: "addState", state: { name: "QA", category: "doing", wipLimit: 3 }, before: "Review", as: "qa" },
  { op: "addLabel", label: { name: "Urgent", color: "orange" } },
  { op: "addCard", card: { title: "Test the export", state: "$qa", labels: ["Urgent"] }, at: "top", as: "test" },
  { op: "addCard", card: { title: "Fix what the test finds", state: "QA" }, after: "$test" },
]);
return created; // ["state-6", "label-4", "card-1", "card-2"] on a new board
```

Ops: `addCard` (`card`, plus position fields), `updateCard` (`id` plus the
patch fields), `moveCard` (`id`, `state?`, position fields), `archiveCard`,
`restoreCard` (`id`, `state?`, position fields), `deleteCard`, `addState`
(`state`, position fields), `updateState` (`id` plus fields), `moveState`
(`id`, position fields), `deleteState` (`id`, `moveTo?`), `addLabel` (`label`),
`updateLabel` (`id` plus fields), `deleteLabel`, `addPerson` (`person: { name }`),
`updatePerson` (`id`, `name`), `removePerson`. An op with a field it does not
take is refused. The four add ops take `as` (1–40 letters, digits, `_` or
`-`), which later ops of the same batch refer to as `"$" + as`: as a card's
`id`, a position's `before` or `after`, or wherever a state, label or person
goes. A card is named only by its id or such a `$name`. A `was` on a card
the same batch adds is refused as an invalid batch (there is no stored value
to compare with yet), without `conflicts`: leave `was` out there.

**Sending again.** `applyOps(ops, senderId)` names the batch: `senderId` is
`<who>:<n>`, where `<who>` is the same for all your edits and `n` differs for
each, at most 100 characters in all (`describe().limits.senderId`). It is taken
whole: a longer one is refused, never shortened, so two ids that differ
anywhere always name two edits. The board answers each `senderId` once and remembers the answer,
whatever it was: the edit changed the board, changed nothing (a WIP limit
cleared on a column without one), met a conflict, or was refused. A batch
sent again under a `senderId` the board remembers is not applied again: it
gets the same answer (`revision` and `created`, with `change: null`), or the
same refusal, even if the board would answer it differently now. One that met
a conflict gets the same conflicts, each with the board's `current` text as
it is when sent again (and `revision` then the board's), so that what you
compare with is never out of date. So when an answer is lost (the call failed
and you cannot tell whether the edit landed), send the same batch under the
same id, never under a new one; once you know its answer, a new attempt is a
new edit, under a new id. The board remembers the last 100 answers of each of
the 50 senders it answered most recently (and fewer when their answers are
long: a batch that adds 200 cards counts for more); past that, a batch sent
again is taken as a new edit. A batch refused as malformed (an unknown op, a field it
does not take) is refused before it is answered under its id, and is refused
the same way whenever it is sent.

```js
const board = env.MY_BOARD.rpc;
const batch = [{ op: "addCard", card: { title: "Write the release notes" } }];
const first = await board.applyOps(batch, "release-script:1");
// Sent again (its answer was lost, say): answered the same, and not added twice.
const again = await board.applyOps(batch, "release-script:1");
return [first.created, again.created, (await board.listCards()).length]; // [["card-1"], ["card-1"], 1] on a new board
```

**Compare-and-set.** `updateCard`'s `was: { title?, description?, due? }`
says what you read: if the stored value has changed since, the batch is
refused with `conflicts: [{ id, field, current }]` instead of overwriting
someone's edit, and `revision` is the board's revision that `current` is
from. `was` is checked against the board as it was before the batch (not as
earlier ops of the batch left it), and `current` is that stored value. Read
`current`, decide, and send again with `was` set to it. The page
saves typed text this way, one save of a field at a time. Closing a card,
archiving it, or opening another card or panel first saves what is typed
(waiting for a save on its way, and sending again what was typed since);
refused or in conflict, the card stays open with the text and says why.
Only "Discard changes and close", or the card being deleted, gives typed
text up.

Reading:

- `getBoard()` — `{ revision, states, labels, people, columns: [{ state, cards }] }`, cards without histories.
- `listCards({ state?, label?, assignee?, text?, archived? })` — the board's
  cards passing the filter, in board order. `archived: true` lists only the
  archive, `"all"` both. `text` matches title or description. A state's id
  finds the cards that carry it even after the state was deleted (the
  cards archived from it).
- `getCard(id)` — one card, with its history.
- `snapshot()` — everything, archived cards and histories included.
- `describe()` — states, labels, people, ops and limits.
- `exportCsv()` — the CSV text (below).

```js
const board = env.MY_BOARD.rpc;
const mine = await board.listCards({ assignee: "Ann Lee", state: "In progress" });
const overdue = (await board.listCards()).filter((c) => c.due && c.due < "2026-12-07");
return { mine: mine.map((c) => c.title), overdue: overdue.map((c) => c.title) };
```

## Reports

`getMetrics({ days?, label?, timeZone? })` — `days` is 7, 14, 30 or 90 (the
range ends now) or `null`/absent for all time; `label` (id or name, at most
60 characters: longer is refused) counts only cards carrying it; `timeZone` is an IANA name (default `UTC`) whose days
and weeks the report counts in. Durations are milliseconds, with `days`
beside them.

```js
const board = env.MY_BOARD.rpc;
const m = await board.getMetrics({ days: 30, timeZone: "Europe/London" });
return {
  shipped: m.shipped.count,
  leadMedianDays: m.leadTime.days.p50,
  cycle85Days: m.cycleTime.days.p85,
  overLimit: m.wip.filter((w) => w.over).map((w) => w.name),
  oldest: m.aging.slice(0, 3).map((a) => `${a.title}: ${(a.ageMs / 864e5).toFixed(1)} d`),
};
```

What it answers:

- `range` — `{ days, start, end, bucket: "day" | "week", timeZone, label }`.
  Ranges up to 31 days are counted per day, longer ones per week (Monday
  first). All time starts at the first card's creation, at most ten years back.
- `shipped` — `{ count, cards }`: each card shipped in the range with its
  `leadMs` and `cycleMs`.
- `created` — cards created in the range.
- `leadTime`, `cycleTime` — `{ count, p50, p85, p95, mean, min, max, days }`
  over the shipped cards; `cycleTime.skipped` counts those that never were in
  progress. Percentiles are nearest-rank: with one card each is that card's
  time; with two, the median is the shorter and p85 the longer; with none,
  `null`.
- `buckets` — `{ start, day, created, shipped }` per day or week.
- `wip` — per state `{ id, name, category, count, total, limit, over }`:
  `count` passes the label filter, `total` is every card, and `over` compares
  `total` with the limit.
- `aging` — cards now in an in-progress state, oldest first, with `ageMs`
  since they first started.
- `flow` — the cumulative flow diagram: per state, how many cards were in it
  at the end of each bucket (`ends`), with a band for each deleted state
  cards were in during the range. When that would be more than eight bands,
  it is per category instead (`byCategory`), each card counted by the
  category its move recorded.
- `timeInState` — per state, the mean time the range's shipped cards spent
  in it before shipping.

How each figure is decided:

- **Shipped** is the last time a card entered a done state from one that is
  not, while it is still done. A card moved back out of done is not shipped;
  shipped again, the later time counts. Moving between two done states does
  not ship it again.
- **Lead time** is creation to shipped. A card created straight into a done
  state ships when it is created, with a lead time of zero.
- **Cycle time** is the first time a card entered an in-progress state to
  shipped. Going in and out of progress does not restart it. A card created in
  an in-progress state started when it was created. A card that went to done
  without ever being in progress has no cycle time and is counted in `skipped`.
- **Archived cards** count wherever they shipped, and drop out of work in
  progress and aging. **Deleted cards** count nowhere.
- **States** are recorded on each move with their category then, so renaming
  a state relabels the past, and changing a state's category counts from the
  change on (cards in it get a move recorded at that moment). A deleted
  state's past cards still appear in the flow diagram as "Name (deleted)".
- **Days** are the time zone's calendar days, so a day of a daylight-saving
  change is 23 or 25 hours long.
- **History** keeps the last 100 moves per card (and its creation). Before
  older moves are dropped, the time the card spent in each state is added to
  totals kept on the card (`spent`, with the category each was recorded
  under), and its creation, start and ship times are kept on the card, so
  lead time, cycle time and time in each state stay exact. What is lost is
  where the card was at each moment before its oldest kept move
  (`trimmedUntil`): the cumulative flow leaves the card out before then, and
  the card's history list shows only the moves kept.

## Export

`env.<NAME>.exports` offers **Cards (CSV)** — every card, archived ones
included, in board order: `id, title, state, category, labels, assignees,
due, archived, created, started, shipped, lead_time_days, cycle_time_days,
description`, times in ISO 8601 (UTC). `category` is what the card's state
means now, or for an archived card what it meant when the card was put away.
Text that a spreadsheet would run as a formula is prefixed with `'`: text
starting with a tab, CR or line feed, or whose first character after any
white space is `=`, `+`, `-`, `@` or a full-width `＝ ＋ － ＠`. And **PDF**,
the board as printed.

## Live editing

Editors subscribe with `subscribe(callback, { clientId, name, color })`
(a client id of at most 64 characters, a name of at most 60, a `#hex` colour
of 3, 4, 6 or 8 digits or an `hsl()` one, and no other field; anything else is
refused, never shortened or replaced), which answers the board as of its `meta.revision`, and receive `change` and
`presence` events. Each `change` carries the board's revision after it, one
more than the last; the revision is stored with the board, so it keeps
counting when the object restarts, and an editor takes changes in that
order, reads the board again on a gap, and on a heartbeat whose revision is
not its own. Each `change` names the `senderId` it was sent under, if any,
and `created`, the ids it added. The answer to `subscribe` also lists, as
`answered`, the answers the board remembers for that client id's edits
(those whose `senderId` is `<clientId>:<n>`; see **Sending again**), each as
`{ senderId, revision, created, conflicts?, refused? }`: an editor whose
answer or change event was lost takes an edit listed there as answered so. `setPresence(clientId,
{ name?, color?, cardId? })` (the same rules, and a card id or `null`; checked
before the client is looked up) says which card a viewer has open, and
`heartbeat(clientId)` whether the server still has the subscription. Agents
need none of this: their edits reach every open editor by themselves.

## Limits

3000 cards, 20 states, 50 labels, 100 people; titles 300 characters,
descriptions 10,000, state and label names 40, person names 60; 20 labels and
20 assignees per card; WIP limits up to 999; 200 operations per batch. The
board as stored is kept under 3,000,000 characters: an edit that would grow
it past that is refused (shrinking is always allowed); delete archived cards
or shorten descriptions to make room.

## Changing this gadget's code

- Every edit goes through `#edit`, in the mutation queue, which checks the
  batch with `parseOps` before it queues and applies it with `applyOps`
  (`lib/model.ts`). Code inside the queue must not call the public editing
  methods (that deadlocks). A new operation is a case in both `parseOps`
  (its exact shape: unknown fields are refused) and `applyOps`, and a
  method on the server if agents should have one.
- `applyOps` is copy-on-write and all-or-none: it throws `BoardError` for a
  refused op and returns the board unchanged (the same object) when nothing
  changed. The page runs the same function for its instant guess, so keep it
  free of server-only code.
- Times come only from `ApplyContext.now`, the server's clock. Never accept
  one from an op.
- Every move goes through `record()`, which keeps `startedAt`, `shippedAt`
  and the history right. The reports trust those fields; a change that moves
  a card or changes a state's category without `record()` breaks them.
- Report figures belong in `lib/metrics.ts` as pure functions over the board
  and a time zone, tested in `__tests__/metrics.test.ts`; the Reports view
  and `getMetrics` both call `computeMetrics`.
- Storage: `meta` (states, labels, people, column order, deleted states,
  the next number of each kind of id, revision), `card:<id>` per card, and
  `answered:<sender>` per sender, how the board answered its edits
  (`ANSWERS_KEPT` bounds them: a conflict is stored as its card and field,
  not the text, so one answer is far within the size bound; and each record
  stores its place among the senders' answers, which orders forgetting the
  least recent sender across restarts too). Every write the server makes is one commit:
  its puts and deletes are issued together, in batches of at most 100 keys,
  with no `await` between them, which Durable Object storage submits
  atomically ("automatic write coalescing": all of them are stored, or none,
  even on a machine failure). So an edit is never stored without the record
  of its answer, nor that record without the edit, and a repair is stored
  whole or not at all. Loading checks the stored board in case storage was
  damaged (`repair`): every card not archived ends up in its own state's
  column, a card whose state is gone is moved (with a history entry) to the
  first state, cards keep only labels and people the board has, and each
  kind's count stays past every id stored anywhere (storage keys, cards,
  archived cards, histories, kept time, columns, and the ids the remembered
  answers say their edits created, so that a retry answered from memory
  never names something else), even one a card is cleared of. A card stored
  under a key that is not its own id gets a new id past all of those and is
  stored under it, and the old key is deleted in the same commit, so no
  write lands on a key that holds something else and no card is ever stored
  twice. Anything it fixes is written back.
- Every id comes from `applyOps`, from the counts in `meta.next`; nothing
  takes one from outside. `find` resolves a state, label or person
  reference: text in the shape of an id (`idShaped`) is looked up only as an
  id, anything else only as a name. The editor never draws something under
  an id the server has not given: an add shows "Adding…" where it was asked
  for, and the thing appears with the server's change.
- The editor sends each edit as `<clientId>:<n>` and takes it as answered
  at the first of its answer, its own change event, or a snapshot whose
  `answered` lists it; an answer that fails after that is ignored. One that
  fails before it with the outcome unknown is settled by reading the board
  again, then by sending the edit again under the same id (twice at most).
  Given up after that, it is `Unconfirmed` (`lib/app.ts`): the control that
  sent it shows it as not confirmed, as its own item (quick add: under the
  column; a field: marked, its text kept; anything else: a notice), with Try
  again, which sends it under the same id, and Discard. Its text is never
  put back where Enter would send it as a new edit, and nothing whose
  outcome is unknown is ever sent under a new id. Its change event or a
  snapshot listing it settles it, and once it is settled its id is not sent
  again: what is done after a refusal is a new edit.
- What a person types is never shortened or read as something else. Every
  one-value text box takes at most the board's limit (`LIMITS` in
  `lib/model.ts`, the server's own), so the limit shows while typing; quick
  add, one title a line, refuses a title over the limit by its line, keeps the
  text and sends nothing. A box the page cannot read as what it asks for is
  marked with why and sends nothing; only an emptied one means "none". Both
  WIP limit boxes (Settings and the column's dialog) read what was typed whole
  with `wipLimitOf`: one to three digits from 1 to 999, white space around
  them allowed and leading zeros too (`007` is 7), and nothing else; they are
  text boxes with no maxlength, since a number box the browser cannot read
  gives an empty value and a length cap turns a pasted `1000` into `100`. The
  due date saves when you leave its box (or press Enter in it, or close the
  card), and only what you entered: a whole date is saved, an emptied box
  saves no due date, and a date only partly there is marked and sends
  nothing. Clear saves no due date whatever the box holds.
- Every move says everything the person saw: a card's names its column and
  the card beside the place it was dropped, a column's the column beside
  it, both by id (`state` is sent even within a column). A move whose
  neighbour has moved away or gone is refused as stale, and the page says
  the card or column was not moved.
- A card drag lands where the pointer is at release, in the board as it is
  laid out then (it is placed again whenever the board scrolls under it). A
  column's drop area is its whole width down the full height of the board's
  column area: below the last card it appends. A drop in a gap between
  columns, or on a column deleted during the drag, moves nothing.
- Quick add keeps what is typed in the page, not in the box: closing the
  box keeps it. Enter moves the titles sent (at most 50 at a time) out of
  the box into an "Adding…" list; the answer takes only its own titles off
  that list, and puts them back at the front of the box if it is refused.
  Nothing that arrives replaces what is in the box. Titles whose column
  someone else deleted are shown in a notice over the board, to put into
  another column.
- One dialog at a time keeps Tab and hears Escape: the top one
  (`lib/modal.ts`), and nothing focuses anything outside it while it is
  open (every focus goes through `focusIn`). A dialog opened over another
  (Person over the card panel) closes with it, and its text goes to a notice
  whenever it is not empty and not what is already saved (text it was opened
  with, such as a recovered draft, counts as typed), whose "Open the card"
  opens the card with the Person dialog holding that text (the notice goes
  only then). The name dialogs (Add state, Rename, WIP limit, Person) stay
  open, read-only, saying "Adding…" or "Saving…" until the board answers,
  and show its refusal with the text; not answered, they hold the edit with
  Try again and Discard. One closed meanwhile leaves a refusal in a notice
  that keeps the text and opens the dialog again (the notice goes only once
  the dialog did open: not when its column is gone), or an unanswered edit
  in a notice of its own.
- Every field edited in place (a card's title, description and due date,
  Settings' names and WIP limits, the name in "Who are you?") saves through
  one `FieldSaver` (`lib/saver.ts`): saves go one after another, each
  compared with what the one before saved, so typing a name back to what the
  board had is saved too. A field the person has not typed in sends nothing,
  whatever focus does, and shows the board's value even while it has focus;
  one they typed in keeps their entry through a redraw, and someone else's
  change under it is a conflict to choose from: what a save is compared with
  is the board's value when the person first typed. A save the board did not
  answer is held, and sent again under its id only by Try again (or another
  save of the same entry). The card panel's ways out (close, archive, another card
  or panel) wait for its saves; while they wait its fields are read-only,
  and after a moment it says so and offers "Discard changes and close",
  the only thing besides deleting the card that gives typed text up. The
  wait ends by construction (`settle` in `lib/saver.ts`): once everything is
  saved; when a field needs the person (refused, unanswered, in conflict, or
  a due date only partly there), and then the panel stays open saying why,
  with "Discard changes and close"; or after a round in which no field did
  anything, when it stays open the same way. The panel's notice sits between its body and its foot, so that
  showing it moves nothing in the body, a button being pressed included.
- A redraw gives focus back by `data-keep` (what a control is and the id it
  acts on, such as `restore:card-3` or `aging:card-3`, chart marks
  included); when that control is gone, disabled or hidden, focus goes to
  the view's fallback (the archive's search box, a neighbouring card) or the
  dialog it is in, never out of a dialog. Every dialog keeps Tab and
  Shift+Tab inside it and gives focus back to what opened it.
