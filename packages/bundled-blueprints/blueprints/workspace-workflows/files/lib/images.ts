/**
 * How the Workflow gadget's two halves tell an image from other text. A step's output is JSON, and
 * an image in it is one of three strings:
 *
 * - an asset reference, `asset:` and 32 hex digits: the server keeps the image itself, which is
 *   too long to hand from step to step, and gives it back through the gadget's `getAsset`;
 * - a `data:image/…` URL, which the server turns into an asset reference when a step hands it on;
 * - SVG markup, which is short enough to stay as the text it is.
 *
 * The gadget's frame can show an image only from a `data:` URL, and the gadget has no access to
 * the network, so an `https:` address is never an image here: it is text.
 */

/** What an asset reference starts with. */
export const ASSET_REF = "asset:";

const ASSET = /^asset:[0-9a-f]{32}$/;
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)[;,]/i;
const SVG_OPEN = /^<svg[\s>]/i;
const SVG_CLOSE = /<\/svg>$/i;

/** The longest SVG markup shown as an image; longer text is shown as text. */
export const MAX_SVG_CHARS = 200_000;

/** Whether `value` is a reference to an image the server keeps. */
export function isAssetRef(value: unknown): value is string {
  return typeof value === "string" && ASSET.test(value);
}

/** Whether `value` is an image as a `data:` URL, of a type a browser shows. */
export function isImageDataUrl(value: unknown): value is string {
  return typeof value === "string" && IMAGE_DATA_URL.test(value);
}

/** Whether `value` is one whole SVG document as markup, and nothing else. */
export function isSvgMarkup(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_SVG_CHARS) return false;
  const text = value.trim();
  return SVG_OPEN.test(text) && SVG_CLOSE.test(text);
}

/**
 * SVG markup as a `data:` URL, for an `<img>` to show. Shown that way and no other: an image
 * element runs none of the markup's scripts and loads nothing it points to.
 */
export function svgDataUrl(markup: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup.trim())}`;
}

/** Whether `value` is an image in any of the three forms. */
export function isImage(value: unknown): value is string {
  return isAssetRef(value) || isImageDataUrl(value) || isSvgMarkup(value);
}
