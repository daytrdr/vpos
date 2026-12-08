// The Reports view's charts, drawn as inline SVG with no dependency. Each is a <figure> with a
// title, a line saying what it measures, the plot (or an empty state), a legend when it shows more
// than one series, a tooltip on hover or keyboard focus of every mark, and a table of its numbers.
// Colours are the palette's series slots (lib/palette.ts) in their fixed order, each stepped for
// the theme; identity never rests on colour alone (legends, direct labels, shapes, the table).

import { el } from "@gadgets/bundled-blueprints/libraries/ui/client";

/** The plot's coordinate width; the SVG scales to its container. */
export const PLOT_W = 600;

/** `text` safe inside SVG markup, as text or an attribute value. */
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

/** A rounded axis maximum at or above `max`, and the ticks up to it: steps of 1, 2 or 5 times a power of ten. */
export function niceScale(max: number, ticks = 4): { max: number; ticks: number[] } {
  if (!(max > 0)) return { max: 1, ticks: [0, 1] };
  const raw = max / ticks;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((each) => each * power).find((each) => each >= raw)!;
  const top = Math.ceil(max / step - 1e-9) * step;
  const out: number[] = [];
  for (let at = 0; at <= top + step / 2; at += step) out.push(Math.round(at * 1e6) / 1e6);
  return { max: top, ticks: out };
}

/** A whole-number axis: never a tick at 0.5 cards. */
export function countScale(max: number): { max: number; ticks: number[] } {
  const scale = niceScale(Math.max(1, max), Math.min(4, Math.max(1, max)));
  if (scale.ticks.every(Number.isInteger)) return scale;
  const top = Math.max(1, Math.ceil(max));
  const step = Math.max(1, Math.ceil(top / 4));
  const ticks: number[] = [];
  for (let at = 0; at < top + step; at += step) ticks.push(at);
  return { max: ticks[ticks.length - 1], ticks };
}

/** A number as an axis tick prints it. */
export function tickLabel(value: number): string {
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  return Number.isInteger(value) ? value.toLocaleString() : value.toFixed(1);
}

/** One key of a legend: how the series is drawn, and its name. */
export interface LegendKey {
  name: string;
  color: string;
  shape?: "box" | "line" | "hollow" | "dot";
}

/** What a chart figure is assembled from. */
export interface ChartSpec {
  title: string;
  /** What the chart measures, in a sentence. */
  sub: string;
  /** The SVG markup of the plot, or `null` for the empty state. */
  svg: string | null;
  /** Shown instead of the plot when there is nothing to draw. */
  empty: string;
  legend?: LegendKey[];
  table: { head: string[]; rows: (string | number)[][] };
  wide?: boolean;
}

/** The chart as a figure, wired for its tooltips. */
export function chartFigure(spec: ChartSpec): HTMLElement {
  const tip = el("div", { class: "tip", role: "tooltip", hidden: true });
  const plot = el("div", { class: "plot" });
  if (spec.svg === null) plot.append(el("div", { class: "chart-empty" }, [spec.empty]));
  else plot.innerHTML = spec.svg;
  const figure = el("figure", { class: `chart${spec.wide ? " wide" : ""}` }, [
    el("h3", {}, [spec.title]),
    el("p", { class: "sub" }, [spec.sub]),
    spec.legend && spec.legend.length > 1 && spec.svg !== null
      ? el("div", { class: "legend" }, spec.legend.map((key) => el("span", {}, [
        el("i", {
          class: key.shape === "line" ? "line" : key.shape === "hollow" ? "hollow" : "",
          style: { background: key.color, ...(key.shape === "dot" && { borderRadius: "50%" }) },
        }),
        key.name,
      ])))
      : null,
    plot,
    tip,
    spec.table.rows.length
      ? el("details", { "data-keep": `numbers:${spec.title}` }, [
        el("summary", { "data-keep": `numbers-summary:${spec.title}` }, ["Show the numbers"]),
        el("table", {}, [
          el("thead", {}, [el("tr", {}, spec.table.head.map((head) => el("th", { scope: "col" }, [head])))]),
          el("tbody", {}, spec.table.rows.map((row) => el("tr", {}, row.map((cell) => el("td", {}, [String(cell)]))))),
        ]),
      ])
      : null,
  ]);
  const show = (target: Element | null) => {
    const mark = target?.closest<SVGElement>("[data-tip]");
    if (!mark || !figure.contains(mark)) {
      tip.hidden = true;
      return;
    }
    tip.textContent = mark.getAttribute("data-tip");
    tip.hidden = false;
    const box = mark.getBoundingClientRect();
    const frame = figure.getBoundingClientRect();
    const width = tip.offsetWidth;
    const left = Math.max(4, Math.min(box.left - frame.left + box.width / 2 - width / 2, frame.width - width - 4));
    const top = box.top - frame.top - tip.offsetHeight - 8;
    Object.assign(tip.style, { left: `${left}px`, top: `${top < 0 ? box.bottom - frame.top + 8 : top}px` });
  };
  figure.addEventListener("pointerover", (event) => show(event.target as Element));
  figure.addEventListener("pointerleave", () => (tip.hidden = true));
  figure.addEventListener("focusin", (event) => show(event.target as Element));
  figure.addEventListener("focusout", () => (tip.hidden = true));
  return figure;
}

/**
 * A focusable group whose tooltip is `tip`, and whose accessible name is the same text. `key` names
 * what it shows (`cycle:card-3`, `throughput:2026-03-02`), unique in the view, so that focus finds
 * it again when the view is redrawn (see `keeping`).
 */
export function tipped(key: string, tip: string, inner: string): string {
  const text = esc(tip);
  return `<g tabindex="0" role="img" aria-label="${text.replace(/\n/g, ", ")}" data-tip="${text}" data-keep="${esc(key)}">${inner}</g>`;
}

/** A bar growing up from `baseY` to `topY`, 4px-rounded at its data end and square at the baseline. */
export function columnPath(x: number, width: number, topY: number, baseY: number): string {
  const height = baseY - topY;
  if (height <= 0) return "";
  const r = Math.min(4, width / 2, height);
  return `M${x},${baseY}V${topY + r}Q${x},${topY} ${x + r},${topY}H${x + width - r}Q${x + width},${topY} ${x + width},${topY + r}V${baseY}Z`;
}

/** A bar growing right from `baseX` to `endX`, rounded at its data end. */
export function rowPath(y: number, height: number, baseX: number, endX: number): string {
  const width = endX - baseX;
  if (width <= 0) return "";
  const r = Math.min(4, height / 2, width);
  return `M${baseX},${y}H${endX - r}Q${endX},${y} ${endX},${y + r}V${y + height - r}Q${endX},${y + height} ${endX - r},${y + height}H${baseX}Z`;
}

/** Horizontal gridlines and their tick labels, for a value axis from `top` (max) to `base` (0). */
export function valueGrid(ticks: number[], max: number, left: number, right: number, top: number, base: number, unit = ""): string {
  return ticks.map((tick) => {
    const y = base - (tick / max) * (base - top);
    return `<line class="${tick === 0 ? "axis" : "grid"}" x1="${left}" x2="${right}" y1="${y}" y2="${y}"/><text x="${left - 6}" y="${y + 4}" text-anchor="end">${esc(tickLabel(tick) + unit)}</text>`;
  }).join("");
}

/** Which of `count` category labels to print so that at most `room` show, evenly spaced, always the last. */
export function labelEvery(count: number, room: number): (index: number) => boolean {
  const step = Math.max(1, Math.ceil(count / room));
  return (index) => (count - 1 - index) % step === 0;
}
