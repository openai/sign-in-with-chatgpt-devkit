import { describe, expect, test } from "bun:test"

import { encodeBase64URL } from "./base64url.ts"
import { ISSUER } from "./endpoints.ts"
import { verifyIdToken } from "./id-token.ts"
import {
  createFakeFetch,
  createFakeService,
  createSigningKey,
  errorOf,
  FAKE_ENDPOINTS,
  jsonResponse,
  valueOf,
} from "./testing.ts"
import type { SigningKey, TestClaims } from "./testing.ts"

const NOW_MS = 1_800_000_000_000
const NOW_S = NOW_MS / 1000
const CLIENT_ID = "oaiapp_test"

const key = await createSigningKey("key-1")

const claims = (overrides: TestClaims = {}): TestClaims => ({
  aud: CLIENT_ID,
  email: "zoe@example.com",
  exp: NOW_S + 3600,
  iat: NOW_S,
  iss: ISSUER,
  name: "Zoë Example",
  nonce: "nonce-1",
  sub: "user-1",
  ...overrides,
})

const verify = (idToken: string, served: SigningKey = key, nonce: string | null = "nonce-1") =>
  verifyIdToken(
    {
      fetch: createFakeService(served, () => jsonResponse({}, 404)).fetch,
      now: () => NOW_MS,
    },
    { clientId: CLIENT_ID, idToken, jwksURI: FAKE_ENDPOINTS.jwks, nonce }
  )

const accepts = async (idToken: string, nonce: string | null = "nonce-1") => {
  const result = await verify(idToken, key, nonce)
  return result.ok
}

const rejection = async (idToken: string, served: SigningKey = key) => {
  const error = errorOf(await verify(idToken, served))
  return error.kind === "sign-in-failed" ? error.reason : error.kind
}

describe("verifyIdToken", () => {
  test("accepts a valid token and returns its identity", async () => {
    expect(valueOf(await verify(await key.sign(claims())))).toEqual({
      email: "zoe@example.com",
      name: "Zoë Example",
      sub: "user-1",
    })
  })

  test("accepts an audience list that contains the client and a matching azp", async () => {
    const idToken = await key.sign(claims({ aud: ["other", CLIENT_ID], azp: CLIENT_ID }))

    expect(await accepts(idToken)).toBe(true)
  })

  test("returns null display claims when the token has none", async () => {
    const idToken = await key.sign({
      aud: CLIENT_ID,
      exp: NOW_S + 60,
      iat: NOW_S,
      iss: ISSUER,
      nonce: "nonce-1",
      sub: "user-2",
    })

    expect(valueOf(await verify(idToken))).toEqual({ email: null, name: null, sub: "user-2" })
  })

  test("skips the nonce check for a token from a refresh", async () => {
    const idToken = await key.sign(claims({ nonce: null }))

    expect(await accepts(idToken, null)).toBe(true)
  })

  test("rejects a token signed by a key the issuer does not publish", async () => {
    const other = await createSigningKey("key-1")

    expect(await rejection(await other.sign(claims()))).toBe("invalid-id-token")
  })

  test("rejects a token whose claims were altered after signing", async () => {
    const genuine = await key.sign(claims())
    const forged = await key.sign(claims({ sub: "someone-else" }))
    const [header, , signature] = genuine.split(".")
    const [, forgedClaims] = forged.split(".")

    expect(await rejection(`${header}.${forgedClaims}.${signature}`)).toBe("invalid-id-token")
  })

  test("rejects a token from another issuer", async () => {
    const idToken = await key.sign(claims({ iss: "https://auth.example.com" }))

    expect(await rejection(idToken)).toBe("invalid-id-token")
  })

  test("rejects a token issued to another client", async () => {
    expect(await rejection(await key.sign(claims({ aud: "oaiapp_other" })))).toBe(
      "invalid-id-token"
    )
    expect(await rejection(await key.sign(claims({ azp: "oaiapp_other" })))).toBe(
      "invalid-id-token"
    )
  })

  test("rejects an expired token, with five seconds of tolerance", async () => {
    expect(await rejection(await key.sign(claims({ exp: NOW_S - 5 })))).toBe("invalid-id-token")
    expect(await accepts(await key.sign(claims({ exp: NOW_S - 4 })))).toBe(true)
  })

  test("rejects a token dated in the future, with five seconds of tolerance", async () => {
    expect(await rejection(await key.sign(claims({ iat: NOW_S + 6 })))).toBe("invalid-id-token")
    expect(await accepts(await key.sign(claims({ iat: NOW_S + 5 })))).toBe(true)
  })

  test("rejects a token with the wrong nonce or none", async () => {
    expect(await rejection(await key.sign(claims({ nonce: "nonce-2" })))).toBe("invalid-id-token")
    expect(await rejection(await key.sign(claims({ nonce: null })))).toBe("invalid-id-token")
  })

  test("rejects any algorithm other than RS256 without fetching keys", async () => {
    const { fetch, requests } = createFakeFetch(() => jsonResponse({ keys: [] }))
    const hmac = await key.sign(claims(), { alg: "HS256", kid: "key-1" })
    const unsigned = await key.sign(claims(), { alg: "none" })
    const [header, body] = unsigned.split(".")

    const results = await Promise.all(
      [hmac, `${header}.${body}.`].map((idToken) =>
        verifyIdToken(
          { fetch, now: () => NOW_MS },
          { clientId: CLIENT_ID, idToken, jwksURI: FAKE_ENDPOINTS.jwks, nonce: "nonce-1" }
        )
      )
    )

    expect(results.map((result) => errorOf(result).kind)).toEqual([
      "sign-in-failed",
      "sign-in-failed",
    ])
    expect(requests).toHaveLength(0)
  })

  test("rejects a token without a subject and a malformed token", async () => {
    expect(await rejection(await key.sign(claims({ sub: "" })))).toBe("invalid-id-token")
    expect(await rejection("not.a.jwt")).toBe("invalid-id-token")
    expect(await rejection("only-one-part")).toBe("invalid-id-token")
  })

  test("reports a key set that cannot be fetched as retryable, not as a bad token", async () => {
    const result = await verifyIdToken(
      { fetch: () => Promise.reject(new TypeError("offline")), now: () => NOW_MS },
      {
        clientId: CLIENT_ID,
        idToken: await key.sign(claims()),
        jwksURI: FAKE_ENDPOINTS.jwks,
        nonce: "nonce-1",
      }
    )

    expect(errorOf(result)).toMatchObject({ kind: "network", retryable: true })
  })

  test("reports a key set that answers with an error status as unavailable", async () => {
    const result = await verifyIdToken(
      {
        fetch: createFakeFetch(() => new Response("blocked", { status: 403 })).fetch,
        now: () => NOW_MS,
      },
      {
        clientId: CLIENT_ID,
        idToken: await key.sign(claims()),
        jwksURI: FAKE_ENDPOINTS.jwks,
        nonce: "nonce-1",
      }
    )

    expect(errorOf(result)).toMatchObject({ kind: "unavailable", retryable: true, status: 403 })
  })
})

