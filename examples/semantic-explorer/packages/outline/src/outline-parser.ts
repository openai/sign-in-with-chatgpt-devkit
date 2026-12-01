import { lineText } from "./block-line.ts"
import type { Block } from "./block.ts"
import { classifyGistLine, settleGistLine } from "./gist-line.ts"
import type { GistStart } from "./gist-line.ts"
import { MAX_GIST_WORDS } from "./limits.ts"
import { createLineFeed } from "./line-feed.ts"
import type { BlockRange, Movement } from "./movement.ts"
import { createTextFlow } from "./text-flow.ts"
import type { TextFlow } from "./text-flow.ts"
import { countWords, leadingWords } from "./words.ts"

/**
 * What the outline stream reports, in the order a panel should apply it.
 *
 * - `open`: a movement's heading line is complete. Its `range.start` is final; `range.end` is the
 *   model's claim and may still move when the movement closes.
 * - `gist`: more gist text for the open movement. Append `delta` to what is already shown.
 * - `close`: the movement is final. Replace the row with `movement`.
 * - `page`: the whole page's gist, from a `page:` line before the first heading. Reported once,
 *   whole, when its line ends; a stream without that line never reports it.
 */
export type OutlineEvent =
  | {
      readonly type: "open"
      readonly id: number
      readonly range: BlockRange
      readonly heading: string
    }
  | { readonly type: "gist"; readonly id: number; readonly delta: string }
  | { readonly type: "close"; readonly movement: Movement }
  | { readonly type: "page"; readonly gist: string }

/**
 * A place where the model's output broke the format and was fixed or left out.
 *
 * - `gap`: blocks no movement claimed were given to the movement before them (or to the first).
 * - `overlap`: two movements claimed the same blocks; the earlier one was cut short, or the later
 *   one was started after it when it began no further on.
 * - `clamped`: a range reached outside the blocks given and was cut to them.
 * - `dropped-range`: a heading whose range was backwards, wholly outside the blocks given, or
 *   wholly inside earlier movements was left out, with its gist.
 * - `extended`: the last movement stopped short and was run to the last block.
 * - `fallback`: there was no usable movement, so one movement covers everything.
 * - `empty-heading`: a movement had a range but no heading text and got the fallback heading.
 * - `gist-cut`: a gist, or the page's gist, ran past the word limit and was cut there.
 * - `skipped-line`: a line of stray text was ignored: a preamble, a heading with no range, a second
 *   gist, or text with no movement to belong to. Blank lines and code fences are not counted.
 */
export type OutlineRepair =
  | "gap"
  | "overlap"
  | "clamped"
  | "dropped-range"
  | "extended"
  | "fallback"
  | "empty-heading"
  | "gist-cut"
  | "skipped-line"

/** Names a range of blocks when the model gave it no heading. */
export type FallbackHeading = (range: BlockRange) => string

/** An incremental parser for one outline response. */
export type OutlineParser = {
  /** Feeds the next text delta, of any size, and returns what it revealed. */
  readonly push: (delta: string) => OutlineEvent[]
  /**
   * Ends a stream that ran to its end (`response.completed`) and returns the closing events. A
   * last line with no line ending is read as complete. Later calls and pushes return nothing.
   */
  readonly end: () => OutlineEvent[]
  /**
   * Ends a stream that was cut off: an error, a failed or incomplete response, a cancelled
   * request. A last line with no line ending is unfinished, so a half-written heading is discarded
   * instead of being read as a movement, and a half-written gist keeps what was typed. The cover
   * is closed exactly as `end` closes it, and the same events are returned.
   */
  readonly abort: () => OutlineEvent[]
  /**
   * The movements so far, the open one included with its claimed end. Always a valid partial
   * cover: it starts at the first bound and each movement starts right after the one before it.
   * After `end` it is a complete cover of the bounds.
   */
  readonly movements: () => Movement[]
  /** Every repair made so far, in order. Empty when the model followed the format exactly. */
  readonly repairs: () => OutlineRepair[]
}

type OpenMovement = {
  readonly id: number
  readonly start: number
  readonly end: number
  readonly heading: string
  readonly flow: TextFlow
  gist: string
  /** `closed` once a blank line or a second `gist:` line follows the gist. */
  gistState: "none" | "open" | "closed"
}

