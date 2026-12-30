import { env } from "cloudflare:workers";
import { expect, it, onTestFinished } from "vitest";
import type { OrbitComputerDurableObject } from "../src/orbit-computer-link.js";
import worker from "../src/server.js";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_ORBIT_COMPUTER: DurableObjectNamespace<OrbitComputerDurableObject>;
  }
}

type Request_ = { id: number, op: string, session?: string } & Record<string, unknown>;

let counter = 0;
const fresh = () => env.TEST_ORBIT_COMPUTER.getByName(`orbit-computer-${++counter}`);

const present = (path: string, secret: string, init: RequestInit = {}) =>
  new Request("https://workshop.example" + path, {
    ...init, headers: { Authorization: "Bearer " + secret, ...init.headers },
  });

/** Pairs as `orbit-pair` does, returning the path and the computer's key. */
async function pair(stub: DurableObjectStub<OrbitComputerDurableObject>) {
  const [path, secret] = (await stub.createPairingUrl()).split("#") as [string, string];
  const response = await stub.fetch(present(path, secret, { method: "POST" }));
  expect(response.status).toBe(200);
  return { path, secret, key: (await response.json<{ key: string }>()).key };
}

/** Connects as the link service does, answering each request with `answer`'s fields. */
async function connect(stub: DurableObjectStub<OrbitComputerDurableObject>, path: string, key: string,
    answer: (request: Request_) => object | undefined) {
  const { webSocket, status } = await stub.fetch(present(path, key, { headers: { Upgrade: "websocket" } }));
  expect(status).toBe(101);
  const requests: Request_[] = [];
  let closed = false;
  webSocket!.accept();
  webSocket!.addEventListener("close", () => { closed = true; });
  webSocket!.addEventListener("message", event => {
    const request = JSON.parse(event.data as string) as Request_;
    requests.push(request);
    const fields = answer(request);
    if (fields) webSocket!.send(JSON.stringify({ id: request.id, ...fields }));
  });
  onTestFinished(() => webSocket!.close());
  return { requests, closed: () => closed, socket: webSocket! };
}

// A native RPC promise left to `.rejects` is also flagged as an unhandled rejection by the pool.
const failure = async (call: PromiseLike<unknown>) => {
  try { await call; } catch (error) { return (error as Error).message; }
  return "resolved";
};

const session = "s".repeat(43);
const jpeg = "/9j/AA==";

it("pairs once per address, stores neither secret, and lets a new pairing replace the computer", async () => {
  const stub = fresh();
  const [path, unused] = (await stub.createPairingUrl()).split("#") as [string, string];
  const { secret, key } = await pair(stub);
  for (const used of [unused, secret, "0".repeat(64), "short"]) {
    expect((await stub.fetch(present(path, used, { method: "POST" }))).status).toBe(403);
    expect((await stub.fetch(present(path, used, { headers: { Upgrade: "websocket" } }))).status).toBe(403);
  }
  expect(await stub.status()).toEqual({ paired: true, online: false, pairing: false });
  const first = await connect(stub, path, key, () => ({}));
  expect(await stub.status()).toEqual({ paired: true, online: true, pairing: false });

  const again = await pair(stub);
  await expect.poll(first.closed).toBe(true);
  expect((await stub.fetch(present(path, key, { headers: { Upgrade: "websocket" } }))).status).toBe(403);
  const second = await connect(stub, path, again.key, () => ({}));
  const stored = await runInDurableObject(stub, (_, state) => JSON.stringify([...state.storage.kv.list()]));
  for (const plain of [secret, key, again.key]) expect(stored).not.toContain(plain);

  await stub.createPairingUrl();
  expect(await stub.status()).toEqual({ paired: true, online: true, pairing: true });
  await stub.retire();
  expect(await failure(stub.createPairingUrl())).toContain("deleted");
  await expect.poll(second.closed).toBe(true);
  expect(await stub.status()).toEqual({ paired: false, online: false, pairing: false });
  expect((await stub.fetch(present(path, again.key, { headers: { Upgrade: "websocket" } }))).status).toBe(403);
});

