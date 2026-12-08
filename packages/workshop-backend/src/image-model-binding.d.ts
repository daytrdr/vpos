/** Binding to an AI image model, which makes a picture from a description of one. */
export interface ImageModelBinding {
  /**
   * Make one image. This can take minutes at high quality, and every image made is billed.
   * Throws, saying which in a sentence, if the model refuses the prompt, takes more than five
   * minutes, or the request fails.
   */
  generate(request: ImageRequest): Promise<GeneratedImage>;
}

export type ImageRequest = {
  /** What the image should show, in at most 32,000 characters. */
  prompt: string;

  /** The image's shape: 1024x1024, 1536x1024 or 1024x1536 pixels. Default: `"square"`. */
  shape?: "square" | "landscape" | "portrait";

  /**
   * How much work the model puts in. `"low"` suits drafts; each level costs several times the
   * one below it. Default: `"medium"`.
   */
  quality?: "low" | "medium" | "high";

  /** The file format. Default: `"jpeg"`, the smallest; `"png"` loses no detail. */
  format?: "jpeg" | "png" | "webp";
};

/**
 * An image, as an MCP image block: `data` is the file in base64, so
 * `data:${mimeType};base64,${data}` is its `data:` URL.
 */
export type GeneratedImage = {type: "image", mimeType: string, data: string};
