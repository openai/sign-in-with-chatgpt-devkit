import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import type { CompactEvent } from "@semantic-explorer/outline/compact-parser"
import type { CompactParagraph } from "@semantic-explorer/outline/movement"

/** One movement's compact rendition as the panel shows it. */
export type CompactState = {
  /** `idle` until the rendition is asked for, `streaming` while it arrives. */
  readonly status: "idle" | "streaming" | "ready" | "error"
  /**
   * The paragraphs of each part, parts in page order. A long movement is retold by several calls
   * at once, one per part, so a later part's paragraphs can arrive before an earlier part's; a
   * short movement has one part. A paragraph's identity changes only when that paragraph changes.
   */
  readonly parts: readonly (readonly CompactParagraph[])[]
  /** Why the rendition failed, when `status` is `error`. */
  readonly error: ChatGPTError | null
}

/** A rendition nobody has asked for yet. */
export const NO_COMPACT: CompactState = { error: null, parts: [], status: "idle" }

/** Applies one part's compact parser events to that part's paragraphs. */
export const applyCompactEvents = (
  paragraphs: readonly CompactParagraph[],
  events: readonly CompactEvent[]
): readonly CompactParagraph[] => {
  const next = [...paragraphs]

  for (const event of events) {
    if (event.type === "open") {
      next[event.index] = { range: event.range, text: "" }
    } else if (event.type === "text") {
      const open = next[event.index]
      if (open !== undefined) {
        next[event.index] = { ...open, text: open.text + event.delta }
      }
    } else {
      next[event.index] = event.paragraph
    }
  }

  return next
}

/** Applies events to part `part` of a rendition, leaving the other parts as they were. */
export const applyPartEvents = (
  state: CompactState,
  part: number,
  events: readonly CompactEvent[]
): CompactState => {
  const parts = [...state.parts]
  parts[part] = applyCompactEvents(parts[part] ?? [], events)

  return { ...state, parts }
}
