import {describe, expect, it, vi} from "vitest";
import {checkWatchTopics, watchTopics} from "../src/orbit-watchlist";

const topic = "Cape Lookout trail closures";
const trail = {title: "Trail notice", url: "https://example.org/trails", description: "Trail open."};
const road = {title: "Shuttle", url: "https://example.org/bus", lastModifiedDate: "2026-11-20"};

describe("Orbit public watchlist", () => {
  it("sends only distinct owner-approved queries, once each", async () => {
    for (const invalid of [["one", "two", "three", "four"], ["  "], ["a", "A"], ["x".repeat(161)], ["x\ny"]]) {
      expect(() => watchTopics(invalid)).toThrow();
    }
    const search = vi.fn(async () => [trail]);
    const topics = watchTopics(["  " + topic + " ", "snow", "tides"]);
    const result = await checkWatchTopics(topics, [], {search}, 1000);
    expect(search.mock.calls).toEqual([[topic], ["snow"], ["tides"]]);
    expect(result.searches).toBe(3);
    expect(result.checks).toHaveLength(3);
  });

  it("suppresses ranking changes and tracking links, but surfaces a closure on the same URL", async () => {
    const first = await checkWatchTopics([topic], [], {search: async () => [trail, road]}, 1000);
    expect(first.snapshots[0].links[1].modifiedAt).toBe(Date.parse("2026-11-20"));
    const same = await checkWatchTopics([topic], first.snapshots, {search: async () => [
      road, {...trail, description: "Trail   open.", url: trail.url + "?utm_source=email#top"},
    ]}, 2000);
    expect(same).toMatchObject({checks: [], repeats: 1});
    const latest = await checkWatchTopics([topic], same.snapshots, {search: async () => [
      {...trail, description: "Closed for storm damage."}, road,
    ]}, 3000);
    expect(latest.checks).toEqual([{topic, status: "changed", links: [
      expect.objectContaining({url: trail.url, excerpt: "Closed for storm damage."}),
    ]}]);
  });

  it("deduplicates tagged sources and suppresses tracking changes in both directions", async () => {
    const clean = {...trail, url: trail.url + "?area=Cape%20Lookout"};
    const tagged = {...trail, url: clean.url + "&utm_source=brief"};
    const first = await checkWatchTopics([topic], [], {search: async () => [clean, tagged]}, 1);
    expect(first.snapshots[0].links).toHaveLength(1);
    expect(first.checks).toMatchObject([{status: "changed", links: [{url: clean.url}]}]);
    const second = await checkWatchTopics([topic], first.snapshots, {search: async () => [tagged]}, 2);
    expect(second).toMatchObject({checks: [], repeats: 1});
    const third = await checkWatchTopics([topic], second.snapshots, {search: async () => [clean]}, 3);
    expect(third).toMatchObject({checks: [], repeats: 1});
    const other = {...trail, url: trail.url + "?area=Cape%2BLookout"};
    const fourth = await checkWatchTopics([topic], third.snapshots, {search: async () => [other]}, 4);
    expect(fourth.checks[0]).toMatchObject({status: "changed", links: [{url: other.url}]});
  });

  it("keeps the previous successful data when a grant disappears or a provider fails", async () => {
    const prior = [{topic, checkedAt: 1, links: [trail]}];
    const unavailable = await checkWatchTopics([topic], prior, undefined, 2);
    expect(unavailable).toMatchObject({snapshots: prior, searches: 0, checks: [{topic, status: "unavailable"}]});
    for (const search of [async () => {throw new Error("Private provider failure");},
      async () => [{...trail, url: "javascript:alert(1)"}]]) {
      const result = await checkWatchTopics([topic], prior, {search}, 3);
      expect(result).toMatchObject({snapshots: prior, searches: 1, checks: [{topic, status: "failed"}]});
      expect(JSON.stringify(result)).not.toContain("Private provider failure");
    }
  });
});
