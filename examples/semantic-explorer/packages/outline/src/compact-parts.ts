import type { Block } from "./block.ts"
import type { BlockRange } from "./movement.ts"
import { absorbSmallRuns, atLeastOne, createRunSum, splitAtHeadings } from "./section-split.ts"
import type { Run } from "./section-split.ts"
import { countBlockWords } from "./words.ts"
import type { WordBasis } from "./words.ts"

/**
 * The most source words one points call takes before a movement is split. The prompt caps a call
 * at 10 points, so a part's time is roughly fixed by that cap: measured on the default tier,
 * sections of 690 to 1,050 words came back as 9 or 10 points in 5.5 to 7.3 seconds from one call.
 * Splitting the same sections at 600 words saved no time and returned 19 and 38 points, because
 * each part gets its own cap. So only a very long section is split.
 */
export const DEFAULT_COMPACT_PART_WORDS = 1500

/** The most parallel calls one movement is split into. */
export const MAX_COMPACT_PARTS = 4

/** A part lighter than this share of the part size is folded into its neighbour. */
const SMALL_PART_SHARE = 0.3

/** How much the part size grows per retry when a plan comes out with too many parts. */
const PART_GROWTH = 1.25

/**
 * Plans the points calls for one movement: consecutive block ranges that together cover the
 * movement, each holding at most about `maxPartWords` source words. A movement within the limit
 * is one part, its own range.
 *
 * Cuts fall right before headings where the movement has them, and otherwise between blocks,
 * which costs little here because a point rarely spans many blocks. Give each part to
 * `renderCompactInput` and `createCompactParser`, run the calls in parallel, and show the parts'
 * paragraphs in order.
 */
export const planCompactParts = (
  blocks: readonly Block[],
  movement: BlockRange,
  maxPartWords: number = DEFAULT_COMPACT_PART_WORDS,
  basis: WordBasis = "shown"
): BlockRange[] => {
  const own = blocks.filter((block) => block.index >= movement.start && block.index <= movement.end)
  const wordsIn = createRunSum(own.map((block) => countBlockWords([block], basis)))
  const total = wordsIn({ from: 0, to: own.length })

  const attempt = (limit: number): Run[] => {
    const fits = (run: Run): boolean => wordsIn(run) <= limit

    return absorbSmallRuns(
      own,
      splitAtHeadings(own, fits, fits),
      (run) => wordsIn(run) < limit * SMALL_PART_SHARE,
      // A folded tail may take its part a little over the limit, which is only a target here.
      () => true
    )
  }

  let limit = atLeastOne(maxPartWords)
  let runs = attempt(limit)

  while (runs.length > MAX_COMPACT_PARTS && limit < total) {
    limit *= PART_GROWTH
    runs = attempt(limit)
  }

  const parts: BlockRange[] = []

  for (const run of runs) {
    const first = own[run.from]
    const last = own[run.to - 1]

    if (first && last) {
      parts.push({ end: last.index, start: first.index })
    }
  }

  return parts.length === 0 ? [movement] : parts
}
