# Workflow

A multi-step automation drawn as a graph: triggers on the left, steps
connected after them, and a history of runs. People build it on a canvas
(drag steps, connect their ports, fill in each step's settings in the side
panel); agents build it through the RPC API below, and open editors show each
change as it lands. Running it executes the steps in order on the server,
passing each step's output to the steps after it.

## Files

- `server.js` — Durable Object that owns the workflow and its runs. It
  applies edits one at a time, runs the steps, hands out the persistent stubs
  that triggers and agent steps are called back through, and tells open
  editors what changed. `CUSTOM_STEPS` near the top is where a step written in
  code goes.
- `client.js` — The editor: canvas, step panel, runs panel. It holds no
  workflow logic of its own; everything it shows comes from the server.

## How agents should build a workflow (read this first)

1. **Ask the gadget what exists.** `describe()` lists every kind of step with
   its settings, the gadget's connections by name, the custom steps, the
   expression functions, each schedule trigger's registration, and the
   workflow's `problems` (see 4). `getWorkflow()` is the graph as it stands.
2. **Add steps one at a time, connected as you go.** `addNode(node,
   { from })` places the new step beside the one it follows and connects
   them, and the person watching sees the workflow grow. Give each step a
   short `id` (`fetch_issue`): later steps read its output by that name.
   Use `setWorkflow` only to create a whole workflow at once, or when asked
   to replace one.
3. **A step can only call a connection the gadget has.** `call`, `ai`,
   `agent` and `schedule` steps name a connection (a binding of this gadget).
   If the one a step needs is missing, wire it in with `setGadgetBinding`
   first, then name it in the step's `binding`; if the user has no such
   connection at all, ask them to add one, saying what it is for, rather
   than writing the step without it. An `ai` step needs an AI model
   connection whose model writes text, an `agent` step an agent spawner, and
   a step that makes a picture an image model connection (see Images). Read
   the connection's own API for its methods; the names below are examples. A
   `call` step passes
   JSON arguments and keeps a JSON answer, so it suits a method that takes
   and returns plain data (Web Search's `search(query)`, Gmail's
   `send(to, subject, body)`). Many methods answer with a cursor or another
   object with methods of its own (most `list…`, `search…` and `get…`
   methods of Gmail, Slack and GitHub do): a `call` step keeps only
   `"[remote object]"` of those, so reach them from a custom step, which
   returns the plain data the next steps need (see Custom steps).
4. **Fix what the edits report, then test it.** Every edit answers with
   `problems`: each setting no run could use as the workflow now stands
   (`{ node, field, problem }`: a name no step has, a connection or custom
   step the gadget lacks, an expression that does not parse, an empty
   condition, prompt or task, arguments that are not a JSON array), whichever
   edit caused it. Fix them. `run()` refuses, running nothing, when one is
   sure to stop the run, and names only those: a step the run is sure to
   reach (one connected from the trigger through steps with one way out;
   after a condition or an approval the way is not known), that has no
   `continueOnError`, and whose setting cannot be read or names a connection
   or custom step the gadget lacks. A name no step has is not one of them,
   since an arm of `? :`, `??`, `||` or `&&` the run does not take is never
   read: `problems` lists everything, so fix what it lists all the same.
   `run()` starts a run and answers
   when the run finishes or has to wait; read the result with
   `getRun(run.id)`: each step's status, error, and whole output.
