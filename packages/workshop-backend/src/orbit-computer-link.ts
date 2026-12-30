// The connection between an Orbit workspace and its owner's Linux computer.
//
// The computer dials out: its link service (scripts/orbit-computer/guest/link.py) keeps one
// WebSocket open to this Durable Object, so it needs no open port and Orbit holds no login to it.
//
//   1. The owner asks for a pairing address (createPairingUrl()): this object's path, with a
//      single-use secret in the fragment.
//   2. `orbit-pair` on the computer POSTs the secret and is given the computer's key. Only hashes
//      of either are stored, and a new pairing replaces the last computer's key.
//   3. The link service connects with the key and waits, hibernated here, for an Orbit session.
//
// A session is a request at a time, answered by the computer, which holds everything that decides
// whether an input may still be applied: the frame it was proposed for and the screen as it is now.
// The owner's own input, once they take control, is the exception: it names no frame.

import { DurableObject } from "cloudflare:workers";
import { RpcTarget } from "capnweb";
import { validateRpc } from "capnweb-validate";
import { z } from "zod";
import type {
  OrbitComputer, OrbitComputerChange, OrbitComputerFrame, OrbitComputerInput, OrbitComputerResult,
  OrbitComputerStep,
} from "@gadgets/workshop-shared/api";
import { hashPresentedSecret, newSecretToken } from "./connect-handoff";
import { createWorkshopLogger } from "./observability";

const logger = createWorkshopLogger("workshop.orbit-computer");

/** Where a computer pairs and connects: this path followed by the Durable Object's id. */
export const ORBIT_COMPUTER_PATH_PREFIX = "/api/orbit-computer/";

const PAIRING_LIFETIME_MS = 60 * 60_000;
// Longer than any one operation takes on the computer, which bounds each itself.
const REPLY_TIMEOUT_MS = 25_000;

// The computer is no more trusted than the pages it shows: what it answers is checked here.
const jpeg = z.string().max(900_000).regex(/^\/9j\/[A-Za-z0-9+/]+={0,2}$/);
const token = z.string().regex(/^[\w-]{16,64}$/);
const replies = {
  // A computer set up before its owner could take control does not mention it.
  open: z.object({ session: token, workspaceActions: z.boolean(), takeControl: z.boolean().default(false) }),
  check: z.object({}),
  preview: z.object({ jpeg }),
  capture: z.object({ frame: token, jpeg }),
  apply: z.object({ result: z.union([
    z.object({ status: z.literal("applied"), receipt: z.string().max(1300) }),
    z.object({ status: z.enum(["stale", "rejected", "unverified"]) }),
  ]) }),
  watch: z.object({ change: z.object({ x: z.int().min(0), y: z.int().min(0), jpeg }).nullable() }),
  input: z.object({}),
  close: z.object({}),
};
type Operation = keyof typeof replies;
const envelope = z.looseObject({ id: z.number().int(), error: z.string().max(200).optional() });

type Pairing = { hash: string, expiresAt: number };
type Waiting = { socket: WebSocket, settle: (reply: z.infer<typeof envelope> | Error) => void };

/** One Orbit workspace's computer, named by the workspace's id. */
export class OrbitComputerDurableObject extends DurableObject<Cloudflare.Env> {
  #waiting = new Map<number, Waiting>();
  #lastId = 0;

  /** What the owner's session holds. Only OverseerClientInterface.getOrbitComputer() asks for it. */
  async getClient(): Promise<OrbitComputerClient> {
    return new OrbitComputerClient(this);
  }

