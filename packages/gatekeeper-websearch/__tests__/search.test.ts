import { describe, expect, it, vi } from "vitest";
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import { BACKEND, search, type SearchEnv } from "../src/search.js";

type WebSearch = Ai["websearch"];
type GatewayRun = AiGateway["run"];

function respond(items: unknown[]): WebSearch {
  return async () => Response.json({ items, metadata: { query: "q", requestId: "r", latencyMs: 1 } });
}

const insufficientCredits: WebSearch = async () =>
  new Response("insufficient credits for q", { status: 402 });

function recorder() {
  const descriptions: ObservationDescription[] = [];
  return {
    descriptions,
    audit: async (description: ObservationDescription) => {
      descriptions.push(description);
    },
  };
}

const refuse = async () => { throw new Error("refused"); };

const unusedGateway = (): AiGateway => { throw new Error("searched the wrong backend"); };
const unusedWebsearch: WebSearch = async () => { throw new Error("searched the wrong backend"); };

// A gateway other than "default", so a test can tell the configured one was used.
function env(websearch: WebSearch): SearchEnv {
  return { AI: { websearch, gateway: unusedGateway }, CF_AI_GATEWAY: "instance-ai" };
}

// Each Ceramic search, through the Web Search API.
function ceramic(env: SearchEnv, query: string,
                 audit: (description: ObservationDescription) => Promise<void>) {
  return search(env, query, audit, "ceramic");
}

describe("search with Ceramic", () => {
  it("searches the configured gateway with the pinned provider and keeps only the result fields",
      async () => {
    const websearch = vi.fn(respond([{
      url: "https://developers.cloudflare.com/workers/",
      title: "Cloudflare Workers",
      description: "Build serverless applications.",
      lastModifiedDate: "2026-09-30",
      faviconUrl: "https://developers.cloudflare.com/favicon.png",
    }]));

    const results = await ceramic(env(websearch), "workers docs", recorder().audit);

    expect(websearch).toHaveBeenCalledWith(
        { gatewayId: "instance-ai", query: "workers docs", provider: "ceramic", limit: 10 });
    expect(results).toEqual([{
      url: "https://developers.cloudflare.com/workers/",
      title: "Cloudflare Workers",
      description: "Build serverless applications.",
      lastModifiedDate: "2026-09-30",
    }]);
  });

  it("searches the default gateway when none is configured", async () => {
    const websearch = vi.fn(respond([]));

    await ceramic({ AI: { websearch, gateway: unusedGateway } }, "q", recorder().audit);

    expect(websearch).toHaveBeenCalledWith(expect.objectContaining({ gatewayId: "default" }));
  });

  it("sends and records nothing for a query outside the API's 1 to 1,024 characters", async () => {
    const websearch = vi.fn(respond([]));
    const { audit, descriptions } = recorder();

    for (const query of ["", "q".repeat(1025)]) {
      await expect(ceramic(env(websearch), query, audit)).rejects.toThrow("1 to 1024 characters");
    }
    await ceramic(env(websearch), "q".repeat(1024), audit);
    expect(websearch).toHaveBeenCalledTimes(1);
    expect(descriptions).toHaveLength(1);
  });

  it("records the exact query, restricted by nothing", async () => {
    const { audit, descriptions } = recorder();

    await ceramic(env(respond([])), "`code` and **markdown**", audit);

    expect(descriptions).toHaveLength(1);
    expect(descriptions[0]).toMatchObject({
      fields: [{ label: "Query", kind: "inline", value: "`code` and **markdown**" }],
      subresources: [],
    });
  });

  it("sends nothing when the record is refused", async () => {
    const websearch = vi.fn(respond([]));

    await expect(ceramic(env(websearch), "q", refuse)).rejects.toThrow("refused");
    expect(websearch).not.toHaveBeenCalled();
  });

  it("keeps the record of a search that fails after it was sent", async () => {
    const failures: WebSearch[] = [
      insufficientCredits,
      async () => { throw new Error("binding unavailable"); },
      async () => Response.json({ unexpected: true }),
    ];
    for (const websearch of failures) {
      const { audit, descriptions } = recorder();
      await expect(ceramic(env(websearch), "q", audit)).rejects.toThrow();
      expect(descriptions).toHaveLength(1);
    }
  });

  it("reports a failed search's status without the provider's body", async () => {
    await expect(ceramic(env(insufficientCredits), "q", recorder().audit))
      .rejects.toThrow(/^Web search failed with HTTP 402\.$/);
  });
});

function completion(annotations: unknown[] | null): Response {
  return Response.json({
    choices: [{ message: { role: "assistant", content: "done", annotations } }],
    usage: { cost: 0.007 },
  });
}

function citation(url: string, title?: string, content?: string) {
  return { type: "url_citation", url_citation: { url, title, content, start_index: 0, end_index: 0 } };
}

// A gateway whose `run` is `run`, recording which gateway it was asked for.
function openRouterEnv(run: GatewayRun, gatewayIds: string[] = [], gateway = "instance-ai")
    : SearchEnv {
  return {
    AI: {
      websearch: unusedWebsearch,
      gateway: (id: string) => {
        gatewayIds.push(id);
        return { run } as unknown as AiGateway;
      },
    },
    CF_AI_GATEWAY: gateway,
  };
}

