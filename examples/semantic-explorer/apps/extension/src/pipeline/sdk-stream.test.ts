import { setTimeout as sleep } from "node:timers/promises"

import { createMemoryCredentialStore } from "@semantic-explorer/chatgpt/credential-store"
import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"
import { createSession } from "@semantic-explorer/chatgpt/session"
import {
  createFakeFetch,
  jsonResponse,
  streamedResponse,
  utf8,
} from "@semantic-explorer/chatgpt/testing"
import type { RecordedRequest } from "@semantic-explorer/chatgpt/testing"
import { z } from "@semantic-explorer/chatgpt/zod"
import { describe, expect, test } from "vitest"

import type { ModelRequest, ModelStreamEvent } from "./model-stream"
import { createSDKStream } from "./sdk-stream"
import type { ModelChoice } from "./sdk-stream"

const NOW_MS = 1_800_000_000_000

const sse = (...events: readonly string[]): Response =>
  streamedResponse(events.map((data) => utf8(`data: ${data}\n\n`)))

const delta = (text: string): string =>
  JSON.stringify({ delta: text, type: "response.output_text.delta" })

const COMPLETED = JSON.stringify({
  response: {
    usage: {
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 80 },
      output_tokens: 40,
    },
  },
  type: "response.completed",
})

const BLOCK_REQUEST: ModelRequest = { input: "[1] A block", instructions: "Outline it." }

// A web search event, which carries nothing the stream reads but its type.
const search = (type: string): string =>
  JSON.stringify({ item_id: "ws_1", output_index: 0, sequence_number: 1, type })

const sentBody = z.object({
  input: z.array(z.object({ content: z.string(), role: z.string() })),
  instructions: z.string(),
  model: z.string(),
  prompt_cache_key: z.string().optional(),
  reasoning: z.object({ effort: z.string() }).optional(),
  service_tier: z.string().optional(),
  store: z.boolean(),
  stream: z.boolean(),
})

const start = async (
  respond: (request: RecordedRequest) => Response,
  options: { readonly signedIn?: boolean; readonly choice?: Partial<ModelChoice> } = {}
) => {
  const store = createMemoryCredentialStore()
  if (options.signedIn ?? true) {
    await store.writeCredentials({
      accessToken: "access-1",
      clientId: "client-1",
      earliestRefreshAt: null,
      expiresAt: NOW_MS + 3_600_000,
      identity: { email: "zoe@example.com", name: null, sub: "user-1" },
      refreshToken: null,
      scopes: ["chatgpt.tokens.use.direct"],
    })
  }
  const service = createFakeFetch(respond)
  const session = createSession({
    fetch: service.fetch,
    lock: createInProcessLock(),
    now: () => NOW_MS,
    store,
  })
  const stream = createSDKStream(
    { fetch: service.fetch, session },
    { effort: null, model: "model-a", serviceTier: null, ...options.choice }
  )
  // What had been sent each time the stream said a request was issued.
  const sentAt: number[] = []
  const read = async (
    signal = new AbortController().signal,
    request: ModelRequest = BLOCK_REQUEST
  ): Promise<ModelStreamEvent[]> =>
    await Array.fromAsync(
      stream(request, signal, () => {
        sentAt.push(service.requests.length)
      })
    )
  return { read, sentAt, service }
}