const WHOLE = { as: "whole" } as const

/** A heading line as written: the range it claims, its `#` count and its heading text. */
type HeadingClaim = {
  readonly range: BlockRange
  readonly hashes: number
  readonly heading: string
}

// `## 1..18 · Heading` is read in steps, so that each step is anchored and none can backtrack over
// a long line. First the `#`s and the start index, with an optional opening bracket.
const HEADING_OPEN = /^(?<hashes>#{1,6})\s*(?:[[(]\s*)?(?<start>\d+)/u

// Then a range that cannot be anything else: `1..18`, `1…18`, `1 to 18`, or `1-18` with no spaces.
const TIGHT_RANGE = /^(?:\s*(?:\.{2,}|…)\s*|\s+to\s+|[-–—])(?<end>\d+)/u

// A dash with a space beside it may be a range (`1 - 18 · Heading`) or the separator before a
// heading that starts with a number (`7 - 3 ways to win`).
const SPACED_DASH_RANGE = /^\s*[-–—]\s*(?<end>\d+)/u
const SEPARATOR_NEXT = /^\s*(?:[\])]\s*)?(?:[·•|:–—-]|$)/u

// Last, a closing bracket and whatever separator stands before the heading text, if any.
const BEFORE_HEADING = /^\s*[\])]?\s*(?:[·•|:.–—-]+\s*)?/u

// A markdown heading with no range: output that drifted from the format, not gist text.
const BARE_HEADING = /^#{1,6}(?:\s|$)/u