5. **Fix a failed step in the same run.** Steps before the failure may have
   cost time or money; don't start the run over. Change the step, then try
   the change on what the run already produced: `checkStep(nodeId, run.id)`
   works the step's settings out, as the step now stands, from the run's
   outputs, and answers `{ settings, problems, stale }`, running nothing:
   `stale` names the steps it read that a retry would run again, whose
   outputs may differ by then. Then
   `retryRun(run.id, run.retries ?? 0)` carries the same run on in the
   workflow as it now is: a retry keeps the steps up to the first one that
   changed, in the order the run takes them, and runs the rest again. A step
   that reads a step since removed counts as changed, and so does a custom
   step once any step is added or removed. So a kept step's output is what a
   new run would have made. To run a
   step again although it succeeded (to try a changed prompt on the same
   input), pass `retryRun(run.id, run.retries ?? 0, { from: "summary" })`:
   that step and everything after it run again; this works on a run that
   succeeded, too. `retries` is the run's `retries` as you read it, and the
   call is refused if the run was retried by someone else since: read the
   run again, since it may have stopped at another step.
   A retry runs again every step it does not keep: the step the run stopped
   at, the first that changed or `from`, and every step after it, even one
   that succeeded. When that is a `call`, `agent` or `code` step, find out first
   whether it did its work all the same, or the email is sent or the record
   made a second time: a step can fail
   after acting (it timed out, its answer was too large, the run was
   interrupted or cancelled under it, the connection reported an error for
   work it had begun, or custom code or an agent failed part of the way
   through), whether or not its error says so. The same goes for a later
   step added to send what an earlier one already sent. A step of those
   kinds that had begun and that a retry forgot (it was removed, or the run
   took another way) is listed in the run's `acted`, `{ id, title }` by the
   name and title it had then, until an attempt begins a `call`, `agent` or
   `code` step of that name again: its steps no longer say it ran, but what
   it did is done. `acted` holds the most recent 20 such steps.
6. **Leave positions out.** Steps given without `x`/`y` are placed clear of
   the others, a long chain wrapping into a new row below. After building or
   restructuring a whole workflow, call `tidy()` so it reads as rows on one
   screen rather than one long line. Don't move steps the user arranged.
7. **Say which step you mean when you act on one you read.** People and other
   agents edit the workflow while you work, and a step can be removed and
   another added under its name. `getWorkflow()` gives each step's `born`;
   pass it with what you ask of a step you read rather than just added, and
   the call is refused if that step is gone, instead of being applied to
   whatever has its name now: `updateNode(id, patch, born)`,
   `removeNode(id, born)`, `addNode(node, { from, born })`,
   `run({ trigger, born })`, `registerSchedule(id, born)`,
   `triggerParams(id, born)`. To connect or disconnect steps you read, put a
   check of each in the batch (see `applyOps`).

What follows is the body of an `executeCode` function, which goes inside
`export default async function (self, env, ctx) { … }`:

```js
const flow = env.MY_WORKFLOW.rpc; // use this gadget's binding name

// "start" was there already, so it is named with its `born`: when it is wired
// to, and again when a run is started from it.
const { born: { start } } = await flow.getWorkflow();
// SEARCH is a Web Search connection, MODEL an AI model, GMAIL a whole-mailbox
// Gmail connection: use the names `describe()` lists for this gadget.
await flow.addNode(
  { id: "results", kind: "call", title: "Search the web",
    config: { binding: "SEARCH", method: "search", args: '["Cloudflare Workers changelog 2026"]' } },
  { from: "start", born: start });
await flow.addNode(
  { id: "summary", kind: "ai", title: "Summarize",
    config: { binding: "MODEL", prompt: "Summarize in two sentences:\n{{ json(results) }}" } },
  { from: "results" });
await flow.addNode(
  { id: "any", kind: "condition", title: "Anything to report?",
    config: { expression: "length(results) > 0" } },
  { from: "summary" });
await flow.addNode(
  { id: "send", kind: "call", title: "Email the summary",
    config: { binding: "GMAIL", method: "send",
      args: '[["team@example.com"], "This week in Workers", "{{ summary }}"]' } },
  { from: "any", port: "true" });

const run = await flow.run({ trigger: "start", born: start }); // with the trigger's test input
const detail = await flow.getRun(run.id); // detail.steps.send.status, detail.outputs.send

// Later, changing steps that were read rather than just added. A step is
// found by its `id` (titles repeat, ids do not) and named with the `born`
// read with it. The new text reads `summary`, so the batch checks that step
// too: an update with an empty patch changes nothing, and refuses the whole
// batch if the step is another.
const { nodes, born } = await flow.getWorkflow();
const send = nodes.find((node) => node.id === "send" && node.kind === "call");
if (!send) throw new Error("The workflow has no call step named send any more.");
await flow.applyOps([
  { op: "updateNode", id: "summary", born: born.summary, patch: {} },
  { op: "updateNode", id: "send", born: born.send,
    patch: { config: { args: '[["oncall@example.com"], "This week in Workers", "{{ summary }}"]' } } },
]);
```

The addresses are placeholders: put the user's own in before a run that is
to send. A connection may hold a write (an email, a label) for the user's
approval; the step's output is then what the connection answered, not proof
that the message went.

