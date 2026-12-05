// The OpenCode agent harness: a Worker whose one Durable Object, one per chat, runs a Workshop
// turn's passes in OpenCode. The Workshop reaches it through its OPENCODE_HARNESS binding, and
// keeps everything but the running of OpenCode (see workshop-backend's opencode-loop.ts).
//
// OpenCode is a Worker of its own so that its code is in no Workshop isolate: it is most of what
// a bundle holding it holds, and the Workshop's Durable Objects would each carry it in memory.
//
// OpenCode gets an object of its own because it can't share the workspace's: its tables are
// unprefixed, its boot refuses a database holding tables it doesn't know, it resumes interrupted
// sessions by itself at boot, and its alarm handler deletes the object's alarm. Here it has the
// whole database, wiped before and after every pass, so no session outlives the pass that made it
// and there is nothing for it to resume: the workspace resumes turns, from its own log.

import { DurableObject } from "cloudflare:workers";
import type { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import { createLogger } from "@gadgets/observability/logger";
import type { HarnessStep, HarnessTool, HarnessTurn } from "./contract.js";

/** What the harness's log lines carry: timings and OpenCode's words for a failure, no more. */
type OpenCodeLogFields = {
  durationMs: number;
  /** The kind of error OpenCode failed a run with. */
  errorType: string;
  status: number;
};

const logger = createLogger<OpenCodeLogFields>({ component: "workshop.agent.opencode" });

// The base URL of the one model OpenCode is configured with, whose requests `#modelFetch` answers.
const MODEL_URL = "https://kernel.invalid/v1";

// OpenCode's configuration: one agent and one model, both the kernel's, and nothing that would
// reach past the pass. The agent's prompt is never sent: the kernel answers every model request
// from its own transcript, system prompt included.
const CONFIG = {
  model: "kernel/turn",
  default_agent: "kernel",
  share: "disabled",
  update: "disable",
  snapshots: false,
  automations: false,
  compaction: {auto: false},
  providers: {
    kernel: {
      name: "Kernel",
      package: "@ai-sdk/openai-compatible",
      settings: {baseURL: MODEL_URL, apiKey: "unused"},
      models: {
        turn: {
          name: "Turn",
          limit: {context: 100_000_000, output: 100_000_000},
          capabilities: {tools: true, reasoning: {supported: false}},
        },
      },
    },
  },
  agents: {
    kernel: {
      description: "Runs a Workshop chat turn.",
      mode: "primary",
      system: "",
      // Code Mode's `execute` would hide the kernel's tools behind one of its own.
      permissions: [{action: "execute", resource: "*", effect: "deny"}],
    },
  },
} satisfies OpenCodeWorkerd.CreateOptions["config"];

// What OpenCode is handed for a response's text and a tool's result, which only the kernel keeps
// (see HarnessStep), so that its database never holds them.
const KEPT_BY_KERNEL = "[kept by the Workshop]";

// How long a pass's copy of the turn may outlive it if the object resets mid-pass: the alarm that
// wipes it is set for this long, renewed by each pass, and cleared once a pass wipes it itself.
const CLEANUP_DELAY_MS = 60 * 60 * 1000;

// A pass, from its `runPass` until it ends, so that Stop reaches it however far it has got.
type Pass = {interrupted: boolean, interrupt?: () => Promise<void>};

/** Hosts OpenCode for one chat's turns. */
export class OpenCodeHarness extends DurableObject<Cloudflare.Env> {
  #passes = new Map<string, Pass>();
  // The pass running or winding down. A chat runs one turn at a time, but a stopped turn's pass
  // can still be closing when the next turn's starts, and two can't share the database.
  #pass: Promise<void> = Promise.resolve();

  /**
   * Runs one pass of a turn, named `passId`: OpenCode, with `tools` as its only tools, until `turn`
   * lets it stop. Throws if OpenCode fails the run.
   */
  async runPass(passId: string, tools: HarnessTool[], turn: HarnessTurn): Promise<void> {
    let state: Pass = {interrupted: false};
    this.#passes.set(passId, state);
    let pass = this.#run(this.#pass, state, tools, turn);
    this.#pass = pass.catch(() => {});
    try {
      await pass;
    } finally {
      this.#passes.delete(passId);
    }
  }

  /** Interrupts pass `passId`, as Stop does, even one yet to start; its `runPass` then returns. */
  async interrupt(passId: string): Promise<void> {
    let pass = this.#passes.get(passId);
    if (!pass) return;
    pass.interrupted = true;
    await pass.interrupt?.();
  }

  /** Wipes what a pass the object reset during left behind, or waits out a pass still running. */
  override async alarm(): Promise<void> {
    if (this.#passes.size > 0) await this.ctx.storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
    else await this.ctx.storage.deleteAll();
  }

  async #run(previous: Promise<void>, pass: Pass, tools: HarnessTool[], turn: HarnessTurn) {
    await previous;
    if (pass.interrupted) return;
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.setAlarm(Date.now() + CLEANUP_DELAY_MS);
    let opencode: OpenCodeWorkerd.Interface | undefined;
    try {
      // Imported here, so that a wake for an alarm or an interrupt never loads it, which is why
      // the Worker defines `import.meta.url` (see cloudflare.config.ts).
      let { OpenCodeWorkerd } = await import("@opencode/sdk/workerd");
      let startedAt = Date.now();
      opencode = await OpenCodeWorkerd.create({
        storage: withoutAlarms(this.ctx.storage),
        config: CONFIG,
        plugins: [kernelPlugin(tools, turn)],
        fetch: (input, init) => modelFetch(new Request(input, init), turn),
        // OpenCode's messages can quote what it handles, so only that it logged one is logged.
        log: {level: "warn", emit: entry => logger[entry.level === "warn" ? "warn" : "error"](
            "opencode logged a problem", {event: "agent.opencode.log"})},
      });
      logger.debug("opencode started", {
        event: "agent.opencode.started", durationMs: Date.now() - startedAt,
      });
      await runSession(opencode, turn, pass);
    } finally {
      pass.interrupt = undefined;
      try {
        await opencode?.close();
      } finally {
        await this.ctx.storage.deleteAll();
        await this.ctx.storage.deleteAlarm();
      }
    }
  }
}

// Prompts the session until the turn lets it stop, waiting out each execution.
async function runSession(opencode: OpenCodeWorkerd.Interface, turn: HarnessTurn, pass: Pass) {
  let session = await opencode.sessions.create(
      {location: {directory: "/workspace"}, title: "Workshop turn"});
  let sessionID = session.id;
  if (pass.interrupted) return;
  pass.interrupt = async () => { await opencode.sessions.interrupt({sessionID}); };

  let stop = new AbortController();
  let events = opencode.events.subscribe({
    types: ["session.execution.succeeded", "session.execution.failed",
            "session.execution.interrupted"],
    signal: stop.signal,
  })[Symbol.asyncIterator]();
  try {
    // The stream opens with `server.connected`: wait for it, so no execution's end is missed.
    await events.next();
    do {
      if (pass.interrupted) return;
      await opencode.sessions.prompt({sessionID, text: "Continue."});
      while (true) {
        let next = await events.next();
        if (next.done) throw new Error("OpenCode's event stream ended during a run.");
        let event = next.value;
        if (event.type === "server.connected" || event.data.sessionID !== sessionID) continue;
        if (event.type === "session.execution.failed") {
          // Only the error's kind: its message and response can quote the turn.
          let {type, status} = event.data.error;
          logger.warn("opencode failed the run", {
            event: "agent.opencode.failed", errorType: type, status,
          });
          throw new Error(`OpenCode failed the run (${type}).`);
        }
        break;
      }
    } while (await turn.idle());
  } finally {
    // The stream doesn't end promptly once aborted, and nothing waits for it.
    stop.abort();
    void events.return?.();
  }
}

// The kernel's tools, under their own names, in place of all of OpenCode's.
function kernelPlugin(tools: HarnessTool[], turn: HarnessTurn)
    : NonNullable<OpenCodeWorkerd.CreateOptions["plugins"]>[number] {
  return {
    id: "workshop-kernel",
    async setup(ctx) {
      await ctx.tool.transform(editor => {
        for (let tool of editor.list()) editor.remove(tool.id);
        for (let tool of tools) {
          editor.add({
            name: tool.name,
            description: tool.description,
            input: tool.parameters as never,
            options: {codemode: false},
            execute: async (_input, context) => {
              // Reading `signal` asks OpenCode to keep this result when the call interrupts the
              // session, rather than replacing it with its own "interrupted".
              void context.signal;
              let result = await turn.tool();
              if (result.end) await ctx.session.interrupt({sessionID: context.sessionID});
              return {content: KEPT_BY_KERNEL};
            },
          });
        }
      });
      // A titled session asks for no title, and a failed request is the kernel's to retry.
      await ctx.session.hook("title", input => { input.result = "Workshop turn"; });
      await ctx.session.hook("retry", input => { input.decision = {retry: false}; });
    },
  };
}

// Answers OpenCode's requests to the kernel's model with the turn's next response, as an
// OpenAI-compatible chat completion stream. OpenCode reaches nothing else.
async function modelFetch(request: Request, turn: HarnessTurn): Promise<Response> {
  if (!request.url.startsWith(`${MODEL_URL}/`)) {
    return new Response("The OpenCode harness reaches only the kernel's model.", {status: 403});
  }
  return completionStream(await turn.model());
}

function completionStream(step: HarnessStep): Response {
  let chunk = (delta: unknown, finish: string | null = null) =>
      ({object: "chat.completion.chunk", choices: [{index: 0, delta, finish_reason: finish}]});
  let toolCalls = step.end ? [] : step.toolCalls;
  let chunks = [
    chunk({role: "assistant", content: KEPT_BY_KERNEL}),
    ...toolCalls.map((call, index) => chunk({tool_calls: [{
      index, id: call.id, type: "function", function: {name: call.name, arguments: call.arguments},
    }]})),
    chunk({}, toolCalls.length > 0 ? "tool_calls" : "stop"),
    // No tokens: the turn's usage is the kernel's to count, and OpenCode would compact on it.
    {object: "chat.completion.chunk", choices: [],
     usage: {prompt_tokens: 0, completion_tokens: 0, total_tokens: 0}},
  ];
  let body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {headers: {"content-type": "text/event-stream"}});
}

// The object's storage with its alarm withheld: the harness keeps no alarm, and OpenCode's idle
// suspension, the only thing that would set one, has nothing to suspend.
function withoutAlarms(storage: DurableObjectStorage): DurableObjectStorage {
  return new Proxy(storage, {
    get(target, property) {
      if (property === "setAlarm" || property === "deleteAlarm") return async () => {};
      if (property === "getAlarm") return async () => null;
      let value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The Worker serves nothing: it is reached through its Durable Object binding alone. */
export default {
  fetch: () => new Response(null, { status: 404 }),
};
