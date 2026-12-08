import { afterEach, describe, expect, it, vi } from "vitest";
import { IMAGE_PATIENCE_MS, type ImageProgress, createImageStore, sameValue, valueView } from "../files/lib/value-view.ts";
import type { JsonValue } from "../files/lib/protocol.ts";
import { isImageDataUrl, isImageType, svgDataUrl } from "../files/lib/images.ts";

const REF = (n: number) => `asset:${n.toString(16).padStart(32, "0")}`;
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><script>alert(1)</script><rect width="4" height="4"/></svg>';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// A value drawn into the page, over a gadget whose assets are `assets` (a missing one fails).
function draw(value: JsonValue, assets: Record<string, string> = {}, large = false) {
  const getAsset = vi.fn(async (ref: string) => {
    if (!(ref in assets)) throw new Error("No such asset.");
    return assets[ref];
  });
  const showImage = vi.fn();
  const view = valueView(value, { images: createImageStore({ getAsset }), showImage }, { large, label: "Make the ads" });
  document.body.append(view);
  return { view, getAsset, showImage };
}

const images = () => Array.from(document.querySelectorAll<HTMLImageElement>(".vv img"));
const buttonSaying = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((each) => each.textContent === text);

afterEach(() => {
  document.body.replaceChildren();
});