it("refuses an expired address", async () => {
  const stub = fresh();
  const [path, secret] = (await stub.createPairingUrl()).split("#") as [string, string];
  await runInDurableObject(stub, (_, { storage }) => {
    storage.kv.put("pairing", { ...storage.kv.get<object>("pairing"), expiresAt: Date.now() - 1 });
  });
  expect((await stub.fetch(present(path, secret, { method: "POST" }))).status).toBe(403);
  expect(await stub.status()).toEqual({ paired: false, online: false, pairing: false });
});

it("runs a session over the connection, and passes on only well-formed answers", async () => {
  const stub = fresh();
  const { path, key } = await pair(stub);
  let screen = jpeg;
  let change: object | null = null;
  const { requests } = await connect(stub, path, key, ({ op }) => ({
    open: { session, workspaceActions: true, takeControl: true }, check: {}, preview: { jpeg: screen },
    watch: { change }, input: {},
    capture: { frame: "f".repeat(22), jpeg: screen }, apply: { result: { status: "applied", receipt: "Launched Notes" } },
    close: {},
  })[op]);
  using client = await stub.getClient();
  expect(await failure(client.capture())).toContain("Connect to the computer first");
  expect(requests).toEqual([]);
  expect(await client.open()).toEqual({ workspaceActions: true, takeControl: true });
  expect(await client.capture()).toEqual({ id: "f".repeat(22), jpeg });
  const step = { action: "open", app: "Notes", reason: "Focus Notes" } as const;
  expect(await client.apply("f".repeat(22), step, false)).toEqual({ status: "applied", receipt: "Launched Notes" });
  expect(requests.at(-1)).toMatchObject({ op: "apply", session, frame: "f".repeat(22), step, guided: false });
  expect(await client.watch()).toBeNull();
  change = { x: 10, y: 20, jpeg };
  expect(await client.watch()).toEqual(change);
  change = { x: -1, y: 20, jpeg };
  expect(await failure(client.watch())).toContain("unexpected answer");
  const events = [{ x: 1, y: 2, buttons: 1 }, { key: 97, down: true }];
  await client.input(events);
  expect(requests.at(-1)).toMatchObject({ op: "input", session, events });
  for (screen of ["<svg onload=alert(1)>", "/9j/" + "A".repeat(900_000)]) {
    expect(await failure(client.preview())).toContain("unexpected answer");
  }
  await client.close();
  expect(requests.at(-1)).toMatchObject({ op: "close", session });
  expect(await failure(client.check())).toContain("Connect to the computer first");
});

it("fails what is outstanding when the computer goes away, and ends a session with its stub", async () => {
  const stub = fresh();
  const { path, key } = await pair(stub);
  let opens = true;
  const answer = ({ op }: Request_) => op === "open" ? opens ? { session, workspaceActions: false } : undefined
    : op === "close" ? {} : undefined;
  const first = await connect(stub, path, key, answer);
  const client = await stub.getClient();
  await client.open();
  const waiting = failure(client.check());
  await expect.poll(() => first.requests.at(-1)?.op).toBe("check");
  first.socket.close();
  expect(await waiting).toContain("disconnected");
  expect(await failure(client.check())).toContain("offline");

  const second = await connect(stub, path, key, answer);
  await client.open();
  client[Symbol.dispose]();
  await expect.poll(() => second.requests.at(-1)).toMatchObject({ op: "close", session });

  // Closed while the computer is still opening the session.
  opens = false;
  using late = await stub.getClient();
  const opening = failure(late.open());
  await expect.poll(() => second.requests.at(-1)?.op).toBe("open");
  await late.close();
  second.socket.send(JSON.stringify({ id: second.requests.at(-1)!.id, session, workspaceActions: false }));
  expect(await opening).toContain("was closed");
  expect(second.requests.at(-1)).toMatchObject({ op: "close", session });
});

it("routes only ids of its own namespace", async () => {
  const { path } = await pair(fresh());
  const status = async (path: string) => (await worker.fetch(
      present(path, "0".repeat(64), { method: "POST" }) as Parameters<typeof worker.fetch>[0],
      env as unknown as Cloudflare.Env, createExecutionContext())).status;
  expect(await status(path)).toBe(403);
  for (const id of ["", "0".repeat(64), "../admin"]) expect(await status("/api/orbit-computer/" + id)).toBe(404);
});
