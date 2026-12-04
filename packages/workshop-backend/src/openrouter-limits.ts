import {SUGGESTED_MODELS, type AiModelConfig} from "@gadgets/workshop-shared/api";
import type {Api, Model} from "@earendil-works/pi-ai";
import {OPENROUTER_MODELS} from "@earendil-works/pi-ai/providers/openrouter.models";

// An OpenRouter model's limits, in one place, so that what its requests are sent (ai-models.ts)
// and what compaction sizes its prompts against (agent-compaction.ts) can't disagree. This module
// stays apart from ai-models.ts so that compaction doesn't bundle the model runtime.

// The window of a model nothing gives one, as for other providers' models.
const DEFAULT_CONTEXT_WINDOW = 128_000;

// The response cap of a Messages API request that nothing gives one: that API requires a cap.
const MESSAGES_OUTPUT_LIMIT = 4096;

function catalogEntry(modelId: string): Model<Api> | undefined {
  // Object.hasOwn, so that an ID like "constructor" does not find an inherited entry.
  return Object.hasOwn(OPENROUTER_MODELS, modelId)
    ? OPENROUTER_MODELS[modelId as keyof typeof OPENROUTER_MODELS] : undefined;
}

/**
 * pi's entry that an OpenRouter model takes its API from: its own or, while pi has none, the one
 * its config says it behaves like. That is the entry its compat flags come from, and each API
 * reads only its own flags.
 */
export function openRouterSource(config: AiModelConfig): Model<Api> | undefined {
  return catalogEntry(config.model) ??
    (config.behavesLike === undefined ? undefined : catalogEntry(config.behavesLike));
}

/**
 * An OpenRouter model's window and the response cap its requests are sent, which is reserved out
 * of the window, since OpenRouter states one window that a prompt and its response share. Each
 * comes from the model's config, then SUGGESTED_MODELS, then pi's entry for the model. pi's cap
 * comes only with pi's window, which it was stated against and fits. A model that speaks Chat
 * Completions without one is sent no cap; one that speaks the Messages API, which requires one,
 * is sent MESSAGES_OUTPUT_LIMIT.
 */
export function openRouterTokenLimits(config: AiModelConfig):
    {contextWindow: number, maxTokens?: number} {
  let suggested = SUGGESTED_MODELS.openrouter[config.model];
  let own = catalogEntry(config.model);
  let windowIsPis = config.contextWindow === undefined && suggested?.contextWindow === undefined;
  return {
    contextWindow: config.contextWindow ?? suggested?.contextWindow ?? own?.contextWindow ??
      DEFAULT_CONTEXT_WINDOW,
    maxTokens: config.outputLimit ?? suggested?.outputLimit ??
      (windowIsPis ? own?.maxTokens : undefined) ??
      (openRouterSource(config)?.api === "anthropic-messages" ? MESSAGES_OUTPUT_LIMIT : undefined),
  };
}
