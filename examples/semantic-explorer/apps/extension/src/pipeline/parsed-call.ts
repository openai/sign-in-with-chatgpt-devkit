import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import { failure } from "@semantic-explorer/chatgpt/errors"
import type { Block } from "@semantic-explorer/outline/block"
import type { PageMetadata } from "@semantic-explorer/outline/prompt-context"

import type { ImageSource } from "./image-loader"
import type { Limiter } from "./limiter"
import type { ModelRequest, ModelStream, TokenUsage } from "./model-stream"

/** What an outline or compact call needs besides its own subject. */
export type CallDeps = {
  readonly stream: ModelStream
  readonly limiter: Limiter
  readonly blocks: readonly Block[]
  readonly signal: AbortSignal
  /**
   * False holds the whole response back and parses it in one piece at the end, to measure what
   * streaming is worth. The request itself always streams; the route offers nothing else.
   */
  readonly streaming: boolean
  /** A monotonic clock in milliseconds, such as `performance.now`. */
  readonly now: () => number
  /**
   * How long a request may go without any sign of life before it is given up on. A connection
   * can stall without closing, and nothing else would ever end the call.
   */
  readonly idleMs: number
  /** Loads the images an input numbers, for the calls whose input carries images. */
  readonly loadImages: ImageSource
  /** Page title and URL included in canonical `<content>` so every prompt kind shares the prefix. */
  readonly page?: PageMetadata | undefined
}

/** The silence after which the extension gives up on a request. */
export const STREAM_IDLE_MS = 30_000

/**
 * How many times longer a request with web search may stay silent: the model reads the pages it
 * found between one event and the next.
 */
export const SEARCH_IDLE_FACTOR = 2

/** Told how a call is going, as it happens. `E` is the parser's event type. */
export type CallObserver<E> = {
  /** The request was issued to the network: it had a slot and a token. This is what it was. */
  readonly requestSent: (request: ModelRequest) => void
  /** The first text of the response arrived. */
  readonly firstDelta: () => void
  /** The model started searching the web, which only a request with web search does. */
  readonly searching?: () => void
  /**
   * One piece of the response was parsed and revealed these events. `receivedAt` is the clock
   * reading from before the parser saw the piece.
   */
  readonly events: (events: readonly E[], receivedAt: number) => void
}

/** The part of the outline and compact parsers a call drives. */
export type StreamParser<E> = {
  readonly push: (delta: string) => E[]
  readonly end: () => E[]
}

/** How a call ended. On success the parser has been ended and holds the result. */
export type CallEnd =
  | { readonly ok: true; readonly usage: TokenUsage }
  | { readonly ok: false; readonly error: ChatGPTError }

/**
 * Runs one model call through an incremental parser: waits for a slot in the limiter, streams the
 * response into the parser, and hands the observer each batch of events the parser reveals. The
 * parser is ended only when the response completed; on failure it is left as it was, for the
 * caller to decide what to keep.
 *
 * From the moment it has its slot, a call that shows no sign of life for `idleMs` (the request
 * leaving, or any event of the response) is aborted and ends as a retryable `unavailable`.
 */
export const parsedCall = async <E>(
  deps: CallDeps,
  request: ModelRequest,
  parser: StreamParser<E>,
  observer: CallObserver<E>
): Promise<CallEnd> => {
  const { idleMs, limiter, now, signal, stream, streaming } = deps
  const release = await limiter.acquire(signal)
  if (release === null || signal.aborted) {
    release?.()
    return { error: failure("cancelled"), ok: false }
  }
  // Aborting is what ends a stalled stream; which signal was aborted says why it ended.
  const stalled = new AbortController()
  const silence = request.webSearch === true ? idleMs * SEARCH_IDLE_FACTOR : idleMs
  let watchdog = setTimeout(() => stalled.abort(), silence)
  const heard = (): void => {
    clearTimeout(watchdog)
    watchdog = setTimeout(() => stalled.abort(), silence)
  }
  const ended = (error: ChatGPTError): CallEnd => {
    if (signal.aborted) {
      return { error: failure("cancelled"), ok: false }
    }
    return { error: stalled.signal.aborted ? failure("unavailable") : error, ok: false }
  }
  const report = (events: readonly E[], receivedAt: number): void => {
    if (events.length > 0) {
      observer.events(events, receivedAt)
    }
  }
  try {
    let held = ""
    let started = false
    const sent = (): void => {
      heard()
      observer.requestSent(request)
    }
    for await (const event of stream(request, AbortSignal.any([signal, stalled.signal]), sent)) {
      heard()
      if (signal.aborted || stalled.signal.aborted) {
        return ended(failure("cancelled"))
      }
      const receivedAt = now()
      if (event.type === "error") {
        return ended(event.error)
      }
      if (event.type === "searching") {
        observer.searching?.()
        continue
      }
      if (event.type === "progress") {
        continue
      }
      if (event.type === "done") {
        report([...parser.push(held), ...parser.end()], receivedAt)
        return { ok: true, usage: event.usage }
      }
      if (!started) {
        started = true
        observer.firstDelta()
      }
      if (streaming) {
        report(parser.push(event.text), receivedAt)
      } else {
        held += event.text
      }
    }
    return ended(failure("interrupted"))
  } catch {
    return ended(failure("interrupted"))
  } finally {
    clearTimeout(watchdog)
    release()
  }
}
