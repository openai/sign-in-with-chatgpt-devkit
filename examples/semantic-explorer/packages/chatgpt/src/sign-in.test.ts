import { describe, expect, test } from "bun:test"

import { createMemoryCredentialStore } from "./credential-store.ts"
import type { CredentialStore, Identity } from "./credential-store.ts"
import { ISSUER } from "./endpoints.ts"
import { beginSignIn, completeSignIn, parseCallback, parsePendingSignIn } from "./sign-in.ts"
import type { PendingSignIn } from "./sign-in.ts"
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
import type { TestClaims } from "./testing.ts"

const NOW_MS = 1_800_000_000_000
const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback"
const ALL_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
const ZOE: Identity = { email: "zoe@example.com", name: "Zoë Example", sub: "user-1" }

const key = await createSigningKey("key-1")

const serviceWithoutTokens = () => createFakeService(key, () => jsonResponse({}, 404))

const begin = async (
  store: CredentialStore,
  options: { reconsent?: boolean; newRegistration?: boolean } = {}
) => {
  const started = await beginSignIn(
    { fetch: serviceWithoutTokens().fetch, store },
    { appName: "Semantic Explorer", port: 1455, ...options }
  )
  const { pending, url } = valueOf(started)
  return { pending, query: Object.fromEntries(new URL(url).searchParams), url }
}

describe("beginSignIn", () => {
  test("asks for a new registration on the first sign-in", async () => {
    const store = createMemoryCredentialStore()
    const { pending, query, url } = await begin(store)
    const hostId = await store.readHostId()
    const challenge = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(pending.codeVerifier)
    )

    expect(url.startsWith(`${FAKE_ENDPOINTS.authorization}?`)).toBe(true)
    expect(query).toEqual({
      agent_name_hint: "Semantic Explorer",
      client_id: "dynamic_agent_client",
      code_challenge: Buffer.from(challenge).toString("base64url"),
      code_challenge_method: "S256",
      ext_agent_host_id: hostId ?? "",
      nonce: pending.nonce,
      redirect_uri: REDIRECT_URI,
      resource: "https://api.openai.com/v1",
      response_type: "code",
      scope: ALL_SCOPES,
      state: pending.state,
    })
    expect(hostId).toMatch(
      /^urn:uuid:[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u
    )
    expect(pending).toMatchObject({ clientId: "dynamic_agent_client", redirectURI: REDIRECT_URI })
  })

  test("generates fresh 32-byte secrets for every attempt", async () => {
    const store = createMemoryCredentialStore()
    const first = await begin(store)
    const second = await begin(store)
    const secrets = [first, second].flatMap(({ pending }) => [
      pending.state,
      pending.nonce,
      pending.codeVerifier,
    ])

    expect(new Set(secrets).size).toBe(6)
    expect(secrets.map((secret) => Buffer.from(secret, "base64url").length)).toEqual([
      32, 32, 32, 32, 32, 32,
    ])
    expect(secrets.every((secret) => /^[\w-]{43}$/u.test(secret))).toBe(true)
  })

  test("reuses the saved client, host id and email on a returning sign-in", async () => {
    const store = createMemoryCredentialStore()
    await store.writeHostId("urn:uuid:0b0f6a2e-58a5-4d0c-9a53-0c1f0e3d1a11")
    await store.writeRegistration({ clientId: "oaiapp_saved", identity: ZOE })
    const { pending, query } = await begin(store)

    expect(query).toMatchObject({
      client_id: "oaiapp_saved",
      ext_agent_host_id: "urn:uuid:0b0f6a2e-58a5-4d0c-9a53-0c1f0e3d1a11",
      login_hint: "zoe@example.com",
      scope: ALL_SCOPES,
    })
    expect(Object.keys(query)).not.toContain("agent_name_hint")
    expect(Object.keys(query)).not.toContain("prompt")
    expect(pending.clientId).toBe("oaiapp_saved")
  })

  test("sends no login hint when the registration has never completed a sign-in", async () => {
    const store = createMemoryCredentialStore()
    await store.writeRegistration({ clientId: "oaiapp_saved", identity: null })
    const { query } = await begin(store)

    expect(query.client_id).toBe("oaiapp_saved")
    expect(Object.keys(query)).not.toContain("login_hint")
    expect(Object.keys(query)).not.toContain("agent_name_hint")
  })

  test("asks for consent again only when the caller requests it", async () => {
    const store = createMemoryCredentialStore()
    await store.writeRegistration({ clientId: "oaiapp_saved", identity: ZOE })
    const { query } = await begin(store, { reconsent: true })

    expect(query.prompt).toBe("consent")
    expect(query.client_id).toBe("oaiapp_saved")
  })

  test("registers again when asked to, ignoring the saved registration", async () => {
    const store = createMemoryCredentialStore()
    await store.writeRegistration({ clientId: "oaiapp_saved", identity: ZOE })
    const { query } = await begin(store, { newRegistration: true })

    expect(query.client_id).toBe("dynamic_agent_client")
    expect(query.agent_name_hint).toBe("Semantic Explorer")
    expect(Object.keys(query)).not.toContain("login_hint")
  })

  test("fails without a URL when the issuer's configuration cannot be trusted", async () => {
    const { fetch } = createFakeFetch(() => jsonResponse({ issuer: "https://auth.example.com" }))
    const started = await beginSignIn(
      { fetch, store: createMemoryCredentialStore() },
      { appName: "Semantic Explorer", port: 1455 }
    )

    expect(errorOf(started).kind).toBe("invalid-response")
  })
})

