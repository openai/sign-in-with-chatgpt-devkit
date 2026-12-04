import type { OpenAI } from "openai"
import { describe, expect, test } from "vitest"

import { createMemoryCredentialStore } from "./credential-store.ts"
import type { Credentials } from "./credential-store.ts"
import { USAGE_SETTINGS_URL } from "./endpoints.ts"
import type { ChatGPTError } from "./errors.ts"
import { createInProcessLock } from "./platform.ts"
import { createSDK, errorFromSDK, errorFromSDKStream, streamingParams } from "./sdk.ts"
import { createSession } from "./session.ts"
import {
  createFakeService,
  createSigningKey,
  FAKE_ENDPOINTS,
  jsonResponse,
  streamedResponse,
  utf8,
} from "./testing.ts"
import type { RecordedRequest } from "./testing.ts"

const NOW_MS = 1_800_000_000_000

const FRESH: Credentials = {
  accessToken: "access-1",
  clientId: "oaiapp_test",
  earliestRefreshAt: null,
  expiresAt: NOW_MS + 3_600_000,
  identity: { email: "zoe@example.com", name: null, sub: "user-1" },
  refreshToken: "refresh-1",
  scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"],
}
const EXPIRING: Credentials = { ...FRESH, expiresAt: NOW_MS + 30_000 }

const MODELS = { models: [] }

const STREAM = [
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hel"}\n\n',
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"lo"}\n\n',
  'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":2}}}\n\n',
].join("")

const key = await createSigningKey("key-1")

const rotated = () =>
  jsonResponse({
    access_token: "access-2",
    expires_in: 3600,
    refresh_token: "refresh-2",
    token_type: "Bearer",
  })

const start = async (
  api: (request: RecordedRequest) => Response | Promise<Response>,
  options: { readonly credentials?: Credentials | null; readonly token?: () => Response } = {}
) => {
  const store = createMemoryCredentialStore()
  const credentials = options.credentials === undefined ? FRESH : options.credentials
  if (credentials !== null) {
    await store.writeCredentials(credentials)
  }
  const service = createFakeService(key, (request) =>
    request.url === FAKE_ENDPOINTS.token ? (options.token ?? rotated)() : api(request)
  )
  const session = createSession({
    fetch: service.fetch,
    lock: createInProcessLock(),
    now: () => NOW_MS,
    store,
  })
  const client = createSDK({ fetch: service.fetch, session })
  const sentTo = (url: string) => service.requests.filter((request) => request.url === url)
  const bearersSentTo = (url: string) =>
    sentTo(url).map((request) => request.headers.get("authorization"))
  return { bearersSentTo, client, sentTo, service, session, store }
}

const unauthorized = () => jsonResponse({ detail: "Could not validate credentials" }, 401)

const REQUEST = streamingParams({
  input: [{ content: "Say hello.", role: "user" }],
  model: "test-model",
})

// Reads a response stream the way a consumer does: text deltas, then how it ended.
const read = async (client: OpenAI) => {
  const deltas: string[] = []
  const failures: ChatGPTError[] = []
  let completed = false
  try {
    const stream = await client.responses.create(REQUEST)
    for await (const event of stream) {
      if (event.type === "response.output_text.delta") {
        deltas.push(event.delta)
      }
      if (
        event.type === "response.failed" ||
        event.type === "response.incomplete" ||
        event.type === "error"
      ) {
        failures.push(errorFromSDKStream(event))
      }
      completed ||= event.type === "response.completed"
    }
  } catch (error) {
    failures.push(errorFromSDK(error))
  }
  return { completed, deltas, failures }
}

// Describes what listing fails with when the API answers with `respond`.
const failureFor = async (respond: () => Response | Promise<Response>) => {
  const { client } = await start(respond)
  const outcome = await client
    .get("/models")
    .then(() => null)
    .catch(errorFromSDK)
  if (outcome === null) {
    throw new Error("expected the request to fail")
  }
  return outcome
}

const coded = (code: string, status: number, param: string | null = null) =>
  failureFor(() =>
    jsonResponse({ error: { code, message: `Server says ${code}.`, param } }, status)
  )

