import { expect, test } from "bun:test"

import { DYNAMIC_CLIENT_ID } from "./endpoints.ts"
import { createFakeFetch, errorOf, FAKE_ENDPOINTS, jsonResponse } from "./testing.ts"
import { exchangeCode, refreshTokens, revokeRefreshToken } from "./token-endpoint.ts"

test("never submits a token or revocation grant with the registration placeholder", async () => {
  const service = createFakeFetch(() => jsonResponse({}))
  const grant = {
    clientId: DYNAMIC_CLIENT_ID,
    code: "code",
    codeVerifier: "verifier",
    redirectURI: "http://127.0.0.1/auth/callback",
    refreshToken: "refresh",
  }
  const results = [
    await exchangeCode(service.fetch, FAKE_ENDPOINTS.token, grant),
    await refreshTokens(service.fetch, FAKE_ENDPOINTS.token, grant),
    await revokeRefreshToken(service.fetch, FAKE_ENDPOINTS.revocation, grant),
  ]
  expect(results.map((result) => result.ok)).toEqual([false, false, false])
  expect(service.requests).toHaveLength(0)
})

test.each([
  [503, "invalid_grant"],
  [429, "invalid_grant"],
  [408, "request_timeout"],
  [400, "temporarily_unavailable"],
] as const)(
  "temporary token endpoint failure %i %s leaves the grant retryable",
  async (status, code) => {
    const service = createFakeFetch(() => jsonResponse({ error: code }, status))
    const result = await refreshTokens(service.fetch, FAKE_ENDPOINTS.token, {
      clientId: "client",
      refreshToken: "refresh",
    })
    expect(errorOf(result)).toMatchObject({ kind: "unavailable", retryable: true })
  }
)

test.each([{ expiresIn: true }, { expiresIn: [1] }, { expiresIn: 1e308 }])(
  "refuses a malformed lifetime while retaining a rotated refresh token",
  async ({ expiresIn }) => {
    const service = createFakeFetch(() =>
      jsonResponse({
        access_token: "access",
        expires_in: expiresIn,
        refresh_token: "new",
        token_type: "bearer",
      })
    )
    const result = await refreshTokens(service.fetch, FAKE_ENDPOINTS.token, {
      clientId: "client",
      refreshToken: "old",
    })
    expect(result).toMatchObject({ ok: true, value: { usable: false, refreshToken: "new" } })
  }
)
