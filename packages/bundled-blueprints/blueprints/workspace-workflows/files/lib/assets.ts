// How the server lifts the images out of what a step hands on, so that a run can hold them: each
// image is kept once, by the hash of its data, and the output holds a short asset reference in its
// place (see ./images.ts for how both halves tell an image). Pure: the server stores what
// `liftImages` finds.
//
// An image is a `data:image/…` URL, or an image block as MCP tools answer with one,
// `{ type: "image", data: <base64>, mimeType }`, which becomes `{ type: "image", mimeType, image,
// data }` with the reference as its `image` and the base64 reference (see ./images.ts) as its
// `data`. SVG markup stays the text it is, and bytes stay "[N bytes]".

import type { JsonValue } from "./protocol.ts";
import { ASSET_REF, BASE64_SUFFIX, isAssetRef, isBase64Ref, isImageDataUrl, isImageType } from "./images.ts";

/** The longest one image may be, as a `data:` URL. */
export const MAX_IMAGE_CHARS = 8_000_000;
/** How much all the images one step hands on (or one run starts with) may come to, as `data:` URLs. */
export const MAX_IMAGES_CHARS = 32_000_000;

/** An image as an MCP tool answers with one, of a type a browser shows. */
export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

/**
 * Whether `value` is an MCP image block of a type a browser shows, whose data reads as base64. One
 * that has an `image` of its own is not: that is where the reference would go, and what it holds
 * there is its to keep, so it stays as it is, its data the text it is.
 */
export function isImageBlock(value: unknown): value is ImageBlock {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.hasOwn(value, "image")) return false;
  const { type, data, mimeType } = value as Partial<Record<string, unknown>>;
  if (type !== "image" || typeof data !== "string" || typeof mimeType !== "string") return false;
  // Judged as the `data:` URL it is kept as, so that what is kept is what `getAsset` may hand out.
  return isImageType(mimeType) && isImageDataUrl(`data:${mimeType};base64,${data}`);
}

/**
 * Takes `chars`, the length of one image as a `data:` URL, from `budget`. Throws, saying so, when
 * the image is longer than one may be or the images together come to more than they may.
 */
export function spendImage(chars: number, budget: { left: number }): void {
  if (chars > MAX_IMAGE_CHARS) {
    throw new Error(`An image in it is ${chars.toLocaleString("en-US")} characters long as a data URL, and one may be ${MAX_IMAGE_CHARS.toLocaleString("en-US")}. Hand on a smaller image.`);
  }
  budget.left -= chars;
  if (budget.left < 0) {
    throw new Error(`Its images come to more than ${MAX_IMAGES_CHARS.toLocaleString("en-US")} characters between them as data URLs. Hand on fewer or smaller images.`);
  }
}

