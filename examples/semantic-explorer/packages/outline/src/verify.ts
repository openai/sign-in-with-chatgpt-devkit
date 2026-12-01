import { MAX_GIST_WORDS, MAX_POINT_WORDS } from "./limits.ts"
import { formatRange } from "./movement.ts"
import type { BlockRange, CompactParagraph, Movement } from "./movement.ts"
import { countWords } from "./words.ts"

/** The rules a finished outline can break. */
export type OutlineRule =
  | "no-movements"
  | "movement-id"
  | "range-backwards"
  | "range-fractional"
  | "cover-start"
  | "cover-gap"
  | "cover-overlap"
  | "cover-end"
  | "empty-heading"
  | "gist-too-long"

/** The rules a movement's finished points can break. */
export type CompactRule =
  | "no-points"
  | "empty-point"
  | "point-too-long"
  | "range-backwards"
  | "range-fractional"
  | "range-outside-movement"
  | "range-order"

/** One broken rule. `rule` is stable for filtering; `message` says where and by how much. */
export type Violation<Rule extends string> = {
  readonly rule: Rule
  readonly message: string
}

/** A movement together with its points. One "paragraph" is one point. */
export type CompactRendition = {
  readonly movement: Movement
  readonly paragraphs: readonly CompactParagraph[]
}

/**
 * Checks a finished outline against its rules: the movements are numbered from 1, their ranges
 * are whole block indices that start at the first bound, follow each other with no gap or overlap and end at the last bound,
 * every heading has text, and every gist is within the word limit.
 *
 * Returns one violation per broken rule per movement; an empty list means the outline is valid.
 */
export const verifyOutline = (
  movements: readonly Movement[],
  bounds: BlockRange
): Violation<OutlineRule>[] => {
  const violations: Violation<OutlineRule>[] = []
  const report = (rule: OutlineRule, message: string): void => {
    violations.push({ message, rule })
  }
  let expectedStart = bounds.start

  for (const [position, movement] of movements.entries()) {
    const { range } = movement
    const name = `movement ${movement.id} (${formatRange(range)})`

    if (movement.id !== position + 1) {
      report("movement-id", `${name} is at position ${position + 1}`)
    }

    if (range.end < range.start) {
      report("range-backwards", `${name} ends before it starts`)
    }

    if (!(Number.isInteger(range.start) && Number.isInteger(range.end))) {
      report("range-fractional", `${name} is not on whole block indices`)
    }

    if (range.start !== expectedStart) {
      const between = range.start > expectedStart ? "cover-gap" : "cover-overlap"
      report(
        position === 0 ? "cover-start" : between,
        `${name} starts at ${range.start}, expected ${expectedStart}`
      )
    }

    if (movement.heading.trim() === "") {
      report("empty-heading", `${name} has no heading`)
    }

    const gistWords = countWords(movement.gist)

    if (gistWords > MAX_GIST_WORDS) {
      report("gist-too-long", `${name} has a gist of ${gistWords} words, limit ${MAX_GIST_WORDS}`)
    }

    expectedStart = Math.max(range.end, range.start) + 1
  }

  if (movements.length === 0) {
    report("no-movements", "the outline has no movements")
  } else if (expectedStart !== bounds.end + 1) {
    report("cover-end", `the outline ends at ${expectedStart - 1}, expected ${bounds.end}`)
  }

  return violations
}

const verifyRendition = (
  { movement, paragraphs }: CompactRendition,
  report: (rule: CompactRule, message: string) => void
): void => {
  const within = movement.range
  let previousStart = Number.NEGATIVE_INFINITY

  if (paragraphs.length === 0) {
    report("no-points", `movement ${movement.id} has no points`)
  }

  for (const [position, { range, text }] of paragraphs.entries()) {
    const name = `movement ${movement.id} point ${position + 1} [${formatRange(range)}]`
    const words = countWords(text)

    if (words === 0) {
      report("empty-point", `${name} has no text`)
    }

    if (words > MAX_POINT_WORDS) {
      report("point-too-long", `${name} has ${words} words, limit ${MAX_POINT_WORDS}`)
    }

    if (range.end < range.start) {
      report("range-backwards", `${name} ends before it starts`)
    }

    if (!(Number.isInteger(range.start) && Number.isInteger(range.end))) {
      report("range-fractional", `${name} is not on whole block indices`)
    }

    if (range.start < within.start || range.end > within.end) {
      report("range-outside-movement", `${name} is outside ${formatRange(within)}`)
    }

    if (range.start < previousStart) {
      report("range-order", `${name} starts before ${previousStart}, where the point above starts`)
    }

    previousStart = Math.max(previousStart, range.start)
  }
}

/**
 * Checks finished points against their rules, movement by movement: the movement has points, each
 * has text of at most `MAX_POINT_WORDS` words, and their ranges are whole block indices inside
 * the movement that never go backwards (each point starts at or after the start of the one above
 * it). Points may share blocks, so overlap is not a violation.
 *
 * Returns one violation per broken rule per point; an empty list means the points are valid.
 */
export const verifyCompact = (
  renditions: readonly CompactRendition[]
): Violation<CompactRule>[] => {
  const violations: Violation<CompactRule>[] = []

  for (const rendition of renditions) {
    verifyRendition(rendition, (rule, message) => {
      violations.push({ message, rule })
    })
  }

  return violations
}