describe("ID token validation boundaries", () => {
  test.each([{ alg: "PS256" }, { key_ops: ["encrypt"] }])(
    "honors key use restrictions published by the issuer",
    async (metadata) => {
      const idToken = await key.sign(claims())
      const { fetch } = createFakeFetch(() =>
        jsonResponse({
          keys: [{ e: key.jwk.e ?? "", n: key.jwk.n ?? "", kid: "key-1", kty: "RSA", ...metadata }],
        })
      )
      const result = await verifyIdToken(
        { fetch, now: () => NOW_MS },
        { clientId: CLIENT_ID, idToken, jwksURI: FAKE_ENDPOINTS.jwks, nonce: "nonce-1" }
      )
      expect(errorOf(result)).toMatchObject({ reason: "invalid-id-token" })
    }
  )

  test("requires the authorized party for a multi-audience token", async () => {
    expect(await accepts(await key.sign(claims({ aud: [CLIENT_ID, "second-app"] })))).toBe(false)
  })

  test("honors not-before with the existing clock tolerance", async () => {
    expect(await accepts(await key.sign(claims({ nbf: NOW_S + 6 })))).toBe(false)
    expect(await accepts(await key.sign(claims({ nbf: NOW_S + 5 })))).toBe(true)
  })

  test("rejects malformed UTF-8 in JSON before looking up a verification key", async () => {
    const bytes = new TextEncoder().encode('{"alg":"RS256","kid":"X"}')
    bytes[bytes.indexOf(88)] = 0xff
    const signed = await key.sign(claims())
    const [, payload, signature] = signed.split(".")
    const { fetch, requests } = createFakeService(key, () => jsonResponse({}, 404))
    const result = await verifyIdToken(
      { fetch, now: () => NOW_MS },
      {
        clientId: CLIENT_ID,
        idToken: `${encodeBase64URL(bytes)}.${payload}.${signature}`,
        jwksURI: FAKE_ENDPOINTS.jwks,
        nonce: "nonce-1",
      }
    )

    expect(errorOf(result)).toMatchObject({ reason: "invalid-id-token" })
    expect(requests).toHaveLength(0)
  })

  test("rejects critical JWS extensions that the verifier does not implement", async () => {
    const header = { alg: "RS256", crit: ["extension"], extension: true, kid: "key-1" }
    expect(await accepts(await key.sign(claims(), header))).toBe(false)
  })
})
