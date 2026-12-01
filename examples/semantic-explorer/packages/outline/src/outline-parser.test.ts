import { describe, expect, test } from "bun:test"

import type { Block } from "./block.ts"
import type { BlockRange, Movement } from "./movement.ts"
import { createOutlineParser, headingFromBlocks } from "./outline-parser.ts"
import type { FallbackHeading, OutlineEvent, OutlineRepair } from "./outline-parser.ts"
import { chunkBySeed, chunkings, createRandom } from "./seeded-chunks.ts"
import { verifyOutline } from "./verify.ts"
import { countWords } from "./words.ts"

type Run = {
  readonly movements: Movement[]
  readonly events: OutlineEvent[]
  readonly repairs: OutlineRepair[]
}

/** The rows a panel would hold after applying the events so far. */
const applyEvents = (rows: Map<number, Movement>, events: readonly OutlineEvent[]): void => {
  for (const event of events) {
    if (event.type === "open") {
      rows.set(event.id, { gist: "", heading: event.heading, id: event.id, range: event.range })
    } else if (event.type === "close") {
      rows.set(event.movement.id, event.movement)
    } else if (event.type === "gist") {
      const row = rows.get(event.id)

      if (row) {
        rows.set(event.id, { ...row, gist: row.gist + event.delta })
      }
    }
  }
}

/** Why a list of movements is not a valid partial cover of the bounds. Empty when it is one. */
const partialCoverProblems = (movements: readonly Movement[], bounds: BlockRange): string[] => {
  const problems: string[] = []
  let expectedStart = bounds.start

  for (const { id, range } of movements) {
    if (range.start !== expectedStart) {
      problems.push(`movement ${id} starts at ${range.start}, expected ${expectedStart}`)
    }

    if (range.end < range.start || range.end > bounds.end) {
      problems.push(`movement ${id} has range ${range.start}..${range.end}`)
    }

    expectedStart = range.end + 1
  }

  return problems
}

/**
 * Feeds chunks to a fresh parser and checks, after every single one, that what the parser holds
 * and what a panel would have built from the events are the same valid partial cover.
 */
const run = (
  chunks: readonly string[],
  bounds: BlockRange,
  fallbackHeading?: FallbackHeading
): Run => {
  const parser = createOutlineParser(bounds, fallbackHeading)
  const rows = new Map<number, Movement>()
  const events: OutlineEvent[] = []

  const step = (batch: OutlineEvent[]): void => {
    events.push(...batch)
    applyEvents(rows, batch)
    expect(partialCoverProblems(parser.movements(), bounds)).toEqual([])
    expect([...rows.values()]).toEqual(parser.movements())
  }

  for (const chunk of chunks) {
    step(parser.push(chunk))
  }

  step(parser.end())
  expect(verifyOutline(parser.movements(), bounds)).toEqual([])

  return { events, movements: parser.movements(), repairs: parser.repairs() }
}

const BOUNDS: BlockRange = { end: 60, start: 1 }

const WELL_FORMED = `## 1..9 · Taste as a practical question
gist: We still need taste, whatever we call it. If there is such a thing as beauty, we need to recognize it, so ask it practically: how do you make good stuff?
## 10..27 · Taste is not subjective
gist: People say taste is subjective because they like things with no idea why. But designers do get better, so your old tastes were not merely different, but worse.
## 28 · Good design is simple
gist: When you are forced to be simple, you are forced to face the real problem.
## 29..60 · Notes
gist: Sullivan's "form follows function" means that if function is hard enough, form is forced to follow it.
`

const EXPECTED: Movement[] = [
  {
    gist: "We still need taste, whatever we call it. If there is such a thing as beauty, we need to recognize it, so ask it practically: how do you make good stuff?",
    heading: "Taste as a practical question",
    id: 1,
    range: { end: 9, start: 1 },
  },
  {
    gist: "People say taste is subjective because they like things with no idea why. But designers do get better, so your old tastes were not merely different, but worse.",
    heading: "Taste is not subjective",
    id: 2,
    range: { end: 27, start: 10 },
  },
  {
    gist: "When you are forced to be simple, you are forced to face the real problem.",
    heading: "Good design is simple",
    id: 3,
    range: { end: 28, start: 28 },
  },
  {
    gist: `Sullivan's "form follows function" means that if function is hard enough, form is forced to follow it.`,
    heading: "Notes",
    id: 4,
    range: { end: 60, start: 29 },
  },
]

