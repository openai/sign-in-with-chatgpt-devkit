import { failure, readErrorDetails, requestIdOf } from "./errors.ts"
import type { Fetch } from "./platform.ts"
import { err, ok } from "./result.ts"
import type { Result } from "./result.ts"
import { parseJSONWith } from "./zod.ts"
import type { z } from "./zod.ts"

// This module serves the hand-written sign-in flow only; model API calls go through the SDK.
// Sign-in and token requests can run while a cross-context lock is held, so one that never
// answers must not hold the lock forever.
const TIMEOUT_MS = 30_000

/**
 * Sends a request that is not a stream and returns the response whatever its status. A request
 * that gets no response at all is a `network` error. Redirects are refused, because these requests
 * carry tokens and their endpoints never redirect.
 */
export const send = async (
  fetch: Fetch,
  url: string,
  init: RequestInit
): Promise<Result<Response>> => {
  try {
    return ok(
      await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) })
    )
  } catch {
    return err(failure("network"))
  }
}

/** Reads a successful response's JSON body against a schema; a mismatch is `invalid-response`. */
export const readJSON = async <T>(response: Response, schema: z.ZodType<T>): Promise<Result<T>> => {
  const text = await response.text().catch(() => "")
  const value = parseJSONWith(schema, text)
  if (value === null) {
    return err(
      failure("invalid-response", {
        code: null,
        requestId: requestIdOf(response.headers),
        status: response.status,
      })
    )
  }
  return ok(value)
}

/** Sends a form-encoded POST, the format of every request to the token and revocation endpoints. */
export const postForm = (
  fetch: Fetch,
  url: string,
  fields: { readonly [name: string]: string }
): Promise<Result<Response>> =>
  send(fetch, url, {
    body: new URLSearchParams(fields).toString(),
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  })

/**
 * Sends a GET for one of the issuer's JSON documents (its configuration, its key set) and parses
 * it. Any error status is `unavailable` and retryable, whatever the status says: these documents
 * are public, so a 401 or 403 comes from something in between (a proxy, a filter) and says nothing
 * about whether the user is signed in or permitted.
 */
export const getJSON = async <T>(
  fetch: Fetch,
  url: string,
  headers: { readonly [name: string]: string },
  schema: z.ZodType<T>
): Promise<Result<T>> => {
  const sent = await send(fetch, url, { headers: { accept: "application/json", ...headers } })
  if (!sent.ok) {
    return sent
  }
  if (!sent.value.ok) {
    return err(failure("unavailable", await readErrorDetails(sent.value)))
  }
  return readJSON(sent.value, schema)
}
