import { headingLevel } from "./block-line.ts"
import type { Block } from "./block.ts"

/**
 * A run of consecutive blocks, by position in the list it was cut from: `from` is the first
 * block's position and `to` is one past the last. Positions keep every measurement of a run a
 * subtraction of two running totals, however the runs are cut and joined.
 */
export type Run = { readonly from: number; readonly to: number }

/** Says whether a run is small enough to stay in one piece. */
export type Fits = (run: Run) => boolean

/** Builds a function that sums `values` over a run in constant time. */
export const createRunSum = (values: readonly number[]): ((run: Run) => number) => {
  const totals = [0]
  let total = 0

  for (const value of values) {
    total += value
    totals.push(total)
  }

  return ({ from, to }) => (totals[to] ?? total) - (totals[from] ?? 0)
}

/**
 * A limit as given by a caller, made usable: at least 1, and 1 when it is not a number. A limit of
 * zero or less could never be met, and the loops that loosen a plan until it is would not end.
 */
export const atLeastOne = (limit: number): number => (Number.isNaN(limit) ? 1 : Math.max(limit, 1))

const join = (first: Run, last: Run): Run => ({ from: first.from, to: last.to })

/**
 * Splits consecutive blocks into consecutive runs that each fit, cutting where the page itself is
 * divided: right before headings, at the shallowest heading level first. The blocks are cut into
 * their top-level sections, whole sections are packed together while they fit, and a section that
 * does not fit is cut the same way one level down.
 *
 * A heading is never cut off from what it introduces: there is no cut between a heading and a
 * heading or text that directly follows it, so no run ends on the heading of the next one's
 * section.
 *
 * A stretch with no headings left has no good place to cut, so it is judged by `fitsUnheaded`
 * instead: kept whole when that passes, and otherwise cut between blocks into runs that pass it.
 * A single block is never split, so a run of one block (and the headings above it) may not fit.
 *
 * `fits` and `fitsUnheaded` must be monotonic: a run that fits still fits when it is shortened.
 */
export const splitAtHeadings = (
  blocks: readonly Block[],
  fits: Fits,
  fitsUnheaded: Fits
): Run[] => {
  // 0 for a block that is not a heading, so that "has content" is a comparison with zero.
  const levels = blocks.map((block) => (block.kind === "heading" ? headingLevel(block) : 0))

  // The shallowest heading level in the run, looking past the headings the run opens with: those
  // head the run itself and are not places to cut it.
  const cutLevel = (run: Run): number | undefined => {
    let position = run.from
    let level: number | undefined

    while (position < run.to && (levels[position] ?? 0) > 0) {
      position += 1
    }

    for (; position < run.to; position += 1) {
      const here = levels[position] ?? 0

      if (here > 0 && levels[position - 1] === 0 && (level === undefined || here < level)) {
        level = here
      }
    }

    return level
  }

  // Cuts where `isCut` says so, but only once the section so far holds a block that is not a
  // heading. Every section but the last therefore has content, and is shorter than the run.
  const cut = (run: Run, isCut: (position: number, sectionStart: number) => boolean): Run[] => {
    const sections: Run[] = []
    let start = run.from

    for (let position = run.from; position < run.to; position += 1) {
      if (position > start && levels[position - 1] === 0 && isCut(position, start)) {
        sections.push({ from: start, to: position })
        start = position
      }
    }

    sections.push({ from: start, to: run.to })

    return sections
  }

  const split = (run: Run): Run[] => {
    if (run.to - run.from <= 1 || fits(run)) {
      return [run]
    }

    const level = cutLevel(run)

    if (level === undefined) {
      // Greedy, block by block: cut before the block that would take the run over the limit.
      return fitsUnheaded(run)
        ? [run]
        : cut(run, (position, start) => !fitsUnheaded({ from: start, to: position + 1 }))
    }

    const runs: Run[] = []
    let packed: Run | undefined

    for (const section of cut(run, (position) => levels[position] === level)) {
      if (packed && !fits(join(packed, section))) {
        runs.push(packed)
        packed = undefined
      }

      if (fits(section)) {
        packed = packed ? join(packed, section) : section
      } else {
        // Its headings of this level are spent, so this recursion goes at most six levels deep.
        for (const part of split(section)) {
          runs.push(part)
        }
      }
    }

    if (packed) {
      runs.push(packed)
    }

    return runs
  }

  return blocks.length === 0 ? [] : split({ from: 0, to: blocks.length })
}

/**
 * Folds each run that `isSmall` into a neighbour, so that no piece is too small to be worth a
 * model call of its own. A small run that opens a section whose subsections fill the next run
 * joins that run, since it is their heading and introduction; any other joins the run before it,
 * and a small first run joins the second. A fold happens only when the joined run passes `fits`.
 */
export const absorbSmallRuns = (
  blocks: readonly Block[],
  runs: readonly Run[],
  isSmall: Fits,
  fits: Fits
): Run[] => {
  const levelAt = (position: number): number => {
    const block = blocks[position]

    return block?.kind === "heading" ? headingLevel(block) : 0
  }
  const introduces = (run: Run, next: Run): boolean =>
    levelAt(run.from) > 0 && levelAt(next.from) > levelAt(run.from)
  const merged: Run[] = []
  let carried: Run | undefined

  for (const [position, run] of runs.entries()) {
    const current = carried ? join(carried, run) : run
    const next = runs[position + 1]
    const previous = merged.at(-1)
    const small = isSmall(current)
    const foldsForward =
      small &&
      next !== undefined &&
      (introduces(current, next) || previous === undefined) &&
      fits(join(current, next))
    carried = undefined

    if (foldsForward) {
      carried = current
    } else if (small && previous && fits(join(previous, current))) {
      merged[merged.length - 1] = join(previous, current)
    } else {
      merged.push(current)
    }
  }

  return merged
}
