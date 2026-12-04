import {expect, it, vi} from "vitest";
import type {AgentLoopConfig, AgentTool, StreamFn} from "@earendil-works/pi-agent-core";
import type {AssistantMessage} from "@earendil-works/pi-ai";
import {obsContext} from "../src/observability";
import {OpenCodeTurn} from "../src/opencode-loop";

// A model response calling the `hold` tool once.
const RESPONSE = {
  role: "assistant",
  content: [{type: "toolCall", id: "call", name: "hold", arguments: {}}],
  stopReason: "toolUse",
  timestamp: 0,
} as unknown as AssistantMessage;

const streamFn = (async () => ({
  async *[Symbol.asyncIterator]() {},
  result: async () => RESPONSE,
})) as unknown as StreamFn;

const config = {
  model: {provider: "test"},
  convertToLlm: async (messages: unknown[]) => messages,
} as unknown as AgentLoopConfig;

it("ends a stopped turn only once the tool batch running in it has", async () => {
  let release = Promise.withResolvers<void>();
  let events: string[] = [];
  let hold: AgentTool = {
    name: "hold", label: "hold", description: "Waits.",
    parameters: {type: "object", properties: {}} as AgentTool["parameters"],
    execute: async () => {
      events.push("tool runs");
      await release.promise;
      return {content: [{type: "text", text: "held"}], details: {}};
    },
  };
  let stop = new AbortController();
  let turn = new OpenCodeTurn({systemPrompt: "", messages: [], tools: [hold]}, config,
                              async event => { events.push(event.type); }, stop.signal, streamFn);

  expect((await turn.model()).toolCalls).toHaveLength(1);
  let call = turn.tool();
  await vi.waitFor(() => expect(events).toContain("tool runs"));
  stop.abort();
  let finished = turn.finish();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(events).not.toContain("agent_end");

  release.resolve();
  await finished;
  expect(await call).toEqual({end: true});
  expect(events.slice(events.indexOf("tool runs") + 1)).toEqual([
    "tool_execution_end", "message_start", "message_end", "turn_end", "agent_end",
  ]);
  // OpenCode's calls after the turn's end change nothing.
  expect(await turn.model()).toMatchObject({end: true});
  expect(await turn.idle()).toBe(false);
});

/** A turn with a `hold` tool that counts its runs, recording the events it emits. */
function turnWith(emit: (type: string) => Promise<void> | void, signal?: AbortSignal) {
  let runs = 0;
  let hold: AgentTool = {
    name: "hold", label: "hold", description: "Counts.",
    parameters: {type: "object", properties: {}} as AgentTool["parameters"],
    execute: async () => {
      runs++;
      return {content: [{type: "text", text: "ran"}], details: {}};
    },
  };
  let turn = new OpenCodeTurn({systemPrompt: "", messages: [], tools: [hold]}, config,
                              async event => { await emit(event.type); }, signal, streamFn);
  return {turn, runs: () => runs};
}

it("ends the turn when a step fails to commit, however OpenCode carries on", async () => {
  let commit = new Error("commit failed");
  let {turn} = turnWith(type => { if (type === "turn_end") throw commit; });
  await turn.model();
  await expect(turn.tool()).rejects.toBe(commit);

  // OpenCode treats the failed call as the tool's, and asks the model again: nothing happens.
  expect(await turn.model()).toEqual({end: true, toolCalls: []});
  expect(await turn.idle()).toBe(false);
  await expect(turn.finish()).rejects.toBe(commit);
});

it("records a response stopped before its calls ran, and runs none of them", async () => {
  let events: string[] = [];
  let stop = new AbortController();
  let {turn, runs} = turnWith(type => { events.push(type); }, stop.signal);
  expect((await turn.model()).toolCalls).toHaveLength(1);
  stop.abort();
  expect(await turn.tool()).toEqual({end: true});
  await turn.finish();

  expect(runs()).toBe(0);
  expect(events.slice(events.lastIndexOf("message_end") + 1)).toEqual(["turn_end", "agent_end"]);
  expect(turn.newMessages.map(message => message.role)).toEqual(["assistant"]);
});

it("runs OpenCode's calls in the turn's observability context, which RPC doesn't carry", async () => {
  let seen: unknown;
  let probe: AgentTool = {
    name: "hold", label: "probe", description: "Reads the context.",
    parameters: {type: "object", properties: {}} as AgentTool["parameters"],
    execute: async () => {
      seen = obsContext.get();
      return {content: [{type: "text", text: "seen"}], details: {}};
    },
  };
  let turn = obsContext.with({agentName: "workshop-agent", gadgetId: "gadget", chatId: 7}, () =>
      new OpenCodeTurn({systemPrompt: "", messages: [], tools: [probe]}, config, async () => {},
                       undefined, streamFn));
  await turn.model();
  await turn.tool();
  expect(seen).toMatchObject({agentName: "workshop-agent", gadgetId: "gadget", chatId: 7});
});
