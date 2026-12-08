// What the Workflow gadget's server keeps an image as, and hands it on as (../files/lib/assets.ts).
import { describe, expect, it } from "vitest";
import { handOutImages, liftImages } from "../files/lib/assets.ts";
import type { JsonValue } from "../files/lib/protocol.ts";

const BASE64 = "iVBORw0KGgo=";
const block = { type: "image", mimeType: "image/png", data: BASE64 };

/** `value` lifted, and what reads the images it was lifted of. */
async function lifted(value: JsonValue) {
  const { value: kept, images } = await liftImages(value);
  return { kept, images, read: async (hash: string) => images.get(hash) };
}

describe("liftImages", () => {
  // The reference would go where the block already holds something of its own, which a later step
  // may read: such a block is left alone, its data the text it is.
  it("leaves a block that has an image field of its own as it is", async () => {
    const own = { ...block, image: "original metadata" };
    const { kept, images } = await lifted(own);
    expect(kept).toEqual(own);
    expect(images.size).toBe(0);
  });

  it("keeps a block's data as a base64 reference beside the reference to show it by", async () => {
    const { kept, images } = await lifted(block);
    const [hash] = images.keys();
    expect(kept).toEqual({ type: "image", mimeType: "image/png", data: `asset:${hash}:base64`, image: `asset:${hash}` });
    expect(images.get(hash)).toBe(`data:image/png;base64,${BASE64}`);
  });
});

describe("handOutImages", () => {
  // A setting written when a block's data was the base64 text builds a data URL around it, and
  // still builds the same one.
  it("puts the base64 text where a base64 reference stands within longer text", async () => {
    const { kept, read } = await lifted({ art: block });
    const art = (kept as { art: { mimeType: string; data: string; image: string } }).art;
    expect(await handOutImages([`data:${art.mimeType};base64,${art.data}`, `${art.data} and ${art.data}`], read)).toEqual([
      `data:image/png;base64,${BASE64}`,
      `${BASE64} and ${BASE64}`,
    ]);
    // A plain reference within text is text, and so is a base64 reference to an image not kept.
    const gone = "asset:00000000000000000000000000000000:base64";
    expect(await handOutImages([`see ${art.image}`, `x${gone}`], read)).toEqual([`see ${art.image}`, `x${gone}`]);
  });

  it("hands a whole block out as it came in, and each reference standing alone as what it stands for", async () => {
    const { kept, read } = await lifted({ art: block });
    const art = (kept as { art: { data: string; image: string } }).art;
    expect(await handOutImages([art, art.data, art.image] as JsonValue, read)).toEqual([block, BASE64, `data:image/png;base64,${BASE64}`]);
  });
});
