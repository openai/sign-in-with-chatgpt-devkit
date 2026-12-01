import { describe, expect, test } from "bun:test"

import type { Block } from "./block.ts"
import { DEFAULT_COMPACT_PART_WORDS, MAX_COMPACT_PARTS, planCompactParts } from "./compact-parts.ts"
import type { BlockRange } from "./movement.ts"

const words = (count: number): string => Array.from({ length: count }, () => "word").join(" ")

/** Builds blocks from a spec like `h3 p4`: a level-3 heading, 4 paragraphs of 100 words. */
const page = (spec: string): Block[] => {
  const blocks: Block[] = []

  for (const part of spec.split(" ")) {
    const count = Number(part.slice(1))

    if (part.startsWith("h")) {
      blocks.push({ index: blocks.length + 1, kind: "heading", level: count, text: "Heading" })
    } else {
      for (let item = 0; item < count; item += 1) {
        blocks.push({ index: blocks.length + 1, kind: "text", level: 0, text: words(100) })
      }
    }
  }

  return blocks
}

/** Plans a movement's parts and checks that they are consecutive and cover it exactly. */
// The tests plan at 600 words a part, which their small pages are sized for.
const parts = (
  blocks: readonly Block[],
  movement: BlockRange,
  maxPartWords = 600
): BlockRange[] => {
  const planned = planCompactParts(blocks, movement, maxPartWords)
  let expectedStart = movement.start

  for (const part of planned) {
    expect(part.start).toBe(expectedStart)
    expect(part.end).toBeGreaterThanOrEqual(part.start)
    expectedStart = part.end + 1
  }

  expect(expectedStart).toBe(movement.end + 1)

  return planned
}

describe("planCompactParts", () => {
  test("keeps a movement within the limit as one part", () => {
    const blocks = page("h2 p5 h3 p1")

    expect(DEFAULT_COMPACT_PART_WORDS).toBe(1500)
    expect(planCompactParts(page("p15"), { end: 15, start: 1 })).toEqual([{ end: 15, start: 1 }])
    expect(planCompactParts(page("p20"), { end: 20, start: 1 })).toHaveLength(2)
    expect(parts(blocks, { end: 8, start: 1 })).toEqual([{ end: 8, start: 1 }])
  })

  test("plans only the movement's own blocks", () => {
    const blocks = page("p20")

    expect(parts(blocks, { end: 9, start: 6 })).toEqual([{ end: 9, start: 6 }])
  })

  test("cuts a long movement right before its sub-headings", () => {
    const blocks = page("h2 p4 h3 p4 h3 p4 h3 p4")

    expect(parts(blocks, { end: 20, start: 1 })).toEqual([
      { end: 5, start: 1 },
      { end: 10, start: 6 },
      { end: 15, start: 11 },
      { end: 20, start: 16 },
    ])
  })

  test("packs short sections together up to the limit", () => {
    const blocks = page("h2 p2 h3 p2 h3 p2 h3 p2")

    expect(parts(blocks, { end: 12, start: 1 })).toEqual([
      { end: 6, start: 1 },
      { end: 12, start: 7 },
    ])
  })

  test("cuts between blocks when the movement has no headings", () => {
    const blocks = page("p14")

    expect(parts(blocks, { end: 14, start: 1 })).toEqual([
      { end: 6, start: 1 },
      { end: 12, start: 7 },
      { end: 14, start: 13 },
    ])
  })

  test("folds a small tail into the part before it", () => {
    const blocks = page("p13")

    expect(parts(blocks, { end: 13, start: 1 })).toEqual([
      { end: 6, start: 1 },
      { end: 13, start: 7 },
    ])
  })

  test("uses larger parts when the limit would give too many", () => {
    const blocks = page("p80")
    const planned = parts(blocks, { end: 80, start: 1 })

    expect(planned.length).toBeLessThanOrEqual(MAX_COMPACT_PARTS)
    expect(planned.length).toBeGreaterThan(1)
  })

  test("splits at the limit it is given", () => {
    const blocks = page("p12")

    expect(parts(blocks, { end: 12, start: 1 }, 400)).toHaveLength(3)
    expect(parts(blocks, { end: 12, start: 1 }, 2000)).toHaveLength(1)
  })

  test("keeps a heading with the subsections it introduces", () => {
    // Block 4 heads a section whose first subsection, block 5, is too big to share a part.
    const blocks = page("h2 p3 h3 h4 p7 h4 p5")
    const planned = parts(blocks, { end: blocks.length, start: 1 })

    expect(planned.map(({ start }) => start)).toContain(5)
    expect(planned.map(({ end }) => end)).not.toContain(5)

    for (const { end } of planned.slice(0, -1)) {
      expect(blocks[end - 1]?.kind).toBe("text")
    }
  })

  test("keeps consecutive headings with their text when heading levels decrease", () => {
    const blocks = page("p4 h3 h2 p4")

    expect(parts(blocks, { end: blocks.length, start: 1 }, 450)).toEqual([
      { end: 4, start: 1 },
      { end: 10, start: 5 },
    ])
  })

  test("treats a part size that is zero, negative or not a number as one word", () => {
    const blocks = page("p6")

    for (const size of [0, -1, Number.NaN]) {
      const planned = parts(blocks, { end: 6, start: 1 }, size)

      expect(planned.length).toBeGreaterThan(1)
      expect(planned.length).toBeLessThanOrEqual(MAX_COMPACT_PARTS)
    }
  })

  test("plans around heading levels that are not whole numbers from 1 to 6", () => {
    const blocks = page("p4 h2 p4 p4").map((block) =>
      block.kind === "heading" ? { ...block, level: Number.NaN } : block
    )

    expect(parts(blocks, { end: blocks.length, start: 1 }).length).toBeGreaterThan(1)
  })

  test("splits text in a script written without spaces by its words", () => {
    const paragraph = "吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。".repeat(8)
    const blocks: Block[] = Array.from({ length: 40 }, (_, position) => ({
      index: position + 1,
      kind: "text",
      level: 0,
      text: paragraph,
    }))

    expect(parts(blocks, { end: 40, start: 1 }).length).toBeGreaterThan(1)
  })

  test("plans a 20,000-block movement without measuring runs again and again", () => {
    const blocks: Block[] = Array.from({ length: 20_000 }, (_, position) => ({
      index: position + 1,
      kind: "list-item",
      level: 0,
      text: "alpha beta gamma delta epsilon",
    }))
    const started = performance.now()

    expect(parts(blocks, { end: 20_000, start: 1 })).toHaveLength(MAX_COMPACT_PARTS)
    // About five seconds when every packing step re-counted the words of the run so far.
    expect(performance.now() - started).toBeLessThan(1000)
  })

  test("returns the movement itself when it has no blocks in the list", () => {
    expect(planCompactParts([], { end: 4, start: 2 })).toEqual([{ end: 4, start: 2 }])
  })
})