const gistDeltas = (events: readonly OutlineEvent[], id: number): string =>
  events
    .flatMap((event) => (event.type === "gist" && event.id === id ? [event.delta] : []))
    .join("")

const ranges = (movements: readonly Movement[]): string[] =>
  movements.map(({ range }) => `${range.start}..${range.end}`)

describe("well-formed output", () => {
  test("parses to the movements written, with no repairs", () => {
    const result = run([WELL_FORMED], BOUNDS)

    expect(result.movements).toEqual(EXPECTED)
    expect(result.repairs).toEqual([])
  })

  test("gives the same result however the stream is chunked", () => {
    for (const chunks of chunkings(WELL_FORMED)) {
      const result = run(chunks, BOUNDS)

      expect(result.movements).toEqual(EXPECTED)
      expect(result.repairs).toEqual([])

      for (const movement of result.movements) {
        expect(gistDeltas(result.events, movement.id)).toBe(movement.gist)
      }
    }
  })

  test("opens a movement when its heading line ends and types the gist as it arrives", () => {
    const parser = createOutlineParser(BOUNDS)

    expect(parser.push("## 1..9 · Taste as a pract")).toEqual([])
    expect(parser.push("ical question\n")).toEqual([
      {
        heading: "Taste as a practical question",
        id: 1,
        range: { end: 9, start: 1 },
        type: "open",
      },
    ])
    expect(parser.push("gist: We still ")).toEqual([{ delta: "We still", id: 1, type: "gist" }])
    expect(parser.push("need taste")).toEqual([{ delta: " need taste", id: 1, type: "gist" }])
    expect(parser.push(".\n## 10..60 · Next\n")).toEqual([
      { delta: ".", id: 1, type: "gist" },
      {
        movement: {
          gist: "We still need taste.",
          heading: "Taste as a practical question",
          id: 1,
          range: { end: 9, start: 1 },
        },
        type: "close",
      },
      { heading: "Next", id: 2, range: { end: 60, start: 10 }, type: "open" },
    ])
  })

  test("never moves a movement's start after opening it", () => {
    for (const chunks of chunkings(WELL_FORMED, 20)) {
      const { events, movements } = run(chunks, BOUNDS)

      for (const event of events) {
        if (event.type === "open") {
          expect(movements[event.id - 1]?.range.start).toBe(event.range.start)
        }
      }
    }
  })

  test("returns nothing once ended", () => {
    const parser = createOutlineParser(BOUNDS)
    parser.push(WELL_FORMED)
    parser.end()

    expect(parser.end()).toEqual([])
    expect(parser.push("## 1..60 · Again\n")).toEqual([])
    expect(parser.movements()).toEqual(EXPECTED)
  })
})

const PAGE_LINE =
  "page: Taste can be learned, because good design is simple, solves the real problem and lasts.\n"

const pageEvents = (events: readonly OutlineEvent[]): string[] =>
  events.flatMap((event) => (event.type === "page" ? [event.gist] : []))

describe("the page line", () => {
  test("reports the page's gist once, whole, before the first row, however it is chunked", () => {
    for (const chunks of chunkings(`${PAGE_LINE}${WELL_FORMED}`)) {
      const result = run(chunks, BOUNDS)

      expect(pageEvents(result.events)).toEqual([
        "Taste can be learned, because good design is simple, solves the real problem and lasts.",
      ])
      expect(result.events[0]?.type).toBe("page")
      expect(result.movements).toEqual(EXPECTED)
      expect(result.repairs).toEqual([])
    }
  })

  test("reads a bold label, and leaves an outline without the line as it was", () => {
    const bold = run([`**page:** Taste can be learned.\n${WELL_FORMED}`], BOUNDS)

    expect(pageEvents(bold.events)).toEqual(["Taste can be learned."])
    expect(pageEvents(run([WELL_FORMED], BOUNDS).events)).toEqual([])
  })

  test("is read only before the first heading, so a page line later is stray text", () => {
    const late = run([`## 1..60 · All\ngist: Everything.\n\npage: Too late.\n`], BOUNDS)

    expect(pageEvents(late.events)).toEqual([])
    expect(late.movements[0]?.gist).toBe("Everything.")
    expect(late.repairs).toEqual(["skipped-line"])
  })

  test("is cut at the gist word limit", () => {
    const long = run([`page: ${"word ".repeat(60).trim()}.\n${WELL_FORMED}`], BOUNDS)

    expect(countWords(pageEvents(long.events)[0] ?? "")).toBe(50)
    expect(long.repairs).toEqual(["gist-cut"])
  })

  test("is dropped when the stream is cut off inside it", () => {
    const parser = createOutlineParser(BOUNDS)
    parser.push("page: Taste can be")

    expect(parser.abort().filter((event) => event.type === "page")).toEqual([])
  })
})

