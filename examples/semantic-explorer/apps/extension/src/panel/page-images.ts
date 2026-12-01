/** The browser side of loading a page's images for the model: fetching and re-encoding. */

/** The longest side of an image sent to the model, in pixels. */
export const MAX_IMAGE_SIDE = 1024

const JPEG_QUALITY = 0.8

// Bytes per `String.fromCodePoint` call, well under the engine's argument limit.
const CHUNK = 32_768

/** The most bytes of one image the panel downloads. A larger body is abandoned, not decoded. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024

const PRIVATE_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home.arpa"]

const IPV4 = /^(?<a>\d+)\.(?<b>\d+)\.\d+\.\d+$/u

// An IPv4 address in a range that names this machine, a private network or a link.
const privateIPv4 = (host: string): boolean => {
  const groups = IPV4.exec(host)?.groups
  if (groups === undefined) {
    return false
  }
  const a = Number(groups.a)
  const b = Number(groups.b)
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

/**
 * Whether a host looks like it is on the public web. The panel's fetch is not the page's: with
 * the extension's host access it reaches places the page itself could not read, so a hostname
 * that names this machine or a local network (`localhost`, a private or link-local address, a
 * name with no dot, `.local`, `.internal`, `.lan`) is never fetched from the panel. IPv6
 * literals are not either; images are not served from them in practice.
 */
export const isPublicHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase()
  if (host === "localhost" || host.startsWith("[") || !host.includes(".")) {
    return false
  }
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return false
  }
  return !privateIPv4(host)
}

/**
 * Whether the panel may fetch `src` for the page at `pageURL`: an image of the page's own origin,
 * an image on a public host, or one the page wrote inline as a `data:` URL. Anything else is left
 * to the page, which hands over only pixels it can read itself.
 */
export const mayFetchImage = (src: string, pageURL: string): boolean => {
  if (!URL.canParse(src)) {
    return false
  }
  const url = new URL(src)
  if (url.protocol === "data:") {
    return true
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false
  }
  const page = URL.canParse(pageURL) ? new URL(pageURL) : null
  return url.origin === page?.origin || isPublicHost(url.hostname)
}

/** The part of a fetch response an image download reads. Injected so tests can script it. */
export type ImageResponse = Pick<Response, "body" | "headers" | "ok" | "status" | "url">

/** A fetch, as the panel's image download uses it. */
export type ImageFetch = (src: string, init: RequestInit) => Promise<ImageResponse>

// Reads a body to its end, or throws once it passes `MAX_IMAGE_BYTES`.
const readCapped = async (
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  chunks: Uint8Array<ArrayBuffer>[],
  total: number
): Promise<Uint8Array<ArrayBuffer>[]> => {
  const { done, value } = await reader.read()
  if (done) {
    return chunks
  }
  const size = total + value.byteLength
  if (size > MAX_IMAGE_BYTES) {
    await reader.cancel()
    throw new Error("The image is too large to send.")
  }
  chunks.push(value)
  return await readCapped(reader, chunks, size)
}

/**
 * Fetches an image of the page at `pageURL` from the panel, when `mayFetchImage` allows it.
 * Cookies are not sent: an image that needs the reader's session is asked of the page instead. A
 * redirect that ends somewhere the panel may not fetch from, a response that is not an image, and
 * a body past `MAX_IMAGE_BYTES` all throw, and the page is asked instead.
 */
export const fetchImage = async (
  src: string,
  signal: AbortSignal,
  pageURL: string,
  fetcher: ImageFetch = fetch
): Promise<Blob> => {
  if (!mayFetchImage(src, pageURL)) {
    throw new Error("The panel does not fetch from this address.")
  }
  const response = await fetcher(src, { credentials: "omit", signal })
  const type = response.headers.get("content-type") ?? ""
  const landed = response.url === "" || mayFetchImage(response.url, pageURL)
  if (!response.ok || !landed || !type.startsWith("image/") || response.body === null) {
    await response.body?.cancel()
    throw new Error(`The image answered ${response.status} ${type}.`)
  }
  const chunks = await readCapped(response.body.getReader(), [], 0)
  return new Blob(chunks, { type })
}

const base64Of = (bytes: Uint8Array): string => {
  let binary = ""
  for (let at = 0; at < bytes.length; at += CHUNK) {
    binary += String.fromCodePoint(...bytes.subarray(at, at + CHUNK))
  }
  return btoa(binary)
}

/**
 * Decodes image bytes and re-encodes them as a JPEG data URL no larger than
 * {@link MAX_IMAGE_SIDE} on its longest side, never scaled up, with transparent areas on white.
 */
export const decodeImage = async (blob: Blob): Promise<string> => {
  const bitmap = await createImageBitmap(blob)
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext("2d")
    if (context === null) {
      throw new Error("No 2D canvas to draw the image on.")
    }
    context.fillStyle = "#fff"
    context.fillRect(0, 0, width, height)
    context.drawImage(bitmap, 0, 0, width, height)
    const jpeg = await canvas.convertToBlob({ quality: JPEG_QUALITY, type: "image/jpeg" })
    return `data:image/jpeg;base64,${base64Of(new Uint8Array(await jpeg.arrayBuffer()))}`
  } finally {
    bitmap.close()
  }
}