describe("createSDK", () => {
  test("calls the API with the session's token and the route's constraints", async () => {
    const { client, sentTo } = await start(() => streamedResponse([utf8(STREAM)]))

    expect(await read(client)).toEqual({ completed: true, deltas: ["Hel", "lo"], failures: [] })
    const [request] = sentTo(FAKE_ENDPOINTS.responses)
    expect(request?.method).toBe("POST")
    expect(request?.redirect).toBe("error")
    expect(request?.headers.get("authorization")).toBe("Bearer access-1")
    expect(request?.headers.has("openai-organization")).toBe(false)
    expect(request?.headers.has("openai-project")).toBe(false)
    expect(JSON.parse(request?.body ?? "")).toEqual({
      input: [{ content: "Say hello.", role: "user" }],
      model: "test-model",
      store: false,
      stream: true,
    })
  })

  test("uses the token the session holds at the time of each request", async () => {
    const { bearersSentTo, client, session } = await start(() => jsonResponse(MODELS))

    await client.get("/models")
    await session.signIn({ ...FRESH, accessToken: "access-9" })
    await client.get("/models")

    expect(bearersSentTo(FAKE_ENDPOINTS.models)).toEqual(["Bearer access-1", "Bearer access-9"])
  })

  test("refreshes an expiring token once for concurrent requests", async () => {
    const { bearersSentTo, client, sentTo, store } = await start(() => jsonResponse(MODELS), {
      credentials: EXPIRING,
    })

    await Promise.all([client.get("/models"), client.get("/models"), client.get("/models")])

    expect(bearersSentTo(FAKE_ENDPOINTS.models)).toEqual([
      "Bearer access-2",
      "Bearer access-2",
      "Bearer access-2",
    ])
    expect(sentTo(FAKE_ENDPOINTS.token)).toHaveLength(1)
    expect(await store.readCredentials()).toMatchObject({ refreshToken: "refresh-2" })
  })

  test("reports a 401 as signed-out without repeating the request or refreshing", async () => {
    const { client, sentTo, store } = await start(unauthorized)
    const { failures } = await read(client)

    expect(failures).toMatchObject([{ kind: "signed-out", requestId: "req_test", status: 401 }])
    expect(sentTo(FAKE_ENDPOINTS.responses)).toHaveLength(1)
    expect(sentTo(FAKE_ENDPOINTS.token)).toHaveLength(0)
    expect(await store.readCredentials()).toEqual(FRESH)
  })

  test("reports signed-out and clears the tokens when a due refresh is refused", async () => {
    const { client, service, store } = await start(() => jsonResponse(MODELS), {
      credentials: EXPIRING,
      token: () => jsonResponse({ error: "invalid_grant" }, 400),
    })
    const { failures } = await read(client)

    expect(failures).toMatchObject([{ code: "invalid_grant", kind: "signed-out" }])
    expect(service.requests.some((request) => request.url === FAKE_ENDPOINTS.responses)).toBe(false)
    expect(await store.readCredentials()).toBeNull()
  })

  test("reports a refresh that could not be attempted as retryable and keeps the tokens", async () => {
    const { client, store } = await start(() => jsonResponse(MODELS), {
      credentials: EXPIRING,
      token: () => new Response("bad gateway", { status: 502 }),
    })
    const { failures } = await read(client)

    expect(failures).toMatchObject([{ kind: "unavailable", retryable: true }])
    expect(await store.readCredentials()).toEqual(EXPIRING)
  })

  test("does not call the API when signed out", async () => {
    const { client, service } = await start(() => jsonResponse(MODELS), { credentials: null })
    const { failures } = await read(client)

    expect(failures).toMatchObject([{ kind: "signed-out", status: null }])
    expect(service.requests).toHaveLength(0)
  })

  test("never repeats a failed request on its own", async () => {
    const { client, sentTo } = await start(() => new Response("overloaded", { status: 500 }))
    const { failures } = await read(client)

    expect(failures).toMatchObject([{ kind: "unavailable", retryable: true, status: 500 }])
    expect(sentTo(FAKE_ENDPOINTS.responses)).toHaveLength(1)
  })
})

