// The SDK handles discovery, registration and PKCE. Only the consent click uses Workshop RPC.
import {
  Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider,
  type OAuthDiscoveryState, type StoredOAuthClientInformation, type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ADMIN_USERNAME, startHarness, type Harness } from "../src/harness.js";
import { scriptedModelRouter, SCRIPTED_MODEL_ID } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames, signUp } from "../src/rpc-client.js";

const redirectUrl = "http://127.0.0.1:37481/callback";
let registration: StoredOAuthClientInformation | undefined;
let discovery: OAuthDiscoveryState | undefined;
let credentials: StoredOAuthTokens | undefined;
let authorization: URL;
let verifier: string;
let callback: URL;
const provider: OAuthClientProvider = {
  redirectUrl,
  clientMetadata: { client_name: "Integration test", redirect_uris: [redirectUrl], token_endpoint_auth_method: "none" },
  clientInformation: () => registration,
  saveClientInformation: info => { registration = info; },
  discoveryState: () => discovery,
  saveDiscoveryState: state => { discovery = state; },
  tokens: () => credentials,
  saveTokens: tokens => { credentials = tokens; },
  redirectToAuthorization: url => { authorization = url; },
  saveCodeVerifier: value => { verifier = value; },
  codeVerifier: () => verifier,
  state: () => "test-state",
};

const models = scriptedModelRouter();
const network = new NetworkInterceptor({ handlers: [models.handler] });
let harness: Harness;
let token: string;
const client = new Client({ name: "test", version: "1.0.0" });

beforeAll(async () => {
  network.install();
  harness = await startHarness({ gatekeepers: [] });
  await harness.redeployWorkshop(config => {
    config.vars = { ...config.vars, PUBLIC_BASE_URL: harness.url.origin };
    delete config.vars.WORKSHOP_ENVIRONMENT;
  });
  using api = connect(harness.url);
  token = (await api.createAccount(nextUsernames("mcp")[0]!, "MCP", new Uint8Array(32)))!;
  const transport = () => new StreamableHTTPClientTransport(new URL("/mcp", harness.url), { authProvider: provider });
  const first = transport();
  await expect(client.connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
  expect(authorization.pathname).toBe("/oauth/authorize");
  using browser = await api.authenticate(token);
  callback = new URL(await browser.authorizeMcp(authorization.search, true));
  expect(callback.searchParams.get("state")).toBe("test-state");
  expect(callback.searchParams.get("iss")).toBe(harness.url.origin);
  await first.finishAuth(callback.searchParams);
  await client.connect(transport());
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
  const page = { workspace_id, workpiece_id, path: "client.js" };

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
      .toBe("Error: old_text does not occur in client.js.");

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

it("binds each single-use code to its client, callback, resource and PKCE verifier", async () => {
  using api = connect(harness.url);
  using browser = await api.authenticate(token);
  const exchange = async (url: URL, overrides: Record<string, string>) => {
    const response = await fetch(new URL("/oauth/token", harness.url), {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: registration!.client_id,
        code: url.searchParams.get("code")!, redirect_uri: redirectUrl, code_verifier: verifier, ...overrides,
      }),
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.status).toBe(400);
  };
  await exchange(callback, {});
  const changes: Record<string, string>[] = [
    { code_verifier: "b".repeat(43) }, { redirect_uri: "http://127.0.0.1:1234/callback" },
    { client_id: "someone-else" }, { resource: "https://elsewhere.example/mcp" },
  ];
  for (const change of changes) {
    await exchange(new URL(await browser.authorizeMcp(authorization.search, true)), change);
  }
  const denied = new URL(await browser.authorizeMcp(authorization.search, false));
  expect(denied.searchParams.get("error")).toBe("access_denied");
  expect(denied.searchParams.get("iss")).toBe(harness.url.origin);
  expect(denied.searchParams.has("code")).toBe(false);
  await expect(browser.authorizeMcp(authorization.search + "&redirect_uri=javascript:alert(1)", true)).rejects.toThrow();
});

it("separates credentials even when re-encoded and ends MCP access on admin sign-out", async () => {
  const bearer = credentials!.access_token;
  const endpoint = new URL("/mcp", harness.url);
  const refused = async (value: string) => {
    const response = await fetch(endpoint, { method: "POST", headers: { Authorization: "Bearer " + value } });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  };
  await refused(token);
  await refused(Buffer.from(token).toString("base64url"));
  using api = connect(harness.url);
  await expect(api.authenticate(bearer)).rejects.toThrow();
  await expect(api.authenticate(Buffer.from(bearer, "base64url").toString())).rejects.toThrow();
  expect((await client.listTools()).tools).toHaveLength(13);
  using account = await signUp(api, ADMIN_USERNAME);
  using admin = (await account.getAdminApi())!;
  await admin.signOutUser(token.split(":")[0]!, "Revoke all sessions");
  await refused(bearer);
});
