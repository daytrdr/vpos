// The review: a dialog over the whole editor for deciding a waiting approval with room to look at
// what is being approved -- the step's question, what it shows its reviewer (the images an agent
// made, the copy it wrote), a comment, and Approve / Reject. It answers the asking it was opened
// for and no other: when the run moves on under it (decided elsewhere, stopped, or retried and
// asked again) it closes and says why, rather than let a decision meant for one asking land on
// the next.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { JsonValue, Run } from "./protocol.ts";
import { type App, askingKey, detailOf, reviewShown, shownGraph } from "./app.ts";
import { UI_ICONS } from "./icons.ts";
import { sameValue, valueView } from "./value-view.ts";

/** The review, as the editor's shell holds it. */
export interface Review {
  readonly element: HTMLDialogElement;
  /** Opens the review of step `node` of the viewed run `run`, which waits for approval. */
  open(run: string, node: string): void;
  /** Brings an open review up to date with the app's state, or closes it when what it asks is asked no longer. */
  render(): void;
}

/** One asking of an approval: what a decision made here answers. */
interface Asking {
  run: string;
  node: string;
  attempt: string;
}

/**
 * What keeps an approval from being decided before its reviewer has seen what it shows (see
 * `reviewShown`), to put beside its Approve and Reject, as element `id`: why they wait, and when
 * what it shows failed to load, a way to ask for it again and a way to decide without it, which
 * is said in so many words. Approve and Reject are marked as waiting, and described by it. Null
 * when there is nothing to say.
 */
export function reviewGate(app: App, run: Run, node: string, id: string, buttons: HTMLButtonElement[]): HTMLElement | null {
  const now = reviewShown(app, run, node);
  const waiting = now === "loading" || now === "failed";
  for (const button of buttons) {
    if (waiting) {
      button.setAttribute("aria-disabled", "true");
      button.setAttribute("aria-describedby", id);
    } else {
      button.removeAttribute("aria-disabled");
      button.removeAttribute("aria-describedby");
    }
  }
  if (now === "shown") return null;
  if (now === "loading") return el("div", { class: "help", id, text: "Approve and Reject wait until what this step shows has loaded." });
  if (now === "unseen") return el("div", { class: "note warn", id, text: "You are deciding without seeing what this step shows." });
  const again = el("button", { class: "btn", type: "button", "data-focus": "review-reload", "data-fallback": "approve", text: "Try again" });
  again.addEventListener("click", () => app.reloadRun());
  const unseen = el("button", { class: "btn", type: "button", "data-focus": "review-unseen", "data-fallback": "approve", text: "Decide without seeing it" });
  unseen.addEventListener("click", () => {
    const wait = run.steps[node]?.wait;
    if (wait?.kind === "approval") app.unseen.add(askingKey(run.id, node, wait.attempt));
    app.refresh();
  });
  return el("div", { class: "note bad", id }, [
    el("div", { text: "What this step shows could not be loaded. Approve and Reject wait for it." }),
    el("div", { class: "row" }, [again, unseen]),
  ]);
}

