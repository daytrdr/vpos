// How the server lifts the images out of what a step hands on, so that a run can hold them: each
// image is kept once, by the hash of its data, and the output holds a short asset reference in its
// place (see ./images.ts for how both halves tell an image). Pure: the server stores what
// `liftImages` finds.
//
// An image is a `data:image/…` URL, or an image block as MCP tools answer with one,
// `{ type: "image", data: <base64>, mimeType }`, which becomes `{ type: "image", mimeType, image }`
// with the reference as its `image`. SVG markup stays the text it is, and bytes stay "[N bytes]".

import type { JsonValue } from "./protocol.ts";
import { ASSET_REF, isAssetRef, isImageDataUrl, isImageType } from "./images.ts";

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

/** Whether `value` is an MCP image block of a type a browser shows, whose data reads as base64. */
export function isImageBlock(value: unknown): value is ImageBlock {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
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
    if (isImageBlock(each)) {
      for (const [key, item] of Object.entries(each)) if (key !== "data") entries.push([key, await walk(item)]);
      entries.push(["image", await lift(`data:${each.mimeType};base64,${each.data}`)]);
    } else {
      for (const [key, item] of Object.entries(each)) entries.push([key, await walk(item)]);
    }
    // fromEntries defines own properties, so a "__proto__" key stays a key.
    return Object.fromEntries(entries);
  };
  return { value: await walk(value), images };
}

/** A lifted MCP image block: `{ type: "image", mimeType, image }`, its `image` an asset reference. */
function isLiftedBlock(value: { [key: string]: JsonValue }): boolean {
  return value.type === "image" && typeof value.mimeType === "string" && isAssetRef(value.image) && !Object.hasOwn(value, "data");
}

const BASE64_DATA_URL = /^data:([^;,]+)(?:;[^;,]*)*;base64,/i;

/**
 * `value` with the images it refers to handed out whole, for a step to hand outside the workflow (a
 * connection's arguments, a custom step's input), which has no way to read an asset reference: a
 * string that is exactly a reference to an image `read` finds becomes the image's `data:` URL,
 * and a lifted MCP image block becomes the block it was, `{ type: "image", mimeType, data }`.
 * Anything else stays as it is: a reference `read` does not find, and text with one inside it.
 * Throws, saying so, once the images handed out come to more than MAX_IMAGES_CHARS as `data:`
 * URLs, each time one is handed out counted; `read` is asked once for each image.
 */
export async function handOutImages(value: JsonValue, read: (hash: string) => Promise<string | undefined>): Promise<JsonValue> {
  const found = new Map<string, Promise<string | undefined>>();
  let left = MAX_IMAGES_CHARS;
  const image = async (ref: string): Promise<string | undefined> => {
    const hash = ref.slice(ASSET_REF.length);
    if (!found.has(hash)) found.set(hash, read(hash));
    const dataUrl = await found.get(hash);
    if (dataUrl === undefined) return undefined;
    left -= dataUrl.length;
    if (left < 0) {
      throw new Error(`The images it would hand on come to more than ${MAX_IMAGES_CHARS.toLocaleString("en-US")} characters between them as data URLs, which is as much as a step may hand on. Hand on fewer or smaller images.`);
    }
    return dataUrl;
  };
  const walk = async (each: JsonValue): Promise<JsonValue> => {
    if (typeof each === "string") return isAssetRef(each) ? ((await image(each)) ?? each) : each;
    if (typeof each !== "object" || each === null) return each;
    if (Array.isArray(each)) {
      const items: JsonValue[] = [];
      for (const item of each) items.push(await walk(item));
      return items;
    }
    const entries: [string, JsonValue][] = [];
    if (isLiftedBlock(each)) {
      const dataUrl = await image(each.image as string);
      const head = dataUrl === undefined ? null : BASE64_DATA_URL.exec(dataUrl);
      for (const [key, item] of Object.entries(each)) {
        // A block whose image is not base64 has no `data` to give: its `image` goes as a reference does.
        if (key === "image") entries.push(head ? ["data", dataUrl!.slice(head[0].length)] : [key, dataUrl ?? item]);
        else entries.push([key, head && key === "mimeType" ? head[1] : await walk(item)]);
      }
    } else {
      for (const [key, item] of Object.entries(each)) entries.push([key, await walk(item)]);
    }
    // fromEntries defines own properties, so a "__proto__" key stays a key.
    return Object.fromEntries(entries);
  };
  return walk(value);
}

/** The hashes of the images `values` refer to (see `isAssetRef`). */
export function assetsIn(values: Iterable<JsonValue>): Set<string> {
  const found = new Set<string>();
  const walk = (each: JsonValue): void => {
    if (typeof each === "string") {
      if (isAssetRef(each)) found.add(each.slice(ASSET_REF.length));
    } else if (Array.isArray(each)) {
      each.forEach(walk);
    } else if (typeof each === "object" && each !== null) {
      Object.values(each).forEach(walk);
    }
  };
  for (const value of values) walk(value);
  return found;
}
