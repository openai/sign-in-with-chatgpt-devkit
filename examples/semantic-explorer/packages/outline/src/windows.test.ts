import { describe, expect, test } from "bun:test"

import type { Block } from "./block.ts"
import type { BlockRange, Movement } from "./movement.ts"
import { createOutlineParser } from "./outline-parser.ts"
import { outlineLineChars } from "./outline-prompt.ts"
import type { OutlineWindow } from "./outline-prompt.ts"
import { verifyOutline } from "./verify.ts"
import {
  DEFAULT_WINDOW_PLAN,
  mergeWindowOutlines,
  pageMovementTarget,
  planWindows,
} from "./windows.ts"
import type { WindowPlan } from "./windows.ts"

const words = (count: number): string => Array.from({ length: count }, () => "word").join(" ")

const windowBlockChars = (
  blocks: readonly Block[],
  window: OutlineWindow,
  maxBlockChars: number
): number =>
  blocks
    .filter((block) => block.index >= window.range.start && block.index <= window.range.end)
    .reduce((sum, block) => sum + outlineLineChars(block, maxBlockChars), 0)

const fail = (): never => {
  throw new Error("expected a window")
}

/**
 * Builds a page from a spec like `h2 p5 l40`: a level-2 heading, 5 paragraphs of 100 words, 40
 * list items of 10 words.
 */
const page = (spec: string): Block[] => {
  const blocks: Block[] = []
  const add = (kind: Block["kind"], level: number, text: string): void => {
    blocks.push({ index: blocks.length + 1, kind, level, text })
  }

  for (const part of spec.split(" ")) {
    const count = Number(part.slice(1))

    if (part.startsWith("h")) {
      add("heading", count, `Heading ${blocks.length + 1}`)
    } else {
      for (let item = 0; item < count; item += 1) {
        add(part.startsWith("l") ? "list-item" : "text", 0, words(part.startsWith("l") ? 10 : 100))
      }
    }
  }

  return blocks
}

/** Plans a page and checks what every plan must satisfy: consecutive windows that hold every block. */
const plan = (blocks: readonly Block[], overrides: Partial<WindowPlan> = {}): OutlineWindow[] => {
  const windows = planWindows(blocks, { ...DEFAULT_WINDOW_PLAN, ...overrides })
  let expectedStart = 1

  for (const [position, window] of windows.entries()) {
    expect(window.range.start).toBe(expectedStart)
    expect(window.range.end).toBeGreaterThanOrEqual(window.range.start)
    expect(window.part).toBe(position + 1)
    expect(window.parts).toBe(windows.length)
    expect(window.movementTarget).toBeGreaterThanOrEqual(1)
    expectedStart = window.range.end + 1
  }

  expect(expectedStart).toBe(blocks.length + 1)

  return windows
}

const starts = (windows: readonly OutlineWindow[]): number[] =>
  windows.map(({ range }) => range.start)

const targets = (windows: readonly OutlineWindow[]): number[] =>
  windows.map(({ movementTarget }) => movementTarget)

const total = (numbers: readonly number[]): number => {
  let sum = 0

  for (const number of numbers) {
    sum += number
  }

  return sum
}

describe("pageMovementTarget", () => {
  test("grows with the square root of the page's length", () => {
    expect(pageMovementTarget(page("p8"))).toBe(4)
    expect(pageMovementTarget(page("p22"))).toBe(6)
    expect(pageMovementTarget(page("p120"))).toBe(14)
  })

  test("stays between 2 and 24", () => {
    expect(pageMovementTarget(page("p2"))).toBe(2)
    expect(pageMovementTarget(page("p900"))).toBe(24)
  })

  test("never asks for more movements than the page has blocks", () => {
    const oneLongBlock: Block[] = [{ index: 1, kind: "text", level: 0, text: words(60_000) }]

    expect(pageMovementTarget(oneLongBlock)).toBe(1)
    expect(pageMovementTarget(page("p1"))).toBe(1)
  })

  test("counts text in a script written without spaces by its words", () => {
    const paragraph = "吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。".repeat(8)
    const blocks: Block[] = Array.from({ length: 100 }, (_, position) => ({
      index: position + 1,
      kind: "text",
      level: 0,
      text: paragraph,
    }))

    // By whitespace this page would be 100 words and get the minimum.
    expect(pageMovementTarget(blocks)).toBeGreaterThan(10)
  })

  test("counts a long list for a quarter of its words", () => {
    // 2,000 words of prose and 4,000 words of list items weigh as 3,000 words.
    expect(pageMovementTarget(page("p20 l400"))).toBe(pageMovementTarget(page("p30")))
  })
})