  /** The computer's own requests: a POST redeems a pairing secret, an upgrade connects. */
  async fetch(req: Request): Promise<Response> {
    const secret = req.headers.get("Authorization")?.match(/^Bearer (\S+)$/)?.[1];
    const hash = await hashPresentedSecret(secret ?? "");
    if (req.method === "POST") {
      // Minted first, so that nothing is awaited between reading the pairing and consuming it.
      const key = await newSecretToken();
      const pairing = this.ctx.storage.kv.get<Pairing>("pairing");
      if (!hash || pairing?.hash !== hash || pairing.expiresAt <= Date.now()) {
        return new Response("This pairing address was used or has expired.", { status: 403 });
      }
      this.ctx.storage.kv.delete("pairing");
      this.ctx.storage.kv.put("key", key.hash);
      this.#disconnect("Another computer was paired.");
      logger.info("paired a computer", { event: "orbit-computer.pair.completed" });
      return Response.json({ key: key.secret.toHex() }, { headers: { "Cache-Control": "no-store" } });
    }
    if (!hash || this.ctx.storage.kv.get<string>("key") !== hash) {
      return new Response("This computer is not paired.", { status: 403 });
    }
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket.", { status: 426 });
    }
    this.#disconnect("The computer connected again.");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const reply = envelope.parse(JSON.parse(message as string));
      const waiting = this.#waiting.get(reply.id);
      if (waiting?.socket === socket) waiting.settle(reply);
    } catch {
      socket.close(1008, "Unexpected message.");
      this.#drop(socket);
    }
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    this.#drop(socket);
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    this.#drop(socket);
  }

  status(): { paired: boolean, online: boolean, pairing: boolean } {
    return {
      pairing: (this.ctx.storage.kv.get<Pairing>("pairing")?.expiresAt ?? 0) > Date.now(),
      paired: this.ctx.storage.kv.get<string>("key") !== undefined,
      online: this.#socket() !== undefined,
    };
  }

  async createPairingUrl(): Promise<string> {
    const { secret, hash } = await newSecretToken();
    if (this.ctx.storage.kv.get("retired")) throw new Error("This workspace was deleted.");
    this.ctx.storage.kv.put<Pairing>("pairing", { hash, expiresAt: Date.now() + PAIRING_LIFETIME_MS });
    return `${ORBIT_COMPUTER_PATH_PREFIX}${this.ctx.id}#${secret.toHex()}`;
  }

  /** Unpairs for good, as the workspace is deleted: its owner may still hold a client. */
  async retire(): Promise<void> {
    this.ctx.storage.kv.put("retired", true);
    await this.unpair();
  }

  /** Forgets the computer. */
  async unpair(): Promise<void> {
    this.ctx.storage.kv.delete("pairing");
    this.ctx.storage.kv.delete("key");
    this.#disconnect("This computer was unpaired.");
  }

  /** Sends one operation to the computer and returns its checked answer. */
  async request<Op extends Operation>(op: Op, fields: object = {}): Promise<z.infer<typeof replies[Op]>> {
    const socket = this.#socket();
    if (!socket) throw new Error("The computer is offline.");
    const id = ++this.#lastId;
    const reply = await new Promise<z.infer<typeof envelope> | Error>(settle => {
      const timer = setTimeout(() => settle(new Error("The computer did not answer.")), REPLY_TIMEOUT_MS);
      this.#waiting.set(id, { socket, settle: value => { clearTimeout(timer); settle(value); } });
      socket.send(JSON.stringify({ ...fields, op, id }));
    }).finally(() => this.#waiting.delete(id));
    if (reply instanceof Error) throw reply;
    if (reply.error !== undefined) throw new Error("The computer ended the session.");
    const checked = replies[op].safeParse(reply);
    // Never echo what the computer sent.
    if (!checked.success) throw new Error("The computer sent an unexpected answer.");
    return checked.data as z.infer<typeof replies[Op]>;
  }

  #socket(): WebSocket | undefined {
    return this.ctx.getWebSockets().find(socket => socket.readyState === WebSocket.OPEN);
  }

  #disconnect(reason: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      socket.close(1000, reason);
      this.#drop(socket);
    }
  }

  #drop(socket: WebSocket): void {
    for (const waiting of this.#waiting.values()) {
      if (waiting.socket === socket) waiting.settle(new Error("The computer disconnected."));
    }
  }
}

/** The owner's use of the computer, for as long as they hold it. */
@validateRpc()
export class OrbitComputerClient extends RpcTarget implements OrbitComputer {
  #session: string | undefined;
  /** Counts the calls that open or close, so that an answer to an earlier open is not kept. */
  #turn = 0;

  constructor(private computer: OrbitComputerDurableObject) { super(); }

  async getStatus(): Promise<{ paired: boolean, online: boolean, pairing: boolean }> { return this.computer.status(); }
  async createPairingUrl(): Promise<string> { return this.computer.createPairingUrl(); }
  async unpair(): Promise<void> { await this.computer.unpair(); }

  async open(): Promise<{ workspaceActions: boolean, takeControl: boolean }> {
    const turn = ++this.#turn;
    const { session, ...abilities } = await this.computer.request("open");
    if (turn !== this.#turn) {
      await this.computer.request("close", { session });
      throw new Error("The session was closed.");
    }
    this.#session = session;
    return abilities;
  }

  async check(): Promise<void> { await this.#request("check"); }
  async preview(): Promise<string> { return (await this.#request("preview")).jpeg; }

  async capture(): Promise<OrbitComputerFrame> {
    const { frame, jpeg } = await this.#request("capture");
    return { id: frame, jpeg };
  }

  async apply(frame: string, step: OrbitComputerStep, guided: boolean): Promise<OrbitComputerResult> {
    return (await this.#request("apply", { frame, step, guided })).result;
  }

  async watch(): Promise<OrbitComputerChange | null> { return (await this.#request("watch")).change; }
  async input(events: OrbitComputerInput[]): Promise<void> { await this.#request("input", { events }); }

  async close(): Promise<void> {
    ++this.#turn;
    const session = this.#session;
    this.#session = undefined;
    if (session) await this.computer.request("close", { session });
  }

  [Symbol.dispose](): void {
    // The computer also ends a session that goes quiet, so a lost close only delays that.
    this.close().catch(() => {});
  }

  #request<Op extends Operation>(op: Op, fields: object = {}) {
    if (!this.#session) throw new Error("Connect to the computer first.");
    return this.computer.request(op, { ...fields, session: this.#session });
  }
}
