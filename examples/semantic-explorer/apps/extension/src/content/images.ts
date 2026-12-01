/**
 * Rules about images: which ones are content, where their bytes come from, and what identifies
 * them. `<img>` elements are never forms, so their own properties are read directly.
 */
import { attributeOf, baseURIOf, closest, query, rectOf } from "./dom"
import type { Rules } from "./dom-rules"
import { isExcludedInline, wordsNamed } from "./dom-rules"
import { firstSrcsetURL } from "./srcset"

/**
 * What an image is to the extractor: "content" becomes a block of its own; "label" is too small
 * for that but its alt text may stand in for text (a title drawn as a picture); "none" is
 * decoration, chrome or a link's thumbnail.
 */
export type ImageUse = "content" | "label" | "none"

/** Both rendered sides must be at least this long, in CSS pixels, for an image to be content. */
const MIN_SIDE = 160
/** A data URL shorter than this is a placeholder or a tracking pixel, not a picture. */
const MIN_DATA_URL = 2000
/** A data URL longer than this is left out of the block; the page still has the pixels. */
const MAX_DATA_URL = 200_000
/** How much of a data URL identifies it, with its length. */
const DATA_URL_KEY = 256

// Class and id words that mark an image as furniture however large it is drawn.
const FURNITURE = new Set([
  "avatar",
  "badge",
  "emoji",
  "gravatar",
  "icon",
  "spacer",
  "spinner",
  "sprite",
])
const IMAGE_FILE = /\.(?:avif|bmp|gif|jpe?g|png|svg|tiff?|webp)$/iu

const isDecorative = (image: HTMLImageElement): boolean => {
  const role = attributeOf(image, "role")
  return (
    attributeOf(image, "aria-hidden") === "true" ||
    ((role === "presentation" || role === "none") && image.alt.trim() === "") ||
    wordsNamed(`${attributeOf(image, "class") ?? ""} ${attributeOf(image, "id") ?? ""}`, FURNITURE)
      .length > 0
  )
}

// The size the reader sees, not the file's: a large photograph shown as a thumbnail is a thumbnail.
const isLargeEnough = (image: HTMLImageElement): boolean => {
  const rect = rectOf(image)
  return Math.min(rect.width, rect.height) >= MIN_SIDE
}

const absolute = (value: string | null): string => {
  if (value === null || value.trim() === "") {
    return ""
  }
  const base = baseURIOf(document)
  return URL.canParse(value, base) ? new URL(value, base).href : ""
}

const firstCandidate = (srcset: string | null): string =>
  absolute(srcset === null ? null : firstSrcsetURL(srcset))

const isPlaceholder = (url: string): boolean => url.startsWith("data:") && url.length < MIN_DATA_URL

/**
 * The URLs the markup declares for the image, best first: `src`, a lazy loader's `data-src`, then
 * the first `srcset` candidate of the image or of its `<picture>`. They depend only on the markup,
 * not on what has loaded or how wide the viewport is.
 */
const declaredSources = (image: HTMLImageElement): string[] => {
  const picture = closest(image, "picture")
  const source = picture === null ? null : query(picture, "source[srcset]")
  return [
    // The `src` property resolves the attribute but hands back an address it cannot parse as is.
    absolute(attributeOf(image, "src")),
    absolute(attributeOf(image, "data-src")),
    firstCandidate(attributeOf(image, "srcset")),
    firstCandidate(source === null ? null : attributeOf(source, "srcset")),
  ].filter((url) => url !== "" && !isPlaceholder(url))
}

const isUsable = (url: string): boolean =>
  ((url.startsWith("https://") || url.startsWith("http://")) && URL.canParse(url)) ||
  (url.startsWith("data:image/") && url.length >= MIN_DATA_URL && url.length <= MAX_DATA_URL)

/**
 * Where the image's bytes can be fetched from: the URL the browser chose from `srcset` and
 * `<picture>` when it has one, else what the markup declares. `undefined` when there is no http(s)
 * or modest data URL, as for a `blob:` image.
 */
export const imageSource = (image: HTMLImageElement): string | undefined =>
  [image.currentSrc, ...declaredSources(image)].find((url) => isUsable(url))

/**
 * What identifies the image for the fingerprint: its declared URL without the query string, which
 * on image CDNs is a signature that changes with every page load. Unlike {@link imageSource} it is
 * the same before and after the image loads and at every viewport width.
 */
export const imageIdentity = (image: HTMLImageElement): string => {
  const [declared] = declaredSources(image)
  if (declared === undefined) {
    return ""
  }
  if (declared.startsWith("data:")) {
    return `${declared.slice(0, DATA_URL_KEY)}#${declared.length}`
  }
  const url = new URL(declared)
  return url.origin + url.pathname
}

// A linked image is content when the link opens the picture itself (a lightbox, a file page); a
// link to anywhere else makes it that page's thumbnail.
const opensItself = (image: HTMLImageElement, link: Element): boolean => {
  if (!(link instanceof HTMLAnchorElement) || !URL.canParse(link.href)) {
    return false
  }
  const target = new URL(link.href)
  return IMAGE_FILE.test(target.pathname) || declaredSources(image).includes(target.href)
}

/**
 * How the extractor uses `image`. `captioned` is true for the image of a `<figure>` with a
 * caption, which is content whatever it links to.
 */
export const imageUse = (image: HTMLImageElement, captioned: boolean, rules: Rules): ImageUse => {
  if (isExcludedInline(image, rules) || isDecorative(image)) {
    return "none"
  }
  if (!isLargeEnough(image)) {
    return "label"
  }
  // A stretched placeholder with nothing behind it is a spacer.
  if (isPlaceholder(image.src) && declaredSources(image).length === 0) {
    return "none"
  }
  const link = closest(image, "a[href]")
  return captioned || link === null || opensItself(image, link) ? "content" : "none"
}
