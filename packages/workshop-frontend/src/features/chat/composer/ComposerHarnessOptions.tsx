import { DropdownMenu } from "@cloudflare/kumo";
import { AGENT_HARNESSES, type AgentHarness } from "@gadgets/workshop-shared/api";
import type { AgentHarnessChoice } from "./useAgentHarness";

const HARNESSES: Record<AgentHarness, { name: string; description: string }> = {
  pi: { name: "Pi", description: "The Workshop's own agent loop" },
  opencode: { name: "OpenCode", description: "OpenCode's agent loop, with the same tools" },
};

/** A harness's display name. */
export const harnessName = (harness: AgentHarness): string => HARNESSES[harness].name;

/**
 * The model menu's harness section: picks the harness the next message's turn runs in. It lives
 * in the model's menu, rather than beside it, so that it takes none of the composer's width.
 */
export const ComposerHarnessOptions = ({ choice }: { choice: AgentHarnessChoice }) => (
  <DropdownMenu.Group>
    <DropdownMenu.Label className="!px-2 text-[11px] text-kumo-inactive">Harness</DropdownMenu.Label>
    <DropdownMenu.RadioGroup
      value={choice.selected}
      onValueChange={(value) => {
        const harness = AGENT_HARNESSES.find((candidate) => candidate === value);
        if (harness) choice.onChange(harness);
      }}
    >
      {choice.offered.map((harness) => (
        <DropdownMenu.RadioItem
          key={harness}
          value={harness}
          closeOnClick
          className="!h-auto rounded-xl !px-2 !py-1.5 text-[12px] leading-4 font-normal tracking-[-0.15px] text-kumo-subtle transition-colors data-highlighted:bg-kumo-tint/70 data-highlighted:text-kumo-default"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate">{HARNESSES[harness].name}</span>
            <span className="block truncate text-[11px] text-kumo-inactive">
              {HARNESSES[harness].description}
            </span>
          </span>
          <DropdownMenu.RadioItemIndicator />
        </DropdownMenu.RadioItem>
      ))}
    </DropdownMenu.RadioGroup>
  </DropdownMenu.Group>
);
