import { API_BASE_URL, DYNAMIC_CLIENT_ID } from "./endpoints.ts"
import { failure, readErrorDetails, requestIdOf, signInFailure } from "./errors.ts"
import type { ChatGPTError, ErrorDetails } from "./errors.ts"
import { postForm, readJSON } from "./http.ts"
import type { Fetch } from "./platform.ts"
import { err, ok } from "./result.ts"
import type { Result } from "./result.ts"
import { z } from "./zod.ts"

/** A usable set of tokens from the token endpoint. */
export type TokenSet = {
  readonly accessToken: string
  /** Null when the response carried none. After a refresh that means: keep using the old one. */
  readonly refreshToken: string | null
  /** Always present after a code exchange; optional after a refresh. */
  readonly idToken: string | null
  /** The granted scopes, or null when the response did not list them. */
  readonly scopes: readonly string[] | null
  /** The access token's lifetime in seconds, counted from when the response arrived. */
  readonly expiresIn: number
  readonly earliestRefreshAt: string | number | null
}

/**
 * What a refresh that the issuer accepted produced. A response can rotate the refresh token and
 * still not carry an access token this client can use; the rotation has to be saved all the same,
 * because the old refresh token is spent.
 */
export type Refreshed =
  | { readonly usable: true; readonly tokens: TokenSet }
  | { readonly usable: false; readonly refreshToken: string; readonly error: ChatGPTError }

const text = z.string().min(1).nullish().catch(null)

// Every field is read on its own and a malformed one reads as absent, so that one odd field
// (a scope sent as a list, an empty ID token) cannot discard the valid tokens next to it.
const tokenResponseSchema = z.object({
  access_token: text,
  earliest_refresh_at: z.union([z.string(), z.number()]).nullish().catch(null),
  expires_in: z
    .union([z.number(), z.string().regex(/^\d+$/u).transform(Number)])
    .pipe(
      z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER / 1000)
    )
    .nullish()
    .catch(null),
  id_token: text,
  refresh_token: text,
  scope: z.string().nullish().catch(null),
  token_type: z.string().nullish().catch(null),
})

type TokenResponse = z.infer<typeof tokenResponseSchema>

// The token set in a response, or null when it has no bearer access token with a lifetime.
const tokenSetIn = (response: TokenResponse): TokenSet | null => {
  const accessToken = response.access_token ?? null
  const expiresIn = response.expires_in ?? null
  if (
    accessToken === null ||
    expiresIn === null ||
    response.token_type?.toLowerCase() !== "bearer"
  ) {
    return null
  }
  return {
    accessToken,
    earliestRefreshAt: response.earliest_refresh_at ?? null,
    expiresIn,
    idToken: response.id_token ?? null,
    refreshToken: response.refresh_token ?? null,
    scopes: response.scope?.split(" ").filter((scope) => scope !== "") ?? null,
  }
}

const unreadable = (response: Response): ChatGPTError =>
  failure("invalid-response", {
    code: null,
    requestId: requestIdOf(response.headers),
    status: response.status,
  })

// The codes that mean the refresh token can never be used again. Anything else (a network error,
// a 5xx, an unknown code) leaves the credentials in place.
const DEAD_REFRESH_TOKEN_CODES: ReadonlySet<string> = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "token_expired",
])

const isTemporary = (details: ErrorDetails): boolean =>
  details.status === 408 ||
  details.status === 429 ||
  (details.status !== null && details.status >= 500) ||
  details.code === "temporarily_unavailable" ||
  details.code === "server_error"

const endpointError = (details: ErrorDetails): ChatGPTError => {
  if (isTemporary(details)) {
    return failure("unavailable", details)
  }
  const said = details.serverMessage ?? details.code
  return failure(
    "api",
    details,
    said === null ? "ChatGPT could not complete the sign-in." : `ChatGPT sign-in failed: ${said}`
  )
}

const sendGrant = async (
  fetch: Fetch,
  endpoint: string,
  fields: { readonly [name: string]: string },
  describe: (details: ErrorDetails) => ChatGPTError
): Promise<Result<Response>> => {
  if (fields.client_id === DYNAMIC_CLIENT_ID) {
    return err(
      signInFailure(
        "missing-client-id",
        "ChatGPT has not registered this app. Try signing in again."
      )
    )
  }
  const sent = await postForm(fetch, endpoint, fields)
  if (!sent.ok || sent.value.ok) {
    return sent
  }
  const details = await readErrorDetails(sent.value)
  const secrets = [fields.code, fields.code_verifier, fields.refresh_token, fields.token]
  const safe = (value: string | null): string | null =>
    value !== null && secrets.some((secret) => secret && value.includes(secret)) ? null : value
  return err(
    describe({
      ...details,
      code: safe(details.code),
      requestId: safe(details.requestId),
      serverMessage: safe(details.serverMessage),
    })
  )
}

