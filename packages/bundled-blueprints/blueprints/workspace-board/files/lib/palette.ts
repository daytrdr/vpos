// The colours a label may take, and the charts' colours, each stepped for the light and the dark
// theme. A label stores the colour's name, never a CSS value, so the server can validate it and
// each viewer draws it for their own theme. Chart colours are the dataviz reference palette's
// categorical slots, in its validated order.

import type { Category, LabelColor } from "./protocol.ts";

/** How a label chip is drawn: a tinted background, a text colour that reads on it, and a dot. */
interface ChipColors {
  bg: string;
  fg: string;
  dot: string;
}

/** Every label colour, in the order the picker offers them. */
export const LABEL_COLORS: readonly { id: LabelColor; name: string; light: ChipColors; dark: ChipColors }[] = [
  { id: "gray", name: "Gray", light: { bg: "#ececef", fg: "#3f3f46", dot: "#8b8b94" }, dark: { bg: "#34343a", fg: "#d9d9de", dot: "#9d9da6" } },
  { id: "red", name: "Red", light: { bg: "#fde4e3", fg: "#a1261f", dot: "#e5484d" }, dark: { bg: "#4a2224", fg: "#ffb4ae", dot: "#f2555a" } },
  { id: "orange", name: "Orange", light: { bg: "#fde8da", fg: "#9a3f0c", dot: "#f47230" }, dark: { bg: "#4a2a19", fg: "#ffc29e", dot: "#f47e3c" } },
  { id: "amber", name: "Amber", light: { bg: "#fbf0c9", fg: "#7a5200", dot: "#e0a100" }, dark: { bg: "#433518", fg: "#f5d27a", dot: "#e8b030" } },
  { id: "green", name: "Green", light: { bg: "#dcf3e2", fg: "#16653a", dot: "#2f9e66" }, dark: { bg: "#1d3a28", fg: "#9de0b5", dot: "#4cbf85" } },
  { id: "teal", name: "Teal", light: { bg: "#d6f2ef", fg: "#0f5f58", dot: "#14a196" }, dark: { bg: "#183a38", fg: "#8fdcd3", dot: "#2ab8ac" } },
  { id: "blue", name: "Blue", light: { bg: "#dde9fc", fg: "#1c4f9c", dot: "#257de0" }, dark: { bg: "#1e3150", fg: "#a9c9f8", dot: "#4b95ee" } },
  { id: "indigo", name: "Indigo", light: { bg: "#e5e5fc", fg: "#3a35a0", dot: "#5b55e0" }, dark: { bg: "#2a2a52", fg: "#c0bdf8", dot: "#7c77ee" } },
  { id: "purple", name: "Purple", light: { bg: "#efe3fb", fg: "#6a2b9c", dot: "#9b50d6" }, dark: { bg: "#3a2550", fg: "#dbb7f6", dot: "#b07ae6" } },
  { id: "pink", name: "Pink", light: { bg: "#fce3ef", fg: "#9c2160", dot: "#e2559a" }, dark: { bg: "#4a2136", fg: "#f8b3d4", dot: "#ec6aa8" } },
];

/** Whether `value` names a label colour. */
export function isLabelColor(value: unknown): value is LabelColor {
  return typeof value === "string" && LABEL_COLORS.some((color) => color.id === value);
}

/** The CSS custom properties for every label colour in one theme: `--lbl-<id>-bg`, `-fg`, `-dot`. */
export function labelColorVars(theme: "light" | "dark"): string {
  return LABEL_COLORS.map((color) => {
    const c = color[theme];
    return `--lbl-${color.id}-bg:${c.bg};--lbl-${color.id}-fg:${c.fg};--lbl-${color.id}-dot:${c.dot};`;
  }).join("");
}

/** The reference palette's categorical slots, in order (light, dark). */
export const SERIES: readonly { light: string; dark: string }[] = [
  { light: "#257de0", dark: "#338ced" },
  { light: "#f47230", dark: "#e76624" },
  { light: "#00b894", dark: "#00a888" },
  { light: "#f2a600", dark: "#d28e05" },
  { light: "#ee7fac", dark: "#e24d8b" },
  { light: "#008a17", dark: "#0aac23" },
  { light: "#6a4ce2", dark: "#9887ef" },
  { light: "#ec4647", dark: "#eb6263" },
];

/** The CSS custom properties `--s1` … `--s8` for one theme. */
export function seriesVars(theme: "light" | "dark"): string {
  return SERIES.map((slot, index) => `--s${index + 1}:${slot[theme]};`).join("");
}

/** How the three categories are named in the interface. */
export const CATEGORY_NAMES: Record<Category, string> = {
  todo: "Not started",
  doing: "In progress",
  done: "Done",
};
