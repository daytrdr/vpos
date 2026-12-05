import { afterAll, beforeAll, expect, it } from "vitest";
import type { RpcStub } from "capnweb";
import type {
  AdminApi, AiChatMessage, AuthenticatedApi, Overseer,
} from "@gadgets/workshop-shared/api";
import { loadAllChatHistory } from "../src/agent-session.js";
import {
  startHarness, TEST_GATEKEEPER_BINDING, TEST_GATEKEEPER_DIR, TEST_VENDOR_ID, type Harness,
} from "../src/harness.js";
import {
  SCRIPTED_MODEL_ID, scriptedModelRouter, type ChatCompletionStep, type RoutedScriptedModel,
} from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames, signUp, waitFor, waitForIdleChat } from "../src/rpc-client.js";

// Which harnesses are offered is deployment-wide, so this file owns its harness and runs serially.
const [ADMIN_USERNAME] = nextUsernames("opencodeadmin");
const models = scriptedModelRouter();
const network = new NetworkInterceptor({ handlers: [models.handler] });
const fileScope = new DisposableStack();
let harness: Harness;
let admin: RpcStub<AdminApi>;

beforeAll(async () => {
  network.install();
  harness = await startHarness({
    gatekeepers: [{ binding: TEST_GATEKEEPER_BINDING, dir: TEST_GATEKEEPER_DIR }],
    opencodeHarness: true,
    patchWorkshop: config => {
      config.vars = { ...config.vars, ADMINS: [ADMIN_USERNAME!] };
    },
  });
  const api = fileScope.use(await signUp(fileScope.use(connect(harness.url)), ADMIN_USERNAME!));
  const stub = await api.getAdminApi();
  if (stub === null) throw new Error("The admin API was unavailable");
  admin = fileScope.use(stub);
});

