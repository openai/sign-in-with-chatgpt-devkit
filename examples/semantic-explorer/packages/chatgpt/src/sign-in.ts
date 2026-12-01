import { encodeBase64URL, randomBase64URL } from "./base64url.ts"
import type { CredentialStore, Credentials, Identity, Registration } from "./credential-store.ts"
import { fetchDiscovery } from "./discovery.ts"
import { API_BASE_URL, DYNAMIC_CLIENT_ID, ISSUER, REQUESTED_SCOPES } from "./endpoints.ts"
import { failure, signInFailure } from "./errors.ts"
import { verifyIdToken } from "./id-token.ts"
import type { Clock, Fetch } from "./platform.ts"
import { err, ok } from "./result.ts"
import type { Result } from "./result.ts"
import { exchangeCode, revokeRefreshToken } from "./token-endpoint.ts"
import { parseJSONWith, z } from "./zod.ts"

const REDIRECT_PATH = "/auth/callback"

// The size, in bytes, of each random value a sign-in attempt generates.
const SECRET_BYTES = 32

/**
 * What a sign-in attempt has to remember between opening the authorization URL and receiving the
 * callback. It is plain JSON; persist it somewhere only this app can read (it holds the PKCE
 * verifier), hand it back to {@link completeSignIn}, and discard it afterwards.
 */
export type PendingSignIn = {
  readonly state: string
  readonly nonce: string
  readonly codeVerifier: string
  /** The exact redirect URI sent. The callback arrives as a navigation to it. */
  readonly redirectURI: string
  /** The client id sent: the saved one, or the dynamic-registration placeholder. */
  readonly clientId: string
}

/** A sign-in attempt that is ready to be shown to the user. */
export type SignInRequest = {
  /** The authorization URL to open in a browser tab. */
  readonly url: string
  readonly pending: PendingSignIn
}

/** How to start a sign-in. */
export type SignInOptions = {
  /** The app's name, shown to the user when the app is first registered. */
  readonly appName: string
  /**
   * The loopback port the caller will receive the redirect on. The caller owns receiving it: by
   * listening on the port, or by watching a tab navigate to `pending.redirectURI`.
   */
  readonly port: number
  /**
   * Ask the user to approve the scopes again. Use it only when a signed-in user who did not allow
   * plan usage chooses to enable it, never for an ordinary sign-in.
   */
  readonly reconsent?: boolean | undefined
  /**
   * Ignore the saved registration and register this install again. For signing in to a different
   * account on purpose, or when the issuer no longer accepts the saved client id.
   */
  readonly newRegistration?: boolean | undefined
}

/** A completed sign-in, not saved yet: pass `credentials` to the session's `signIn` to accept it. */
export type CompletedSignIn = {
  readonly credentials: Credentials
  /**
   * The account that last signed in on this install, when it is a different one. The caller
   * decides whether replacing it is what the user meant; it is null for the same account and for
   * a first sign-in.
   */
  readonly switchedFrom: Identity | null
}

const pendingSignInSchema = z.object({
  clientId: z.string().min(1),
  codeVerifier: z.string().min(1),
  nonce: z.string().min(1),
  redirectURI: z.string().min(1),
  state: z.string().min(1),
})

/** Reads back a pending sign-in that was persisted with `JSON.stringify`; null if it is not one. */
export const parsePendingSignIn = (json: string): PendingSignIn | null =>
  parseJSONWith(pendingSignInSchema, json)

/**
 * The redirect URI for a loopback port. Scheme, host and path are fixed by the protocol; the host
 * is the literal 127.0.0.1 and never "localhost".
 */
export const loopbackRedirectURI = (port: number): string =>
  `http://127.0.0.1:${port}${REDIRECT_PATH}`

const ensureHostId = async (store: CredentialStore): Promise<string> => {
  const saved = await store.readHostId()
  if (saved !== null) {
    return saved
  }
  // Random, so it identifies the install without saying anything about the user or the device.
  const hostId = `urn:uuid:${crypto.randomUUID()}`
  await store.writeHostId(hostId)
  return hostId
}

/**
 * Starts a sign-in: builds the authorization URL and the record needed to complete it. The first
 * sign-in on an install asks the issuer to register a client; later ones reuse the saved client id
 * and suggest the saved email. Creates and saves the install's host id if there is none yet.
 */
