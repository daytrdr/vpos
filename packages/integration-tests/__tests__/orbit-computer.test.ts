import {expect, it} from "vitest";
import {startHarness} from "../src/harness.js";
import {NetworkInterceptor} from "../src/network-interceptor.js";
import {connect, nextUsernames, signUp} from "../src/rpc-client.js";

const model = "claude-opus-5-5";
const step = {action: "click", x: 720, y: 850, reason: "Open Notes"};
const request = {modelId: "pilot", task: "Open Notes", screenshot: "/9j/AA==", completed: []};

it("only the Orbit owner can submit a frame to the selected high-effort model without starting a chat", async () => {
  const sent: unknown[] = [];
  let reply: unknown = step;
  const network = new NetworkInterceptor({handlers: [async (url, method, _headers, req) => {
    if (url.hostname !== "orbit-model.example" || method !== "POST") return null;
    sent.push(await req.json());
    const events = [
      {type: "message_start", message: {id: "msg", type: "message", role: "assistant", model,
        content: [], stop_reason: null, stop_sequence: null, usage: {input_tokens: 10, output_tokens: 1}}},
      {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
      {type: "content_block_delta", index: 0, delta: {type: "text_delta", text: JSON.stringify(reply)}},
      {type: "content_block_stop", index: 0},
      {type: "message_delta", delta: {stop_reason: "end_turn", stop_sequence: null}, usage: {output_tokens: 35}},
      {type: "message_stop"},
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        {headers: {"Content-Type": "text/event-stream"}});
  }]});
  network.install();
  try {
    const harness = await startHarness({gatekeepers: []});
    try {
      const [username] = nextUsernames("orbitcomputer");
      using connection = connect(harness.url);
      using api = await signUp(connection, username!);
      await api.addModel({id: request.modelId, name: "Pilot", type: "agent"},
          {model, provider: "anthropic", apiUrl: "https://orbit-model.example", apiToken: "test"});
      using other = await api.newWorkspace();
      await expect(Promise.resolve(other.suggestOrbitComputerStep(request))).rejects.toThrow("Open Orbit");
      const {id} = await api.getOrbitWorkspace();
      using ws = await api.openWorkspace(id);
      const before = await ws.listChats();
      await expect(Promise.resolve(ws.suggestOrbitComputerStep({...request, modelId: "other"})))
          .rejects.toThrow("Open Orbit");
      await expect(Promise.resolve(ws.suggestOrbitComputerStep({...request, screenshot: "wrong"})))
          .rejects.toThrow("Capture");
      // The newest Opus runs Orbit until the owner prefers another one it can run on.
      await api.addModel({id: "older", name: "Older", type: "agent"},
          {model: "claude-opus-5", provider: "anthropic", apiUrl: "https://orbit-model.example", apiToken: "test"});
      expect((await api.getOrbitWorkspace()).models.map(m => m.id)).toEqual([request.modelId, "older"]);
      const settings = {name: "Nova", instructions: ""};
      await expect(Promise.resolve(ws.setOrbitSettings({...settings, modelId: "missing"})))
          .rejects.toThrow("Orbit cannot run on that profile");
      await ws.setOrbitSettings({...settings, modelId: "older"});
      await expect(Promise.resolve(ws.suggestOrbitComputerStep(request))).rejects.toThrow("Open Orbit");
      await ws.setOrbitSettings({...settings, modelId: null});
      expect(sent).toHaveLength(0);
      expect(await ws.suggestOrbitComputerStep(request)).toEqual(step);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({model,
        messages: [{role: "user", content: [
          {type: "text", text: expect.stringContaining(request.task)},
          {type: "image", source: {data: request.screenshot, media_type: "image/jpeg"}},
        ]}, {role: "system", output_config: {effort: "high"}}]});
      expect(sent[0]).not.toHaveProperty("tools");
      const emoji = "\u{1f600}";
      for (const text of ["Hello\u00a0there", emoji.repeat(250), "a".repeat(498) + emoji]) {
        reply = {action: "type", text, reason: "Greeting"};
        expect(await ws.suggestOrbitComputerStep(request)).toEqual(reply);
      }
      for (reply of [{...step, x: 1440}, {...step, action: "exec"}, {...step, extra: true},
        {action: "type", text: emoji.repeat(251), reason: "too long"},
        {action: "type", text: "a".repeat(499) + emoji, reason: "too long"},
        {action: "type", text: "hidden\u200bformat", reason: "invalid"},
        {action: "type", text: "line\u2028separator", reason: "invalid"},
        {action: "type", text: "two\nlines", reason: "invalid"}, {action: "key", key: "Ctrl+Alt+t", reason: "invalid"}]) {
        await expect(Promise.resolve(ws.suggestOrbitComputerStep(request))).rejects.toThrow("No usable computer step");
      }
      const native = {...request, workspaceActions: true};
      const research = {...native, publicResearch: true, task: "Look up Example Corp on Yahoo Finance"};
      const lookup = {action: "lookup", source: "Yahoo Finance", query: "Example Corp", reason: "Find the listing"};
      reply = lookup;
      for (const unsupported of [native, {...request, publicResearch: true}]) {
        await expect(Promise.resolve(ws.suggestOrbitComputerStep(unsupported))).rejects.toThrow("No usable");
      }
      expect(await ws.suggestOrbitComputerStep(research)).toEqual(lookup);
      for (reply of [{...lookup, query: "a\nb"}, {...lookup, query: "x".repeat(81)},
        {...lookup, source: "https://example.com"}, {...lookup, url: "https://example.com"}]) {
        await expect(Promise.resolve(ws.suggestOrbitComputerStep(research))).rejects.toThrow("No usable");
      }
      for (reply of [
        {action: "note", text: "Ideas\n- A\n- B", reason: "Create a note"},
        {action: "visit", url: "https://example.com/path", reason: "Open page"},
        {action: "open", app: "Notes", reason: "Focus Notes"},
      ]) {
        await expect(Promise.resolve(ws.suggestOrbitComputerStep(request))).rejects.toThrow("No usable");
        expect(await ws.suggestOrbitComputerStep(native)).toEqual(reply);
      }
      for (reply of [
        {action: "note", text: "unsafe\u0000", reason: "Invalid"},
        {action: "note", text: "x".repeat(4001), reason: "Too long"},
        {action: "visit", url: "file:///etc/passwd", reason: "Local"},
        {action: "visit", url: "https://user@example.org", reason: "User info"},
        {action: "open", app: "Terminal", reason: "Unsupported"},
        {action: "open", app: "Notes", script: "a", reason: "Unsupported"},
      ]) {
        await expect(Promise.resolve(ws.suggestOrbitComputerStep(native))).rejects.toThrow("No usable");
      }
      expect(await ws.listChats()).toEqual(before);
      expect(network.getUnmockedCalls()).toEqual([]);
    } finally {
      await harness.server.close();
    }
  } finally {
    network.uninstall();
  }
});