/** The reference an image is kept under: `asset:` and the first 32 hex digits of the SHA-256 of its `data:` URL. */
export async function assetRef(dataUrl: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(dataUrl)));
  return ASSET_REF + Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * `value` with each image in it replaced by its asset reference, and the images, by the hash their
 * references name, as `data:` URLs. `value` is JSON already bounded (see the engine's `toJson`), so
 * this walks no more than that.
 */
export async function liftImages(value: JsonValue): Promise<{ value: JsonValue; images: Map<string, string> }> {
  const images = new Map<string, string>();
  const lift = async (dataUrl: string): Promise<string> => {
    const ref = await assetRef(dataUrl);
    images.set(ref.slice(ASSET_REF.length), dataUrl);
    return ref;
  };
  const walk = async (each: JsonValue): Promise<JsonValue> => {
    if (typeof each === "string") return isImageDataUrl(each) ? lift(each) : each;
    if (typeof each !== "object" || each === null) return each;
    if (Array.isArray(each)) {
      const items: JsonValue[] = [];
      for (const item of each) items.push(await walk(item));
      return items;
    }
    const entries: [string, JsonValue][] = [];
    // A block lifted already is no image block (its `data` is a reference), and stays as it is.
    if (isImageBlock(each)) {
      const ref = await lift(`data:${each.mimeType};base64,${each.data}`);
      for (const [key, item] of Object.entries(each)) entries.push([key, key === "data" ? ref + BASE64_SUFFIX : await walk(item)]);
      entries.push(["image", ref]);
    } else {
      for (const [key, item] of Object.entries(each)) entries.push([key, await walk(item)]);
    }
    // fromEntries defines own properties, so a "__proto__" key stays a key.
    return Object.fromEntries(entries);
  };
  return { value: await walk(value), images };
}

/** The hash of the image `value` refers to, by its reference or its base64 reference; undefined for any other value. */
export function refHash(value: unknown): string | undefined {
  if (isAssetRef(value)) return value.slice(ASSET_REF.length);
  if (isBase64Ref(value)) return value.slice(ASSET_REF.length, -BASE64_SUFFIX.length);
  return undefined;
}

// A lifted MCP image block: `{ type: "image", image, data }`, its `image` a reference and its
// `data` the base64 reference to the same image.
function isLiftedBlock(value: { [key: string]: JsonValue }): boolean {
  return value.type === "image" && isAssetRef(value.image) && isBase64Ref(value.data) && refHash(value.data) === refHash(value.image);
}

const BASE64_DATA_URL = /^data:[^;,]+(?:;[^;,]*)*;base64,/i;
const BASE64_REFS = /asset:[0-9a-f]{32}:base64/g;

/**
 * `value` with the images it refers to handed out whole, for a step to hand outside the workflow (a
 * connection's arguments, a custom step's input), which has no way to read a reference: a string
 * that is exactly a reference to an image `read` finds becomes the image's `data:` URL, one that is
 * exactly a base64 reference becomes the image's base64 text alone, and a lifted MCP image block
 * goes out as it came in, `{ type: "image", mimeType, data }` with its other keys, without
 * `image`. A base64 reference inside longer text becomes the base64 text there too: a setting that
 * builds a `data:` URL around a block's `data` builds the one it did before the data was kept
 * apart. Anything else stays as it is: a reference `read` does not find, a base64 reference to an
 * image that is not base64, and text with a plain reference inside it. Throws, saying so, once
 * what is handed out of images comes to more than MAX_IMAGES_CHARS, each time one is handed out
 * counted; `read` is asked once for each image.
 */
export async function handOutImages(value: JsonValue, read: (hash: string) => Promise<string | undefined>): Promise<JsonValue> {
  const found = new Map<string, Promise<string | undefined>>();
  let left = MAX_IMAGES_CHARS;
  const spend = (text: string): string => {
    left -= text.length;
    if (left < 0) {
      throw new Error(`The images it would hand on come to more than ${MAX_IMAGES_CHARS.toLocaleString("en-US")} characters between them, which is as much as a step may hand on. Hand on fewer or smaller images.`);
    }
    return text;
  };
  // What `ref` (either form) hands out, unspent; undefined when it stays as it is.
  const image = async (ref: string): Promise<string | undefined> => {
    const hash = refHash(ref)!;
    if (!found.has(hash)) found.set(hash, read(hash));
    const dataUrl = await found.get(hash);
    if (dataUrl === undefined || isAssetRef(ref)) return dataUrl;
    const head = BASE64_DATA_URL.exec(dataUrl);
    return head ? dataUrl.slice(head[0].length) : undefined;
  };
  const walk = async (each: JsonValue): Promise<JsonValue> => {
    if (typeof each === "string") {
      if (refHash(each) !== undefined) {
        const out = await image(each);
        return out === undefined ? each : spend(out);
      }
      // The base64 references within the text, each replaced where it stands.
      const within = each.includes(ASSET_REF) ? each.match(BASE64_REFS) : null;
      if (!within) return each;
      const texts = new Map<string, string>();
      for (const ref of new Set(within)) {
        const out = await image(ref);
        if (out !== undefined) texts.set(ref, out);
      }
      return each.replace(BASE64_REFS, (ref) => (texts.has(ref) ? spend(texts.get(ref)!) : ref));
    }
    if (typeof each !== "object" || each === null) return each;
    if (Array.isArray(each)) {
      const items: JsonValue[] = [];
      for (const item of each) items.push(await walk(item));
      return items;
    }
    // A lifted block whose data can be handed out goes without the `image` that names it again.
    const block = isLiftedBlock(each) && (await image(each.data as string)) !== undefined;
    const entries: [string, JsonValue][] = [];
    for (const [key, item] of Object.entries(each)) if (!(block && key === "image")) entries.push([key, await walk(item)]);
    // fromEntries defines own properties, so a "__proto__" key stays a key.
    return Object.fromEntries(entries);
  };
  return walk(value);
}

/** The hashes of the images `values` refer to, by either form of reference (see `refHash`). */
export function assetsIn(values: Iterable<JsonValue>): Set<string> {
  const found = new Set<string>();
  const walk = (each: JsonValue): void => {
    if (typeof each === "string") {
      const hash = refHash(each);
      if (hash !== undefined) found.add(hash);
    } else if (Array.isArray(each)) {
      each.forEach(walk);
    } else if (typeof each === "object" && each !== null) {
      Object.values(each).forEach(walk);
    }
  };
  for (const value of values) walk(value);
  return found;
}
