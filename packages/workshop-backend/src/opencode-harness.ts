// The OpenCode harness's host: a Durable Object, one per chat, that runs a turn's passes in
// OpenCode (see opencode-loop.ts for the workspace's side).
//
// OpenCode gets an object of its own because it can't share the workspace's: its tables are
// unprefixed, its boot refuses a database holding tables it doesn't know, it resumes interrupted
// sessions by itself at boot, and its alarm handler deletes the object's alarm. Here it has the
// whole database, wiped before and after every pass, so no session outlives the pass that made it
// and there is nothing for it to resume: the workspace resumes turns, from its own log.

import { DurableObject } from "cloudflare:workers";
import type { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import { createWorkshopLogger } from "./observability";
import type { HarnessStep, HarnessTool, OpenCodeTurn } from "./opencode-loop.js";

const logger = createWorkshopLogger("workshop.agent.opencode");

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

/** Hosts OpenCode for one chat's turns. */
export class OpenCodeHarness extends DurableObject<Cloudflare.Env> {
  #interrupt?: () => Promise<void>;
  // The pass running or winding down. A chat runs one turn at a time, but a stopped turn's pass
  // can still be closing when the next turn's starts, and two can't share the database.
  #pass: Promise<void> = Promise.resolve();

  /**
   * Runs one pass of a turn: OpenCode, with `tools` as its only tools, until `turn` lets it stop.
   * Throws if OpenCode fails the run.
   */
  async runPass(tools: HarnessTool[], turn: OpenCodeTurn): Promise<void> {
    let previous = this.#pass;
    let pass = this.#run(previous, tools, turn);
    this.#pass = pass.catch(() => {});
    await pass;
  }

  /** Interrupts the running pass, as Stop does; its `runPass` then returns. */
  async interrupt(): Promise<void> {
    await this.#interrupt?.();
  }

  async #run(previous: Promise<void>, tools: HarnessTool[], turn: OpenCodeTurn): Promise<void> {
    await previous;
    await this.ctx.storage.deleteAll();
    let opencode: OpenCodeWorkerd.Interface | undefined;
    try {
      // Imported here so the backend's other objects never load it (see cloudflare.config.ts).
      let { OpenCodeWorkerd } = await import("@opencode/sdk/workerd");
      let startedAt = Date.now();
      opencode = await OpenCodeWorkerd.create({
        storage: withoutAlarms(this.ctx.storage),
        config: CONFIG,
        plugins: [kernelPlugin(tools, turn)],
        fetch: (input, init) => modelFetch(new Request(input, init), turn),
        log: {level: "warn", emit: entry => logger.warn(`opencode: ${entry.message}`, {
          event: "agent.opencode.log",
        })},
      });
      logger.debug("opencode started", {
        event: "agent.opencode.started", durationMs: Date.now() - startedAt,
      });
      await runSession(opencode, turn, interrupt => this.#interrupt = interrupt);
    } finally {
      this.#interrupt = undefined;
      await opencode?.close();
      await this.ctx.storage.deleteAll();
    }
  }
}

// Prompts the session until the turn lets it stop, waiting out each execution.
async function runSession(opencode: OpenCodeWorkerd.Interface, turn: OpenCodeTurn,
                          setInterrupt: (interrupt: () => Promise<void>) => void) {
  let session = await opencode.sessions.create(
      {location: {directory: "/workspace"}, title: "Workshop turn"});
  let sessionID = session.id;
  setInterrupt(async () => { await opencode.sessions.interrupt({sessionID}); });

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
      await opencode.sessions.prompt({sessionID, text: "Continue."});
      while (true) {
        let next = await events.next();
        if (next.done) throw new Error("OpenCode's event stream ended during a run.");
        let event = next.value;
        if (event.type === "server.connected" || event.data.sessionID !== sessionID) continue;
        if (event.type === "session.execution.failed") {
          throw new Error(`OpenCode failed the run: ${JSON.stringify(event.data)}`);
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
function kernelPlugin(tools: HarnessTool[], turn: OpenCodeTurn)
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
              let result = await turn.tool(context.id);
              if (result.end) await ctx.session.interrupt({sessionID: context.sessionID});
              return {content: result.content};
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
async function modelFetch(request: Request, turn: OpenCodeTurn): Promise<Response> {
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
    chunk({role: "assistant", content: step.text}),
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
