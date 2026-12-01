import { describe, expect, test } from "bun:test"

import { createMemoryCredentialStore } from "./credential-store.ts"
import type { Credentials, CredentialStore, Identity } from "./credential-store.ts"
import { ISSUER } from "./endpoints.ts"
import { createInProcessLock } from "./platform.ts"
import type { Lock } from "./platform.ts"
import { createSession } from "./session.ts"
import {
  createFakeFetch,
  createFakeService,
  createSigningKey,
  errorOf,
  FAKE_DISCOVERY,
  FAKE_ENDPOINTS,
  jsonResponse,
  valueOf,
} from "./testing.ts"
import type { FakeFetch, TestClaims } from "./testing.ts"

const NOW_MS = 1_800_000_000_000
const HOST_ID = "urn:uuid:0b0f6a2e-58a5-4d0c-9a53-0c1f0e3d1a11"
const ZOE: Identity = { email: "zoe@example.com", name: "Zoë Example", sub: "user-1" }
const REGISTRATION = { clientId: "oaiapp_test", identity: ZOE }

const FRESH: Credentials = {
  accessToken: "access-1",
  clientId: "oaiapp_test",
  earliestRefreshAt: null,
  expiresAt: NOW_MS + 3_600_000,
  identity: ZOE,
  refreshToken: "refresh-1",
  scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"],
}
const EXPIRING: Credentials = { ...FRESH, expiresAt: NOW_MS + 59_000 }

const key = await createSigningKey("key-1")

const ROTATED: TestClaims = {
  access_token: "access-2",
  expires_in: 3600,
  refresh_token: "refresh-2",
  token_type: "Bearer",
}

type TokenHandler = (form: URLSearchParams) => Response | Promise<Response>

const rotate: TokenHandler = () => jsonResponse(ROTATED)

const seededStore = async (credentials: Credentials | null): Promise<CredentialStore> => {
  const store = createMemoryCredentialStore()
  await store.writeHostId(HOST_ID)
  await store.writeRegistration(REGISTRATION)
  if (credentials !== null) {
    await store.writeCredentials(credentials)
  }
  return store
}

const createService = (token: TokenHandler, revoke: TokenHandler = () => new Response(null)) =>
  createFakeService(key, (request) => {
    if (request.url === FAKE_ENDPOINTS.token) {
      return token(new URLSearchParams(request.body))
    }
    if (request.url === FAKE_ENDPOINTS.revocation) {
      return revoke(new URLSearchParams(request.body))
    }
    return jsonResponse({}, 404)
  })

const sentTo = (service: FakeFetch, url: string) =>
  service.requests.flatMap((request) =>
    request.url === url ? [Object.fromEntries(new URLSearchParams(request.body))] : []
  )

const start = async (
  credentials: Credentials | null,
  token: TokenHandler = rotate,
  revoke?: TokenHandler
) => {
  const store = await seededStore(credentials)
  const service = createService(token, revoke)
  const session = createSession({
    fetch: service.fetch,
    lock: createInProcessLock(),
    now: () => NOW_MS,
    store,
  })
  return { service, session, store }
}

