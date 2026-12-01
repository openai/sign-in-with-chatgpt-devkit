import { describe, expect, test } from "bun:test"

import { createCompactParser } from "./compact-parser.ts"
import type { CompactEvent, CompactRepair } from "./compact-parser.ts"
import type { BlockRange, CompactParagraph } from "./movement.ts"
import { chunkBySeed, chunkings, createRandom } from "./seeded-chunks.ts"

type Run = {
  readonly paragraphs: CompactParagraph[]
  readonly events: CompactEvent[]
  readonly repairs: CompactRepair[]
}

/** The rows a panel would hold after applying the events so far. */
const applyEvents = (rows: CompactParagraph[], events: readonly CompactEvent[]): void => {
  for (const event of events) {
    if (event.type === "open") {
      rows[event.index] = { range: event.range, text: "" }
    } else if (event.type === "close") {
      rows[event.index] = event.paragraph
    } else {
      const row = rows[event.index]

      if (row) {
        rows[event.index] = { ...row, text: row.text + event.delta }
      }
    }
  }
}

/** Why points are not inside the movement or go backwards. Empty when neither. */
const rangeProblems = (paragraphs: readonly CompactParagraph[], movement: BlockRange): string[] => {
  const problems: string[] = []
  let previousStart = movement.start

  for (const [position, { range }] of paragraphs.entries()) {
    if (range.start < previousStart || range.end < range.start || range.end > movement.end) {
      problems.push(`point ${position} has range ${range.start}..${range.end}`)
    }

    previousStart = range.start
  }

  return problems
}

/**
 * Feeds chunks to a fresh parser and checks, after every single one, that what the parser holds
 * and what a panel would have built from the events are the same valid set of paragraphs.
 */
const run = (chunks: readonly string[], movement: BlockRange): Run => {
  const parser = createCompactParser(movement)
  const rows: CompactParagraph[] = []
  const events: CompactEvent[] = []

  const step = (batch: CompactEvent[]): void => {
    events.push(...batch)
    applyEvents(rows, batch)
    expect(rangeProblems(parser.paragraphs(), movement)).toEqual([])
    expect(rows).toEqual(parser.paragraphs())
  }

  for (const chunk of chunks) {
    step(parser.push(chunk))
  }

  step(parser.end())

  for (const paragraph of parser.paragraphs()) {
    expect(paragraph.text).not.toBe("")
  }

  return { events, paragraphs: parser.paragraphs(), repairs: parser.repairs() }
}

/** Runs one output whole and at many chunkings, and requires them all to agree. */
const parsed = (output: string, movement: BlockRange, seeds = 30): Run => {
  const whole = run([output], movement)

  for (const chunks of chunkings(output, seeds)) {
    const result = run(chunks, movement)

    expect(result.paragraphs).toEqual(whole.paragraphs)
    expect(result.repairs).toEqual(whole.repairs)
  }

  return whole
}

const MOVEMENT: BlockRange = { end: 31, start: 19 }

const WELL_FORMED = `[19..21] Mention taste today and people tell you that taste is subjective. They believe it because it feels that way: when they like something, they have no idea why.
[22] Poof goes the axiom that taste can't be wrong.
[24..25] Whatever job people do, they want to do it better. But if there is no such thing as beauty, there is no way to get better at design.
[26] 1984 was the year I noticed (it took a while).
[30..31] Once you examine the question, it's surprising how much different fields' ideas of beauty have in common.
`

const EXPECTED: CompactParagraph[] = [
  {
    range: { end: 21, start: 19 },
    text: "Mention taste today and people tell you that taste is subjective. They believe it because it feels that way: when they like something, they have no idea why.",
  },
  { range: { end: 22, start: 22 }, text: "Poof goes the axiom that taste can't be wrong." },
  {
    range: { end: 25, start: 24 },
    text: "Whatever job people do, they want to do it better. But if there is no such thing as beauty, there is no way to get better at design.",
  },
  { range: { end: 26, start: 26 }, text: "1984 was the year I noticed (it took a while)." },
  {
    range: { end: 31, start: 30 },
    text: "Once you examine the question, it's surprising how much different fields' ideas of beauty have in common.",
  },
]

const textDeltas = (events: readonly CompactEvent[], index: number): string =>
  events
    .flatMap((event) => (event.type === "text" && event.index === index ? [event.delta] : []))
    .join("")

const ranges = (paragraphs: readonly CompactParagraph[]): string[] =>
  paragraphs.map(({ range }) => `${range.start}..${range.end}`)