export function createReview(app: App): Review {
  const title = el("h1", { class: "review-title", id: "review-title" });
  const close = el("button", { class: "tb", type: "button", title: "Close without deciding", "aria-label": "Close without deciding", html: icon(UI_ICONS.close) });
  const message = el("div", { class: "review-message msg" });
  const shown = el("div", { class: "review-shown" });
  const comment = el("textarea", { class: "in", id: "review-comment", rows: "3", placeholder: "Add a comment (optional)", autofocus: true });
  const problem = el("div", { class: "problem", role: "alert", hidden: true });
  const approve = el("button", { class: "btn primary grow", type: "button", text: "Approve" });
  const reject = el("button", { class: "btn grow", type: "button", text: "Reject" });
  // What keeps Approve and Reject waiting, if anything does (see `reviewGate`).
  const gate = el("div", { class: "review-gate" });
  const element = el("dialog", { class: "review", "aria-labelledby": "review-title" }, [
    el("div", { class: "review-head" }, [title, close]),
    el("div", { class: "review-body" }, [message, shown]),
    el("div", { class: "review-foot" }, [
      el("label", { class: "label", for: "review-comment", text: "Comment" }),
      comment,
      problem,
      gate,
      el("div", { class: "row" }, [approve, reject]),
    ]),
  ]);

  let asking: Asking | null = null;
  // While a decision made here is on its way: the run moving on meanwhile is its doing.
  let deciding = false;
  // What the review shows, as drawn, and how far it had come then (see `reviewShown`).
  let drawn: { value: JsonValue | undefined; shown: string } | null = null;
  // The same, for what keeps Approve and Reject waiting.
  let gated: string | null = null;
  // The step the review was last for: the focus may go back to it once the review has closed.
  let lastNode: string | null = null;

  // Closes the review, which answers nothing from then on, though the browser tells of the closing later.
  function finish(): void {
    lastNode = asking?.node ?? lastNode;
    asking = null;
    element.close();
  }

  // What the step asks, while its run is the one viewed and the step still waits for the approval
  // the review was opened for; else why the review is to close.
  function current(): { message: string } | string {
    const { state } = app;
    const run = state.runs.find((each) => each.id === asking?.run);
    if (!asking || !run || state.viewingRun !== run.id) return "The run under review is no longer shown, so the review was closed.";
    const step = run.steps[asking.node];
    if (step?.status === "waiting" && step.wait?.kind === "approval") {
      return step.wait.attempt === asking.attempt
        ? { message: step.wait.message }
        : "The run was retried and asks for this approval again. Open the review again to see what it asks now.";
    }
    if (run.status === "cancelled" || run.status === "failed") return "The run stopped, so this approval is no longer asked.";
    return "This approval was decided elsewhere.";
  }

  // Fills in what may change while the review is open: the step's title, and what it shows once
  // the run's detail has arrived. Redrawn only when that changed, so that the place read to stays.
  function fill(said: string): void {
    const { state } = app;
    const run = state.runs.find((each) => each.id === asking!.run)!;
    const node = shownGraph(state).nodes.find((each) => each.id === asking!.node);
    title.textContent = node?.title ?? asking!.node;
    message.textContent = said;
    const now = reviewShown(app, run, asking!.node);
    if (gated !== now) {
      gated = now;
      // The focus, on a control that went with the reason for it, goes to Approve.
      const had = gate.contains(document.activeElement);
      gate.replaceChildren(...[reviewGate(app, run, asking!.node, "review-gate", [approve, reject])].filter((each) => each !== null));
      if (had && !gate.contains(document.activeElement)) approve.focus();
    }
    const detail = detailOf(state, run, asking!.node);
    const value = detail && Object.hasOwn(detail.reviews, asking!.node) ? detail.reviews[asking!.node] : undefined;
    if (drawn && drawn.shown === now && sameValue(drawn.value, value)) return;
    drawn = { value, shown: now };
    shown.replaceChildren(
      !detail
        ? el("div", { class: "help", text: now === "loading" ? "Loading what this step shows…" : "What this step shows could not be loaded." })
        : value === undefined
          ? el("div", { class: "help", text: "This step shows nothing beside its question." })
          : valueView(value, app, { large: true, label: title.textContent }),
    );
  }

  function render(): void {
    if (!asking || deciding) return;
    const now = current();
    if (typeof now === "string") {
      finish();
      app.toast(now);
      return;
    }
    fill(now.message);
  }

  function open(run: string, node: string): void {
    const step = app.state.runs.find((each) => each.id === run)?.steps[node];
    const wait = step?.wait;
    if (step?.status !== "waiting" || wait?.kind !== "approval") {
      app.toast("This step is not waiting for a decision.");
      return;
    }
    // A review already open for another asking gives way to this one.
    if (element.open) finish();
    asking = { run, node, attempt: wait.attempt };
    drawn = null;
    gated = null;
    comment.value = app.comments.get(askingKey(run, node, wait.attempt)) ?? "";
    problem.hidden = true;
    approve.disabled = reject.disabled = false;
    fill(wait.message);
    element.showModal();
  }

  async function decide(approved: boolean): Promise<void> {
    const asked = asking;
    const run = app.state.runs.find((each) => each.id === asked?.run);
    if (!asked || !run || deciding) return;
    // Not before what is decided on has been seen, or the reviewer chose not to see it.
    const now = reviewShown(app, run, asked.node);
    if (now === "loading" || now === "failed") return;
    deciding = true;
    approve.disabled = reject.disabled = true;
    problem.hidden = true;
    try {
      // The answer names the asking it is to: the gadget refuses it if the step has been asked again.
      await app.gadget.decide(asked.run, asked.node, { approved, comment: comment.value, attempt: asked.attempt });
      app.comments.delete(askingKey(asked.run, asked.node, asked.attempt));
      deciding = false;
      if (asking === asked) finish();
    } catch (error) {
      deciding = false;
      // Said here: a toast would be behind the review.
      const said = error instanceof Error ? error.message : String(error);
      if (asking === asked) {
        problem.textContent = said;
        problem.hidden = false;
        approve.disabled = reject.disabled = false;
      } else app.toast(said);
    }
    // The run may have moved on while the answer was on its way.
    render();
  }

  approve.addEventListener("click", () => void decide(true));
  reject.addEventListener("click", () => void decide(false));
  close.addEventListener("click", () => finish());
  comment.addEventListener("input", () => {
    if (asking) app.comments.set(askingKey(asking.run, asking.node, asking.attempt), comment.value);
  });
  element.addEventListener("close", () => {
    // Opened again, for another asking, before the browser told of this closing.
    if (element.open) return;
    const node = asking?.node ?? lastNode;
    asking = null;
    drawn = null;
    gated = null;
    gate.replaceChildren();
    // What it showed goes with it: its images can be megabytes.
    shown.replaceChildren();
    // The step panel shows what was typed here.
    app.refresh();
    // The browser gives the focus back to what opened the review, which may have been redrawn
    // away since: then it goes to the step's own way in to the review, or to the step.
    const focused = document.activeElement;
    if (!focused || focused === document.body || !focused.isConnected) {
      const again = document.querySelector<HTMLElement>(".panel:not([hidden]) [data-review-open]");
      (again ?? (node ? document.querySelector<HTMLElement>(`.node[data-id="${node}"]`) : null))?.focus();
    }
  });

  return { element, open, render };
}