describe("a value as a person reads it", () => {
  it("shows text as text, wrapped, and a long text shortened with a way to see all of it", () => {
    draw("<b>Bold</b>\nsecond line");
    expect(document.querySelector(".vv-text")!.textContent).toBe("<b>Bold</b>\nsecond line");
    expect(document.querySelector(".vv b")).toBeNull();
    // Plain text has nothing else to show it as.
    expect(buttonSaying("Show JSON")).toBeUndefined();

    document.body.replaceChildren();
    draw("x".repeat(1_000));
    expect(document.querySelector(".vv-text")!.textContent).toHaveLength(601);
    buttonSaying("Show all 1,000 characters")!.click();
    expect(document.querySelector(".vv-text")!.textContent).toHaveLength(1_000);
    expect(buttonSaying("Show less")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("shows an object's keys over their values, a list as a list, and its JSON on asking", () => {
    draw({ headline: "Fly cheap", variants: ["A", "B"], meta: { deep: { deeper: { deepest: 1 } } } });
    expect(Array.from(document.querySelectorAll(".vv-body > .vv-obj > dt"), (each) => each.textContent)).toEqual(["headline", "variants", "meta"]);
    expect(Array.from(document.querySelectorAll(".vv-list li"), (each) => each.textContent)).toEqual(["A", "B"]);
    // A couple of levels down, what is left is JSON.
    expect(document.querySelector(".vv-text.code")!.textContent).toBe(JSON.stringify({ deepest: 1 }, null, 2));

    const toggle = buttonSaying("Show JSON")!;
    toggle.click();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".vv-obj")).toBeNull();
    expect(document.querySelector(".vv-body")!.textContent).toBe(JSON.stringify({ headline: "Fly cheap", variants: ["A", "B"], meta: { deep: { deeper: { deepest: 1 } } } }, null, 2));
    buttonSaying("Show formatted")!.click();
    expect(document.querySelector(".vv-obj")).not.toBeNull();
  });

  it("draws only so many items of a long list until asked for more", () => {
    draw({ rows: Array.from({ length: 50 }, (_, i) => i) });
    expect(document.querySelectorAll(".vv-list > li:not(.vv-rest)")).toHaveLength(12);
    buttonSaying("Show 38 more")!.click();
    expect(document.querySelectorAll(".vv-list > li:not(.vv-rest)")).toHaveLength(24);
  });

  it("shows an image the server keeps once it has fetched it, named by the key it is under", async () => {
    const { getAsset, showImage } = draw({ hero_image: REF(1), caption: "https://example.com/a.png" }, { [REF(1)]: PNG });
    expect(document.querySelector(".vv-img")!.textContent).toBe("Loading image…");
    await flush();
    expect(getAsset).toHaveBeenCalledWith(REF(1));
    expect(images().map((each) => [each.src, each.alt])).toEqual([[PNG, "hero image"]]);
    // An address is text: the frame shows no image from the network.
    expect(Array.from(document.querySelectorAll(".vv-text"), (each) => each.textContent)).toContain("https://example.com/a.png");

    const opener = document.querySelector<HTMLButtonElement>(".vv-img")!;
    expect(opener.getAttribute("aria-label")).toBe("hero image: show larger");
    opener.click();
    expect(showImage).toHaveBeenCalledWith(PNG, "hero image");
  });

  it("says so when an image cannot be had, and shows nothing but a data URL as one", async () => {
    draw({ missing: REF(1), wrong: REF(2) }, { [REF(2)]: "javascript:alert(1)" });
    await flush();
    expect(images()).toHaveLength(0);
    expect(Array.from(document.querySelectorAll(".note.bad"), (each) => each.textContent)).toEqual([
      "missing: the image could not be loaded.",
      "wrong: the image could not be loaded.",
    ]);
  });

  it("says so when the browser cannot make out an image, and offers nothing larger", async () => {
    draw({ shot: REF(1) }, { [REF(1)]: PNG });
    await flush();
    images()[0].dispatchEvent(new Event("error"));
    expect(images()).toHaveLength(0);
    expect(document.querySelector(".vv-img")).toBeNull();
    expect(document.querySelector(".note.bad")!.textContent).toBe("shot: the image could not be loaded.");
  });

  it("draws the rest of a value when a part of it cannot be drawn", async () => {
    // Nested deeper than `JSON.stringify` goes.
    let deep: JsonValue = 1;
    for (let i = 0; i < 1_000_000; i++) deep = [deep];
    draw({ fine: "Fine", deep, logo: '<svg xmlns="http://www.w3.org/2000/svg"><text>\uD800</text></svg>' });
    await flush();
    expect(Array.from(document.querySelectorAll(".vv-obj > dd"), (each) => each.textContent)).toEqual(["Fine", "This part could not be shown.", ""]);
    // An unpaired half of a UTF-16 pair is no reason not to show the image.
    expect(decodeURIComponent(images()[0].src.slice(images()[0].src.indexOf(",") + 1))).toContain("<text>\uFFFD</text>");
    buttonSaying("Show JSON")!.click();
    expect(document.querySelector(".vv-body")!.textContent).toBe("This part could not be shown.");
    expect(sameValue(deep, [deep])).toBe(false);
  });

  it("shows SVG markup only as an image, never as markup in the page", async () => {
    draw({ logo: SVG });
    await flush();
    expect(document.querySelector(".vv svg, .vv script")).toBeNull();
    const [image] = images();
    expect(image.alt).toBe("logo");
    expect(image.src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(decodeURIComponent(image.src.slice(image.src.indexOf(",") + 1))).toBe(SVG);
  });

  it("shows a list of images as a gallery, an image block among them, and fetches only the first few until asked", async () => {
    const refs = Array.from({ length: 9 }, (_, i) => REF(i + 1));
    const assets = Object.fromEntries(refs.map((ref) => [ref, PNG]));
    const items: JsonValue[] = [{ type: "image", mimeType: "image/png", image: refs[0], data: `${refs[0]}:base64` }, ...refs.slice(1)];
    const { getAsset } = draw({ images: items }, assets);
    await flush();
    expect(document.querySelectorAll(".vv-gallery .vv-img")).toHaveLength(6);
    expect(images().map((each) => each.alt)).toEqual(["images 1", "images 2", "images 3", "images 4", "images 5", "images 6"]);
    expect(getAsset).toHaveBeenCalledTimes(6);
    buttonSaying("Show 3 more")!.click();
    await flush();
    expect(images()).toHaveLength(9);
    expect(getAsset).toHaveBeenCalledTimes(9);
  });

  it("leaves images past the first few to be loaded one by one when they are not a gallery", async () => {
    const value = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`shot_${i + 1}`, REF(i + 1)]));
    const { getAsset } = draw(value, Object.fromEntries(Object.values(value).map((ref) => [ref, PNG])));
    await flush();
    expect(getAsset).toHaveBeenCalledTimes(6);
    buttonSaying("Load image: shot 8")!.click();
    await flush();
    expect(getAsset).toHaveBeenLastCalledWith(REF(8));
    expect(images().map((each) => each.alt)).toContain("shot 8");
  });
});

