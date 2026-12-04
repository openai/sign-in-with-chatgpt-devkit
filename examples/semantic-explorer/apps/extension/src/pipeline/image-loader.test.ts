import { setTimeout as sleep } from "node:timers/promises"

import { describe, expect, test } from "vitest"

import { createImageLoader, MAX_IMAGE_CHARS } from "./image-loader"
import type { ImageLoaderDeps } from "./image-loader"

const jpeg = (name: string): string => `data:image/jpeg;base64,${name}`

// A loader whose sources a test scripts: which URLs fetch, and which blocks the page can hand over.
const scripted = (
  options: {
    readonly fetches?: ReadonlyMap<string, string>
    readonly page?: ReadonlyMap<number, string>
    readonly deadlineMs?: number
    readonly hold?: Promise<unknown>
  } = {}
) => {
  const fetched: string[] = []
  const asked: number[] = []
  const deps: ImageLoaderDeps = {
    deadlineMs: options.deadlineMs ?? 1000,
    decode: async (blob) => await blob.text(),
    fetchImage: async (src) => {
      fetched.push(src)
      await options.hold
      const body = options.fetches?.get(src)
      if (body === undefined) {
        throw new Error("Not found")
      }
      return new Blob([body])
    },
    fromPage: (index) => {
      asked.push(index)
      return Promise.resolve(options.page?.get(index) ?? null)
    },
    signal: new AbortController().signal,
  }
  return { asked, fetched, load: createImageLoader(deps) }
}

const { signal } = new AbortController()

describe("createImageLoader", () => {
  test("fetches each image, in order, and asks the page only for those it could not fetch", async () => {
    const { asked, load } = scripted({
      fetches: new Map([["https://a.example/1.png", jpeg("one")]]),
      page: new Map([[7, jpeg("seven")]]),
    })
    const images = [
      { index: 3, src: "https://a.example/1.png" },
      { index: 7, src: "https://b.example/tainted.png" },
    ]
    expect(await load(images, signal)).toEqual([jpeg("one"), jpeg("seven")])
    expect(asked).toEqual([7])
  })

  test("one image that cannot be had fails the whole request", async () => {
    const { load } = scripted({ fetches: new Map([["https://a.example/1.png", jpeg("one")]]) })
    const images = [
      { index: 3, src: "https://a.example/1.png" },
      { index: 9, src: "https://a.example/missing.png" },
    ]
    expect(await load(images, signal)).toBeNull()
  })

  test("an image too large to send counts as one that could not be had", async () => {
    const huge = jpeg("x".repeat(MAX_IMAGE_CHARS))
    const { load } = scripted({ fetches: new Map([["https://a.example/huge.png", huge]]) })
    expect(await load([{ index: 1, src: "https://a.example/huge.png" }], signal)).toBeNull()
  })

  test("each block is loaded once per session, whichever requests ask for it", async () => {
    const { fetched, load } = scripted({
      fetches: new Map([["https://a.example/1.png", jpeg("one")]]),
    })
    const image = { index: 3, src: "https://a.example/1.png" }
    const [first, second] = await Promise.all([load([image], signal), load([image], signal)])
    expect(first).toEqual([jpeg("one")])
    expect(second).toEqual([jpeg("one")])
    expect(await load([image], signal)).toEqual([jpeg("one")])
    expect(fetched).toEqual(["https://a.example/1.png"])
  })

  test("a load past the deadline is aborted, not decoded, and tried again by a later request", async () => {
    const held = Promise.withResolvers<null>()
    const aborted: boolean[] = []
    let decoded = 0
    let fetches = 0
    const load = createImageLoader({
      deadlineMs: 10,
      decode: (blob) => {
        decoded += 1
        return blob.text()
      },
      fetchImage: async (_src, loadSignal) => {
        fetches += 1
        loadSignal.addEventListener("abort", () => aborted.push(true))
        await held.promise
        return new Blob([jpeg("slow")])
      },
      fromPage: () => Promise.resolve(null),
      signal: new AbortController().signal,
    })
    const image = { index: 2, src: "https://a.example/slow.png" }
    expect(await load([image], signal)).toBeNull()
    // The load's own deadline started a moment after the request's.
    await sleep(5)
    expect(aborted).toEqual([true])
    held.resolve(null)
    await sleep(0)
    expect(decoded).toBe(0)
    expect(await load([image], signal)).toEqual([jpeg("slow")])
    expect(fetches).toBe(2)
  })

  test("ending the session aborts the loads in flight", async () => {
    const session = new AbortController()
    let abortedBySession = false
    const load = createImageLoader({
      deadlineMs: 1000,
      decode: (blob) => blob.text(),
      fetchImage: (_src, loadSignal) => {
        const { promise, reject } = Promise.withResolvers<Blob>()
        loadSignal.addEventListener("abort", () => {
          abortedBySession = true
          reject(new Error("aborted"))
        })
        return promise
      },
      fromPage: () => Promise.resolve(jpeg("page")),
      signal: session.signal,
    })
    const pending = load([{ index: 1, src: "https://a.example/1.png" }], signal)
    session.abort()
    expect(await pending).toBeNull()
    expect(abortedBySession).toBe(true)
  })
})
