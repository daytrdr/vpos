// A step's output, or what an approval puts before its reviewer, drawn for a person to read: text
// as text, an object's keys over their values, a list as a list, and an image as an image. What a
// step produced is data, never markup: it goes into the page as text, and an image only as the
// `src` of an `<img>`, from a `data:` URL (the frame shows images from nothing else).
//
// Outputs can be large -- 256 KB of JSON, dozens of images -- so the work is bounded: only so many
// items, keys and levels are drawn, long text is shortened, and only so many images are fetched
// until the person asks for more. The whole of it is always there as JSON.
//
// What a reviewer decides on must have been seen, so a drawing says how its images are coming
// along (see `ImageProgress`): which are still loading, which failed, and which it has not started.

import { el } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { GadgetStub, JsonValue } from "./protocol.ts";
import { BASE64_SUFFIX, isAssetRef, isBase64Ref, isImage, isImageDataUrl, isSvgMarkup, svgDataUrl } from "./images.ts";

/** The images the server keeps, fetched once and kept for a while (see `createImageStore`). */
export interface ImageStore {
  /** The image an asset reference stands for, as a `data:` URL. Rejects when it cannot be had. */
  get(ref: string): Promise<string>;
  /**
   * Gives up on `image`, what `get(ref)` answered, while it is on its way: the next `get` fetches
   * the image afresh, and the answer given up on, if it ever comes, is kept for nothing.
   */
  drop(ref: string, image: Promise<string>): void;
}

/** What drawing a value needs of the editor: its images, and a way to show one large. */
export interface ValueHost {
  readonly images: ImageStore;
  showImage(src: string, alt: string): void;
}

/** How a value is drawn. */
export interface ValueOptions {
  /** With room to spare (the review), rather than in the side panel. */
  large?: boolean;
  /** What the value is, for an image's alt text when no key names it: a step's title. */
  label?: string;
  /**
   * Told how the drawing's images are coming along: once it is drawn, and whenever that changes
   * (an image shows, fails, or is asked for), each time with the drawing as it is then.
   */
  onImages?: (images: ImageProgress) => void;
}

/** How the images of one drawing of a value are coming along (see `ValueOptions.onImages`). */
export interface ImageProgress {
  /** Started, and neither shown nor failed yet: being fetched, or decoded. */
  loading: number;
  /** Not fetched, not decoded, or not there within `IMAGE_PATIENCE_MS`. */
  failed: number;
  /** Not started: behind "Load image" or "Show N more", or in a part drawn as JSON. */
  unshown: number;
  /** Whether the whole value is shown as JSON ("Show JSON"), whose images are all `unshown`. */
  asJson: boolean;
  /** Fetches the failed ones again, in their places. */
  retry(): void;
}

/**
 * How long an image may take to be fetched and decoded before it counts as failed: one that never
 * arrives is then said to have failed, and can be asked for again, rather than keep a reviewer
 * waiting on it for good.
 */
export const IMAGE_PATIENCE_MS = 15_000;

/** How many images the store keeps: each can be a megabyte or more. */
const KEPT_IMAGES = 32;
/** How many images are fetched at once: the rest wait their turn. */
const FETCHES_AT_ONCE = 3;
/** How deep objects and lists are drawn as such; deeper, they are JSON. */
const MAX_DEPTH = 2;

/** The limits of one drawing, by the room it has. */
const LIMITS = {
  compact: { text: 600, items: 12, keys: 24, images: 6, elements: 300 },
  large: { text: 4000, items: 30, keys: 60, images: 24, elements: 1200 },
};
type Limits = (typeof LIMITS)["compact"];

/**
 * A store of the images the gadget's server keeps, fetched through `getAsset`: each once while it
 * is among the last few asked for, a few at a time. A fetch that fails is forgotten, so that it is
 * tried again the next time the image is shown. Shared by everything that shows a value.
 */
