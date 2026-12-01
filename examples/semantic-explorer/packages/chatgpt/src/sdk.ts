import { APIConnectionError, APIError, APIUserAbortError, OpenAI, OpenAIError } from "openai"
import type { ClientOptions } from "openai"
import type {
  ResponseCreateParamsStreaming,
  ResponseErrorEvent,
  ResponseFailedEvent,
  ResponseIncompleteEvent,
  ResponseInput,
  ResponseTextConfig,
} from "openai/resources/responses/responses"

import { API_BASE_URL } from "./endpoints.ts"
import { apiErrorSchema, errorFromDetails, failure, requestIdOf } from "./errors.ts"
import type { ChatGPTError } from "./errors.ts"
import type { Fetch } from "./platform.ts"
import type { Session } from "./session.ts"
import { z } from "./zod.ts"

// Why the session could not supply a token, keyed by the error thrown in its place. The thrown
// error is the SDK's own class, which the SDK passes through unchanged, and `errorFromSDK` looks
// the session's typed error up again.
const sessionFailures = new WeakMap<Error, ChatGPTError>()

const apiOrigin = new URL(API_BASE_URL).origin
const bearerToken = /^[\w.~+/-]+=*$/u

// The SDK exposes the issuer's HTTP error body and headers on the thrown error. Its parser
// still owns decoding that body; associate the request bearer with these exact response headers
// so concurrent requests can redact their own credential after decoding.
const errorBearers = new WeakMap<Headers, string>()

// The SDK reads the OPENAI_CUSTOM_HEADERS environment variable when a client is constructed and
// merges whatever it names into the client's default headers, where it could add headers to
// every request or replace the bearer token. This client sets no default headers of its own, so
// clearing them after construction removes exactly what the environment put there. It relies on
// where openai 7.65.0 keeps them (`_options.defaultHeaders`); a test fails if that moves.
class PlanClient extends OpenAI {
  constructor(options: ClientOptions) {
    super(options)
    this._options = { ...this._options, defaultHeaders: undefined }
  }

  protected override makeStatusError(
    status: number,
    body: NonNullable<Parameters<typeof APIError.generate>[1]>,
    message: string | undefined,
    headers: Headers
  ): APIError {
    const bearer = errorBearers.get(headers)
    if (bearer === undefined) {
      return super.makeStatusError(status, body, message, headers)
    }
    const redact = (text: string) => text.replaceAll(bearer, "[redacted]")
    const safeHeaders = new Headers()
    for (const [name, value] of headers) {
      safeHeaders.append(name, redact(value))
    }
    if (body !== undefined && JSON.stringify(body).includes(bearer)) {
      const parsed = super.makeStatusError(status, body, message, safeHeaders)
      const details = thrownBodySchema.safeParse(parsed.error).data
      return super.makeStatusError(
        status,
        {
          error: {
            code: details?.code && redact(details.code),
            message: redact(details?.message ?? details?.detail ?? parsed.message),
            param: details?.param && redact(details.param),
          },
        },
        undefined,
        safeHeaders
      )
    }
    return super.makeStatusError(status, body, message && redact(message), safeHeaders)
  }
}

// The SDK builds its User-Agent from the class name, so the subclass keeps the SDK's own.
Object.defineProperty(PlanClient, "name", { value: OpenAI.name })

/**
 * Creates the OpenAI SDK client that calls the API as the session's signed-in user. Create one
 * and reuse it for every request; use it like any SDK client. On this route every `responses`
 * request must set `store: false` and `stream: true` (see {@link streamingParams}).
 *
 * Each request asks the session for its access token, so a token near expiry is refreshed first
 * and concurrent requests share one refresh. The SDK never retries, so that a failure is never
 * repeated behind the caller's back, and redirects are refused because they would forward the
 * token. Nothing in the process environment (keys, base URL, organization, extra headers, log
 * level) reaches a request. Pass what a call throws to {@link errorFromSDK}.
 */
export const createSDK = (deps: { readonly session: Session; readonly fetch: Fetch }): OpenAI => {
  const { fetch, session } = deps
  return new PlanClient({
    adminAPIKey: null,
    apiKey: async () => {
      const token = await session.accessToken()
      if (token.ok && bearerToken.test(token.value)) {
        return token.value
      }
      // Headers implementations can echo an invalid value in their TypeError, including the
      // entire bearer. Reject it before giving it to the SDK.
      const error = token.ok ? failure("invalid-response") : token.error
      const refused = new OpenAIError(error.message)
      sessionFailures.set(refused, error)
      throw refused
    },
    baseURL: API_BASE_URL,
    // The token is the signed-in user's own and is kept in extension storage, not in a web page.
    dangerouslyAllowBrowser: true,
    // Redirects are refused here and not through the SDK's `fetchOptions`, which a single
    // request could override.
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin !== apiOrigin) {
        throw new Error("This ChatGPT session can only call the OpenAI API.")
      }
      const response = await fetch(input, { ...init, redirect: "error" })
      if (!response.ok) {
        const authorization = new Headers(init?.headers).get("authorization")
        if (authorization?.startsWith("Bearer ") && authorization.length > 7) {
          errorBearers.set(response.headers, authorization.slice(7))
        }
      }
      return response
    },
    // Off so that nothing about a request is ever logged.
    logLevel: "off",
    maxRetries: 0,
    // Each of these would otherwise be read from an environment variable (in a terminal tool).
    organization: null,
    project: null,
    webhookSecret: null,
  })
}