A step runs when any one connection into it is live. `send` hangs off the
condition's `true` port alone, which is what keeps it from running when there
is nothing to report: a second connection into it, from `summary` say, would
run it every time.

## The graph

`{ nodes, edges, revision, born, lastModified }`. `revision` counts the edits;
`born` gives, by step `id`, the revision that step came to be at, which tells
a step from another that later took its name.

A run goes through the steps its trigger leads to, each after every step
that leads to it. Steps free to go in either order (on separate branches)
run in the order `nodes` lists them, which is the order they were added,
wherever they are drawn: moving steps about, or tidying them, never changes
what a run does. A step that reads another's output should be connected
after it.

A node: `{ id, kind, title, x, y, config, continueOnError? }`. `id` is the
name expressions read the step's output by: lowercase letters, digits and
`_`, starting with a letter, unique, and not one of `trigger`, `run`, `true`,
`false`, `null`, `constructor`. `config` holds the kind's settings; every
value is stored as text, a number or a boolean, and a setting left out takes
its default. A setting's text may be 20,000 characters: an edit that gives a
longer one is refused whole, and what was saved stays as it was. So is a
rename that would push a setting reading the renamed step past that.

An edge: `{ id, from, port, to }`, from one node's output port to another
node. Most kinds have one port, `out`. A `condition` has `true` and `false`,
an `approval` has `approved` and `rejected`. Nothing connects into a trigger,
and the graph has no cycles (a loop belongs in a custom step). At most 200
nodes and 600 edges.

A loop with a person in it (revise until approved) cannot go in a custom
step, since an `approval` is a step of its own, so write its rounds out: at
most two unless the user asks for more, each round's revising and checking
in as few steps as will do it (one `agent` step can revise and check), and
every round's `approved` connected to the one step that finishes.

## Kinds of step

| kind | what it does | config | output |
|---|---|---|---|
| `manual` (trigger) | Starts a run from the Run button or `run()` | `input` (JSON used when a run gives no input) | the run's input |
| `schedule` (trigger) | Starts a run on a timetable | `binding` (a Scheduled Tasks connection, default `SCHEDULER`), `cadence` (`interval`, `hourly`, `daily`, `weekly`), `everyMinutes`, `days` (`"MO,WE,FR"`), `hour`, `minute`, `timeZone` (IANA name) | the firing |
| `event` (trigger) | Starts a run when a connection delivers an event | `description` (a note for people) | the event |
| `call` | Calls one method of a connection | `binding`, `method` (`search`; a dot reaches into an object the connection has), `args` (a JSON array, one item per argument) | what the method returned, as plain data |
| `ai` | Sends a prompt to an AI model connection | `binding` (an AI model connection), `prompt`, `system`, `json` (parse the answer as JSON) | the answer |
| `agent` | Starts an AI agent on a task | `binding` (an agent spawner connection), `title`, `prompt`, `wait` (pause the run until the agent reports its result; default on) | the agent's result, or `{ started: true }` |
| `condition` | Branches on an expression | `expression` | `{ result }`; takes port `true` or `false` |
| `set` | Builds a value for later steps | `value` (JSON) | the value |
| `approval` | Pauses until a person approves or rejects in the editor | `message`, `show` (JSON: what the reviewer sees beside the message) | `{ approved, comment }`; takes port `approved` or `rejected` |
| `code` | Runs a function from `CUSTOM_STEPS` | `step` (its name), `input` (JSON) | what it returned |

`continueOnError: true` on a node lets the run carry on when that step fails:
its output is `{ error: "…" }`, and a branching step takes its last port. A
step refused because the run has no room left for outputs (see How a run
goes) ends the run all the same.

An approval's `show` setting ("Show the reviewer") is JSON whose strings are
templates, like a `set` step's `value`: `{{ draft }}`, or
`{"subject": "{{ draft.subject }}", "cover": "{{ art.image }}"}`. It is worked
out when the step asks, and a step whose `show` cannot be worked out fails
then. What it worked out is kept: the editor shows it beside the message,
images as images, and `(await getRun(id)).reviews[nodeId]` gives it, as the
reviewer saw it, for an approval that is waiting or was decided, until the
step asks again. A step that shows nothing has no entry, and nor does one
that asked before reviews were kept. `reviews` holds at most 1,000,000
characters (as JSON) in all: waiting approvals come first, then decided
ones, each in the order of the run's graph, and a review that would not fit
is left out, so with several large reviews an earlier decided one may be
missing. The step's `input` preview is `{ message, show }`.