describe("well-formed output", () => {
  test("parses to the paragraphs written, with no repairs", () => {
    const result = run([WELL_FORMED], MOVEMENT)

    expect(result.paragraphs).toEqual(EXPECTED)
    expect(result.repairs).toEqual([])
  })

  test("gives the same result however the stream is chunked", () => {
    for (const chunks of chunkings(WELL_FORMED)) {
      const result = run(chunks, MOVEMENT)

      expect(result.paragraphs).toEqual(EXPECTED)
      expect(result.repairs).toEqual([])

      for (const [index, paragraph] of result.paragraphs.entries()) {
        expect(textDeltas(result.events, index)).toBe(paragraph.text)
      }
    }
  })

  test("opens a paragraph when its prefix is complete and types the text as it arrives", () => {
    const parser = createCompactParser(MOVEMENT)

    expect(parser.push("[19..2")).toEqual([])
    expect(parser.push("1] ")).toEqual([])
    expect(parser.push("Mention taste ")).toEqual([
      { index: 0, range: { end: 21, start: 19 }, type: "open" },
      { delta: "Mention taste", index: 0, type: "text" },
    ])
    expect(parser.push("today.\n[22] P")).toEqual([
      { delta: " today.", index: 0, type: "text" },
      {
        index: 0,
        paragraph: { range: { end: 21, start: 19 }, text: "Mention taste today." },
        type: "close",
      },
      { index: 1, range: { end: 22, start: 22 }, type: "open" },
      { delta: "P", index: 1, type: "text" },
    ])
  })

  test("returns nothing once ended", () => {
    const parser = createCompactParser(MOVEMENT)
    parser.push(WELL_FORMED)
    parser.end()

    expect(parser.end()).toEqual([])
    expect(parser.push("[27] More.\n")).toEqual([])
    expect(parser.paragraphs()).toEqual(EXPECTED)
  })
})

const SECOND: CompactParagraph = { range: { end: 22, start: 22 }, text: "Second paragraph." }
const TWO: CompactParagraph[] = [
  { range: { end: 21, start: 19 }, text: "First paragraph." },
  SECOND,
]

const DRIFT = {
  "a colon after the range": "[19..21]: First paragraph.\n[22]: Second paragraph.\n",
  "a hyphen range": "[19-21] First paragraph.\n[22] Second paragraph.\n",
  "a preamble and a heading":
    "Here is the retelling:\n## Taste\n[19..21] First paragraph.\n[22] Second paragraph.\n",
  "an en dash range": "[19–21] First paragraph.\n[22] Second paragraph.\n",
  "blank lines": "\n[19..21] First paragraph.\n\n\n[22] Second paragraph.\n\n",
  "bold ranges": "**[19..21]** First paragraph.\n**[22]** Second paragraph.\n",
  "code fences": "```\n[19..21] First paragraph.\n[22] Second paragraph.\n```\n",
  "list markers": "- [19..21] First paragraph.\n- [22] Second paragraph.\n",
  "no brackets": "19..21: First paragraph.\n22: Second paragraph.\n",
  "no final newline": "[19..21] First paragraph.\n[22] Second paragraph.",
  "no space after the range": "[19..21]First paragraph.\n[22]Second paragraph.\n",
  "round brackets": "(19..21) First paragraph.\n(22) Second paragraph.\n",
  "windows line endings": "[19..21] First paragraph.\r\n[22] Second paragraph.\r\n",
}

describe("format drift", () => {
  for (const [name, output] of Object.entries(DRIFT)) {
    test(`reads ${name}`, () => {
      expect(parsed(output, MOVEMENT).paragraphs).toEqual(TWO)
    })
  }

  test("skips a range with no text after it", () => {
    const result = parsed("[19..21]\n[22] Second paragraph.\n[23]   \n", MOVEMENT)

    expect(result.paragraphs).toEqual([SECOND])
    expect(result.events.filter(({ type }) => type === "open")).toHaveLength(1)
  })

  test("keeps a paragraph that is only digits and punctuation", () => {
    expect(parsed("[19] 1984.\n", MOVEMENT).paragraphs).toEqual([
      { range: { end: 19, start: 19 }, text: "1984." },
    ])
  })
})

describe("points that share blocks", () => {
  test("keeps every ranged line as a point of its own when ranges repeat or overlap", () => {
    const result = parsed(
      "[19..21] First point.\n[19..21] Second point from the same blocks.\n[21] Third, from one of them.\n[20..23] Fourth, overlapping.\n[23] Fifth.\n",
      MOVEMENT
    )

    expect(result.paragraphs).toEqual([
      { range: { end: 21, start: 19 }, text: "First point." },
      { range: { end: 21, start: 19 }, text: "Second point from the same blocks." },
      { range: { end: 21, start: 21 }, text: "Third, from one of them." },
      { range: { end: 23, start: 21 }, text: "Fourth, overlapping." },
      { range: { end: 23, start: 23 }, text: "Fifth." },
    ])
    // Only the fourth was touched: it started before the point above it.
    expect(result.repairs).toEqual(["clamped"])
  })

  test("leaves repeated and overlapping ranges alone when they do not go backwards", () => {
    const result = parsed("[19] A.\n[19] B.\n[19..22] C.\n[20..21] D.\n[20] E.\n", MOVEMENT)

    expect(ranges(result.paragraphs)).toEqual(["19..19", "19..19", "19..22", "20..21", "20..20"])
    expect(result.repairs).toEqual([])
  })
})

