import { isStub, lineText, truncate, COMPACT_STUB_CHARS } from "./block-line.ts"
import type { Block } from "./block.ts"
import type { Movement } from "./movement.ts"
import { DEFAULT_MAX_BLOCK_CHARS, outlineLineChars } from "./outline-prompt.ts"
import type { OutlineWindow } from "./outline-prompt.ts"
import { absorbSmallRuns, atLeastOne, createRunSum, splitAtHeadings } from "./section-split.ts"
import type { Run } from "./section-split.ts"
import { countWords } from "./words.ts"

/** How a page is divided among parallel outline calls. */
export type WindowPlan = {
  /** The most outline calls one page may be split into. A hard limit: it wins over every other. */
  readonly maxWindows: number
  /**
   * About how many movements each window should yield. Output is the slow part of a call, so this
   * sets how long the slowest window takes; the page's movement target divided by it is how many
   * windows the plan aims for.
   */
  readonly movementsPerWindow: number
  /**
   * The most characters of rendered block lines one call may carry. This is the only limit that
   * cuts a stretch with no headings, where a cut costs coherence. It gives way when keeping to it
   * would take more than `maxWindows` calls.
   */
  readonly maxWindowChars: number
  /** The per-block cap the windows will be rendered with. */
  readonly maxBlockChars: number
  /**
   * A window asked for at least this many movements gets its gists from separate calls. Such a
   * window is a stretch with no headings to cut at. Measured on unheaded essays: at 8 movements
   * every heading was up in 4.1 to 4.5 seconds against 8.0 to 8.4 and every gist in 6.2 to 8.3
   * against 8.7 to 9.0; at 6 movements the headings still came sooner (3.6 against 6.0) but the
   * gists did not (7.4 against 6.6), for seven calls in place of one. `Infinity` turns it off.
   */
  readonly separateGistsFrom: number
}

/**
 * The plan measured as fastest on the fixture pages without changing what the outline says: two
 * movements per window, eight windows at most.
 */
export const DEFAULT_WINDOW_PLAN: WindowPlan = {
  maxBlockChars: DEFAULT_MAX_BLOCK_CHARS,
  maxWindowChars: 120_000,
  maxWindows: 8,
  movementsPerWindow: 2,
  separateGistsFrom: 7,
}

/** The fewest and most movements a whole page is asked for. */
const MIN_PAGE_MOVEMENTS = 2
const MAX_PAGE_MOVEMENTS = 24

/** A page of `n` weighted words is asked for about `sqrt(n) / 8` movements. */
const TARGET_DIVISOR = 8

/**
 * List items count for a quarter of their words. A long list is one move of the page however many
 * items it has (a reference list, a link list, a changelog), while a few bullets inside a section
 * barely change that section's weight either way.
 */
const LIST_ITEM_WEIGHT = 0.25

/** Pages asked for fewer movements than this are outlined in one call. */
const SPLIT_FROM_MOVEMENTS = 5

/**
 * An image counts for at least this many words. Its alt text is a few words, but a chart or a
 * diagram carries about a paragraph, and a page of figures deserves more than the minimum.
 */
const IMAGE_WEIGHT = 40

/** A window lighter than this share of the window budget is folded into its neighbour. */
const SMALL_WINDOW_SHARE = 0.3

/** How much the window budget grows per retry when a plan comes out with too many windows. */
const BUDGET_GROWTH = 1.2

/**
 * How much a block counts toward the number of movements a page deserves: its words, with code
 * and tables counted as far as a reader skims them and list items discounted.
 */
const movementWeight = (block: Block): number => {
  const text = isStub(block) ? truncate(lineText(block), COMPACT_STUB_CHARS) : block.text
  const words = countWords(text)

  if (block.kind === "image") {
    return Math.max(words, IMAGE_WEIGHT)
  }

  return block.kind === "list-item" ? words * LIST_ITEM_WEIGHT : words
}

const targetFor = (weight: number): number =>
  Math.min(
    MAX_PAGE_MOVEMENTS,
    Math.max(MIN_PAGE_MOVEMENTS, Math.round(Math.sqrt(weight) / TARGET_DIVISOR))
  )

/**
 * About how many movements a whole page should be outlined into, from its length. The count grows
 * with the square root of the page's words: an 800-word post gets about 4, a 2,000-word essay 6,
 * a 12,000-word article 14.
 */
export const pageMovementTarget = (blocks: readonly Block[]): number => {
  let weight = 0

  for (const block of blocks) {
    weight += movementWeight(block)
  }

  // A movement holds at least one block, so a page cannot be asked for more than it has.
  return Math.max(1, Math.min(targetFor(weight), blocks.length))
}

