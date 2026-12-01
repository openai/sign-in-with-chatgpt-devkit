import { expect, test } from "bun:test"

import type { Block } from "@semantic-explorer/outline/block"

import { MAX_CHECK_CHARS, MIN_CONTENT_CHARS, NO_MARKERS, readinessOf } from "./readiness"

const textOf = (chars: number): Block[] => [
  { index: 1, kind: "heading", level: 1, text: "Title" },
  { index: 2, kind: "text", level: 0, text: "x".repeat(Math.max(0, chars - "Title".length)) },
]

const INTERSTITIAL = { interstitial: true, widget: false }
const WIDGET = { interstitial: false, widget: true }

test("a check's interstitial page is a check, and an article that shares its markup is not", () => {
  // Cloudflare's "Performing security verification" page has about 270 characters.
  expect(readinessOf(INTERSTITIAL, textOf(270))).toBe("challenge")
  expect(readinessOf(INTERSTITIAL, [])).toBe("challenge")
  expect(readinessOf(INTERSTITIAL, textOf(MAX_CHECK_CHARS - 1))).toBe("challenge")
  expect(readinessOf(INTERSTITIAL, textOf(MAX_CHECK_CHARS))).toBe("ready")
})

test("a captcha widget is a check only on a page with next to no text", () => {
  expect(readinessOf(WIDGET, textOf(MIN_CONTENT_CHARS - 1))).toBe("challenge")
  // An article with a comment form protected by a captcha is the article.
  expect(readinessOf(WIDGET, textOf(MIN_CONTENT_CHARS))).toBe("ready")
})

test("without a check, little text is thin and enough is ready", () => {
  expect(readinessOf(NO_MARKERS, [])).toBe("thin")
  expect(readinessOf(NO_MARKERS, textOf(MIN_CONTENT_CHARS - 1))).toBe("thin")
  expect(readinessOf(NO_MARKERS, textOf(MIN_CONTENT_CHARS))).toBe("ready")
})

test("image captions do not make a shell of pictures read as text", () => {
  const gallery: Block[] = Array.from({ length: 20 }, (_, at) => ({
    index: at + 1,
    kind: "image",
    level: 0,
    text: "A long caption that describes a photograph in some detail",
  }))
  expect(readinessOf(NO_MARKERS, gallery)).toBe("thin")
})