describe("createSDKStream", () => {
  test("yields the text deltas and then the usage of the completed response", async () => {
    const { read } = await start(() => sse(delta("## 1..4 · He"), delta("ading\n"), COMPLETED))
    expect(await read()).toEqual([
      { text: "## 1..4 · He", type: "delta" },
      { text: "ading\n", type: "delta" },
      { type: "done", usage: { cachedInputTokens: 80, inputTokens: 120, outputTokens: 40 } },
    ])
  })

  test("sends a streamed, unstored request with the input as a list and only the chosen options", async () => {
    const plain = await start(() => sse(COMPLETED))
    await plain.read()
    const [request] = plain.service.requests
    expect(new URL(request?.url ?? "").pathname).toBe("/v1/responses")
    expect(request?.headers.get("authorization")).toBe("Bearer access-1")
    expect(sentBody.parse(JSON.parse(request?.body ?? ""))).toEqual({
      input: [{ content: "[1] A block", role: "user" }],
      instructions: "Outline it.",
      model: "model-a",
      store: false,
      stream: true,
    })

    const chosen = await start(() => sse(COMPLETED), {
      choice: { effort: "light", serviceTier: "quick" },
    })
    await chosen.read()
    expect(sentBody.parse(JSON.parse(chosen.service.requests[0]?.body ?? ""))).toMatchObject({
      reasoning: { effort: "light" },
      service_tier: "quick",
    })
  })

  test("sends images after content and before the task input, and passes promptCacheKey + webSearch", async () => {
    const { read, service } = await start(() => sse(COMPLETED))
    await read(undefined, {
      content: "<content>\n[1] (image 1) A chart\n</content>",
      images: ["data:image/jpeg;base64,AAAA", "data:image/jpeg;base64,BBBB"],
      input: "<instructions>\nOutline it.\n</instructions>",
      instructions: "<context>\nContext.\n</context>",
      promptCacheKey: "osz:page:1234",
      webSearch: true,
    })
    expect(JSON.parse(service.requests[0]?.body ?? "")).toMatchObject({
      input: [
        {
          content: [
            { text: "<content>\n[1] (image 1) A chart\n</content>", type: "input_text" },
            { detail: "auto", image_url: "data:image/jpeg;base64,AAAA", type: "input_image" },
            { detail: "auto", image_url: "data:image/jpeg;base64,BBBB", type: "input_image" },
            { text: "<instructions>\nOutline it.\n</instructions>", type: "input_text" },
          ],
          role: "user",
        },
      ],
      prompt_cache_key: "osz:page:1234",
      tools: [{ type: "web_search" }],
    })
  })

  test("joins content and task input into one string when there are no images", async () => {
    const { read, service } = await start(() => sse(COMPLETED))
    await read(undefined, {
      content: "<content>\n[1] A block\n</content>",
      input: "<instructions>\nOutline it.\n</instructions>",
      instructions: "<context>\nContext.\n</context>",
      promptCacheKey: "osz:page:abcd",
    })
    expect(sentBody.parse(JSON.parse(service.requests[0]?.body ?? ""))).toEqual({
      input: [
        {
          content:
            "<content>\n[1] A block\n</content>\n\n<instructions>\nOutline it.\n</instructions>",
          role: "user",
        },
      ],
      instructions: "<context>\nContext.\n</context>",
      model: "model-a",
      prompt_cache_key: "osz:page:abcd",
      store: false,
      stream: true,
    })
  })

  test("reports searching once, at the first web search event, before the text", async () => {
    const { read } = await start(() =>
      sse(
        search("response.web_search_call.in_progress"),
        search("response.web_search_call.searching"),
        search("response.web_search_call.completed"),
        delta("- A"),
        COMPLETED
      )
    )
    expect(await read()).toEqual([
      { type: "searching" },
      // Each later search event is a sign of life for the watchdog, not another search.
      { type: "progress" },
      { type: "progress" },
      { text: "- A", type: "delta" },
      { type: "done", usage: { cachedInputTokens: 80, inputTokens: 120, outputTokens: 40 } },
    ])
  })

  test("ends with the typed error when the request is refused", async () => {
    const { read } = await start(() =>
      jsonResponse({ error: { code: "subscription_sharing_usage_limit_exceeded" } }, 429)
    )
    const events = await read()
    expect(events.length).toBe(1)
    expect(events[0]).toMatchObject({
      error: { kind: "usage-limit", usageURL: "https://chatgpt.com/settings/usage" },
      type: "error",
    })
  })

  test("ends with the typed error when the response fails after some text", async () => {
    const failed = JSON.stringify({
      response: { error: { code: "server_error", message: "It broke." } },
      type: "response.failed",
    })
    const { read } = await start(() => sse(delta("## 1..4"), failed))
    const events = await read()
    expect(events[0]).toEqual({ text: "## 1..4", type: "delta" })
    expect(events[1]).toMatchObject({ type: "error" })
    expect(events.length).toBe(2)
  })

  test("a stream that closes without completing is interrupted", async () => {
    const { read } = await start(() => sse(delta("## 1..4")))
    const events = await read()
    expect(events.at(-1)).toMatchObject({ error: { kind: "interrupted" }, type: "error" })
  })

  test("signed out, it ends with that error, sends nothing and reports nothing sent", async () => {
    const { read, sentAt, service } = await start(() => sse(COMPLETED), { signedIn: false })
    expect(await read()).toMatchObject([{ error: { kind: "signed-out" }, type: "error" }])
    expect(service.requests).toEqual([])
    expect(sentAt).toEqual([])
  })

  test("reports the request as sent once, when it is issued and not before", async () => {
    const { read, sentAt } = await start(() => sse(delta("## 1..4"), COMPLETED))
    await read()
    // Called from inside the fetch, before the fake service had recorded the request.
    expect(sentAt).toEqual([0])
  })

  test("a request stopped while its token is still on the way ends at once and sends nothing", async () => {
    const service = createFakeFetch(() => sse(COMPLETED))
    const stalled = Promise.withResolvers<{ readonly ok: true; readonly value: string }>()
    const session = createSession({
      fetch: service.fetch,
      lock: createInProcessLock(),
      now: () => NOW_MS,
      store: createMemoryCredentialStore(),
    })
    const stream = createSDKStream(
      { fetch: service.fetch, session: { ...session, accessToken: () => stalled.promise } },
      { effort: null, model: "model-a", serviceTier: null }
    )
    const controller = new AbortController()
    const events = Array.fromAsync(stream(BLOCK_REQUEST, controller.signal, () => null))
    await sleep(5)
    controller.abort()
    expect(await events).toMatchObject([{ error: { kind: "cancelled" }, type: "error" }])
    // The refresh finishing later does not send the request after all.
    stalled.resolve({ ok: true, value: "late-token" })
    await sleep(5)
    expect(service.requests).toEqual([])
  })

  test("defaults cached input tokens to zero when input_tokens_details is omitted", async () => {
    const withoutDetails = JSON.stringify({
      response: { usage: { input_tokens: 50, output_tokens: 12 } },
      type: "response.completed",
    })
    const { read } = await start(() => sse(withoutDetails))
    expect(await read()).toEqual([
      { type: "done", usage: { cachedInputTokens: 0, inputTokens: 50, outputTokens: 12 } },
    ])
  })

  test("an aborted request ends as cancelled", async () => {
    const { read } = await start(() => sse(COMPLETED))
    expect(await read(AbortSignal.abort())).toMatchObject([
      { error: { kind: "cancelled" }, type: "error" },
    ])
  })
})
