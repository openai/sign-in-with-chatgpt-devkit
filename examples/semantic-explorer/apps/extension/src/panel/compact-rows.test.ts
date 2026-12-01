import { describe, expect, test } from "bun:test"

import { createCompactParser } from "@semantic-explorer/outline/compact-parser"

import { applyCompactEvents, applyPartEvents, NO_COMPACT } from "./compact-rows"

describe("applyCompactEvents", () => {
  test("opens paragraphs with their range and types their text in", () => {
    const parser = createCompactParser({ end: 9, start: 5 })

    const first = applyCompactEvents([], parser.push("[5..6] The first para"))
    expect(first).toEqual([{ range: { end: 6, start: 5 }, text: "The first para" }])

    const second = applyCompactEvents(first, parser.push("graph.\n[8] The second."))
    expect(second).toEqual([
      { range: { end: 6, start: 5 }, text: "The first paragraph." },
      { range: { end: 8, start: 8 }, text: "The second." },
    ])

    const done = applyCompactEvents(second, parser.end())
    expect(done).toEqual(parser.paragraphs())
  })

  test("leaves finished paragraphs untouched while a later one grows", () => {
    const parser = createCompactParser({ end: 9, start: 5 })
    const before = applyCompactEvents([], parser.push("[5] One.\n[6] Two"))
    const after = applyCompactEvents(before, parser.push(" and more"))
    expect(after[0]).toBe(before[0])
    expect(after[1]?.text).toBe("Two and more")
  })
})

describe("applyPartEvents", () => {
  test("keeps the parts of a long movement apart, whichever streams first", () => {
    const first = createCompactParser({ end: 6, start: 5 })
    const second = createCompactParser({ end: 9, start: 7 })
    const started = { ...NO_COMPACT, parts: [[], []] }

    const later = applyPartEvents(started, 1, second.push("[7..8] The later part.\n"))
    expect(later.parts).toEqual([[], [{ range: { end: 8, start: 7 }, text: "The later part." }]])

    const both = applyPartEvents(later, 0, first.push("[5] The earlier part.\n"))
    expect(both.parts.flat().map((paragraph) => paragraph.range.start)).toEqual([5, 7])
    expect(both.parts[1]).toBe(later.parts[1])
  })
})
