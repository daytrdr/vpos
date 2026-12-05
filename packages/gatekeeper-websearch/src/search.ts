// Web Search request handling, separate from the Worker's RPC entrypoints.

import { z } from "zod";
import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { WebSearchResult } from "./types.js";

/**
 * Where searches go. "ceramic" is Cloudflare's Web Search API with the Ceramic provider, billed to
 * AI Gateway credits or a Ceramic key on the gateway. "openrouter" is OpenRouter's web search tool
 * with the Exa engine, billed to the OpenRouter key stored on the gateway. Switching is this one
 * constant; both run through the same gateway and the same audit record.
 */
export type SearchBackend = "ceramic" | "openrouter";
export const BACKEND: SearchBackend = "openrouter";

// Pinned rather than left to the API's default. Credit-billed Ceramic searches have zero data
// retention; with an operator's own Ceramic key stored on the gateway, their Ceramic terms apply.
const CERAMIC_PROVIDER = "ceramic";

// OpenRouter searches inside a chat completion: a small, cheap model is told to search once with
// the query, and only the results it was given come back. Exa is pinned rather than left to
// "auto", which would use the model's own provider search where it has one.
const OPENROUTER_MODEL = "openai/gpt-4.1-nano";
const OPENROUTER_ENGINE = "exa";
// Room for the model to repeat a 1,024-character query in its search call; the reply is unused.
const OPENROUTER_MAX_TOKENS = 1024;

// Every account has an AI Gateway named "default", so a deploy that sets no CF_AI_GATEWAY works.
const DEFAULT_GATEWAY = "default";

// The API's limit on a query's length.
const MAX_QUERY_CHARS = 1024;

const MAX_RESULTS = 10;

// What the caller sees of each result; zod drops the rest (image and favicon URLs).
const RESULT_SCHEMA = z.object({
  title: z.string(),
  url: z.string(),
  description: z.string().optional(),
  lastModifiedDate: z.string().optional(),
}) satisfies z.ZodType<WebSearchResult>;
const RESPONSE_SCHEMA = z.object({ items: z.array(RESULT_SCHEMA) });

// The results of an OpenRouter search are the message's URL citations of public web pages;
// anything else is dropped.
const CITATION_SCHEMA = z.object({
  type: z.literal("url_citation"),
  url_citation: z.object({
    url: z.string().refine(isWebUrl),
    title: z.string().optional(),
    content: z.string().optional(),
  }),
});
// OpenRouter can answer HTTP 200 with an error: top-level, or as a choice that finished with one.
const COMPLETION_SCHEMA = z.object({
  error: z.unknown().optional(),
  choices: z.array(z.object({
    finish_reason: z.string().nullish(),
    message: z.object({ annotations: z.array(z.unknown()).nullish() }),
  })).min(1),
});

function isWebUrl(url: string): boolean {
  const protocol = URL.parse(url)?.protocol;
  return protocol === "https:" || protocol === "http:";
}

/** The bindings a search needs. */
export interface SearchEnv {
  AI: Pick<Ai, "websearch" | "gateway">;
  CF_AI_GATEWAY?: string;
}

/**
 * Searches the web for `query` through `backend` (BACKEND by default), via the Workers AI binding
 * and the `CF_AI_GATEWAY` gateway, or `default` when that is unset. Calls `audit` once, before the
 * query is sent, and throws without sending anything if the query is empty or too long, or `audit`
 * throws.
 */
export async function search(
  env: SearchEnv,
  query: string,
  audit: (description: ObservationDescription) => Promise<void>,
  backend: SearchBackend = BACKEND,
): Promise<WebSearchResult[]> {
  if (query.length === 0 || query.length > MAX_QUERY_CHARS) {
    throw new Error(`A search query must be 1 to ${MAX_QUERY_CHARS} characters.`);
  }

  // Recorded first: the query is what leaves, and a refused or failed record must stop it.
  await audit(describeSearch(query, backend));
  const gatewayId = env.CF_AI_GATEWAY ?? DEFAULT_GATEWAY;
  return backend === "openrouter"
      ? searchOpenRouter(env, gatewayId, query)
      : searchCeramic(env, gatewayId, query);
}

async function searchCeramic(env: SearchEnv, gatewayId: string, query: string)
    : Promise<WebSearchResult[]> {
  const body = await okBody(() => env.AI.websearch({
    gatewayId, query, provider: CERAMIC_PROVIDER, limit: MAX_RESULTS,
  }));
  return parseBody(RESPONSE_SCHEMA, body).items;
}

async function searchOpenRouter(env: SearchEnv, gatewayId: string, query: string)
    : Promise<WebSearchResult[]> {
  const body = await okBody(() => env.AI.gateway(gatewayId).run({
    provider: "openrouter",
    endpoint: "v1/chat/completions",
    headers: { "content-type": "application/json" },
    query: {
      model: OPENROUTER_MODEL,
      max_tokens: OPENROUTER_MAX_TOKENS,
      // One search per call, since each is billed: `max_uses` is the tool's documented cap, and
      // `max_tool_calls` the request's server-tool budget where the API honours it.
      max_tool_calls: 1,
      messages: [
        { role: "system", content: "Search the web exactly once, using the user's message word " +
            "for word as the search query. Then reply with only: done" },
        { role: "user", content: query },
      ],
      tools: [{
        type: "openrouter:web_search",
        parameters: {
          engine: OPENROUTER_ENGINE, max_results: MAX_RESULTS, max_uses: 1,
          max_total_results: MAX_RESULTS,
        },
      }],
      tool_choice: "required",
      // Only model endpoints that retain no data. Exa's own terms govern the search itself.
      provider: { zdr: true },
    },
  }));
  const completion = parseBody(COMPLETION_SCHEMA, body);
  if (completion.error !== undefined || completion.choices[0].finish_reason === "error") {
    throw new Error("Web search failed: the provider reported an error.");
  }
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  for (const annotation of completion.choices[0].message.annotations ?? []) {
    const citation = CITATION_SCHEMA.safeParse(annotation);
    if (!citation.success) continue;
    const { url, title, content } = citation.data.url_citation;
    if (seen.has(url)) continue;
    seen.add(url);
    results.push({ title: title ?? url, url, ...(content ? { description: content } : {}) });
  }
  return results.slice(0, MAX_RESULTS);
}

// The JSON body of a successful response to `send()`. A failure is reported by status alone, and
// a failure to send or decode by nothing at all: the body, or an error quoting it, may quote the
// query back.
async function okBody(send: () => Promise<Response>): Promise<unknown> {
  let response: Response;
  try {
    response = await send();
  } catch {
    throw new Error("Web search failed: the request could not be sent.");
  }
  if (!response.ok) {
    throw new Error(`Web search failed with HTTP ${response.status}.`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error("Web search failed: the response was not JSON.");
  }
}

// `body` as `schema` describes it. A mismatch is reported without zod's issues, which may quote
// values from the body.
function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new Error("Web search failed: the response had an unexpected shape.");
  }
  return parsed.data;
}

// Built with the kit's builder, so the query is shown exactly: as a literal field, escaped as JSON
// if it contains invisible characters.
function describeSearch(query: string, backend: SearchBackend): ObservationDescription {
  const route = backend === "openrouter"
      ? `through AI Gateway and OpenRouter, with the "${OPENROUTER_ENGINE}" engine`
      : `through AI Gateway, with the "${CERAMIC_PROVIDER}" provider`;
  const { description, fields } = buildDescription(`Searches the public web ${route}.`)
    .inline("Query", query)
    .finish();
  return { title: "Search the web", description, fields, subresources: [] };
}