## Expressions

Settings read earlier steps through `{{ … }}`:

- A **template** setting (`prompt`, `message`, `title`, `system`) is text in
  which each `{{ expression }}` is replaced with its value.
- A **JSON** setting (`args`, `value`, `input`) is JSON whose strings are
  templates. A string that is exactly one `{{ expression }}` takes the value
  with its type, so `["{{ issue.number }}"]` passes a number and
  `{{ fetch.items }}` alone passes the list. Write strings inside an
  expression with single quotes there: `"{{ default(trigger.name, 'nobody') }}"`.
- An **expression** setting (`condition.expression`) is the bare expression,
  with no braces.

An expression reads `trigger` (the trigger's output), `run` (`id`,
`startedAt`) and any step's output by the step's `id`: `fetch_issue.title`,
`unread[0].from`. A step that did not run reads as `null`, and reading into
`null` gives `null`. Operators: `? :`, `??`, `||`, `&&`, `==`, `!=`, `<`,
`<=`, `>`, `>=`, `+`, `-`, `*`, `/`, `%`, `!`. Functions: `length`,
`isEmpty`, `contains`, `startsWith`, `endsWith`, `lower`, `upper`, `trim`,
`replace`, `split`, `join`, `slice`, `first`, `last`, `keys`, `values`,
`pluck`, `get`, `default`, `not`, `string`, `number`, `json`, `parseJson`,
`min`, `max`, `round`, `now`, `if`. Lists are written in brackets: `[]`,
`[trigger.a, 'b']`. There are no object literals (build an object in a `set`
step's JSON) and no loops (use a custom step).

Renaming a step (`updateNode(id, { id: "new_name" })`) rewrites the
expressions that read it. It also ends the step's hooks, when it is a trigger
(see Triggers).

## How a run goes

A run starts at one trigger and visits each step that trigger leads to once,
one at a time, upstream steps first. A step runs when at least one connection
into it is live, meaning its source finished and chose the port the
connection leaves from; otherwise it is skipped, and so is everything only it
leads to. A step that fails ends the run (unless `continueOnError`). A step
that waits (`approval`, or `agent` with `wait`) parks the run as `waiting`
until it is answered; the run survives restarts in that state.

Each run keeps the graph it started with, so editing the workflow never
changes a run in progress, and `(await getRun(id)).graph` is that graph: a waiting
step is answered by the name it has there. A retry takes up the workflow as it
then is, and the run keeps that graph from then on (see `retryRun`). The last
50 finished runs are kept, and at most 20 may be open (in progress or
waiting) at once: starting
or retrying one more is refused until one finishes or is cancelled. A step's
output may be at most 256 KB, and all of a run's outputs 4 MB between them: a
step is not started once less than 256 KB of that is left, so no step does
its work and then fails for want of room. What a setting's expressions fill
in may be 1 MB as JSON, and one call may take 10 minutes.

## Images

A step's output, or a run's input, may hold images: a `data:image/…` URL
anywhere in it, or an image block as MCP tools answer with
(`{ type: "image", data, mimeType }`). They come from a connection or an
agent that answers with one, a custom step that returns one, or a `set` step
or a trigger's input that holds one. The run keeps each image once, apart
from the outputs, and the output holds a reference in its place: the string
`asset:` and 32 hex digits. A block is kept as
`{ type: "image", mimeType, image, data }`, its other keys as they were:
`image` holds the reference, and `data` the base64 reference, the reference
followed by `:base64`, which stands for the base64 text the block had.
`getAsset(ref)` gives the image back as a `data:` URL. A block kept so, handed
on again (by a `set` step, say), stays as it is, and so does a block that
already has an `image` field of its own: that one is left whole, its data the
text it is. SVG markup stays the text it is, and bytes are kept as
`"[N bytes]"`.

**Making a picture.** An image model connection makes one from a
description. The user adds it as an AI Model connection, choosing an image
model; a deployment offers one only once its administrator has turned it on,
so if the user has none to choose, say so rather than building around it.
Call its `generate` from a `call` step:
`{ binding: "IMAGE_MODEL", method: "generate", args: '[{"prompt": "A poster for {{ brief.product }}", "shape": "landscape", "quality": "low"}]' }`.
`shape` is `square` (the default), `landscape` or `portrait`; `quality` is
`low`, `medium` (the default) or `high`, each costing several times the one
below, so draft at `low`; `format` is `jpeg` (the default), `png` or `webp`.
The answer is an image block, kept as above, so with the step named `art`,
`{{ art.image }}` is the picture: put it in an approval's `show` for the
reviewer to see it, or hand it to a connection that takes an image. A picture
takes up to a few minutes, and every call is billed to whoever's key the
model runs on (the deployment's, or the user's own): a retry that runs this
step again asks, and can bill, for another picture. A model
that writes text cannot make a picture (an agent or an `ai` step can only
describe one, or write SVG markup), and an image model cannot answer an `ai`
step.

One image may be 8,000,000 characters as a `data:` URL, and one output's
images 32,000,000 between them; a step that hands on more fails, saying so.
A reference counts as 40 characters toward the output's 256 KB. A later step
reads the reference, not the image: `{{ art.image }}` passes the `asset:`
text on, which shows as the image in the editor. What a step hands outside
the workflow is the image: in a `call` step's arguments and a `code` step's
input, a value that is exactly a reference to a kept image (`["{{ art.image }}"]`)
reaches the connection or the custom step as the image's `data:` URL, one
that is exactly a base64 reference (`["{{ generate.content[0].data }}"]`) as
the image's base64 text alone, as the block had it, and a block an MCP tool
answered with goes on as the block it was, `{ type: "image", mimeType, data }`
with its other keys and without `image`. A step may hand out 32,000,000
characters of images that way, each time one is handed out counted, and
fails before it calls anything when there are more. The step's `input`
preview shows the references. A base64 reference inside longer text handed
out that way becomes the base64 text there too, so
`"data:{{ art.mimeType }};base64,{{ art.data }}"` is the image's `data:` URL.
Text that only holds a plain reference inside it (`"see {{ art.image }}"`)
stays text, and so do a custom step's `scope` and
the prompts of `ai` and `agent` steps, which are text: an agent or a model
cannot be handed an image this way, only the `asset:` text. A reference of
either form handed on as it came, in a run's input say, stands for an image
only while that image is kept; one to no image is text, and goes as text. An
image is deleted once no kept run refers to it by either form.

## API

Editing (each returns `{ workflow, created, problems }`, `created` being the
ids of the nodes it added, `problems` every setting no run could use as the
workflow now stands, each `{ node, field, problem }`: see How agents should
build a workflow, 4):

- Removing or renaming a trigger, or replacing the workflow, ends that
  trigger's hooks: register a schedule again, and make an event hook again.

- `addNode({ kind, id?, title?, config?, x?, y?, continueOnError? }, { from, port? }?)`
- `updateNode(id, { title?, config?, id?, x?, y?, continueOnError? }, born?)` —
  `config` is merged key by key.
- `removeNode(id, born?)`, `connectSteps(from, to, port?)`, `disconnectSteps(from, to, port?)`
- `applyOps(ops)` — several edits together, all or none. Ops: `addNode`,
  `updateNode`, `moveNodes`, `removeNodes`, `addEdge`, `removeEdges`, `replace`.
  An `updateNode` op given `born` (the step's entry in the workflow's `born`)
  is refused when the step was since removed, renamed or replaced, even by
  one of the same name; the editor saves what was typed this way. With an
  empty `patch` it changes nothing and only checks, for the rest of the
  batch; `addNode`'s `{ from, born }` checks the step to connect from,
  `updateNode` and `removeNode` take `born` for the step itself, and
  `run({ trigger, born })`, `registerSchedule(nodeId, born)` and
  `triggerParams(nodeId, born)` for the trigger. The editor checks this way
  every step a change is for: the one moved, both ends of a connection, and
  each step a setting's text reads by name.
- `setWorkflow({ nodes, edges })` — replace everything, even with a copy of
  itself: every step is then a new step. An edge is `{ from, to, port? }`.
  Steps without positions are laid out as `tidy()` lays them out.
- `tidy()` — lay every step out again, as the editor's Tidy button does:
  left to right, a workflow more than six columns wide wrapping into rows
  stacked top to bottom.

Reading:

- `getWorkflow()`, `describe()` (its `problems` as an edit answers them),
  `listRuns()`.
- `getRun(id)` — the run with its `graph`, its `outputs` by step id, and
  `reviews`, what each approval showed its reviewer, all as one write of the
  run left them: it is read again should the run change meanwhile.
- `checkStep(nodeId, runId)` — the step's settings, as the step now stands in
  the workflow, worked out from what the run's steps handed on, as a retry
  of the run would have the step read them: `{ settings, problems, stale }`.
  Of the steps the workflow as it now is runs before this one (from the
  run's trigger), one the retry keeps reads as its output, and one it runs
  again as the run's output of it; every other step reads as `null`: one
  the retry does not reach or that a condition or approval it keeps is sure
  to skip, one after this step, and every step for a step the workflow does
  not run from that trigger, which reads only `trigger` and `run`. `stale`
  names the steps the settings read that the retry would run again, so what
  the settings come to then may differ; a `code` step, whose code may read
  any of them, lists every such step before it. A run that cannot be
  retried (one still going, say) is read as it stands, and nothing is stale.
  Nothing is run or kept.
- `getAsset(ref)` — the image an `asset:` reference stands for, as a `data:`
  URL (see Images).

Running:

- `run({ trigger?, born?, input?, sender? })` — `trigger` names the trigger
  to start from when the workflow has several; `input` becomes
  `{{ trigger }}`. The editor's Run button always names the trigger it
  showed, with its `born`, so a trigger put in that one's place meanwhile is
  not started instead. `sender` is kept on the run: an editor follows the
  run that carries the name it gave, not one started elsewhere meanwhile.
  Refused, with nothing run, when a problem is sure to stop the run (see How
  agents should build a workflow, 4: the refusal names only those, and
  `problems` lists every one); a hook's delivery is never refused for one,
  and its run fails at the step.
- `retryRun(id, retries, { from?, revision? }?)` — carries a finished run on
  in the workflow as it now is: a retry keeps the steps up to the first one
  that changed, in the order the run takes them, and runs the rest again. A
  step counts as unchanged when it is the same step (by `born`), with the
  same kind, settings, `continueOnError` and connections into it, in the
  same place in that order, it succeeded, and it reads nothing it could not
  read now: every name its settings read is a step's still (even in an arm
  of an expression it did not take), and for a `code` step, which is handed
  every step's name, the workflow's steps are the same ones. One a branch
  skipped stays skipped. `from` ends what is kept at that step. `retries` is the run's
  `retries` as read, 0 when it has none; `revision`, when given, is the
  workflow's revision the retry was planned against. Refused when the run
  has been retried since, the workflow has changed since `revision`, the run
  is in progress or waiting, started from a trigger since removed, renamed
  or replaced, or succeeded and would run nothing again; when `from` is the
  trigger, a step the run does not reach or one on a branch it did not
  take; and, with nothing run, when a problem is sure to stop a step it
  would run: past a condition or an approval the retry keeps, the way the
  run is sure to go is the one that step took, and only one it runs again
  leaves the way unknown. Should storage refuse the write that keeps the
  retry, the call fails and the run is as it was.
- `cancelRun(id)`, `decide(runId, nodeId, { approved, comment?, attempt })`,
  `clearRuns()`.
  A waiting approval's `wait.attempt` names that asking, and `decide` takes
  it back as `attempt`: read the run, show whoever decides what
  `wait.message` asks together with what the step shows,
  `(await getRun(runId)).reviews[nodeId]` (the message alone is not what is
  being approved), and answer with the `attempt` read with them. The answer
  is refused if the run was stopped and retried since, which asks again.

## Triggers

A hook belongs to the trigger it was made for, as that step now exists.
Removing the step, renaming it, or replacing the workflow with `setWorkflow`
ends its hooks: they keep being delivered until the user deletes them under
Connections, and start nothing. A step added later under the same name is
another trigger, and needs its own.

**Schedule.** The gadget needs a Scheduled Tasks connection (the `SCHEDULER`
binding by default). `registerSchedule(nodeId, born?)` registers the trigger
as it is now set; that creates a hook, listed in this gadget's Connections
tab, which the user turns on. It answers `{ scheduleId, label, superseded,
current, registeredAt }`.

Hooks look alike in the Connections tab, so each schedule hook says whose it
is: its title begins with its registration's `label` (four characters, such
as `K7QF`), and its description reads “Registration K7QF of the trigger
"tick", every 15 minutes”. Tell the user which rows to act on by those
labels, never by title:

