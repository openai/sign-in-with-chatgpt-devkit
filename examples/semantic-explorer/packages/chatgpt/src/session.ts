import { permitsModelCalls } from "./credential-store.ts"
import type { CredentialStore, Credentials, Identity } from "./credential-store.ts"
import { fetchDiscovery } from "./discovery.ts"
import type { Discovery } from "./discovery.ts"
import { failure } from "./errors.ts"
import type { ChatGPTError } from "./errors.ts"
import { verifyIdToken } from "./id-token.ts"
import { createInProcessLock } from "./platform.ts"
import type { Clock, Fetch, Lock } from "./platform.ts"
import { err, ok } from "./result.ts"
import type { Result } from "./result.ts"
import { refreshTokens, revokeRefreshToken } from "./token-endpoint.ts"
import type { TokenSet } from "./token-endpoint.ts"

const LOCK_NAME = "semantic-explorer.chatgpt.credentials"

/**
 * The lock the session changes stored credentials under. A task queued on it after `signOut` has
 * been called runs once the credentials are gone, without waiting for the revocation.
 */
export const CREDENTIAL_LOCK = LOCK_NAME

// An access token this close to expiry is refreshed before it is handed out, so that a request
// started with it does not expire on the way.
const REFRESH_MARGIN_MS = 60_000

// Sessions that are not given a lock share this one, so two of them in one context still take
// turns.
const inProcessLock = createInProcessLock()

// How long to wait before each further attempt to revoke a refresh token at sign-out, when the
// issuer could not be reached or was briefly unavailable.
const REVOCATION_BACKOFF_MS = [200, 400] as const

// A null credential set means the issuer refused the token that the store still holds.
type Latest = { readonly credentials: Credentials | null; readonly storeHolds: string | null }

// Sessions sharing this store in one context also share rotations and removals awaiting persistence.
const heldByStore = new WeakMap<CredentialStore, Latest>()

const pause = (milliseconds: number): Promise<null> => {
  const { promise, resolve } = Promise.withResolvers<null>()
  setTimeout(() => {
    resolve(null)
  }, milliseconds)
  return promise
}

/** Whether someone is signed in, and what the sign-in allows. Reading it never refreshes. */
export type SessionStatus =
  | { readonly signedIn: false }
  | {
      readonly signedIn: true
      readonly identity: Identity
      /**
       * False when the user signed in without allowing plan usage. Model calls will be refused;
       * offer a sign-in with `reconsent` instead of making them.
       */
      readonly canCallModels: boolean
    }

/** How a sign-out went. The local credentials are gone in every case. */
export type SignOutOutcome = {
  /** True when the issuer confirmed that the refresh token is revoked. */
  readonly revoked: boolean
  /**
   * Why revocation was not confirmed, or null when it was confirmed or there was nothing to
   * revoke. When set, tell the user they can also disconnect the app in ChatGPT's settings.
   */
  readonly error: ChatGPTError | null
}

/** A signed-in (or signed-out) ChatGPT account, backed by a credential store. */
export type Session = {
  /**
   * Resolves an access token that is valid for at least a minute, refreshing first when needed.
   * Concurrent calls, in this context or another one sharing the store and lock, cause at most one
   * refresh. The error is `signed-out` when there are no credentials or the refresh token is dead
   * (the stored credentials are then cleared), and a retryable error when the refresh could not
   * be attempted, in which case the credentials are kept.
   *
   * It never rejects because of the store. Storage that cannot be read is a retryable
   * `unavailable` error. Storage that cannot be written after a refresh does not lose the new
   * tokens: this session keeps them in memory, goes on handing out the access token, and saves
   * them when a later call finds storage working again. Other contexts cannot see tokens held
   * this way, and they are lost if this context ends first.
   */
  readonly accessToken: () => Promise<Result<string>>
  /** Reports signed out when the store cannot be read, as well as when nobody is signed in. */
  readonly status: () => Promise<SessionStatus>
  /**
   * Saves the credentials of a completed sign-in and remembers the account for the next one. A
   * session they replace is not revoked. Rejects if the store cannot save them.
   */
  readonly signIn: (credentials: Credentials) => Promise<void>
  /**
   * Clears the stored credentials, then revokes the refresh token, trying again a couple of times
   * within a second when the issuer cannot be reached. The host id and the app's registration are
   * kept for the next sign-in. Rejects only if the store cannot be cleared.
   */
  readonly signOut: () => Promise<SignOutOutcome>
}

/** What a session runs on. Everything environment-specific is passed in here. */
export type SessionDeps = {
  readonly store: CredentialStore
  readonly fetch: Fetch
  /** Must return epoch milliseconds, such as `Date.now`. */
  readonly now: Clock
  /**
   * Must exclude every context that shares `store`. Defaults to a lock that only covers this
   * JavaScript context, which is wrong for an extension: pass one built on Web Locks there.
   */
  readonly lock?: Lock | undefined
}

