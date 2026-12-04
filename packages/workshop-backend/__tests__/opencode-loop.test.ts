import {expect, it, vi} from "vitest";
import type {AgentLoopConfig, AgentTool, StreamFn} from "@earendil-works/pi-agent-core";
import type {AssistantMessage} from "@earendil-works/pi-ai";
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
