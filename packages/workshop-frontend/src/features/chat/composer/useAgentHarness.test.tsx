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

  it("sends a saved pick only once the server confirms it, and refuses it otherwise", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    localStorage.setItem("agentHarness", "opencode");
    const answer = Promise.withResolvers<AgentHarness[]>();
    const choice = await renderChoice(answer.promise, () => answer.promise, { settle: false });
    const confirmed = choice().options();
    // A backend that predates harnesses has no list to give, and would run the message on Pi.
    await act(async () => {
      answer.reject(new Error("no such method"));
      await expect(confirmed).rejects.toThrow("doesn't offer the opencode agent harness");
    });
    expect(choice().selected).toBe("pi");
    await expect(choice().options()).resolves.toEqual({ harness: "pi" });
  });

  it("sends a confirmed pick", async () => {
    localStorage.setItem("agentHarness", "opencode");
    const choice = await renderChoice(Promise.resolve(["pi", "opencode"]));
    await expect(choice().options()).resolves.toEqual({ harness: "opencode" });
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
