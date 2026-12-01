import { describe, expect, test } from "bun:test"

import { createMemoryCredentialStore } from "./credential-store.ts"
import { listModels } from "./models.ts"
import { createSDK } from "./sdk.ts"
import { createSession } from "./session.ts"
import { createFakeFetch, errorOf, FAKE_ENDPOINTS, jsonResponse, valueOf } from "./testing.ts"
import type { RecordedRequest } from "./testing.ts"

const NOW_MS = 1_800_000_000_000

// An SDK client for a signed-in user, against an API that answers with `respond`.
const signedIn = async (respond: (request: RecordedRequest) => Response | Promise<Response>) => {
  const store = createMemoryCredentialStore()
  await store.writeCredentials({
    accessToken: "access-1",
    clientId: "oaiapp_test",
    earliestRefreshAt: null,
    expiresAt: NOW_MS + 3_600_000,
    identity: { email: null, name: null, sub: "user-1" },
    refreshToken: null,
    scopes: ["chatgpt.tokens.use.direct"],
  })
  const { fetch, requests } = createFakeFetch(respond)
  const session = createSession({ fetch, now: () => NOW_MS, store })
  return { client: createSDK({ fetch, session }), requests }
}

const list = async (respond: (request: RecordedRequest) => Response | Promise<Response>) => {
  const { client, requests } = await signedIn(respond)
  return { requests, result: await listModels(client) }
}

// An entry the way the live service sends it, including fields this client has no use for.
const SOL = {
  additional_speed_tiers: ["fast", "ultrafast"],
  context_window: 400_000,
  default_reasoning_level: "low",
  default_service_tier: null,
  description: "Fast, go-to model.",
  display_name: "Sol",
  service_tiers: [
    { description: "2x speed, increased usage", id: "priority", name: "Fast" },
    { description: "The fastest available responses.", id: "ultrafast", name: "Ultrafast" },
  ],
  slug: "sol",
  supported_reasoning_levels: [
    { description: "Fast responses with lighter reasoning", effort: "low" },
    { description: "Balances speed and depth", effort: "medium" },
    { description: "A level newer than this client", effort: "ultra" },
  ],
  visibility: "list",
}

describe("listModels", () => {
  test("keeps listed models in the server's order, with their efforts and tiers", async () => {
    const { requests, result } = await list(() =>
      jsonResponse({
        models: [
          SOL,
          { ...SOL, display_name: "Hidden", slug: "hidden", visibility: "hide" },
          { display_name: "Astra", slug: "astra", visibility: "list" },
          { display_name: "No visibility", slug: "none" },
          { slug: "unnamed", visibility: "list" },
          { display_name: "No slug", visibility: "list" },
          "not a model",
        ],
      })
    )

    expect(valueOf(result)).toEqual([
      {
        defaultReasoningEffort: "low",
        description: "Fast, go-to model.",
        displayName: "Sol",
        reasoningEfforts: [
          { description: "Fast responses with lighter reasoning", effort: "low" },
          { description: "Balances speed and depth", effort: "medium" },
          { description: "A level newer than this client", effort: "ultra" },
        ],
        serviceTiers: [
          { description: "2x speed, increased usage", id: "priority", name: "Fast" },
          { description: "The fastest available responses.", id: "ultrafast", name: "Ultrafast" },
        ],
        slug: "sol",
      },
      {
        defaultReasoningEffort: null,
        description: null,
        displayName: "Astra",
        reasoningEfforts: [],
        serviceTiers: [],
        slug: "astra",
      },
      {
        defaultReasoningEffort: null,
        description: null,
        displayName: "unnamed",
        reasoningEfforts: [],
        serviceTiers: [],
        slug: "unnamed",
      },
    ])
    expect(requests[0]?.url).toBe(FAKE_ENDPOINTS.models)
    expect(requests[0]?.method).toBe("GET")
    expect(requests[0]?.redirect).toBe("error")
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer access-1")
    expect(requests[0]?.headers.get("accept")).toBe("application/json")
  })

  test("drops an effort or tier it cannot read without dropping the model", async () => {
    const { result } = await list(() =>
      jsonResponse({
        models: [
          {
            ...SOL,
            service_tiers: [{ name: "No id" }, { id: "priority" }],
            supported_reasoning_levels: ["low", { effort: "medium" }],
          },
        ],
      })
    )
    const [model] = valueOf(result)

    expect(model?.reasoningEfforts).toEqual([{ description: null, effort: "medium" }])
    expect(model?.serviceTiers).toEqual([{ description: null, id: "priority", name: "priority" }])
  })

  test("reports an error response as a typed error", async () => {
    const { result } = await list(() =>
      jsonResponse({ error: { code: "subscription_sharing_user_not_eligible" } }, 403)
    )

    expect(errorOf(result)).toMatchObject({
      kind: "not-eligible",
      requestId: "req_test",
      status: 403,
    })
  })

  test("reports a body without a model list as an invalid response", async () => {
    const { result } = await list(() => jsonResponse({ data: [] }))

    expect(errorOf(result)).toMatchObject({
      kind: "invalid-response",
      requestId: "req_test",
      status: 200,
    })
  })

  test("reports invalid JSON with the model list response's status and request id", async () => {
    const { result } = await list(
      () =>
        new Response("{", {
          headers: { "content-type": "application/json", "x-request-id": "req_malformed" },
        })
    )

    expect(errorOf(result)).toMatchObject({
      kind: "invalid-response",
      requestId: "req_malformed",
      status: 200,
    })
  })

  test("reports an unreachable API as a network error", async () => {
    const { result } = await list(() => Promise.reject(new TypeError("offline")))

    expect(errorOf(result)).toMatchObject({ kind: "network", retryable: true })
  })
})