const REGISTERING: PendingSignIn = {
  clientId: "dynamic_agent_client",
  codeVerifier: "verifier-1",
  nonce: "nonce-1",
  redirectURI: REDIRECT_URI,
  state: "state-1",
}
const RETURNING: PendingSignIn = { ...REGISTERING, clientId: "oaiapp_saved" }

const callbackURL = (parameters: readonly (readonly [string, string])[]): string =>
  `${REDIRECT_URI}?${new URLSearchParams(parameters.map(([name, value]) => [name, value]))}`

const rejection = (
  parameters: readonly (readonly [string, string])[],
  pending: PendingSignIn = REGISTERING
) => {
  const error = errorOf(parseCallback(callbackURL(parameters), pending))
  return error.kind === "sign-in-failed" ? error.reason : error.kind
}

const reasonFor = (url: string) => {
  const error = errorOf(parseCallback(url, REGISTERING))
  return error.kind === "sign-in-failed" ? error.reason : error.kind
}

describe("parseCallback", () => {
  test("accepts a new registration's callback", () => {
    const callback = parseCallback(
      callbackURL([
        ["code", "code-1"],
        ["scope", "openid chatgpt.tokens.use.direct"],
        ["state", "state-1"],
        ["client_id", "oaiapp_new"],
      ]),
      REGISTERING
    )

    expect(valueOf(callback)).toEqual({
      clientId: "oaiapp_new",
      code: "code-1",
      scopes: ["openid", "chatgpt.tokens.use.direct"],
    })
  })

  test("accepts the issuer's own name in the callback and rejects any other", () => {
    const rest = [
      ["code", "code-1"],
      ["scope", "openid email"],
      ["state", "state-1"],
      ["client_id", "oaiapp_new"],
    ] as const

    expect(
      valueOf(
        parseCallback(callbackURL([...rest, ["iss", "https://auth.openai.com"]]), REGISTERING)
      )
    ).toMatchObject({ clientId: "oaiapp_new", code: "code-1" })
    expect(rejection([...rest, ["iss", "https://auth.example.com"]])).toBe("issuer-mismatch")
    expect(
      rejection([...rest, ["iss", "https://auth.openai.com"], ["iss", "https://auth.example.com"]])
    ).toBe("issuer-mismatch")
  })

  test("accepts a returning sign-in's callback with or without the client id", () => {
    const withId = callbackURL([
      ["code", "code-1"],
      ["state", "state-1"],
      ["client_id", "oaiapp_saved"],
    ])
    const withoutId = callbackURL([
      ["code", "code-1"],
      ["state", "state-1"],
    ])
    const expected = { clientId: "oaiapp_saved", code: "code-1", scopes: null }

    expect(valueOf(parseCallback(withId, RETURNING))).toEqual(expected)
    expect(valueOf(parseCallback(withoutId, RETURNING))).toEqual(expected)
  })

  test("rejects a state that is wrong, missing or repeated", () => {
    const rest = [
      ["code", "code-1"],
      ["client_id", "oaiapp_new"],
    ] as const

    expect(rejection([...rest, ["state", "state-2"]])).toBe("state-mismatch")
    expect(rejection(rest)).toBe("state-mismatch")
    expect(rejection([...rest, ["state", "state-1"], ["state", "state-1"]])).toBe("state-mismatch")
  })

  test("reports a user who declined as access denied", () => {
    const error = errorOf(
      parseCallback(
        callbackURL([
          ["error", "access_denied"],
          ["state", "state-1"],
        ]),
        REGISTERING
      )
    )

    expect(error).toMatchObject({ code: "access_denied", kind: "access-denied", retryable: false })
  })

  test("reports any other authorization error with its description", () => {
    const error = errorOf(
      parseCallback(
        callbackURL([
          ["error", "server_error"],
          ["error_description", "Try later"],
          ["state", "state-1"],
          ["code", "code-1"],
          ["client_id", "oaiapp_new"],
        ]),
        REGISTERING
      )
    )

    expect(error).toMatchObject({
      code: "server_error",
      kind: "sign-in-failed",
      message: "ChatGPT sign-in failed: Try later",
      reason: "authorization-error",
    })
  })

  test("checks the state before believing an error", () => {
    expect(
      rejection([
        ["error", "access_denied"],
        ["state", "someone-elses"],
      ])
    ).toBe("state-mismatch")
  })

  test("rejects a code that is missing, empty or repeated", () => {
    const rest = [
      ["state", "state-1"],
      ["client_id", "oaiapp_new"],
    ] as const

    expect(rejection(rest)).toBe("missing-code")
    expect(rejection([...rest, ["code", ""]])).toBe("missing-code")
    expect(rejection([...rest, ["code", "code-1"], ["code", "code-2"]])).toBe("missing-code")
  })

  test("rejects a registration that returned no issued client id", () => {
    const rest = [
      ["state", "state-1"],
      ["code", "code-1"],
    ] as const

    expect(rejection(rest)).toBe("missing-client-id")
    expect(rejection([...rest, ["client_id", "dynamic_agent_client"]])).toBe("missing-client-id")
    expect(rejection([...rest, ["client_id", "dynamic_agent_client"]], RETURNING)).toBe(
      "missing-client-id"
    )
    expect(
      rejection([...rest, ["client_id", "oaiapp_saved"], ["client_id", "oaiapp_other"]], RETURNING)
    ).toBe("missing-client-id")
  })

  test("rejects a client id that differs from the saved one", () => {
    expect(
      rejection(
        [
          ["state", "state-1"],
          ["code", "code-1"],
          ["client_id", "oaiapp_other"],
        ],
        RETURNING
      )
    ).toBe("client-id-mismatch")
  })

  test("rejects a URL that is not the pending redirect URI", () => {
    const query = "?code=code-1&state=state-1&client_id=oaiapp_new"
    expect(reasonFor(`http://localhost:1455/auth/callback${query}`)).toBe("callback-mismatch")
    expect(reasonFor(`http://127.0.0.1:1456/auth/callback${query}`)).toBe("callback-mismatch")
    expect(reasonFor(`http://127.0.0.1:1455/callback${query}`)).toBe("callback-mismatch")
    expect(reasonFor(`https://127.0.0.1:1455/auth/callback${query}`)).toBe("callback-mismatch")
    expect(reasonFor("not a url")).toBe("callback-mismatch")
  })
})

