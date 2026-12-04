import { decodeBase64URL } from "./base64url.ts"
import type { Identity } from "./credential-store.ts"
import { ISSUER } from "./endpoints.ts"
import { signInFailure } from "./errors.ts"
import type { ChatGPTError } from "./errors.ts"
import { getJSON } from "./http.ts"
import type { Clock, Fetch } from "./platform.ts"
import { err, ok } from "./result.ts"
import type { Result } from "./result.ts"
import { parseJSONWith, z } from "./zod.ts"

// How far this device's clock may disagree with the issuer's before a token is refused.
const CLOCK_TOLERANCE_MS = 5000

const SIGNATURE_ALGORITHM = { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" } as const

const headerSchema = z.object({
  alg: z.string(),
  crit: z.never().optional(),
  kid: z.string().optional(),
})

const claimsSchema = z.object({
  aud: z.union([z.string(), z.array(z.string())]),
  azp: z.string().nullish(),
  email: z.string().nullish().catch(null),
  exp: z.number(),
  iat: z.number(),
  iss: z.string(),
  name: z.string().nullish().catch(null),
  nbf: z.number().optional(),
  nonce: z.string().nullish(),
  sub: z.string().min(1),
})

type Claims = z.infer<typeof claimsSchema>

// Lenient on purpose: a key set may list keys of other types, which are skipped, not errors.
const jwksSchema = z.object({
  keys: z.array(
    z
      .object({
        alg: z.string().optional(),
        key_ops: z.array(z.string()).optional(),
        e: z.string().nullish().catch(null),
        kid: z.string().nullish().catch(null),
        kty: z.string().nullish().catch(null),
        n: z.string().nullish().catch(null),
        use: z.string().optional(),
      })
      .nullable()
      .catch(null)
  ),
})

/** What an ID token must match, besides being signed by the issuer and within its lifetime. */
export type IdTokenExpectation = {
  readonly idToken: string
  /** The issuer's key set URL, from discovery. */
  readonly jwksURI: string
  /** The issued client id. The token's audience must be (or contain) it. */
  readonly clientId: string
  /**
   * The nonce sent with the authorization request. Pass null only for an ID token that came from
   * a refresh, which is not bound to an authorization request.
   */
  readonly nonce: string | null
}

const invalid = (problem: string): ChatGPTError =>
  signInFailure(
    "invalid-id-token",
    `ChatGPT's sign-in response could not be verified (${problem}). Try signing in again.`
  )

const decodeSegment = <T>(segment: string, schema: z.ZodType<T>): T | null => {
  const bytes = decodeBase64URL(segment)
  if (bytes === null) {
    return null
  }
  try {
    return parseJSONWith(schema, new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    return null
  }
}

const verifiesWith = async (
  key: { readonly e: string; readonly n: string },
  signature: Uint8Array<ArrayBuffer>,
  signed: Uint8Array<ArrayBuffer>
): Promise<boolean> => {
  try {
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { alg: "RS256", e: key.e, ext: true, kty: "RSA", n: key.n },
      SIGNATURE_ALGORITHM,
      false,
      ["verify"]
    )
    return await crypto.subtle.verify(SIGNATURE_ALGORITHM.name, publicKey, signature, signed)
  } catch {
    return false
  }
}

const claimsProblem = (
  claims: Claims,
  expected: IdTokenExpectation,
  nowMs: number
): string | null => {
  if (claims.iss !== ISSUER) {
    return "it comes from a different issuer"
  }
  if (![claims.aud].flat().includes(expected.clientId)) {
    return "it was issued to a different app"
  }
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== expected.clientId) {
    return "it does not identify this app as its authorized party"
  }
  if (claims.azp !== undefined && claims.azp !== null && claims.azp !== expected.clientId) {
    return "it was issued to a different app"
  }
  if (claims.exp * 1000 + CLOCK_TOLERANCE_MS <= nowMs) {
    return "it has expired; check this device's clock"
  }
  if (claims.nbf !== undefined && claims.nbf * 1000 - CLOCK_TOLERANCE_MS > nowMs) {
    return "it is not valid yet; check this device's clock"
  }
  if (claims.iat * 1000 - CLOCK_TOLERANCE_MS > nowMs) {
    return "it is dated in the future; check this device's clock"
  }
  if (expected.nonce !== null && claims.nonce !== expected.nonce) {
    return "it does not belong to this sign-in attempt"
  }
  return null
}

/**
 * Verifies an ID token and returns the identity it asserts. The token must be RS256-signed by a
 * key in the issuer's key set, come from the issuer, be issued to `clientId`, be within its
 * lifetime (5 seconds of clock tolerance) and, when a nonce is expected, carry it. `deps.now` must
 * return epoch milliseconds. The key set is fetched on every call; sign-ins are rare.
 */
export const verifyIdToken = async (
  deps: { readonly fetch: Fetch; readonly now: Clock },
  expected: IdTokenExpectation
): Promise<Result<Identity>> => {
  const [encodedHeader, encodedClaims, encodedSignature, ...extra] = expected.idToken.split(".")
  if (
    encodedHeader === undefined ||
    encodedClaims === undefined ||
    encodedSignature === undefined ||
    extra.length > 0
  ) {
    return err(invalid("it is malformed"))
  }
  const header = decodeSegment(encodedHeader, headerSchema)
  const claims = decodeSegment(encodedClaims, claimsSchema)
  const signature = decodeBase64URL(encodedSignature)
  if (header === null || claims === null || signature === null) {
    return err(invalid("it is malformed"))
  }
  // Checked before any key is fetched: accepting another algorithm (or "none") would let the
  // token choose how it is verified.
  if (header.alg !== "RS256") {
    return err(invalid("it uses an unsupported signature algorithm"))
  }

  const keySet = await getJSON(deps.fetch, expected.jwksURI, {}, jwksSchema)
  if (!keySet.ok) {
    return keySet
  }
  const signed = new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`)
  const attempts = keySet.value.keys.flatMap((key) => {
    const usable =
      key !== null &&
      key.kty === "RSA" &&
      (key.alg === undefined || key.alg === "RS256") &&
      (key.key_ops === undefined || key.key_ops.includes("verify")) &&
      (key.use ?? "sig") === "sig" &&
      (header.kid === undefined || header.kid === null || key.kid === header.kid)
    return usable && key.n && key.e ? [verifiesWith({ e: key.e, n: key.n }, signature, signed)] : []
  })
  const verified = await Promise.all(attempts)
  if (!verified.includes(true)) {
    return err(invalid("its signature does not match"))
  }

  const problem = claimsProblem(claims, expected, deps.now())
  if (problem !== null) {
    return err(invalid(problem))
  }
  return ok({ email: claims.email ?? null, name: claims.name ?? null, sub: claims.sub })
}