export const beginSignIn = async (
  deps: { readonly fetch: Fetch; readonly store: CredentialStore },
  options: SignInOptions
): Promise<Result<SignInRequest>> => {
  const { fetch, store } = deps
  const discovery = await fetchDiscovery(fetch)
  if (!discovery.ok) {
    return discovery
  }
  let hostId: string
  let registration: Registration | null
  try {
    hostId = await ensureHostId(store)
    registration = options.newRegistration === true ? null : await store.readRegistration()
  } catch {
    return err(
      failure("unavailable", undefined, "This app could not access its saved sign-in. Try again.")
    )
  }

  const pending: PendingSignIn = {
    clientId: registration?.clientId ?? DYNAMIC_CLIENT_ID,
    codeVerifier: randomBase64URL(SECRET_BYTES),
    nonce: randomBase64URL(SECRET_BYTES),
    redirectURI: loopbackRedirectURI(options.port),
    state: randomBase64URL(SECRET_BYTES),
  }
  const challenge = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(pending.codeVerifier)
  )

  const url = new URL(discovery.value.authorizationEndpoint)
  const query = url.searchParams
  query.set("client_id", pending.clientId)
  query.set("response_type", "code")
  query.set("redirect_uri", pending.redirectURI)
  query.set("scope", REQUESTED_SCOPES.join(" "))
  query.set("resource", API_BASE_URL)
  query.set("state", pending.state)
  query.set("nonce", pending.nonce)
  query.set("code_challenge_method", "S256")
  query.set("code_challenge", encodeBase64URL(new Uint8Array(challenge)))
  query.set("ext_agent_host_id", hostId)
  if (registration === null) {
    query.set("agent_name_hint", options.appName)
  }
  const email = registration?.identity?.email ?? null
  if (email !== null) {
    query.set("login_hint", email)
  }
  if (options.reconsent === true) {
    query.set("prompt", "consent")
  }
  return ok({ pending, url: url.href })
}

/** What a valid callback carries. */
export type Callback = {
  readonly code: string
  /** The issued client id to exchange the code with. Never the dynamic placeholder. */
  readonly clientId: string
  /** The scopes the callback listed, or null when it listed none. */
  readonly scopes: readonly string[] | null
}

// Parses a callback URL when it points at the redirect URI, and returns null when it does not.
// Both sides are parsed before they are compared, because a parsed URL drops a default port: the
// redirect URI says ":80" and the browser's address for the same place does not.
const callbackTo = (redirectURI: string, callbackURL: string): URL | null => {
  if (!URL.canParse(redirectURI) || !URL.canParse(callbackURL)) {
    return null
  }
  const expected = new URL(redirectURI)
  const url = new URL(callbackURL)
  if (
    expected.protocol !== "http:" ||
    expected.hostname !== "127.0.0.1" ||
    expected.pathname !== REDIRECT_PATH ||
    expected.href !== expected.origin + REDIRECT_PATH
  ) {
    return null
  }
  return url.origin === expected.origin &&
    url.pathname === expected.pathname &&
    !url.username &&
    !url.password &&
    !url.href.includes("#")
    ? url
    : null
}

const only = (query: URLSearchParams, name: string): string | null => {
  const values = query.getAll(name)
  const [value] = values
  return values.length === 1 && value !== undefined && value !== "" ? value : null
}

/**
 * Validates the URL the browser was redirected to against the pending sign-in. In order: the URL
 * must be the pending redirect URI, `state` must match, `iss` must be the issuer when present,
 * the issuer must not report an error (a
 * user who declines is `access-denied`), there must be exactly one `code`, and the client id must
 * be an issued one that agrees with the one the request used.
 */
export const parseCallback = (callbackURL: string, pending: PendingSignIn): Result<Callback> => {
  const url = callbackTo(pending.redirectURI, callbackURL)
  if (url === null) {
    return err(
      signInFailure("callback-mismatch", "The sign-in did not return to this app. Try again.")
    )
  }
  const query = url.searchParams
  // Checked first: nothing else in a callback can be believed until it is tied to this attempt.
  if (only(query, "state") !== pending.state) {
    return err(
      signInFailure("state-mismatch", "The sign-in response did not match this attempt. Try again.")
    )
  }
  // The issuer names itself in the callback; a response from anyone else is not for this client.
  if (query.has("iss") && only(query, "iss") !== ISSUER) {
    return err(
      signInFailure("issuer-mismatch", "The sign-in response did not come from ChatGPT. Try again.")
    )
  }
  const problem = query.get("error")
  if (problem === "access_denied") {
    return err(failure("access-denied", { code: problem, requestId: null, status: null }))
  }
  if (problem !== null) {
    const secrets = [
      pending.codeVerifier,
      pending.nonce,
      pending.state,
      ...query.getAll("code"),
      ...query.getAll("access_token"),
      ...query.getAll("id_token"),
      ...query.getAll("refresh_token"),
    ]
    const safe = (text: string): boolean =>
      !secrets.some((secret) => secret !== "" && text.includes(secret))
    const said = query.get("error_description") ?? problem
    return err(
      signInFailure(
        "authorization-error",
        safe(said) ? `ChatGPT sign-in failed: ${said}` : "ChatGPT could not complete the sign-in.",
        {
          code: safe(problem) ? problem : null,
          requestId: null,
          status: null,
        }
      )
    )
  }
  const code = only(query, "code")
  if (code === null) {
    return err(
      signInFailure("missing-code", "The sign-in response was incomplete. Try signing in again.")
    )
  }

  const wasRegistering = pending.clientId === DYNAMIC_CLIENT_ID
  const returned = only(query, "client_id")
  // A callback for a saved client id may leave the id out; a new registration must return one.
  const clientId = returned ?? (wasRegistering || query.has("client_id") ? null : pending.clientId)
  if (clientId === null || clientId === DYNAMIC_CLIENT_ID) {
    return err(
      signInFailure(
        "missing-client-id",
        "ChatGPT did not finish registering this app. Try signing in again."
      )
    )
  }
  if (!wasRegistering && clientId !== pending.clientId) {
    return err(
      signInFailure(
        "client-id-mismatch",
        "The sign-in response was for a different app registration. Try signing in again."
      )
    )
  }
  if (query.getAll("scope").length > 1) {
    return err(
      signInFailure(
        "authorization-error",
        "ChatGPT returned conflicting sign-in scopes. Try again."
      )
    )
  }
  const scope = query.get("scope")
  return ok({
    clientId,
    code,
    scopes: scope === null ? null : scope.split(" ").filter((name) => name !== ""),
  })
}