- Turn on the hook marked with the answer's `label`.
- Delete the hooks marked with the labels in `superseded`: they are this
  trigger's earlier registrations, and start nothing now. Leave every other
  hook alone; another trigger's hook may have the same title and timetable.

After changing a trigger's timetable, register again. Until that succeeds
the earlier registration stands, with `current: false`, and its hook, if it
is on, goes on starting runs at the old times: say so, and do not ask the
user to turn on a hook whose registration is not `current`. A registration
is refused when a later one was kept before it was answered, or when the
trigger's settings changed while it was being made; the error names the
label of the hook it made, which starts nothing and is to be deleted, and
whatever was registered before stands as it was. At any time
`(await describe()).schedules[nodeId]` is the registration that stands
(`{ scheduleId, label, superseded, current, registeredAt }`, absent when
there is none): when several were asked for at once, read it rather than
trusting the order the answers came in.

**Events.** An `event` trigger is called by a connection's hook. From
`executeCode`, find the trigger, ask the gadget what to make its persistent
stub from, make it, and hand it to the connection:

```js
import { restore } from "cloudflare:workers";

export default async function (self, env, ctx) {
  const flow = env.MY_WORKFLOW.rpc;
  // The trigger the user means, by its id, read from the workflow rather than
  // assumed. With several event triggers, ask which, giving ids and titles.
  const { nodes, born } = await flow.getWorkflow();
  const events = nodes.filter((node) => node.kind === "event");
  if (events.length !== 1) throw new Error(`Which trigger? ${events.map((node) => `${node.id} (${node.title})`).join(", ") || "There is none yet."}`);
  const [trigger] = events;
  // Awaited: a connection takes the stub itself, not a promise for it.
  const hook = await flow[restore](await flow.triggerParams(trigger.id, born[trigger.id]));
  await env.GMAIL.subscribeNewMessages(hook); // whichever hook the connection offers
}
```