describe("session.accessToken", () => {
  test("returns a fresh token without any request", async () => {
    const { service, session } = await start(FRESH)

    expect(valueOf(await session.accessToken())).toBe("access-1")
    expect(service.requests).toHaveLength(0)
  })

  test("does not refresh a token that has just over a minute left", async () => {
    const { service, session } = await start({ ...FRESH, expiresAt: NOW_MS + 61_000 })

    expect(valueOf(await session.accessToken())).toBe("access-1")
    expect(service.requests).toHaveLength(0)
  })

  test("refreshes a token near expiry and saves the rotated set together", async () => {
    const { service, session, store } = await start(EXPIRING)

    expect(valueOf(await session.accessToken())).toBe("access-2")
    expect(sentTo(service, FAKE_ENDPOINTS.token)).toEqual([
      {
        client_id: "oaiapp_test",
        grant_type: "refresh_token",
        refresh_token: "refresh-1",
        resource: "https://api.openai.com/v1",
      },
    ])
    expect(await store.readCredentials()).toEqual({
      ...FRESH,
      accessToken: "access-2",
      expiresAt: NOW_MS + 3_600_000,
      refreshToken: "refresh-2",
    })
  })

  test("saves a rotation even when the replacement access token will expire too soon", async () => {
    const { session, store } = await start(EXPIRING, () =>
      jsonResponse({ ...ROTATED, expires_in: 10 })
    )

    expect(errorOf(await session.accessToken()).kind).toBe("unavailable")
    expect(await store.readCredentials()).toMatchObject({ refreshToken: "refresh-2" })
  })

  test("sends one refresh for two concurrent calls", async () => {
    const { service, session } = await start(EXPIRING)

    const tokens = await Promise.all([session.accessToken(), session.accessToken()])

    expect(tokens.map(valueOf)).toEqual(["access-2", "access-2"])
    expect(sentTo(service, FAKE_ENDPOINTS.token)).toHaveLength(1)
  })

  test("a second session on the same store and lock uses the first one's refresh", async () => {
    const store = await seededStore(EXPIRING)
    const lock: Lock = createInProcessLock()
    const first = createService(rotate)
    const second = createService(() => jsonResponse({ error: "refresh_token_reused" }, 400))
    const sessions = [first, second].map((service) =>
      createSession({ fetch: service.fetch, lock, now: () => NOW_MS, store })
    )

    const tokens = await Promise.all(sessions.map((session) => session.accessToken()))

    expect(tokens.map(valueOf)).toEqual(["access-2", "access-2"])
    expect(sentTo(first, FAKE_ENDPOINTS.token)).toHaveLength(1)
    expect(second.requests).toHaveLength(0)
  })

  test("shares a renewal even when the issuer extends the same access token", async () => {
    const { service, session } = await start(EXPIRING, () =>
      jsonResponse({ ...ROTATED, access_token: EXPIRING.accessToken })
    )

    await Promise.all([session.accessToken(), session.accessToken()])
    expect(sentTo(service, FAKE_ENDPOINTS.token)).toHaveLength(1)
  })

  test("keeps the previous refresh token and scopes when the response omits them", async () => {
    const { session, store } = await start(EXPIRING, () =>
      jsonResponse({ access_token: "access-2", expires_in: 1800, token_type: "bearer" })
    )

    expect(valueOf(await session.accessToken())).toBe("access-2")
    expect(await store.readCredentials()).toMatchObject({
      expiresAt: NOW_MS + 1_800_000,
      refreshToken: "refresh-1",
      scopes: FRESH.scopes,
    })
  })

  test("adopts the scopes a refresh reports", async () => {
    const { session } = await start(EXPIRING, () =>
      jsonResponse({ ...ROTATED, scope: "openid offline_access" })
    )
    await session.accessToken()

    expect(await session.status()).toEqual({ canCallModels: false, identity: ZOE, signedIn: true })
  })

  test("reports signed-out when there are no credentials", async () => {
    const { service, session } = await start(null)

    expect(errorOf(await session.accessToken()).kind).toBe("signed-out")
    expect(service.requests).toHaveLength(0)
  })

  test("signs out when the token expires and there is no refresh token", async () => {
    const { service, session, store } = await start({ ...EXPIRING, refreshToken: null })

    expect(errorOf(await session.accessToken()).kind).toBe("signed-out")
    expect(await store.readCredentials()).toBeNull()
    expect(sentTo(service, FAKE_ENDPOINTS.token)).toHaveLength(0)
  })
})

const TERMINAL_CODES = [
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]

const refreshFailingWith = async (respond: TokenHandler) => {
  const { session, store } = await start(EXPIRING, respond)
  const error = errorOf(await session.accessToken())
  return { credentials: await store.readCredentials(), error, store }
}