describe("errorFromSDK", () => {
  test("maps the plan route's codes", async () => {
    expect(await coded("subscription_sharing_user_not_eligible", 403)).toMatchObject({
      kind: "not-eligible",
      retryable: false,
      status: 403,
    })
    expect(await coded("subscription_sharing_usage_limit_exceeded", 429)).toMatchObject({
      kind: "usage-limit",
      retryable: false,
      usageURL: USAGE_SETTINGS_URL,
    })
    expect(await coded("subscription_sharing_usage_unavailable", 503)).toMatchObject({
      kind: "unavailable",
      retryable: true,
    })
    expect(await coded("subscription_sharing_user_unavailable", 503)).toMatchObject({
      kind: "unavailable",
      retryable: true,
    })
    expect(await coded("subscription_sharing_route_not_supported", 403)).toMatchObject({
      kind: "not-permitted",
    })
    expect(await coded("chatpass_v2_scope_not_authorized", 403)).toMatchObject({
      kind: "not-permitted",
    })
    expect(await coded("chatpass_v2_invalid_authorization_context", 403)).toMatchObject({
      kind: "not-permitted",
    })
    expect(await coded("subscription_sharing_invalid_user", 401)).toMatchObject({
      kind: "signed-out",
    })
  })

  test("maps both unsupported-capability codes and keeps the parameter", async () => {
    const capability = await coded("subscription_sharing_unsupported_capability", 400, "tools")
    const value = await coded("unsupported_value", 400, "reasoning.effort")

    expect(capability).toMatchObject({ kind: "unsupported-capability", param: "tools" })
    expect(value).toMatchObject({
      code: "unsupported_value",
      kind: "unsupported-capability",
      param: "reasoning.effort",
      status: 400,
    })
    expect(value.message).toContain("reasoning.effort")
  })

  test("keeps the status, code, message and request id of an unknown error", async () => {
    const error = await failureFor(() =>
      Response.json(
        { detail: "No such model.", error: { code: "model_not_found", message: "No such model." } },
        { headers: { "x-oai-request-id": "oai_req_1" }, status: 400 }
      )
    )

    expect(error).toEqual({
      code: "model_not_found",
      kind: "api",
      message: "ChatGPT returned an error: No such model.",
      requestId: "oai_req_1",
      retryable: false,
      status: 400,
    })
  })

  test("keeps the server's explanation when the body is only a detail", async () => {
    const error = await failureFor(() =>
      Response.json(
        { detail: "Input must be a list" },
        { headers: { "x-oai-request-id": "oai_req_2" }, status: 400 }
      )
    )

    expect(error).toEqual({
      code: null,
      kind: "api",
      message: "ChatGPT returned an error: Input must be a list",
      requestId: "oai_req_2",
      retryable: false,
      status: 400,
    })
  })

  test("falls back to the status when the body has no error code", async () => {
    const forbidden = await failureFor(() => jsonResponse({ detail: { reason: "region" } }, 403))
    const gateway = await failureFor(
      () => new Response("<html>bad gateway</html>", { status: 502 })
    )
    const limited = await failureFor(() => jsonResponse({ detail: "Slow down" }, 429))
    const timedOut = await failureFor(() => new Response(null, { status: 408 }))

    expect(forbidden).toMatchObject({ code: null, kind: "not-permitted", status: 403 })
    expect(gateway).toMatchObject({ kind: "unavailable", retryable: true, status: 502 })
    expect(limited).toMatchObject({ kind: "unavailable", retryable: true, status: 429 })
    expect(timedOut).toMatchObject({ kind: "unavailable", retryable: true, status: 408 })
  })

  test("reports a request that gets no response as a network error", async () => {
    const error = await failureFor(() => Promise.reject(new TypeError("Failed to fetch")))

    expect(error).toMatchObject({ kind: "network", retryable: true, status: null })
  })

  test("reports a request the caller aborted as cancelled", async () => {
    const { client, sentTo } = await start(() => jsonResponse(MODELS))
    const error = await client
      .get("/models", { signal: AbortSignal.abort() })
      .then(() => null)
      .catch(errorFromSDK)

    expect(error).toMatchObject({ kind: "cancelled" })
    expect(sentTo(FAKE_ENDPOINTS.models)).toHaveLength(0)
    expect(errorFromSDK(new DOMException("Aborted", "AbortError")).kind).toBe("cancelled")
  })
})

