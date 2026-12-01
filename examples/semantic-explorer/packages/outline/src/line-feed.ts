/**
 * What to do with a line, decided from its first characters.
 *
 * - `skip`: drop the line.
 * - `whole`: hold the line until it ends, then hand it over in one piece.
 * - `text`: hand over the line from offset `from` as it arrives, chunk by chunk.
 */
export type LineVerdict<Start> =
  | { readonly as: "skip" }
  | { readonly as: "whole" }
  | { readonly as: "text"; readonly from: number; readonly start: Start }

/**
 * How a parser reads one stream of lines. `Start` is what it learns from a text line's prefix.
 * Lines reach the handler without their leading whitespace.
 */
export type LineHandler<Start> = {
  /** Judges a line from its text so far. Returns `undefined` to wait for the next character. */
  readonly classify: (prefix: string) => LineVerdict<Start> | undefined
  /**
   * Judges a line that `classify` was still waiting on when it ended, or when it reached
   * `MAX_UNDECIDED_CHARS` and has to be judged on what it has shown.
   */
  readonly settle: (line: string) => LineVerdict<Start>
  /** Receives a complete `whole` line, without its line ending. */
  readonly whole: (line: string) => void
  /** Opens a `text` line. Always called before that line's first `text`. */
  readonly begin: (start: Start) => void
  /** Receives the next piece of the open `text` line. Never empty. */
  readonly text: (chunk: string) => void
  /** Closes the open `text` line. */
  readonly finish: () => void
}

/** The feeding end of a line reader. */
export type LineFeed = {
  /** Feeds the next piece of the stream. Any size, split anywhere. */
  readonly push: (delta: string) => void
  /** Ends a stream that ran to its end, completing a last line that has no line ending. */
  readonly end: () => void
  /**
   * Ends a stream that was cut off. A last line with no line ending is unfinished: if it was
   * still being held (undecided, or a `whole` line) it is discarded, and if its text was already
   * being handed over, the line is closed with what arrived.
   */
  readonly abort: () => void
}

/**
 * How long a line may stay undecided. Every prefix a parser waits on (a `gist:` label, a range
 * in brackets, a code fence) is far shorter, and without a bound a long line of spaces or
 * asterisks would be re-read from its start for every character it grows by.
 */
export const MAX_UNDECIDED_CHARS = 64

// Every line ending a model or a proxy may use: LF, CR, CRLF, NEL and the Unicode separators.
const LINE_END = /\r\n|[\n\r\u0085\u2028\u2029]/u

const LEADING_WHITESPACE = /^\s+/u

/**
 * Splits a text stream into lines and delivers each one the way its handler asks, without waiting
 * for the line to end when the handler wants its text as it arrives.
 *
 * While a line is undecided it grows one character at a time and is judged after each, so the
 * verdict depends only on the line's text and never on where the stream happened to be split.
 */
export const createLineFeed = <Start>(handler: LineHandler<Start>): LineFeed => {
  let mode: "undecided" | "whole" | "text" | "skip" = "undecided"
  let held = ""
  // A CR at the very end of a chunk may be the first half of a CRLF split across two chunks.
  let afterCarriageReturn = false

  const apply = (verdict: LineVerdict<Start>): LineVerdict<Start>["as"] => {
    if (verdict.as === "text") {
      handler.begin(verdict.start)
      const head = held.slice(verdict.from)

      if (head !== "") {
        handler.text(head)
      }
    }

    return verdict.as
  }

  const grow = (piece: string): void => {
    // Leading whitespace tells a parser nothing, and holding it would keep a line undecided.
    let at =
      held === "" && mode === "undecided" ? (LEADING_WHITESPACE.exec(piece)?.[0].length ?? 0) : 0

    while (mode === "undecided" && at < piece.length) {
      held += piece.charAt(at)
      at += 1
      const verdict =
        handler.classify(held) ??
        (held.length >= MAX_UNDECIDED_CHARS ? handler.settle(held) : undefined)

      if (verdict) {
        mode = apply(verdict)
      }
    }

    const rest = piece.slice(at)

    if (rest === "") {
      return
    }

    if (mode === "whole") {
      held += rest
    } else if (mode === "text") {
      handler.text(rest)
    }
  }

  const reset = (): void => {
    mode = "undecided"
    held = ""
  }

  const endLine = (): void => {
    if (mode === "undecided") {
      mode = apply(handler.settle(held))
    }

    if (mode === "whole") {
      handler.whole(held)
    } else if (mode === "text") {
      handler.finish()
    }

    reset()
  }

  return {
    abort: () => {
      if (mode === "text") {
        handler.finish()
      }

      reset()
    },
    end: () => {
      if (mode !== "undecided" || held !== "") {
        endLine()
      }
    },
    push: (delta) => {
      const joinsCarriageReturn = afterCarriageReturn && delta.startsWith("\n")
      const pieces = (joinsCarriageReturn ? delta.slice(1) : delta).split(LINE_END)
      const last = pieces.pop() ?? ""

      for (const piece of pieces) {
        grow(piece)
        endLine()
      }

      grow(last)

      if (delta !== "") {
        afterCarriageReturn = delta.endsWith("\r")
      }
    },
  }
}