describe("parsePendingSignIn", () => {
  test("round-trips a pending sign-in through JSON and rejects anything else", () => {
    expect(parsePendingSignIn(JSON.stringify(REGISTERING))).toEqual(REGISTERING)
    expect(parsePendingSignIn(JSON.stringify({ ...REGISTERING, state: "" }))).toBeNull()
    expect(parsePendingSignIn("null")).toBeNull()
  })
})

const idClaims = (overrides: TestClaims = {}): TestClaims => ({
  aud: "oaiapp_new",
  email: ZOE.email,
  exp: NOW_MS / 1000 + 3600,
  iat: NOW_MS / 1000,
  iss: ISSUER,
  name: ZOE.name,
  nonce: "nonce-1",
  sub: ZOE.sub,
  ...overrides,
})

const tokenBody = (idToken: string | null, overrides: TestClaims = {}): TestClaims => ({
  access_token: "access-1",
  earliest_refresh_at: "2027-01-15T08:00:00Z",
  expires_in: 3600,
  id_token: idToken,
  refresh_token: "refresh-1",
  scope: ALL_SCOPES,
  token_type: "Bearer",
  ...overrides,
})

const NEW_CALLBACK = callbackURL([
  ["code", "code-1"],
  ["state", "state-1"],
  ["client_id", "oaiapp_new"],
])

