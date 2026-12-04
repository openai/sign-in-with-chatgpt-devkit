import type { LineVerdict } from "./line-feed.ts"

/** What a gist line's prefix tells: whether it carried a `gist:` label. */
export type GistStart = { readonly labelled: boolean }

const SKIP = { as: "skip" } as const
const WHOLE = { as: "whole" } as const

const GIST_LABEL = /^[>*_-]*\s*gist(?:\*\*|__)?\s*[:：](?:\*\*|__)?\s*/iu

// Every prefix of a gist label matches this, and so do a few other short strings, which only means
// those lines wait a few characters longer before they are judged.
const MAYBE_GIST_LABEL = /^[\s>*_-]*g?i?s?t?[\s*_:：]*$/iu

const HALF_FENCE = /^`{1,2}$/u

// A markdown rule (`---`, `***`, `___`): decoration between lines, never gist text.
const RULE = /^[-*_][-*_\s]{2,}$/u

const textVerdict = (prefix: string): LineVerdict<GistStart> => {
  const label = GIST_LABEL.exec(prefix)

  return label
    ? { as: "text", from: label[0].length, start: { labelled: true } }
    : { as: "text", from: 0, start: { labelled: false } }
}

/**
 * Judges a line of gist text from its first characters: a code fence is skipped, and anything
 * else is text to stream, with a `gist:` label stripped.
 */
export const classifyGistLine = (prefix: string): LineVerdict<GistStart> | undefined => {
  if (HALF_FENCE.test(prefix) || MAYBE_GIST_LABEL.test(prefix)) {
    return undefined
  }

  return prefix.startsWith("```") ? SKIP : textVerdict(prefix)
}

/**
 * Judges a line that `classifyGistLine` was still waiting on. A blank line is handed over whole,
 * since a blank line is how a parser learns that a gist has ended.
 */
export const settleGistLine = (line: string): LineVerdict<GistStart> => {
  if (line.trim() === "") {
    return WHOLE
  }

  return HALF_FENCE.test(line) || RULE.test(line) ? SKIP : textVerdict(line)
}
