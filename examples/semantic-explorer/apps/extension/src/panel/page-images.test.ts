import { setTimeout as sleep } from "node:timers/promises"

import { describe, expect, test } from "vitest"

import { fetchImage, isPublicHost, MAX_IMAGE_BYTES, mayFetchImage } from "./page-images"
import type { ImageFetch, ImageResponse } from "./page-images"

const PAGE = "https://news.example.com/story"

// A scripted response, and whether its body was abandoned.
type Scripted = { readonly response: ImageResponse; readonly cancelled: () => boolean }

// A response whose body arrives in `chunks`, from `url` after any redirect.
const answer = (
  chunks: readonly Uint8Array<ArrayBuffer>[],
  options: { readonly url?: string; readonly type?: string; readonly status?: number } = {}
): Scripted => {
  let cancelled = false
  const queue = [...chunks]
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    cancel: () => {
      cancelled = true
    },
    pull: (controller) => {
      const next = queue.shift()
      if (next === undefined) {
        controller.close()
      } else {
        controller.enqueue(next)
      }
    },
  })
  const status = options.status ?? 200
  return {
    cancelled: () => cancelled,
    response: {
      body,
      headers: new Headers({ "content-type": options.type ?? "image/png" }),
      ok: status < 300,
      status,
      url: options.url ?? "",
    },
  }
}

const fetching = (response: ImageResponse) => {
  const asked: string[] = []
  const fetcher: ImageFetch = (src) => {
    asked.push(src)
    return Promise.resolve(response)
  }
  return { asked, fetcher }
}

const { signal } = new AbortController()

describe("where the panel fetches images from", () => {
  test("public hosts and the page's own origin, never this machine or a local network", () => {
    expect(isPublicHost("upload.wikimedia.org")).toBe(true)
    expect(isPublicHost("93.184.216.34")).toBe(true)
    for (const host of [
      "localhost",
      "127.0.0.1",
      "10.0.0.8",
      "172.20.1.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.100.1.1",
      "0.0.0.0",
      "[::1]",
      "intranet",
      "printer.local",
      "wiki.internal",
      "nas.lan",
    ]) {
      expect(isPublicHost(host)).toBe(false)
    }
    expect(mayFetchImage("https://cdn.example.net/a.png", PAGE)).toBe(true)
    expect(mayFetchImage("http://intranet/chart.png", PAGE)).toBe(false)
    // A page on a local network may have its own images read.
    expect(mayFetchImage("http://intranet/chart.png", "http://intranet/report")).toBe(true)
    expect(mayFetchImage("data:image/png;base64,AAAA", PAGE)).toBe(true)
    expect(mayFetchImage("blob:https://news.example.com/1", PAGE)).toBe(false)
  })
})

describe("fetchImage", () => {
  test("downloads a public image", async () => {
    const { response } = answer([new Uint8Array([1, 2, 3])])
    const blob = await fetchImage(
      "https://cdn.example.net/a.png",
      signal,
      PAGE,
      fetching(response).fetcher
    )
    expect(blob.type).toBe("image/png")
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  })

  test("never asks for a private address", async () => {
    const { asked, fetcher } = fetching(answer([]).response)
    await expect(fetchImage("http://192.168.1.10/cam.jpg", signal, PAGE, fetcher)).rejects.toThrow()
    await sleep(0)
    expect(asked).toEqual([])
  })

  test("drops a public address that redirected to a private one, unread", async () => {
    const redirected = answer([new Uint8Array(10)], { url: "http://10.0.0.8/secret.png" })
    await expect(
      fetchImage(
        "https://cdn.example.net/a.png",
        signal,
        PAGE,
        fetching(redirected.response).fetcher
      )
    ).rejects.toThrow()
    await sleep(0)
    expect(redirected.cancelled()).toBe(true)
  })

  test("drops a response that is not an image", async () => {
    const page = answer([new Uint8Array(10)], { type: "text/html" })
    await expect(
      fetchImage("https://cdn.example.net/a.png", signal, PAGE, fetching(page.response).fetcher)
    ).rejects.toThrow()
  })

  test("stops reading a body past the cap and abandons it", async () => {
    const half = new Uint8Array(MAX_IMAGE_BYTES / 2 + 1)
    const large = answer([half, half, half])
    await expect(
      fetchImage("https://cdn.example.net/a.png", signal, PAGE, fetching(large.response).fetcher)
    ).rejects.toThrow()
    await sleep(0)
    expect(large.cancelled()).toBe(true)
  })
})
