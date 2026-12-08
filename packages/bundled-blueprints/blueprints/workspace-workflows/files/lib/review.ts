// The review: a dialog over the whole editor for deciding a waiting approval with room to look at
// what is being approved -- the step's question, what it shows its reviewer (the images an agent
// made, the copy it wrote), a comment, and Approve / Reject. It answers the asking it was opened
// for and no other: when the run moves on under it (decided elsewhere, stopped, or retried and
// asked again) it closes and says why, rather than let a decision meant for one asking land on
// the next.

import { el, icon } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { JsonValue, Run } from "./protocol.ts";
import { type App, askingKey, choseUnseen, detailOf, reviewShown, shownGraph, unseenKey } from "./app.ts";
import { UI_ICONS } from "./icons.ts";
import { type ImageProgress, sameValue, valueView } from "./value-view.ts";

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

/** What stands between a reviewer and deciding, as `reviewGate` says it. */
interface Gate {
  /** Whether Approve and Reject wait. */
  blocks: boolean;
  text: string;
  tone: "help" | "warn" | "bad";
  /** For what failed to load: asks for it again. With it goes the choice to decide without it. */
  retry?: () => void;
  /** What that choice is about (see `unseenKey`). */
  unseen?: "detail" | "images";
}

const imagesText = (count: number): string => `${count} image${count === 1 ? "" : "s"}`;

/**
 * What keeps the approval of step `node` of `run` from being decided before its reviewer has seen
 * what it shows: its detail (see `reviewShown`), then the images the review's drawing of it has
 * started to show (`images`, from `ValueOptions.onImages`; null while none is drawn). What failed
 * to load holds it up until the reviewer chooses, in so many words, to decide without it. Images
 * not started, which the reviewer can ask for, are counted, and hold nothing up.
 */
function gateOf(app: App, run: Run, node: string, images: ImageProgress | null): Gate | null {
  const shown = reviewShown(app, run, node);
  if (shown === "loading") return { blocks: true, tone: "help", text: "Approve and Reject wait until what this step shows has loaded." };
  if (shown === "failed") return { blocks: true, tone: "bad", text: "What this step shows could not be loaded. Approve and Reject wait for it.", retry: () => app.reloadRun(), unseen: "detail" };
  if (shown === "unseen") return { blocks: false, tone: "warn", text: "You are deciding without seeing what this step shows." };
  if (!images) return null;
  const { loading, failed, unshown } = images;
  if (loading) return { blocks: true, tone: "help", text: `Approve and Reject wait until ${imagesText(loading)} ${loading === 1 ? "has" : "have"} loaded.` };
  const them = unshown === 1 ? "it" : "them";
  // Shown as JSON, its images are to be seen by showing it formatted, not by controls it hides.
  const left = !unshown ? "" : images.asJson
    ? ` ${imagesText(unshown)} not shown, as this is the JSON: press “Show formatted” to see ${them}, or decide without ${them}.`
    : ` ${imagesText(unshown)} not loaded yet: load ${them} above, or decide without ${them}.`;
  if (failed && !choseUnseen(app, run, node, "images")) {
    const text = `${imagesText(failed)} could not be loaded. Approve and Reject wait for ${failed === 1 ? "it" : "them"}.${left}`;
    return { blocks: true, tone: "bad", text, retry: images.retry, unseen: "images" };
  }
  if (failed) return { blocks: false, tone: "warn", text: `You are deciding without seeing ${imagesText(failed)} that could not be loaded.${left}` };
  return unshown ? { blocks: false, tone: "help", text: left.trim() } : null;
}

/** Whether the approval of step `node` of `run` waits for something before it may be decided (see `gateOf`). */
export function reviewBlocks(app: App, run: Run, node: string, images: ImageProgress | null): boolean {
  return gateOf(app, run, node, images)?.blocks ?? false;
}

/**
 * What keeps an approval from being decided (see `gateOf`), drawn beside its Approve and Reject
 * as element `id`: why they wait or what is unseen, and for what failed to load, a way to ask for
 * it again and a way to decide without it. Approve and Reject are marked as waiting, and described
 * by it. Null when there is nothing to say.
 */
export function reviewGate(app: App, run: Run, node: string, id: string, buttons: HTMLButtonElement[], images: ImageProgress | null): HTMLElement | null {
  const gate = gateOf(app, run, node, images);
  for (const button of buttons) {
    if (gate?.blocks) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
    if (gate) button.setAttribute("aria-describedby", id);
    else button.removeAttribute("aria-describedby");
  }
  if (!gate) return null;
  if (!gate.retry) return el("div", { class: gate.tone === "help" ? "help" : `note ${gate.tone}`, id, text: gate.text });
  const again = el("button", { class: "btn", type: "button", "data-focus": "review-reload", "data-fallback": "approve", text: "Try again" });
  again.addEventListener("click", gate.retry);
  const unseen = el("button", { class: "btn", type: "button", "data-focus": "review-unseen", "data-fallback": "approve", text: "Decide without seeing it" });
  const what = gate.unseen!;
  unseen.addEventListener("click", () => {
    const key = unseenKey(run, node, what);
    if (key !== null) app.unseen.add(key);
    app.refresh();
  });
  return el("div", { class: `note ${gate.tone}`, id }, [el("div", { text: gate.text }), el("div", { class: "row" }, [again, unseen])]);
}

/** A key for what `reviewGate` draws, to draw it again only when that changed. */
export const gateKey = (app: App, run: Run, node: string, images: ImageProgress | null): string => JSON.stringify(gateOf(app, run, node, images));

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
  // How the images of that drawing are coming along, null while it draws none; and which
  // drawing that is, since an earlier one may still be telling of its own.
  let images: ImageProgress | null = null;
  let drawing = 0;
  // What keeps Approve and Reject waiting, as drawn (see `gateKey`).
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
    const detail = detailOf(state, run, asking!.node);
    const value = detail && Object.hasOwn(detail.reviews, asking!.node) ? detail.reviews[asking!.node] : undefined;
    if (!drawn || drawn.shown !== now || !sameValue(drawn.value, value)) {
      drawn = { value, shown: now };
      images = null;
      const mine = ++drawing;
      const onImages = (progress: ImageProgress) => {
        if (mine !== drawing) return;
        images = progress;
        regate();
      };
      shown.replaceChildren(
        !detail
          ? el("div", { class: "help", text: now === "loading" ? "Loading what this step shows…" : "What this step shows could not be loaded." })
          : value === undefined
            ? el("div", { class: "help", text: "This step shows nothing beside its question." })
            : valueView(value, app, { large: true, label: title.textContent, onImages }),
      );
    }
    regate();
  }

  // Draws again what keeps Approve and Reject waiting, when that changed. The focus, on a control
  // that went with the reason for it, goes to Approve.
  function regate(): void {
    const run = app.state.runs.find((each) => each.id === asking?.run);
    if (!asking || !run) return;
    const key = gateKey(app, run, asking.node, images);
    if (gated === key) return;
    gated = key;
    const had = gate.contains(document.activeElement);
    gate.replaceChildren(...[reviewGate(app, run, asking.node, "review-gate", [approve, reject], images)].filter((each) => each !== null));
    if (had && !gate.contains(document.activeElement)) approve.focus();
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
    images = null;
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
    if (reviewBlocks(app, run, asked.node, images)) return;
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
    images = null;
    drawing++;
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
