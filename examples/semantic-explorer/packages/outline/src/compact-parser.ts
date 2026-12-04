import { createLineFeed, MAX_UNDECIDED_CHARS } from "./line-feed.ts"
import type { LineVerdict } from "./line-feed.ts"
import type { BlockRange, CompactParagraph } from "./movement.ts"
import { createTextFlow } from "./text-flow.ts"
import type { TextFlow } from "./text-flow.ts"

/**
 * What the points stream reports, in the order a panel should apply it. One "paragraph" is one
 * point: the name is from when this level retold paragraphs.
 *
 * - `open`: a point's range prefix is complete. `range` is final.
 * - `text`: more text for the open point. Append `delta` to what is already shown.
 * - `close`: the paragraph is final. It comes when the next paragraph opens or the stream ends,
 *   not at the end of the paragraph's line, because the next line may still be its continuation.
 *
 * `index` is the paragraph's 0-based position among the movement's paragraphs.
 */
export type CompactEvent =
  | { readonly type: "open"; readonly index: number; readonly range: BlockRange }
  | { readonly type: "text"; readonly index: number; readonly delta: string }
  | { readonly type: "close"; readonly index: number; readonly paragraph: CompactParagraph }

/**
 * A place where the model's output broke the format and was fixed or left out.
 *
 * - `clamped`: a range reached outside the movement, went backwards, or started before the point
 *   above it, and was pulled to the nearest blocks the rules allow.
 * - `wrapped`: a line with no range followed a point and was appended to it, as a point that
 *   wrapped onto a second line.
 * - `dropped`: text had no block to go on, because the movement has none.
 * - `skipped-line`: a line of text before the first ranged point was ignored as a preamble. Blank
 *   lines, code fences and headings are not counted.
 * - `salvaged`: no line carried a range at all, so the lines became points on the movement's
 *   blocks one by one when the stream ended, with any lines left over sharing the last block.
 */
export type CompactRepair = "clamped" | "wrapped" | "dropped" | "skipped-line" | "salvaged"

/** An incremental parser for one movement's compact response. */
export type CompactParser = {
  /** Feeds the next text delta, of any size, and returns what it revealed. */
  readonly push: (delta: string) => CompactEvent[]
  /**
   * Ends a stream that ran to its end (`response.completed`) and returns the closing events. A
   * last line with no line ending is read as complete. Later calls and pushes return nothing.
   */
  readonly end: () => CompactEvent[]
  /**
   * Ends a stream that was cut off: an error, a failed or incomplete response, a cancelled
   * request. A last line whose range prefix was still arriving is discarded, and a paragraph that
   * was being typed is closed with the text it has. Returns the closing events, as `end` does.
   */
  readonly abort: () => CompactEvent[]
  /**
   * The points so far, the open one included. Their ranges are always inside the movement and
   * never go backwards: each starts at or after the start of the one before. They may share
   * blocks.
   */
  readonly paragraphs: () => CompactParagraph[]
  /** Every repair made so far, in order. Empty when the model followed the format exactly. */
  readonly repairs: () => CompactRepair[]
}

type OpenParagraph = {
  readonly range: BlockRange
  readonly flow: TextFlow
  text: string
}

/** The range a line claims, as written, or `undefined` when the line has no range prefix. */
type Claim = BlockRange | undefined

const SKIP = { as: "skip" } as const

// `[19..21] `, and what a drifting model writes instead: a list marker or bold around it, round
// brackets, `19-21` or `19–21`, a single index, a colon after it.
const BRACKETED =
  /^[\s>*+-]*[[(]\s*(?<start>\d+)(?:\s*(?:\.{2,}|…|-|–|—)\s*(?<end>\d+))?\s*[\])]\**\s*[:·|]?\s*/u

// Without brackets a number is a range only when it could not be the paragraph's first word:
// `19..21 Text` and `22: Text` are ranges, `1984 was the year` is text.
const BARE_RANGE = /^[\s>*+-]*(?<start>\d+)\s*(?:\.{2,}|…|-|–|—)\s*(?<end>\d+)\**\s*[:·|]?\s*/u
const BARE_INDEX = /^[\s>*+-]*(?<start>\d+)\**\s*[:·|]\s*/u

// A line made only of these characters could still be growing a range prefix.
const MAYBE_RANGE_PREFIX = /^[\s\d.[\]()…:·|>*+–—-]*$/u

const HALF_FENCE = /^`{1,2}$/u

const textVerdict = (prefix: string): LineVerdict<Claim> => {
  const match = BRACKETED.exec(prefix) ?? BARE_RANGE.exec(prefix) ?? BARE_INDEX.exec(prefix)
  const first = match?.groups?.start

  if (match === null || first === undefined) {
    return { as: "text", from: 0, start: undefined }
  }

  const start = Number(first)
  const end = Number(match.groups?.end ?? first)

  return { as: "text", from: match[0].length, start: { end, start } }
}

const classify = (prefix: string): LineVerdict<Claim> | undefined => {
  const body = prefix.trimStart()

  if (MAYBE_RANGE_PREFIX.test(prefix) || HALF_FENCE.test(body)) {
    return prefix.length >= MAX_UNDECIDED_CHARS ? { as: "whole" } : undefined
  }

  // The prompt asks for no headings and no fences, so a line that opens with one is not a paragraph.
  return body.startsWith("```") || body.startsWith("#") ? SKIP : textVerdict(prefix)
}

const DIGIT = /\d/u

// Judges a line made only of digits and punctuation. With a range prefix it is a paragraph if the
// prefix leaves any text. Without one it is text if it has a digit in it ("1984.") and noise if it
// has none (a rule of dashes, a row of dots).
const settle = (line: string): LineVerdict<Claim> => {
  const verdict = textVerdict(line)

  if (verdict.as !== "text") {
    return verdict
  }

  const hasText = verdict.start ? verdict.from < line.length : DIGIT.test(line)

  return hasText ? verdict : SKIP
}

