// The Reports view: the flow metrics of the board for a range of days (and optionally one label),
// computed in this browser from the cards' recorded history (lib/metrics.ts) in the viewer's own
// time zone, and drawn as stat tiles and inline SVG charts (lib/charts.ts).

import { el } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type App, keeping } from "./app.ts";
import { PLOT_W, chartFigure, columnPath, countScale, esc, labelEvery, niceScale, rowPath, tickLabel, tipped, valueGrid } from "./charts.ts";
import { DAY_MS, RANGES, computeMetrics, formatDuration } from "./metrics.ts";
import { stateName } from "./model.ts";
import type { Bucket, Metrics } from "./protocol.ts";

/** The Reports view: its element, and `render` to recompute and redraw. */
export interface ReportsView {
  root: HTMLElement;
  render(): void;
}

const H = 220;
const LEFT = 40;
const RIGHT = PLOT_W - 14;
const TOP = 14;
const BASE = H - 26;
/** The plot width of a chart that spans both columns, so its text is drawn at the size of the others'. */
const WIDE_W = PLOT_W * 2;

// The median and 85th-percentile lines across a plot. When the two lie too close for two labels
// (equal, often, with few cards), one label names both.
function percentileLines(p50: number | null, p85: number | null, yOf: (ms: number) => number, label: (name: string, ms: number) => string): string {
  const lines = ([["50%", p50], ["85%", p85]] as const).flatMap(([name, ms]) => (ms === null ? [] : [{ name, ms, y: yOf(ms) }]));
  const line = (y: number) => `<line class="ref" x1="${LEFT}" x2="${RIGHT}" y1="${y}" y2="${y}"/>`;
  const text = (y: number, words: string) => `<text class="ink halo" x="${RIGHT}" y="${y - 5}" text-anchor="end">${esc(words)}</text>`;
  if (lines.length === 2 && Math.abs(lines[0].y - lines[1].y) < 14) {
    const top = Math.min(lines[0].y, lines[1].y);
    return line(lines[0].y) + line(lines[1].y) + text(top, lines.map((each) => label(each.name, each.ms)).join(" · "));
  }
  return lines.map((each) => line(each.y) + text(each.y, label(each.name, each.ms))).join("");
}

const series = (slot: number) => (slot <= 8 ? `var(--s${slot})` : "var(--faint)");

/** The viewer's own time zone, as Intl names it. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function dayLabel(day: string, withYear = false): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC", ...(withYear && { year: "numeric" }) });
}

function bucketName(bucket: Bucket, kind: "day" | "week"): string {
  return kind === "day" ? dayLabel(bucket.day, true) : `Week of ${dayLabel(bucket.day, true)}`;
}

/**
 * An axis for durations up to `maxMs`, in the unit that suits them: minutes under an hour, hours
 * under a day, else days; at least one of the unit tall. `of` gives a duration in the axis's unit.
 */
function durationAxis(maxMs: number): { scale: { max: number; ticks: number[] }; unit: string; of: (ms: number) => number } {
  const [size, unit] = maxMs < 3_600_000 ? [60_000, " min"] : maxMs < DAY_MS ? [3_600_000, " h"] : [DAY_MS, " d"];
  const of = (ms: number) => ms / size;
  return { scale: niceScale(Math.max(1, of(maxMs))), unit, of };
}

