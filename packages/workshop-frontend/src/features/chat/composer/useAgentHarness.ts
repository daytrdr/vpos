import { useCallback, useEffect, useState } from "react";
import type { RpcStub } from "capnweb";
import {
  AGENT_HARNESSES, type AgentHarness, type AuthenticatedApi, type ChatMessageOptions,
} from "@gadgets/workshop-shared/api";
import { logRpcFailure } from "../../../rpcErrors";

/** The harnesses a turn may run in, and the one the composer's next message runs in. */
export type AgentHarnessChoice = {
  offered: readonly AgentHarness[];
  selected: AgentHarness;
  onChange: (harness: AgentHarness) => void;
  /** Asks the server again, as after a send it refused: the admin may have withdrawn a harness. */
  reload: () => void;
  /**
   * The options a message to `modelId` is sent with: none for "No agent", else `selected`. Throws,
   * so that the draft stays, for a new turn in a harness other than Pi that the server has yet to
   * confirm it offers: a backend that predates harnesses would ignore the option and run Pi. A
   * steer (`steering`) goes as it is, since the server queues it on the running turn.
   */
  options: (modelId: string | null, steering: boolean) => ChatMessageOptions | undefined;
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
  // What the server answered, and through which connection: a reconnect may reach another backend,
  // so its answer is unknown until that connection's own lookup settles. The stub is wrapped, as
  // React state must hold no stub directly; the hook doesn't own it, so doesn't dispose it.
  const [answer, setAnswer] =
    useState<{ api: RpcStub<AuthenticatedApi>, list: readonly AgentHarness[] } | null>(null);
  // Null until this connection's server answers. The pick stands meanwhile, so that a message
  // sent before then is refused rather than quietly run on Pi.
  const offered = answer !== null && answer.api === api ? answer.list : null;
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
        if (!cancelled) setAnswer({ api, list });
      }, (err: unknown) => {
        logRpcFailure("Failed to load the agent harnesses:", err);
        if (!cancelled) setAnswer({ api, list: ["pi"] });
      });
    return () => {
      cancelled = true;
    };
  }, [api, revision]);

  const selected =
    (offered === null ? pick : offered.find((harness) => harness === pick)) ?? "pi";
  // Stable while its inputs are, like `reload`.
  const options = useCallback((modelId: string | null, steering: boolean) => {
    if (modelId === null) return undefined;
    if (selected !== "pi" && offered === null && !steering) {
      throw new Error(`Still checking whether this deployment offers the ${selected} agent ` +
        "harness. Send again in a moment.");
    }
    return { harness: selected };
  }, [selected, offered]);
  return {
    offered: offered ?? ["pi"],
    selected,
    options,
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
