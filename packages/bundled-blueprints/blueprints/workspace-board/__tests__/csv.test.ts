// @vitest-environment node
import { describe, expect, it } from "vitest";
import { boardCsv, csvField } from "../files/lib/csv.ts";
import { applyOps, parseOps, starterMeta } from "../files/lib/model.ts";
import type { BoardData } from "../files/lib/protocol.ts";
import { S } from "./starter.ts";

const T = Date.UTC(2026, 5, 1, 9);

describe("csvField", () => {
  it.each([
    ["=1+1"],
    ["+1"],
    ["-1"],
    ["@SUM(A1)"],
    ["\t=1"],
    ["\r=1"],
    ["\n=1"],
    ["\tplain"],
    ["\rplain"],
    ["\nplain"],
    ["  =1+1"],
    [" =1"],
    ["　+1"],
    ["＝1+1"],
    ["＋1"],
    ["－1"],
    ["＠SUM(A1)"],
    [" ＝1"],
  ])("never lets a spreadsheet run %j as a formula", (value) => {
    expect(csvField(value).replace(/^"/, "")).toMatch(/^'/);
  });

  it("leaves ordinary text alone and quotes what needs quoting", () => {
    expect(csvField("Write the plan")).toBe("Write the plan");
    expect(csvField("a, b")).toBe('"a, b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
  });
});

describe("boardCsv", () => {
  it("gives an archived card the category of its last move, not what its state means now", () => {
    let data: BoardData = { meta: starterMeta(), cards: new Map() };
    const step = (ops: unknown[]) => (data = applyOps(data, parseOps(ops), { now: T }).data);
    step([{ op: "addCard", card: { title: "Shipped and put away", state: S.done } }]);
    step([{ op: "archiveCard", id: "card-1" }]);
    step([{ op: "updateState", id: S.done, category: "todo" }]);
    const row = boardCsv(data.meta, [...data.cards.values()]).split("\r\n")[1].split(",");
    expect(row.slice(0, 4)).toEqual(["card-1", "Shipped and put away", "Done", "done"]);
    expect(row[10]).toBe(new Date(T).toISOString());
  });
});