describe("search with OpenRouter", () => {
  it("is the backend searches use", () => {
    expect(BACKEND).toBe("openrouter");
  });

  it("asks OpenRouter's Exa search for one search of the query, on the configured gateway",
      async () => {
    const run = vi.fn<GatewayRun>(async () => completion([]));
    const gatewayIds: string[] = [];

    await search(openRouterEnv(run, gatewayIds), "workers docs", recorder().audit);

    expect(gatewayIds).toEqual(["instance-ai"]);
    expect(run).toHaveBeenCalledTimes(1);
    const [request] = run.mock.calls[0];
    expect(request).toMatchObject({
      provider: "openrouter",
      endpoint: "v1/chat/completions",
      query: {
        max_tool_calls: 1,
        tool_choice: "required",
        tools: [{
          type: "openrouter:web_search",
          parameters: { engine: "exa", max_results: 10, max_uses: 1, max_total_results: 10 },
        }],
        provider: { zdr: true },
      },
    });
    const { messages } = (request as { query: { messages: { role: string; content: string }[] } })
        .query;
    expect(messages.at(-1)).toEqual({ role: "user", content: "workers docs" });
  });

  it("searches the default gateway when none is configured", async () => {
    const gatewayIds: string[] = [];
    const env = openRouterEnv(async () => completion([]), gatewayIds);
    delete env.CF_AI_GATEWAY;

    await search(env, "q", recorder().audit);

    expect(gatewayIds).toEqual(["default"]);
  });

  it("returns the URL citations as results, once each and at most 10", async () => {
    const annotations: unknown[] = [
      citation("https://developers.cloudflare.com/workers/", "Cloudflare Workers", "Build apps."),
      { type: "file_citation", file_citation: { file_id: "f" } },
      citation("https://developers.cloudflare.com/workers/", "Duplicate", "Again."),
      citation("https://example.com/untitled"),
      citation(""),
      citation("not a url"),
      citation("javascript:alert(1)", "Script"),
      citation("ftp://example.com/file", "FTP"),
      ...Array.from({ length: 12 }, (_, i) => citation(`https://example.com/${i}`, `Page ${i}`)),
    ];

    const results = await search(openRouterEnv(async () => completion(annotations)), "q",
        recorder().audit);

    expect(results).toHaveLength(10);
    expect(results.slice(0, 3)).toEqual([
      { title: "Cloudflare Workers", url: "https://developers.cloudflare.com/workers/",
        description: "Build apps." },
      { title: "https://example.com/untitled", url: "https://example.com/untitled" },
      { title: "Page 0", url: "https://example.com/0" },
    ]);
  });

  it("returns no results for a completion with no citations", async () => {
    expect(await search(openRouterEnv(async () => completion(null)), "q", recorder().audit))
      .toEqual([]);
  });

  it("records the query and the route before sending, and sends nothing when refused",
      async () => {
    const run = vi.fn<GatewayRun>(async () => completion([]));
    const { audit, descriptions } = recorder();

    await search(openRouterEnv(run), "exact query", audit);
    await expect(search(openRouterEnv(run), "q", refuse)).rejects.toThrow("refused");

    expect(run).toHaveBeenCalledTimes(1);
    expect(descriptions).toHaveLength(1);
    expect(descriptions[0]).toMatchObject({
      fields: [{ label: "Query", kind: "inline", value: "exact query" }],
      subresources: [],
    });
    expect(descriptions[0].description).toContain("OpenRouter");
  });

  it("reports a failed search's status without the provider's body, and keeps the record",
      async () => {
    const { audit, descriptions } = recorder();
    const failed = openRouterEnv(async () => new Response("no credits for q", { status: 402 }));

    await expect(search(failed, "q", audit))
      .rejects.toThrow(/^Web search failed with HTTP 402\.$/);
    await expect(search(openRouterEnv(async () => Response.json({ error: "x" })), "q", audit))
      .rejects.toThrow();
    expect(descriptions).toHaveLength(2);
  });

  it("reports an error the provider answered with HTTP 200, rather than no results", async () => {
    const envelopes = [
      Response.json({ error: { code: 502, message: "upstream failed" }, choices: [] }),
      Response.json({
        error: { code: 502, message: "upstream failed" },
        choices: [{ message: { annotations: [] } }],
      }),
      Response.json({ choices: [{ finish_reason: "error", message: { annotations: [] } }] }),
    ];
    for (const envelope of envelopes) {
      await expect(search(openRouterEnv(async () => envelope), "q", recorder().audit))
        .rejects.toThrow(/^Web search failed/);
    }
  });

  it("keeps the response's text out of every error", async () => {
    const marker = "PRIVATE-MARKER-q";
    const failures: GatewayRun[] = [
      async () => new Response(`{"oops": ${marker}`, { status: 200 }),
      async () => { throw new Error(`gateway said ${marker}`); },
      async () => Response.json({ choices: [{ message: { annotations: marker } }] }),
      async () => Response.json({ error: marker, choices: [{ message: {} }] }),
    ];
    for (const run of failures) {
      const error = await search(openRouterEnv(run), "q", recorder().audit).then(
          () => { throw new Error("expected a failure"); }, (e: unknown) => e as Error);
      expect(error.message).toMatch(/^Web search failed/);
      expect(`${error.message}\n${error.stack ?? ""}`).not.toContain(marker);
    }
  });
});
