import { encodeBase64URL } from "./base64url.ts"
import { API_BASE_URL, ISSUER } from "./endpoints.ts"
import type { ChatGPTError } from "./errors.ts"
import type { Fetch } from "./platform.ts"

// Any JSON value, for the bodies and claims tests make up.
type TestJSON =
  | string
  | number
  | boolean
  | null
  | readonly TestJSON[]
  | { readonly [key: string]: TestJSON }

/** A request a fake `fetch` received, with its body already read. */
export type RecordedRequest = {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly body: string
  readonly redirect: RequestRedirect
}

/** A `fetch` for tests, and every request it has received so far, oldest first. */
export type FakeFetch = { readonly fetch: Fetch; readonly requests: RecordedRequest[] }

/**
 * Creates a `fetch` for tests that answers from `respond` and records what it was sent. It does
 * not tie a request's abort signal to the response body, which is how some real platforms behave.
 */
export const createFakeFetch = (
  respond: (request: RecordedRequest) => Response | Promise<Response>
): FakeFetch => {
  const requests: RecordedRequest[] = []
  return {
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const recorded = {
        body: await request.text(),
        headers: request.headers,
        method: request.method,
        redirect: request.redirect,
        url: request.url,
      }
      requests.push(recorded)
      return respond(recorded)
    },
    requests,
  }
}

/** Builds a JSON response. */
export const jsonResponse = (
  body: TestJSON,
  status = 200,
  headers: { readonly [name: string]: string } = {}
): Response => Response.json(body, { headers: { "x-request-id": "req_test", ...headers }, status })

/** Builds a streaming response whose body delivers exactly the given chunks, then closes. */
export const streamedResponse = (chunks: readonly Uint8Array[]): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const chunk of chunks) {
          controller.enqueue(chunk)
        }
        controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream", "x-request-id": "req_test" } }
  )

/** Encodes text as UTF-8. */
export const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)

/** The claims of a JWT a test signs. */
export type TestClaims = { readonly [claim: string]: TestJSON }

/** An RSA key that signs real JWTs, and the public half as a key set entry. */
export type SigningKey = {
  readonly jwk: JsonWebKey & { readonly kid: string }
  /** Signs a compact JWT. `header` replaces the default `{ alg: "RS256", kid }` header. */
  readonly sign: (claims: TestClaims, header?: TestClaims) => Promise<string>
}

const encodeSegment = (value: TestClaims) => encodeBase64URL(utf8(JSON.stringify(value)))

/** Generates an RSA key pair for signing test ID tokens. */
export const createSigningKey = async (kid: string): Promise<SigningKey> => {
  const algorithm = { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" } as const
  const pair = await crypto.subtle.generateKey(
    { ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"]
  )
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey)
  return {
    jwk: { ...jwk, kid },
    sign: async (claims, header) => {
      const signed = `${encodeSegment(header ?? { alg: "RS256", kid })}.${encodeSegment(claims)}`
      const signature = await crypto.subtle.sign(algorithm.name, pair.privateKey, utf8(signed))
      return `${signed}.${encodeBase64URL(new Uint8Array(signature))}`
    },
  }
}

/** The endpoints the fake issuer publishes. */
export const FAKE_ENDPOINTS = {
  authorization: `${ISSUER}/api/accounts/authorize`,
  jwks: `${ISSUER}/.well-known/jwks.json`,
  models: `${API_BASE_URL}/models`,
  responses: `${API_BASE_URL}/responses`,
  revocation: `${ISSUER}/api/accounts/oauth/revoke`,
  token: `${ISSUER}/api/accounts/oauth/token`,
} as const

/** A discovery document like the one the real issuer serves. */
export const FAKE_DISCOVERY = {
  authorization_endpoint: FAKE_ENDPOINTS.authorization,
  issuer: ISSUER,
  jwks_uri: FAKE_ENDPOINTS.jwks,
  revocation_endpoint: FAKE_ENDPOINTS.revocation,
  token_endpoint: FAKE_ENDPOINTS.token,
} as const

/**
 * Creates a fake of the issuer and the model API: discovery and the key set are served, and
 * `respond` answers everything else (the token, revocation and API endpoints).
 */
export const createFakeService = (
  key: SigningKey,
  respond: (request: RecordedRequest) => Response | Promise<Response>
): FakeFetch =>
  createFakeFetch((request) => {
    if (request.url === `${ISSUER}/.well-known/openid-configuration`) {
      return jsonResponse(FAKE_DISCOVERY)
    }
    if (request.url === FAKE_ENDPOINTS.jwks) {
      return jsonResponse({
        keys: [{ e: key.jwk.e ?? "", kid: key.jwk.kid, kty: "RSA", n: key.jwk.n ?? "" }],
      })
    }
    return respond(request)
  })

/** Returns the error of a failed outcome, and fails the test if it succeeded. */
export const errorOf = (
  outcome: { readonly ok: true } | { readonly ok: false; readonly error: ChatGPTError }
): ChatGPTError => {
  if (outcome.ok) {
    throw new Error("expected a failure, got a success")
  }
  return outcome.error
}

/** Returns the value of a successful result, and fails the test if it failed. */
export const valueOf = <T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: ChatGPTError }
): T => {
  if (!result.ok) {
    throw new Error(`expected a success, got ${result.error.kind}: ${result.error.message}`)
  }
  return result.value
}
