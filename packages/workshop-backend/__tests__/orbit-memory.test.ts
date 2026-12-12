import {describe, expect, it} from "vitest";
import type {OrbitMemory} from "@gadgets/workshop-shared/api";
import {changeMemories, memoryContext} from "../src/orbit-memory";

const source = {chatId: 4, sequence: 7};
const save = {action: "remember" as const, source, fact: 'I prefer "quiet" trains.'};

describe("Orbit memories", () => {
  it("rejects duplicate sources, oversized facts, blank facts and stale changes", () => {
    const items = changeMemories([], save);
    expect(() => changeMemories(items, save)).toThrow("already");
    const revision = items[0].revision;
    for (const fact of ["a".repeat(241), " ", "first\nsecond", "a\u2028b"]) {
      expect(() => changeMemories([], {...save, fact})).toThrow("one line");
      expect(() => changeMemories(items, {action: "edit", revision, fact})).toThrow("one line");
    }
    const edit = {action: "edit" as const, revision, fact: "I prefer ferries."};
    const changed = changeMemories(items, edit);
    expect(changed[0]).toMatchObject({source, fact: edit.fact});
    expect(() => changeMemories(changed, edit)).toThrow("changed");
    expect(() => changeMemories(changed, {action: "forget", revision})).toThrow("changed");
    expect(memoryContext(items)).toContain(JSON.stringify([save.fact]));
    expect(memoryContext(items)).not.toContain(revision);
    expect(memoryContext(changed)).not.toContain("trains");
    expect(memoryContext(changeMemories(changed, {action: "forget", revision: changed[0].revision}))).toBe("");
  });

  it("allows edits at capacity and frees one slot when a memory is forgotten", () => {
    let items: OrbitMemory[] = [];
    for (let chatId = 10; chatId < 30; chatId++) {
      items = changeMemories(items, {...save, source: {...source, chatId}, fact: "a".repeat(240)});
    }
    expect(() => changeMemories(items, save)).toThrow("Forget a memory");
    items = changeMemories(items, {action: "edit", revision: items[0].revision, fact: "New fact"});
    expect(items).toHaveLength(20);
    items = changeMemories(items, {action: "forget", revision: items[0].revision});
    expect(changeMemories(items, save)).toHaveLength(20);
  });
});
