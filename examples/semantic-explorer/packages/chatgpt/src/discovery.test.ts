import { describe, expect, test } from "bun:test"

import { fetchDiscovery } from "./discovery.ts"
import { createFakeFetch, errorOf, FAKE_DISCOVERY, jsonResponse, valueOf } from "./testing.ts"

describe("fetchDiscovery", () => {
  test("reads the endpoints from the issuer's configuration", async () => {
    const { fetch, requests } = createFakeFetch(() => jsonResponse(FAKE_DISCOVERY))

    expect(valueOf(await fetchDiscovery(fetch))).toEqual({
      authorizationEndpoint: "https://auth.openai.com/api/accounts/authorize",
      jwksURI: "https://auth.openai.com/.well-known/jwks.json",
      revocationEndpoint: "https://auth.openai.com/api/accounts/oauth/revoke",
      tokenEndpoint: "https://auth.openai.com/api/accounts/oauth/token",
    })
    expect(requests[0]?.url).toBe("https://auth.openai.com/.well-known/openid-configuration")
  })

  test("allows a configuration without a revocation endpoint", async () => {
    const { revocation_endpoint: _omitted, ...document } = FAKE_DISCOVERY
    const { fetch } = createFakeFetch(() => jsonResponse(document))

    expect(valueOf(await fetchDiscovery(fetch)).revocationEndpoint).toBeNull()
  })

  test("rejects a different issuer", async () => {
    const { fetch } = createFakeFetch(() =>
      jsonResponse({ ...FAKE_DISCOVERY, issuer: "https://auth.example.com" })
    )

    expect(errorOf(await fetchDiscovery(fetch)).kind).toBe("invalid-response")
  })

  test("rejects an endpoint outside the issuer's origin", async () => {
    const outside = [
      { authorization_endpoint: "https://auth.openai.com.evil.example/authorize" },
      { token_endpoint: "http://auth.openai.com/api/accounts/oauth/token" },
      { jwks_uri: "https://evil.example/jwks.json" },
      { revocation_endpoint: "https://auth.openai.com:8443/revoke" },
      { token_endpoint: "not a url" },
    ]
    const results = await Promise.all(
      outside.map((override) =>
        fetchDiscovery(
          createFakeFetch(() => jsonResponse({ ...FAKE_DISCOVERY, ...override })).fetch
        )
      )
    )

    expect(results.map((result) => errorOf(result).kind)).toEqual(
      outside.map(() => "invalid-response")
    )
  })

  test("reports any error status as the issuer being unavailable, never as signed out", async () => {
    const results = await Promise.all(
      [401, 403, 404, 429, 500].map((status) =>
        fetchDiscovery(createFakeFetch(() => new Response("blocked", { status })).fetch)
      )
    )

    expect(results.map((result) => errorOf(result))).toMatchObject(
      [401, 403, 404, 429, 500].map((status) => ({ kind: "unavailable", retryable: true, status }))
    )
  })

  test("reports an unreachable issuer as a network error", async () => {
    const result = await fetchDiscovery(() => Promise.reject(new TypeError("offline")))

    expect(errorOf(result)).toMatchObject({ kind: "network", retryable: true })
  })
})

test.each([
  "blob:https://auth.openai.com/example",
  "https://user@auth.openai.com/token",
  `${FAKE_DISCOVERY.token_endpoint}#fragment`,
])("requires HTTPS endpoints without credentials or fragments", async (endpoint) => {
  const { fetch } = createFakeFetch(() =>
    jsonResponse({ ...FAKE_DISCOVERY, token_endpoint: endpoint })
  )
  expect(errorOf(await fetchDiscovery(fetch)).kind).toBe("invalid-response")
})
