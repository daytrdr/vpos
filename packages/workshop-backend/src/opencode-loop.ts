// The OpenCode agent harness, as the workspace runs it: a stand-in for pi-agent-core's
// `runAgentLoopContinue` in which OpenCode, hosted by an OpenCodeHarness Durable Object
// (opencode-harness.ts), decides when the turn asks the model again and when it runs the tools the
// model called, while the kernel keeps everything else.
//
// The kernel owns the conversation. OpenCode's session is a throwaway: every model request it makes
// is answered here, from the kernel's own transcript, through the turn's `streamFn` (so the
// deployment's routing, billing and request caching apply as they do on Pi), and every tool it runs
// is the kernel's, through pi-agent-core's `runToolCall`. What reaches the event sink is what pi's
// loop emits for the same steps, so the overseer persists, streams, commits and traces an OpenCode
// turn exactly as it does a Pi turn.

import { RpcTarget } from "cloudflare:workers";
import {
  DEFAULT_AGENT_IDENTITY, runToolCall, type AgentContext, type AgentEventSink,
  type AgentLoopConfig, type AgentMessage, type AgentToolResult, type StreamFn,
} from "@earendil-works/pi-agent-core";
import {
  mergeClientIdentity, normalizeContext, type AssistantMessage, type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { obsContext } from "./observability";
import type { OpenCodeHarness } from "./opencode-harness.js";

/** An agent loop: pi-agent-core's `runAgentLoopContinue`, or `openCodeLoop`'s stand-in for it. */
export type AgentLoop = (context: AgentContext, config: AgentLoopConfig, emit: AgentEventSink,
                         signal: AbortSignal | undefined, streamFn: StreamFn)
    => Promise<AgentMessage[]>;

/** A kernel tool, declared to OpenCode under its own name. */
export type HarnessTool = {
  name: string;
  description: string;
  /** The tool's parameters, as JSON Schema. */
  parameters: Record<string, unknown>;
};

/**
 * One model response, as OpenCode is handed it: what it needs to go on, and no more of the turn.
 * The model never reads OpenCode's copy of the conversation, only the kernel's, so OpenCode is
 * handed none of the response's text, and none of a tool's result (see HarnessToolResult).
 */
export type HarnessStep = {
  /** Whether OpenCode must stop: the kernel ended the turn, or the response ended it. */
  end: boolean;
  /** The calls OpenCode is to run, by id, with the arguments its tool schemas check. */
  toolCalls: {id: string, name: string, arguments: string}[];
};

/** A tool call's outcome, as OpenCode is handed it: the result itself stays with the kernel. */
export type HarnessToolResult = {
  /** Whether OpenCode must stop now rather than ask the model again. */
  end: boolean;
};

// A response's tool calls, and their batch once it has run.
type Step = {message: AssistantMessage, toolCalls: ToolCall[], batch?: Promise<Batch>};

// A batch's results, and whether OpenCode must stop after it.
type Batch = {results: ToolResultMessage[], stop: boolean};

const ENDED: HarnessStep = {end: true, toolCalls: []};

/**
 * The agent loop that runs a turn in OpenCode, hosted by `harness`. Called as
 * `runAgentLoopContinue` is, it emits the same events for the same steps and returns the messages
 * the turn added.
 */
export function openCodeLoop(harness: DurableObjectStub<OpenCodeHarness>): AgentLoop {
  return async (context, config, emit, signal, streamFn) => {
    let turn = new OpenCodeTurn({...context}, config, emit, signal, streamFn);
    let passId = crypto.randomUUID();
    await emit({type: "agent_start"});
    await emit({type: "turn_start"});
    let failure: {error: unknown} | undefined;
    // A turn stopped already never starts OpenCode.
    if (!signal?.aborted) {
      // Stop reaches OpenCode as an interrupt; the in-flight model request or tool sees `signal`.
      // The pass is started first, so the interrupt always finds it.
      let tools = (context.tools ?? []).map(tool => ({
        name: tool.name,
        description: tool.description,
        // TypeBox schemas carry symbol-keyed metadata, which RPC can't serialize.
        parameters: JSON.parse(JSON.stringify(tool.parameters)) as Record<string, unknown>,
      }));
      let pass = harness.runPass(passId, tools, turn);
      let aborted = new Promise<void>(resolve => signal?.addEventListener("abort", () => {
        harness.interrupt(passId).catch(() => {});
        resolve();
      }, {once: true}));
      try {
        await Promise.race([pass, aborted]);
      } catch (error) {
        failure = {error};
      }
    }
    await turn.finish(failure);
    return turn.newMessages;
  };
}

/**
 * One OpenCode pass of a turn, as the harness reaches it: OpenCode calls `model()` for each model
 * request, `tool()` for each tool call, and `idle()` whenever it would stop. Each step follows pi's
 * loop: steering messages before the request, the step's tool calls run in the model's order, then
 * `finishTurn` and `turn_end`.
 */
export class OpenCodeTurn extends RpcTarget {
  /** The messages this turn added, as `runAgentLoopContinue` returns them. */
  readonly newMessages: AgentMessage[] = [];
  #context: AgentContext;
  #config: AgentLoopConfig;
  #emit: AgentEventSink;
  #signal: AbortSignal | undefined;
  #streamFn: StreamFn;
  #requests = 0;
  #ended = false;
  #steers: AgentMessage[] = [];
  // The latest response's tool calls, and their results once the first call ran the batch.
  #step?: Step;
  // OpenCode's calls still running: a stopped pass returns before they do.
  #calls = new Set<Promise<unknown>>();
  // What failed one of OpenCode's calls, which fails the turn.
  #failure?: {error: unknown};
  // The turn's observability context, which OpenCode's calls arrive without: they come over RPC.
  #observed = obsContext.get();

  constructor(context: AgentContext, config: AgentLoopConfig, emit: AgentEventSink,
              signal: AbortSignal | undefined, streamFn: StreamFn) {
    super();
    this.#context = context;
    this.#config = config;
    this.#emit = emit;
    this.#signal = signal;
    this.#streamFn = streamFn;
  }

  /** Makes the turn's next model request, and returns the response for OpenCode to act on. */
  model(): Promise<HarnessStep> {
    return this.#call(() => this.#model(), ENDED);
  }

  /**
   * Runs a tool call of the latest response. The first call OpenCode runs runs them all, in the
   * model's order, as pi's sequential execution does; each call then waits for them.
   */
  tool(): Promise<HarnessToolResult> {
    return this.#call(() => this.#tool(), {end: true});
  }

  /**
   * Called when OpenCode stops. Returns whether the turn goes on, which it does after a tool batch
   * that didn't end it, and while steering messages wait; otherwise the turn ends here.
   */
  idle(): Promise<boolean> {
    return this.#call(() => this.#idle(), false);
  }

  /**
   * Ends the turn once the pass is over, however it ended: after OpenCode's calls still running,
   * so that nothing they record lands after the turn's end and the workspace's next turn. A
   * response whose calls never ran is recorded with them unrun. Throws what failed the turn: the
   * kernel's own failure, which OpenCode saw only as a failed call, or else `pass`'s.
   */
  async finish(pass?: {error: unknown}): Promise<void> {
    while (this.#calls.size > 0) await Promise.allSettled(this.#calls);
    let failure = this.#failure ?? pass;
    if (failure) throw failure.error;
    if (!this.#ended && this.#step) await (this.#step.batch ??= this.#runBatch(this.#step));
    await this.#end();
  }

  // Runs one of OpenCode's calls. Once one fails, as when a step's commit does, the turn is over:
  // OpenCode may carry on past a failed call, but no call after it does anything.
  #call<T>(work: () => Promise<T>, ended: T): Promise<T> {
    if (this.#failure) return Promise.resolve(ended);
    let call = obsContext.with(this.#observed, work).catch((error: unknown) => {
      this.#failure ??= {error};
      throw error;
    });
    this.#calls.add(call);
    call.finally(() => this.#calls.delete(call)).catch(() => {});
    return call;
  }

  async #model(): Promise<HarnessStep> {
    if (this.#ended || this.#signal?.aborted) return ENDED;
    // The last response's calls are run, and their step committed, before the next request, as
    // pi does: OpenCode may ask again without running them, or past their failure.
    if (this.#step) await (this.#step.batch ??= this.#runBatch(this.#step));
    if (this.#ended || this.#signal?.aborted) return ENDED;
    this.#step = undefined;
    if (this.#requests++ > 0) await this.#emit({type: "turn_start"});
    let steers = [...this.#steers, ...(await this.#config.getSteeringMessages?.() ?? [])];
    this.#steers = [];
    for (let message of steers) await this.#append(message);

    let message = await this.#streamResponse();
    this.newMessages.push(message);
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      await this.#finishStep(message, []);
      await this.#end();
      return ENDED;
    }
    let toolCalls = message.content.filter(part => part.type === "toolCall");
    if (toolCalls.length === 0) {
      if (await this.#finishStep(message, [])) await this.#end();
      return {end: this.#ended, toolCalls: []};
    }
    this.#step = {message, toolCalls};
    return {
      end: false,
      toolCalls: toolCalls.map(call =>
          ({id: call.id, name: call.name, arguments: JSON.stringify(call.arguments)})),
    };
  }

  async #tool(): Promise<HarnessToolResult> {
    let step = this.#step;
    if (this.#ended || !step || (!step.batch && this.#signal?.aborted)) {
      return {end: true};
    }
    step.batch ??= this.#runBatch(step);
    return {end: (await step.batch).stop || this.#ended};
  }

  async #idle(): Promise<boolean> {
    if (this.#ended || this.#signal?.aborted) return false;
    let step = this.#step;
    let stop = step ? (await (step.batch ??= this.#runBatch(step))).stop : true;
    if (this.#ended) return false;
    this.#steers.push(...(await this.#config.getSteeringMessages?.() ?? []));
    if (!stop || this.#steers.length > 0) return true;
    await this.#end();
    return false;
  }

  async #end(): Promise<void> {
    if (this.#ended) return;
    this.#ended = true;
    await this.#emit({type: "agent_end", messages: this.newMessages});
  }

  // Calls `finishTurn` and emits `turn_end`, as pi does after every step. Returns whether the
  // decision ends the turn.
  async #finishStep(message: AssistantMessage, toolResults: ToolResultMessage[]): Promise<boolean> {
    let decision = await this.#config.finishTurn?.(
        {message, toolResults, context: this.#context, newMessages: this.newMessages}, this.#signal);
    await this.#emit({type: "turn_end", message, toolResults});
    return decision?.action === "end";
  }

  async #append(message: AgentMessage): Promise<void> {
    await this.#emit({type: "message_start", message});
    await this.#emit({type: "message_end", message});
    this.#context.messages.push(message);
    this.newMessages.push(message);
  }

  // pi's sequential tool execution, then the step's end. `stop` says whether OpenCode must stop:
  // the decision ended the turn, every call asked to terminate, or the turn was stopped.
  async #runBatch(step: Step): Promise<Batch> {
    let {message, toolCalls} = step;
    let results: ToolResultMessage[] = [];
    let terminate = true;
    for (let toolCall of toolCalls) {
      // A stopped turn runs no further call; the model is told of those it left unrun, as on Pi.
      if (this.#signal?.aborted) break;
      await this.#emit({type: "tool_execution_start", toolCallId: toolCall.id,
                        toolName: toolCall.name, args: toolCall.arguments});
      let outcome: {result: AgentToolResult<ToolResultMessage["details"]>, isError: boolean,
                    durationMs?: number} =
          message.stopReason === "length"
            ? {result: errorResult(`Tool call "${toolCall.name}" was not executed: the response ` +
                  "hit the output token limit, so its arguments may be truncated. Re-issue the " +
                  "tool call with complete arguments."), isError: true}
            : await runToolCall(toolCall, {
                tools: this.#context.tools ?? [],
                assistantMessage: message,
                context: this.#context,
                signal: this.#signal,
                beforeToolCall: this.#config.beforeToolCall,
                afterToolCall: this.#config.afterToolCall,
                onUpdate: partialResult => this.#emit({
                  type: "tool_execution_update", toolCallId: toolCall.id, toolName: toolCall.name,
                  args: toolCall.arguments, partialResult,
                }),
              });
      let durationMs = outcome.durationMs === undefined ? {} : {durationMs: outcome.durationMs};
      await this.#emit({type: "tool_execution_end", toolCallId: toolCall.id,
                        toolName: toolCall.name, result: outcome.result, isError: outcome.isError,
                        ...durationMs});
      let result: ToolResultMessage = {
        role: "toolResult",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: outcome.result.content ?? [],
        details: outcome.result.details,
        usage: outcome.result.usage,
        isError: outcome.isError,
        ...durationMs,
        timestamp: Date.now(),
      };
      await this.#emit({type: "message_start", message: result});
      await this.#emit({type: "message_end", message: result});
      results.push(result);
      terminate &&= outcome.result.terminate === true;
    }
    for (let result of results) {
      this.#context.messages.push(result);
      this.newMessages.push(result);
    }
    let end = await this.#finishStep(message, results);
    if (end) await this.#end();
    return {results, stop: end || terminate || !!this.#signal?.aborted};
  }

  // pi's streamAssistantResponse: the request is built from the kernel's transcript alone.
  async #streamResponse(): Promise<AssistantMessage> {
    let config = this.#config;
    let messages = this.#context.messages;
    if (config.transformContext) messages = await config.transformContext(messages, this.#signal);
    let llmContext = normalizeContext({messages: await config.convertToLlm(messages)});
    let apiKey = (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) ||
        config.apiKey;
    let response = await this.#streamFn(config.model, llmContext, {
      ...config,
      apiKey,
      identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
      signal: this.#signal,
    });
    let result = async () => Object.assign(
        await response.result(), {thinkingLevel: config.reasoning ?? "off"});
    let partial: AssistantMessage | undefined;
    for await (let event of response) {
      if (event.type === "start") {
        partial = event.partial;
        this.#context.messages.push(partial);
        await this.#emit({type: "message_start", message: {...partial}});
      } else if (event.type === "done" || event.type === "error") {
        break;
      } else if (partial) {
        partial = event.partial;
        this.#context.messages[this.#context.messages.length - 1] = partial;
        await this.#emit(
            {type: "message_update", assistantMessageEvent: event, message: {...partial}});
      }
    }
    let message = await result();
    if (partial) {
      this.#context.messages[this.#context.messages.length - 1] = message;
    } else {
      this.#context.messages.push(message);
      await this.#emit({type: "message_start", message: {...message}});
    }
    await this.#emit({type: "message_end", message});
    return message;
  }
}

function errorResult(text: string): AgentToolResult<ToolResultMessage["details"]> {
  return {content: [{type: "text", text}], details: {}};
}
