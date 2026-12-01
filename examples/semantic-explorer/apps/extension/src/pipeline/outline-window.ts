import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import type { Movement } from "@semantic-explorer/outline/movement"
import { createOutlineParser, headingFromBlocks } from "@semantic-explorer/outline/outline-parser"
import type { OutlineEvent } from "@semantic-explorer/outline/outline-parser"
import { renderOutlineInput } from "@semantic-explorer/outline/outline-prompt"
import type { OutlineWindow } from "@semantic-explorer/outline/outline-prompt"
import { SHARED_CONTEXT } from "@semantic-explorer/outline/prompt-context"

import { requestWithImages } from "./input-images"
import type { TokenUsage } from "./model-stream"
import { parsedCall } from "./parsed-call"
import type { CallDeps, CallObserver } from "./parsed-call"

/** How one window's outline call ended. */
export type WindowOutcome =
  | { readonly ok: true; readonly movements: readonly Movement[]; readonly usage: TokenUsage }
  | {
      readonly ok: false
      readonly error: ChatGPTError
      /**
       * The events that close what had arrived, when anything had. Aborting the parser runs the last
       * movement to the end of the window, so applying these leaves a valid cover of the window on
       * screen that can be scrolled from while the window waits to be retried. They were not
       * given to the observer, because they are not the model's word on where movements end.
       */
      readonly kept: readonly OutlineEvent[]
    }

/**
 * Runs one window's outline call and reports the outline parser's events as they come. A window
 * planned with separate gists gets ranges and headings only from this call; its movements then
 * close with an empty gist, and each needs a gist call of its own (see `gistMovement`).
 */
export const outlineWindow = async (
  deps: CallDeps,
  window: OutlineWindow,
  observer: CallObserver<OutlineEvent>
): Promise<WindowOutcome> => {
  const parser = createOutlineParser(window.range, headingFromBlocks(deps.blocks))
  const request = await requestWithImages(
    deps.loadImages,
    deps.signal,
    SHARED_CONTEXT,
    (maxImages) => renderOutlineInput(deps.blocks, window, { maxImages, page: deps.page })
  )
  // A response with no usable movement in it ends as the parser's fallback: one row over the
  // whole window, named after the page's own text. That is a failed call, not an outline, so the
  // row is neither shown nor kept, and the window can be retried.
  let unusable = false
  // The line the model is writing, kept only to tell a gist that was cut off from a whole one.
  let line = ""
  const end = await parsedCall(
    deps,
    request,
    {
      end: () => {
        const events = parser.end()
        unusable = parser.repairs().includes("fallback")
        return unusable ? [] : events
      },
      push: (delta) => {
        // A line ends at LF, CR or CRLF, as the parser reads it.
        const lineStart = Math.max(delta.lastIndexOf("\n"), delta.lastIndexOf("\r")) + 1
        line = lineStart === 0 ? `${line}${delta}` : delta.slice(lineStart)
        return parser.push(delta)
      },
    },
    observer
  )
  if (end.ok && unusable) {
    return { error: failure("invalid-response"), kept: [], ok: false }
  }
  if (end.ok) {
    return { movements: parser.movements(), ok: true, usage: end.usage }
  }
  // The stream was cut off, so the parser is aborted and not ended: a last line that was still
  // arriving as a heading is dropped instead of being read as a whole one.
  // That holds for a run the reader stopped as well; a session that has ended ignores it.
  // Before any movement, aborting would close the window as a fallback row: it is aborted all the
  // same, and nothing of it is kept.
  const hadMovements = parser.movements().length > 0
  const closing = parser.abort()
  const kept = hadMovements ? closing : []
  if (parser.repairs().includes("fallback")) {
    return { error: end.error, kept: [], ok: false }
  }
  // Half a sentence is not a gist. A stream cut off inside a gist's line leaves the movement it
  // was writing with no gist; one cut off after that line, or inside the next heading, keeps it.
  const cutInGist = line !== "" && !line.startsWith("#")
  return {
    error: end.error,
    kept: kept.map((event) =>
      event.type === "close" && cutInGist
        ? { movement: { ...event.movement, gist: "" }, type: "close" }
        : event
    ),
    ok: false,
  }
}