describe("structure-only output", () => {
  const SKELETON =
    "## 1..9 · Start with the endgame\n## 10..27 · Openings are memorized\n## 28..60 · Notes\n"

  test("opens and closes each movement with an empty gist, however it is chunked", () => {
    for (const chunks of chunkings(SKELETON, 40)) {
      const result = run(chunks, BOUNDS)

      expect(result.movements).toEqual([
        { gist: "", heading: "Start with the endgame", id: 1, range: { end: 9, start: 1 } },
        { gist: "", heading: "Openings are memorized", id: 2, range: { end: 27, start: 10 } },
        { gist: "", heading: "Notes", id: 3, range: { end: 60, start: 28 } },
      ])
      expect(result.repairs).toEqual([])
      expect(result.events.map(({ type }) => type)).toEqual([
        "open",
        "close",
        "open",
        "close",
        "open",
        "close",
      ])
    }
  })

  test("closes a movement, with its final range, as soon as the next heading arrives", () => {
    const parser = createOutlineParser(BOUNDS)
    parser.push("## 1..9 · Start with the endgame\n")

    expect(parser.push("## 12..27 · Openings are memorized\n")).toEqual([
      {
        movement: {
          gist: "",
          heading: "Start with the endgame",
          id: 1,
          range: { end: 11, start: 1 },
        },
        type: "close",
      },
      { heading: "Openings are memorized", id: 2, range: { end: 27, start: 12 }, type: "open" },
    ])
  })
})

const TWO = [
  { gist: "First gist.", heading: "First", id: 1, range: { end: 18, start: 1 } },
  { gist: "Second gist.", heading: "Second", id: 2, range: { end: 60, start: 19 } },
]

const DRIFT = {
  "a bracketed range":
    "## [1..18] · First\ngist: First gist.\n## (19..60) · Second\ngist: Second gist.\n",
  "a colon as the separator":
    "## 1..18: First\ngist: First gist.\n## 19..60: Second\ngist: Second gist.\n",
  "a dash as the separator":
    "## 1..18 - First\ngist: First gist.\n## 19..60 — Second\ngist: Second gist.\n",
  "a gist label in bold":
    "## 1..18 · First\n**Gist:** First gist.\n## 19..60 · Second\n**gist**: Second gist.\n",
  "a gist label in capitals":
    "## 1..18 · First\nGist: First gist.\n## 19..60 · Second\nGIST: Second gist.\n",
  "a gist on the line after its label":
    "## 1..18 · First\ngist:\nFirst gist.\n## 19..60 · Second\ngist:\nSecond gist.\n",
  "a gist that wraps":
    "## 1..18 · First\ngist: First\ngist.\n## 19..60 · Second\ngist: Second\n  gist.\n",
  "a gist with no label": "## 1..18 · First\nFirst gist.\n## 19..60 · Second\nSecond gist.\n",
  "a heading in bold":
    "## 1..18 · **First**\ngist: First gist.\n## 19..60 · *Second*\ngist: Second gist.\n",
  "a hyphen range": "## 1-18 · First\ngist: First gist.\n## 19-60 · Second\ngist: Second gist.\n",
  "a preamble and closing remarks":
    "Here is the outline:\n\n## 1..18 · First\ngist: First gist.\n## 19..60 · Second\ngist: Second gist.\n\nLet me know if you want changes.\n",
  "a range written with to":
    "## 1 to 18 · First\ngist: First gist.\n## 19 to 60 · Second\ngist: Second gist.\n",
  "an en dash range": "## 1–18 · First\ngist: First gist.\n## 19–60 · Second\ngist: Second gist.\n",
  "blank lines":
    "\n## 1..18 · First\n\ngist: First gist.\n\n\n## 19..60 · Second\n\ngist: Second gist.\n\n",
  "code fences":
    "```markdown\n## 1..18 · First\ngist: First gist.\n## 19..60 · Second\ngist: Second gist.\n```\n",
  "indented lines":
    "  ## 1..18 · First\n  gist: First gist.\n  ## 19..60 · Second\n  gist: Second gist.\n",
  "no final newline": "## 1..18 · First\ngist: First gist.\n## 19..60 · Second\ngist: Second gist.",
  "no separator": "## 1..18 First\ngist: First gist.\n## 19..60 Second\ngist: Second gist.\n",
  "no space after the hashes":
    "##1..18·First\ngist:First gist.\n##19..60·Second\ngist:Second gist.\n",
  "one hash": "# 1..18 · First\ngist: First gist.\n# 19..60 · Second\ngist: Second gist.\n",
  "three dots": "## 1...18 · First\ngist: First gist.\n## 19…60 · Second\ngist: Second gist.\n",
  "three hashes": "### 1..18 · First\ngist: First gist.\n### 19..60 · Second\ngist: Second gist.\n",
  "windows line endings":
    "## 1..18 · First\r\ngist: First gist.\r\n## 19..60 · Second\r\ngist: Second gist.\r\n",
}

