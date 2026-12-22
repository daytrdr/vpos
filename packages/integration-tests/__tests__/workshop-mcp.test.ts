// The Workshop's MCP server (packages/workshop-mcp), the real program, driven by an MCP client over
// stdio against the Workshop: what it writes stays in a chat's draft until the user accepts it.

import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestGatekeeperHarness, type Harness } from "../src/harness.js";
import { scriptedModelRouter, SCRIPTED_MODEL_ID } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames } from "../src/rpc-client.js";

const SERVER = resolve(import.meta.dirname, "../../workshop-mcp/src/main.ts");

const models = scriptedModelRouter();
const network = new NetworkInterceptor({ handlers: [models.handler] });
let harness: Harness;
let token: string;
const client = new Client({ name: "test", version: "1.0.0" });

beforeAll(async () => {
  network.install();
  harness = await startTestGatekeeperHarness();
  using api = connect(harness.url);
  token = (await api.createAccount(nextUsernames("mcp")[0]!, "MCP", new Uint8Array(32)))!;
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [SERVER, "--url", harness.url.origin], env: { CFOS_API_TOKEN: token },
  }));
});

afterAll(async () => {
  try {
    await client.close();
    await harness?.server.close();
  } finally {
    network.uninstall();
  }
});

/** The text a tool answers with, or `Error: ` and what it says when it fails. */
async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const { content, isError } = await client.callTool({ name, arguments: args });
  const [block] = content;
  if (block?.type !== "text") throw new Error(`${name} answered with no text`);
  return isError ? `Error: ${block.text}` : block.text;
}

it("builds a gadget in a draft, and changes it again once the user has accepted it", async () => {
  const { id: workspace_id } = JSON.parse(await call("create_workspace", { title: "From MCP" }));
  const { chat_id } = JSON.parse(await call("start_chat", { workspace_id, message: "Build a page" }));
  const { workpiece_id } = JSON.parse(await call("create_gadget", { workspace_id, chat_id, title: "Page" }));
  const page = { workspace_id, workpiece_id, path: "index.html" };

  using publicApi = connect(harness.url);
  using api = await publicApi.authenticate(token);
  using workspace = await api.openWorkspace(workspace_id);

  await call("write_file", { ...page, chat_id, content: "one two\n" });
  // Recorded in a message, so the next edits read the draft from it and from the change stream.
  await workspace.finalizeChatDraft(chat_id);
  await call("edit_file", { ...page, chat_id, old_text: "one", new_text: "1" });
  await call("edit_file", { ...page, chat_id, old_text: "two", new_text: "2" });
  expect(await call("read_file", { ...page, chat_id })).toBe("1 2\n");
  expect(await call("read_file", page)).toBe(`Error: Page exists only in chat ${chat_id}: pass it as chat_id.`);
  expect(await call("edit_file", { ...page, chat_id, old_text: "one", new_text: "1" }))
      .toBe("Error: old_text does not occur in index.html.");

  expect(await workspace.mergeChanges(chat_id)).toEqual({ outcome: "merged" });
  const { chat_id: second } = JSON.parse(await call("start_chat", { workspace_id, message: "Change it" }));
  await call("edit_file", { ...page, chat_id: second, old_text: "2", new_text: "3" });
  await call("write_file", { ...page, path: "src/a.js", chat_id: second, content: "a" });
  expect(await call("read_file", { ...page, chat_id: second })).toBe("1 3\n");
  expect(await call("read_file", page)).toBe("1 2\n");
  await call("delete_file", { ...page, chat_id: second });
  expect(JSON.parse(await call("list_files", { workspace_id, workpiece_id, chat_id: second }))).toEqual(["src/a.js"]);
  expect(await workspace.mergeChanges(second)).toEqual({ outcome: "merged" });
  expect(JSON.parse(await call("list_files", { workspace_id, workpiece_id }))).toEqual(["src/a.js"]);
});

it("runs a Workshop agent's turn, and refuses to add to a chat in Auto", async () => {
  const model = models.script([{ text: "Hello from the agent." }]);
  using publicApi = connect(harness.url);
  using api = await publicApi.authenticate(token);
  await api.addModel(model.userModel.profile, model.userModel.config);
  const { id: workspace_id } = JSON.parse(await call("create_workspace", { title: "Agent" }));
  const { chat_id } = JSON.parse(await call("start_chat",
      { workspace_id, message: "Say hello", model_id: SCRIPTED_MODEL_ID }));
  expect(JSON.parse(await call("wait_for_agent", { workspace_id, chat_id })))
      .toMatchObject({ running: false, message: { text: "Hello from the agent." } });
  expect(JSON.parse(await call("read_chat", { workspace_id, chat_id })).messages)
      .toContainEqual(expect.objectContaining({ text: "Say hello" }));
  expect(JSON.parse(await call("list_workspaces", {})))
      .toContainEqual(expect.objectContaining({ id: workspace_id, title: "Agent" }));

  using workspace = await api.openWorkspace(workspace_id);
  await workspace.setChatMode(chat_id, "auto");
  expect(await call("send_message", { workspace_id, chat_id, message: "More" })).toMatch(/^Error: .*Auto mode/);
});
