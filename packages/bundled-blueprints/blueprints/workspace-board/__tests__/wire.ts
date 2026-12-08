// The board's real Durable Object (files/server.ts) over in-memory storage, reached through a
// connection a test controls: edits can be held before they reach the server or after it has
// applied them (their reply held), a reply can be lost after the edit was applied, events can be
// dropped, and the object can restart over the same storage. The editor tests and the throwaway
// Chromium harness both drive the editor through it, so what they check is the real server's
// answer, not a stand-in's.
//
// The class comes in as an argument rather than an import: this module is type-checked with the
// DOM tests (tsconfig.tests.json), and server.ts only under the Workers types
// (tsconfig.server-tests.json), which cannot share a program.
import type { BoardEvent, BoardOp, EditResult, GadgetStub, Subscriber } from "../files/lib/protocol.ts";

/** The board's Durable Object class (`Gadget` in files/server.ts), as these helpers use it. */
export type GadgetClass = new (state: never, env: never) => GadgetStub;

/** In-memory storage that clones values in and out, as the runtime's does. */
export function memoryStorage(stored = new Map<string, unknown>()) {
  const puts: string[][] = [];
  const deletes: string[][] = [];
  const hooks: { fail?: (op: string, keys: string[]) => void } = {};
  const storage = {
    get: async (key: string) => structuredClone(stored.get(key)),
    put: async (entries: Record<string, unknown>) => {
      const keys = Object.keys(entries);
      hooks.fail?.("put", keys);
      if (keys.length > 128) throw new Error("too many keys in one put");
      for (const [key, value] of Object.entries(entries)) stored.set(key, structuredClone(value));
      puts.push(keys);
    },
    delete: async (keys: string[]) => {
      hooks.fail?.("delete", keys);
      for (const key of keys) stored.delete(key);
      deletes.push(keys);
    },
    list: async ({ prefix, limit, startAfter }: { prefix: string; limit: number; startAfter?: string }) => {
      const keys = [...stored.keys()].filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter)).toSorted().slice(0, limit);
      return new Map(keys.map((key) => [key, structuredClone(stored.get(key))]));
    },
  };
  return { storage, stored, puts, deletes, hooks };
}

/** A Durable Object over `stored`, and a promise of it having loaded. */
export function startGadget(Gadget: GadgetClass, stored: Map<string, unknown>) {
  const memory = memoryStorage(stored);
  let ready: Promise<unknown> = Promise.resolve();
  const state = { storage: memory.storage, blockConcurrencyWhile: (fn: () => Promise<unknown>) => (ready = fn()) };
  const gadget = new Gadget(state as never, {} as never);
  return { gadget, memory, ready: () => ready };
}

// An error as it reaches the page over RPC: the server's refusals arrive named in their message.
function overTheWire(error: unknown): Error {
  if (error instanceof Error) return new Error(error.name === "BoardError" ? `BoardError: ${error.message}` : error.message);
  return new Error(String(error));
}

type Held = () => void;

// What the server is handed as the page's callback: a function stub that can be kept.
const stubFor = (callback: Subscriber) => Object.assign((event: BoardEvent) => callback(event), {
  dup() {
    return this;
  },
  onRpcBroken: () => undefined,
  [Symbol.dispose]: () => undefined,
});

/**
 * The real board behind a controllable connection. Every control is a plain property the test
 * sets; held edits and replies wait until `release` (oldest first, or newest first).
 */