describe("format drift", () => {
  for (const [name, output] of Object.entries(DRIFT)) {
    test(`reads ${name}`, () => {
      for (const chunks of chunkings(output, 40)) {
        const result = run(chunks, BOUNDS)

        expect(result.movements).toEqual(TWO)
        expect(gistDeltas(result.events, 1)).toBe("First gist.")
        expect(gistDeltas(result.events, 2)).toBe("Second gist.")
      }
    })
  }

  test("reads a single index as a one-block movement", () => {
    const result = run(["## 1 · First\ngist: A.\n## 2..60 · Second\ngist: B.\n"], BOUNDS)

    expect(ranges(result.movements)).toEqual(["1..1", "2..60"])
    expect(result.repairs).toEqual([])
  })

  test("skips a heading it cannot read, together with its gist", () => {
    const output = "## 1..18 · First\ngist: First gist.\n## Conclusion\ngist: Not ours.\n"
    const result = run([output], BOUNDS)

    expect(result.movements).toEqual([
      { gist: "First gist.", heading: "First", id: 1, range: { end: 60, start: 1 } },
    ])
    expect(result.repairs).toEqual(["skipped-line", "skipped-line", "extended"])
  })

  test("ignores a second gist line and whatever wraps under it", () => {
    const output = "## 1..60 · Only\ngist: The gist.\ngist: Another.\nand more.\n"

    for (const chunks of chunkings(output, 20)) {
      expect(run(chunks, BOUNDS).movements).toEqual([
        { gist: "The gist.", heading: "Only", id: 1, range: { end: 60, start: 1 } },
      ])
    }
  })

  test("does not take text after a blank line for more gist", () => {
    const output = "## 1..60 · Only\ngist: The gist.\n\nI hope this helps!\n"

    expect(run([output], BOUNDS).movements[0]?.gist).toBe("The gist.")
  })

  test("cuts a gist at the word limit and says so", () => {
    const long = Array.from({ length: 64 }, (_, word) => `w${word + 1}`).join(" ")
    const output = `## 1..60 · Only\ngist: ${long}\nand a wrapped line\n`

    for (const chunks of chunkings(output, 20)) {
      const result = run(chunks, BOUNDS)
      const gist = result.movements[0]?.gist ?? ""

      expect(countWords(gist)).toBe(50)
      expect(gist.endsWith("w50…")).toBe(true)
      expect(gistDeltas(result.events, 1)).toBe(gist)
      expect(result.repairs).toEqual(["gist-cut"])
    }
  })

  test("leaves a gist of exactly the word limit alone", () => {
    const exact = Array.from({ length: 50 }, (_, word) => `w${word + 1}`).join(" ")
    const result = run([`## 1..60 · Only\ngist: ${exact}\n`], BOUNDS)

    expect(result.movements[0]?.gist).toBe(exact)
    expect(result.repairs).toEqual([])
  })
})