describe("image blocks in planning", () => {
  test("counts an image for about a paragraph, whatever its caption", () => {
    const figures: Block[] = Array.from({ length: 40 }, (_, position) => ({
      index: position + 1,
      kind: "image",
      level: 0,
      src: "https://example.org/figure.png",
      text: "(image)",
    }))

    // Forty one-word captions would be the minimum of two; forty figures are a page.
    expect(pageMovementTarget(figures)).toBe(5)
  })
})

describe("planWindows", () => {
  test("returns no windows for no blocks", () => {
    expect(planWindows([])).toEqual([])
  })

  test("keeps a short page in one window that asks for the page's target", () => {
    const blocks = page("h1 p3 h2 p3 h2 p3 h2 p3")

    expect(pageMovementTarget(blocks)).toBe(4)
    expect(plan(blocks)).toEqual([
      { gists: "inline", movementTarget: 4, part: 1, parts: 1, range: { end: 16, start: 1 } },
    ])
  })

  test("splits a headed page so each window yields about two movements", () => {
    // 6,400 words in 16 sections: a target of 10 movements, so windows of at most two.
    const blocks = page(Array.from({ length: 16 }, () => "h2 p4").join(" "))
    const windows = plan(blocks)

    expect(pageMovementTarget(blocks)).toBe(10)
    expect(starts(windows)).toEqual([1, 16, 31, 46, 61, 76])
    expect(targets(windows)).toEqual([2, 2, 2, 2, 1, 1])
  })

  test("shares the page's movement target among the windows by their length", () => {
    const blocks = page("h2 p30 h2 p10 h2 p10 h2 p10 h2 p4")
    const windows = plan(blocks)

    expect(total(targets(windows))).toBe(pageMovementTarget(blocks))
    expect(targets(windows)[0]).toBeGreaterThan(targets(windows).at(-1) ?? 0)
  })

  test("distributes the page target within each window's block count", () => {
    const blocks = [5000, 10, 10, 10, 10, 10, 10, 10].map((count, position) => ({
      index: position + 1,
      kind: "text" as const,
      level: 0,
      text: words(count),
    }))
    const windows = plan(blocks, { maxWindowChars: 309 })

    expect(total(targets(windows))).toBe(pageMovementTarget(blocks))
  })

  test("reserves a movement for a light window before allocating the page target", () => {
    const blocks = Array.from({ length: 30 }, (_, position) => ({
      index: position + 1,
      kind: "text" as const,
      level: 0,
      text: position < 20 ? "x ".repeat(100) : "x".repeat(300),
    }))

    expect(total(targets(plan(blocks, { maxWindowChars: 3500 })))).toBe(pageMovementTarget(blocks))
  })

  test("cuts only right before headings, at the shallowest level first", () => {
    // The h3s would give more even windows, but each h2 section fits, so only h2s are cut at.
    const blocks = page("h2 p2 h3 p2 h3 p3 h2 p3 h3 p2 h3 p2 h2 p2 h3 p3 h3 p2")
    const windows = plan(blocks)

    expect(starts(windows)).toEqual([1, 11, 21])

    for (const { range } of windows.slice(1)) {
      expect(blocks[range.start - 1]).toMatchObject({ kind: "heading", level: 2 })
    }
  })

  test("cuts an oversized section at the next level down", () => {
    const blocks = page("h2 p4 h2 p10 h3 p20 h3 p20 h2 p4")
    const windows = plan(blocks)
    const levels = windows.map(({ range }) => blocks[range.start - 1]?.level)

    expect(levels).toContain(3)
    expect(starts(windows)).toContain(6)
  })

  test("never cuts unheaded prose for speed", () => {
    const blocks = page("p120")

    expect(plan(blocks)).toEqual([
      { gists: "separate", movementTarget: 14, part: 1, parts: 1, range: { end: 120, start: 1 } },
    ])
  })

  test("keeps a long unheaded section whole inside a headed page", () => {
    const blocks = page("h2 p6 h2 p60 h2 p6")
    const windows = plan(blocks)

    expect(windows.map(({ range }) => range)).toEqual([
      { end: 7, start: 1 },
      { end: 68, start: 8 },
      { end: 75, start: 69 },
    ])
    expect(targets(windows)).toEqual([1, 9, 1])
  })

  test("cuts unheaded prose only when a call would be over the size limit", () => {
    const blocks = page("p40")
    const windows = plan(blocks, { maxBlockChars: 300, maxWindowChars: 4000 })

    expect(windows.length).toBeGreaterThan(2)

    for (const window of windows) {
      expect(windowBlockChars(blocks, window, 300)).toBeLessThanOrEqual(4000)
    }
  })

  test("gives a block that is over the size limit by itself its own window", () => {
    const blocks = page("p3")
    const windows = plan(blocks, { maxBlockChars: 300, maxWindowChars: 200 })

    expect(windows.map(({ range }) => range)).toEqual([
      { end: 1, start: 1 },
      { end: 2, start: 2 },
      { end: 3, start: 3 },
    ])
  })

  test("never plans more windows than the limit", () => {
    const blocks = page(Array.from({ length: 40 }, () => "h2 p12").join(" "))

    expect(plan(blocks).length).toBeLessThanOrEqual(DEFAULT_WINDOW_PLAN.maxWindows)
    expect(plan(blocks, { maxWindows: 3 }).length).toBeLessThanOrEqual(3)
    expect(plan(blocks, { maxWindows: 1 })).toHaveLength(1)
  })

  test("keeps to the window limit even when calls must grow past the size limit", () => {
    // 3,600 paragraphs of about 600 characters: far more than eight calls of the size limit hold.
    const blocks: Block[] = Array.from({ length: 3600 }, (_, position) => ({
      index: position + 1,
      kind: "text",
      level: 0,
      text: `${"x".repeat(400)} ${words(40)}`,
    }))
    const windows = plan(blocks)

    expect(windows).toHaveLength(DEFAULT_WINDOW_PLAN.maxWindows)
    expect(
      windowBlockChars(blocks, windows[0] ?? fail(), DEFAULT_WINDOW_PLAN.maxBlockChars)
    ).toBeGreaterThan(DEFAULT_WINDOW_PLAN.maxWindowChars)
    expect(plan(page("p40"), { maxWindowChars: 1000, maxWindows: 2 })).toHaveLength(2)
  })

  test("treats limits that are zero, negative or not a number as the least that works", () => {
    const blocks = page(Array.from({ length: 16 }, () => "h2 p4").join(" "))

    for (const broken of [0, -3, Number.NaN]) {
      expect(plan(blocks, { maxWindows: broken })).toHaveLength(1)
      expect(plan(blocks, { movementsPerWindow: broken }).length).toBeGreaterThan(1)
      expect(plan(blocks, { maxWindowChars: broken }).length).toBeLessThanOrEqual(8)
    }
  })

  test("keeps a section heading with the subsections it introduces", () => {
    // The heading at block 10 is directly followed by its first subsection, which fills a window.
    const blocks = page("h1 p3 h2 p4 h2 h3 p20 h3 p20 h2 p6")
    const windows = plan(blocks)

    expect(blocks[9]).toMatchObject({ kind: "heading", level: 2 })
    expect(blocks[10]).toMatchObject({ kind: "heading", level: 3 })
    expect(starts(windows)).toContain(10)
    expect(starts(windows)).not.toContain(11)

    for (const { range } of windows.slice(0, -1)) {
      expect(blocks[range.end - 1]?.kind).toBe("text")
    }
  })

  test("keeps a section's short introduction with its subsections too", () => {
    const blocks = page("h1 p3 h2 p4 h2 p1 h3 p20 h3 p20 h2 p6")
    const windows = plan(blocks, { separateGistsFrom: Number.POSITIVE_INFINITY })

    expect(blocks[9]).toMatchObject({ kind: "heading", level: 2 })
    expect(blocks[11]).toMatchObject({ kind: "heading", level: 3 })
    expect(starts(windows)).toContain(10)
    expect(starts(windows)).not.toContain(12)
  })

  test("never asks a window for more movements than it has blocks", () => {
    const longBlocks: Block[] = [5000, 5000, 5000].map((count, position) => ({
      index: position + 1,
      kind: "text",
      level: 0,
      text: words(count),
    }))

    expect(plan(longBlocks)).toEqual([
      { gists: "inline", movementTarget: 3, part: 1, parts: 1, range: { end: 3, start: 1 } },
    ])
    expect(plan(longBlocks.slice(0, 1))).toEqual([
      { gists: "inline", movementTarget: 1, part: 1, parts: 1, range: { end: 1, start: 1 } },
    ])
  })

  test("plans around heading levels that are not whole numbers from 1 to 6", () => {
    const blocks = page(Array.from({ length: 16 }, () => "h2 p4").join(" ")).map(
      (block, position) =>
        block.kind === "heading"
          ? { ...block, level: [Number.NaN, -2, 0, 2 ** 31, 2.5][position % 5] ?? 2 }
          : block
    )

    expect(plan(blocks).length).toBeGreaterThan(1)
  })

  test("folds a small trailing section into the window before it", () => {
    const blocks = page("h2 p16 h2 p16 h2 p16 h2 p16 h2 p1")
    const windows = plan(blocks)

    expect(windows.at(-1)?.range.end).toBe(blocks.length)
    expect(windows.at(-1)?.range.start).toBeLessThan(blocks.length - 1)
  })

  test("aims for more, smaller windows when asked for fewer movements in each", () => {
    const blocks = page(Array.from({ length: 12 }, () => "h2 p6").join(" "))

    expect(plan(blocks, { movementsPerWindow: 1 }).length).toBeGreaterThan(
      plan(blocks, { movementsPerWindow: 4 }).length
    )
  })
})

