import { DISCOVERY_URL, ISSUER } from "./endpoints.ts"
import { getJSON } from "./http.ts"
import type { Fetch } from "./platform.ts"
import type { Result } from "./result.ts"
import { z } from "./zod.ts"

/** The issuer's endpoints, as published in its OpenID configuration. */
export type Discovery = {
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly jwksURI: string
  /** Null when the issuer publishes no revocation endpoint. */
  readonly revocationEndpoint: string | null
}

// Tokens and codes are only ever sent to the issuer's own origin, whatever the document says.
const issuerURL = z.string().refine((value) => {
  if (!URL.canParse(value)) {
    return false
  }
  const url = new URL(value)
  return (
    url.protocol === "https:" &&
    url.origin === ISSUER &&
    !url.username &&
    !url.password &&
    !url.href.includes("#")
  )
})

const discoverySchema = z
  .object({
    authorization_endpoint: issuerURL,
    issuer: z.literal(ISSUER),
    jwks_uri: issuerURL,
    revocation_endpoint: issuerURL.nullish(),
    token_endpoint: issuerURL,
  })
  .transform((document): Discovery => ({
    authorizationEndpoint: document.authorization_endpoint,
    jwksURI: document.jwks_uri,
    revocationEndpoint: document.revocation_endpoint ?? null,
    tokenEndpoint: document.token_endpoint,
  }))

/**
 * Fetches the issuer's OpenID configuration. A document with a different issuer, or with an
 * endpoint outside the issuer's origin, is rejected as `invalid-response`.
 */
export const fetchDiscovery = (fetch: Fetch): Promise<Result<Discovery>> =>
  getJSON(fetch, DISCOVERY_URL, {}, discoverySchema)