/** Runs one output whole and at many chunkings, and requires them all to agree. */
const repaired = (output: string, bounds: BlockRange = BOUNDS): Run => {
  const whole = run([output], bounds)

  for (const chunks of chunkings(output, 20)) {
    const result = run(chunks, bounds)

    expect(result.movements).toEqual(whole.movements)
    expect(result.repairs).toEqual(whole.repairs)
  }

  return whole
}

describe("line endings", () => {
  const ENDINGS = {
    "a carriage return and line feed split across chunks": "\r\n",
    "a line separator": String.fromCodePoint(0x20_28),
    "a lone carriage return": "\r",
    "a next-line character": String.fromCodePoint(0x85),
    "a paragraph separator": String.fromCodePoint(0x20_29),
  }

  for (const [name, ending] of Object.entries(ENDINGS)) {
    test(`ends a line at ${name}`, () => {
      const output = [
        "## 1..18 · First",
        "gist: First gist.",
        "## 19..60 · Second",
        "gist: Second gist.",
        "",
      ].join(ending)

      for (const chunks of chunkings(output, 40)) {
        expect(run(chunks, BOUNDS).movements).toEqual(TWO)
      }
    })
  }
})

const headings = (output: string): string[] =>
  run([output], BOUNDS).movements.map(({ heading }) => heading)

describe("heading text", () => {
  test("leaves markup that is part of a heading alone", () => {
    expect(
      headings(
        "## 1..9 · __init__\n## 10..20 · *args* and *kwargs*\n## 21..30 · **Setup** and **teardown**\n## 31..60 · Learning C #\n"
      )
    ).toEqual(["__init__", "*args* and *kwargs*", "**Setup** and **teardown**", "Learning C #"])
  })

  test("removes bold around the whole heading and a closing run of hashes", () => {
    expect(headings("## 1..9 · **The Secret Weapon**\n## 10..60 · Closed like ATX ##\n")).toEqual([
      "The Secret Weapon",
      "Closed like ATX",
    ])
  })

  test("reads a number after a spaced dash as the heading's first word", () => {
    const result = run(
      ["## 1..6 · Intro\n## 7 - 3 ways to win\ngist: about three ways\n## 8 – 2024 in review\n"],
      BOUNDS
    )

    expect(result.movements.map(({ heading, range }) => [range.start, range.end, heading])).toEqual(
      [
        [1, 6, "Intro"],
        [7, 7, "3 ways to win"],
        [8, 60, "2024 in review"],
      ]
    )
    expect(result.movements[1]?.gist).toBe("about three ways")
  })

  test("reads a number after a spaced dash as a range end when a separator follows it", () => {
    expect(ranges(run(["## 1 - 18 · First\n## 19 – 60: Second\n"], BOUNDS).movements)).toEqual([
      "1..18",
      "19..60",
    ])
    expect(headings("## 1 - 18 · First\n## 19 – 60: Second\n")).toEqual(["First", "Second"])
  })

  test("reads a range end of any number of digits", () => {
    const result = run(["## 1..1234567890 · A\n"], BOUNDS)

    expect(result.movements).toEqual([{ gist: "", heading: "A", id: 1, range: BOUNDS }])
    expect(result.repairs).toEqual(["clamped"])
  })
})

describe("lines that open with a hash", () => {
  test("takes a # line that is not a heading as gist text", () => {
    const output = "## 1..6 · Intro\ngist: #1 priority is speed\n## 7..60 · Rest\n#hashtag gist\n"

    for (const chunks of chunkings(output, 20)) {
      expect(run(chunks, BOUNDS).movements.map(({ gist }) => gist)).toEqual([
        "#1 priority is speed",
        "#hashtag gist",
      ])
    }
  })

  test("keeps an unlabelled gist beginning with a numbered hashtag", () => {
    const output = "## 1..60 · Ranking\n#2 on the list is speed.\n"

    expect(run([output], BOUNDS).movements).toEqual([
      { gist: "#2 on the list is speed.", heading: "Ranking", id: 1, range: BOUNDS },
    ])
  })

  test("skips a rule of dashes between a heading and its gist", () => {
    const result = run(["## 1..60 · Intro\n---\ngist: the real gist\n***\n"], BOUNDS)

    expect(result.movements[0]?.gist).toBe("the real gist")
  })
})