export function createImageStore(gadget: Pick<GadgetStub, "getAsset">): ImageStore {
  const kept = new Map<string, Promise<string>>();
  // How to give up on each fetch not yet answered: it then frees its place among those at once.
  const giveUp = new Map<Promise<string>, () => void>();
  const queue: (() => void)[] = [];
  let running = 0;
  const next = () => {
    while (running < FETCHES_AT_ONCE && queue.length) queue.shift()!();
  };
  const fetch = (ref: string) => {
    let resolve!: (url: string) => void;
    let reject!: (error: unknown) => void;
    const fetched = new Promise<string>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    let over = false;
    let started = false;
    const end = () => {
      if (over) return;
      over = true;
      giveUp.delete(fetched);
      if (started) running--;
      next();
    };
    giveUp.set(fetched, () => {
      end();
      reject(new Error("The image took too long to arrive."));
    });
    queue.push(() => {
      // Given up on before its turn came: not asked for at all.
      if (over) return;
      started = true;
      running++;
      // The answer goes into an `<img>`: anything but an image's `data:` URL is refused here.
      gadget.getAsset(ref)
        .then((url) => (isImageDataUrl(url) ? resolve(url) : reject(new Error("The gadget answered with something that is not an image."))), reject)
        .finally(end);
    });
    next();
    return fetched;
  };
  return {
    drop(ref, image) {
      if (kept.get(ref) === image) kept.delete(ref);
      giveUp.get(image)?.();
    },
    get(ref) {
      let image = kept.get(ref);
      if (image) {
        // The latest asked for is the last let go.
        kept.delete(ref);
        kept.set(ref, image);
        return image;
      }
      const fetched = fetch(ref);
      kept.set(ref, fetched);
      fetched.catch(() => {
        if (kept.get(ref) === fetched) kept.delete(ref);
      });
      while (kept.size > KEPT_IMAGES) kept.delete(kept.keys().next().value!);
      return fetched;
    },
  };
}

/** Whether two values hold the same data, though they may be different objects. */
export function sameValue(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  // Two values too deep to compare are told apart: then they are drawn again rather than kept.
  const json = jsonOf(a);
  return json !== null && json === jsonOf(b);
}

/**
 * `value` as indented JSON; or, nested too deep for that (`JSON.stringify` runs out of stack),
 * null. A step's output is whatever its code made of it.
 */
function jsonOf(value: JsonValue): string | null {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return null;
  }
}

/** What stands in for a value, or a part of one, that cannot be drawn. */
const unshown = (): HTMLElement => el("div", { class: "vv-text vv-none", text: "This part could not be shown." });

/**
 * The image `value` is, when it is one: an image string, a base64 reference standing alone (the
 * image whose base64 text it stands for), or an image block as an MCP tool answers with one
 * (`{ type: "image", mimeType, image }`).
 */
function imageOf(value: JsonValue): string | null {
  const alone: unknown = value;
  if (isBase64Ref(alone)) return alone.slice(0, -BASE64_SUFFIX.length);
  if (isImage(value)) return value;
  if (value && typeof value === "object" && !Array.isArray(value) && value.type === "image" && isImage(value.image)) return value.image;
  return null;
}

/**
 * The fields of an image block (see `imageOf`) besides those that only say again what its picture
 * is, in its order: drawn with the picture, never left out. Those are `type` and `image`, and, in
 * a block the gadget kept an image out of -- its `data` stands for the same image's base64 text
 * (`isBase64Ref`) -- that `data` and the `mimeType` the image was kept under. In any other block
 * a `mimeType` is what someone wrote there, and may not be the picture's: it is shown. None for an
 * image string.
 */
function besides(value: JsonValue): [string, JsonValue][] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const kept = isBase64Ref(value.data) && value.data === `${String(value.image)}${BASE64_SUFFIX}`;
  return Object.entries(value).filter(([key]) => key !== "type" && key !== "image" && !(kept && (key === "data" || key === "mimeType")));
}

/** A key as words, for alt text: `hero_image` and `heroImage` are "hero image". */
function words(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
}

/**
 * How many images `value` holds where a drawing would find them: an image string, an image block,
 * or either within its objects and lists. (Walked without recursion: a value may be nested
 * deeper than the stack goes.)
 */
function imagesIn(value: JsonValue): number {
  let found = 0;
  const left: JsonValue[] = [value];
  while (left.length) {
    const each = left.pop()!;
    if (imageOf(each) !== null) {
      found++;
      for (const [, field] of besides(each)) left.push(field);
    }
    else if (each && typeof each === "object") for (const item of Array.isArray(each) ? each : Object.values(each)) left.push(item);
  }
  return found;
}

