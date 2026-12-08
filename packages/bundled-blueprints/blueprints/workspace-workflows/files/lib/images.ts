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
const IMAGE_TYPE = /^image\/(?:png|jpeg|gif|webp|avif|svg\+xml)$/i;
// A data URL's head: an image type a browser shows, parameters (`;charset=utf-8`), then
// `;base64` or not, and the comma the payload follows.
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)(?:;[\w.+-]+=[^;,]*)*(;base64)?,/i;
// Base64 text, as a browser decodes it: its alphabet, with spaces and line breaks let through.
const BASE64_TEXT = /^[A-Za-z0-9+/\s]*$/;
// The `=` padding that ends base64 text, and any space after it.
const BASE64_PADDING = /[=\s]*$/;
/** How much of a base64 payload's head and tail is checked (see `isImageDataUrl`). */
const BASE64_CHECKED = 256;
const SVG_OPEN = /^<svg[\s>]/i;
const SVG_CLOSE = /<\/svg>$/i;

/** The longest SVG markup shown as an image; longer text is shown as text. */
export const MAX_SVG_CHARS = 200_000;

/** Whether `value` is a reference to an image the server keeps. */
export function isAssetRef(value: unknown): value is string {
  return typeof value === "string" && ASSET.test(value);
}

/** Whether `mimeType` is an image type a browser shows, as an MCP image block names one. */
export function isImageType(mimeType: unknown): mimeType is string {
  return typeof mimeType === "string" && IMAGE_TYPE.test(mimeType);
}

/**
 * Whether `value` is an image as a `data:` URL, of a type a browser shows, with something to show:
 * a payload after the comma, and when it is base64, base64 text. Only the payload's first and last
 * few hundred characters are read for that: this is asked of every string a step hands on, and an
 * image can be megabytes, while what is cut short or is not base64 at all shows at its ends. One
 * that is wrong only in its middle is an image the browser cannot decode, which the editor shows
 * as such.
 */
export function isImageDataUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const head = IMAGE_DATA_URL.exec(value);
  if (!head) return false;
  const payload = value.slice(head[0].length);
  if (!head[1]) return payload.length > 0;
  // Without the padding that ends it, which may be all a short one's head holds of its end.
  const padding = BASE64_PADDING.exec(payload.slice(-BASE64_CHECKED))![0].length;
  const body = payload.slice(0, payload.length - padding);
  const start = body.slice(0, BASE64_CHECKED);
  return start.trim().length > 0 && BASE64_TEXT.test(start) && BASE64_TEXT.test(body.slice(-BASE64_CHECKED));
}

/** Whether `value` is one whole SVG document as markup, and nothing else. */
export function isSvgMarkup(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_SVG_CHARS) return false;
  const text = value.trim();
  return SVG_OPEN.test(text) && SVG_CLOSE.test(text);
}

// Half of a UTF-16 pair without its other half, which `encodeURIComponent` throws on.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * SVG markup as a `data:` URL, for an `<img>` to show. Shown that way and no other: an image
 * element runs none of the markup's scripts and loads nothing it points to. Any text will do: a
 * lone half of a UTF-16 pair, which no markup means, becomes U+FFFD rather than an error.
 */
export function svgDataUrl(markup: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup.trim().replace(LONE_SURROGATE, "\uFFFD"))}`;
}

/** Whether `value` is an image in any of the three forms. */
export function isImage(value: unknown): value is string {
  return isAssetRef(value) || isImageDataUrl(value) || isSvgMarkup(value);
}