describe("session refresh failures", () => {
  test("a terminal error clears the tokens but keeps the host id and registration", async () => {
    const outcomes = await Promise.all(
      TERMINAL_CODES.flatMap((code) => [
        refreshFailingWith(() => jsonResponse({ error: code, error_description: "dead" }, 400)),
        refreshFailingWith(() => jsonResponse({ error: { code, message: "dead" } }, 401)),
      ])
    )

    expect(outcomes.map(({ error }) => error.kind)).toEqual(outcomes.map(() => "signed-out"))
    expect(outcomes.map(({ credentials }) => credentials)).toEqual(outcomes.map(() => null))
    const [first] = outcomes
    expect(await first?.store.readHostId()).toBe(HOST_ID)
    expect(await first?.store.readRegistration()).toEqual(REGISTRATION)
    expect(first?.error).toMatchObject({ code: "invalid_grant", retryable: false, status: 400 })
  })

  test("a server error keeps the credentials and is retryable", async () => {
    const { credentials, error } = await refreshFailingWith(
      () => new Response("bad gateway", { status: 502 })
    )

    expect(error).toMatchObject({ kind: "unavailable", retryable: true })
    expect(credentials).toEqual(EXPIRING)
  })

  test("a network failure keeps the credentials and is retryable", async () => {
    const { credentials, error } = await refreshFailingWith(() =>
      Promise.reject(new TypeError("offline"))
    )

    expect(error).toMatchObject({ kind: "network", retryable: true })
    expect(credentials).toEqual(EXPIRING)
  })

  test("an unknown client error keeps the credentials and the registration", async () => {
    const { credentials, error, store } = await refreshFailingWith(() =>
      jsonResponse({ error: "invalid_client" }, 401)
    )

    expect(error).toMatchObject({ code: "invalid_client", kind: "api", retryable: false })
    expect(credentials).toEqual(EXPIRING)
    expect(await store.readRegistration()).toEqual(REGISTRATION)
  })

  test("an unreadable success response keeps the credentials", async () => {
    const { credentials, error } = await refreshFailingWith(() => jsonResponse({ ok: true }))

    expect(error.kind).toBe("invalid-response")
    expect(credentials).toEqual(EXPIRING)
  })

  test("never sends the refresh token to an endpoint outside the issuer", async () => {
    const store = await seededStore(EXPIRING)
    const { fetch, requests } = createFakeFetch(() =>
      jsonResponse({ ...FAKE_DISCOVERY, token_endpoint: "https://evil.example/token" })
    )
    const session = createSession({ fetch, now: () => NOW_MS, store })

    expect(errorOf(await session.accessToken()).kind).toBe("invalid-response")
    expect(requests.map((request) => request.url)).toEqual([
      `${ISSUER}/.well-known/openid-configuration`,
    ])
    expect(await store.readCredentials()).toEqual(EXPIRING)
  })
})

const idClaims = (overrides: TestClaims = {}): TestClaims => ({
  aud: "oaiapp_test",
  email: "zoe@new.example.com",
  exp: NOW_MS / 1000 + 3600,
  iat: NOW_MS / 1000,
  iss: ISSUER,
  name: "Zoë Renamed",
  sub: "user-1",
  ...overrides,
})

const identityAfterRefreshWith = async (idToken: string) => {
  const { session, store } = await start(EXPIRING, () =>
    jsonResponse({ ...ROTATED, id_token: idToken })
  )
  const token = valueOf(await session.accessToken())
  const saved = await store.readCredentials()
  return { identity: saved?.identity, refreshToken: saved?.refreshToken, token }
}

describe("session refresh with an ID token", () => {
  test("updates the identity from a verified token for the same account", async () => {
    expect(await identityAfterRefreshWith(await key.sign(idClaims()))).toEqual({
      identity: { email: "zoe@new.example.com", name: "Zoë Renamed", sub: "user-1" },
      refreshToken: "refresh-2",
      token: "access-2",
    })
  })

  test("keeps the rotated tokens and the old identity when the token is not trustworthy", async () => {
    const stranger = await createSigningKey("key-1")
    const kept = { identity: ZOE, refreshToken: "refresh-2", token: "access-2" }

    expect(await identityAfterRefreshWith(await stranger.sign(idClaims()))).toEqual(kept)
    expect(await identityAfterRefreshWith(await key.sign(idClaims({ sub: "user-2" })))).toEqual(
      kept
    )
    expect(await identityAfterRefreshWith("garbage")).toEqual(kept)
  })
})

