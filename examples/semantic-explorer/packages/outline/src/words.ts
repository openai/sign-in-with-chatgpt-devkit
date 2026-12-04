import { COMPACT_STUB_CHARS, isStub, lineText, truncate } from "./block-line.ts"
import type { Block } from "./block.ts"

/**
 * Which words of the source count when a movement is sized for splitting into parts.
 *
 * - `"shown"`, the default: prose blocks in full; code and table blocks only up to the length a
 *   points prompt shows them at, since that is all of them the model reads.
 * - `"full"`: every word of every block.
 */
export type WordBasis = "full" | "shown"

const TOKENS = /[^\s\u0085]+/gu

// Scripts written without spaces between words, where a whole sentence is one whitespace token.
// Korean is not among them: it puts spaces between words.
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

// Absent in some older runtimes, where unspaced scripts fall back to one word per token.
const segmenter =
  "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "word" }) : undefined

/** Whether text holds characters of a script that is written without spaces between words. */
export const hasUnspacedScript = (text: string): boolean => UNSPACED_SCRIPT.test(text)

/**
 * Counts the words in one token, a run of text with no whitespace in it. A token is one word,
 * punctuation and all, unless it is in a script written without spaces (Chinese, Japanese, Thai
 * and the like), where it is as many words as the runtime's word segmenter finds in it.
 */
export const countTokenWords = (token: string): number => {
  if (!(segmenter && hasUnspacedScript(token))) {
    return 1
  }

  let words = 0

  for (const segment of segmenter.segment(token)) {
    words += segment.isWordLike ? 1 : 0
  }

  return Math.max(words, 1)
}

/**
 * Counts words. Text in spaced scripts is counted by its whitespace-separated tokens, so
 * punctuation attached to a word is part of it; see `countTokenWords` for the scripts that are not.
 */
export const countWords = (text: string): number => {
  const tokens = text.match(TOKENS) ?? []

  if (!hasUnspacedScript(text)) {
    return tokens.length
  }

  let words = 0

  for (const token of tokens) {
    words += countTokenWords(token)
  }

  return words
}

/** The start of a token up to the end of its `count`th word, for a token in an unspaced script. */
const leadingTokenWords = (token: string, count: number): string => {
  let words = 0
  let end = 0

  for (const segment of segmenter?.segment(token) ?? []) {
    if (segment.isWordLike && words + 1 > count) {
      break
    }

    words += segment.isWordLike ? 1 : 0
    end = segment.index + segment.segment.length
  }

  return count < 1 ? "" : token.slice(0, end)
}

/**
 * Returns the text up to its first `limit` words, with an ellipsis when that cut anything off.
 * Whitespace is normalized to single spaces.
 */
export const leadingWords = (text: string, limit: number): string => {
  const kept: string[] = []
  let words = 0

  for (const token of text.match(TOKENS) ?? []) {
    const tokenWords = countTokenWords(token)

    if (words + tokenWords > limit) {
      // Only a token in an unspaced script holds several words, so only it is cut inside.
      kept.push(leadingTokenWords(token, limit - words))

      return `${kept.join(" ").trimEnd()}…`
    }

    kept.push(token)
    words += tokenWords
  }

  return kept.join(" ")
}

/** Counts the source words of a set of blocks, on the given basis. */
export const countBlockWords = (blocks: readonly Block[], basis: WordBasis = "shown"): number => {
  let words = 0

  for (const block of blocks) {
    const text =
      basis === "shown" && isStub(block)
        ? truncate(lineText(block), COMPACT_STUB_CHARS)
        : block.text
    words += countWords(text)
  }

  return words
}
