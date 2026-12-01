import { describe, expect, test } from "bun:test"

import { DEFAULT_FONT_SIZE, fontFamilyOf, fontSizeOf } from "./appearance"

describe("appearance", () => {
  test("a saved size is used only when it is a whole number of pixels in range", () => {
    expect(fontSizeOf("20")).toBe(20)
    expect(fontSizeOf(null)).toBe(DEFAULT_FONT_SIZE)
    expect(fontSizeOf(undefined)).toBe(DEFAULT_FONT_SIZE)
    expect(fontSizeOf("")).toBe(DEFAULT_FONT_SIZE)
    expect(fontSizeOf("8")).toBe(DEFAULT_FONT_SIZE)
    expect(fontSizeOf("40")).toBe(DEFAULT_FONT_SIZE)
    expect(fontSizeOf("17.5")).toBe(DEFAULT_FONT_SIZE)
    expect(fontSizeOf("large")).toBe(DEFAULT_FONT_SIZE)
  })

  test("a family list keeps its names and loses what could break out of a declaration", () => {
    expect(fontFamilyOf('  "Iowan Old Style", Georgia, serif ')).toBe(
      '"Iowan Old Style", Georgia, serif'
    )
    expect(fontFamilyOf("Inter; } body { display: none")).toBe("Inter  body  display: none")
    expect(fontFamilyOf("   ")).toBeNull()
    expect(fontFamilyOf(null)).toBeNull()
  })
})