describe("session.status and session.signIn", () => {
  test("reports signed out, signed in, and signed in without plan usage", async () => {
    const signedOut = await start(null)
    const signedIn = await start(FRESH)
    const identityOnly = await start({ ...FRESH, scopes: ["openid", "profile", "email"] })

    expect(await signedOut.session.status()).toEqual({ signedIn: false })
    expect(await signedIn.session.status()).toEqual({
      canCallModels: true,
      identity: ZOE,
      signedIn: true,
    })
    expect(await identityOnly.session.status()).toEqual({
      canCallModels: false,
      identity: ZOE,
      signedIn: true,
    })
  })

  test("signIn saves the credentials and remembers the account", async () => {
    const store = createMemoryCredentialStore()
    const session = createSession({
      fetch: createService(rotate).fetch,
      now: () => NOW_MS,
      store,
    })
    await session.signIn(FRESH)

    expect(await store.readCredentials()).toEqual(FRESH)
    expect(await store.readRegistration()).toEqual(REGISTRATION)
    expect(valueOf(await session.accessToken())).toBe("access-1")
  })
})

describe("session.signOut", () => {
  test("revokes the refresh token and clears the credentials only", async () => {
    const { service, session, store } = await start(FRESH)

    expect(await session.signOut()).toEqual({ error: null, revoked: true })
    expect(sentTo(service, FAKE_ENDPOINTS.revocation)).toEqual([
      { client_id: "oaiapp_test", token: "refresh-1", token_type_hint: "refresh_token" },
    ])
    expect(await store.readCredentials()).toBeNull()
    expect(await store.readHostId()).toBe(HOST_ID)
    expect(await store.readRegistration()).toEqual(REGISTRATION)
    expect(await session.status()).toEqual({ signedIn: false })
  })

  test("clears the credentials even when revocation fails, and says so", async () => {
    const { session, store } = await start(
      FRESH,
      rotate,
      () => new Response("unavailable", { status: 503 })
    )
    const outcome = await session.signOut()

    expect(outcome.revoked).toBe(false)
    expect(outcome.error).toMatchObject({ kind: "unavailable", retryable: true })
    expect(await store.readCredentials()).toBeNull()
  })

  test("does nothing when already signed out", async () => {
    const { service, session } = await start(null)

    expect(await session.signOut()).toEqual({ error: null, revoked: false })
    expect(service.requests).toHaveLength(0)
  })

  test("a refresh that was waiting for the lock cannot bring the tokens back", async () => {
    const { service, session, store } = await start(EXPIRING)

    const [signedOut, token] = await Promise.all([session.signOut(), session.accessToken()])

    expect(signedOut.revoked).toBe(true)
    expect(errorOf(token).kind).toBe("signed-out")
    expect(sentTo(service, FAKE_ENDPOINTS.token)).toHaveLength(0)
    expect(await store.readCredentials()).toBeNull()
  })
})

// Regression tests for the review of the session.

// Rotates like the issuer does: refresh-N buys access-(N+1) and refresh-(N+1).
const rotateInSequence: TokenHandler = (form) => {
  const next = Number(form.get("refresh_token")?.split("-")[1]) + 1
  return jsonResponse({
    ...ROTATED,
    access_token: `access-${next}`,
    refresh_token: `refresh-${next}`,
  })
}

// A session over storage that can be made to fail, the way storage does when it is full or
// locked, with a clock the test can move.
const startOnFlakyStore = async (credentials: Credentials) => {
  const inner = await seededStore(credentials)
  const faults = { reads: false, writes: false }
  const clock = { now: NOW_MS }
  const store: CredentialStore = {
    ...inner,
    readCredentials: () =>
      faults.reads ? Promise.reject(new Error("storage unavailable")) : inner.readCredentials(),
    writeCredentials: (next) =>
      faults.writes
        ? Promise.reject(new Error("QUOTA_BYTES quota exceeded"))
        : inner.writeCredentials(next),
  }
  const service = createService(rotateInSequence)
  const session = createSession({
    fetch: service.fetch,
    lock: createInProcessLock(),
    now: () => clock.now,
    store,
  })
  const refreshTokensSent = () =>
    sentTo(service, FAKE_ENDPOINTS.token).map((form) => form.refresh_token)
  return { clock, faults, inner, refreshTokensSent, service, session, store }
}

