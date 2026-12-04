import { setTimeout as sleep } from "node:timers/promises"

import type { Block } from "@semantic-explorer/outline/block"
import { describe, expect, test } from "vitest"

import { gistMovement } from "./gist-movement"
import type { ImageSource } from "./image-loader"
import { createLimiter } from "./limiter"
import type { CallDeps } from "./parsed-call"
import { createScriptedStream } from "./scripted-stream"

const BLOCKS: Block[] = [
  { index: 1, kind: "heading", level: 2, text: "Results" },
  { index: 2, kind: "image", level: 0, src: "https://a.example/chart.png", text: "A chart" },
  { index: 3, kind: "text", level: 0, text: "The chart shows growth." },
]

const MOVEMENT = { gist: "", heading: "Results", id: 1, range: { end: 3, start: 1 } }

const ignore = (): void => {
  // Only the request is inspected.
}

const observer = { events: ignore, firstDelta: ignore, requestSent: ignore }

// Sends one gist call over a section with an image, and returns the request it made.
const requestWith = async (loadImages: ImageSource) => {
  const scripted = createScriptedStream()
  const deps: CallDeps = {
    blocks: BLOCKS,
    idleMs: 60_000,
    limiter: createLimiter(1, ignore),
    loadImages,
    now: () => 0,
    signal: new AbortController().signal,
    stream: scripted.stream,
    streaming: true,
  }
  const ended = gistMovement(deps, MOVEMENT, observer)
  await sleep(0)
  const [call] = scripted.calls
  call?.send("Growth, shown in a chart.")
  call?.finish()
  await ended
  return call?.request
}

describe("images in a request", () => {
  test("go between content and task, numbered as content numbers them, with a cache key", async () => {
    const asked: number[] = []
    const request = await requestWith((images) => {
      asked.push(...images.map((image) => image.index))
      return Promise.resolve(["data:image/jpeg;base64,AAAA"])
    })
    expect(asked).toEqual([2])
    expect(request?.images).toEqual(["data:image/jpeg;base64,AAAA"])
    expect(request?.content).toContain("(image 1)")
    expect(request?.promptCacheKey).toMatch(/^osz:page:[0-9a-f]{16}$/u)
  })

  test("that cannot all be loaded leave the request as text, with no image numbers in it", async () => {
    const request = await requestWith(() => Promise.resolve(null))
    expect(request?.images).toBeUndefined()
    expect(request?.content).not.toContain("(image 1)")
    expect(request?.content).toContain("A chart")
    expect(request?.promptCacheKey).toMatch(/^osz:page:[0-9a-f]{16}$/u)
  })
})