/** Shares `total` among parts in proportion to their weights, giving every part at least one. */
const shareTarget = (
  runs: readonly Run[],
  weightOf: (run: Run) => number,
  total: number
): number[] => {
  const weights = runs.map(weightOf)
  const sum = weights.reduce((acc, weight) => acc + weight, 0)
  const exact = weights.map((weight) => (sum === 0 ? 0 : (weight / sum) * total))
  const shares = runs.map(() => 1)

  // Each of the page's at most 24 movements goes to the most underrepresented window with room.
  for (let assigned = runs.length; assigned < total; assigned += 1) {
    let best = -1
    let largestDeficit = Number.NEGATIVE_INFINITY

    for (const [position, run] of runs.entries()) {
      const share = shares[position] ?? 1
      const deficit = (exact[position] ?? 0) - share

      if (share < run.to - run.from && deficit > largestDeficit) {
        best = position
        largestDeficit = deficit
      }
    }

    if (best === -1) {
      break
    }

    shares[best] = (shares[best] ?? 1) + 1
  }

  return shares
}

/**
 * Plans the outline calls for a page: consecutive windows of blocks, each with the number of
 * movements it should yield. No blocks give no windows; a page short enough to need fewer than
 * five movements (about 1,300 words) gives one.
 *
 * The page gets a movement target from its length, and is cut into windows that should each yield
 * about `movementsPerWindow` of them, so that parallel calls finish together and the merged outline
 * has as many movements as one call over the whole page would give. Cuts fall only right before
 * headings, at the shallowest level first, since those are boundaries the outline would have
 * anyway. A stretch with no headings is never cut for speed, only when it is over
 * `maxWindowChars`: cutting prose at an arbitrary paragraph forces a movement boundary there, and
 * measured on two essays those forced boundaries split a section in two about half the time. Such
 * a stretch stays one window and is made fast another way: from `separateGistsFrom` movements up,
 * the window is marked `gists: "separate"`, its outline call writes only ranges and headings, and
 * its gists are written in parallel, one call per movement.
 *
 * Give each window to `renderOutlineInput`, its range to `createOutlineParser`, and join the
 * windows' outlines with `mergeWindowOutlines`.
 */
export const planWindows = (
  blocks: readonly Block[],
  plan: WindowPlan = DEFAULT_WINDOW_PLAN
): OutlineWindow[] => {
  const weightOf = createRunSum(blocks.map(movementWeight))
  // Rendering a block to measure it is the costly part, so each block is measured once.
  const charsOf = createRunSum(blocks.map((block) => outlineLineChars(block, plan.maxBlockChars)))
  const pageWeight = weightOf({ from: 0, to: blocks.length })
  const pageTarget = targetFor(pageWeight)
  const maxWindows = Math.floor(atLeastOne(plan.maxWindows))
  const perWindow = atLeastOne(plan.movementsPerWindow)
  // A page that needs only a few movements finishes about as fast in one call as in two.
  const wanted =
    pageTarget < SPLIT_FROM_MOVEMENTS
      ? 1
      : Math.min(maxWindows, Math.max(1, Math.round(pageTarget / perWindow)))

  const attempt = (budget: number, maxChars: number): Run[] => {
    const fitsCall = (run: Run): boolean => charsOf(run) <= maxChars

    return absorbSmallRuns(
      blocks,
      splitAtHeadings(blocks, (run) => fitsCall(run) && weightOf(run) <= budget, fitsCall),
      (run) => weightOf(run) < budget * SMALL_WINDOW_SHARE,
      fitsCall
    )
  }

  let budget = pageWeight / wanted
  let maxChars = atLeastOne(plan.maxWindowChars)
  let runs = attempt(budget, maxChars)

  // The window limit is the user's and it is hard. Packing whole sections can leave a window or
  // two more than wanted, so first the movement budget is loosened; if the page is still over the
  // limit it is on call size alone, and then calls are allowed to grow past `maxWindowChars`.
  // Both budgets end up holding the whole page, which is one window, so the loop ends.
  while (runs.length > maxWindows) {
    if (budget < pageWeight) {
      budget *= BUDGET_GROWTH
    } else {
      maxChars *= BUDGET_GROWTH
    }

    runs = attempt(budget, maxChars)
  }

  const targets = shareTarget(runs, weightOf, Math.min(pageTarget, blocks.length))
  const windows: OutlineWindow[] = []

  for (const [position, run] of runs.entries()) {
    const first = blocks[run.from]
    const last = blocks[run.to - 1]

    if (first && last) {
      const movementTarget = targets[position] ?? 1
      windows.push({
        gists: movementTarget >= plan.separateGistsFrom ? "separate" : "inline",
        movementTarget,
        part: position + 1,
        parts: runs.length,
        range: { end: last.index, start: first.index },
      })
    }
  }

  return windows
}

/**
 * Joins the finished outlines of consecutive windows into one outline of the page, renumbering
 * movement ids from 1. Each window's outline covers its window exactly, so the result covers the
 * page exactly.
 */
export const mergeWindowOutlines = (outlines: readonly (readonly Movement[])[]): Movement[] =>
  outlines.flat().map((movement, position) => ({ ...movement, id: position + 1 }))