describe("session over storage that fails", () => {
  test("keeps a rotated token set it could not save, and saves it once storage works", async () => {
    const { faults, inner, refreshTokensSent, session } = await startOnFlakyStore(EXPIRING)
    faults.writes = true

    expect(valueOf(await session.accessToken())).toBe("access-2")
    expect(valueOf(await session.accessToken())).toBe("access-2")
    expect(refreshTokensSent()).toEqual(["refresh-1"])
    expect(await inner.readCredentials()).toMatchObject({ refreshToken: "refresh-1" })

    faults.writes = false
    expect(valueOf(await session.accessToken())).toBe("access-2")
    expect(await inner.readCredentials()).toMatchObject({
      accessToken: "access-2",
      refreshToken: "refresh-2",
    })
    expect(refreshTokensSent()).toEqual(["refresh-1"])
  })

  test("refreshes with the held token, never the spent one, while storage stays broken", async () => {
    const { clock, faults, refreshTokensSent, session } = await startOnFlakyStore(EXPIRING)
    faults.writes = true
    await session.accessToken()
    clock.now += 3_600_000

    expect(valueOf(await session.accessToken())).toBe("access-3")
    expect(refreshTokensSent()).toEqual(["refresh-1", "refresh-2"])
  })

  test("reports storage that cannot be read as a typed error, not a rejection", async () => {
    const { faults, service, session } = await startOnFlakyStore(FRESH)
    faults.reads = true

    expect(errorOf(await session.accessToken())).toMatchObject({
      kind: "unavailable",
      retryable: true,
      status: null,
    })
    expect(service.requests).toHaveLength(0)
  })

  test("does not bring back a session that was signed out elsewhere while a rotation was held", async () => {
    const { faults, inner, session } = await startOnFlakyStore(EXPIRING)
    faults.writes = true
    await session.accessToken()
    await inner.clearCredentials()
    faults.writes = false

    expect(errorOf(await session.accessToken()).kind).toBe("signed-out")
    expect(await inner.readCredentials()).toBeNull()
  })

  test("a second session over the store adopts a rotation the store initially refused", async () => {
    const { faults, service, session, store, refreshTokensSent } = await startOnFlakyStore(EXPIRING)
    faults.writes = true
    await session.accessToken()
    faults.writes = false
    const other = createSession({ fetch: service.fetch, now: () => NOW_MS, store })

    expect(valueOf(await other.accessToken())).toBe("access-2")
    expect(refreshTokensSent()).toEqual(["refresh-1"])
    expect(await store.readCredentials()).toMatchObject({ refreshToken: "refresh-2" })
  })

  test("a failed read after another context signs out cannot restore held credentials", async () => {
    const { faults, inner, session } = await startOnFlakyStore(EXPIRING)
    faults.writes = true
    await session.accessToken()
    await inner.clearCredentials()
    faults.reads = true
    faults.writes = false

    expect(errorOf(await session.accessToken()).kind).toBe("unavailable")
    expect(await inner.readCredentials()).toBeNull()
  })

  test("never resends a dead refresh token while clearing storage is failing", async () => {
    const inner = await seededStore(EXPIRING)
    let canClear = false
    const store: CredentialStore = {
      ...inner,
      clearCredentials: () =>
        canClear ? inner.clearCredentials() : Promise.reject(new Error("store unavailable")),
    }
    const service = createService(() => jsonResponse({ error: "invalid_grant" }, 400))
    const session = createSession({ fetch: service.fetch, now: () => NOW_MS, store })

    expect(errorOf(await session.accessToken()).kind).toBe("signed-out")
    expect(await session.status()).toEqual({ signedIn: false })
    canClear = true
    expect(errorOf(await session.accessToken()).kind).toBe("signed-out")
    expect(await inner.readCredentials()).toBeNull()
    expect(sentTo(service, FAKE_ENDPOINTS.token)).toHaveLength(1)
  })

  test("reports the revocation failure when clearing an unreadable store", async () => {
    const { faults, inner, session } = await startOnFlakyStore(FRESH)
    faults.reads = true

    expect(await session.signOut()).toMatchObject({
      error: { kind: "unavailable" },
      revoked: false,
    })
    expect(await inner.readCredentials()).toBeNull()
  })

  test("signing out revokes a rotated token that was never saved", async () => {
    const { faults, service, session } = await startOnFlakyStore(EXPIRING)
    faults.writes = true
    await session.accessToken()
    faults.writes = false

    expect(await session.signOut()).toEqual({ error: null, revoked: true })
    expect(sentTo(service, FAKE_ENDPOINTS.revocation).map((form) => form.token)).toEqual([
      "refresh-2",
    ])
    expect(errorOf(await session.accessToken()).kind).toBe("signed-out")
  })
})