/** What a `responses` request says, with the model's options as the model list names them. */
export type StreamingRequest = {
  /** A model `slug` from the model list. */
  readonly model: string
  /**
   * A list of items, such as `[{ role: "user", content }]`. The SDK's own parameter also allows a
   * bare string, which this route refuses with 400 "Input must be a list", so it is not accepted
   * here.
   */
  readonly input: ResponseInput
  readonly instructions?: string | undefined
  /** Routes prefix-identical requests to the same cache shard on the server. */
  readonly promptCacheKey?: string | undefined
  /** One of the model's `reasoningEfforts`. Leave it out for the model's default. */
  readonly effort?: string | undefined
  /** The id of one of the model's `serviceTiers`. Leave it out for the default tier. */
  readonly serviceTier?: string | undefined
  readonly verbosity?: NonNullable<ResponseTextConfig["verbosity"]> | undefined
  /** Tools the model may call, such as `[{ type: "web_search" }]`. Leave it out for none. */
  readonly tools?: ResponseCreateParamsStreaming["tools"]
}

/**
 * Builds the SDK's parameters for a streamed response on this route: `store: false` and
 * `stream: true` are always set, and options left out are not sent. It only builds the
 * parameters; pass them to `sdk.responses.create` or `sdk.responses.stream`.
 */
export const streamingParams = (request: StreamingRequest): ResponseCreateParamsStreaming =>
  // SAFETY: `effort` and `serviceTier` are strings from the account's model list. The SDK types
  // them as closed unions, which trail what the route offers, and sends them unchanged, so
  // treating the strings as members of those unions cannot change what is sent.
  ({
    input: request.input,
    instructions: request.instructions,
    model: request.model,
    prompt_cache_key: request.promptCacheKey,
    reasoning: request.effort === undefined ? undefined : { effort: request.effort },
    service_tier: request.serviceTier,
    store: false,
    stream: true,
    text: request.verbosity === undefined ? undefined : { verbosity: request.verbosity },
    tools: request.tools,
  }) as ResponseCreateParamsStreaming

// What `APIError.error` holds: the body's `error` object when it has one, and otherwise the
// whole body, which on this route can be `{ detail: "..." }` with the server's explanation.
const thrownBodySchema = apiErrorSchema.extend({ detail: z.string().nullish().catch(null) })

const isAbort = (cause: unknown): cause is DOMException =>
  cause instanceof DOMException && cause.name === "AbortError"

/**
 * Turns what an SDK call threw into a typed error with a message a UI can show as is.
 *
 * A session that cannot supply a token comes back as the session's own error, typically
 * `signed-out`. A user abort is `cancelled`, a request that got no response is `network`, and an
 * error response is mapped by its code and then its status, with 401 as `signed-out`. Any other
 * thrown error can only come from reading a response stream (a dropped connection, an unreadable
 * frame, an event sequence the SDK refuses), so it is `interrupted`.
 */
export const errorFromSDK = (cause: unknown): ChatGPTError => {
  const sessionFailure = cause instanceof Error ? sessionFailures.get(cause) : undefined
  if (sessionFailure !== undefined) {
    return sessionFailure
  }
  if (cause instanceof APIUserAbortError || isAbort(cause)) {
    return failure("cancelled")
  }
  if (cause instanceof APIConnectionError) {
    return failure("network")
  }
  if (cause instanceof APIError) {
    // The SDK copies an error body's fields without checking them, so they are read through a
    // schema. An error the SDK raises from inside a stream has no status.
    const body = thrownBodySchema.safeParse(cause.error).data
    return errorFromDetails({
      code: body?.code ?? null,
      param: body?.param ?? null,
      requestId: cause.headers === undefined ? null : requestIdOf(cause.headers),
      serverMessage: body?.message ?? body?.detail ?? null,
      status: cause.status ?? null,
    })
  }
  return failure(cause instanceof Error ? "interrupted" : "api")
}

/**
 * Describes a stream event that ends a response without success: `response.failed` by the error
 * it carries (a usage limit can arrive this way), `response.incomplete` as `incomplete`, and an
 * `error` event by its code. The result has no status, because the response's own was 200.
 */
export const errorFromSDKStream = (
  event: ResponseFailedEvent | ResponseIncompleteEvent | ResponseErrorEvent
): ChatGPTError => {
  if (event.type === "response.incomplete") {
    return failure("incomplete")
  }
  // Read through the schema for the same reason as above: the SDK's event types are not checked.
  const reported = apiErrorSchema.safeParse(
    event.type === "error" ? event : event.response?.error
  ).data
  if (reported === undefined) {
    return failure("invalid-response")
  }
  return errorFromDetails({
    code: reported.code ?? null,
    param: reported.param ?? null,
    requestId: null,
    serverMessage: reported.message ?? null,
    status: null,
  })
}