describe("range repair", () => {
  test("clamps a range that reaches outside the movement", () => {
    const result = parsed("[15..20] A.\n[30..40] B.\n[50] C.\n", MOVEMENT)

    expect(ranges(result.paragraphs)).toEqual(["19..20", "30..31", "31..31"])
    expect(result.repairs).toEqual(["clamped", "clamped", "clamped"])
  })

  test("pulls a range that goes backwards up to the start of the point above it", () => {
    const result = parsed("[25..26] A.\n[22] B.\n[21..27] C.\n[26..24] D.\n", MOVEMENT)

    expect(result.paragraphs).toEqual([
      { range: { end: 26, start: 25 }, text: "A." },
      { range: { end: 25, start: 25 }, text: "B." },
      { range: { end: 27, start: 25 }, text: "C." },
      { range: { end: 26, start: 26 }, text: "D." },
    ])
    expect(result.repairs).toEqual(["clamped", "clamped", "clamped"])
  })

  test("appends a line with no range to the point before it", () => {
    const result = parsed(
      "[19..21] A one.\nwrapped continuation of A\n[22] B\n[23] C\n[24] D\n",
      MOVEMENT
    )

    expect(result.paragraphs).toEqual([
      { range: { end: 21, start: 19 }, text: "A one. wrapped continuation of A" },
      { range: { end: 22, start: 22 }, text: "B" },
      { range: { end: 23, start: 23 }, text: "C" },
      { range: { end: 24, start: 24 }, text: "D" },
    ])
    expect(result.repairs).toEqual(["wrapped"])
    expect(textDeltas(result.events, 0)).toBe("A one. wrapped continuation of A")
  })

  test("does not take a point's leading number for its range", () => {
    const result = parsed(
      "[19] A.\n1984 was the year.\n[20] 20 years on, [sic] nothing changed.\n",
      MOVEMENT
    )

    expect(result.paragraphs).toEqual([
      { range: { end: 19, start: 19 }, text: "A. 1984 was the year." },
      { range: { end: 20, start: 20 }, text: "20 years on, [sic] nothing changed." },
    ])
  })

  test("closes a point only when the next one opens or the stream ends", () => {
    const parser = createCompactParser(MOVEMENT)

    expect(parser.push("[19] A.\n").map(({ type }) => type)).toEqual(["open", "text"])
    expect(parser.push("more of A\n").map(({ type }) => type)).toEqual(["text"])
    expect(parser.push("[19] B.\n").map(({ type }) => type)).toEqual(["close", "open", "text"])
    expect(parser.end()).toEqual([
      { index: 1, paragraph: { range: { end: 19, start: 19 }, text: "B." }, type: "close" },
    ])
  })

  test("treats lines before the first range as a preamble", () => {
    const result = parsed("Sure, here it is.\nShortened below.\n[19] A.\n", MOVEMENT)

    expect(result.paragraphs).toEqual([{ range: { end: 19, start: 19 }, text: "A." }])
    expect(result.repairs).toEqual(["skipped-line", "skipped-line"])
  })

  test("keeps points that have no ranges at all, block by block", () => {
    const short = { end: 21, start: 19 }
    const result = parsed("First  point.\nSecond point.\n", short)

    expect(result.paragraphs).toEqual([
      { range: { end: 19, start: 19 }, text: "First point." },
      { range: { end: 20, start: 20 }, text: "Second point." },
    ])
    expect(result.repairs).toEqual(["salvaged"])
    expect(textDeltas(result.events, 0)).toBe("First point.")
  })

  test("lets unranged points that outnumber the movement's blocks share the last block", () => {
    const output = "First point.\nSecond point.\nThird point.\nFourth point.\n"

    expect(parsed(output, { end: 20, start: 19 }).paragraphs).toEqual([
      { range: { end: 19, start: 19 }, text: "First point." },
      { range: { end: 20, start: 20 }, text: "Second point." },
      { range: { end: 20, start: 20 }, text: "Third point." },
      { range: { end: 20, start: 20 }, text: "Fourth point." },
    ])
  })

  test("is empty when the model writes nothing usable", () => {
    for (const output of ["", "\n\n", "```\n```\n", "[19..21]\n", "---\n...\n"]) {
      expect(parsed(output, MOVEMENT).paragraphs).toEqual([])
    }
  })
})

