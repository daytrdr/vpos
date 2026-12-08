// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { FieldSaver, type SaveAnswer, settle } from "../files/lib/saver.ts";

const never = new Promise<never>(() => {});

function saverWith(initial: string, answer: (value: string, was: string) => SaveAnswer = () => ({ ok: true })) {
  const send = vi.fn(async (value: string, was: string) => answer(value, was));
  return { saver: new FieldSaver(initial, { send }), send };
}

describe("what a save is compared with", () => {
  it("is the board's text at the first keystroke, whatever the board does until the field is saved", async () => {
    const { saver, send } = saverWith("2027-02-09");
    saver.input("2027-02-02");
    saver.follow("2027-04-02");
    expect(saver.text).toBe("2027-02-02");
    expect(saver.base).toBe("2027-02-09");
    saver.input("2027-02-28");
    saver.follow("2027-04-02");
    await saver.save();
    expect(send).toHaveBeenCalledExactlyOnceWith("2027-02-28", "2027-02-09");
  });

  it("follows the board while nothing is typed", () => {
    const { saver } = saverWith("2027-02-09");
    saver.follow("2027-04-02");
    expect(saver.text).toBe("2027-04-02");
    expect(saver.base).toBe("2027-04-02");
  });

  it("comes back as a conflict, keeping the typed text, when the board changed meanwhile", async () => {
    const { saver } = saverWith("2027-02-09", (_value, was) => (was === "2027-02-09" ? { conflict: "2027-04-02", revision: 3 } : { ok: true }));
    saver.input("2027-02-28");
    saver.follow("2027-04-02");
    await saver.save();
    expect(saver.conflict).toEqual({ current: "2027-04-02", revision: 3 });
    expect(saver.text).toBe("2027-02-28");
    saver.follow("2027-04-02");
    expect(saver.text).toBe("2027-02-28");
  });

  it("counts what it does, so that a caller can tell a wait that changed nothing", async () => {
    const { saver } = saverWith("a");
    const start = saver.activity;
    saver.follow("b");
    expect(saver.activity).toBe(start);
    saver.input("c");
    const typed = saver.activity;
    expect(typed).toBeGreaterThan(start);
    await saver.save();
    expect(saver.activity).toBeGreaterThan(typed);
    const saved = saver.activity;
    await saver.save();
    expect(saver.activity).toBe(saved);
  });
});

describe("settle, the wait of a way out", () => {
  it("ends 'stalled' when a round changes nothing: a field edited whose flush sends nothing", async () => {
    // The shape of the ninth review's hang: the due date was edited, and what should have sent it
    // returned at once. It looped forever; now one round that changes nothing ends the wait.
    const { saver, send } = saverWith("2027-02-09");
    saver.input("partial");
    const flush = vi.fn(async () => {});
    await expect(settle([saver], flush, () => false, never)).resolves.toBe("stalled");
    expect(flush).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("ends 'stalled' for a field given up, then typed in", async () => {
    const { saver, send } = saverWith("x");
    saver.drop();
    saver.input("y");
    await expect(settle([saver], () => saver.save(), () => false, never)).resolves.toBe("stalled");
    expect(send).not.toHaveBeenCalled();
  });

  it("ends 'saved' once the board has everything, going round again for what was typed during a save", async () => {
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    const send = vi.fn(async () => {
      if (send.mock.calls.length === 1) await first;
      return { ok: true } as const;
    });
    const saver = new FieldSaver("a", { send });
    saver.input("b");
    void saver.save();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    saver.input("c");
    const done = settle([saver], () => saver.save(), () => false, never);
    release();
    await expect(done).resolves.toBe("saved");
    expect(send.mock.calls).toEqual([["b", "a"], ["c", "b"]]);
  });

  it("ends 'stuck' on a refusal, a conflict, a field not sendable as typed, or when told to stop", async () => {
    const refused = saverWith("a", () => ({ refused: "no" })).saver;
    refused.input("b");
    await expect(settle([refused], () => refused.save(), () => false, never)).resolves.toBe("stuck");
    const conflict = saverWith("a", () => ({ conflict: "z", revision: 1 })).saver;
    conflict.input("b");
    await expect(settle([conflict], () => conflict.save(), () => false, never)).resolves.toBe("stuck");
    const invalid = new FieldSaver("2027-02-09", { send: vi.fn(), prepare: (typed) => (typed === "partial" ? { invalid: "not a date" } : { value: typed }) });
    invalid.input("partial");
    await expect(settle([invalid], () => invalid.save(), () => false, never)).resolves.toBe("stuck");
    const told = saverWith("a").saver;
    told.input("b");
    await expect(settle([told], () => told.save(), () => true, never)).resolves.toBe("stuck");
  });
});