const refreshedWith = async (body: TestClaims) => {
  const { session, store } = await start(EXPIRING, () => jsonResponse(body))
  const token = await session.accessToken()
  return { saved: await store.readCredentials(), token }
}

describe("session refresh with an untidy response", () => {
  test("keeps the rotated tokens when a field the refresh does not need is malformed", async () => {
    const outcomes = await Promise.all([
      refreshedWith({ ...ROTATED, scope: ["openid", "offline_access"] }),
      refreshedWith({ ...ROTATED, scope: 1 }),
      refreshedWith({ ...ROTATED, id_token: "" }),
      refreshedWith({ ...ROTATED, earliest_refresh_at: { at: "soon" } }),
    ])

    expect(outcomes.map(({ token }) => (token.ok ? token.value : token.error.kind))).toEqual(
      outcomes.map(() => "access-2")
    )
    expect(outcomes.map(({ saved }) => saved?.refreshToken)).toEqual(
      outcomes.map(() => "refresh-2")
    )
    expect(outcomes.map(({ saved }) => saved?.scopes)).toEqual(outcomes.map(() => FRESH.scopes))
  })

  test("saves a rotated refresh token even when the rest of the response is unusable", async () => {
    const { saved, token } = await refreshedWith({ refresh_token: "refresh-2", token_type: "mac" })

    expect(errorOf(token).kind).toBe("invalid-response")
    expect(saved).toEqual({ ...EXPIRING, refreshToken: "refresh-2" })
  })

  test("treats an issuer whose configuration is blocked as unavailable, not signed out", async () => {
    const outcomes = await Promise.all(
      [401, 403, 500].map(async (status) => {
        const store = await seededStore(EXPIRING)
        const { fetch } = createFakeFetch(() => new Response("blocked", { status }))
        const session = createSession({ fetch, now: () => NOW_MS, store })
        const { kind, retryable } = errorOf(await session.accessToken())
        return { kept: await store.readCredentials(), kind, retryable }
      })
    )

    expect(outcomes).toEqual(
      outcomes.map(() => ({ kept: EXPIRING, kind: "unavailable", retryable: true }))
    )
  })
})

describe("session revocation", () => {
  test("sign-out retries a revocation that fails for a passing reason", async () => {
    let attempts = 0
    const { service, session, store } = await start(FRESH, rotate, () => {
      attempts += 1
      return attempts < 3 ? new Response("unavailable", { status: 503 }) : new Response(null)
    })

    expect(await session.signOut()).toEqual({ error: null, revoked: true })
    expect(sentTo(service, FAKE_ENDPOINTS.revocation)).toHaveLength(3)
    expect(await store.readCredentials()).toBeNull()
  })

  test("sign-out does not retry a revocation the issuer refuses", async () => {
    const { service, session } = await start(FRESH, rotate, () =>
      jsonResponse({ error: "invalid_client" }, 400)
    )
    const outcome = await session.signOut()

    expect(outcome).toMatchObject({ error: { code: "invalid_client" }, revoked: false })
    expect(sentTo(service, FAKE_ENDPOINTS.revocation)).toHaveLength(1)
  })

  test("signing in revokes nothing, even when it replaces another session", async () => {
    const fresh = await start(null)
    const same = await start(FRESH)
    const replacing = await start(FRESH)
    await fresh.session.signIn(FRESH)
    await same.session.signIn({ ...FRESH, accessToken: "access-9" })
    await replacing.session.signIn({ ...FRESH, accessToken: "access-9", refreshToken: "refresh-9" })

    expect(fresh.service.requests).toHaveLength(0)
    expect(same.service.requests).toHaveLength(0)
    expect(replacing.service.requests).toHaveLength(0)
    expect(await replacing.store.readCredentials()).toMatchObject({ refreshToken: "refresh-9" })
  })
})
