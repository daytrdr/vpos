// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcStub } from "capnweb";
import type { AgentHarness, AuthenticatedApi } from "@gadgets/workshop-shared/api";
import { useAgentHarness, type AgentHarnessChoice } from "./useAgentHarness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  localStorage.clear();
  vi.restoreAllMocks();
});

/** Renders the hook against a server offering `offered`, and returns its latest choice. */
async function renderChoice(
    offered: Promise<AgentHarness[]>,
    later: () => Promise<AgentHarness[]> = () => offered,
    { settle = true } = {},
): Promise<() => AgentHarnessChoice> {
  let calls = 0;
  const api = {
    listAgentHarnesses: () => calls++ === 0 ? offered : later(),
  } as unknown as RpcStub<AuthenticatedApi>;
  let latest: AgentHarnessChoice | undefined;
  const Probe = () => {
    latest = useAgentHarness(api);
    return null;
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<Probe />);
    if (settle) await offered.catch(() => {});
  });
  return () => latest!;
}

describe("useAgentHarness", () => {
  it("offers what the server offers, and keeps the pick for the next page", async () => {
    const choice = await renderChoice(Promise.resolve(["pi", "opencode"]));
    expect(choice().offered).toEqual(["pi", "opencode"]);
    expect(choice().selected).toBe("pi");

    act(() => choice().onChange("opencode"));
    expect(choice().selected).toBe("opencode");
    act(() => root?.unmount());
    root = null;

    expect((await renderChoice(Promise.resolve(["pi", "opencode"])))().selected).toBe("opencode");
  });

  it("keeps the pick while the server has yet to answer", async () => {
    localStorage.setItem("agentHarness", "opencode");
    const never = new Promise<AgentHarness[]>(() => {});
    const choice = await renderChoice(never, () => never, { settle: false });
    expect(choice().selected).toBe("opencode");
  });

  it("refuses a new turn in a saved pick the server has yet to confirm", async () => {
    localStorage.setItem("agentHarness", "opencode");
    const never = new Promise<AgentHarness[]>(() => {});
    const choice = await renderChoice(never, () => never, { settle: false });
    // A backend that predates harnesses would ignore the option and run Pi.
    expect(() => choice().options("model", false)).toThrow("Still checking");
    // A steer joins the running turn, and "No agent" runs no turn at all.
    expect(choice().options("model", true)).toEqual({ harness: "opencode" });
    expect(choice().options(null, false)).toBeUndefined();
  });

  it("sends a confirmed pick, and Pi once the server can't confirm one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    localStorage.setItem("agentHarness", "opencode");
    expect((await renderChoice(Promise.resolve(["pi", "opencode"])))().options("model", false))
      .toEqual({ harness: "opencode" });
    act(() => root?.unmount());
    root = null;
    expect((await renderChoice(Promise.reject(new Error("no such method"))))()
      .options("model", false)).toEqual({ harness: "pi" });
  });

  it("treats a reconnect as unconfirmed until its own server answers", async () => {
    localStorage.setItem("agentHarness", "opencode");
    const current = { listAgentHarnesses: () => Promise.resolve(["pi", "opencode"]) };
    const replacement = Promise.withResolvers<AgentHarness[]>();
    const reconnected = { listAgentHarnesses: () => replacement.promise };
    let latest: AgentHarnessChoice | undefined;
    const Probe = ({ api }: { api: object }) => {
      latest = useAgentHarness(api as RpcStub<AuthenticatedApi>);
      return null;
    };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<Probe api={current} />));
    expect(latest!.options("model", false)).toEqual({ harness: "opencode" });

    // The new connection may reach a backend that would ignore the harness and run Pi.
    await act(async () => root!.render(<Probe api={reconnected} />));
    expect(() => latest!.options("model", false)).toThrow("Still checking");
    await act(async () => {
      replacement.resolve(["pi", "opencode"]);
      await replacement.promise;
    });
    expect(latest!.options("model", false)).toEqual({ harness: "opencode" });
  });

  it("runs Pi when the pick is no longer offered", async () => {
    localStorage.setItem("agentHarness", "opencode");
    const choice = await renderChoice(Promise.resolve(["pi"]));
    expect(choice().selected).toBe("pi");
  });

  it("drops a withdrawn harness when asked again, and Pi alone if the server can't say", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let next: Promise<AgentHarness[]> = Promise.resolve(["pi", "opencode"]);
    const choice = await renderChoice(next, () => next);
    act(() => choice().onChange("opencode"));

    next = Promise.resolve(["pi"]);
    await act(async () => {
      choice().reload();
      await next;
    });
    expect(choice().selected).toBe("pi");

    next = Promise.reject(new Error("boom"));
    await act(async () => {
      choice().reload();
      await next.catch(() => {});
    });
    expect(choice().offered).toEqual(["pi"]);
  });

  it("offers Pi alone when the server can't say", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    localStorage.setItem("agentHarness", "opencode");
    const choice = await renderChoice(Promise.reject(new Error("boom")));
    expect(choice().offered).toEqual(["pi"]);
    expect(choice().selected).toBe("pi");
  });
});
