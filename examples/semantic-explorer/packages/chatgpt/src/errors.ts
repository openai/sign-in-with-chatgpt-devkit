import { USAGE_SETTINGS_URL } from "./endpoints.ts"
import { parseJSONWith, z } from "./zod.ts"

/** Why a sign-in attempt could not be completed, for diagnostics; `message` is what a user reads. */
export type SignInFailureReason =
  | "callback-mismatch"
  | "state-mismatch"
  | "issuer-mismatch"
  | "authorization-error"
  | "missing-code"
  | "missing-client-id"
  | "client-id-mismatch"
  | "code-rejected"
  | "invalid-token-response"
  | "invalid-id-token"

type ErrorFields = {
  /** A short sentence a UI can show as is. */
  readonly message: string
  /** The HTTP status that produced the error, or null when there was no HTTP response. */
  readonly status: number | null
  /** The server's machine-readable error code, or null when it sent none. */
  readonly code: string | null
  /** The server's id for the failed request, for support, or null when there was none. */
  readonly requestId: string | null
  /** True when repeating the same request later can succeed; the caller bounds the retries. */
  readonly retryable: boolean
}

/**
 * Everything that can go wrong in this package, as one tagged union. Values are plain JSON, so an
 * error can cross an extension message port unchanged.
 *
 * - `signed-out`: there are no usable credentials, or the API answered 401 to them; the user has
 *   to sign in again.
 * - `not-eligible`: plan usage is not available for this account. Do not retry or sign in again.
 * - `not-permitted`: the grant or the route does not allow the call (for example the user did not
 *   allow plan usage). Signing in again with consent can fix a missing grant.
 * - `usage-limit`: the plan's usage limit is reached; link the user to `usageURL`.
 * - `unsupported-capability`: the route rejected a request field, named by `param`.
 * - `unavailable`: a temporary condition, on the server or in this app's own storage; retryable.
 * - `network`: the request never got an HTTP response; retryable.
 * - `interrupted`: a response stream ended, or became unreadable, before the model finished.
 * - `incomplete`: the model stopped early and said so (a `response.incomplete` event).
 * - `invalid-response`: the server answered with something this client cannot read.
 * - `cancelled`: the caller aborted the request.
 * - `access-denied`: the user declined the sign-in.
 * - `sign-in-failed`: the sign-in could not be completed; `reason` says which check failed.
 * - `api`: any other error from the server, with its status, code and message kept.
 */
export type ChatGPTError = ErrorFields &
  (
    | {
        readonly kind:
          | "signed-out"
          | "not-eligible"
          | "not-permitted"
          | "unavailable"
          | "network"
          | "interrupted"
          | "incomplete"
          | "invalid-response"
          | "cancelled"
          | "access-denied"
          | "api"
      }
    | { readonly kind: "usage-limit"; readonly usageURL: string }
    | { readonly kind: "unsupported-capability"; readonly param: string | null }
    | { readonly kind: "sign-in-failed"; readonly reason: SignInFailureReason }
  )

/** The kinds of {@link ChatGPTError} that carry no fields beyond the common ones. */
export type PlainErrorKind = Exclude<
  ChatGPTError["kind"],
  "usage-limit" | "unsupported-capability" | "sign-in-failed"
>

const NO_RESPONSE = { code: null, requestId: null, status: null } as const

const MESSAGES = {
  "access-denied": "Sign-in was cancelled before it finished.",
  api: "ChatGPT returned an unexpected error.",
  cancelled: "The request was cancelled.",
  incomplete: "The response was cut short before it finished.",
  interrupted: "The response was interrupted before it finished. Try again.",
  "invalid-response": "ChatGPT sent a response this app could not read.",
  network: "Could not reach ChatGPT. Check your connection and try again.",
  "not-eligible": "ChatGPT plan usage is not available for this account.",
  "not-permitted": "This sign-in is not permitted to use your ChatGPT plan.",
  "signed-out": "You are signed out. Sign in with ChatGPT to continue.",
  unavailable: "ChatGPT is temporarily unavailable. Try again in a moment.",
} as const satisfies { readonly [kind in PlainErrorKind]: string }

const RETRYABLE: ReadonlySet<string> = new Set(["network", "unavailable"])

/** What an HTTP error response said, normalized across the body formats the services use. */
export type ErrorDetails = {
  readonly status: number | null
  readonly code: string | null
  readonly requestId: string | null
  /** The server's own description; shown only for errors this client has no message for. */
  readonly serverMessage: string | null
  readonly param: string | null
}

/**
 * Builds an error of a kind that has no extra fields, with this package's message for that kind.
 * Pass `details` when the error came from an HTTP response, so the status and request id survive.
 */
export const failure = (
  kind: PlainErrorKind,
  details: Pick<ErrorDetails, "code" | "requestId" | "status"> = NO_RESPONSE,
  message: string = MESSAGES[kind]
): ChatGPTError => ({
  code: details.code,
  kind,
  message,
  requestId: details.requestId,
  retryable: RETRYABLE.has(kind),
  status: details.status,
})

/**
 * Builds the error for a sign-in that could not be completed. Pass `details` when an HTTP response
 * or the callback reported the problem, so its code, status and request id survive.
 */
