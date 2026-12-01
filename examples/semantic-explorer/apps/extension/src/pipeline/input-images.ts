import type { InputImage } from "@semantic-explorer/outline/block-line"

import type { ImageSource } from "./image-loader"
import type { ModelRequest } from "./model-stream"

/** What the outline, gist and points renderers return: canonical `<content>`, `<instructions>`/`<tips>`, images, and key. */
export type RenderedInput = {
  readonly content: string
  readonly task: string
  readonly images: readonly InputImage[]
  readonly cacheKey: string
}

const pageRequest = (
  instructions: string,
  rendered: RenderedInput,
  images?: readonly string[]
): ModelRequest => {
  const base: ModelRequest = {
    content: rendered.content,
    input: rendered.task,
    instructions,
    promptCacheKey: `osz:page:${rendered.cacheKey}`,
  }
  return images === undefined ? base : { ...base, images }
}

/**
 * Builds a request whose input may carry images. `render` renders the input with the renderer's
 * own image cap when given `undefined`, and with none when given 0.
 *
 * If any image cannot be loaded, the input is rendered again without images and sent as text:
 * leaving out one image would make the `(image N)` numbers after it point at the wrong picture.
 * An input with no images is not delayed at all.
 */
export const requestWithImages = async (
  loadImages: ImageSource,
  signal: AbortSignal,
  instructions: string,
  render: (maxImages: number | undefined) => RenderedInput
): Promise<ModelRequest> => {
  const rendered = render(undefined)
  if (rendered.images.length === 0) {
    return pageRequest(instructions, rendered)
  }
  const images = await loadImages(rendered.images, signal)
  return images === null
    ? pageRequest(instructions, render(0))
    : pageRequest(instructions, rendered, images)
}