const NEW_ATTEMPT = { callbackURL: NEW_CALLBACK, pending: REGISTERING } as const

const complete = async (
  respond: () => Response | Promise<Response>,
  attempt: { readonly callbackURL: string; readonly pending: PendingSignIn } = NEW_ATTEMPT,
  store: CredentialStore = createMemoryCredentialStore()
) => {
  const service = createFakeService(key, (request) =>
    request.url === FAKE_ENDPOINTS.token ? respond() : jsonResponse({}, 404)
  )
  const result = await completeSignIn({ fetch: service.fetch, now: () => NOW_MS, store }, attempt)
  const exchanges = service.requests.filter((request) => request.url === FAKE_ENDPOINTS.token)
  return { exchanges, result, store }
}

const withoutScope = async () =>
  jsonResponse(tokenBody(await key.sign(idClaims()), { scope: null }))

const forSavedClient = async () =>
  jsonResponse(tokenBody(await key.sign(idClaims({ aud: "oaiapp_saved" }))))

describe("completeSignIn", () => {
  test("exchanges the code and returns verified credentials without saving them", async () => {
    const { exchanges, result, store } = await complete(async () =>
      jsonResponse(tokenBody(await key.sign(idClaims())))
    )

    expect(valueOf(result)).toEqual({
      credentials: {
        accessToken: "access-1",
        clientId: "oaiapp_new",
        earliestRefreshAt: "2027-01-15T08:00:00Z",
        expiresAt: NOW_MS + 3_600_000,
        identity: ZOE,
        refreshToken: "refresh-1",
        scopes: ALL_SCOPES.split(" "),
      },
      switchedFrom: null,
    })
    expect(exchanges).toHaveLength(1)
    expect(exchanges[0]?.method).toBe("POST")
    expect(exchanges[0]?.redirect).toBe("error")
    expect(exchanges[0]?.headers.get("content-type")).toBe("application/x-www-form-urlencoded")
    expect(exchanges[0]?.headers.get("accept")).toBe("application/json")
    expect(Object.fromEntries(new URLSearchParams(exchanges[0]?.body))).toEqual({
      client_id: "oaiapp_new",
      code: "code-1",
      code_verifier: "verifier-1",
      grant_type: "authorization_code",
      redirect_uri: REDIRECT_URI,
      resource: "https://api.openai.com/v1",
    })
    expect(await store.readCredentials()).toBeNull()
    expect(await store.readRegistration()).toEqual({ clientId: "oaiapp_new", identity: null })
  })

  test("keeps the issued client id when the code is rejected", async () => {
    const { result, store } = await complete(() =>
      jsonResponse({ error: "invalid_grant", error_description: "Code expired" }, 400)
    )

    expect(errorOf(result)).toMatchObject({ kind: "sign-in-failed", reason: "code-rejected" })
    expect(await store.readRegistration()).toEqual({ clientId: "oaiapp_new", identity: null })
  })

  test("does not contact the issuer for a callback it rejects", async () => {
    const { exchanges, result, store } = await complete(() => jsonResponse({}, 500), {
      callbackURL: callbackURL([
        ["code", "code-1"],
        ["state", "forged"],
        ["client_id", "oaiapp_attacker"],
      ]),
      pending: REGISTERING,
    })

    expect(errorOf(result)).toMatchObject({ reason: "state-mismatch" })
    expect(exchanges).toHaveLength(0)
    expect(await store.readRegistration()).toBeNull()
  })

  test("fails when the response has no ID token", async () => {
    const { result } = await complete(() => jsonResponse(tokenBody(null)))

    expect(errorOf(result)).toMatchObject({ reason: "invalid-token-response" })
  })

  test("fails when the ID token belongs to another sign-in attempt", async () => {
    const { result } = await complete(async () =>
      jsonResponse(tokenBody(await key.sign(idClaims({ nonce: "nonce-2" }))))
    )

    expect(errorOf(result)).toMatchObject({ reason: "invalid-id-token" })
  })

  test("fails when the token is not a bearer token", async () => {
    const { result } = await complete(async () =>
      jsonResponse(tokenBody(await key.sign(idClaims()), { token_type: "mac" }))
    )

    expect(errorOf(result).kind).toBe("invalid-response")
  })

  test("accepts a lowercase token type and a response without a refresh token", async () => {
    const { result } = await complete(async () =>
      jsonResponse(
        tokenBody(await key.sign(idClaims()), {
          earliest_refresh_at: 1_800_000_600,
          refresh_token: null,
          token_type: "bearer",
        })
      )
    )

    expect(valueOf(result).credentials).toMatchObject({
      earliestRefreshAt: 1_800_000_600,
      refreshToken: null,
    })
  })

  test("takes the granted scopes from the callback when the response lists none", async () => {
    const fromCallback = await complete(withoutScope, {
      callbackURL: `${NEW_CALLBACK}&scope=openid+email`,
      pending: REGISTERING,
    })
    const fromNowhere = await complete(withoutScope)

    expect(valueOf(fromCallback.result).credentials.scopes).toEqual(["openid", "email"])
    expect(valueOf(fromNowhere.result).credentials.scopes).toEqual([])
  })

  test("reports a sign-in as a different account than the saved one", async () => {
    const returning = {
      callbackURL: callbackURL([
        ["code", "code-1"],
        ["state", "state-1"],
      ]),
      pending: RETURNING,
    }
    const previous: Identity = { email: "old@example.com", name: null, sub: "user-0" }
    const switchedStore = createMemoryCredentialStore()
    await switchedStore.writeRegistration({ clientId: "oaiapp_saved", identity: previous })
    const sameStore = createMemoryCredentialStore()
    await sameStore.writeRegistration({ clientId: "oaiapp_saved", identity: ZOE })
    const switched = await complete(forSavedClient, returning, switchedStore)
    const same = await complete(forSavedClient, returning, sameStore)

    expect(valueOf(switched.result).switchedFrom).toEqual(previous)
    expect(valueOf(switched.result).credentials.identity).toEqual(ZOE)
    expect(await switchedStore.readRegistration()).toEqual({
      clientId: "oaiapp_saved",
      identity: previous,
    })
    expect(valueOf(same.result).switchedFrom).toBeNull()
  })
})

