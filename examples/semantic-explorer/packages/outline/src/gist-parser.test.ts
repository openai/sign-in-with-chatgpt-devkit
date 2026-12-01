import { describe, expect, test } from "bun:test"

import { createGistParser } from "./gist-parser.ts"
import { chunkings } from "./seeded-chunks.ts"
import { countWords } from "./words.ts"

type Run = { readonly gist: string; readonly typed: string; readonly wasCut: boolean }

/** Feeds chunks to a fresh parser, checking after each that what was typed is the gist so far. */
const run = (chunks: readonly string[]): Run => {
  const parser = createGistParser()
  let typed = ""

  for (const chunk of chunks) {
    typed += parser.push(chunk)
    expect(parser.gist()).toBe(typed)
    expect(typed).toBe(typed.trim())
  }

  typed += parser.end()

  return { gist: parser.gist(), typed, wasCut: parser.wasCut() }
}

/** Runs one output whole and at many chunkings, and requires them all to agree. */
const parsed = (output: string): Run => {
  const whole = run([output])

  for (const chunks of chunkings(output, 40)) {
    const result = run(chunks)

    expect(result.gist).toBe(whole.gist)
    expect(result.typed).toBe(whole.gist)
    expect(result.wasCut).toBe(whole.wasCut)
  }

  return whole
}

const GIST =
  "A memorized opening fails at the first surprise, while an endgame principle keeps working."

describe("createGistParser", () => {
  test("reads a one-sentence response, with or without a final newline", () => {
    expect(parsed(`${GIST}\n`).gist).toBe(GIST)
    expect(parsed(GIST).gist).toBe(GIST)
  })

  test("types the gist as it arrives", () => {
    const parser = createGistParser()

    expect(parser.push("A memorized ")).toBe("A memorized")
    expect(parser.push("opening fails")).toBe(" opening fails")
    expect(parser.push(".\n")).toBe(".")
    expect(parser.end()).toBe("")
    expect(parser.gist()).toBe("A memorized opening fails.")
  })

  const DRIFT = {
    "a blank line first": `\n\n${GIST}\n`,
    "a code fence around it": `\`\`\`\n${GIST}\n\`\`\`\n`,
    "a gist label": `gist: ${GIST}\n`,
    "a gist label in bold": `**Gist:** ${GIST}\n`,
    "closing remarks after a blank line": `${GIST}\n\nLet me know if you want it shorter.\n`,
    "extra whitespace": `   A memorized   opening fails at the first surprise, while an endgame principle keeps  working.  \n`,
    "windows line endings": `${GIST}\r\n`,
  }

  for (const [name, output] of Object.entries(DRIFT)) {
    test(`reads through ${name}`, () => {
      expect(parsed(output).gist).toBe(GIST)
    })
  }

  test("keeps a gist that opens with a # as gist text", () => {
    expect(parsed("#1 on every list, the endgame comes first.\n").gist).toBe(
      "#1 on every list, the endgame comes first."
    )
    expect(parsed("# Not a heading here\n").gist).toBe("# Not a heading here")
  })

  test("ends a line at any line ending", () => {
    for (const ending of ["\r", String.fromCodePoint(0x85), String.fromCodePoint(0x20_28)]) {
      expect(
        parsed(`gist: ${GIST}${ending}${ending}chatter after a blank line${ending}`).gist
      ).toBe(GIST)
    }
  })

  test("keeps what was typed and drops an undecided tail when the stream is cut off", () => {
    const typed = createGistParser()
    typed.push("A memorized opening fa")

    expect(typed.abort()).toBe("")
    expect(typed.gist()).toBe("A memorized opening fa")
    expect(typed.push("ils.")).toBe("")

    const undecided = createGistParser()
    undecided.push("gis")

    expect(undecided.abort()).toBe("")
    expect(undecided.gist()).toBe("")

    const completed = createGistParser()
    completed.push("gis")

    expect(completed.end()).toBe("gis")
  })

  test("joins a sentence that wraps onto a second line", () => {
    expect(parsed("A memorized opening fails\nat the first surprise.\n").gist).toBe(
      "A memorized opening fails at the first surprise."
    )
  })

  test("ignores a second labelled gist", () => {
    expect(parsed(`gist: ${GIST}\ngist: Another one.\nand its wrap\n`).gist).toBe(GIST)
  })

  test("cuts at the word limit and says so", () => {
    const long = Array.from({ length: 70 }, (_, word) => `w${word + 1}`).join(" ")
    const result = parsed(`${long}\n`)

    expect(countWords(result.gist)).toBe(50)
    expect(result.gist.endsWith("w50…")).toBe(true)
    expect(result.wasCut).toBe(true)
    expect(parsed(`${GIST}\n`).wasCut).toBe(false)
  })

  test("cuts before a supplementary Han character split between chunks", () => {
    const prefix = `${"a ".repeat(49)}x`
    const character = "𠮷"

    for (const chunks of [[prefix + character], [prefix, character[0] ?? "", character.slice(1)]]) {
      expect(run(chunks)).toEqual({ gist: `${prefix}…`, typed: `${prefix}…`, wasCut: true })
    }
  })

  test("streams a long Latin word adjoining Han without re-reading every prefix", () => {
    const word = "a".repeat(100_000)
    const started = performance.now()

    for (const token of [`猫${word}`, `${word}猫`]) {
      const parser = createGistParser()
      parser.push(token)
      parser.end()

      expect(parser.gist()).toBe(token)
    }

    expect(performance.now() - started).toBeLessThan(1000)
  })

  test("is empty when the model writes nothing usable", () => {
    for (const output of ["", "\n\n", "```\n```\n", "---\n"]) {
      expect(parsed(output).gist).toBe("")
    }
  })

  test("returns nothing once ended", () => {
    const parser = createGistParser()
    parser.push(GIST)
    parser.end()

    expect(parser.push(" More.")).toBe("")
    expect(parser.end()).toBe("")
    expect(parser.gist()).toBe(GIST)
  })
})
