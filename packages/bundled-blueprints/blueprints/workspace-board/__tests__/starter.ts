/** The ids a new board gives its starter states and labels (lib/model.ts `starterMeta`). */
export const S = { backlog: "state-1", todo: "state-2", doing: "state-3", review: "state-4", done: "state-5" } as const;
export const L = { bug: "label-1", feature: "label-2", chore: "label-3" } as const;