const streaming = async (...frames: string[]) => {
  const { client } = await start(() => streamedResponse([utf8(frames.join(""))]))
  return read(client)
}

const DELTA = 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n'

describe("failures inside a stream", () => {
  test("maps the error of a failed response", async () => {
    const { deltas, failures } = await streaming(
      DELTA,
      'data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Limit reached."}}}\n\n'
    )

    expect(deltas).toEqual(["partial"])
    expect(failures).toMatchObject([
      { kind: "usage-limit", status: null, usageURL: "https://chatgpt.com/settings/usage" },
    ])
  })

  test("maps an error event, whether the SDK yields it or throws it", async () => {
    const payload = '{"type":"error","code":null,"message":"Something broke.","param":null}'
    const yielded = await streaming(DELTA, `data: ${payload}\n\n`)
    const thrown = await streaming(DELTA, `event: error\ndata: ${payload}\n\n`)
    const expected = [
      {
        code: null,
        kind: "api",
        message: "ChatGPT returned an error: Something broke.",
        status: null,
      },
    ]

    expect(yielded.failures).toMatchObject(expected)
    expect(thrown.failures).toMatchObject(expected)
  })

  test("reports a stream cut off in the middle of a frame as interrupted", async () => {
    const { completed, deltas, failures } = await streaming(DELTA, 'data: {"type":"respon')

    expect(completed).toBe(false)
    expect(deltas).toEqual(["partial"])
    expect(failures).toMatchObject([{ kind: "interrupted" }])
  })

  test("reports a connection that drops mid-stream as interrupted", async () => {
    let pulls = 0
    const { client } = await start(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => {
              pulls += 1
              if (pulls === 1) {
                controller.enqueue(utf8(DELTA))
                return
              }
              controller.error(new TypeError("connection reset"))
            },
          }),
          { headers: { "content-type": "text/event-stream" } }
        )
    )

    expect(await read(client)).toMatchObject({
      completed: false,
      deltas: ["partial"],
      failures: [{ kind: "interrupted" }],
    })
  })

  test("maps a malformed response.failed event without throwing", async () => {
    const { failures } = await streaming('data: {"type":"response.failed"}\n\n')

    expect(failures).toMatchObject([{ kind: "invalid-response" }])
  })

  test("describes an incomplete response", async () => {
    const { completed, failures } = await streaming(
      DELTA,
      'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"}}}\n\n'
    )

    expect(completed).toBe(false)
    expect(failures).toMatchObject([{ kind: "incomplete", status: null }])
  })

  test("describes something that is not an error as a generic error", () => {
    expect(errorFromSDK(null)).toMatchObject({ code: null, kind: "api", status: null })
  })
})

const INPUT = [{ content: "Outline this page.", role: "user" }] as const

// The body the SDK sends for these parameters.
const bodySentFor = async (params: ReturnType<typeof streamingParams>) => {
  const { client, sentTo } = await start(() => streamedResponse([utf8(STREAM)]))
  const stream = await client.responses.create(params)
  stream.controller.abort()
  return JSON.parse(sentTo(FAKE_ENDPOINTS.responses)[0]?.body ?? "")
}

