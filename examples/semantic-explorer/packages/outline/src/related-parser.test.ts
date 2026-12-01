import { describe, expect, test } from "bun:test"

import { MAX_PAGES_PER_SITE, createRelatedParser } from "./related-parser.ts"
import type { RelatedPage, RelatedRepair } from "./related-parser.ts"
import { chunkBySeed, chunkings, createRandom } from "./seeded-chunks.ts"

const PAGE_URL = "https://example.org/endgames-first"

type Run = { readonly pages: RelatedPage[]; readonly repairs: RelatedRepair[] }

/**
 * Feeds chunks to a fresh parser and checks, after every one, that the pages it handed back so far
 * are exactly what it holds, and that every page keeps the parser's promises.
 */
const run = (chunks: readonly string[], stop: "end" | "abort" = "end"): Run => {
  const parser = createRelatedParser(PAGE_URL)
  const received: RelatedPage[] = []

  for (const chunk of chunks) {
    received.push(...parser.push(chunk))
    expect(received).toEqual(parser.pages())
  }

  received.push(...(stop === "end" ? parser.end() : parser.abort()))
  expect(received).toEqual(parser.pages())

  for (const page of parser.pages()) {
    expect(page.url).toMatch(/^https?:\/\/\S+$/u)
    expect(page.title).not.toBe("")
    expect(page.gist).toBe(page.gist.trim())
  }

  return { pages: parser.pages(), repairs: parser.repairs() }
}

/** Runs one output whole and at many chunkings, and requires them all to agree. */
const parsed = (output: string, seeds = 30): Run => {
  const whole = run([output])

  for (const chunks of chunkings(output, seeds)) {
    expect(run(chunks)).toEqual(whole)
  }

  return whole
}

const WELL_FORMED = `- Capablanca teaches king-and-pawn endings before openings. [Chess Fundamentals](https://example.org/capablanca)
- Three prepared replies to 1.e4 save more club games than endgame study. [Why openings still matter](https://example.com/openings?utm_source=search)
- Every position with seven pieces or fewer has been solved. [Seven-piece tablebases](https://tablebases.example/seven)
`

const EXPECTED: RelatedPage[] = [
  {
    gist: "Capablanca teaches king-and-pawn endings before openings.",
    title: "Chess Fundamentals",
    url: "https://example.org/capablanca",
  },
  {
    gist: "Three prepared replies to 1.e4 save more club games than endgame study.",
    title: "Why openings still matter",
    url: "https://example.com/openings",
  },
  {
    gist: "Every position with seven pieces or fewer has been solved.",
    title: "Seven-piece tablebases",
    url: "https://tablebases.example/seven",
  },
]

const line = (gist: string, url: string, title = "Title"): string =>
  `- ${gist} [${title}](${url})\n`

describe("well-formed output", () => {
  test("reads one page per line, with tracking parameters stripped and no repairs", () => {
    expect(parsed(WELL_FORMED)).toEqual({ pages: EXPECTED, repairs: [] })
  })

  test("strips tracking parameters, and only those, from a page's URL", () => {
    expect(
      parsed(line("Kept.", "https://www.linkedin.com/posts/a?trk=public_post&viewfullsite=1&"))
        .pages
    ).toEqual([
      { gist: "Kept.", title: "Title", url: "https://www.linkedin.com/posts/a?viewfullsite=1" },
    ])
    expect(parsed(line("Kept.", "https://example.net/view?si=42")).pages[0]?.url).toBe(
      "https://example.net/view?si=42"
    )
  })

  test("hands a page back only once the next line starts or the stream ends", () => {
    const parser = createRelatedParser(PAGE_URL)
    const [first = "", second = ""] = WELL_FORMED.split("\n")

    expect(parser.push(`${first}\n`)).toEqual([])
    expect(parser.push(`${second}\n`)).toEqual(EXPECTED.slice(0, 1))
    expect(parser.end()).toEqual(EXPECTED.slice(1, 2))
    expect(parser.push("- More. [x](https://example.net/x)\n")).toEqual([])
  })
})