// Sends a grant to the token endpoint and reads whatever a success response holds.
const requestTokens = async (
  fetch: Fetch,
  tokenEndpoint: string,
  fields: { readonly [name: string]: string },
  describe: (details: ErrorDetails) => ChatGPTError
): Promise<Result<{ readonly response: Response; readonly body: TokenResponse | null }>> => {
  const sent = await sendGrant(
    fetch,
    tokenEndpoint,
    { ...fields, resource: API_BASE_URL },
    describe
  )
  if (!sent.ok) {
    return sent
  }
  const body = await readJSON(sent.value, tokenResponseSchema)
  return ok({ body: body.ok ? body.value : null, response: sent.value })
}

/**
 * Exchanges an authorization code for tokens. `clientId` is the issued client id and
 * `redirectURI` the exact URI the authorization request used. A code the issuer refuses is dead:
 * the error is `sign-in-failed` with reason `code-rejected`, and sign-in has to start over.
 */
export const exchangeCode = async (
  fetch: Fetch,
  tokenEndpoint: string,
  grant: {
    readonly clientId: string
    readonly code: string
    readonly codeVerifier: string
    readonly redirectURI: string
  }
): Promise<Result<TokenSet>> => {
  const received = await requestTokens(
    fetch,
    tokenEndpoint,
    {
      client_id: grant.clientId,
      code: grant.code,
      code_verifier: grant.codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: grant.redirectURI,
    },
    (details) =>
      !isTemporary(details) && details.code === "invalid_grant"
        ? signInFailure(
            "code-rejected",
            "The sign-in expired before it finished. Try signing in again.",
            details
          )
        : endpointError(details)
  )
  if (!received.ok) {
    return received
  }
  const tokens = received.value.body === null ? null : tokenSetIn(received.value.body)
  return tokens === null ? err(unreadable(received.value.response)) : ok(tokens)
}

/**
 * Trades a refresh token for a new token set. The refresh token is spent by a successful call, so
 * the caller must hold the credential lock and save what comes back, including a rotated refresh
 * token that arrives without a usable access token. The error is `signed-out` when the issuer says
 * the refresh token can never be used again, and something else (keep the credentials) for every
 * other failure, in which nothing was rotated that this client could read.
 */
export const refreshTokens = async (
  fetch: Fetch,
  tokenEndpoint: string,
  grant: { readonly clientId: string; readonly refreshToken: string }
): Promise<Result<Refreshed>> => {
  const received = await requestTokens(
    fetch,
    tokenEndpoint,
    // No `scope`: leaving it out keeps the existing grant.
    { client_id: grant.clientId, grant_type: "refresh_token", refresh_token: grant.refreshToken },
    (details) =>
      !isTemporary(details) && details.code !== null && DEAD_REFRESH_TOKEN_CODES.has(details.code)
        ? failure("signed-out", details, "Your ChatGPT sign-in has expired. Sign in again.")
        : endpointError(details)
  )
  if (!received.ok) {
    return received
  }
  const { body, response } = received.value
  const tokens = body === null ? null : tokenSetIn(body)
  if (tokens !== null) {
    return ok({ tokens, usable: true })
  }
  const refreshToken = body?.refresh_token ?? null
  return refreshToken === null
    ? err(unreadable(response))
    : ok({ error: unreadable(response), refreshToken, usable: false })
}

/**
 * Revokes a refresh token. Any 2xx is success, including for a token that was already invalid.
 */
export const revokeRefreshToken = async (
  fetch: Fetch,
  revocationEndpoint: string,
  grant: { readonly clientId: string; readonly refreshToken: string }
): Promise<Result<null>> => {
  const sent = await sendGrant(
    fetch,
    revocationEndpoint,
    {
      client_id: grant.clientId,
      token: grant.refreshToken,
      token_type_hint: "refresh_token",
    },
    endpointError
  )
  return sent.ok ? ok(null) : sent
}