Read the connection's API for what it can watch. Gmail delivers new mail for
a whole-mailbox binding (mail arriving in the inbox) or a label binding (mail
arriving with the label); a search binding cannot watch for mail, and the
deployment must have Gmail hooks set up, or `subscribeNewMessages` throws.

Each such call makes a new hook in the Connections tab, turned off, and
nothing is delivered until the user turns it on. A connection labels its
hooks by what they watch, so two hooks on the same inbox look the same
there. Keep one hook per connection for this workflow, so there is never a
second row to mistake it for:

- Before subscribing, ask the user whether Connections already lists a hook
  for that connection from this gadget. One made for a trigger that was
  since removed, renamed or replaced starts nothing: have them delete it
  first, then subscribe, then ask them to turn on the row that appears.
- Do not subscribe two triggers to the same mailbox, label or repository.
  Use one event trigger and branch after it with a `condition`.
- To move a hook to another trigger, have the old row deleted before making
  the new one, for the same reason.

The stub answers to `onSchedule`, `receiveEmail`, `receiveMessage` and
`receiveEvent`, and to `fire(payload, id?)` for anything else. Each delivery
starts a run whose `{{ trigger }}` is what was delivered, as plain data: the
objects a connection sends along to act on the message are not kept. A
connection may deliver the same thing more than once. Gmail, Google Chat and
Outlook name each message, and GitHub and PagerDuty each event, by an id, and
a delivery made again under the same id starts no second run of that
trigger; so with `fire` when it is given an `id`. Each trigger remembers the
last 1,000 ids of each kind of hook delivered to it (fewer when the ids are
long, and none longer than 256 characters), whatever is delivered to other
triggers meanwhile; they are forgotten when the trigger's hook ends. An
inbound email has no id, and each delivery of one starts a run. A delivery
the workflow has no room to run (20 runs are open) is refused, for the connection to deliver
again. `triggerParams` works for a manual trigger too.

