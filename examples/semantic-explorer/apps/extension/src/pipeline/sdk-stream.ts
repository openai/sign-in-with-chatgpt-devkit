import { failure } from "@semantic-explorer/chatgpt/errors"
import type { Fetch } from "@semantic-explorer/chatgpt/platform"
import {
  createSDK,
  errorFromSDK,
  errorFromSDKStream,
  streamingParams,
} from "@semantic-explorer/chatgpt/sdk"
import type { Session } from "@semantic-explorer/chatgpt/session"
import type {
  ResponseInputMessageContentList,
  ResponseUsage,
} from "openai/resources/responses/responses"

import type { ModelRequest, ModelStream, ModelStreamEvent, TokenUsage } from "./model-stream"

/** Which model answers, and how, in the server's own names for each option. */
export type ModelChoice = {
  readonly model: string
  /** Null sends no reasoning effort, which leaves the model's default in force. */
  readonly effort: string | null
  /** Null sends no service tier, which is the default speed. */
  readonly serviceTier: string | null
}

// The user message's content: canonical `<content>` first, then images (matching its `(image N)`
// numbering), then `<instructions>` + `<tips>`, so the prefix before the task stays cacheable.
const contentOf = (request: ModelRequest): string | ResponseInputMessageContentList => {
  const hasImages = request.images !== undefined && request.images.length > 0
  if (request.content === undefined) {
    return hasImages
      ? [
          { text: request.input, type: "input_text" },
          ...(request.images ?? []).map((dataURL) => ({
            detail: "auto" as const,
            image_url: dataURL,
            type: "input_image" as const,
          })),
        ]
      : request.input
  }
  if (!hasImages) {
    return `${request.content}\n\n${request.input}`
  }
  return [
    { text: request.content, type: "input_text" },
    ...(request.images ?? []).map((dataURL) => ({
      detail: "auto" as const,
      image_url: dataURL,
      type: "input_image" as const,
    })),
    { text: request.input, type: "input_text" },
  ]
}

const WEB_SEARCH_CALL = "response.web_search_call."

const usageOf = (usage: ResponseUsage | undefined): TokenUsage => ({
  cachedInputTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
  inputTokens: usage?.input_tokens ?? 0,
  outputTokens: usage?.output_tokens ?? 0,
})

// The session as one request sees it: its wait for a token ends when the request is aborted. A
// refresh it started goes on for whoever else is waiting; only this request stops waiting, so a
// stalled refresh cannot keep a request, and the slot it holds, alive after it was stopped.
const abortableSession = (session: Session, signal: AbortSignal): Session => ({
  ...session,
  accessToken: () => {
    const { promise, resolve } =
      Promise.withResolvers<Awaited<ReturnType<Session["accessToken"]>>>()
    const stop = (): void => resolve({ error: failure("cancelled"), ok: false })
    if (signal.aborted) {
      stop()
    } else {
      signal.addEventListener("abort", stop, { once: true })
      void session
        .accessToken()
        .then(resolve)
        .catch(() => stop())
    }
    return promise
  },
})

/**
 * The extension's model stream: one streamed `responses` call through the OpenAI SDK per request,
 * reduced to the text deltas and the one event that ends it. Nothing is thrown; a failure of any
 * sort is the stream's last event.
 *
 * Each request gets an SDK client of its own, made by the package's `createSDK` like any other,
 * around a `fetch` that reports when it is called. The SDK asks the session for a token before it
 * fetches, so that call is the moment the request really leaves, and it is the only way to see
 * it: the SDK offers no per-request hook. The clients share the browser's connections.
 */
export const createSDKStream = (
  deps: { readonly session: Session; readonly fetch: Fetch },
  choice: ModelChoice
): ModelStream =>
  async function* streamResponse(request, signal, onSent): AsyncGenerator<ModelStreamEvent> {
    try {
      const sdk = createSDK({
        fetch: (input, init) => {
          onSent()
          return deps.fetch(input, init)
        },
        session: abortableSession(deps.session, signal),
      })
      const params = streamingParams({
        effort: choice.effort ?? undefined,
        // The plan route takes input only as a list of items, never as a bare string.
        input: [{ content: contentOf(request), role: "user" }],
        instructions: request.instructions,
        model: choice.model,
        promptCacheKey: request.promptCacheKey,
        serviceTier: choice.serviceTier ?? undefined,
        tools: request.webSearch === true ? [{ type: "web_search" }] : undefined,
      })
      const events = await sdk.responses.create(params, { signal })
      let searching = false
      for await (const event of events) {
        if (!searching && event.type.startsWith(WEB_SEARCH_CALL)) {
          searching = true
          yield { type: "searching" }
        } else if (event.type === "response.output_text.delta") {
          yield { text: event.delta, type: "delta" }
        } else if (event.type === "response.completed") {
          yield { type: "done", usage: usageOf(event.response.usage) }
          return
        } else if (
          event.type === "response.failed" ||
          event.type === "response.incomplete" ||
          event.type === "error"
        ) {
          yield { error: errorFromSDKStream(event), type: "error" }
          return
        } else {
          // A search running, a reasoning step: no text, but the response is alive.
          yield { type: "progress" }
        }
      }
      // The stream closed without saying how the response ended. An aborted request ends this
      // way too: the SDK stops iterating instead of throwing.
      yield { error: failure(signal.aborted ? "cancelled" : "interrupted"), type: "error" }
    } catch (error) {
      yield { error: errorFromSDK(error), type: "error" }
    }
  }
