import { describe, expect, test } from "bun:test"

import type { Block } from "./block.ts"
import type { CompactParagraph, Movement } from "./movement.ts"
import { verifyCompact, verifyOutline } from "./verify.ts"
import { countBlockWords, countWords } from "./words.ts"

const words = (count: number, word = "word"): string =>
  Array.from({ length: count }, () => word).join(" ")

const BOUNDS = { end: 10, start: 1 }

const movement = (id: number, start: number, end: number): Movement => ({
  gist: `Gist of movement ${id}.`,
  heading: `Heading ${id}`,
  id,
  range: { end, start },
})

const OUTLINE = [movement(1, 1, 4), movement(2, 5, 5), movement(3, 6, 10)]

const outlineRules = (movements: readonly Movement[]): string[] =>
  verifyOutline(movements, BOUNDS).map(({ rule }) => rule)

describe("countWords", () => {
  test("counts whitespace-separated words", () => {
    expect(countWords("")).toBe(0)
    expect(countWords("   \n ")).toBe(0)
    expect(countWords("one")).toBe(1)
    expect(countWords("  It's a well-known  fact,\nisn't it?  ")).toBe(6)
  })
})

describe("verifyOutline", () => {
  test("returns nothing for a valid outline", () => {
    expect(verifyOutline(OUTLINE, BOUNDS)).toEqual([])
    expect(verifyOutline([movement(1, 1, 10)], BOUNDS)).toEqual([])
  })

  test("flags an outline with no movements", () => {
    expect(outlineRules([])).toEqual(["no-movements"])
  })

  test("flags a cover that does not start at the first block", () => {
    expect(outlineRules([movement(1, 2, 4), movement(2, 5, 10)])).toEqual(["cover-start"])
  })

  test("flags a gap between movements", () => {
    expect(outlineRules([movement(1, 1, 4), movement(2, 6, 10)])).toEqual(["cover-gap"])
  })

  test("flags an overlap between movements", () => {
    expect(outlineRules([movement(1, 1, 5), movement(2, 5, 10)])).toEqual(["cover-overlap"])
  })

  test("flags a cover that stops short of or runs past the last block", () => {
    expect(outlineRules([movement(1, 1, 4), movement(2, 5, 9)])).toEqual(["cover-end"])
    expect(outlineRules([movement(1, 1, 4), movement(2, 5, 11)])).toEqual(["cover-end"])
  })

  test("flags a backwards range", () => {
    expect(outlineRules([movement(1, 1, 4), movement(2, 5, 3), movement(3, 6, 10)])).toEqual([
      "range-backwards",
    ])
  })

  test("flags a range that is not on whole block indices", () => {
    expect(
      outlineRules([
        { ...movement(1, 1, 4), range: { end: 4.5, start: 1 } },
        { ...movement(2, 5, 10), range: { end: 10, start: 5.5 } },
      ])
    ).toEqual(["range-fractional", "range-fractional"])
  })

  test("flags ids that are not the movements' positions", () => {
    expect(outlineRules([movement(1, 1, 4), movement(3, 5, 10)])).toEqual(["movement-id"])
  })

  test("flags an empty heading", () => {
    expect(outlineRules([{ ...movement(1, 1, 10), heading: "  " }])).toEqual(["empty-heading"])
  })

  test("flags a gist over the word limit, and allows one at it", () => {
    expect(outlineRules([{ ...movement(1, 1, 10), gist: words(51) }])).toEqual(["gist-too-long"])
    expect(outlineRules([{ ...movement(1, 1, 10), gist: words(50) }])).toEqual([])
    expect(outlineRules([{ ...movement(1, 1, 10), gist: "" }])).toEqual([])
  })

  test("says which movement broke the rule", () => {
    expect(verifyOutline([movement(1, 1, 4), movement(2, 6, 10)], BOUNDS)).toEqual([
      { message: "movement 2 (6..10) starts at 6, expected 5", rule: "cover-gap" },
    ])
  })
})

// A page whose last block is code: 1000 words in full, 680 as a points prompt shows it.
const CODE_HEAVY: Block[] = [
  { index: 1, kind: "heading", level: 2, text: words(10) },
  { index: 2, kind: "text", level: 0, text: words(290) },
  { index: 3, kind: "text", level: 0, text: words(200) },
  { index: 4, kind: "text", level: 0, text: words(100) },
  { index: 5, kind: "code", level: 0, text: words(400, "code") },
]

describe("countBlockWords", () => {
  test("counts code and tables only as far as they are shown, unless asked for the full count", () => {
    expect(countBlockWords(CODE_HEAVY)).toBe(680)
    expect(countBlockWords(CODE_HEAVY, "shown")).toBe(680)
    expect(countBlockWords(CODE_HEAVY, "full")).toBe(1000)
  })
})

const FIRST = movement(1, 1, 3)
const SECOND = movement(2, 4, 5)

const point = (start: number, end: number, wordCount = 12): CompactParagraph => ({
  range: { end, start },
  text: words(wordCount),
})

const compactRules = (points: readonly CompactParagraph[]): string[] =>
  verifyCompact([
    { movement: FIRST, paragraphs: points },
    { movement: SECOND, paragraphs: [point(4, 4), point(4, 5)] },
  ]).map(({ rule }) => rule)

describe("verifyCompact", () => {
  test("returns nothing for valid points", () => {
    expect(compactRules([point(1, 1), point(2, 3), point(3, 3)])).toEqual([])
    expect(verifyCompact([])).toEqual([])
  })

  test("allows points to share blocks, repeat a range and leave gaps", () => {
    expect(compactRules([point(1, 3), point(1, 3), point(1, 1), point(2, 3), point(2, 2)])).toEqual(
      []
    )
    expect(compactRules([point(1, 1), point(3, 3)])).toEqual([])
  })

  test("flags a movement with no points", () => {
    expect(compactRules([])).toEqual(["no-points"])
  })

  test("flags a point outside its movement", () => {
    expect(compactRules([point(2, 2), point(3, 4)])).toEqual(["range-outside-movement"])
    expect(compactRules([point(0, 2), point(3, 3)])).toEqual(["range-outside-movement"])
  })

  test("flags a point that starts before the point above it", () => {
    expect(compactRules([point(2, 3), point(1, 3)])).toEqual(["range-order"])
    expect(compactRules([point(3, 3), point(1, 1), point(2, 2)])).toEqual([
      "range-order",
      "range-order",
    ])
  })

  test("flags a backwards range", () => {
    expect(compactRules([point(2, 1), point(3, 3)])).toEqual(["range-backwards"])
  })

  test("flags a range that is not on whole block indices", () => {
    expect(compactRules([{ range: { end: 2.5, start: 1.5 }, text: words(9) }])).toEqual([
      "range-fractional",
    ])
  })

  test("flags a point over the word limit, and allows one at it", () => {
    expect(compactRules([point(2, 2, 21)])).toEqual(["point-too-long"])
    expect(compactRules([point(2, 2, 20)])).toEqual([])
  })

  test("flags a point with no text", () => {
    expect(compactRules([point(1, 1), point(2, 2, 0)])).toEqual(["empty-point"])
  })

  test("says which point broke the rule", () => {
    expect(
      verifyCompact([{ movement: FIRST, paragraphs: [point(2, 2, 21), point(3, 3)] }])
    ).toEqual([
      { message: "movement 1 point 1 [2] has 21 words, limit 20", rule: "point-too-long" },
    ])
  })
})
