import type {OrbitWatchCheck, OrbitWatchLink, OrbitWatchSnapshot} from "@gadgets/workshop-shared/api";
import type {WebSearchResult, WebSearchSession} from "../../gatekeeper-websearch/src/types";

/** The approved query is exactly the trimmed text shown by the editor. */
export function watchTopics(input: string[] = []): string[] {
  const topics = input.map(s => s.trim());
  if (topics.length > 3 || topics.some(s => !s || s.length > 160 || /[\p{Cc}\p{Cf}]/u.test(s))) {
    throw new Error("Choose up to three public topics of 1-160 characters each.");
  }
  if (new Set(topics.map(s => s.toLowerCase().replace(/\s+/g, " "))).size !== topics.length) {
    throw new Error("Choose distinct watchlist topics.");
  }
  return topics;
}

const plain = (s: string, limit: number) =>
  s.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, limit);

// Deleting a tracking tag re-encodes spaces as '+'. Compare both forms with the same
// serializer without rewriting the destination of an otherwise untouched link.
function sourceKey(url: URL): string {
  return url.origin + url.pathname + "?" + url.searchParams.toString();
}

function sources(results: WebSearchResult[]): OrbitWatchLink[] {
  const links = new Map<string, OrbitWatchLink>();
  for (const result of results) {
    const url = URL.parse(result.url);
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password ||
        url.href.length > 1500) continue;
    url.hash = "";
    const tracking = [...url.searchParams.keys()].filter(key => /^(utm_|fbclid$|gclid$)/i.test(key));
    for (const key of tracking) url.searchParams.delete(key);
    const key = sourceKey(url);
    if (links.has(key)) continue;
    const date = Date.parse(result.lastModifiedDate ?? "");
    links.set(key, {
      url: url.href, title: plain(result.title, 160) || url.hostname,
      excerpt: plain(result.description ?? "", 240) || undefined,
      modifiedAt: Number.isFinite(date) ? date : undefined,
    });
    if (links.size === 3) break;
  }
  return [...links.values()];
}

/** Reordering, tracking tags and formatting changes are not new information. */
function changed(link: OrbitWatchLink, previous?: OrbitWatchSnapshot): boolean {
  const key = sourceKey(new URL(link.url));
  const old = previous?.links.find(other => sourceKey(new URL(other.url)) === key);
  return !old || old.title !== link.title || old.excerpt !== link.excerpt;
}

/** No search retries. Missing access, failed requests and unusable results preserve the baseline. */
export async function checkWatchTopics(topics: string[], previous: OrbitWatchSnapshot[],
    session: WebSearchSession | undefined, now: number): Promise<{
      checks: OrbitWatchCheck[], snapshots: OrbitWatchSnapshot[], searches: number, repeats: number,
    }> {
  const snapshots = [...previous];
  let repeats = 0;
  const checks = await Promise.all(topics.map(async (topic): Promise<OrbitWatchCheck | undefined> => {
    if (!session) return {topic, status: "unavailable"};
    try {
      const results = await session.search(topic);
      const links = sources(results);
      if (results.length && !links.length) return {topic, status: "failed"};
      const index = snapshots.findIndex(s => s.topic === topic);
      const updates = links.filter(link => changed(link, snapshots[index]));
      snapshots[index < 0 ? snapshots.length : index] = {topic, links, checkedAt: now};
      if (updates.length) return {topic, status: "changed", links: updates};
      repeats++;
      return undefined;
    } catch {
      // Errors may quote a query. Do not log or pass them to the model.
      return {topic, status: "failed"};
    }
  }));
  return {checks: checks.filter(c => c !== undefined), snapshots, searches: session ? topics.length : 0, repeats};
}
