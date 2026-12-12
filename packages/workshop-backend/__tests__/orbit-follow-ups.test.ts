import {describe, expect, it} from "vitest";
import {briefCommitments, changeFollowUps, nextReminder, reminderPreferences} from "../src/orbit-follow-ups";

const zone = "America/Chicago";
const source = {chatId: 1, sequence: 0};
const save = {action: "save" as const, title: "Send the lease", dueAt: 60000, timeZone: zone, source};

describe("Orbit follow-ups", () => {
  it.each([
    ["2026-03-08T05:59Z", "02:30", "2026-03-08T08:00Z"],
    ["2026-11-01T04:00Z", "01:30", "2026-11-01T06:30Z"],
    ["2026-11-01T07:29Z", "01:30", "2026-11-01T07:30Z"],
    ["2026-12-31T23:00Z", "08:00", undefined],
  ])("honors overnight quiet hours at %s", (at, end, expected) => {
    const settings = {name: "Nova", modelId: null, instructions: "", timeZone: zone, quietHours: {start: "22:00", end}};
    const state = {mainChatId: 0, unanswered: 0, settings, followUps: changeFollowUps([], save, 0)};
    expect(nextReminder(state, Date.parse(at))).toBe(expected ? Date.parse(expected) : save.dueAt);
    if (expected) expect(nextReminder(state, Date.parse(expected))).toBe(save.dueAt);
  });

  it("rejects invalid settings and stale edits, and stops cancelled and completed items", () => {
    const settings = {name: "Nova", modelId: null, instructions: "", quietHours: {start: "07:00", end: "07:00"}};
    expect(() => reminderPreferences(settings)).toThrow();
    expect(() => reminderPreferences({...settings, timeZone: zone})).toThrow();
    const items = changeFollowUps([], save, 0);
    const revision = items[0].revision;
    const edited = changeFollowUps(items, {...save, title: "New task", revision}, 1);
    expect(edited[0].title).toBe("New task");
    expect(() => changeFollowUps(edited, {...save, revision}, 2)).toThrow("changed");
    expect(() => changeFollowUps(edited, {...save, revision: edited[0].revision, source: {...source, chatId: 2}}, 2)).toThrow();
    for (const action of ["cancel", "done"] as const) {
      const followUps = changeFollowUps(items, {action, revision}, 1);
      expect(nextReminder({mainChatId: 0, unanswered: 0, settings, followUps}, 90000)).toBeUndefined();
      expect(briefCommitments(followUps).prompt).toBe("");
    }
  });

  it("limits brief data and source references to the same ten earliest commitments", () => {
    const [item] = changeFollowUps([], save, 0);
    const brief = briefCommitments(Array.from({length: 12}, (_, n) =>
      ({...item, title: "Task " + n, dueAt: n * 60_000, source: {...source, sequence: n}})).toReversed());
    expect(brief.sources).toHaveLength(10);
    expect(brief.sources[0].source).toEqual(source);
    expect(brief.prompt).toContain("Task 9");
    expect(brief.prompt).not.toContain("Task 10");
  });
});
