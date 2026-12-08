// What every field a person edits in place has in common -- a card's title and description, the
// names and WIP limits in Board settings, the name typed into "Who are you?" -- kept in one place,
// so that no field keeps its own idea of whether it changed.
//
// A field holds the text in its box and the board's text that text is based on. Each keystroke
// counts as an edit; a field typed in since its last save was sent is edited, whatever its text
// (typing the old text back is an edit too), and one that is not follows the board. Saves go one
// after another, each based on what the one before saved, and what a save sends is compared with
// that base, never with what the field first showed: renaming Backlog to One and back to Backlog
// before the first answer sends both. A refusal or a conflict keeps the text, with why, until the
// field is typed in, saved again or put back. A save the board did not answer is held as it was
// sent: the text stays, marked, and saving the same text again sends that same edit again under its
// id (`retry`), never a new one; typing something else makes the next save a new edit, which
// replaces it. The board showing the held text settles it.

/**
 * What a save answers: done, refused (why), in conflict with someone else's edit (theirs, as of
 * `revision`), or not answered (why), with the way to send that same edit again.
 */
export type SaveAnswer =
  | { ok: true }
  | { refused: string }
  | { conflict: string | null; revision: number }
  /** Not answered: `retry` sends the same edit again; `onSettled` is told its answer if it comes another way. */
  | { unconfirmed: string; retry(): Promise<SaveAnswer>; onSettled(listener: (answer: SaveAnswer) => void): void };

/** What a field does with what is typed before it is sent. */
export type Prepared =
  /** Send this (the typed text, tidied). */
  | { value: string }
  /** Not sendable as it is: why, kept beside the text. */
  | { invalid: string }
  /** Nothing to send: the box gets the board's text back (an emptied name). */
  | { revert: true };

export interface SaverOptions {
  /** Sends `value`, which replaces `was` (the board's text the field was based on). */
  send(value: string, was: string): Promise<SaveAnswer>;
  /** Tidies or checks what is typed before it is sent; by default it is sent as typed. */
  prepare?(typed: string): Prepared;
  /** Told when a save's answer changed what the field shows. */
  changed?(): void;
}

/** One editable field's text, from the first keystroke until the board has it. */
export class FieldSaver {
  /** What is in the box. */
  text: string;
  /** The board's text `text` is based on: what the last save that was answered saved, or what the board had. */
  base: string;
  /** Why the last save was refused (or could not be sent), until the field is typed in or saved again. */
  error: string | null = null;
  /** Someone else's text that the last save met, as of `revision`; the field waits for the person's choice. */
  conflict: { current: string | null; revision: number } | null = null;
  // The save the board did not answer: what it sent, against what, and how to send it again.
  #held: { value: string; was: string; retry: () => Promise<SaveAnswer> } | null = null;
  // Keystrokes, and how many of them the board has (saved, or given up for its text).
  #typed = 0;
  #settled = 0;
  #chain: Promise<void> = Promise.resolve();
  #dropped = false;
  readonly #options: SaverOptions;

  constructor(initial: string, options: SaverOptions) {
    this.text = this.base = initial;
    this.#options = options;
  }

  /** Typed in since its last save was sent. */
  get dirty(): boolean {
    return this.#typed !== this.#settled;
  }

  /** Whether the last save went unanswered (`error` says so): saving the same text again sends it again under its id. */
  get held(): boolean {
    return this.#held !== null;
  }

  /** Anything typed that the board does not have: unsaved, refused, unanswered, or in conflict. */
  get unsaved(): boolean {
    return this.dirty || this.conflict !== null || this.error !== null;
  }

  /** The saves sent and not yet answered, as one promise. */
  get saving(): Promise<void> {
    return this.#chain;
  }

  /** The person typed `text` into the box. */
  input(text: string): void {
    this.#typed++;
    this.text = text;
    this.error = null;
  }

  /**
   * The board's text now: a field not edited, and not waiting on a conflict, shows it. The board
   * showing the text of a save it did not answer settles that save.
   */
  follow(boardText: string): void {
    if (this.#held && boardText === this.#held.value && this.text === boardText) {
      this.#held = null;
      this.#taken(boardText, this.#typed);
    }
    if (!this.dirty && !this.conflict) this.text = this.base = boardText;
  }

  /** Put the board's text back and give up what was typed (Escape, "Use theirs" with `theirs`, discarding). */
  revert(theirs?: string): void {
    this.#settled = this.#typed;
    this.#held = null;
    this.error = null;
    this.conflict = null;
    if (theirs !== undefined) this.base = theirs;
    this.text = this.base;
  }

  /** Give up the field for good: answers still out are ignored (the panel holding it was discarded). */
  drop(): void {
    this.revert();
    this.#dropped = true;
  }

  /**
   * Save what is typed, after the saves already out are answered. `against` replaces the text a
   * conflict reported ("Keep mine"); without it a field in conflict waits for the person.
   */
  save(against?: string): Promise<void> {
    const next = this.#chain.then(() => this.#send(against));
    this.#chain = next.catch(() => undefined);
    return next;
  }

  async #send(against?: string): Promise<void> {
    if (this.#dropped || !this.dirty) return;
    if (against === undefined && this.conflict) return;
    const prepared = this.#options.prepare?.(this.text) ?? { value: this.text };
    if ("invalid" in prepared) {
      this.error = prepared.invalid;
      this.#options.changed?.();
      return;
    }
    if ("revert" in prepared) {
      this.revert();
      this.#options.changed?.();
      return;
    }
    const { value } = prepared;
    const was = against ?? this.base;
    // What has been typed when this save goes: typing after it keeps the field edited.
    const typed = this.#typed;
    if (value === was) {
      this.#taken(value, typed);
      this.#options.changed?.();
      return;
    }
    // The same text against the same base as a save the board did not answer is that save, sent
    // again under its id; anything else is a new edit, which replaces it.
    const held = this.#held;
    this.#held = null;
    const answer = held && held.value === value && held.was === was ? await held.retry() : await this.#options.send(value, was);
    if (this.#dropped) return;
    this.#take(answer, value, was, typed);
  }

  // What the field does with the answer to saving `value` over `was`.
  #take(answer: SaveAnswer, value: string, was: string, typed: number): void {
    if ("unconfirmed" in answer) {
      this.error = answer.unconfirmed;
      const held = { value, was, retry: answer.retry };
      this.#held = held;
      // Answered after all (its change event, or a snapshot that lists it): that is its answer, so
      // saving the same text after a refusal is a new edit, never the refused one sent again.
      answer.onSettled((settled) => {
        if (this.#held !== held || this.#dropped) return;
        this.#held = null;
        this.#take(settled, value, was, typed);
      });
    } else if ("refused" in answer) this.error = answer.refused;
    else if ("conflict" in answer) {
      this.error = null;
      this.conflict = { current: answer.conflict, revision: answer.revision };
    } else this.#taken(value, typed);
    this.#options.changed?.();
  }

  // The board has `value`: it is the base the next save is compared with, and the box shows it
  // unless it was typed in since the save went.
  #taken(value: string, typed: number): void {
    this.base = value;
    this.error = null;
    this.conflict = null;
    if (this.#typed === typed) {
      this.#settled = typed;
      this.text = value;
    }
  }
}
