import { describe, expect, test } from "bun:test"

import { preferArxivHTML } from "./arxiv-url"

describe("preferArxivHTML", () => {
  test("rewrites arXiv /abs/ and /pdf/ paper URLs to https://arxiv.org/html/<id>", () => {
    expect(preferArxivHTML("https://arxiv.org/abs/2310.06825")).toBe(
      "https://arxiv.org/html/2310.06825"
    )
    expect(preferArxivHTML("https://arxiv.org/abs/2310.06825v2")).toBe(
      "https://arxiv.org/html/2310.06825v2"
    )
    expect(preferArxivHTML("https://arxiv.org/abs/2310.06825/")).toBe(
      "https://arxiv.org/html/2310.06825"
    )
    expect(preferArxivHTML("https://arxiv.org/pdf/2310.06825")).toBe(
      "https://arxiv.org/html/2310.06825"
    )
    expect(preferArxivHTML("https://arxiv.org/pdf/2310.06825.pdf")).toBe(
      "https://arxiv.org/html/2310.06825"
    )
    expect(preferArxivHTML("https://arxiv.org/pdf/2310.06825v3.pdf")).toBe(
      "https://arxiv.org/html/2310.06825v3"
    )
    expect(preferArxivHTML("http://www.arxiv.org/abs/0704.0001")).toBe(
      "https://arxiv.org/html/0704.0001"
    )
    expect(preferArxivHTML("https://export.arxiv.org/pdf/hep-th/9901001.pdf")).toBe(
      "https://arxiv.org/html/hep-th/9901001"
    )
    expect(preferArxivHTML("https://arxiv.org/abs/math.GT/0309136v2")).toBe(
      "https://arxiv.org/html/math.GT/0309136v2"
    )
  })

  test("leaves non-paper arXiv pages, existing /html/ URLs, and other hosts unchanged", () => {
    for (const url of [
      "https://arxiv.org/html/2310.06825v1",
      "https://arxiv.org/html/2310.06825v1/x1.png",
      "https://arxiv.org/",
      "https://arxiv.org/list/cs.AI/recent",
      "https://arxiv.org/search/?query=transformers",
      "https://info.arxiv.org/help/index.html",
      "https://example.org/abs/2310.06825",
      "not a url",
    ]) {
      expect(preferArxivHTML(url)).toBe(url)
    }
  })
})