/** Alt text for an image found at `path` in a value: named by the key it sits under, and its place in a list. */
function altFor(path: (string | number)[], label: string | undefined): string {
  let index: number | undefined;
  for (let at = path.length - 1; at >= 0; at--) {
    const part = path[at];
    if (typeof part === "number") {
      index ??= part;
      continue;
    }
    const name = words(part);
    if (name) return index === undefined ? name : `${name} ${index + 1}`;
  }
  const base = label?.trim() || "Image";
  return index === undefined ? base : `${base}, image ${index + 1}`;
}

/**
 * The `data:` URL to show an image string with, as `ImageStore` answers or straight away. It
 * rejects rather than throws, so that an image that cannot be had is one note, not a broken drawing.
 */
function sourceOf(image: string, host: ValueHost): Promise<string> {
  if (isAssetRef(image)) return host.images.get(image);
  return new Promise((resolve) => resolve(isSvgMarkup(image) ? svgDataUrl(image) : image));
}

/**
 * A button that shows more of something when pressed, in the place it stood: in `wrap`, when it
 * is put in one (an item of a list), the place of that.
 */
function moreButton(text: string, more: () => Node[], wrap?: (button: HTMLButtonElement) => HTMLElement): HTMLElement {
  const button = el("button", { class: "vv-more", type: "button", text });
  const placed = wrap ? wrap(button) : button;
  button.addEventListener("click", () => placed.replaceWith(...more()));
  return placed;
}

/**
 * `value` drawn for a person to read, with a switch to its JSON. See the top of this file for what
 * it draws and how much.
 */
export function valueView(value: JsonValue, host: ValueHost, options: ValueOptions = {}): HTMLElement {
  const limits = options.large ? LIMITS.large : LIMITS.compact;
  const plain = typeof value !== "object" || value === null;
  // Plain text has no other form to show: its JSON says the same, quoted.
  if (plain && imageOf(value) === null) {
    options.onImages?.({ loading: 0, failed: 0, unshown: 0, asJson: false, retry: () => {} });
    return el("div", { class: "vv" }, [scalar(value, limits)]);
  }

  const shown = el("div", { class: "vv-body" });
  const toggle = el("button", { class: "vv-more vv-toggle", type: "button", "aria-pressed": "false", text: "Show JSON" });
  let raw = false;
  let tally: Tally | null = null;
  const draw = () => {
    // The images of the drawing replaced are no longer shown, whatever becomes of them.
    if (tally) tally.live = false;
    const counted: Tally = tally = { loading: 0, failed: 0, unshown: 0, retries: new Set(), live: false, changed: () => {} };
    const json = raw ? jsonOf(value) : null;
    // As JSON, no image is shown.
    if (raw) counted.unshown = imagesIn(value);
    shown.replaceChildren(!raw ? formatted(value, host, limits, counted, options.label) : json === null ? unshown() : textView(json, limits, true));
    toggle.textContent = raw ? "Show formatted" : "Show JSON";
    toggle.setAttribute("aria-pressed", String(raw));
    counted.live = true;
    counted.changed = () => {
      if (counted.live) {
        options.onImages?.({ loading: counted.loading, failed: counted.failed, unshown: counted.unshown, asJson: raw, retry: () => {
          for (const retry of [...counted.retries]) retry();
          counted.changed();
        } });
      }
    };
    counted.changed();
  };
  toggle.addEventListener("click", () => {
    raw = !raw;
    draw();
  });
  draw();
  return el("div", { class: `vv${options.large ? " large" : ""}` }, [el("div", { class: "vv-tools" }, [toggle]), shown]);
}

/** Text, shortened past the drawing's limit with a button to show all of it. */
function textView(text: string, limits: Limits, code = false): HTMLElement {
  const box = el("div", { class: `vv-text${code ? " code" : ""}` });
  if (text.length <= limits.text) {
    box.textContent = text;
    return box;
  }
  const body = el("span");
  const button = el("button", { class: "vv-more", type: "button", "aria-expanded": "false" });
  let all = false;
  const draw = () => {
    body.textContent = all ? text : `${text.slice(0, limits.text)}…`;
    button.textContent = all ? "Show less" : `Show all ${text.length.toLocaleString("en-US")} characters`;
    button.setAttribute("aria-expanded", String(all));
  };
  button.addEventListener("click", () => {
    all = !all;
    draw();
  });
  draw();
  box.append(body);
  return el("div", { class: "vv-long" }, [box, button]);
}

