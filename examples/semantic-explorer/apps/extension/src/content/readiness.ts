/**
 * Whether what a page shows is its content yet. A bot check stands in front of some pages (the
 * article loads only after it passes), and an app shell has next to no text until its script
 * renders the page. Either way an outline of what is there now would be an outline of nothing.
 * The elements that give a check away are found by `check-markers.ts`.
 */
import type { Block } from "@semantic-explorer/outline/block"

import type { Readiness } from "../messages"

/**
 * Under this many characters of text the page may not have rendered yet. A Cloudflare check page
 * has about 270; an abstract page, a short post or a product page has well over this, so a page
 * that settles below it is simply short and is outlined as it is once it has stopped changing.
 */
export const MIN_CONTENT_CHARS = 500

/**
 * Over this many characters a page is its content even with a check's element in it. Check pages
 * carry a few hundred; the ids they use (`challenge-form`) are words any site may use too, and a
 * full article that happens to match must not wait for a check that is not there.
 */
export const MAX_CHECK_CHARS = 2000

/**
 * The bot-check elements found in a document: those only a check's interstitial page has, and
 * captcha widgets, which ordinary pages carry too (a login or comment form).
 */
export type CheckMarkers = { readonly interstitial: boolean; readonly widget: boolean }

/** A document without a root element has no check on it either. */
export const NO_MARKERS: CheckMarkers = { interstitial: false, widget: false }

const textChars = (blocks: readonly Block[]): number => {
  let chars = 0
  for (const block of blocks) {
    if (block.kind !== "image") {
      chars += block.text.length
    }
  }
  return chars
}

/**
 * What the page is, from its bot-check elements and the text extraction found in it. An
 * interstitial's element counts as a check on a page of check-page length, a captcha widget only
 * on a page with next to no text.
 */
export const readinessOf = (markers: CheckMarkers, blocks: readonly Block[]): Readiness => {
  const chars = textChars(blocks)
  if (markers.interstitial && chars < MAX_CHECK_CHARS) {
    return "challenge"
  }
  if (chars >= MIN_CONTENT_CHARS) {
    return "ready"
  }
  return markers.widget ? "challenge" : "thin"
}
