import { DropdownMenu } from "@cloudflare/kumo";
import { CaretDown } from "@phosphor-icons/react";
import { AGENT_HARNESSES, type AgentHarness } from "@gadgets/workshop-shared/api";
import type { AgentHarnessChoice } from "./useAgentHarness";

const HARNESSES: Record<AgentHarness, { name: string; description: string }> = {
  pi: { name: "Pi", description: "The Workshop's own agent loop" },
  opencode: { name: "OpenCode", description: "OpenCode's agent loop, with the same tools" },
};

/** Picks the agent harness the next message's turn runs in. */
export const ComposerHarnessSelector = ({ choice }: { choice: AgentHarnessChoice }) => (
  <DropdownMenu>
    <DropdownMenu.Trigger
      render={
        <button
          type="button"
          className="group inline-flex h-10 min-w-0 flex-shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[14px] leading-5 text-kumo-subtle transition-[background-color,color,transform] duration-150 ease-out hover:bg-kumo-tint hover:text-kumo-default focus-visible:bg-kumo-tint focus-visible:text-kumo-default focus-visible:outline-none active:scale-[0.97] data-[popup-open]:bg-kumo-tint data-[popup-open]:text-kumo-default sm:h-8 sm:text-[13px]"
          aria-label={`Agent harness: ${HARNESSES[choice.selected].name}`}
        >
          <span className="truncate">{HARNESSES[choice.selected].name}</span>
          <CaretDown
            size={12}
            weight="bold"
            className="flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out group-data-[popup-open]:rotate-180"
          />
        </button>
      }
    />
    <DropdownMenu.Content className="themed-floating-shadow-lg !z-[1100] !min-w-[190px] rounded-2xl border border-kumo-line/70 bg-kumo-base p-1">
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
    </DropdownMenu.Content>
  </DropdownMenu>
);