const CLOSING_HASHES = /^(?<body>.*\S)\s+(?<closing>#+)$/su
const BOLD = /^(?<mark>\*\*|\*)(?<inner>[^*]+)\k<mark>$/u

const FALLBACK_HEADING_WORDS = 8

// The page's gist leads the stream as `page: …`, possibly in bold or behind a list marker.
const PAGE_LABEL = /^[>*_-]*\s*page(?:\*\*|__)?\s*[:：](?:\*\*|__)?\s*/iu

// Every prefix of a page label matches this, so such a line waits until it can be told apart.
const MAYBE_PAGE_LABEL = /^[\s>*_-]*p?a?g?e?[\s*_:：]*$/iu

/**
 * Removes markdown the model wrapped around a heading, and nothing else, since a heading taken
 * from the page must stay exact: `__init__`, `*args* and *kwargs*` and `Learning C #` are left
 * alone. Only bold or italic asterisks around the whole heading go, and a closing run of `#` as
 * long as the opening one.
 */
const cleanHeading = (raw: string, hashes: number): string => {
  const closed = CLOSING_HASHES.exec(raw.trim())?.groups
  const text = closed?.closing?.length === hashes ? (closed.body ?? "") : raw.trim()

  return (BOLD.exec(text)?.groups?.inner ?? text).trim()
}

/** The end a heading line states after its start index, and how much of the line states it. */
type StatedEnd = { readonly end: number; readonly length: number }

/**
 * Reads the range end that follows a heading line's start index, if one does. `lastIndex` is the
 * last block the model was given, which settles one ambiguity: a number after a spaced dash ends a
 * range only when it could be one (from the start up to `lastIndex`) and a separator follows it;
 * otherwise the dash is the separator and the number opens the heading.
 */
const statedEnd = (afterStart: string, start: number, lastIndex: number): StatedEnd | undefined => {
  const tight = TIGHT_RANGE.exec(afterStart)

  if (tight) {
    return { end: Number(tight.groups?.end), length: tight[0].length }
  }

  const spaced = SPACED_DASH_RANGE.exec(afterStart)
  const end = Number(spaced?.groups?.end)
  const isRange =
    spaced !== null &&
    end >= start &&
    end <= lastIndex &&
    SEPARATOR_NEXT.test(afterStart.slice(spaced[0].length))

  return isRange ? { end, length: spaced[0].length } : undefined
}

/** Reads a `#` line as a movement heading, or returns `undefined` when it has no block index. */
const parseHeadingLine = (line: string, lastIndex: number): HeadingClaim | undefined => {
  const open = HEADING_OPEN.exec(line)

  if (!open?.groups) {
    return undefined
  }

  const start = Number(open.groups.start)
  const hashes = open.groups.hashes?.length ?? 0
  const afterStart = line.slice(open[0].length)
  const stated = statedEnd(afterStart, start, lastIndex)
  // A single hash attached to a rank in prose ("#2 on the list") is part of the gist.
  if (!stated && /^#\d/u.test(line) && /^\s+[\p{Letter}\p{Number}]/u.test(afterStart)) {
    return undefined
  }

  const rest = afterStart.slice(stated?.length ?? 0).replace(BEFORE_HEADING, "")

  return {
    hashes,
    heading: cleanHeading(rest, hashes),
    range: { end: stated?.end ?? start, start },
  }
}

/**
 * Builds a fallback that names a range after the page's own text: the heading the range starts on,
 * or else the opening words of its first block.
 */
export const headingFromBlocks =
  (blocks: readonly Block[]): FallbackHeading =>
  (range) => {
    const first = blocks.find((block) => block.index >= range.start && block.index <= range.end)

    if (!first) {
      return "Untitled"
    }

    const text = lineText(first)

    return first.kind === "heading" ? text : leadingWords(text, FALLBACK_HEADING_WORDS)
  }

/**
 * Creates an incremental parser for the outline format:
 *
 * ```
 * ## 1..18 · Heading text
 * gist: One sentence on what the movement says.
 * ```
 *
 * `bounds` are the first and last block index the model was given. Whatever the model writes, the
 * movements reported are always a valid partial cover of the bounds, and a complete one after
 * `end`. The rule that makes this hold without ever taking back an event: starts are trusted and
 * ends are derived. Each movement runs from its own start to the block before the next movement's
 * start, the first is moved to the first bound, and the last is run to the last bound. So a row's
 * scroll target is final the moment it opens, and only the open movement's end can still move.
 */
export const createOutlineParser = (
  bounds: BlockRange,
  fallbackHeading: FallbackHeading = () => "Untitled"
): OutlineParser => {
  const closed: Movement[] = []
  const repairs: OutlineRepair[] = []
  let events: OutlineEvent[] = []
  let open: OpenMovement | undefined
  // False before the first heading and after a rejected one, so that a rejected heading's gist is
  // not typed into the movement before it.
  let accepting = false
  let takingLine = false
  let ended = false
  let pageGist = ""

  // A page line is read only before the first heading, and only once.
  const awaitsPage = (): boolean => open === undefined && closed.length === 0 && pageGist === ""

  const takePage = (line: string): void => {
    const text = line.slice(PAGE_LABEL.exec(line)?.[0].length ?? 0).trim()
    if (text === "") {
      return
    }
    pageGist = leadingWords(text, MAX_GIST_WORDS)
    if (countWords(text) > MAX_GIST_WORDS) {
      repairs.push("gist-cut")
    }
    events.push({ gist: pageGist, type: "page" })
  }

  const fallback = (range: BlockRange): string => {
    const heading = fallbackHeading(range)

    return heading.trim() === "" ? "Untitled" : heading
  }

  const openMovement = (range: BlockRange, cleaned: string): void => {
    if (cleaned === "") {
      repairs.push("empty-heading")
    }

    const heading = cleaned === "" ? fallback(range) : cleaned

    open = {
      end: range.end,
      flow: createTextFlow(MAX_GIST_WORDS),
      gist: "",
      gistState: "none",
      heading,
      id: closed.length + 1,
      start: range.start,
    }
    accepting = true
    events.push({ heading, id: open.id, range, type: "open" })
  }

  const closeMovement = (movement: OpenMovement, end: number): void => {
    if (movement.flow.wasCut()) {
      repairs.push("gist-cut")
    }

    const final: Movement = {
      gist: movement.gist,
      heading: movement.heading,
      id: movement.id,
      range: { end, start: movement.start },
    }
    closed.push(final)
    open = undefined
    events.push({ movement: final, type: "close" })
  }

  const reject = (): void => {
    repairs.push("dropped-range")
    accepting = false
  }

  const acceptHeading = (claim: BlockRange, heading: string): void => {
    const start = Math.max(claim.start, bounds.start)
    const end = Math.min(claim.end, bounds.end)

    if (claim.end < claim.start || start > end) {
      reject()
      return
    }

    if (start !== claim.start || end !== claim.end) {
      repairs.push("clamped")
    }

    if (!open) {
      if (start > bounds.start) {
        repairs.push("gap")
      }

      openMovement({ end, start: bounds.start }, heading)
      return
    }

    if (start > open.start) {
      if (start !== open.end + 1) {
        repairs.push(start > open.end ? "gap" : "overlap")
      }

      closeMovement(open, start - 1)
      openMovement({ end, start }, heading)
      return
    }

    // The model went back to, or before, the start of a movement that is already showing. That
    // start stays; the newcomer gets only the blocks past the shown movement, if it claims any.
    const after = open.end + 1

    if (after > end) {
      reject()
      return
    }

    repairs.push("overlap")
    closeMovement(open, open.end)
    openMovement({ end, start: after }, heading)
  }

  const beginText = ({ labelled }: GistStart): void => {
    takingLine = false

    if (!(open && accepting)) {
      repairs.push("skipped-line")
      return
    }

    if (open.gistState === "none") {
      open.gistState = "open"
      takingLine = true
      return
    }

    // An unlabelled line directly under the gist is the gist wrapping. Anything else here is a
    // second gist or trailing chatter, and ends the gist so nothing after it is appended either.
    if (open.gistState === "open" && !labelled) {
      open.flow.take(" ")
      takingLine = true
      return
    }

    open.gistState = "closed"
    repairs.push("skipped-line")
  }

  const takeText = (chunk: string): void => {
    if (!(open && takingLine)) {
      return
    }

    const delta = open.flow.take(chunk)

    if (delta === "") {
      return
    }

    open.gist += delta
    const last = events.at(-1)

    if (last?.type === "gist" && last.id === open.id) {
      events[events.length - 1] = { ...last, delta: last.delta + delta }
    } else {
      events.push({ delta, id: open.id, type: "gist" })
    }
  }

  const feed = createLineFeed<GistStart>({
    begin: beginText,
    // Any `#` line is held whole: only its full text says whether it is a heading. So is a page
    // line, which is shown only once it is complete.
    classify: (prefix) => {
      if (prefix.startsWith("#")) {
        return WHOLE
      }
      if (awaitsPage() && PAGE_LABEL.test(prefix)) {
        return WHOLE
      }
      return awaitsPage() && MAYBE_PAGE_LABEL.test(prefix) ? undefined : classifyGistLine(prefix)
    },
    finish: () => {
      takingLine = false
    },
    settle: (line) => (awaitsPage() && PAGE_LABEL.test(line) ? WHOLE : settleGistLine(line)),
    text: takeText,
    whole: (line) => {
      const text = line.trim()

      if (awaitsPage() && PAGE_LABEL.test(text)) {
        takePage(text)
        return
      }

      if (text === "") {
        if (open?.gistState === "open") {
          open.gistState = "closed"
        }

        return
      }

      const claim = parseHeadingLine(text, bounds.end)

      if (claim) {
        acceptHeading(claim.range, claim.heading)
      } else if (BARE_HEADING.test(text)) {
        // A heading with no range cannot be placed, and its gist must not land on the row before.
        repairs.push("skipped-line")
        accepting = false
      } else {
        // `#1 priority` and `#hashtag` open with a `#` but are words, so the line is gist text.
        beginText({ labelled: false })
        takeText(text)
        takingLine = false
      }
    },
  })

  const drain = (): OutlineEvent[] => {
    const batch = events
    events = []

    return batch
  }

  const finish = (endFeed: () => void): OutlineEvent[] => {
    if (ended) {
      return []
    }

    endFeed()
    ended = true

    if (open) {
      if (open.end !== bounds.end) {
        repairs.push("extended")
      }

      closeMovement(open, bounds.end)
    } else {
      repairs.push("fallback")
      const movement: Movement = {
        gist: "",
        heading: fallback(bounds),
        id: 1,
        range: bounds,
      }
      closed.push(movement)
      events.push(
        { heading: movement.heading, id: 1, range: bounds, type: "open" },
        { movement, type: "close" }
      )
    }

    return drain()
  }

  return {
    abort: () => finish(feed.abort),
    end: () => finish(feed.end),
    movements: () => {
      if (!open) {
        return [...closed]
      }

      return [
        ...closed,
        {
          gist: open.gist,
          heading: open.heading,
          id: open.id,
          range: { end: open.end, start: open.start },
        },
      ]
    },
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