function scalar(value: JsonValue, limits: Limits): HTMLElement {
  if (typeof value === "string") return value === "" ? el("div", { class: "vv-text vv-none", text: "Empty text" }) : textView(value, limits);
  return el("div", { class: `vv-text${value === null ? " vv-none" : ""}`, text: String(value) });
}

/**
 * `value` as headings, lists and images, within the drawing's limits: past them, or past a couple
 * of levels, what is left is JSON.
 */
function formatted(value: JsonValue, host: ValueHost, limits: Limits, tally: Tally, label?: string): HTMLElement {
  let elements = limits.elements;
  let images = 0;

  // `asked` when the person asked for more of a gallery: its images then load at once.
  function image(source: string, path: (string | number)[], asked = false): HTMLElement {
    elements--;
    const alt = altFor(path, label);
    // Past the first few images, each waits for the person to ask: they can be large.
    if (!asked && images++ >= limits.images) {
      const ask = el("button", { class: "vv-img vv-ask", type: "button", text: `Load image: ${alt}` });
      tally.unshown++;
      ask.addEventListener("click", () => {
        tally.unshown--;
        ask.replaceWith(load(source, alt));
        tally.changed();
      });
      return ask;
    }
    return load(source, alt);
  }

  // Shown once it has been fetched and the browser has made it out (its `load`); else a note,
  // not a button that shows nothing larger, which can be asked for again (see `Tally.retries`).
  function load(source: string, alt: string): HTMLElement {
    const frame = el("button", { class: "vv-img", type: "button", title: "Show larger", "aria-label": `${alt}, loading`, disabled: true }, [
      el("span", { class: "vv-wait", text: "Loading image…" }),
    ]);
    tally.loading++;
    let settled = false;
    const settle = (shown: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(patience);
      tally.loading--;
      if (!shown) {
        const note = el("div", { class: "note bad", text: `${alt}: the image could not be loaded.` });
        const retry = () => {
          tally.retries.delete(retry);
          tally.failed--;
          note.replaceWith(load(source, alt));
        };
        tally.failed++;
        tally.retries.add(retry);
        frame.replaceWith(note);
      }
      tally.changed();
    };
    const image = sourceOf(source, host);
    // Given up on, it is not waited on again: asked for again, it is fetched afresh.
    const patience = setTimeout(() => {
      if (isAssetRef(source)) host.images.drop(source, image);
      settle(false);
    }, IMAGE_PATIENCE_MS);
    image.then(
      (url) => {
        if (settled) return;
        const picture = el("img", { src: url, alt, decoding: "async" });
        picture.addEventListener("load", () => settle(true));
        picture.addEventListener("error", () => settle(false));
        frame.replaceChildren(picture);
        frame.setAttribute("aria-label", `${alt}: show larger`);
        frame.disabled = false;
        frame.addEventListener("click", () => host.showImage(url, alt));
      },
      () => settle(false),
    );
    return frame;
  }

  // A button that shows more of what was left out, whose images were not started.
  function more(text: string, left: JsonValue[], next: () => Node[], wrap?: (button: HTMLButtonElement) => HTMLElement): HTMLElement {
    const count = left.reduce<number>((sum, each) => sum + imagesIn(each), 0);
    tally.unshown += count;
    return moreButton(text, () => {
      tally.unshown -= count;
      const drawn = next();
      tally.changed();
      return drawn;
    }, wrap);
  }

  // One part that cannot be drawn is a note in its place, and the rest is drawn around it.
  function draw(each: JsonValue, path: (string | number)[], depth: number): HTMLElement {
    try {
      return drawn(each, path, depth);
    } catch {
      return unshown();
    }
  }

  function drawn(each: JsonValue, path: (string | number)[], depth: number): HTMLElement {
    const found = imageOf(each);
    // An image block's other fields are drawn with its picture, as any object's are.
    const rest = found === null ? [] : besides(each);
    if (found !== null && !rest.length) return image(found, path);
    if (found !== null) return el("div", { class: "vv-block" }, [image(found, path), fields(rest, path, depth)]);
    if (typeof each !== "object" || each === null) {
      elements--;
      return scalar(each, limits);
    }
    // Deep, or past what one drawing builds: the rest as JSON, which is one element whatever its size.
    if (depth > MAX_DEPTH || elements <= 0) {
      tally.unshown += imagesIn(each);
      const json = jsonOf(each);
      return json === null ? unshown() : textView(json, limits, true);
    }
    elements--;
    if (Array.isArray(each)) return list(each, path, depth);
    const entries = Object.entries(each);
    if (!entries.length) return el("div", { class: "vv-text vv-none", text: "Nothing" });
    return fields(entries, path, depth);
  }

  // An object's fields, each key over its value.
  function fields(entries: [string, JsonValue][], path: (string | number)[], depth: number): HTMLElement {
    const box = el("dl", { class: "vv-obj" });
    const rows = (from: number): Node[] => {
      const shown = entries.slice(from, from + limits.keys).flatMap(([key, field]) => [
        el("dt", { text: key }),
        el("dd", {}, [draw(field, [...path, key], depth + 1)]),
      ]);
      const rest = entries.length - from - limits.keys;
      if (rest <= 0) return shown;
      const left = entries.slice(from + limits.keys).map(([, field]) => field);
      return [...shown, more(`Show ${rest} more`, left, () => rows(from + limits.keys), (button) => el("dd", { class: "vv-rest" }, [button]))];
    };
    box.append(...rows(0));
    return box;
  }

  // A list of images, and nothing else, is a gallery; any other list, a numbered list.
  function list(items: JsonValue[], path: (string | number)[], depth: number): HTMLElement {
    if (!items.length) return el("div", { class: "vv-text vv-none", text: "Empty list" });
    const gallery = items.every((item) => imageOf(item) !== null && !besides(item).length);
    const box = el(gallery ? "div" : "ol", { class: gallery ? "vv-gallery" : "vv-list" });
    const step = gallery ? limits.images : limits.items;
    const rows = (from: number): Node[] => {
      const shown = items.slice(from, from + step).map((item, offset) => {
        const at = [...path, from + offset];
        return gallery ? image(imageOf(item)!, at, from > 0) : el("li", {}, [draw(item, at, depth + 1)]);
      });
      const rest = items.length - from - step;
      if (rest <= 0) return shown;
      return [...shown, more(`Show ${rest} more`, items.slice(from + step), () => rows(from + step), gallery ? undefined : (button) => el("li", { class: "vv-rest" }, [button]))];
    };
    box.append(...rows(0));
    return box;
  }

  return draw(value, [], 0);
}

