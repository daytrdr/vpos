// The agent's generateImage tool makes a picture with the turn's image model and saves it in a
// worktree (see agent.ts). The tests here run the real runAgent with pi's faux provider standing
// in for the chat's model, and a stubbed fetch() standing in for OpenAI's Images API.

import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { keyString } from "@gadgets/typed-storage";
import { codeChangeSerializedSize, MAX_CODE_CHANGE_SIZE } from "@gadgets/workshop-shared/code-change";
import type {
  AiChatAuthorInfo, AiChatMessage, AiModelConfig,
} from "@gadgets/workshop-shared/api";
import { runAgent, type WorktreeTurnAccess } from "../src/agent";
import type { OverseerDurableObject } from "../src/overseer.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const USER: AiChatAuthorInfo = { type: "user", id: "alice@example.com", name: "Alice" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "faux-model", name: "Faux" };
const CHAT = 1;
const IMAGE_MODEL: AiModelConfig = {
  provider: "openai", model: "gpt-image-2.6-sunburst", apiToken: "sk-image",
  apiUrl: "https://images.example/v1",
};
// A 1x1 PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_BYTES = Uint8Array.fromBase64(PNG).byteLength;

afterEach(() => vi.unstubAllGlobals());

// Answers each request to the Images API with the PNG, and returns the bodies it was sent.
function stubImagesApi(): Record<string, unknown>[] {
  let requests: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe("https://images.example/v1/images/generations");
    requests.push(JSON.parse(init!.body as string));
    return Response.json({ data: [{ b64_json: PNG }] });
  });
  return requests;
}

