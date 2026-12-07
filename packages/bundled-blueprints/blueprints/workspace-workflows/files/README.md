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
   its settings, the gadget's connections by name, the custom steps and the
   expression functions. `getWorkflow()` is the graph as it stands.
2. **Add steps one at a time, connected as you go.** `addNode(node,
   { from })` places the new step beside the one it follows and connects
   them, and the person watching sees the workflow grow. Give each step a
   short `id` (`fetch_issue`): later steps read its output by that name.
   Use `setWorkflow` only to create a whole workflow at once, or when asked
   to replace one.
3. **A step can only call a connection the gadget has.** `call`, `ai`,
   `agent` and `schedule` steps name a connection (a binding of this gadget).
   If the one a step needs is missing, wire it in with `setGadgetBinding`
   first, then name it in the step's `binding`.
4. **Test it.** `run()` starts a run and answers when the run finishes or has
   to wait; read the result with `getRun(run.id)`: each step's status, error,
   and whole output. Fix the step that failed and `retryRun(id)`, or run again.
5. **Leave positions out.** Steps given without `x`/`y` are placed clear of
   the others. Don't move steps the user arranged.

```js
const flow = env.MY_WORKFLOW.rpc; // use this gadget's binding name

await flow.addNode(
  { id: "unread", kind: "call", title: "Fetch unread email",
    config: { binding: "GMAIL", method: "listUnread", args: "[]" } },
  { from: "start" });
await flow.addNode(
  { id: "summary", kind: "ai", title: "Summarize",
    config: { binding: "MODEL", prompt: "Summarize in two sentences:\n{{ json(unread) }}" } },
  { from: "unread" });
await flow.addNode(
  { id: "any", kind: "condition", title: "Anything to report?",
    config: { expression: "length(unread) > 0" } },
  { from: "summary" });
await flow.addNode(
  { id: "post", kind: "call", title: "Post to Slack",
    config: { binding: "SLACK", method: "postMessage", args: '["#team", "{{ summary }}"]' } },
  { from: "any", port: "true" });

const run = await flow.run();            // from the manual trigger, with its test input
const detail = await flow.getRun(run.id); // detail.steps.post.status, detail.outputs.post
```

## The graph

`{ nodes, edges, revision, born, lastModified }`. `revision` counts the edits;
`born` gives, by step `id`, the revision that step came to be at, which tells
a step from another that later took its name.

A node: `{ id, kind, title, x, y, config, continueOnError? }`. `id` is the
name expressions read the step's output by: lowercase letters, digits and
`_`, starting with a letter, unique, and not one of `trigger`, `run`, `true`,
`false`, `null`, `constructor`. `config` holds the kind's settings; every
value is stored as text, a number or a boolean, and a setting left out takes
its default.

An edge: `{ id, from, port, to }`, from one node's output port to another
node. Most kinds have one port, `out`. A `condition` has `true` and `false`,
an `approval` has `approved` and `rejected`. Nothing connects into a trigger,
and the graph has no cycles (a loop belongs in a custom step). At most 200
nodes and 600 edges.

## Kinds of step