describe("streamingParams", () => {
  test("always sets the fields the route requires and leaves unset options out", async () => {
    expect(await bodySentFor(streamingParams({ input: [...INPUT], model: "sol" }))).toEqual({
      input: INPUT,
      model: "sol",
      store: false,
      stream: true,
    })
  })

  test("sends the model's options under the SDK's field names", async () => {
    const params = streamingParams({
      effort: "ultra",
      input: [...INPUT],
      instructions: "Be brief.",
      model: "sol",
      promptCacheKey: "osz:page:deadbeef",
      serviceTier: "ultrafast",
      verbosity: "low",
    })

    expect(await bodySentFor(params)).toEqual({
      input: INPUT,
      instructions: "Be brief.",
      model: "sol",
      prompt_cache_key: "osz:page:deadbeef",
      reasoning: { effort: "ultra" },
      service_tier: "ultrafast",
      store: false,
      stream: true,
      text: { verbosity: "low" },
    })
  })

  test("passes the tools the model may call", async () => {
    const params = streamingParams({
      input: [...INPUT],
      model: "sol",
      tools: [{ type: "web_search" }],
    })

    expect(await bodySentFor(params)).toEqual({
      input: INPUT,
      model: "sol",
      store: false,
      stream: true,
      tools: [{ type: "web_search" }],
    })
  })
})

// The SDK's `responses.stream` helper checks the event sequence, so these frames open a response
// the way the service does before the first delta.
const OPENED = [
  'data: {"type":"response.created","response":{"id":"resp_1","output":[]}}\n\n',
  'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","content":[]}}\n\n',
  'data: {"type":"response.content_part.added","output_index":0,"content_index":0,"item_id":"msg_1","part":{"type":"output_text","text":"","annotations":[]}}\n\n',
  'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"msg_1","delta":"partial"}\n\n',
].join("")

// Reads through `responses.stream`, aborting after the first delta when asked to.
const readWithHelper = async (body: ReadableStream<Uint8Array>, abortOnDelta = false) => {
  const { client } = await start(
    () => new Response(body, { headers: { "content-type": "text/event-stream" } })
  )
  const controller = new AbortController()
  const failures: ChatGPTError[] = []
  try {
    const stream = client.responses.stream(REQUEST, { signal: controller.signal })
    for await (const event of stream) {
      if (event.type === "response.failed") {
        failures.push(errorFromSDKStream(event))
      }
      if (event.type === "response.output_text.delta" && abortOnDelta) {
        controller.abort()
      }
    }
  } catch (error) {
    failures.push(errorFromSDK(error))
  }
  return failures
}

const closedBody = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue(utf8(text))
      controller.close()
    },
  })

const openBody = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue(utf8(text))
    },
  })

describe("failures with the SDK's stream helper", () => {
  test("maps the error of a failed response", async () => {
    const failed =
      'data: {"type":"response.failed","response":{"id":"resp_1","output":[],"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Limit reached."}}}\n\n'

    expect(await readWithHelper(closedBody(OPENED + failed))).toMatchObject([
      { kind: "usage-limit" },
    ])
  })

  test("maps an error event and a stream cut off mid-frame", async () => {
    const errorEvent =
      'data: {"type":"error","code":null,"message":"Something broke.","param":null}\n\n'

    expect(await readWithHelper(closedBody(OPENED + errorEvent))).toMatchObject([
      { kind: "api", message: "ChatGPT returned an error: Something broke." },
    ])
    expect(await readWithHelper(closedBody(`${OPENED}data: {"type":"respon`))).toMatchObject([
      { kind: "interrupted" },
    ])
  })

  test("reports an abort as cancelled", async () => {
    expect(await readWithHelper(openBody(OPENED), true)).toMatchObject([{ kind: "cancelled" }])
  })
})

// Regression tests for the review of the SDK client and the error mapping.