describe("a stream that is cut off", () => {
  test("discards a last line whose range was still arriving", () => {
    const parser = createCompactParser(MOVEMENT)
    parser.push("[19..21] A.\n[2")

    expect(parser.abort()).toEqual([
      { index: 0, paragraph: { range: { end: 21, start: 19 }, text: "A." }, type: "close" },
    ])
    expect(parser.paragraphs()).toEqual([{ range: { end: 21, start: 19 }, text: "A." }])
  })

  test("reads the same last line as complete when the stream ran to its end", () => {
    const parser = createCompactParser(MOVEMENT)
    parser.push("[19..21] A.\n[22] 1984.")
    parser.end()

    expect(ranges(parser.paragraphs())).toEqual(["19..21", "22..22"])
  })

  test("closes a paragraph that was being typed with the text it has", () => {
    const parser = createCompactParser(MOVEMENT)
    parser.push("[19..21] A.\n[22] Half a sent")
    parser.abort()

    expect(parser.paragraphs()).toEqual([
      { range: { end: 21, start: 19 }, text: "A." },
      { range: { end: 22, start: 22 }, text: "Half a sent" },
    ])
    expect(parser.abort()).toEqual([])
    expect(parser.push("ence.\n")).toEqual([])
  })
})

describe("line endings", () => {
  const SEPARATORS = {
    "a lone carriage return": "\r",
    "a next-line character": String.fromCodePoint(0x85),
    "a paragraph separator": String.fromCodePoint(0x20_29),
    "a line separator": String.fromCodePoint(0x20_28),
  }

  for (const [name, separator] of Object.entries(SEPARATORS)) {
    test(`ends a paragraph at ${name}`, () => {
      const output = ["[19..21] First paragraph.", "[22] Second paragraph.", ""].join(separator)

      expect(parsed(output, MOVEMENT).paragraphs).toEqual(TWO)
    })
  }
})

describe("long lines", () => {
  test("reads a 100,000-character line of any kind without rereading it per character", () => {
    const lines = [
      "1".repeat(100_000),
      "|---".repeat(25_000),
      ".".repeat(100_000),
      "x".repeat(100_000),
    ]
    const started = performance.now()

    for (const line of lines) {
      const parser = createCompactParser(MOVEMENT)
      parser.push(`[19] A.\n${line}\n[20] B.\n`)
      parser.end()

      expect(ranges(parser.paragraphs())).toEqual(["19..19", "20..20"])
    }

    expect(performance.now() - started).toBeLessThan(1000)
  })

  test("retains a paragraph after a long range or padding", () => {
    for (const prefix of [`[19]${" ".repeat(80)}`, `[${"0".repeat(80)}19]`]) {
      const result = parsed(`${prefix} Actual paragraph.\n`, MOVEMENT, 3)

      expect(result.paragraphs).toEqual([
        { range: { end: 19, start: 19 }, text: "Actual paragraph." },
      ])
      expect(result.repairs).toEqual([])
    }
  })

  test("skips a long preamble without exhausting the call stack", () => {
    const parser = createCompactParser(MOVEMENT)
    const lineCount = 1_000_000
    parser.push(`${"a\n".repeat(lineCount)}[19] First paragraph.\n`)
    parser.end()

    expect(parser.repairs()).toHaveLength(lineCount)
    expect(parser.paragraphs()).toEqual([
      { range: { end: 19, start: 19 }, text: "First paragraph." },
    ])
  })

  test("reads a range of any number of digits", () => {
    expect(parsed("[19..1234567890] A.\n", MOVEMENT).paragraphs).toEqual([
      { range: MOVEMENT, text: "A." },
    ])
  })
})

describe("arbitrary output", () => {
  const FRAGMENTS = [
    "[19..21] ",
    "[22] ",
    "[25-27]",
    "[40..50] ",
    "[21..19] ",
    "18",
    "..",
    "[",
    "] ",
    "- ",
    "**",
    "```",
    "## ",
    "some words here",
    "x",
    " ",
    "\n",
    "\n",
    "\n\n",
    ": ",
    "…",
  ]

  test("always yields ranges inside the movement, in order, at every chunking", () => {
    const random = createRandom(11)

    for (let sample = 0; sample < 400; sample += 1) {
      const length = 1 + Math.floor(random() * 30)
      const output = Array.from(
        { length },
        () => FRAGMENTS[Math.floor(random() * FRAGMENTS.length)] ?? ""
      ).join("")
      const whole = run([output], MOVEMENT)
      const chunked = run(chunkBySeed(output, sample + 1, 7), MOVEMENT)

      expect(chunked.paragraphs).toEqual(whole.paragraphs)
      expect(chunked.repairs).toEqual(whole.repairs)
    }
  })
})
