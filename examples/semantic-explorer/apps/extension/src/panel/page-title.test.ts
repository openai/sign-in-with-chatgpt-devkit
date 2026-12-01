import { describe, expect, test } from "bun:test"

import { pageTitle } from "./page-title"

describe("pageTitle", () => {
  test("drops the site name after a separator", () => {
    expect(pageTitle("Features | Vite")).toBe("Features")
    expect(pageTitle("Taste for Makers — Paul Graham")).toBe("Taste for Makers")
    expect(pageTitle("Climate change - Wikipedia")).toBe("Climate change")
  })

  test("keeps a title with no separator, and hyphens inside words", () => {
    expect(pageTitle("Taste for Makers")).toBe("Taste for Makers")
    expect(pageTitle("Pre-bundling and re-exports")).toBe("Pre-bundling and re-exports")
  })

  test("falls back to the whole title when nothing comes before the separator", () => {
    expect(pageTitle(" | Vite")).toBe("| Vite")
    expect(pageTitle("")).toBe("")
  })
})
