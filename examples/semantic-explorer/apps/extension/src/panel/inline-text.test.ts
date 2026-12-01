import { describe, expect, test } from "bun:test"

import { renderToStaticMarkup } from "react-dom/server"

import { withInlineCode } from "./inline-text"

const html = (node: ReturnType<typeof withInlineCode>): string => renderToStaticMarkup(node)

describe("withInlineCode", () => {
  test("shows backtick spans as code and leaves everything else alone", () => {
    expect(html(withInlineCode("Set `target` to *esnext* in `tsconfig.json`."))).toBe(
      "Set <code>target</code> to *esnext* in <code>tsconfig.json</code>."
    )
    expect(withInlineCode("No marks here.")).toBe("No marks here.")
  })

  test("holds back a span that has not closed yet while the text is arriving", () => {
    expect(html(withInlineCode("Vite’s `import.me", true))).toBe("Vite’s ")
    expect(html(withInlineCode("Use `a` and `b", true))).toBe("Use <code>a</code> and ")
  })

  test("drops a stray backtick from text that is final", () => {
    expect(html(withInlineCode("Vite’s ` glob"))).toBe("Vite’s  glob")
  })
})