describe("a stream that is cut off", () => {
  const FULL =
    "## 1..24 · Start with the endgame\ngist: I teach the endgame first.\n## 25..60 · Openings are memorized\ngist: A memorized opening fails.\n"
  const first = { gist: "I teach the endgame first.", heading: "Start with the endgame", id: 1 }
  const cutAfter = (text: string): string => FULL.slice(0, FULL.indexOf(text) + text.length)

  test("discards a heading line that was still arriving", () => {
    for (const cut of ["## 2", "## 25", "## 25..60", "## 25..60 · Openings are mem"]) {
      const parser = createOutlineParser(BOUNDS)
      parser.push(cutAfter(cut))

      expect(parser.abort()).toEqual([{ movement: { ...first, range: BOUNDS }, type: "close" }])
      expect(parser.movements()).toEqual([{ ...first, range: BOUNDS }])
      expect(verifyOutline(parser.movements(), BOUNDS)).toEqual([])
    }
  })

  test("reads the same last line as complete when the stream ran to its end", () => {
    const parser = createOutlineParser(BOUNDS)
    parser.push(cutAfter("## 25..60 · Openings are mem"))
    parser.end()

    expect(parser.movements().map(({ heading }) => heading)).toEqual([
      "Start with the endgame",
      "Openings are mem",
    ])
  })

  test("keeps the part of a gist that was typed", () => {
    const parser = createOutlineParser(BOUNDS)
    parser.push(cutAfter("gist: A memorized op"))
    parser.abort()

    expect(parser.movements()[1]).toEqual({
      gist: "A memorized op",
      heading: "Openings are memorized",
      id: 2,
      range: { end: 60, start: 25 },
    })
    expect(parser.abort()).toEqual([])
    expect(parser.push("ening fails.\n")).toEqual([])
  })

  test("falls back to one movement when nothing complete arrived", () => {
    const parser = createOutlineParser(BOUNDS)
    parser.push("## 1..2")
    parser.abort()

    expect(parser.movements()).toEqual([{ gist: "", heading: "Untitled", id: 1, range: BOUNDS }])
  })
})

describe("text in scripts written without spaces", () => {
  const SENTENCE = "吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。"

  test("cuts a gist at the word limit the same way at every chunking", () => {
    const output = `## 1..60 · 題\ngist: ${SENTENCE.repeat(12)}\n`
    const whole = run([output], BOUNDS)
    const gist = whole.movements[0]?.gist ?? ""

    expect(countWords(gist)).toBeLessThanOrEqual(50)
    expect(countWords(gist)).toBeGreaterThan(40)
    expect(gist.endsWith("…")).toBe(true)
    expect(whole.repairs).toEqual(["gist-cut"])

    for (const chunks of chunkings(output, 12)) {
      const result = run(chunks, BOUNDS)

      expect(result.movements[0]?.gist).toBe(gist)
      expect(gistDeltas(result.events, 1)).toBe(gist)
    }
  })

  test("leaves a gist under the limit whole", () => {
    const result = run([`## 1..60 · 題\ngist: ${SENTENCE}\n`], BOUNDS)

    expect(result.movements[0]?.gist).toBe(SENTENCE)
    expect(result.repairs).toEqual([])
  })

  test("names a range after the first words of a paragraph, not the whole of it", () => {
    const paragraph = block(1, "text", SENTENCE.repeat(4))
    const heading = headingFromBlocks([paragraph])({ end: 1, start: 1 })

    expect(heading.endsWith("…")).toBe(true)
    expect(heading.length).toBeLessThan(30)
    expect(countWords(heading.slice(0, -1))).toBe(8)
  })
})

