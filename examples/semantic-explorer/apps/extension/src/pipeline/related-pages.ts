import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import { SHARED_CONTEXT } from "@semantic-explorer/outline/prompt-context"
import { createRelatedParser } from "@semantic-explorer/outline/related-parser"
import type { RelatedPage } from "@semantic-explorer/outline/related-parser"
import { renderRelatedInput } from "@semantic-explorer/outline/related-prompt"
import type { RelatedRequest } from "@semantic-explorer/outline/related-prompt"

import type { Limiter } from "./limiter"
import type { TokenUsage } from "./model-stream"
import { parsedCall } from "./parsed-call"
import type { CallDeps, CallObserver } from "./parsed-call"

/** How one related-pages call ended. */
export type RelatedOutcome =
  | { readonly ok: true; readonly pages: readonly RelatedPage[]; readonly usage: TokenUsage }
  | {
      readonly ok: false
      readonly error: ChatGPTError
      /** The pages the parser could still finish when the stream was cut off. */
      readonly kept: readonly RelatedPage[]
    }

/**
 * Runs one related-pages call: the model searches the web for the pages beside this one, and each
 * page is reported once its line is complete. Like an explore call, it takes one of the explore
 * slots and then a slot in the shared limiter.
 */
export const relatedPages = async (
  deps: CallDeps & { readonly exploreSlots: Limiter },
  request: RelatedRequest,
  observer: CallObserver<RelatedPage>
): Promise<RelatedOutcome> => {
  const release = await deps.exploreSlots.acquire(deps.signal)
  if (release === null) {
    return { error: failure("cancelled"), kept: [], ok: false }
  }
  try {
    const parser = createRelatedParser(request.pageURL)
    const rendered = renderRelatedInput(deps.blocks, request)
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
    const pages = parser.pages()
    return pages.length > 0
      ? { ok: true, pages, usage: end.usage }
      : { error: failure("invalid-response"), kept: [], ok: false }
  } finally {
    release()
  }
}
