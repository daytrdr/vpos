import {describe, expect, it} from "vitest";
import {openFakeOverseer} from "./fixtures";
import {nextOrbitBrief, orbitVersion} from "../src/orbit";

describe("Orbit", () => {
  it("denies collaborator opens and share links even for individual gadgets", async () => {
    const privateStorage = {orbit: {get: () => ({mainChatId: 0})}};
    await expect(openFakeOverseer(privateStorage, {role: "use"})).rejects.toThrow("access");
    await expect(openFakeOverseer(privateStorage, {userId: "other"})).rejects.toThrow("access");
    const owner = await openFakeOverseer(privateStorage);
    await expect(owner.createShareLink("workspace")).rejects.toThrow("private");
    await expect(owner.createShareLink({gadgetId: 1})).rejects.toThrow("private");
  });

  it.each([
    ["08:00", "2026-03-07T14:00:00Z", "2026-03-08T13:00:00Z"],
    ["02:30", "2026-03-08T07:55:00Z", "2026-03-08T08:00:00Z"],
    ["01:30", "2026-11-01T00:00:00Z", "2026-11-01T06:30:00Z"],
    ["01:59", "2026-11-01T00:00:00Z", "2026-11-01T06:59:00Z"],
    ["01:30", "2026-11-01T06:30:00Z", "2026-11-02T07:30:00Z"],
  ])("schedules %s after %s once per local day", (time, after, expected) => {
    expect(nextOrbitBrief({time, timeZone: "America/Chicago"}, Date.parse(after))).toBe(Date.parse(expected));
  });

  it("refuses invalid wake-ups", () => {
    for (const [time, timeZone] of [["24:30", "UTC"], ["08:00", "missing"], ["1:00", ""]]) {
      expect(() => nextOrbitBrief({time, timeZone}, Date.now())).toThrow();
    }
  });

  it("checks the underlying provider and wire model, including direct Mantle routes", () => {
    const config = {provider: "anthropic" as const, apiToken: "", model: "claude-opus-5-5"};
    expect(orbitVersion("claude-opus", config, true)).toBeDefined();
    expect(orbitVersion("claude-opus", {...config, provider: "openai"}, false)).toBeUndefined();
    for (const model of ["claude-opus-5-5-preview", "claude-sonnet-5-5", "my-claude-opus-5-5"]) {
      expect(orbitVersion("claude-opus", {...config, model}, false)).toBeUndefined();
    }
    const mantle = {...config, model: "anthropic.claude-opus-5-5",
      apiUrl: "https://bedrock-mantle.us-east-1.api.aws/anthropic"};
    expect(orbitVersion("claude-opus", mantle, false)).toBe(orbitVersion("claude-opus", config, false));
    expect(orbitVersion("claude-opus", mantle, true)).toBeUndefined();
    expect(orbitVersion("claude-opus", {...mantle, apiUrl: "https://example.org"}, false)).toBeUndefined();
  });

  it.each([
    ["claude-opus", "anthropic", ["claude-opus-5", "claude-opus-5-6", "claude-opus-5-10", "claude-opus-10"]],
    ["gpt-sol", "openai", ["gpt-6-sol", "gpt-6.2-sol", "gpt-6.10-sol", "gpt-10-sol"]],
  ] as const)("orders the versions of %s by number, not by text", (family, provider, ids) => {
    const version = (model: string) => orbitVersion(family, {provider, apiToken: "", model}, true)!;
    expect(ids.toSorted((a, b) => version(a) - version(b))).toEqual(ids);
    for (const model of ["claude-sonnet-5-5", "gpt-6-luna", "gpt-image-2.6-sunburst"]) {
      expect(version(model)).toBeUndefined();
    }
  });
});
