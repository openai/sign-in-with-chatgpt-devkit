/**
 * Hands an image the page has already loaded to the extension as a data URL, so the panel can show
 * it to the model without fetching it again. The page's copy came with the page's cookies and
 * referrer; a fetch from the extension can be refused where the page's was not.
 */
import type { ImageResponse } from "../messages"

/** The longest side of the picture handed over, in pixels. Larger images are scaled down. */
const MAX_SIDE = 1024
const JPEG_QUALITY = 0.85

const asDataURL = (blob: Blob): Promise<string> => {
  const { promise, reject, resolve } = Promise.withResolvers<string>()
  const reader = new FileReader()
  reader.addEventListener("load", () => resolve(String(reader.result)))
  reader.addEventListener("error", () => reject(reader.error ?? new Error("unreadable image")))
  reader.readAsDataURL(blob)
  return promise
}

// Drawing a cross-origin image served without CORS taints the canvas, and reading a tainted
// canvas is a SecurityError: the page may show such an image but not look at its pixels.
const encode = async (canvas: OffscreenCanvas): Promise<Blob | undefined> => {
  try {
    return await canvas.convertToBlob({ quality: JPEG_QUALITY, type: "image/jpeg" })
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError") {
      return undefined
    }
    throw error
  }
}

/**
 * Draws `image` as it is now, scaled down so that neither side exceeds {@link MAX_SIDE}, and
 * replies with it as a JPEG. An image that has not loaded is not waited for: a lazy image far down
 * the page may never load, and the caller has the image's address to fall back on.
 */
export const readPicture = async (image: HTMLImageElement): Promise<ImageResponse> => {
  const { naturalHeight, naturalWidth } = image
  if (!image.complete || naturalWidth === 0 || naturalHeight === 0) {
    return { ok: false, reason: "not-loaded" }
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(naturalWidth, naturalHeight))
  const width = Math.max(1, Math.round(naturalWidth * scale))
  const height = Math.max(1, Math.round(naturalHeight * scale))
  // An OffscreenCanvas, so nothing is created in the page's document.
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext("2d")
  if (context === null) {
    return { ok: false, reason: "not-loaded" }
  }
  // JPEG has no transparency; without a ground, transparent areas would come out black.
  context.fillStyle = "#fff"
  context.fillRect(0, 0, width, height)
  context.drawImage(image, 0, 0, width, height)
  const blob = await encode(canvas)
  if (blob === undefined) {
    return { ok: false, reason: "tainted" }
  }
  return { dataURL: await asDataURL(blob), height, ok: true, width }
}
