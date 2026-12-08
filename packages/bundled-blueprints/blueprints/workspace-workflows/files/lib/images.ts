/**
 * How the Workflow gadget's two halves tell an image from other text. A step's output is JSON, and
 * an image in it is one of three strings:
 *
 * - an asset reference, `asset:` and 32 hex digits: the server keeps the image itself, which is
 *   too long to hand from step to step, and gives it back through the gadget's `getAsset`;
 * - a `data:image/…` URL, which the server turns into an asset reference when a step hands it on;
 * - SVG markup, which is short enough to stay as the text it is.
 *
 * An MCP image block (`{ type: "image", mimeType, data }`, `data` the image as base64) is kept
 * as `{ type: "image", mimeType, image, data }`: `image` the asset reference, to show it by, and
 * `data` that reference followed by `:base64`, which stands for the base64 text the block had, so
 * that a setting written to read the block's `data` still hands on what it did. It is not an
 * image to show: it says again what `image` says.
 *
 * The gadget's frame can show an image only from a `data:` URL, and the gadget has no access to
 * the network, so an `https:` address is never an image here: it is text. So is a base64 data URL
 * whose payload is percent-encoded (`%3D` for its padding): a browser would decode it, but no
 * tool hands images on so, and it stays the text it is rather than be read two ways.
 */

/** What an asset reference starts with. */
export const ASSET_REF = "asset:";

const ASSET = /^asset:[0-9a-f]{32}$/;
const BASE64_REF = /^asset:[0-9a-f]{32}:base64$/;
const IMAGE_TYPE = /^image\/(?:png|jpeg|gif|webp|avif|svg\+xml)$/i;
// A data URL's head: an image type a browser shows, parameters (`;charset=utf-8`), then
// `;base64` or not, and the comma the payload follows.
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)(?:;[\w.+-]+=[^;,]*)*(;base64)?,/i;
// Base64 text, as a browser decodes it: its alphabet, with ASCII whitespace let through.
const BASE64_TEXT = /^[A-Za-z0-9+/\t\n\f\r ]*$/;
const ASCII_SPACES = /[\t\n\f\r ]+/g;
/** How much of a long base64 payload's head and tail is checked for its alphabet (see `isBase64`). */
const BASE64_CHECKED = 256;
const SVG_OPEN = /^<svg[\s>]/i;
const SVG_CLOSE = /<\/svg>$/i;

/** The longest SVG markup shown as an image; longer text is shown as text. */
export const MAX_SVG_CHARS = 200_000;

/** Whether `value` is a reference to an image the server keeps. */
export function isAssetRef(value: unknown): value is string {
  return typeof value === "string" && ASSET.test(value);
}

/** What follows an asset reference that stands for the image's base64 text alone, not its `data:` URL. */
export const BASE64_SUFFIX = ":base64";

/** Whether `value` stands for the base64 text of an image the server keeps (an MCP image block's `data`). */
export function isBase64Ref(value: unknown): value is string {
  return typeof value === "string" && BASE64_REF.test(value);
}

/** Whether `mimeType` is an image type a browser shows, as an MCP image block names one. */
export function isImageType(mimeType: unknown): mimeType is string {
  return typeof mimeType === "string" && IMAGE_TYPE.test(mimeType);
}

/**
 * Whether `value` is an image as a `data:` URL, of a type a browser shows, with something to show:
 * a payload after the comma, and when it says `;base64`, a payload that decodes (see `isBase64`).
 */
export function isImageDataUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const head = IMAGE_DATA_URL.exec(value);
  if (!head) return false;
  const payload = value.slice(head[0].length);
  return head[1] ? isBase64(payload) : payload.length > 0;
}

/** How many characters of `text` are not ASCII whitespace. */
function significant(text: string): number {
  let spaces = 0;
  for (const run of text.matchAll(ASCII_SPACES)) spaces += run[0].length;
  return text.length - spaces;
}

/**
 * Whether `text` is base64 that decodes to something, as a browser decodes a data URL's payload
 * (the HTML standard's "forgiving base64"): ASCII whitespace anywhere is ignored; the rest is the
 * base64 alphabet, then at most two `=`. Padded, its length comes to a multiple of four; unpadded,
 * which browsers accept, any length but one more than a multiple of four, which holds no whole byte.
 *
 * Its length is counted in full, in one pass of a native regular expression over the whitespace
 * runs: no copy of the text, and a match only per line of a line-wrapped one. That is linear, like
 * the hash every image is kept under, which reads all of it anyway, and is asked only of strings
 * that start as an image's data URL. The alphabet is checked in full for a short payload, and for a
 * long one only at its head and tail: what is cut short, or is not base64 at all, shows there. One
 * that is wrong only in its middle is an image the browser cannot decode, which the editor shows
 * as such.
 */
function isBase64(text: string): boolean {
  // Its end: the `=` padding and the whitespace around and among it, however much of that there
  // is, read back from the end (linear in that alone).
  let stop = text.length;
  let padding = 0;
  for (; stop > 0 && padding <= 2 && " \t\n\f\r=".includes(text[stop - 1]); stop--) if (text[stop - 1] === "=") padding++;
  const body = text.slice(0, stop);
  const length = significant(body);
  if (length === 0 || padding > 2 || (padding > 0 ? (length + padding) % 4 !== 0 : length % 4 === 1)) return false;
  return body.length <= 2 * BASE64_CHECKED
    ? BASE64_TEXT.test(body)
    : BASE64_TEXT.test(body.slice(0, BASE64_CHECKED)) && BASE64_TEXT.test(body.slice(-BASE64_CHECKED));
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
