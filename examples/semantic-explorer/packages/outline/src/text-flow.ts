import { countTokenWords, hasUnspacedScript } from "./words.ts"

/** Turns raw streamed text into the pieces to append to what the reader sees. */
export type TextFlow = {
  /**
   * Takes the next raw piece and returns what to append to the visible text, which may be empty.
   * A line break in the source is fed as whitespace.
   */
  readonly take: (chunk: string) => string
  /** Whether the word limit was reached and the rest of the text was left out. */
  readonly wasCut: () => boolean
}

const ASCII_WORD = /^[A-Za-z0-9]/u
const WORD_PIECES = /[A-Za-z0-9]+|./gsu
const TOKENS = /[\s\u0085]+|[^\s\u0085]+/gu

/**
 * Streams text with its whitespace normalized: nothing before the first word, single spaces
 * between words, nothing after the last. Whitespace is held back until the next word arrives, so
 * the visible text never ends in a space and the pieces always concatenate to the final text.
 *
 * At `maxWords` the text stops and an ellipsis is attached, so the result counts as at most
 * `maxWords` words by `countWords`. The cut does not depend on how the text was chunked.
 */
export const createTextFlow = (maxWords = Number.POSITIVE_INFINITY): TextFlow => {
  const counts = Number.isFinite(maxWords)
  // Words in the tokens that have ended, and the token still arriving.
  let wordsBefore = 0
  let token = ""
  let unspaced = false
  let asciiTail = false
  let started = false
  let gap = false
  let cut = false
  let highSurrogate = ""

  // How much of `piece` the open token can take before the text is over the limit. A token in an
  // unspaced script grows by words as it grows by characters. Try each possible boundary so the
  // cut is the same for every chunking.
  const roomFor = (piece: string): number => {
    unspaced ||= hasUnspacedScript(piece)

    if (!unspaced) {
      asciiTail = ASCII_WORD.test(piece.slice(-1))
      return wordsBefore + 1 > maxWords ? 0 : piece.length
    }

    let taken = 0

    for (const [run] of piece.matchAll(WORD_PIECES)) {
      // Adjacent ASCII letters and digits have no internal word boundary, even in mixed text.
      const ascii = ASCII_WORD.test(run)

      if (
        !(ascii && asciiTail) &&
        wordsBefore + countTokenWords(token + piece.slice(0, taken) + run) > maxWords
      ) {
        break
      }

      asciiTail = ascii
      taken += run.length
    }

    return taken
  }

  const takeWord = (piece: string): string => {
    const room = counts ? roomFor(piece) : piece.length
    const taken = piece.slice(0, room)
    const spaced = gap && taken !== "" ? ` ${taken}` : taken

    if (counts) {
      token += taken
    }

    if (taken !== "") {
      started = true
      gap = false
    }

    if (room < piece.length) {
      cut = true

      return `${spaced}…`
    }

    return spaced
  }

  const take = (chunk: string): string => {
    // A supplementary Han character can change the count. Wait for its low surrogate before
    // exposing either half, since a streamed delta cannot be taken back after the cut.
    const joined = highSurrogate + chunk
    const last = joined.codePointAt(joined.length - 1) ?? 0
    highSurrogate = counts && last >= 0xd8_00 && last <= 0xdb_ff ? joined.slice(-1) : ""
    const complete = highSurrogate === "" ? joined : joined.slice(0, -1)
    let out = ""

    for (const [piece] of complete.matchAll(TOKENS)) {
      if (cut) {
        break
      }

      if (/^[\s\u0085]/u.test(piece)) {
        wordsBefore += token === "" ? 0 : countTokenWords(token)
        token = ""
        unspaced = false
        asciiTail = false
        gap = started
      } else {
        out += takeWord(piece)
      }
    }

    return out
  }

  return { take, wasCut: () => cut }
}