describe("lines that cannot be nodes", () => {
  test("drops a line without a usable link", () => {
    const output = `- No source here.\n${line("A relative link.", "/elsewhere")}${WELL_FORMED}`

    expect(parsed(output)).toEqual({ pages: EXPECTED, repairs: ["unlinked", "unlinked"] })
  })

  test("drops the page itself, under any fragment, and a page listed twice", () => {
    const output = [
      line("This very page.", `${PAGE_URL}#section-2`),
      WELL_FORMED,
      line("Again.", "https://example.org/capablanca#chapter-1"),
    ].join("")

    expect(parsed(output)).toEqual({ pages: EXPECTED, repairs: ["same-page", "repeated"] })
  })

  test(`keeps at most ${MAX_PAGES_PER_SITE} pages from one site, counting www as the same site`, () => {
    const output = [
      line("One.", "https://example.net/one"),
      line("Two.", "https://www.example.net/two"),
      line("Three.", "https://example.net/three"),
      line("Elsewhere.", "https://other.example/four"),
    ].join("")

    expect(parsed(output).pages.map(({ gist }) => gist)).toEqual(["One.", "Two.", "Elsewhere."])
    expect(parsed(output).repairs).toEqual(["same-site"])
  })

  test("drops a page whose URL carries user information", () => {
    expect(parsed(line("Secret.", "https://user:pass@example.net/x"))).toEqual({
      pages: [],
      repairs: ["unlinked"],
    })
  })

  test("names a page by its host when its link has no title", () => {
    expect(parsed(line("Untitled.", "https://www.example.net/x", "")).pages).toEqual([
      { gist: "Untitled.", title: "example.net", url: "https://www.example.net/x" },
    ])
  })
})

describe("drifting output", () => {
  test("drops a preamble as a line without a link", () => {
    const output = `Here are related pages:\n\n1. ${WELL_FORMED.split("\n")[0]?.slice(2)}\n`

    expect(parsed(output)).toEqual({ pages: EXPECTED.slice(0, 1), repairs: ["unlinked"] })
  })

  test("reads lines without markers as pages, as they arrive", () => {
    const output = WELL_FORMED.replaceAll(/^- /gmu, "")
    const parser = createRelatedParser(PAGE_URL)
    const [first = "", second = ""] = output.split("\n")
    parser.push(`${first}\n`)

    expect(parser.push(`${second}\n`)).toEqual(EXPECTED.slice(0, 1))
    expect(parsed(output)).toEqual({ pages: EXPECTED, repairs: [] })
  })

  test("ignores heading and fence lines", () => {
    expect(parsed(`# Related pages\n\`\`\`\n${WELL_FORMED}\`\`\`\n`)).toEqual({
      pages: EXPECTED,
      repairs: [],
    })
  })
})

describe("cut-off streams", () => {
  test("drops a line whose link was still arriving", () => {
    expect(run([WELL_FORMED, "- Cut off. [Half](https://example.net/ha"], "abort").pages).toEqual(
      EXPECTED
    )
  })

  test("keeps a line whose link had closed", () => {
    expect(run([line("Done.", "https://example.net/done").trim()], "abort").pages).toEqual([
      { gist: "Done.", title: "Title", url: "https://example.net/done" },
    ])
  })
})

describe("arbitrary output", () => {
  const FRAGMENTS = [
    "- ",
    "1. ",
    "Gist sentence. ",
    "[Title](https://example.org/a)",
    "[Other](https://example.com/b?utm_medium=x)",
    "(https://example.net/c)",
    "https://bare.example/d ",
    PAGE_URL,
    "[broken](",
    "**",
    "\n",
    "\n\n",
    "```\n",
    "# heading\n",
  ]

  test("never throws and gives the same pages at every chunking", () => {
    const random = createRandom(41)

    for (let sample = 0; sample < 300; sample += 1) {
      const output = Array.from(
        { length: 1 + Math.floor(random() * 30) },
        () => FRAGMENTS[Math.floor(random() * FRAGMENTS.length)] ?? ""
      ).join("")

      expect(run(chunkBySeed(output, sample + 1, 7))).toEqual(run([output]))
    }
  })
})