const outlineOf = (window: BlockRange, output: string): Movement[] => {
  const parser = createOutlineParser(window)
  parser.push(output)
  parser.end()

  return parser.movements()
}

const strategies = (windows: readonly OutlineWindow[]): string[] =>
  windows.map(({ gists }) => gists)

describe("where a window's gists come from", () => {
  test("keeps gists in the outline call on a headed page cut into small windows", () => {
    const windows = plan(page(Array.from({ length: 16 }, () => "h2 p4").join(" ")))

    expect(windows.length).toBeGreaterThan(1)
    expect(new Set(strategies(windows))).toEqual(new Set(["inline"]))
  })

  test("keeps gists in the outline call on a short unheaded page", () => {
    expect(plan(page("p22"))).toEqual([
      { gists: "inline", movementTarget: 6, part: 1, parts: 1, range: { end: 22, start: 1 } },
    ])
  })

  test("asks for separate gists from seven movements in one window", () => {
    expect(strategies(plan(page("p27")))).toEqual(["inline"])
    expect(plan(page("p28"))).toEqual([
      { gists: "separate", movementTarget: 7, part: 1, parts: 1, range: { end: 28, start: 1 } },
    ])
  })

  test("asks for separate gists only for the unheaded stretch of a headed page", () => {
    const windows = plan(page("h2 p6 h2 p60 h2 p6"))

    expect(targets(windows)).toEqual([1, 9, 1])
    expect(strategies(windows)).toEqual(["inline", "separate", "inline"])
  })

  test("follows the threshold it is given", () => {
    expect(strategies(plan(page("p120"), { separateGistsFrom: Number.POSITIVE_INFINITY }))).toEqual(
      ["inline"]
    )
    expect(strategies(plan(page("p8"), { separateGistsFrom: 4 }))).toEqual(["separate"])
  })
})

describe("mergeWindowOutlines", () => {
  test("joins window outlines into one valid cover with ids from 1", () => {
    const merged = mergeWindowOutlines([
      outlineOf({ end: 12, start: 1 }, "## 1..6 · A\ngist: a.\n## 7..12 · B\ngist: b.\n"),
      // The model stopped short and overlapped here; each window is repaired against its own bounds.
      outlineOf({ end: 24, start: 13 }, "## 13..18 · C\ngist: c.\n## 18..20 · D\ngist: d.\n"),
      outlineOf({ end: 30, start: 25 }, "nothing usable\n"),
    ])

    expect(merged.map(({ id }) => id)).toEqual([1, 2, 3, 4, 5])
    expect(merged.map(({ range }) => `${range.start}..${range.end}`)).toEqual([
      "1..6",
      "7..12",
      "13..17",
      "18..24",
      "25..30",
    ])
    expect(verifyOutline(merged, { end: 30, start: 1 })).toEqual([])
  })

  test("returns an empty outline for no windows", () => {
    expect(mergeWindowOutlines([])).toEqual([])
  })
})
