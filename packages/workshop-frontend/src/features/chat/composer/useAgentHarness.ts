import { useEffect, useState } from "react";
import type { RpcStub } from "capnweb";
import type { AgentHarness, AuthenticatedApi } from "@gadgets/workshop-shared/api";
import { logRpcFailure } from "../../../rpcErrors";

/** The harnesses a turn may run in, and the one the composer's next message runs in. */
export type AgentHarnessChoice = {
  offered: readonly AgentHarness[];
  selected: AgentHarness;
  onChange: (harness: AgentHarness) => void;
};

// This browser's pick, kept across chats and reloads. It isn't the user's to carry between
// browsers, and Pi, which every deployment offers, stands in for a pick no longer offered.
const STORAGE_KEY = "agentHarness";

const readPick = (): string | null => {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
};

/** The harnesses the deployment offers, and the pick among them. */
export const useAgentHarness = (api: RpcStub<AuthenticatedApi>): AgentHarnessChoice => {
  const [offered, setOffered] = useState<readonly AgentHarness[]>(["pi"]);
  const [pick, setPick] = useState(readPick);

  useEffect(() => {
    let cancelled = false;
    // Called inside the chain, so that a failure however thrown leaves Pi alone on offer.
    Promise.resolve()
      .then(() => api.listAgentHarnesses())
      .then((list) => {
        if (!cancelled) setOffered(list);
      }, (err: unknown) => {
        logRpcFailure("Failed to load the agent harnesses:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  return {
    offered,
    selected: offered.find((harness) => harness === pick) ?? "pi",
    onChange: (harness) => {
      setPick(harness);
      try {
        localStorage.setItem(STORAGE_KEY, harness);
      } catch {
        // The pick then lasts as long as the page.
      }
    },
  };
};