| kind | what it does | config | output |
|---|---|---|---|
| `manual` (trigger) | Starts a run from the Run button or `run()` | `input` (JSON used when a run gives no input) | the run's input |
| `schedule` (trigger) | Starts a run on a timetable | `binding` (a Scheduled Tasks connection, default `SCHEDULER`), `cadence` (`interval`, `hourly`, `daily`, `weekly`), `everyMinutes`, `days` (`"MO,WE,FR"`), `hour`, `minute`, `timeZone` (IANA name) | the firing |
| `event` (trigger) | Starts a run when a connection delivers an event | `description` (a note for people) | the event |
| `call` | Calls one method of a connection | `binding`, `method` (`postMessage`, or `issues.create` to reach into the connection's API), `args` (a JSON array, one item per argument) | what the method returned |
| `ai` | Sends a prompt to an AI model connection | `binding`, `prompt`, `system`, `json` (parse the answer as JSON) | the answer |
| `agent` | Starts an AI agent on a task | `binding` (an agent spawner connection), `title`, `prompt`, `wait` (pause the run until the agent reports its result; default on) | the agent's result, or `{ started: true }` |
| `condition` | Branches on an expression | `expression` | `{ result }`; takes port `true` or `false` |
| `set` | Builds a value for later steps | `value` (JSON) | the value |
| `approval` | Pauses until a person approves or rejects in the editor | `message` | `{ approved, comment }`; takes port `approved` or `rejected` |
| `code` | Runs a function from `CUSTOM_STEPS` | `step` (its name), `input` (JSON) | what it returned |

`continueOnError: true` on a node lets the run carry on when that step fails:
its output is `{ error: "…" }`, and a branching step takes its last port. A
step refused because the run has no room left for outputs (see How a run
goes) ends the run all the same.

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
`min`, `max`, `round`, `now`, `if`. There are no loops and no list literals;
use a custom step for those.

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
changes a run in progress, and `getRun(id).graph` is that graph: a waiting
step is answered by the name it has there. The last 50 finished runs are
kept, and at most 20 may be open (in progress or waiting) at once: starting
or retrying one more is refused until one finishes or is cancelled. A step's
output may be at most 256 KB, and all of a run's outputs 4 MB between them: a
step is not started once less than 256 KB of that is left, so no step does
its work and then fails for want of room. What a setting's expressions fill
in may be 1 MB as JSON, and one call may take 10 minutes.

## API

Editing (each returns `{ workflow, created }`, `created` being the ids of the
nodes it added):

- Removing or renaming a trigger, or replacing the workflow, ends that
  trigger's hooks: register a schedule again, and make an event hook again.

- `addNode({ kind, id?, title?, config?, x?, y?, continueOnError? }, { from, port? }?)`
- `updateNode(id, { title?, config?, id?, x?, y?, continueOnError? })` —
  `config` is merged key by key.
- `removeNode(id)`, `connectSteps(from, to, port?)`, `disconnectSteps(from, to, port?)`
- `applyOps(ops)` — several edits together, all or none. Ops: `addNode`,
  `updateNode`, `moveNodes`, `removeNodes`, `addEdge`, `removeEdges`, `replace`.
  An `updateNode` op given `born` (the step's entry in the workflow's `born`)
  is refused when the step was since removed, renamed or replaced, even by
  one of the same name; the editor saves what was typed this way. With an
  empty `patch` it changes nothing and only checks, for the rest of the
  batch; `addNode`'s `{ from, born }` checks the step to connect from, and
  `run({ trigger, born })` and `registerSchedule(nodeId, born)` the trigger.
- `setWorkflow({ nodes, edges })` — replace everything, even with a copy of
  itself: every step is then a new step. An edge is `{ from, to, port? }`.

Reading: `getWorkflow()`, `describe()`, `listRuns()`, `getRun(id)`.

Running:

- `run({ trigger?, born?, input? })` — `trigger` names the trigger to start
  from when the workflow has several; `input` becomes `{{ trigger }}`. The
  editor's Run button always names the trigger it showed, with its `born`,
  so a trigger put in that one's place meanwhile is not started instead.
- `cancelRun(id)`, `retryRun(id)` (carries a failed or cancelled run on from
  the step it stopped at), `decide(runId, nodeId, { approved, comment? })`,
  `clearRuns()`.

## Triggers

A hook belongs to the trigger it was made for, as that step now exists.
Removing the step, renaming it, or replacing the workflow with `setWorkflow`
ends its hooks: they keep being delivered until the user deletes them under
Connections, and start nothing. A step added later under the same name is
another trigger, and needs its own.

**Schedule.** The gadget needs a Scheduled Tasks connection (the `SCHEDULER`
binding by default). `registerSchedule(nodeId)` registers the trigger as it
is now set; that creates a hook, listed in this gadget's Connections tab,
which the user turns on. After changing the trigger's timetable, register
again and ask the user to delete the earlier hook: it no longer starts runs.

**Events.** An `event` trigger is called by a connection's hook. From
`executeCode`, ask the gadget what to make the trigger's persistent stub
from, make it, and hand it to the hook:

```js
import { restore } from "cloudflare:workers";

const flow = env.MY_WORKFLOW.rpc;
const hook = flow[restore](await flow.triggerParams("new_email"));
await env.GMAIL.subscribeNewMessages(hook); // whichever hook the connection offers
```

The stub answers to `onSchedule`, `receiveEmail`, `receiveMessage` and
`receiveEvent`, and to `fire(payload)` for anything else. Each delivery starts
a run whose `{{ trigger }}` is what was delivered. A delivery the workflow has
no room to run (20 runs are open) is refused, for the connection to deliver
again. `triggerParams` works for a manual trigger too.

## Custom steps

For what the other kinds cannot express (a loop, several calls, reshaping
data), add a function to `CUSTOM_STEPS` in `server.js` and pick it in a
`code` step:

```js
export const CUSTOM_STEPS = {
  label_each: {
    description: "Adds a label to every issue in the input list.",
    async run(issues, { env }) {
      const done = [];
      for (const issue of issues) done.push(await env.GITHUB.addLabel(issue.number, "triage"));
      return done;
    },
  },
};
```

`run(input, { env, run, scope })` gets the step's `input` setting, the
gadget's connections, the run's `id` and `trigger`, and every earlier step's
output. What it returns is the step's output, and must be plain JSON data.

## Changing this gadget's code

- Every edit goes through `#edit`, in the mutation queue; code inside it must
  not call the public editing methods (that deadlocks).
- The `[restore]` method must keep answering to the params already handed
  out: `{ type: "trigger", node, key }` and `{ type: "agentDone", run, node, attempt }`.
  Hooks registered with a connection hold them.
- A run and the outputs of the steps that finished since its last write go to
  storage in one `put` (`#saveRun`). Keep it one: a restart between two
  writes must never find a step's output without the state that says the
  step finished, or the other way round.
- A run's first write is what starts it. A run that write did not keep is
  taken back whole (`#launch`), never kept as a failure by a later write: a
  schedule's firing is marked as answered in that same write, and one marked
  without its steps having run would never run. Those writes take turns in
  the edits' queue, each adding its firing to the list the one before left,
  and `#firings` in memory is always what storage holds.
- The run history and the firings are read when the object starts, before
  anything else and with no fallback (`#recover`): an object serving without
  them would write a new history over the kept one.
- Storage: `workflow`, `runs` (ids, newest first), `run:<id>`,
  `rungraph:<id>`, `out:<runId>:<nodeId>`, `hooks` (by trigger id: the key
  its stubs carry, and a schedule's registration), `firings`, `purge` (runs
  dropped from the history whose records are still being deleted).