export function createReportsView(app: App): ReportsView {
  let range: number | null = 30;
  let label: string | null = null;
  // Said under the controls when a filter was let go because what it named is gone.
  let dropped: string | null = null;
  const controls = el("div", { class: "report-controls" });
  const tiles = el("div", { class: "tiles" });
  const charts = el("div", { class: "charts" });
  const definitions = el("details", { class: "chart wide", style: { marginTop: "12px" } }, [
    el("summary", {}, ["How these are measured"]),
    el("ul", { style: { margin: "8px 0 0", paddingLeft: "18px", lineHeight: "1.6", color: "var(--text-2)" } }, [
      el("li", {}, ["Shipped: cards that reached a state counted as Done during the range and are still done. A card moved back out of Done no longer counts; shipped again, the later time counts. Archived cards still count; deleted cards do not."]),
      el("li", {}, ["Lead time: from when a card was created to when it shipped."]),
      el("li", {}, ["Cycle time: from when a card first entered a state counted as In progress to when it shipped. Cards that went straight to Done have no cycle time and are left out of it."]),
      el("li", {}, ["Median and 85th percentile: half, and 85%, of the cards shipped in the range took that long or less (nearest rank)."]),
      el("li", {}, ["Times are when the board recorded each move. Days are your local days; ranges end today."]),
      el("li", {}, ["A state's meaning (Not started, In progress, Done) is recorded with each move, so changing it later does not rewrite the past."]),
      el("li", {}, ["A card keeps its last 100 moves. Past that, it keeps the total time it spent in each state, so lead time, cycle time and time in each state stay exact; what is lost is where it was at each moment before its oldest kept move, so the cumulative flow leaves the card out before then."]),
    ]),
  ]);
  const inner = el("div", { class: "reports-inner" }, [controls, tiles, charts, definitions]);
  const root = el("div", { class: "reports", role: "region", "aria-label": "Reports" }, [inner]);

  function drawControls(): void {
    const seg = el("div", { class: "seg", role: "group", "aria-label": "Range" }, RANGES.map((each) =>
      el("button", { type: "button", "aria-pressed": String(each === range), onclick: () => { range = each; render(); } }, [each === null ? "All time" : `${each} days`])));
    const labels = el("select", { class: "field", "aria-label": "Only cards with label" });
    labels.append(el("option", { value: "" }, ["All labels"]));
    for (const each of app.state.meta.labels) labels.append(el("option", { value: each.id, selected: each.id === label }, [each.name]));
    labels.addEventListener("change", () => {
      label = labels.value || null;
      dropped = null;
      render();
    });
    controls.replaceChildren(seg, labels, el("span", { class: "note" }, [`Days in ${localTimeZone()}`]), ...(dropped ? [el("span", { class: "note", role: "status" }, [dropped])] : []));
  }

  // Every filter the reports have, checked against the board as it is now, before anything is
  // computed or drawn from them: a filter naming something since deleted is let go.
  function resolveFilters(): void {
    if (!RANGES.includes(range)) range = 30;
    if (label !== null && !app.state.meta.labels.some((each) => each.id === label)) {
      label = null;
      dropped = "The label chosen was deleted: showing all labels.";
    }
  }

  // Drawn anew on every change, keeping open the tables that were open and focus where it was.
  function render(): void {
    keeping(inner, draw);
  }

  function draw(): void {
    resolveFilters();
    const metrics = computeMetrics({ meta: app.state.meta, cards: [...app.state.cards.values()], now: Date.now(), days: range, label, timeZone: localTimeZone() });
    drawControls();
    drawTiles(metrics);
    charts.replaceChildren(
      throughput(metrics),
      createdShipped(metrics),
      cycleScatter(metrics),
      agingWip(metrics),
      cumulativeFlow(metrics),
      wip(metrics),
      timeInState(metrics),
    );
  }

  function tile(key: string, value: string, sub: string): HTMLElement {
    return el("div", { class: "tile" }, [el("div", { class: "k" }, [key]), el("div", { class: "v" }, [value]), el("div", { class: "s" }, [sub])]);
  }

  function drawTiles(m: Metrics): void {
    const span = m.range.days === null ? "all time" : `in the last ${m.range.days} days`;
    const doing = m.wip.filter((each) => each.category === "doing");
    const inProgress = doing.reduce((sum, each) => sum + each.count, 0);
    const over = m.wip.filter((each) => each.over).length;
    tiles.replaceChildren(
      tile("Shipped", m.shipped.count.toLocaleString(), `cards reached Done ${span}`),
      tile("Lead time, median", formatDuration(m.leadTime.p50), m.leadTime.count ? `85% within ${formatDuration(m.leadTime.p85)} · created to shipped` : "created to shipped · nothing shipped yet"),
      tile("Cycle time, median", formatDuration(m.cycleTime.p50), (m.cycleTime.count ? `85% within ${formatDuration(m.cycleTime.p85)} · started to shipped` : "started to shipped · none yet") + (m.cycleTime.skipped ? ` · ${m.cycleTime.skipped} never in progress` : "")),
      tile("In progress now", inProgress.toLocaleString(), over ? `${over} column${over === 1 ? "" : "s"} over the WIP limit` : doing.length ? "within WIP limits" : "no state counts as In progress"),
      tile("Created", m.created.toLocaleString(), `${span} · ${m.shipped.count >= m.created ? "shipped as many or more" : `${(m.created - m.shipped.count).toLocaleString()} more than shipped`}`),
    );
  }

  /* ── Time series ──────────────────────────────────────────────────────── */

  function throughput(m: Metrics): HTMLElement {
    const n = m.buckets.length;
    const max = Math.max(0, ...m.buckets.map((b) => b.shipped));
    const scale = countScale(max);
    const slot = (RIGHT - LEFT) / n;
    const bar = Math.max(2, Math.min(24, slot * 0.7));
    const show = labelEvery(n, 7);
    const marks = m.buckets.map((b, i) => {
      const x = LEFT + i * slot;
      const top = BASE - (b.shipped / scale.max) * (BASE - TOP);
      return tipped(`throughput:${b.day}`, `${bucketName(b, m.range.bucket)}\n${b.shipped} shipped`,
        `<rect class="hit" x="${x}" y="${TOP}" width="${slot}" height="${BASE - TOP}"/>` +
        `<path class="mark" d="${columnPath(x + (slot - bar) / 2, bar, top, BASE)}" style="fill:var(--s1)"/>` +
        (b.shipped && n <= 14 ? `<text class="ink" x="${x + slot / 2}" y="${top - 4}" text-anchor="middle">${b.shipped}</text>` : "")) +
        (show(i) ? `<text x="${x + slot / 2}" y="${H - 8}" text-anchor="middle">${esc(dayLabel(b.day))}</text>` : "");
    }).join("");
    return chartFigure({
      title: "Throughput",
      sub: `Cards shipped per ${m.range.bucket}.`,
      svg: max ? svg(valueGrid(scale.ticks, scale.max, LEFT, RIGHT, TOP, BASE) + marks) : null,
      empty: "Nothing shipped in this range yet. A card counts as shipped when it reaches a state counted as Done.",
      table: { head: [m.range.bucket === "day" ? "Day" : "Week of", "Shipped"], rows: m.buckets.map((b) => [b.day, b.shipped]) },
    });
  }

  function createdShipped(m: Metrics): HTMLElement {
    const n = m.buckets.length;
    const max = Math.max(0, ...m.buckets.flatMap((b) => [b.created, b.shipped]));
    const scale = countScale(max);
    const slot = (RIGHT - LEFT) / n;
    const bar = Math.max(1.5, Math.min(12, slot * 0.34));
    const show = labelEvery(n, 7);
    const marks = m.buckets.map((b, i) => {
      const x = LEFT + i * slot;
      const mid = x + slot / 2;
      const y = (value: number) => BASE - (value / scale.max) * (BASE - TOP);
      const created = columnPath(mid - bar - 1, bar, y(b.created), BASE);
      const shipped = columnPath(mid + 1, bar, y(b.shipped), BASE);
      return tipped(`created:${b.day}`, `${bucketName(b, m.range.bucket)}\n${b.created} created · ${b.shipped} shipped`,
        `<rect class="hit" x="${x}" y="${TOP}" width="${slot}" height="${BASE - TOP}"/>` +
        (created ? `<path class="mark" d="${created}" style="fill:var(--bg);stroke:var(--s2);stroke-width:1.5"/>` : "") +
        (shipped ? `<path class="mark" d="${shipped}" style="fill:var(--s1)"/>` : "")) +
        (show(i) ? `<text x="${mid}" y="${H - 8}" text-anchor="middle">${esc(dayLabel(b.day))}</text>` : "");
    }).join("");
    return chartFigure({
      title: "Created and shipped",
      sub: `Cards created and cards shipped per ${m.range.bucket}. More created than shipped means the queue is growing.`,
      svg: max ? svg(valueGrid(scale.ticks, scale.max, LEFT, RIGHT, TOP, BASE) + marks) : null,
      empty: "No card was created or shipped in this range.",
      legend: [{ name: "Created", color: "var(--s2)", shape: "hollow" }, { name: "Shipped", color: "var(--s1)" }],
      table: { head: [m.range.bucket === "day" ? "Day" : "Week of", "Created", "Shipped"], rows: m.buckets.map((b) => [b.day, b.created, b.shipped]) },
    });
  }

  function cycleScatter(m: Metrics): HTMLElement {
    const points = m.shipped.cards.filter((card) => card.cycleMs !== null);
    const p50 = m.cycleTime.p50;
    const p85 = m.cycleTime.p85;
    const { scale, unit, of } = durationAxis(Math.max(...points.map((p) => p.cycleMs!), p85 ?? 0) * 1.05);
    const span = Math.max(1, m.range.end - m.range.start);
    const xOf = (time: number) => LEFT + 6 + ((time - m.range.start) / span) * (RIGHT - LEFT - 12);
    const yOf = (value: number) => BASE - (value / scale.max) * (BASE - TOP);
    const ticks = [0, 1, 2, 3].map((i) => m.range.start + (span * i) / 3);
    const xAxis = ticks.map((time, i) => `<text x="${xOf(time)}" y="${H - 8}" text-anchor="${i === 0 ? "start" : i === 3 ? "end" : "middle"}">${esc(new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</text>`).join("");
    const dots = points.map((p) => tipped(`cycle:${p.id}`, `${p.title}\nCycle time ${formatDuration(p.cycleMs)} · shipped ${new Date(p.shippedAt).toLocaleDateString()}`,
      `<circle class="hit" cx="${xOf(p.shippedAt)}" cy="${yOf(of(p.cycleMs!))}" r="9"/><circle class="mark" cx="${xOf(p.shippedAt)}" cy="${yOf(of(p.cycleMs!))}" r="4.5" style="fill:var(--s1);stroke:var(--bg);stroke-width:2"/>`)).join("");
    return chartFigure({
      title: "Cycle time",
      sub: `Each dot is a card shipped in the range: how long from first In progress to Done. The lines mark the median and the 85th percentile.${m.cycleTime.skipped ? ` ${m.cycleTime.skipped} shipped card${m.cycleTime.skipped === 1 ? " was" : "s were"} never in progress and ${m.cycleTime.skipped === 1 ? "is" : "are"} not shown.` : ""}`,
      svg: points.length ? svg(valueGrid(scale.ticks, scale.max, LEFT, RIGHT, TOP, BASE, unit) + xAxis + percentileLines(p50, p85, (ms) => yOf(of(ms)), (name, ms) => `${name} ${formatDuration(ms)}`) + dots) : null,
      empty: "No card that was in progress has shipped in this range.",
      table: { head: ["Card", "Shipped", "Cycle time", "Lead time"], rows: points.map((p) => [p.title, new Date(p.shippedAt).toLocaleDateString(), formatDuration(p.cycleMs), formatDuration(p.leadMs)]) },
    });
  }

  function agingWip(m: Metrics): HTMLElement {
    const columns = app.state.meta.states.filter((state) => state.category === "doing");
    const p50 = m.cycleTime.p50;
    const p85 = m.cycleTime.p85;
    const { scale, unit, of } = durationAxis(Math.max(...m.aging.map((a) => a.ageMs), p85 ?? 0) * 1.05);
    const slot = (RIGHT - LEFT) / Math.max(1, columns.length);
    const yOf = (value: number) => BASE - (value / scale.max) * (BASE - TOP);
    const marks = columns.map((state, c) => {
      const mid = LEFT + c * slot + slot / 2;
      const here = m.aging.filter((a) => a.state === state.id);
      const dots = here.map((a, i) => {
        const x = mid + ((i % 7) - 3) * Math.min(9, slot / 9);
        const y = yOf(of(a.ageMs));
        return tipped(`aging:${a.id}`, `${a.title}\nIn progress for ${formatDuration(a.ageMs)} · now in ${state.name}`,
          `<circle class="hit" cx="${x}" cy="${y}" r="8"/><circle class="mark" cx="${x}" cy="${y}" r="4.5" style="fill:var(--s1);stroke:var(--bg);stroke-width:2"/>`);
      }).join("");
      return `<line class="grid" x1="${LEFT + c * slot}" x2="${LEFT + c * slot}" y1="${TOP}" y2="${BASE}"/><text x="${mid}" y="${H - 8}" text-anchor="middle">${esc(state.name.length > 18 ? state.name.slice(0, 17) + "…" : state.name)}</text>${dots}`;
    }).join("");
    return chartFigure({
      title: "Aging work in progress",
      sub: "Each dot is a card in progress now, by its column: how long since it first started. Above the 85% line, a card is older than most cards ever get.",
      svg: columns.length && m.aging.length ? svg(valueGrid(scale.ticks, scale.max, LEFT, RIGHT, TOP, BASE, unit) + percentileLines(p50, p85, (ms) => yOf(of(ms)), (name, ms) => `${name} of cards shipped within ${formatDuration(ms)}`) + marks) : null,
      empty: columns.length ? "Nothing is in progress right now." : "No state counts as In progress. Set one in its column menu.",
      table: { head: ["Card", "State", "In progress for"], rows: m.aging.map((a) => [a.title, stateName(app.state.meta, a.state), formatDuration(a.ageMs)]) },
    });
  }

  function cumulativeFlow(m: Metrics): HTMLElement {
    const { ends, bands } = m.flow;
    const right = WIDE_W - 14;
    const n = ends.length;
    const totals = ends.map((_, i) => bands.reduce((sum, band) => sum + band.counts[i], 0));
    const scale = countScale(Math.max(0, ...totals));
    const xOf = (i: number) => (n === 1 ? LEFT : LEFT + (i / (n - 1)) * (right - LEFT));
    const yOf = (value: number) => BASE - (value / scale.max) * (BASE - TOP);
    // Stacked from the last column at the bottom up to the first, as cards flow downwards.
    const stack = [...bands.keys()].reverse();
    const lower = ends.map(() => 0);
    const xs = n === 1 ? [LEFT, right] : ends.map((_, i) => xOf(i));
    const widen = (values: number[]) => (n === 1 ? [values[0], values[0]] : values);
    const areas = stack.map((b) => {
      const band = bands[b];
      const upper = lower.map((value, i) => value + band.counts[i]);
      const top = widen(upper).map((value, i) => `${xs[i]},${yOf(value)}`);
      const bottom = widen(lower).map((value, i) => `${xs[i]},${yOf(value)}`).reverse();
      for (let i = 0; i < n; i++) lower[i] = upper[i];
      return `<path d="M${top.join("L")}L${bottom.join("L")}Z" style="fill:${series(b + 1)};stroke:var(--bg);stroke-width:1.5"/>`;
    }).join("");
    const show = labelEvery(n, 7);
    const step = n === 1 ? right - LEFT : (right - LEFT) / (n - 1);
    const hovers = ends.map((end, i) => {
      const lines = bands.map((band) => `${band.name}: ${band.counts[i]}`).join("\n");
      const day = new Date(end).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
      const x = n === 1 ? LEFT : Math.max(LEFT, xOf(i) - step / 2);
      return tipped(`flow:${m.buckets[i].day}`, `${m.range.bucket === "day" ? day : `Week to ${day}`}\n${lines}`, `<rect class="hit" x="${x}" y="${TOP}" width="${n === 1 ? right - LEFT : step}" height="${BASE - TOP}"/>`) +
        (show(i) ? `<text x="${n === 1 ? (LEFT + right) / 2 : xOf(i)}" y="${H - 8}" text-anchor="${n > 1 && i === n - 1 ? "end" : n > 1 && i === 0 ? "start" : "middle"}">${esc(new Date(end).toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</text>` : "");
    }).join("");
    return chartFigure({
      title: "Cumulative flow",
      sub: `How many cards were in each ${m.flow.byCategory ? "kind of state (the board has too many states to tell apart)" : "state"} at the end of each ${m.range.bucket}. A widening band is work piling up there.`,
      svg: Math.max(0, ...totals) ? svg(valueGrid(scale.ticks, scale.max, LEFT, right, TOP, BASE) + areas + hovers, H, WIDE_W) : null,
      empty: "No cards were on the board in this range.",
      legend: bands.map((band, b) => ({ name: band.name, color: series(b + 1) })),
      table: { head: ["End of", ...bands.map((band) => band.name)], rows: ends.map((end, i) => [new Date(end).toLocaleDateString(), ...bands.map((band) => band.counts[i])]) },
      wide: true,
    });
  }

  /* ── By state ─────────────────────────────────────────────────────────── */

  function wip(m: Metrics): HTMLElement {
    const rows = m.wip;
    const rowH = 26;
    const labelW = 128;
    const height = TOP + rows.length * rowH + 22;
    const max = Math.max(1, ...rows.map((row) => Math.max(row.count, row.limit ?? 0)));
    const scale = countScale(max);
    const right = RIGHT - 70;
    const xOf = (value: number) => labelW + (value / scale.max) * (right - labelW);
    const filtered = m.range.label !== null;
    const marks = rows.map((row, r) => {
      const y = TOP + r * rowH;
      const bar = rowPath(y + 5, rowH - 10, labelW, xOf(row.count));
      const limit = row.limit === null ? "" : `<line class="limit" x1="${xOf(row.limit)}" x2="${xOf(row.limit)}" y1="${y + 1}" y2="${y + rowH - 1}"/>`;
      const tip = `${row.name}\n${row.count} card${row.count === 1 ? "" : "s"}${filtered ? ` with the label, ${row.total} in all` : ""}${row.limit === null ? " · no limit" : ` · limit ${row.limit}`}${row.over ? " · over the limit" : ""}`;
      return tipped(`wip:${row.id}`, tip,
        `<rect class="hit" x="0" y="${y}" width="${PLOT_W}" height="${rowH}"/>` +
        `<text class="ink" x="${labelW - 8}" y="${y + rowH / 2 + 4}" text-anchor="end">${esc(row.name.length > 18 ? row.name.slice(0, 17) + "…" : row.name)}</text>` +
        (bar ? `<path class="mark" d="${bar}" style="fill:${row.over ? "var(--bad)" : row.category === "done" ? "var(--s6)" : "var(--s1)"}"/>` : "") +
        limit +
        `<text class="ink" x="${Math.max(xOf(row.count), row.limit === null ? 0 : xOf(row.limit)) + 6}" y="${y + rowH / 2 + 4}">${row.count}${row.over ? " ⚠ over limit" : ""}</text>`);
    }).join("");
    const axis = scale.ticks.map((tick) => `<line class="${tick === 0 ? "axis" : "grid"}" x1="${xOf(tick)}" x2="${xOf(tick)}" y1="${TOP - 4}" y2="${height - 20}"/><text x="${xOf(tick)}" y="${height - 6}" text-anchor="middle">${tickLabel(tick)}</text>`).join("");
    return chartFigure({
      title: "Work in progress by state",
      sub: `Cards in each column now${filtered ? " with the label" : ""}. A dark tick marks a column's WIP limit, which counts every card in it.`,
      svg: rows.length ? svg(axis + marks, height) : null,
      empty: "The board has no states.",
      legend: [{ name: "Not over the limit", color: "var(--s1)" }, { name: "Done columns", color: "var(--s6)" }, { name: "Over the limit (⚠)", color: "var(--bad)" }, { name: "WIP limit", color: "var(--text)", shape: "line" }],
      table: { head: ["State", "Cards", ...(filtered ? ["In all"] : []), "Limit"], rows: rows.map((row) => [row.name, row.count, ...(filtered ? [row.total] : []), row.limit === null ? "—" : `${row.limit}${row.over ? " (over)" : ""}`]) },
    });
  }

  function timeInState(m: Metrics): HTMLElement {
    const rows = m.timeInState;
    const rowH = 26;
    const labelW = 128;
    const height = TOP + rows.length * rowH + 22;
    const { scale, unit, of } = durationAxis(Math.max(0, ...rows.map((row) => row.meanMs)));
    const right = RIGHT - 56;
    const xOf = (value: number) => labelW + (value / scale.max) * (right - labelW);
    const marks = rows.map((row, r) => {
      const y = TOP + r * rowH;
      const end = xOf(of(row.meanMs));
      const bar = rowPath(y + 5, rowH - 10, labelW, Math.max(labelW + 1, end));
      return tipped(`time:${row.id}`, `${row.name}\n${formatDuration(row.meanMs)} on average, over ${row.cards} card${row.cards === 1 ? "" : "s"}`,
        `<rect class="hit" x="0" y="${y}" width="${PLOT_W}" height="${rowH}"/>` +
        `<text class="ink" x="${labelW - 8}" y="${y + rowH / 2 + 4}" text-anchor="end">${esc(row.name.length > 18 ? row.name.slice(0, 17) + "…" : row.name)}</text>` +
        `<path class="mark" d="${bar}" style="fill:var(--s1)"/>` +
        `<text class="ink" x="${Math.max(labelW + 1, end) + 6}" y="${y + rowH / 2 + 4}">${esc(formatDuration(row.meanMs))}</text>`);
    }).join("");
    const axis = scale.ticks.map((tick) => `<line class="${tick === 0 ? "axis" : "grid"}" x1="${xOf(tick)}" x2="${xOf(tick)}" y1="${TOP - 4}" y2="${height - 20}"/><text x="${xOf(tick)}" y="${height - 6}" text-anchor="middle">${esc(tickLabel(tick) + unit)}</text>`).join("");
    return chartFigure({
      title: "Average time in each state",
      sub: "For cards shipped in the range: the average time a card spent in each state before it shipped, over the cards that were there.",
      svg: rows.length ? svg(axis + marks, height) : null,
      empty: "Nothing shipped in this range, so there is no time to divide up.",
      table: { head: ["State", "Average time", "Cards"], rows: rows.map((row) => [row.name, formatDuration(row.meanMs), row.cards]) },
    });
  }

  return { root, render };
}

function svg(body: string, height = H, width = PLOT_W): string {
  return `<svg viewBox="0 0 ${width} ${height}" role="group" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
}
