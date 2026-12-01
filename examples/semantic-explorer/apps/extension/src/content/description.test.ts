import { describe, expect, test } from "vitest"

import { MAX_DESCRIPTION_CHARS, pickDescription } from "./description"

describe("pickDescription", () => {
  test("takes the page's own description first, whitespace collapsed", () => {
    expect(
      pickDescription(["  How to make\n\tgood stuff.  ", "From the preview."], "Taste for Makers")
    ).toBe("How to make good stuff.")
  })

  test("falls back to the preview description when the page has none", () => {
    expect(pickDescription([null, "   ", "From the preview."], "Taste for Makers")).toBe(
      "From the preview."
    )
  })

  test("skips a description that only repeats the title", () => {
    expect(pickDescription([" taste  for makers ", null], "Taste for Makers")).toBe("")
    expect(
      pickDescription(["Taste for Makers", "Why taste is not subjective."], "Taste for Makers")
    ).toBe("Why taste is not subjective.")
  })

  test("is empty when the page describes itself nowhere", () => {
    expect(pickDescription([null, null], "Taste for Makers")).toBe("")
  })

  test("cuts a long description at a word, and marks the cut", () => {
    const long = pickDescription(["word, ".repeat(100)], "")

    expect(long.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS + 1)
    expect(long.endsWith("word…")).toBe(true)
  })
})