describe("long lines", () => {
  test("reads a 100,000-character line of any kind without rereading it per character", () => {
    const lines = [
      `## 1 - 4${" ".repeat(40_000)}seasons`,
      " ".repeat(100_000),
      "*".repeat(100_000),
      `## ${" ".repeat(100_000)}x`,
      `gist: ${"word ".repeat(20_000)}`,
      "x".repeat(100_000),
    ]
    const started = performance.now()

    for (const line of lines) {
      const parser = createOutlineParser(BOUNDS)
      parser.push(`## 1..60 · A\n${line}\n`)
      parser.end()

      expect(verifyOutline(parser.movements(), BOUNDS)).toEqual([])
    }

    // Each of these took seconds when an undecided line was re-read for every character.
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe("range repair", () => {
  test("gives a gap to the movement before it", () => {
    const result = repaired("## 1..18 · A\ngist: a.\n## 25..60 · B\ngist: b.\n")

    expect(ranges(result.movements)).toEqual(["1..24", "25..60"])
    expect(result.repairs).toEqual(["gap"])
  })

  test("starts the first movement at the first block", () => {
    const result = repaired("## 4..18 · A\ngist: a.\n## 19..60 · B\ngist: b.\n")

    expect(ranges(result.movements)).toEqual(["1..18", "19..60"])
    expect(result.repairs).toEqual(["gap"])
  })

  test("cuts the earlier movement short at an overlap", () => {
    const result = repaired(
      "## 1..18 · A\ngist: a.\n## 18..40 · B\ngist: b.\n## 30..60 · C\ngist: c.\n"
    )

    expect(ranges(result.movements)).toEqual(["1..17", "18..29", "30..60"])
    expect(result.repairs).toEqual(["overlap", "overlap"])
  })

  test("starts a movement that reaches back past a shown one after it", () => {
    const result = repaired(
      "## 5..18 · A\ngist: a.\n## 1..30 · B\ngist: b.\n## 31..60 · C\ngist: c.\n"
    )

    expect(ranges(result.movements)).toEqual(["1..18", "19..30", "31..60"])
    expect(result.movements.map(({ heading }) => heading)).toEqual(["A", "B", "C"])
  })

  test("clamps a range that runs past the last block", () => {
    const result = repaired("## 1..18 · A\ngist: a.\n## 19..75 · B\ngist: b.\n")

    expect(ranges(result.movements)).toEqual(["1..18", "19..60"])
    expect(result.repairs).toEqual(["clamped"])
  })

  test("drops a movement that lies wholly past the last block, with its gist", () => {
    const result = repaired("## 1..40 · A\ngist: a.\n## 61..80 · B\ngist: b.\n")

    expect(result.movements).toEqual([
      { gist: "a.", heading: "A", id: 1, range: { end: 60, start: 1 } },
    ])
    expect(result.repairs).toEqual(["dropped-range", "skipped-line", "extended"])
  })

  test("drops a backwards range, with its gist", () => {
    const result = repaired(
      "## 1..18 · A\ngist: a.\n## 40..19 · B\ngist: b.\n## 41..60 · C\ngist: c.\n"
    )

    expect(result.movements).toEqual([
      { gist: "a.", heading: "A", id: 1, range: { end: 40, start: 1 } },
      { gist: "c.", heading: "C", id: 2, range: { end: 60, start: 41 } },
    ])
    expect(result.repairs).toEqual(["dropped-range", "skipped-line", "gap"])
  })

  test("drops a duplicate movement without typing its gist into the first", () => {
    const result = repaired(
      "## 1..18 · A\ngist: a.\n## 1..18 · A\ngist: again.\n## 19..60 · B\ngist: b.\n"
    )

    expect(result.movements).toEqual([
      { gist: "a.", heading: "A", id: 1, range: { end: 18, start: 1 } },
      { gist: "b.", heading: "B", id: 2, range: { end: 60, start: 19 } },
    ])
    expect(result.repairs).toEqual(["dropped-range", "skipped-line"])
  })

  test("runs the last movement to the last block when the model stops short", () => {
    const result = repaired("## 1..18 · A\ngist: a.\n## 19..40 · B\ngist: b.\n")

    expect(ranges(result.movements)).toEqual(["1..18", "19..60"])
    expect(result.repairs).toEqual(["extended"])
  })

  test("falls back to one movement over everything when nothing is usable", () => {
    for (const output of ["", "\n\n", "I can't help with that.\n", "## Overview\ngist: x\n"]) {
      const result = repaired(output)

      expect(result.movements).toEqual([{ gist: "", heading: "Untitled", id: 1, range: BOUNDS }])
      expect(result.repairs.at(-1)).toBe("fallback")
      expect(result.events.map(({ type }) => type)).toEqual(["open", "close"])
    }
  })

  test("reads global indices in a window that does not start at 1", () => {
    const window = { end: 160, start: 101 }
    const result = repaired("## 101..130 · A\ngist: a.\n## 131..160 · B\ngist: b.\n", window)

    expect(ranges(result.movements)).toEqual(["101..130", "131..160"])
    expect(result.repairs).toEqual([])
  })

  test("repairs against the window's bounds, not the page's", () => {
    const window = { end: 160, start: 101 }
    const result = repaired("## 95..130 · A\ngist: a.\n## 135..170 · B\ngist: b.\n", window)

    expect(ranges(result.movements)).toEqual(["101..134", "135..160"])
    expect(result.repairs).toEqual(["clamped", "clamped", "gap"])
  })

  test("still covers the window when the model numbers from 1 instead", () => {
    const window = { end: 160, start: 101 }
    const result = repaired("## 1..30 · A\ngist: a.\n## 31..60 · B\ngist: b.\n", window)

    expect(result.movements).toEqual([{ gist: "", heading: "Untitled", id: 1, range: window }])
  })
})

const block = (index: number, kind: Block["kind"], text: string): Block => ({
  index,
  kind,
  level: kind === "heading" ? 2 : 0,
  text,
})

describe("fallback headings", () => {
  const blocks = [
    block(1, "heading", "On Taste"),
    block(
      2,
      "text",
      "Mention taste today and a lot of people will tell you that taste is subjective."
    ),
    block(3, "text", "Short one."),
  ]
  const fallback = headingFromBlocks(blocks)

  test("keeps a nonempty heading when the fallback returns whitespace", () => {
    for (const output of ["", "## 1..60 ·\n"]) {
      const result = run([output], BOUNDS, () => "  ")

      expect(result.movements[0]?.heading).toBe("Untitled")
    }
  })

  test("uses the heading a range starts on", () => {
    expect(fallback({ end: 3, start: 1 })).toBe("On Taste")
  })

  test("uses the opening words of a range that starts on prose", () => {
    expect(fallback({ end: 3, start: 2 })).toBe("Mention taste today and a lot of people…")
    expect(fallback({ end: 3, start: 3 })).toBe("Short one.")
  })

  test("flattens a code block it has to name a range after", () => {
    const code = block(1, "code", "npm install\n  --save-dev\ttypescript\n")

    expect(headingFromBlocks([code])({ end: 1, start: 1 })).toBe(
      "npm install --save-dev typescript"
    )
  })

  test("names a movement the model left without a heading", () => {
    const result = run(["## 1..1\ngist: a.\n## 2..3 ·\ngist: b.\n"], { end: 3, start: 1 }, fallback)

    expect(result.movements.map(({ heading }) => heading)).toEqual([
      "On Taste",
      "Mention taste today and a lot of people…",
    ])
    expect(result.repairs).toEqual(["empty-heading", "empty-heading"])
  })

  test("names the single movement of an unusable response", () => {
    const result = run(["Sorry.\n"], { end: 3, start: 1 }, fallback)

    expect(result.movements).toEqual([
      { gist: "", heading: "On Taste", id: 1, range: { end: 3, start: 1 } },
    ])
  })
})

describe("arbitrary output", () => {
  const FRAGMENTS = [
    "## ",
    "# ",
    "### ",
    "1..18",
    "19..60",
    "7",
    "30-45",
    "50–90",
    "40..12",
    "0..3",
    " · ",
    ": ",
    "Heading",
    "gist: ",
    "Gist:",
    "some words here",
    "```",
    "\n",
    "\n",
    "\n\n",
    " ",
    "…",
    "[",
    "]",
    "**",
  ]

  test("always ends in a complete valid cover, at every chunking", () => {
    const random = createRandom(7)

    for (let sample = 0; sample < 400; sample += 1) {
      const length = 1 + Math.floor(random() * 30)
      const output = Array.from(
        { length },
        () => FRAGMENTS[Math.floor(random() * FRAGMENTS.length)] ?? ""
      ).join("")
      const whole = run([output], BOUNDS)
      const chunked = run(chunkBySeed(output, sample + 1, 7), BOUNDS)

      expect(chunked.movements).toEqual(whole.movements)
      expect(chunked.repairs).toEqual(whole.repairs)
    }
  })
})