// Regression tests for the review of sign-in.

describe("sign-in on port 80", () => {
  test("accepts the callback whether or not the browser writes the default port", async () => {
    const store = createMemoryCredentialStore()
    const started = await beginSignIn(
      { fetch: serviceWithoutTokens().fetch, store },
      { appName: "Semantic Explorer", port: 80 }
    )
    const { pending } = valueOf(started)
    const query = `?code=code-1&state=${pending.state}&client_id=oaiapp_new`

    expect(pending.redirectURI).toBe("http://127.0.0.1:80/auth/callback")
    expect(valueOf(parseCallback(`http://127.0.0.1/auth/callback${query}`, pending)).code).toBe(
      "code-1"
    )
    expect(valueOf(parseCallback(`http://127.0.0.1:80/auth/callback${query}`, pending)).code).toBe(
      "code-1"
    )
    expect(
      errorOf(parseCallback(`http://127.0.0.1:8080/auth/callback${query}`, pending))
    ).toMatchObject({ reason: "callback-mismatch" })
  })
})

// Completes a sign-in against an issuer whose key set answers with `keys`.
const completeWithKeys = async (keys: () => Response | Promise<Response>) => {
  const service = createFakeFetch(async (request) => {
    if (request.url === FAKE_ENDPOINTS.jwks) {
      return keys()
    }
    if (request.url === FAKE_ENDPOINTS.token) {
      return jsonResponse(tokenBody(await key.sign(idClaims())))
    }
    return request.url === FAKE_ENDPOINTS.revocation
      ? new Response(null)
      : jsonResponse(FAKE_DISCOVERY)
  })
  const result = await completeSignIn(
    { fetch: service.fetch, now: () => NOW_MS, store: createMemoryCredentialStore() },
    NEW_ATTEMPT
  )
  const revoked = service.requests.flatMap((request) =>
    request.url === FAKE_ENDPOINTS.revocation
      ? [Object.fromEntries(new URLSearchParams(request.body))]
      : []
  )
  return { result, revoked }
}