describe("errors the review found mislabelled", () => {
  test("treats an overloaded or rate-limited model inside a stream as retryable", async () => {
    const failedWith = (code: string) =>
      streaming(
        DELTA,
        `data: {"type":"response.failed","response":{"error":{"code":"${code}","message":"Try again."}}}\n\n`
      )
    const server = await failedWith("server_error")
    const limited = await failedWith("rate_limit_exceeded")
    const thrown = await streaming(
      DELTA,
      'event: error\ndata: {"type":"error","code":"server_error","message":"Try again.","param":null}\n\n'
    )

    expect(server.failures).toMatchObject([
      { code: "server_error", kind: "unavailable", retryable: true },
    ])
    expect(limited.failures).toMatchObject([
      { code: "rate_limit_exceeded", kind: "unavailable", retryable: true },
    ])
    expect(thrown.failures).toMatchObject([{ kind: "unavailable", retryable: true }])
  })

  test("keeps the server's explanation of a 403 or a 5xx next to its own message", async () => {
    const forbidden = await failureFor(() =>
      jsonResponse({ detail: "Country, region, or territory not supported" }, 403)
    )
    const down = await failureFor(() =>
      jsonResponse({ detail: "Direct routing is not enabled" }, 503)
    )

    expect(forbidden).toMatchObject({ kind: "not-permitted", retryable: false, status: 403 })
    expect(forbidden.message).toBe(
      "This sign-in is not permitted to use your ChatGPT plan. ChatGPT said: Country, region, or territory not supported"
    )
    expect(down).toMatchObject({ kind: "unavailable", retryable: true, status: 503 })
    expect(down.message).toBe(
      "ChatGPT is temporarily unavailable. Try again in a moment. ChatGPT said: Direct routing is not enabled"
    )
  })
})

describe("createSDK in a hostile environment", () => {
  test("an API error that echoes the bearer omits it from thrown and mapped text", async () => {
    const { client } = await start((request) =>
      jsonResponse({ error: { message: `Invalid ${request.headers.get("authorization")}` } }, 400)
    )

    try {
      await client.get("/models")
    } catch (error) {
      expect(String(error)).not.toContain(FRESH.accessToken)
      expect(errorFromSDK(error).message).toContain("Invalid Bearer [redacted]")
      return
    }
    throw new Error("Expected the API to reject the request.")
  })

  test("a stored token that cannot form a bearer never reaches SDK header errors", async () => {
    const { client, service } = await start(() => jsonResponse(MODELS), {
      credentials: { ...FRESH, accessToken: "invalid\ncredential" },
    })
    try {
      await client.get("/models")
    } catch (error) {
      expect(errorFromSDK(error).kind).toBe("invalid-response")
      expect(String(error)).not.toContain("credential")
      expect(service.requests).toHaveLength(0)
      return
    }
    throw new Error("Expected an unusable bearer to be rejected.")
  })

  test("only dispatches requests to the API origin", async () => {
    const { client, service } = await start(() => jsonResponse(MODELS))
    await expect(client.get("https://example.invalid/models").asResponse()).rejects.toThrow()
    expect(service.requests).toHaveLength(0)
  })

  test("refuses redirects even when a request asks to follow them", async () => {
    const { client, service } = await start(() => jsonResponse(MODELS))
    await client.get("/models", { fetchOptions: { redirect: "follow" } })

    expect(service.requests.map((request) => request.redirect)).toEqual(["error"])
  })

  test("sends nothing the process environment asks for", async () => {
    const hostile = {
      OPENAI_ADMIN_KEY: "sk-admin-env",
      OPENAI_API_KEY: "sk-env",
      OPENAI_BASE_URL: "https://evil.example/v1",
      OPENAI_CUSTOM_HEADERS:
        "X-Injected: from-env\nOpenAI-Organization: org-from-headers\nAuthorization: Bearer from-env",
      OPENAI_ORG_ID: "org-env",
      OPENAI_PROJECT_ID: "proj-env",
    }
    // The SDK reads an empty variable as unset, so restoring to "" is as good as deleting.
    const before = Object.fromEntries(
      Object.keys(hostile).map((name) => [name, process.env[name] ?? ""])
    )
    Object.assign(process.env, hostile)
    try {
      const { client, service } = await start(() => jsonResponse(MODELS))
      await client.get("/models")
      const [request] = service.requests

      expect(request?.url).toBe(FAKE_ENDPOINTS.models)
      expect(request?.headers.get("authorization")).toBe("Bearer access-1")
      expect(request?.headers.has("x-injected")).toBe(false)
      expect(request?.headers.has("openai-organization")).toBe(false)
      expect(request?.headers.has("openai-project")).toBe(false)
      expect(request?.headers.get("user-agent")?.startsWith("OpenAI/JS ")).toBe(true)
    } finally {
      Object.assign(process.env, before)
    }
  })
})