/** How the images of one drawing are coming along, as it counts them (see `ImageProgress`). */
interface Tally {
  loading: number;
  failed: number;
  unshown: number;
  /** One for each failed image: draws it again, loading, in place of its note. */
  retries: Set<() => void>;
  /** Whether the drawing is the one shown, whose changes are told. */
  live: boolean;
  /** Tells `ValueOptions.onImages` how they are coming along now. */
  changed: () => void;
}

/** The dialog an image is shown large in, as the editor holds it. */
export interface ImageViewer {
  readonly element: HTMLDialogElement;
  /** Shows the image at `src`, a `data:` URL, over everything else. */
  show(src: string, alt: string): void;
}

/** A modal dialog that shows one image as large as the frame allows. A click outside it, or Escape, closes it. */
export function createImageViewer(): ImageViewer {
  const title = el("div", { class: "viewer-title", id: "viewer-title" });
  const close = el("button", { class: "tb", type: "button", title: "Close", "aria-label": "Close", autofocus: true, text: "Close" });
  const picture = el("img", { class: "viewer-img", alt: "" });
  const element = el("dialog", { class: "viewer", closedby: "any", "aria-labelledby": "viewer-title" }, [
    el("div", { class: "viewer-head" }, [title, close]),
    el("div", { class: "viewer-body" }, [picture]),
  ]);
  close.addEventListener("click", () => element.close());
  // Its image goes with it: a data URL can be megabytes.
  element.addEventListener("close", () => picture.removeAttribute("src"));
  // Where the browser does not close a dialog for a click outside it by itself. The press and the
  // release both outside, so a drag that ends there is not one.
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (event: MouseEvent) => {
      const box = element.getBoundingClientRect();
      return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
    };
    let pressedOutside = false;
    element.addEventListener("pointerdown", (event) => { pressedOutside = outside(event); });
    element.addEventListener("pointerup", (event) => {
      if (pressedOutside && outside(event)) element.close();
    });
  }
  return {
    element,
    show(src, alt) {
      title.textContent = alt;
      picture.src = src;
      picture.alt = alt;
      if (!element.open) element.showModal();
    },
  };
}