describe("sign-in when the issuer's documents cannot be fetched", () => {
  test("reports a blocked configuration as unavailable when starting", async () => {
    const { fetch } = createFakeFetch(() => new Response("blocked", { status: 401 }))
    const started = await beginSignIn(
      { fetch, store: createMemoryCredentialStore() },
      { appName: "Semantic Explorer", port: 1455 }
    )

    expect(errorOf(started)).toMatchObject({ kind: "unavailable", retryable: true })
  })

  test("says to start again, and revokes what was issued, when the keys cannot be fetched", async () => {
    const blocked = await completeWithKeys(() => new Response("blocked", { status: 403 }))
    const offline = await completeWithKeys(() => Promise.reject(new TypeError("offline")))
    const revocation = {
      client_id: "oaiapp_new",
      token: "refresh-1",
      token_type_hint: "refresh_token",
    }

    expect(errorOf(blocked.result)).toMatchObject({ kind: "unavailable", retryable: false })
    expect(errorOf(offline.result)).toMatchObject({ kind: "network", retryable: false })
    expect(errorOf(blocked.result).message).toContain("Start sign-in again")
    expect(errorOf(offline.result).message).toContain("Start sign-in again")
    expect(blocked.revoked).toEqual([revocation])
    expect(offline.revoked).toEqual([revocation])
  })

  test("revokes what was issued when the ID token does not verify", async () => {
    const stranger = await createSigningKey("key-1")
    const { result, revoked } = await completeWithKeys(() =>
      jsonResponse({
        keys: [{ e: stranger.jwk.e ?? "", kid: "key-1", kty: "RSA", n: stranger.jwk.n ?? "" }],
      })
    )

    expect(errorOf(result)).toMatchObject({ reason: "invalid-id-token" })
    expect(revoked.map((form) => form.token)).toEqual(["refresh-1"])
  })
})

describe("sign-in boundary conditions", () => {
  test("rejects callbacks with user information, fragments or conflicting scopes", () => {
    for (const url of [
      NEW_CALLBACK.replace("127.0.0.1", "user@127.0.0.1"),
      `${NEW_CALLBACK}#section`,
      `${NEW_CALLBACK}&scope=openid&scope=email`,
    ]) {
      expect(parseCallback(url, REGISTERING).ok).toBe(false)
    }
    const external = NEW_CALLBACK.replace("127.0.0.1", "example.org")
    expect(
      parseCallback(external, { ...REGISTERING, redirectURI: external.split("?")[0] ?? "" }).ok
    ).toBe(false)
  })

  test("keeps submitted secrets out of callback and token exchange errors", async () => {
    const callback = parseCallback(
      `${NEW_CALLBACK}&error=code-1&error_description=unexpected+code-1`,
      REGISTERING
    )
    const exchanged = await complete(() =>
      jsonResponse({ error: "unexpected", error_description: "bad verifier-1" }, 400, {
        "x-request-id": "code-1",
      })
    )
    for (const error of [errorOf(callback), errorOf(exchanged.result)]) {
      expect(JSON.stringify(error)).not.toContain("code-1")
      expect(JSON.stringify(error)).not.toContain("verifier-1")
    }
  })

  test("reports storage failures before sending a grant", async () => {
    const store = {
      ...createMemoryCredentialStore(),
      readRegistration: () => Promise.reject(new Error("private storage detail")),
    }
    const deps = { fetch: serviceWithoutTokens().fetch, now: () => NOW_MS, store }
    const results = [
      await beginSignIn(deps, { appName: "Test", port: 1455 }),
      await completeSignIn(deps, NEW_ATTEMPT),
    ]
    for (const result of results) {
      expect(errorOf(result)).toMatchObject({ kind: "unavailable", retryable: true })
      expect(errorOf(result).message).not.toContain("private storage detail")
    }
  })

  test("keeps the last account across a failed re-registration", async () => {
    const store = createMemoryCredentialStore()
    const previous = { ...ZOE, sub: "previous" }
    await store.writeRegistration({ clientId: "old-client", identity: previous })
    await complete(() => jsonResponse({ error: "invalid_grant" }, 400), NEW_ATTEMPT, store)
    const next = await complete(
      async () => jsonResponse(tokenBody(await key.sign(idClaims()))),
      NEW_ATTEMPT,
      store
    )
    expect(valueOf(next.result).switchedFrom).toEqual(previous)
  })
})
