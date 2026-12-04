import { classifyGistLine, settleGistLine } from "./gist-line.ts"
import type { GistStart } from "./gist-line.ts"
import { MAX_GIST_WORDS } from "./limits.ts"
import { createLineFeed } from "./line-feed.ts"
import { createTextFlow } from "./text-flow.ts"

/** An incremental parser for one gist response. */
export type GistParser = {
  /** Feeds the next text delta and returns the text to append to the gist shown, possibly empty. */
  readonly push: (delta: string) => string
  /**
   * Ends a stream that ran to its end (`response.completed`) and returns any last text to append.
   * Later calls and pushes return nothing.
   */
  readonly end: () => string
  /**
   * Ends a stream that was cut off: an error, a failed or incomplete response, a cancelled
   * request. Text already typed stays; a few last characters that were still being told apart
   * from a `gist:` label are discarded. Returns nothing to append.
   */
  readonly abort: () => string
  /** The gist so far: everything `push` and `end` have returned, joined. */
  readonly gist: () => string
  /** Whether the gist ran past the word limit and was cut there. */
  readonly wasCut: () => boolean
}

/**
 * Creates an incremental parser for a gist call's output, which should be one sentence and nothing
 * else. It is held to the same rules as a gist inside an outline: whitespace is normalized, the
 * text is cut at the word limit, a `gist:` label and code fences are dropped, a second line
 * directly under the first is the sentence wrapping, and anything after a blank line is ignored.
 * Everything else is gist text, a sentence that opens with `#` included.
 */
export const createGistParser = (): GistParser => {
  const flow = createTextFlow(MAX_GIST_WORDS)
  let gist = ""
  let pending = ""
  let state: "none" | "open" | "closed" = "none"
  let takingLine = false
  let ended = false

  const feed = createLineFeed<GistStart>({
    begin: ({ labelled }) => {
      takingLine = state === "none" || (state === "open" && !labelled)

      if (!takingLine) {
        state = "closed"
        return
      }

      if (state === "open") {
        flow.take(" ")
      }

      state = "open"
    },
    classify: classifyGistLine,
    finish: () => {
      takingLine = false
    },
    settle: settleGistLine,
    text: (chunk) => {
      if (takingLine) {
        pending += flow.take(chunk)
      }
    },
    whole: () => {
      // Only a blank line is read whole here, and a blank line ends the gist.
      if (state === "open") {
        state = "closed"
      }
    },
  })

  const drain = (): string => {
    const delta = pending
    pending = ""
    gist += delta

    return delta
  }

  return {
    abort: () => {
      if (ended) {
        return ""
      }

      ended = true
      feed.abort()

      return drain()
    },
    end: () => {
      if (ended) {
        return ""
      }

      ended = true
      feed.end()

      return drain()
    },
    gist: () => gist,
    push: (delta) => {
      if (ended) {
        return ""
      }

      feed.push(delta)

      return drain()
    },
    wasCut: () => flow.wasCut(),
  }
}