/**
 * Completes a sign-in from the callback URL: validates the callback, exchanges the code and
 * verifies the ID token. The issued client id is saved to the store before the exchange, so a
 * failed exchange does not make the next attempt register a second client. The credentials are
 * returned and not saved; pass them to the session's `signIn`, after checking `switchedFrom`.
 * `deps.now` must return epoch milliseconds.
 */
export const completeSignIn = async (
  deps: { readonly fetch: Fetch; readonly now: Clock; readonly store: CredentialStore },
  attempt: { readonly callbackURL: string; readonly pending: PendingSignIn }
): Promise<Result<CompletedSignIn>> => {
  const { fetch, now, store } = deps
  const { pending } = attempt
  const callback = parseCallback(attempt.callbackURL, pending)
  if (!callback.ok) {
    return callback
  }
  const { clientId, code } = callback.value
  let registration: Registration | null
  try {
    registration = await store.readRegistration()
    if (registration?.clientId !== clientId) {
      await store.writeRegistration({ clientId, identity: registration?.identity ?? null })
    }
  } catch {
    return err(
      failure("unavailable", undefined, "This app could not access its saved sign-in. Try again.")
    )
  }

  const discovery = await fetchDiscovery(fetch)
  if (!discovery.ok) {
    return discovery
  }
  const tokens = await exchangeCode(fetch, discovery.value.tokenEndpoint, {
    clientId,
    code,
    codeVerifier: pending.codeVerifier,
    redirectURI: pending.redirectURI,
  })
  if (!tokens.ok) {
    return tokens
  }
  const receivedAt = now()
  const { idToken } = tokens.value
  // From here on the code is spent. A failure discards tokens the issuer has already issued, so
  // they are revoked on the way out, in one attempt whose outcome changes nothing.
  const revokeIssued = async (): Promise<void> => {
    const { revocationEndpoint } = discovery.value
    if (tokens.value.refreshToken !== null && revocationEndpoint !== null) {
      await revokeRefreshToken(fetch, revocationEndpoint, {
        clientId,
        refreshToken: tokens.value.refreshToken,
      })
    }
  }
  if (idToken === null) {
    await revokeIssued()
    return err(
      signInFailure(
        "invalid-token-response",
        "ChatGPT's sign-in response was incomplete. Try signing in again."
      )
    )
  }
  const identity = await verifyIdToken(
    { fetch, now },
    { clientId, idToken, jwksURI: discovery.value.jwksURI, nonce: pending.nonce }
  )
  if (!identity.ok) {
    await revokeIssued()
    // A token that failed verification says so itself. Otherwise the issuer's keys could not be
    // fetched: that failure passes, but this attempt cannot be repeated with a spent code.
    return identity.error.kind === "sign-in-failed"
      ? identity
      : err({
          ...identity.error,
          message: "ChatGPT could not be reached to verify the sign-in. Start sign-in again.",
          retryable: false,
        })
  }

  const previous = registration?.identity ?? null
  return ok({
    credentials: {
      accessToken: tokens.value.accessToken,
      clientId,
      earliestRefreshAt: tokens.value.earliestRefreshAt,
      expiresAt: receivedAt + tokens.value.expiresIn * 1000,
      identity: identity.value,
      refreshToken: tokens.value.refreshToken,
      // Granted scopes are never assumed: when neither the token response nor the callback lists
      // them, the session is treated as unable to call models.
      scopes: tokens.value.scopes ?? callback.value.scopes ?? [],
    },
    switchedFrom: previous !== null && previous.sub !== identity.value.sub ? previous : null,
  })
}
