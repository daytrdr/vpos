// The side panel listing the workflow's runs, newest first. Picking one marks its progress on the
// canvas (see `App.viewRun`).

import { el, icon, relativeTime } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { Run } from "./protocol.ts";
import { type App, askingStep, duration, inRun } from "./app.ts";
import { UI_ICONS } from "./icons.ts";

/** The runs panel, as the editor's shell holds it. */
export interface RunsPanel {
  readonly element: HTMLElement;
  /** Redraws from the app's state. */
  render(): void;
}

const STATUS_TEXT: Record<Run["status"], string> = {
  running: "Running",
  waiting: "Waiting",
  succeeded: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** One line about a run: how it stands, when it started, how long it took. */
export function describeRun(run: Run, now = Date.now()): string {
  const parts = [STATUS_TEXT[run.status], relativeTime(run.startedAt, now)];
  if (run.finishedAt !== undefined) parts.push(`took ${duration(run.finishedAt - run.startedAt)}`);
  return parts.join(" · ");
}

export function createRunsPanel(app: App): RunsPanel {
  const list = el("div", { class: "run-list" });
  const clear = el("button", { class: "tb labeled", type: "button", text: "Clear", title: "Forget every finished run" });
  clear.addEventListener("click", async () => {
    await app.attempt(() => app.gadget.clearRuns());
  });
  const close = el("button", { class: "tb", type: "button", title: "Close", "aria-label": "Close", html: icon(UI_ICONS.close), onclick: () => app.openPanel("none") });
  const element = el("aside", { class: "panel", "aria-label": "Runs", hidden: true }, [
    el("div", { class: "panel-head" }, [el("div", { class: "panel-title", text: "Runs" }), clear, close]),
    el("div", { class: "panel-body" }, [list]),
  ]);

  function render(): void {
    const { state } = app;
    element.hidden = state.panel !== "runs";
    if (element.hidden) return;
    clear.hidden = !state.runs.some((run) => run.status !== "running" && run.status !== "waiting");
    if (!state.runs.length) {
      list.replaceChildren(el("div", { class: "empty", text: "No runs yet. Press Run to try the workflow." }));
      return;
    }
    list.replaceChildren(...state.runs.map((run) => {
      // Titled by its trigger as the workflow has it now, when that is the trigger it started
      // from; otherwise by the name that trigger had.
      const trigger = inRun(state, run, run.trigger) ? state.workflow.nodes.find((node) => node.id === run.trigger) : undefined;
      const item = el("button", { class: `run-item s-${run.status}${state.viewingRun === run.id ? " on" : ""}`, type: "button", "aria-pressed": String(state.viewingRun === run.id) }, [
        el("span", { class: "run-dot" }),
        el("div", { class: "run-main" }, [
          el("div", { class: "run-title", text: trigger?.title ?? run.trigger }),
          el("div", { class: "run-meta", text: describeRun(run) }),
          run.error !== undefined && el("div", { class: "run-meta", text: run.error, title: run.error }),
        ]),
      ]);
      item.addEventListener("click", () => app.viewRun(state.viewingRun === run.id ? null : run.id));
      // A run that waits for someone's approval offers the review beside it (not inside the row's
      // button, which cannot hold another).
      const asking = askingStep(run);
      if (asking === undefined) return item;
      const review = el("button", { class: "btn primary", type: "button", text: "Review", "aria-label": `Review the approval this run of ${trigger?.title ?? run.trigger} waits for` });
      review.addEventListener("click", () => app.openReview(asking, run.id));
      return el("div", { class: "run-row" }, [item, review]);
    }));
  }

  return { element, render };
}