## Custom steps

For what the other kinds cannot express (a loop, several calls, reshaping
data), add a function to `CUSTOM_STEPS` in `server.js` and pick it in a
`code` step:

```js
export const CUSTOM_STEPS = {
  // GMAIL is a Gmail connection. `searchMessages` answers with a cursor of
  // entries, each the message's `info` and a `message` object to act on it.
  unread_mail: {
    description: "The newest unread messages, as plain data.",
    async run(_input, { env }) {
      const cursor = await env.GMAIL.searchMessages("is:unread");
      try {
        const page = (await cursor.next()) ?? [];
        return page.map(({ info, message }) => {
          message[Symbol.dispose]();
          return info;
        });
      } finally {
        cursor[Symbol.dispose]();
      }
    },
  },
  // GITHUB is a connection to one repository.
  label_each: {
    description: "Adds the triage label to each issue whose number is in the input list.",
    async run(numbers, { env }) {
      for (const number of numbers) {
        const issue = await env.GITHUB.getIssue(String(number));
        try {
          await issue.addLabels(["triage"]);
        } finally {
          issue[Symbol.dispose]();
        }
      }
      return { requested: numbers.length }; // the connection may hold each label for approval
    },
  },
};
```

`run(input, { env, run, scope })` gets the step's `input` setting, with the
images it refers to as `data:` URLs (see Images), the gadget's connections,
the run's `id` and `trigger`, and every earlier step's output in `scope`, by
the steps' names in the order the workflow lists them, then `trigger` and
`run`: a retry keeps a `code` step's output only while the workflow lists the
same steps in the same order. What it returns is the step's output, and must be plain JSON
data.