afterAll(async () => {
  try {
    fileScope.dispose();
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

const PROMPT = "Which blueprints can I start from?";

/** A fresh user with the scripted model, in a new workspace. */
async function withUser(script: readonly ChatCompletionStep[],
    test: (ws: RpcStub<Overseer>, model: RoutedScriptedModel, api: RpcStub<AuthenticatedApi>)
        => Promise<void>) {
  const model = models.script(script);
  const [username] = nextUsernames("opencodeuser");
  using publicApi = connect(harness.url);
  using api = await signUp(publicApi, username!);
  await api.addModel(model.userModel.profile, model.userModel.config);
  using ws = await api.newWorkspace();
  await test(ws, model, api);
}

const history = (ws: RpcStub<Overseer>, chatId: number) =>
  loadAllChatHistory(before => ws.getChatHistory(chatId, before));

const steps = (messages: AiChatMessage[]) => messages.flatMap(message => message.type === "message"
  ? [
      ...message.message ? [`${message.author.type}: ${message.message}`] : [],
      ...(message.toolCalls ?? []).map(call =>
          `tool: ${call.toolName}${call.error === undefined ? "" : " (failed)"}`),
    ]
  : []);

// The OpenAI chat messages the model was sent in request `n`.
const sent = (model: RoutedScriptedModel, n: number) =>
  (model.requests[n] as {messages: {role: string, content?: unknown, tool_call_id?: string}[]})
    .messages;

it("offers Pi alone until an admin turns OpenCode on", async () => {
  await withUser([], async (ws, _model, api) => {
    expect(await api.listAgentHarnesses()).toEqual(["pi"]);
    await expect(ws.newChat(PROMPT, SCRIPTED_MODEL_ID, undefined, undefined, undefined,
                            { harness: "opencode" })).rejects.toThrow("does not offer");
  });
  await admin.setAgentHarnessEnabled("opencode", true);
  await withUser([], async (_ws, _model, api) => {
    expect(await api.listAgentHarnesses()).toEqual(["pi", "opencode"]);
  });
});

it("runs a turn in OpenCode with the kernel's tools, transcript and log", async () => {
  await withUser([
    { toolCalls: [
      { id: "first-list", name: "listBlueprints", arguments: {} },
      { id: "second-list", name: "listBlueprints", arguments: {} },
    ] },
    { text: "You can start from any of them." },
  ], async (ws, model) => {
    const chatId = await ws.newChat(PROMPT, SCRIPTED_MODEL_ID, undefined, undefined, undefined,
                                    { harness: "opencode" });
    await waitForIdleChat(ws, chatId);

    expect(model.remainingSteps()).toBe(0);
    expect(model.requests).toHaveLength(2);
    // The second request is the kernel's transcript: the prompt, both calls, then both results,
    // in the model's order, and nothing of OpenCode's.
    const second = sent(model, 1);
    expect(second.filter(message => message.role === "tool").map(message => message.tool_call_id))
      .toEqual(["first-list", "second-list"]);
    expect(JSON.stringify(second)).not.toContain("Continue.");
    expect(steps(await history(ws, chatId))).toEqual([
      `user: ${PROMPT}`,
      "tool: listBlueprints",
      "tool: listBlueprints",
      "agent: You can start from any of them.",
    ]);
  });
});

it("runs a Pi turn and an OpenCode turn in one chat, per message", async () => {
  await withUser([
    { text: "Pi here." },
    { toolCall: { id: "list", name: "listBlueprints", arguments: {} } },
    { text: "OpenCode here." },
  ], async (ws, model) => {
    const chatId = await ws.newChat(PROMPT, SCRIPTED_MODEL_ID);
    await waitForIdleChat(ws, chatId);
    await ws.sendChatMessage(chatId, "Again, please.", SCRIPTED_MODEL_ID, undefined, undefined,
                             undefined, { harness: "opencode" });
    await waitFor("the OpenCode turn's reply", async () =>
      steps(await history(ws, chatId)).includes("agent: OpenCode here.") || null);
    await waitForIdleChat(ws, chatId);

    expect(model.remainingSteps()).toBe(0);
    // OpenCode's first request replays the Pi turn as the kernel recorded it.
    expect(JSON.stringify(sent(model, 1))).toContain("Pi here.");
    expect(steps(await history(ws, chatId))).toEqual([
      `user: ${PROMPT}`,
      "agent: Pi here.",
      "user: Again, please.",
      "tool: listBlueprints",
      "agent: OpenCode here.",
    ]);
  });
});

const OPENCODE = { harness: "opencode" } as const;

/** Starts an OpenCode turn on `prompt` in a new chat. */
const startOpenCodeChat = (ws: RpcStub<Overseer>, prompt = PROMPT) =>
  ws.newChat(prompt, SCRIPTED_MODEL_ID, undefined, undefined, undefined, OPENCODE);

it("reads a message sent while OpenCode works at the turn's next step", async () => {
  const steer = "Only the ones about habits.";
  const answer = Promise.withResolvers<void>();
  await withUser([
    { toolCall: { id: "list", name: "listBlueprints", arguments: {} }, after: answer.promise },
    { text: "Here are the habit ones." },
  ], async (ws, model) => {
    const chatId = await startOpenCodeChat(ws);
    await waitFor("the first model request", async () => model.requests.length === 1 || null);
    await ws.sendChatMessage(chatId, steer, SCRIPTED_MODEL_ID);
    answer.resolve();
    await waitForIdleChat(ws, chatId);

    expect(model.requests).toHaveLength(2);
    const second = sent(model, 1);
    // The steer follows the step's tool result, as on Pi.
    expect(second.at(-1)).toMatchObject({ role: "user" });
    expect(JSON.stringify(second.at(-1))).toContain(steer);
    expect(steps(await history(ws, chatId))).toEqual([
      `user: ${PROMPT}`,
      "tool: listBlueprints",
      `user: ${steer}`,
      "agent: Here are the habit ones.",
    ]);
  });
});

it("ends the turn when the agent waits on the user's decision", async () => {
  await withUser([
    { toolCall: { id: "connect", name: "requestConnection", arguments: {
      vendorId: TEST_VENDOR_ID, resourceUrl: "https://gadgets-test.example/things/opencode",
      reason: "Store the habits.", bindingName: "HABITS",
    } } },
    { text: "Never requested: the turn waits for the user." },
  ], async (ws, model) => {
    const chatId = await startOpenCodeChat(ws);
    await waitForIdleChat(ws, chatId);

    expect(model.requests).toHaveLength(1);
    expect(model.remainingSteps()).toBe(1);
    const card = (await history(ws, chatId)).find(message => message.type === "connectionRequest");
    expect(card).toMatchObject({ state: "pending", bindingName: "HABITS" });
  });
});

it("stops an OpenCode turn, and runs the chat's next one", async () => {
  await withUser([{ pending: true }, { text: "Back again." }], async (ws, model) => {
    const chatId = await startOpenCodeChat(ws);
    await waitFor("the first model request", async () => model.requests.length === 1 || null);
    await ws.stopAgent(chatId);
    await waitForIdleChat(ws, chatId);

    await ws.sendChatMessage(chatId, "Try again.", SCRIPTED_MODEL_ID, undefined, undefined,
                             undefined, OPENCODE);
    await waitFor("the next turn's reply", async () =>
      steps(await history(ws, chatId)).includes("agent: Back again.") || null);
    await waitForIdleChat(ws, chatId);
    expect(model.remainingSteps()).toBe(0);
  });
});

it("reports a failed model request once, as a Pi turn does", async () => {
  await withUser([
    { error: { status: 400, message: "scripted bad request" } },
    { text: "Never requested: OpenCode doesn't retry." },
  ], async (ws, model) => {
    const chatId = await startOpenCodeChat(ws);
    await waitForIdleChat(ws, chatId);

    expect(model.requests).toHaveLength(1);
    const failure = (await history(ws, chatId)).findLast(message => message.type === "error");
    expect(JSON.stringify(failure)).toContain("scripted bad request");
  });
});