export const signInFailure = (
  reason: SignInFailureReason,
  message: string,
  details: Pick<ErrorDetails, "code" | "requestId" | "status"> = NO_RESPONSE
): ChatGPTError => ({
  code: details.code,
  kind: "sign-in-failed",
  message,
  reason,
  requestId: details.requestId,
  retryable: false,
  status: details.status,
})

const PLAIN_KIND_BY_CODE: ReadonlyMap<string, PlainErrorKind> = new Map([
  ["chatpass_v2_invalid_authorization_context", "not-permitted"],
  ["chatpass_v2_scope_not_authorized", "not-permitted"],
  // What a response that fails inside a stream reports when the model is overloaded or the
  // account is briefly rate limited. Both pass, so the request can be repeated.
  ["rate_limit_exceeded", "unavailable"],
  ["server_error", "unavailable"],
  ["subscription_sharing_invalid_user", "signed-out"],
  ["subscription_sharing_route_not_supported", "not-permitted"],
  ["subscription_sharing_usage_unavailable", "unavailable"],
  ["subscription_sharing_user_not_eligible", "not-eligible"],
  ["subscription_sharing_user_unavailable", "unavailable"],
])

// The plan route has its own code for a capability it does not offer, and the API's general
// codes are used for a value or field it rejects (an unsupported reasoning effort, for example).
const UNSUPPORTED_CAPABILITY_CODES: ReadonlySet<string> = new Set([
  "subscription_sharing_unsupported_capability",
  "unsupported_parameter",
  "unsupported_value",
])

// How much of a server's own explanation is repeated to the user.
const SERVER_MESSAGE_LIMIT = 300

const kindForStatus = (status: number | null): PlainErrorKind => {
  if (status === 401) {
    return "signed-out"
  }
  if (status === 403) {
    return "not-permitted"
  }
  if (status === 408 || status === 429 || (status !== null && status >= 500)) {
    return "unavailable"
  }
  return "api"
}

/**
 * Maps what the model API said to a typed error. The error code decides when it is one this client
 * knows; otherwise the HTTP status does, and anything else becomes `api` with the server's message.
 * Mid-stream failures have no status of their own and pass `status: null`.
 */
export const errorFromDetails = (details: ErrorDetails): ChatGPTError => {
  const { code, param, requestId, serverMessage, status } = details
  if (code === "subscription_sharing_usage_limit_exceeded") {
    return {
      code,
      kind: "usage-limit",
      message: "You have reached your ChatGPT usage limit. See your usage in ChatGPT settings.",
      requestId,
      retryable: false,
      status,
      usageURL: USAGE_SETTINGS_URL,
    }
  }
  if (code !== null && UNSUPPORTED_CAPABILITY_CODES.has(code)) {
    const named = param === null ? "" : ` (${param})`
    return {
      code,
      kind: "unsupported-capability",
      message: `This request uses an option that ChatGPT plan usage does not support${named}.`,
      param,
      requestId,
      retryable: false,
      status,
    }
  }
  const kind = (code === null ? undefined : PLAIN_KIND_BY_CODE.get(code)) ?? kindForStatus(status)
  if (kind === "api" && serverMessage !== null) {
    return failure(kind, details, `ChatGPT returned an error: ${serverMessage}`)
  }
  if (kind === "signed-out") {
    return failure(kind, details, "ChatGPT did not accept this sign-in. Sign in again.")
  }
  // A refusal or an outage often comes with the reason (a region that is not served, a route
  // that is not enabled), which the kind's own message cannot know.
  if ((kind === "not-permitted" || kind === "unavailable") && serverMessage !== null) {
    const said = serverMessage.slice(0, SERVER_MESSAGE_LIMIT)
    return failure(kind, details, `${MESSAGES[kind]} ChatGPT said: ${said}`)
  }
  return failure(kind, details)
}

const nullableText = z.string().nullish().catch(null)

/** The error object the model API nests under `error`, and sends inside failed stream events. */
export const apiErrorSchema = z.object({
  code: nullableText,
  message: nullableText,
  param: nullableText,
})

// The model API answers `{ error: { code, message, param } }`, its admission layer answers
// `{ detail: "..." }`, and the token endpoint's format is undocumented, so the OAuth form
// `{ error: "code", error_description }` is accepted as well and normalized to the nested one.
const errorBodySchema = z.object({
  code: nullableText,
  detail: nullableText,
  error: z
    .union([z.string().transform((code) => ({ code, message: null, param: null })), apiErrorSchema])
    .nullish()
    .catch(null),
  error_description: nullableText,
  message: nullableText,
})

/**
 * The id a response was given for support. The model API and the issuer send `x-request-id`; the
 * ChatGPT plan route sends `x-oai-request-id` instead.
 */
export const requestIdOf = (headers: Headers): string | null =>
  headers.get("x-request-id") ?? headers.get("x-oai-request-id")

/**
 * Reads an error response's status, request id and body. It consumes the body. A body that is not
 * JSON, or not in a known format, leaves `code` null so the status decides what the error is.
 */
export const readErrorDetails = async (response: Response): Promise<ErrorDetails> => {
  const text = await response.text().catch(() => "")
  const body = parseJSONWith(errorBodySchema, text)
  return {
    code: body?.error?.code ?? body?.code ?? null,
    param: body?.error?.param ?? null,
    requestId: requestIdOf(response.headers),
    serverMessage:
      body?.error?.message ?? body?.error_description ?? body?.message ?? body?.detail ?? null,
    status: response.status,
  }
}
