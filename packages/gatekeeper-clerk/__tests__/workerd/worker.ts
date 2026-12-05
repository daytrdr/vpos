// Test worker for the workerd suite. Re-exports the production worker so miniflare can bind its
// Durable Object and serve its routes, and adds `TestWorkshop`, which stands in for the Workshop: it
// starts a sign-in as `PublicApi.startGatekeeperLogin` does, and its callback reads the finished
// account's email as the Workshop's login callback does.

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type {
  ConnectHandoff, GatekeeperConnectCallback, GatekeeperConnectOptions, GatekeeperUser, VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  GatekeeperUserImpl as ProductionUser, GatekeeperVendor,
} from "../../src/clerk.js";

export { default } from "../../src/clerk.js";
export * from "../../src/clerk.js";

/**
 * The account entrypoint, under the production name the sign-in mints it by. Under the
 * capnweb-validate *vite* plugin, which applies `@validateRpc()` in memory here, decorated
 * `WorkerEntrypoint` exports are not registered in `ctx.exports`; the production build registers
 * them. An undecorated subclass registers, and inherits the production behaviour exactly.
 */
export class GatekeeperUserImpl extends ProductionUser {}

/** The vendor entrypoint, reachable for tests -- see `GatekeeperUserImpl`. */
export class TestVendor extends GatekeeperVendor {}

/** What the Workshop learned from one finished sign-in. */
export type Completion = { email: string | null; displayName?: string };

type CallbackProps = { workshop: string };

type TestExports = {
  TestVendor: {
    describe(): Promise<VendorDescription>;
    getSupportedResources(): Promise<unknown[]>;
    connectAccount(callback: Fetcher<GatekeeperConnectCallback>, options?: GatekeeperConnectOptions):
      Promise<{ url: string }>;
  };
  TestCallback(options: { props: CallbackProps }): Fetcher<GatekeeperConnectCallback>;
  TestWorkshop: DurableObjectNamespace<TestWorkshop>;
};

/** The Workshop's login callback: reads the account's email, and hands back a ticket. */
export class TestCallback extends WorkerEntrypoint<Cloudflare.Env, CallbackProps> {
  async complete(user: Fetcher<GatekeeperUser>): Promise<ConnectHandoff> {
    const namespace = (this.ctx.exports as unknown as TestExports).TestWorkshop;
    const workshop = namespace.get(namespace.idFromString(this.ctx.props.workshop));
    const [email, description] = await Promise.all([user.getAuthenticatedEmail(), user.describe()]);
    const ticket = await workshop.record({ email, displayName: description.displayName });
    return { targetOrigin: "http://localhost:8787", ticket };
  }

  async reconnectComplete(): Promise<ConnectHandoff> {
    throw new Error("Sign-in flows cannot be reconnected.");
  }

  async credentialsExpired(): Promise<void> {}

  async credentialsRestored(): Promise<void> {}
}

/** A forwarded call's result as plain data: an expected rejection crossing RPC also reports as unhandled. */
export type Outcome<T> = { ok: T } | { error: string };

export class TestWorkshop extends DurableObject<Cloudflare.Env> {
  get #exports(): TestExports {
    return this.ctx.exports as unknown as TestExports;
  }

  /** Starts a connect with `options`, as the Workshop would; a sign-in passes `{ scopes: "auth" }`. */
  async startConnect(options?: GatekeeperConnectOptions): Promise<Outcome<{ url: string }>> {
    const callback = this.#exports.TestCallback({ props: { workshop: this.ctx.id.toString() } });
    try {
      return { ok: await this.#exports.TestVendor.connectAccount(callback, options) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  async describeVendor(): Promise<{ description: VendorDescription; resources: unknown[] }> {
    const [description, resources] = await Promise.all([
      this.#exports.TestVendor.describe(), this.#exports.TestVendor.getSupportedResources(),
    ]);
    return { description, resources };
  }

  /** Keeps what a finished sign-in told the Workshop; returns the ticket its handoff carries. */
  async record(completion: Completion): Promise<string> {
    const completions = this.completions();
    completions.push(completion);
    this.ctx.storage.kv.put("completions", completions);
    return `ticket-${completions.length}`;
  }

  completions(): Completion[] {
    return this.ctx.storage.kv.get<Completion[]>("completions") ?? [];
  }
}
