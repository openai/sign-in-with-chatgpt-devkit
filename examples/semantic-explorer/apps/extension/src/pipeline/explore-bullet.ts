import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import { createExploreParser } from "@semantic-explorer/outline/explore-parser"
import type { ExploreBullet, ExploreEvent } from "@semantic-explorer/outline/explore-parser"
import { renderExploreInput } from "@semantic-explorer/outline/explore-prompt"
import type { ExploreRequest } from "@semantic-explorer/outline/explore-prompt"
import { SHARED_CONTEXT } from "@semantic-explorer/outline/prompt-context"

import type { Limiter } from "./limiter"
import type { TokenUsage } from "./model-stream"
import { parsedCall } from "./parsed-call"
import type { CallDeps, CallObserver } from "./parsed-call"

/** How many explore requests may be in flight at once, within the shared limit. */
export const MAX_CONCURRENT_EXPLORES = 2

/** How one explore call ended. */
export type ExploreOutcome =
  | { readonly ok: true; readonly bullets: readonly ExploreBullet[]; readonly usage: TokenUsage }
  | {
      readonly ok: false
      readonly error: ChatGPTError
      /**
       * The events that close what had arrived: the bullet being typed keeps its text and loses a
       * link still arriving. They were not given to the observer, which may have stopped
       * listening because the request was stopped.
       */
      readonly kept: readonly ExploreEvent[]
    }

/**
 * Runs one explore call: the model searches the web and writes bullets that go beyond the page,
 * reported as the explore parser's events as they come. It first waits for one of the explore
 * slots, each a long web-search request, then for a slot in the shared limiter as every call does.
 */
export const exploreBullet = async (
  deps: CallDeps & { readonly exploreSlots: Limiter },
  request: ExploreRequest,
  observer: CallObserver<ExploreEvent>
): Promise<ExploreOutcome> => {
  const release = await deps.exploreSlots.acquire(deps.signal)
  if (release === null) {
    return { error: failure("cancelled"), kept: [], ok: false }
  }
  try {
    const parser = createExploreParser()
    const rendered = renderExploreInput(deps.blocks, request)
    const end = await parsedCall(
      deps,
      {
        content: rendered.content,
        input: rendered.task,
        instructions: SHARED_CONTEXT,
        promptCacheKey: `osz:search:${rendered.cacheKey}`,
        webSearch: true,
      },
      parser,
      observer
    )
    if (!end.ok) {
      return { error: end.error, kept: parser.abort(), ok: false }
    }
    const bullets = parser.bullets()
    // An answer that names no source is not what exploring promises, so it is not kept as one:
    // it fails, and asking again may do better.
    const sourced = bullets.some((bullet) => bullet.link !== undefined)
    return sourced && bullets.some((bullet) => bullet.text.trim() !== "")
      ? { bullets, ok: true, usage: end.usage }
      : { error: failure("invalid-response"), kept: [], ok: false }
  } finally {
    release()
  }
}
