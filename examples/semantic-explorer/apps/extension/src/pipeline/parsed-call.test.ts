import { setTimeout as sleep } from "node:timers/promises"

import { describe, expect, test } from "vitest"

import { compactMovement } from "./compact-movement"
import { gistMovement } from "./gist-movement"
import { createLimiter } from "./limiter"
import { NO_USAGE } from "./model-stream"
import type { ModelStream } from "./model-stream"
import { parsedCall } from "./parsed-call"
import type { CallDeps } from "./parsed-call"
import { createScriptedStream } from "./scripted-stream"

const ignore = (): void => {
  // These tests only inspect the outcome and slot count.
}

const depsFor = (stream: ModelStream, signal = new AbortController().signal): CallDeps => ({
  blocks: [{ index: 1, kind: "text", level: 0, text: "Some text." }],
  idleMs: 60_000,
  limiter: createLimiter(1, ignore),
  loadImages: () => Promise.resolve(null),
  now: () => 0,
  signal,
  stream,
  streaming: true,
})

const observer = {
  events: ignore,
  firstDelta: ignore,
  requestSent: ignore,
}

const movement = { gist: "", heading: "Heading", id: 1, range: { end: 1, start: 1 } }

const brokenStreams: ModelStream[] = [
  () => {
    throw new Error("Could not start")
  },
  async function* disconnected() {
    yield { text: "[1] First words", type: "delta" }
    throw new Error("Socket closed")
  },
]

describe("parsed calls", () => {
  test("returns a newly granted slot without starting a request if the page has ended", async () => {
    const controller = new AbortController()
    const deps = depsFor(() => {
      throw new Error("Started a request after cancellation")
    }, controller.signal)
    const release = await deps.limiter.acquire(controller.signal)
    const result = gistMovement(deps, movement, observer)
    release?.()
    controller.abort()

    expect(await result).toMatchObject({ error: { kind: "cancelled" }, ok: false })
    expect(deps.limiter.inFlight()).toBe(0)
  })

  test("discards a buffered stream completion after cancellation and releases its slot", async () => {
    const controller = new AbortController()
    const scripted = createScriptedStream()
    const deps = depsFor(scripted.stream, controller.signal)
    const sent = Promise.withResolvers<null>()
    const result = gistMovement(deps, movement, {
      ...observer,
      requestSent: () => sent.resolve(null),
    })
    await sent.promise
    const [call] = scripted.calls
    call?.send("A gist.")
    call?.finish()
    controller.abort()
    expect(await result).toMatchObject({
      error: { kind: "cancelled" },
      ok: false,
    })
    expect(deps.limiter.inFlight()).toBe(0)
  })

  test.each(brokenStreams)(
    "a throwing stream returns an error and frees its slot",
    async (stream) => {
      const deps = depsFor(stream)
      expect(await compactMovement(deps, movement, movement.range, observer)).toMatchObject({
        error: { kind: "interrupted" },
        ok: false,
      })
      expect(deps.limiter.inFlight()).toBe(0)
    }
  )

  test.each(["code", "table", "heading"] as const)(
    "an empty compact part containing a required %s block cannot complete",
    async (kind) => {
      const deps = depsFor(async function* emptyResponse() {
        yield { type: "done", usage: NO_USAGE }
      })
      const section = { ...movement, range: { end: 2, start: 1 } }
      const part = { end: 2, start: 2 }
      const blocks = [...deps.blocks, { index: 2, kind, level: 2, text: "Source." }]
      expect(await compactMovement({ ...deps, blocks }, section, part, observer)).toMatchObject({
        error: { kind: "invalid-response" },
        ok: false,
      })
    }
  )

  test("a completed response that contains only whitespace cannot supply a gist", async () => {
    const deps = depsFor(async function* whitespaceOnly() {
      yield { text: "  \n", type: "delta" }
      yield { type: "done", usage: NO_USAGE }
    })
    expect(await gistMovement(deps, movement, observer)).toMatchObject({
      error: { kind: "invalid-response" },
      ok: false,
    })
  })
})

describe("a request that goes silent", () => {
  test("is given up on as a retryable failure, aborted, and its slot released", async () => {
    const scripted = createScriptedStream()
    const deps = { ...depsFor(scripted.stream), idleMs: 40 }
    const result = gistMovement(deps, movement, observer)
    await sleep(25)
    // Anything arriving counts as a sign of life and starts the wait over.
    scripted.calls[0]?.send("Some words")
    await sleep(25)
    expect(scripted.calls[0]?.open()).toBe(true)

    expect(await result).toMatchObject({
      error: { kind: "unavailable", retryable: true },
      ok: false,
    })
    expect(scripted.calls[0]?.open()).toBe(false)
    expect(deps.limiter.inFlight()).toBe(0)
  })

  test("is still cancelled, not failed, when the page ended first", async () => {
    const controller = new AbortController()
    const scripted = createScriptedStream()
    const deps = { ...depsFor(scripted.stream, controller.signal), idleMs: 40 }
    const result = gistMovement(deps, movement, observer)
    await sleep(5)
    controller.abort()
    expect(await result).toMatchObject({ error: { kind: "cancelled" }, ok: false })
    await sleep(60)
    expect(deps.limiter.inFlight()).toBe(0)
  })

  test("a response that completes in time is not touched by the watchdog afterwards", async () => {
    const scripted = createScriptedStream()
    const deps = { ...depsFor(scripted.stream), idleMs: 30 }
    const result = gistMovement(deps, movement, observer)
    await sleep(5)
    scripted.calls[0]?.send("A whole gist.\n")
    scripted.calls[0]?.finish()
    expect(await result).toMatchObject({ gist: "A whole gist.", ok: true })
    await sleep(50)
    expect(deps.limiter.inFlight()).toBe(0)
  })
})

describe("a request with web search", () => {
  const search = { input: "A point", instructions: "Explore it.", webSearch: true }
  const lines = { end: () => [], push: () => [] }

  test("stays alive while its search reports progress, past the plain silence budget", async () => {
    const scripted = createScriptedStream()
    const deps = { ...depsFor(scripted.stream), idleMs: 40 }
    const result = parsedCall(deps, search, lines, observer)
    await sleep(5)
    scripted.calls[0]?.search()
    // Progress every 30 ms, past the 40 ms a plain request would be given in all.
    await sleep(30)
    scripted.calls[0]?.progress()
    await sleep(30)
    scripted.calls[0]?.progress()
    await sleep(30)
    scripted.calls[0]?.progress()
    scripted.calls[0]?.send("- Found.\n")
    scripted.calls[0]?.finish()
    expect(await result).toMatchObject({ ok: true })
  })

  test("may stay silent twice as long as a request without", async () => {
    const plain = createScriptedStream()
    const searching = createScriptedStream()
    const quiet = parsedCall(
      { ...depsFor(plain.stream), idleMs: 40 },
      { ...search, webSearch: false },
      lines,
      observer
    )
    const patient = parsedCall(
      { ...depsFor(searching.stream), idleMs: 40 },
      search,
      lines,
      observer
    )
    await sleep(60)
    expect(plain.calls[0]?.open()).toBe(false)
    expect(searching.calls[0]?.open()).toBe(true)
    searching.calls[0]?.finish()
    expect(await quiet).toMatchObject({ error: { kind: "unavailable" }, ok: false })
    expect(await patient).toMatchObject({ ok: true })
  })
})