/**
 * Creates an incremental parser for the points format, one point per line:
 *
 * ```
 * [19..21] A terse point.
 * [21] Another point from the same block.
 * ```
 *
 * `movement` is the block range the points are taken from: the movement, or the part of it that
 * was sent. Whatever the model writes, every point reported has a range inside it that starts at
 * or after the start of the point before. A range is decided when its point opens and never
 * changes afterwards.
 *
 * Every line with a range is a point of its own, even when the range repeats or overlaps the one
 * before: a dense block yields several points. A line with no range continues the point above it.
 */
export const createCompactParser = (movement: BlockRange): CompactParser => {
  const closed: CompactParagraph[] = []
  const repairs: CompactRepair[] = []
  // Lines without a range that arrived before any paragraph: a preamble if ranged paragraphs
  // follow, the whole retelling if the model never wrote a range.
  const unranged: string[] = []
  let events: CompactEvent[] = []
  let open: OpenParagraph | undefined
  let holding: TextFlow | undefined
  let takingLine = false
  let ended = false

  const hasBlocks = movement.start <= movement.end

  // Puts a stated range inside the movement, at or after the start of the point before it. Points
  // may share blocks, so every ranged line keeps a place of its own: nothing is merged or moved
  // onto a later block, only pulled to the nearest block the rules allow.
  const place = (claim: BlockRange, from: number): BlockRange => {
    const start = Math.min(Math.max(claim.start, from), movement.end)
    const end = Math.min(Math.max(claim.end, start), movement.end)

    if (start !== claim.start || end !== claim.end) {
      repairs.push("clamped")
    }

    return { end, start }
  }

  const openParagraph = (range: BlockRange): void => {
    open = { flow: createTextFlow(), range, text: "" }
    takingLine = true
    events.push({ index: closed.length, range, type: "open" })
  }

  const appendText = (paragraph: OpenParagraph, chunk: string): void => {
    const delta = paragraph.flow.take(chunk)

    if (delta === "") {
      return
    }

    paragraph.text += delta
    const last = events.at(-1)

    if (last?.type === "text" && last.index === closed.length) {
      events[events.length - 1] = { ...last, delta: last.delta + delta }
    } else {
      events.push({ delta, index: closed.length, type: "text" })
    }
  }

  const closeParagraph = (paragraph: OpenParagraph): void => {
    const final: CompactParagraph = { range: paragraph.range, text: paragraph.text }
    events.push({ index: closed.length, paragraph: final, type: "close" })
    closed.push(final)
    open = undefined
  }

  const openRanged = (claim: BlockRange): void => {
    const from = open ? open.range.start : movement.start

    if (open) {
      closeParagraph(open)
    }

    while (unranged.length > 0) {
      unranged.pop()
      repairs.push("skipped-line")
    }

    if (hasBlocks) {
      openParagraph(place(claim, from))
    } else {
      repairs.push("dropped")
    }
  }

  const beginLine = (claim: Claim): void => {
    takingLine = false

    if (claim) {
      openRanged(claim)
    } else if (open) {
      // A line with no range under a point is that point wrapping onto a second line.
      repairs.push("wrapped")
      open.flow.take(" ")
      takingLine = true
    } else if (closed.length === 0) {
      holding = createTextFlow()
      unranged.push("")
    }
  }

  const takeText = (chunk: string): void => {
    if (holding) {
      unranged[unranged.length - 1] += holding.take(chunk)
    } else if (open && takingLine) {
      appendText(open, chunk)
    }
  }

  const finishLine = (): void => {
    holding = undefined
    takingLine = false
  }

  const feed = createLineFeed<Claim>({
    begin: beginLine,
    classify,
    finish: finishLine,
    settle,
    text: takeText,
    // A line whose prefix ran past the undecided limit (a padded or zero-filled range) is held
    // whole and judged complete, so that its point is not lost to the limit.
    whole: (line) => {
      const verdict = settle(line)

      if (verdict.as === "text") {
        beginLine(verdict.start)
        takeText(line.slice(verdict.from))
        finishLine()
      }
    },
  })

  // A response with no range anywhere would otherwise leave the section with no points and no
  // second call to fix it. Its lines are still the points, in order, so they take the blocks in
  // order, and lines past the last block share it.
  const salvage = (): void => {
    const texts = unranged.filter((text) => text !== "")

    if (texts.length === 0) {
      return
    }

    if (!hasBlocks) {
      repairs.push("dropped")
      return
    }

    repairs.push("salvaged")

    for (const [position, text] of texts.entries()) {
      const block = Math.min(movement.start + position, movement.end)
      openParagraph({ end: block, start: block })
      events.push({ delta: text, index: closed.length, type: "text" })
      closeParagraph({ flow: createTextFlow(), range: { end: block, start: block }, text })
    }
  }

  const drain = (): CompactEvent[] => {
    const batch = events
    events = []

    return batch
  }

  const finish = (endFeed: () => void): CompactEvent[] => {
    if (ended) {
      return []
    }

    endFeed()
    ended = true

    if (open) {
      closeParagraph(open)
    } else {
      salvage()
    }

    return drain()
  }

  return {
    abort: () => finish(feed.abort),
    end: () => finish(feed.end),
    paragraphs: () => (open ? [...closed, { range: open.range, text: open.text }] : [...closed]),
    push: (delta) => {
      if (ended) {
        return []
      }

      feed.push(delta)

      return drain()
    },
    repairs: () => [...repairs],
  }
}
