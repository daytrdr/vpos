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