export function wire(Gadget: GadgetClass, stored = new Map<string, unknown>()) {
  let server = startGadget(Gadget, stored);
  const control = {
    /** Edits wait before they reach the server. */
    holdEdits: false,
    /** Edits are applied, and their replies wait. */
    holdReplies: false,
    /** This many next edits reach the board, and then their answer (once released, when held), a refusal too, fails as a lost connection would. */
    loseReplies: 0,
    /** This many next edits fail as a lost connection would, without reaching the server. */
    failEdits: 0,
    /**
     * This many next edits fail for the page at once, as a lost connection would, while the edit
     * itself waits in `heldEdits` and reaches the server only when released: a request still on
     * its way when the page has given up on it.
     */
    strandEdits: 0,
    /** This many next subscribes fail, as an unreachable server would. */
    failSubscribes: 0,
    /** Events are not delivered while set. */
    dropEvents: false,
    /** Every batch the page sent, with its sender id. */
    sent: [] as { ops: BoardOp[]; senderId?: string }[],
    subscribes: 0,
    heldEdits: [] as Held[],
    heldReplies: [] as Held[],
  };
  let subscriber: Subscriber | undefined;
  let others = 0;

  const deliver = (event: BoardEvent) => {
    if (!control.dropEvents) subscriber?.(structuredClone(event));
  };

  const call = async <T>(work: () => Promise<T>): Promise<T> => {
    await server.ready();
    try {
      return structuredClone(await work());
    } catch (error) {
      throw overTheWire(error);
    }
  };

  const gadget = new Proxy({} as GadgetStub, {
    get(_target, name: string) {
      if (name === "then") return undefined;
      if (name === "subscribe") {
        return async (callback: Subscriber, client?: { clientId?: string; name?: string; color?: string }) => {
          control.subscribes++;
          if (control.failSubscribes > 0) {
            control.failSubscribes--;
            throw new Error("Network connection lost.");
          }
          subscriber = callback;
          return call(() => server.gadget.subscribe(stubFor(deliver) as unknown as Subscriber, client));
        };
      }
      if (name === "applyOps") {
        return async (ops: BoardOp[], senderId?: string): Promise<EditResult> => {
          control.sent.push({ ops: structuredClone(ops), ...(senderId !== undefined && { senderId }) });
          if (control.strandEdits > 0) {
            control.strandEdits--;
            const copy = structuredClone(ops);
            control.heldEdits.push(() => void call(() => server.gadget.applyOps(copy, senderId)).catch(() => undefined));
            throw new Error("Network connection lost.");
          }
          if (control.holdEdits) await new Promise<void>((resolve) => control.heldEdits.push(resolve));
          if (control.failEdits > 0) {
            control.failEdits--;
            throw new Error("Network connection lost.");
          }
          const lose = control.loseReplies > 0;
          if (lose) control.loseReplies--;
          // The answer, a refusal too, is lost on its way back when `lose`.
          const result = await call(() => server.gadget.applyOps(ops, senderId)).catch((error: unknown) => {
            if (!lose) throw error;
            return null;
          });
          if (control.holdReplies) await new Promise<void>((resolve) => control.heldReplies.push(resolve));
          if (lose || !result) throw new Error("Network connection lost.");
          return result;
        };
      }
      return (...args: unknown[]) => call(() => (server.gadget as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name](...args));
    },
  });

  return {
    gadget,
    control,
    stored,
    /** The server as it stands. */
    server: () => server.gadget,
    /** Let held edits (or replies) go: all, oldest first unless `newestFirst`. */
    release(which: "edits" | "replies" = "edits", newestFirst = false) {
      const list = which === "edits" ? control.heldEdits : control.heldReplies;
      const all = list.splice(0);
      for (const go of newestFirst ? all.toReversed() : all) go();
    },
    /** Someone else's edit, applied by the server and told to the page as any event. */
    async other(ops: BoardOp[]): Promise<EditResult> {
      await server.ready();
      return server.gadget.applyOps(ops, `someone-else:${++others}`);
    },
    /** The object restarts over the same storage, and forgets its subscribers. */
    async restart(): Promise<void> {
      subscriber = undefined;
      server = startGadget(Gadget, stored);
      await server.ready();
    },
    /** The board as the server holds it. */
    async board() {
      await server.ready();
      return server.gadget.snapshot();
    },
  };
}
