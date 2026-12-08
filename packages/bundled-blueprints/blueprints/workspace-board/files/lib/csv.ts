// The board's cards as CSV: one row per card, archived ones included, with the times the reports
// are computed from and each shipped card's lead and cycle time in days.

import { DAY_MS, cycleTime, leadTime } from "./metrics.ts";
import { categoryOf, columnOf, stateName } from "./model.ts";
import type { BoardMeta, Card } from "./protocol.ts";

/** The header row's columns, in order. */
export const CSV_COLUMNS = [
  "id",
  "title",
  "state",
  "category",
  "labels",
  "assignees",
  "due",
  "archived",
  "created",
  "started",
  "shipped",
  "lead_time_days",
  "cycle_time_days",
  "description",
] as const;

/**
 * A field as a spreadsheet should read it: quoted when it holds a comma, quote or line break, and
 * text that a spreadsheet would run as a formula led by a `'`, so opening the file runs nothing:
 * text starting with a tab, CR or LF, or whose first character after any white space is `=`, `+`,
 * `-`, `@` or one of their full-width forms `＝ ＋ － ＠` (which some spreadsheets read as those).
 */
export function csvField(value: string): string {
  const text = FORMULA.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const FORMULA = /^[\t\r\n]|^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/;

const iso = (time: number | null) => (time === null ? "" : new Date(time).toISOString());
const days = (ms: number | null) => (ms === null ? "" : (ms / DAY_MS).toFixed(2));

/** The whole file: a byte order mark (which Excel needs to read UTF-8), the header, then a row per card in board order. */
export function boardCsv(meta: BoardMeta, cards: readonly Card[]): string {
  const label = new Map(meta.labels.map((each) => [each.id, each.name]));
  const person = new Map(meta.people.map((each) => [each.id, each.name]));
  const rank = new Map<string, number>();
  meta.states.forEach((state, column) => columnOf(meta, state.id).forEach((id, row) => rank.set(id, column * 100_000 + row)));
  const sorted = [...cards].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || a.createdAt - b.createdAt);
  const lines = [CSV_COLUMNS.join(",")];
  for (const card of sorted) {
    lines.push([
      card.id,
      card.title,
      stateName(meta, card.state),
      // An archived card's category is what it meant when it was put away, not what its state means now.
      (card.archived ? card.history[card.history.length - 1]?.cat : undefined) ?? categoryOf(meta, card.state),
      card.labels.map((id) => label.get(id) ?? id).join("; "),
      card.assignees.map((id) => person.get(id) ?? id).join("; "),
      card.due ?? "",
      card.archived ? "yes" : "no",
      iso(card.createdAt),
      iso(card.startedAt),
      iso(card.shippedAt),
      days(leadTime(card)),
      days(cycleTime(card)),
      card.description,
    ].map(csvField).join(","));
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}