// A chat with an empty worktree `OUTPUTS` and a gadget `APP`. The test deployment has no AI
// Gateway, so the image model is called at its own URL.
let doCounter = 0;
async function withChat(fn: (impl: any, ids: { worktree: number, gadget: number }) => Promise<void>)
    : Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`generate-image-${++doCounter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    impl.storage.chatMeta.put(
        { id: CHAT, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });
    let { id: worktree } = await impl.createWorktree("Outputs", CHAT);
    let { id: gadget } = impl.createGadget("App", "APP", CHAT);
    await impl.commitAgentStep(CHAT, AGENT, [], {
      changes: [], addedBindings: [], worktreeCommits: [], blueprintMerges: [],
      createdGadgets: [{ gadgetId: gadget, title: "App", bindingName: "APP" }],
      createdWorktrees: [{ worktreeId: worktree, title: "Outputs", bindingName: "OUTPUTS" }],
    });
    await fn(impl, { worktree, gadget });
  });
}

function chatMessages(impl: any): AiChatMessage[] {
  return [...impl.storage.chats.list({ prefix: `${keyString(CHAT)}.` })];
}

// Runs one agent turn, prompted by a new user message, in which the model makes each step's
// calls in turn and then stops, with `imageModel` as the turn's image model if it has one.
// Returns the results of the calls the model was shown: of the whole chat, and of this turn.
async function agentTurn(impl: any, steps: ReturnType<typeof fauxToolCall>[][],
                         imageModel?: AiModelConfig) {
  let sequence = impl.nextChatSequence(CHAT);
  impl.storage.chats.put({
    chatId: CHAT, sequence, timestamp: impl.getChatTimestamp(), author: USER,
    type: "message", message: "Go.",
  });
  let faux = createFauxCore({ models: [{ id: "faux-model" }] });
  let last: Message[] = [];
  faux.setResponses([
    ...steps.map(calls => fauxAssistantMessage(calls, { stopReason: "toolUse" })),
    fauxAssistantMessage(fauxText("Done.")),
  ].map(step => (context: TranscriptContext) => {
    last = structuredClone(context.messages);
    return step;
  }));
  await runAgent(impl, { model: faux.getModel(), stream: faux.stream }, CHAT, AGENT,
      new AbortController().signal, USER,
      { provider: "cloudflare", model: "faux-model", apiToken: "" } as any, undefined, imageModel);
  let results = last.flatMap(message => message.role === "toolResult" ? [message.content] : []);
  let texts = results.map(
      content => content.map(part => part.type === "text" ? part.text : "").join(""));
  return { results, texts, turn: texts.slice(-steps.flat().length) };
}

const generate = (input: Record<string, unknown>) => fauxToolCall("generateImage",
    { prompt: "A bull facing a bear.", workpiece: "OUTPUTS", filename: "art/bull.png", ...input });

describe("the agent's generateImage tool", () => {
  it("saves the image in the worktree and says how to show it", () => withChat(async (impl, ids) => {
    let requests = stubImagesApi();
    let { turn } = await agentTurn(
        impl, [[generate({ shape: "landscape", quality: "low" })]], IMAGE_MODEL);

    expect(requests).toEqual([{
      model: IMAGE_MODEL.model, prompt: "A bull facing a bear.", n: 1, size: "1536x1024",
      quality: "low", output_format: "png",
    }]);
    expect(turn).toEqual([`Saved the image (${PNG_BYTES} bytes) as art/bull.png. Show it in ` +
        "your answer with ![description](worktree://OUTPUTS/art/bull.png)."]);

    // The file is a change of the step, like one executeCode wrote, and holds the image's bytes.
    let step = chatMessages(impl).findLast(msg => msg.type === "changes")!;
    let setBytes = { oid: expect.any(String), byteLength: PNG_BYTES };
    expect(step).toMatchObject({
      type: "changes", author: AGENT, change: { [ids.worktree]: [["art/bull.png", { setBytes }]] },
    });
    let call = chatMessages(impl).flatMap(msg => msg.type === "message" ? msg.toolCalls ?? [] : []);
    expect(call).toMatchObject([{ toolName: "generateImage", output: turn[0] }]);
  }));

  it("refuses a file it could not save before an image is made", () => withChat(async impl => {
    let requests = stubImagesApi();
    let { turn } = await agentTurn(impl, [[
      generate({ workpiece: "APP" }),
      generate({ filename: "art/bull.svg" }),
      generate({ filename: "png" }),
      generate({ filename: "art/bull.constructor" }),
    ]], IMAGE_MODEL);
    let format = expect.stringContaining("The filename must end in .jpg, .jpeg, .png or .webp");
    expect(turn).toEqual([
      expect.stringContaining("An image is saved in a worktree, and this is not one."),
      format, format, format,
    ]);
    expect(requests).toEqual([]);
    expect(chatMessages(impl).some(msg => msg.type === "changes" && msg.change)).toBe(false);
  }));

  it("refuses an image the step has no room left to save", () => withChat(async (impl, ids) => {
    let requests = stubImagesApi();
    // Code that leaves the step's change budget 100 units short of full, standing in for
    // executeCodeMode.
    let empty = codeChangeSerializedSize({ [ids.worktree]: [["big.txt", { set: "" }]] });
    impl.executeCodeMode = async (...args: unknown[]) => {
      (args[6] as WorktreeTurnAccess).appendChange(
          ids.worktree, "big.txt", { set: "x".repeat((MAX_CODE_CHANGE_SIZE - empty - 100) / 2) });
      return "filled";
    };
    let { turn } = await agentTurn(impl, [[
      fauxToolCall("executeCode", { code: "fill" }), generate({}),
    ]], IMAGE_MODEL);
    expect(turn).toEqual(["filled", expect.stringContaining("Too many code changes in one step.")]);
    expect(requests).toEqual([]);
  }));

  it("asks the deployment again before every image", () => withChat(async impl => {
    let requests = stubImagesApi();
    // An AI Gateway deployment, on which an image model is disabled until the admin enables it:
    // the turn got the model when it started, and the admin has disabled it since.
    let gateway: Record<string | symbol, unknown> = {
      CF_AI_GATEWAY: "platform-gateway", CF_AI_GATEWAY_ACCOUNT_ID: "account-id",
      CF_AI_GATEWAY_API_TOKEN: "gateway-token", CF_AI_GATEWAY_PROVIDERS: "openai",
    };
    impl.env = new Proxy(impl.env, {
      get: (target, key) => key in gateway ? gateway[key] : Reflect.get(target, key),
    });
    let { turn } = await agentTurn(impl, [[generate({})]], IMAGE_MODEL);
    expect(turn).toEqual([expect.stringContaining("is disabled on this deployment")]);
    expect(requests).toEqual([]);
  }));

  it("reports the image model's failure in the tool's own words", () => withChat(async impl => {
    vi.stubGlobal("fetch", async () =>
        Response.json({ error: { code: "moderation_blocked", message: "secret" } }, { status: 400 }));
    let { turn } = await agentTurn(impl, [[generate({})]], IMAGE_MODEL);
    expect(turn).toEqual(["The image model refused this prompt as against its content policy."]);
    expect(chatMessages(impl).some(msg => msg.type === "changes" && msg.change)).toBe(false);
  }));

  it("is not offered on a turn with no image model", () => withChat(async impl => {
    let requests = stubImagesApi();
    let { turn } = await agentTurn(impl, [[generate({})]]);
    expect(turn).toEqual([expect.stringMatching(/generateImage.*not found/i)]);
    expect(requests).toEqual([]);
  }));

  it("is replayed from the log, not made again, and holds off the file tools of its step",
      () => withChat(async impl => {
    let requests = stubImagesApi();
    let first = await agentTurn(impl, [[
      generate({}),
      fauxToolCall("writeFile", { workpiece: "OUTPUTS", filename: "notes.txt", content: "n\n" }),
      generate({ filename: "art/bear.jpg" }),
    ]], IMAGE_MODEL);
    // Replay runs neither image again, so a file tool after one waits for the next step; another
    // image, which reads nothing, does not.
    expect(first.turn).toEqual([
      expect.stringContaining("as art/bull.png"),
      "An executeCode or generateImage call earlier in this step changed files, which take " +
          "effect when the step ends. End this response and call this tool again in your next step.",
      expect.stringContaining("as art/bear.jpg"),
    ]);
    expect(requests.map(request => request.output_format)).toEqual(["png", "jpeg"]);

    // The next turn replays the log: the model is shown the same results, no image is made, and
    // it can read the picture it made.
    let second = await agentTurn(impl, [[
      fauxToolCall("readFile", { workpiece: "OUTPUTS", filename: "art/bull.png" }),
    ]], IMAGE_MODEL);
    expect(second.texts.slice(0, 3)).toEqual(first.turn);
    expect(second.results.at(-1)).toContainEqual({ type: "image", mimeType: "image/png", data: PNG });
    expect(requests).toHaveLength(2);
  }));
});
