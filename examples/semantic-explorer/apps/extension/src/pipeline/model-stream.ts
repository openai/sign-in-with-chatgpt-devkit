import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"

/** One call to the model: fixed instructions, optional shared content prefix, and task suffix. */
export type ModelRequest = {
  readonly instructions: string
  /** Shared canonical page `<content>` prefix placed before images and task when present. */
  readonly content?: string
  /** The task suffix (`<instructions>` + `<tips>`), or the full input text in standalone calls. */
  readonly input: string
  /** Cache shard key passed to `prompt_cache_key`. */
  readonly promptCacheKey?: string
  /**
   * Images sent between `content` and `input`, as data URLs, in the order `<content>` numbers
   * them. The route cannot always download a remote URL, so images travel as data.
   */
  readonly images?: readonly string[]
  /** Lets the model search the web before it answers. */
  readonly webSearch?: boolean
}

/** What a finished response cost, as the API counts it. */
export type TokenUsage = {
  readonly cachedInputTokens: number
  readonly inputTokens: number
  readonly outputTokens: number
}

/**
 * What a model stream yields: any number of text deltas, then exactly one `done` or `error`. An
 * aborted request ends with an error of kind `cancelled`. A request with web search yields one
 * `searching` when the model starts its first search, which can be many seconds before any text.
 */
export type ModelStreamEvent =
  | { readonly type: "searching" }
  /** Any other sign that the response is under way, such as a search the model is running. */
  | { readonly type: "progress" }
  | { readonly type: "delta"; readonly text: string }
  | { readonly type: "done"; readonly usage: TokenUsage }
  | { readonly type: "error"; readonly error: ChatGPTError }

/**
 * Starts one streamed model call. The pipeline is written against this, so tests can feed it
 * scripted streams; the extension's implementation is `createSDKStream`, over the OpenAI SDK.
 *
 * `onSent` is called once, at the moment the request is issued to the network. That is later than
 * the call to the stream, which first has to get a token, and it never happens for a request that
 * could not be issued.
 */
export type ModelStream = (
  request: ModelRequest,
  signal: AbortSignal,
  onSent: () => void
) => AsyncIterable<ModelStreamEvent>

/** Adds two usages. */
export const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
})

/** The usage of no requests. */
export const NO_USAGE: TokenUsage = { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 }