## Changing this gadget's code

- Every edit goes through `#edit`, in the mutation queue; code inside it must
  not call the public editing methods (that deadlocks).
- `runOrder` breaks ties by a step's place in `nodes`, never by where it is
  drawn. Keep it so: the editor's Tidy and every drag rewrite positions.
- The editor shows the workflow or, while a run is viewed, the graph that run
  started with, and a step of one may only share a name with a step of the
  other. What it does to the workflow it does to the workflow's own step
  (`selectedNow`, `App.only`), and it draws nothing of the workflow's in a
  run's place while the run's graph is loading (`shownGraph`). Run, pressed
  beside a viewed run, starts that run's trigger again if the workflow still
  has it, and nothing if it does not.
- The `[restore]` method must keep answering to the params already handed
  out: `{ type: "trigger", node, key }` and `{ type: "agentDone", run, node, attempt }`.
  Hooks registered with a connection hold them.
- A run and the outputs of the steps that finished since its last write go to
  storage in one `put` (`#saveRun`). Keep it one: a restart between two
  writes must never find a step's output without the state that says the
  step finished, or the other way round. The run's `images:` list, an
  approval's review as it asks, and after a retry its new graph go with that
  write, never before it. A retry is made on a copy of the run, which
  becomes the run once that write lands; what it dropped is deleted only
  then, and until then is not read, as the run's record no longer names it.
- An image is written, its `image:` record marked written last, before
  anything refers to it, and deleted only by `#sweep`, which keeps every
  image a kept run's `images:` list or a hold names (see "Images" in
  `server.js`).
- `problemsIn` (`lib/graph`) and the step panel say the same of a setting:
  change their messages together.
- A run's first write is what starts it. A run that write did not keep is
  taken back whole (`#launch`), never kept as a failure by a later write: a
  delivery that names itself (a schedule's firing, a message or an event
  with an id) is marked as made in that same write, and one marked without
  its steps having run would never run. Those writes take turns in the
  edits' queue, each adding its firing to the list the one before left in
  storage.
- The run history is read when the object starts, before anything else and
  with no fallback (`#recover`): an object serving without it would write a
  new history over the kept one.
- Storage: `workflow`, `runs` (ids, newest first), `run:<id>`,
  `rungraph:<id>`, `out:<runId>:<nodeId>`, `hooks` (by trigger id: the key
  its stubs carry, and a schedule's registration),
  `firings:<hook key>:<kind>` (the named deliveries of that kind already
  run for that hook, newest first), `purge` (runs
  dropped from the history whose records are still being deleted),
  `images:<runId>` (the images its outputs and reviews refer to),
  `review:<runId>:<nodeId>` (what an approval showed its reviewer),
  `image:<hash>` (`{ parts, written }`) and `imagepart:<hash>:<n>`.