/**
 * Creates a session with the caller’s required remaining access-token lifetime.
 * @internal
 */
export const createSessionWithMinimumLifetime = (
  deps: SessionDeps,
  minimumLifetimeMs: number
): Session & { readonly isPersisted: () => boolean } => {
  const { fetch, now, store } = deps
  const lock = deps.lock ?? inProcessLock
  let discovery: Promise<Result<Discovery>> | null = null

  // The endpoints do not change while a context lives, so a successful lookup is kept.
  const discover = async (): Promise<Result<Discovery>> => {
    discovery ??= fetchDiscovery(fetch)
    const found = await discovery
    if (!found.ok) {
      discovery = null
    }
    return found
  }

  const isFresh = (credentials: Credentials): boolean =>
    credentials.expiresAt - now() > minimumLifetimeMs

  const readStored = async (): Promise<Result<Credentials | null>> => {
    try {
      return ok(await store.readCredentials())
    } catch {
      return err(
        failure("unavailable", undefined, "This app could not read its saved sign-in. Try again.")
      )
    }
  }

  // Saves a token set the issuer has already issued. If the store refuses, the set is held in
  // memory instead of being lost, because the refresh token it replaced can never be used again.
  const save = async (credentials: Credentials, storeHolds: string | null): Promise<void> => {
    try {
      await store.writeCredentials(credentials)
      heldByStore.delete(store)
    } catch {
      heldByStore.set(store, { credentials, storeHolds })
    }
  }

  // Remember a terminal rejection when storage cannot clear it. Replaying a dead refresh token
  // is unnecessary and can invalidate other tokens in its family.
  const discard = async (storeHolds: string | null): Promise<void> => {
    try {
      await store.clearCredentials()
      heldByStore.delete(store)
    } catch {
      if (storeHolds !== null) {
        heldByStore.set(store, { credentials: null, storeHolds })
      }
    }
  }

  // Works out the newest credentials, without writing. Held credentials are the newest only
  // while the store still holds the refresh token they replaced; once it holds anything else
  // (someone signed out, or signed in again), they are stale and are dropped, so that a
  // signed-out session is never brought back.
  const findLatest = async (): Promise<Result<Latest>> => {
    const stored = await readStored()
    if (!stored.ok) {
      return stored
    }
    const storeHolds = stored.value?.refreshToken ?? null
    const held = heldByStore.get(store)
    if (held !== undefined && storeHolds === held.storeHolds) {
      return ok(held)
    }
    return ok({ credentials: stored.value, storeHolds })
  }

  // A refresh may return a new ID token. It only updates what is shown about the account, so a
  // token that fails verification, or names another account, is ignored rather than failing a
  // refresh whose tokens are already rotated.
  const refreshedIdentity = async (
    current: Credentials,
    tokens: TokenSet,
    jwksURI: string
  ): Promise<Identity> => {
    if (tokens.idToken === null) {
      return current.identity
    }
    const verified = await verifyIdToken(
      { fetch, now },
      { clientId: current.clientId, idToken: tokens.idToken, jwksURI, nonce: null }
    )
    return verified.ok && verified.value.sub === current.identity.sub
      ? verified.value
      : current.identity
  }

  const refresh = (): Promise<Result<string>> =>
    lock(LOCK_NAME, async () => {
      // Read again under the lock: whoever held it before may have refreshed, signed in or
      // signed out, and a refresh token must never be sent twice.
      const latest = await findLatest()
      if (!latest.ok) {
        return latest
      }
      const { credentials: current, storeHolds } = latest.value
      const pending = heldByStore.get(store)
      if (pending !== undefined && pending.storeHolds !== storeHolds) {
        heldByStore.delete(store)
      }
      if (current === null) {
        if (pending?.credentials === null) {
          await discard(storeHolds)
        }
        return err(failure("signed-out"))
      }
      if (heldByStore.has(store)) {
        await save(current, storeHolds)
      }
      if (isFresh(current)) {
        return ok(current.accessToken)
      }
      if (current.refreshToken === null) {
        await discard(storeHolds)
        return err(failure("signed-out"))
      }
      const endpoints = await discover()
      if (!endpoints.ok) {
        return endpoints
      }
      const refreshed = await refreshTokens(fetch, endpoints.value.tokenEndpoint, {
        clientId: current.clientId,
        refreshToken: current.refreshToken,
      })
      if (!refreshed.ok) {
        if (refreshed.error.kind === "signed-out") {
          await discard(storeHolds)
        }
        return refreshed
      }
      // What the store holds now: the token just spent, unless the store never took it either.
      const superseded = heldByStore.has(store) ? storeHolds : current.refreshToken
      if (!refreshed.value.usable) {
        // The refresh token was rotated but nothing else in the response can be used. Saving the
        // rotation keeps the session alive for the next attempt.
        await save({ ...current, refreshToken: refreshed.value.refreshToken }, superseded)
        return err(refreshed.value.error)
      }
      const { tokens } = refreshed.value
      // The old refresh token is spent now, so the new set is saved before anything else can
      // fail. Everything that changes is replaced together.
      const renewed: Credentials = {
        ...current,
        accessToken: tokens.accessToken,
        earliestRefreshAt: tokens.earliestRefreshAt,
        expiresAt: now() + tokens.expiresIn * 1000,
        refreshToken: tokens.refreshToken ?? current.refreshToken,
        scopes: tokens.scopes ?? current.scopes,
      }
      await save(renewed, superseded)
      const identity = await refreshedIdentity(current, tokens, endpoints.value.jwksURI)
      if (identity !== current.identity) {
        await save(
          { ...renewed, identity },
          heldByStore.has(store) ? superseded : renewed.refreshToken
        )
      }
      return isFresh(renewed)
        ? ok(renewed.accessToken)
        : err(failure("unavailable", undefined, "The renewed sign-in expires too soon. Try again."))
    })

  const revokeOnce = async (credentials: Credentials, refreshToken: string) => {
    const endpoints = await discover()
    if (!endpoints.ok) {
      return endpoints
    }
    const { revocationEndpoint } = endpoints.value
    return revocationEndpoint === null
      ? err(failure("invalid-response"))
      : revokeRefreshToken(fetch, revocationEndpoint, {
          clientId: credentials.clientId,
          refreshToken,
        })
  }

  // Revokes a refresh token that has already left the store, so the only copy is the one passed
  // in. A failure that can pass is tried again after each wait in `backoff`.
  const revoke = async (
    credentials: Credentials,
    refreshToken: string,
    backoff: readonly number[]
  ): Promise<Result<null>> => {
    const attempt = await revokeOnce(credentials, refreshToken)
    const [wait, ...later] = backoff
    if (attempt.ok || !attempt.error.retryable || wait === undefined) {
      return attempt
    }
    await pause(wait)
    return revoke(credentials, refreshToken, later)
  }

  return {
    accessToken: async () => {
      if (heldByStore.has(store)) {
        return refresh()
      }
      const stored = await readStored()
      if (!stored.ok) {
        return stored
      }
      if (stored.value === null) {
        return err(failure("signed-out"))
      }
      return isFresh(stored.value) ? ok(stored.value.accessToken) : refresh()
    },
    isPersisted: () => !heldByStore.has(store),
    signIn: (credentials) =>
      lock(LOCK_NAME, async () => {
        // The refresh token this replaces is deliberately not revoked: an issuer may end the
        // whole grant when one of its refresh tokens is revoked, and a new sign-in with the same
        // client can belong to that grant. The old token expires on its own.
        await store.writeCredentials(credentials)
        // Only now: if the store had refused, a token set held from a refresh must survive.
        heldByStore.delete(store)
        await store.writeRegistration({
          clientId: credentials.clientId,
          identity: credentials.identity,
        })
      }),
    signOut: async () => {
      // Cleared under the lock so that a refresh in flight elsewhere cannot write tokens back
      // afterwards; it finishes first, and its new refresh token is the one revoked below.
      const latest = await lock(LOCK_NAME, async () => {
        const current = await findLatest()
        await store.clearCredentials()
        heldByStore.delete(store)
        return current
      })
      if (!latest.ok) {
        return { error: latest.error, revoked: false }
      }
      const { credentials } = latest.value
      const refreshToken = credentials?.refreshToken ?? null
      if (credentials === null || refreshToken === null) {
        return { error: null, revoked: false }
      }
      const revoked = await revoke(credentials, refreshToken, REVOCATION_BACKOFF_MS)
      return revoked.ok ? { error: null, revoked: true } : { error: revoked.error, revoked: false }
    },
    status: async () => {
      const latest = await findLatest()
      const credentials = latest.ok ? latest.value.credentials : null
      return credentials === null
        ? { signedIn: false }
        : {
            canCallModels: permitsModelCalls(credentials.scopes),
            identity: credentials.identity,
            signedIn: true,
          }
    },
  }
}

/** Creates a session over a credential store. Creating it does no I/O. */
export const createSession = (deps: SessionDeps): Session =>
  createSessionWithMinimumLifetime(deps, REFRESH_MARGIN_MS)