// A value drawn as a review is, with what it last told of its images.
function drawTold(value: JsonValue, getAsset: (ref: string) => Promise<string>) {
  let last!: ImageProgress;
  const view = valueView(value, { images: createImageStore({ getAsset }), showImage: vi.fn() }, {
    onImages: (progress) => { last = progress; },
  });
  document.body.append(view);
  return { now: () => ({ loading: last.loading, failed: last.failed, unshown: last.unshown }), asJson: () => last.asJson, retry: () => last.retry() };
}

describe("how a drawing's images are coming along", () => {
  it("counts an image loading until the browser has made it out, and one that failed until it is fetched again", async () => {
    let fail = true;
    const { now, retry } = drawTold({ a: REF(1), b: REF(2) }, async (ref) => {
      if (ref === REF(2) && fail) throw new Error("No.");
      return PNG;
    });
    expect(now()).toEqual({ loading: 2, failed: 0, unshown: 0 });
    await flush();
    // Fetched is not yet shown: the browser has still to decode it.
    expect(now()).toEqual({ loading: 1, failed: 1, unshown: 0 });
    images()[0].dispatchEvent(new Event("load"));
    expect(now()).toEqual({ loading: 0, failed: 1, unshown: 0 });
    fail = false;
    retry();
    expect(now()).toEqual({ loading: 1, failed: 0, unshown: 0 });
    await flush();
    images()[1].dispatchEvent(new Event("error"));
    expect(now()).toEqual({ loading: 0, failed: 1, unshown: 0 });
  });

  it("counts an image that never arrives as failed after a while", async () => {
    vi.useFakeTimers();
    try {
      const getAsset = vi.fn<(ref: string) => Promise<string>>().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(PNG);
      const { now, retry } = drawTold({ a: REF(1) }, getAsset);
      vi.advanceTimersByTime(IMAGE_PATIENCE_MS);
      expect(now()).toEqual({ loading: 0, failed: 1, unshown: 0 });
      expect(document.querySelector(".note.bad")!.textContent).toBe("a: the image could not be loaded.");
      // Asked for again, it is fetched afresh, not waited on where it was given up on.
      retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(getAsset).toHaveBeenCalledTimes(2);
      images()[0].dispatchEvent(new Event("load"));
      expect(now()).toEqual({ loading: 0, failed: 0, unshown: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("draws an image block's other fields with its picture, counting the images among them", async () => {
    const { now } = drawTold({ type: "image", mimeType: "image/png", image: REF(1), data: `${REF(1)}:base64`, caption: "Draft", thumb: REF(2) }, async () => PNG);
    expect(now()).toEqual({ loading: 2, failed: 0, unshown: 0 });
    // What only says again what the picture is is left out; all else is there.
    expect(Array.from(document.querySelectorAll(".vv-block > .vv-obj > dt"), (each) => each.textContent)).toEqual(["caption", "thumb"]);
    await flush();
    expect(images().map((each) => each.alt)).toEqual(["Image", "thumb"]);

    // A `data` that is anything but the same image's base64 reference is shown -- as the image it
    // stands for -- and a list of such blocks is no gallery, which would leave it out.
    document.body.replaceChildren();
    const other = drawTold([{ type: "image", image: REF(1), data: `${REF(2)}:base64` }, { type: "image", image: REF(1) }], async () => PNG);
    expect(document.querySelector(".vv-gallery")).toBeNull();
    expect(Array.from(document.querySelectorAll(".vv-obj > dt"), (each) => each.textContent)).toEqual(["data"]);
    expect(other.now()).toEqual({ loading: 3, failed: 0, unshown: 0 });
    await flush();
    expect(images().map((each) => each.alt)).toContain("data");
  });

  it("shows a base64 reference standing alone as the image it stands for, and a type someone wrote beside a picture", async () => {
    const { now } = drawTold({ shot: `${REF(1)}:base64` }, async () => PNG);
    expect(now()).toEqual({ loading: 1, failed: 0, unshown: 0 });
    await flush();
    expect(images().map((each) => each.alt)).toEqual(["shot"]);

    // Only a block the gadget kept an image out of has a type known to be the picture's.
    document.body.replaceChildren();
    drawTold({ type: "image", image: REF(1), mimeType: "image/jpeg" }, async () => PNG);
    expect(Array.from(document.querySelectorAll(".vv-block > .vv-obj > dt"), (each) => each.textContent)).toEqual(["mimeType"]);
    expect(document.querySelector(".vv-block > .vv-obj > dd")!.textContent).toBe("image/jpeg");
  });

  it("counts the images it has not started: past the first few, in what is not shown yet, and as JSON", async () => {
    const refs = Array.from({ length: 9 }, (_, i) => REF(i + 1));
    const { now, asJson } = drawTold({ gallery: refs, more: { shot: REF(20) }, deep: { deeper: { deepest: [REF(30)] } } }, async () => PNG);
    // Six of the gallery's nine; "shot", past the first six, waits to be asked for; the deepest is JSON.
    expect(now()).toEqual({ loading: 6, failed: 0, unshown: 5 });
    buttonSaying("Show 3 more")!.click();
    expect(now()).toEqual({ loading: 9, failed: 0, unshown: 2 });
    buttonSaying(`Load image: shot`)!.click();
    expect(now()).toEqual({ loading: 10, failed: 0, unshown: 1 });
    buttonSaying("Show JSON")!.click();
    expect(now()).toEqual({ loading: 0, failed: 0, unshown: 11 });
    expect(asJson()).toBe(true);
  });
});

describe("the image store", () => {
  it("fetches an image once while kept, a few at a time, and again after a failure", async () => {
    let fail = true;
    const getAsset = vi.fn(async (ref: string) => {
      if (ref === REF(99) && fail) throw new Error("Not now.");
      return PNG;
    });
    const store = createImageStore({ getAsset });
    await expect(store.get(REF(99))).rejects.toThrow("Not now.");
    fail = false;
    await expect(store.get(REF(99))).resolves.toBe(PNG);
    await store.get(REF(99));
    expect(getAsset).toHaveBeenCalledTimes(2);

    // Ten asked for at once are fetched three at a time.
    getAsset.mockClear();
    const answers: (() => void)[] = [];
    getAsset.mockImplementation(() => new Promise((resolve) => answers.push(() => resolve(PNG))));
    const all = Promise.all(Array.from({ length: 10 }, (_, i) => store.get(REF(i))));
    expect(getAsset).toHaveBeenCalledTimes(3);
    while (answers.length) {
      answers.shift()!();
      await flush();
    }
    await all;
    expect(getAsset).toHaveBeenCalledTimes(10);
  });
});

describe("giving up on an image", () => {
  it("fetches it afresh next time, frees its place among the fetches, and keeps nothing of a late answer", async () => {
    const late: ((url: string) => void)[] = [];
    const getAsset = vi.fn(async (ref: string) => (ref === REF(9) ? PNG : new Promise<string>((resolve) => { late.push(resolve); })));
    const store = createImageStore({ getAsset });
    // As many stuck as are fetched at once, and given up on.
    const stuck = [1, 2, 3].map((n) => store.get(REF(n)));
    stuck.forEach((image, n) => store.drop(REF(n + 1), image));
    await expect(stuck[0]).rejects.toThrow("The image took too long to arrive.");
    // Another gets its turn at once.
    expect(await store.get(REF(9))).toBe(PNG);
    // And one given up on is asked for afresh; the answer it had been waiting for is let go.
    const again = store.get(REF(1));
    expect(getAsset).toHaveBeenCalledTimes(5);
    late[0]("data:image/png;base64,AAAA");
    late[3](PNG);
    expect(await again).toBe(PNG);
    expect(await store.get(REF(1))).toBe(PNG);
    expect(getAsset).toHaveBeenCalledTimes(5);
  });
});

describe("sameValue", () => {
  it("tells values apart by what they hold", () => {
    expect(sameValue({ a: [1] }, { a: [1] })).toBe(true);
    expect(sameValue({ a: [1] }, { a: [2] })).toBe(false);
    expect(sameValue(undefined, null)).toBe(false);
  });
});

const base64 = (payload: string) => isImageDataUrl(`data:image/png;base64,${payload}`);

describe("telling an image from text", () => {
  it("takes a data URL as an image only with an image type and a payload, base64 that decodes when it says so", () => {
    expect(isImageDataUrl(PNG)).toBe(true);
    expect(isImageDataUrl("data:image/png;name=a.png;base64,iVBO\r\nRw0KGg==\n")).toBe(true);
    expect(isImageDataUrl("data:image/svg+xml;charset=utf-8,%3Csvg%3E")).toBe(true);
    // Padded to a multiple of four, with one or two `=`, or unpadded, which a browser takes too,
    // unless one character is left over, which holds no whole byte.
    expect(["AAAA", "AAA=", "AA==", "AA=\n=", "AAA", "AA", "AAAAAA"].map(base64)).toEqual([true, true, true, true, true, true, true]);
    expect(["AAAA===", "AAAA=", "A===", "AAAAA", "A", "=", "==", "AA=A", ""].map(base64)).toEqual([false, false, false, false, false, false, false, false, false]);
    // A long one is counted in full, whitespace and all, and read at its head and tail.
    expect(base64(`${"A".repeat(99_998)}==`)).toBe(true);
    expect(base64(`${"A".repeat(100_000)}==`)).toBe(false);
    expect(base64(`${"AAAA\n".repeat(25_000)}AA==`)).toBe(true);
    expect(base64(`${"AAAA\n".repeat(25_000)}A==`)).toBe(false);
    expect(base64(`${"A".repeat(100_000)}"}], "next": "`)).toBe(false);
    expect(base64(`<script>${"A".repeat(100_000)}`)).toBe(false);
    // Padding followed, or split, by more whitespace than the tail that is read for the alphabet.
    expect(base64(`${"A".repeat(1_000)}AA=${" ".repeat(300)}=${"\n".repeat(300)}`)).toBe(true);
    expect(base64(`AAAAAA${"\n".repeat(300)}==`)).toBe(true);
    expect(base64(`AAAAA${"\n".repeat(300)}==`)).toBe(false);
    // Percent-encoded base64 is text, though a browser would decode it.
    expect(base64("AAA%3D")).toBe(false);
    expect(base64("AA%3D%3D")).toBe(false);
    // Nothing after the head, or no head at all.
    expect(isImageDataUrl("data:image/png,")).toBe(false);
    expect(isImageDataUrl("data:image/png;")).toBe(false);
    expect(isImageDataUrl("data:image/png")).toBe(false);
    // A type a browser does not show as an image.
    expect(isImageDataUrl("data:image/tiff;base64,iVBORw0KGgo=")).toBe(false);
    expect(isImageDataUrl("data:text/html;base64,PGI+")).toBe(false);
  });

  it("tells an image type, as an MCP image block names one", () => {
    expect(isImageType("image/png")).toBe(true);
    expect(isImageType("image/SVG+XML")).toBe(true);
    expect(isImageType("image/png;base64,")).toBe(false);
    expect(isImageType("text/plain")).toBe(false);
    expect(isImageType(undefined)).toBe(false);
  });

  it("makes a data URL of any SVG text, a lone half of a UTF-16 pair and all", () => {
    expect(svgDataUrl(" <svg>\uDC00\uD83D\uDE00</svg> ")).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent("<svg>\uFFFD\uD83D\uDE00</svg>")}`);
  });
});
