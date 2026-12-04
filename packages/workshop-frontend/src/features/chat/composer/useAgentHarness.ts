import { useCallback, useEffect, useState } from "react";
import type { RpcStub } from "capnweb";
import {
  AGENT_HARNESSES, type AgentHarness, type AuthenticatedApi,
} from "@gadgets/workshop-shared/api";
import { logRpcFailure } from "../../../rpcErrors";

/** The harnesses a turn may run in, and the one the composer's next message runs in. */
export type AgentHarnessChoice = {
  offered: readonly AgentHarness[];
  selected: AgentHarness;
  onChange: (harness: AgentHarness) => void;
  /** Asks the server again, as after a send it refused: the admin may have withdrawn a harness. */
  reload: () => void;
};

// This browser's pick, kept across chats and reloads. It isn't the user's to carry between
// browsers, and Pi, which every deployment offers, stands in for a pick no longer offered.
const STORAGE_KEY = "agentHarness";

const readPick = (): AgentHarness | undefined => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return AGENT_HARNESSES.find((harness) => harness === stored);
  } catch {
    return undefined;
  }
};

/** The harnesses the deployment offers, and the pick among them. */
export const useAgentHarness = (api: RpcStub<AuthenticatedApi>): AgentHarnessChoice => {
  // Null until the server first answers. The pick stands meanwhile, so that a message sent before
  // then runs where the user asked, or is refused, rather than quietly running on Pi.
  const [offered, setOffered] = useState<readonly AgentHarness[] | null>(null);
  const [pick, setPick] = useState(readPick);
  const [revision, setRevision] = useState(0);
  // Stable, so that the send callbacks that call it keep theirs.
  const reload = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    // Called inside the chain, so that a failure however thrown leaves Pi alone on offer: an
    // older list could still hold a harness since withdrawn.
    Promise.resolve()
      .then(() => api.listAgentHarnesses())
      .then((list) => {
        if (!cancelled) setOffered(list);
      }, (err: unknown) => {
        logRpcFailure("Failed to load the agent harnesses:", err);
        if (!cancelled) setOffered(["pi"]);
      });
    return () => {
      cancelled = true;
    };
  }, [api, revision]);

  return {
    offered: offered ?? ["pi"],
    selected: (offered === null ? pick : offered.find((harness) => harness === pick)) ?? "pi",
    onChange: (harness) => {
      setPick(harness);
      try {
        localStorage.setItem(STORAGE_KEY, harness);
      } catch {
        // The pick then lasts as long as the page.
      }
    },
    reload,
  };
};
