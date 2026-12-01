import { describe, expect, test } from "bun:test"
import { getEventListeners } from "node:events"

import { createLimiter } from "./limiter"
import type { Release } from "./limiter"

const noPeak = (): void => {
  // Tests that do not look at the peak.
}

const acquireAll = (
  limiter: ReturnType<typeof createLimiter>,
  count: number,
  signal: AbortSignal
): Promise<Release | null>[] => Array.from({ length: count }, () => limiter.acquire(signal))

describe("createLimiter", () => {
  test("grants at most `limit` slots at once and the rest in order as slots free up", async () => {
    const limiter = createLimiter(2, noPeak)
    const { signal } = new AbortController()
    const granted: number[] = []
    const requests = acquireAll(limiter, 4, signal).map(async (request, position) => {
      const release = await request
      granted.push(position)
      return release
    })

    const [first, second] = await Promise.all(requests.slice(0, 2))
    expect(limiter.inFlight()).toBe(2)
    expect(granted).toEqual([0, 1])

    first?.()
    const third = await requests[2]
    expect(granted).toEqual([0, 1, 2])
    expect(limiter.inFlight()).toBe(2)

    second?.()
    third?.()
    const fourth = await requests[3]
    expect(limiter.inFlight()).toBe(1)
    fourth?.()
    expect(limiter.inFlight()).toBe(0)
  })

  test("releasing twice frees one slot", async () => {
    const limiter = createLimiter(1, noPeak)
    const { signal } = new AbortController()
    const release = await limiter.acquire(signal)
    release?.()
    release?.()
    expect(limiter.inFlight()).toBe(0)
    const again = await limiter.acquire(signal)
    expect(limiter.inFlight()).toBe(1)
    again?.()
  })

  test("a request that aborts while waiting resolves null and takes no slot", async () => {
    const limiter = createLimiter(1, noPeak)
    const holder = await limiter.acquire(new AbortController().signal)
    const waiting = new AbortController()
    const request = limiter.acquire(waiting.signal)
    waiting.abort()
    expect(await request).toBeNull()

    const next = limiter.acquire(new AbortController().signal)
    holder?.()
    const release = await next
    expect(release).not.toBeNull()
    expect(limiter.inFlight()).toBe(1)
  })

  test("drops the queued request's abort listener as soon as the request takes a slot", async () => {
    const limiter = createLimiter(1, noPeak)
    const { signal } = new AbortController()
    const holder = await limiter.acquire(signal)
    const waiting = limiter.acquire(signal)
    holder?.()
    const granted = await waiting
    expect(getEventListeners(signal, "abort")).toHaveLength(0)
    granted?.()
  })

  test("an aborted signal is refused without waiting", async () => {
    const limiter = createLimiter(1, noPeak)
    expect(await limiter.acquire(AbortSignal.abort())).toBeNull()
    expect(limiter.inFlight()).toBe(0)
  })

  test("reports the peak, and restarts it from what is in flight", async () => {
    const peaks: number[] = []
    const limiter = createLimiter(3, (peak) => peaks.push(peak))
    const { signal } = new AbortController()
    const releases = await Promise.all(acquireAll(limiter, 3, signal))
    expect(limiter.peak()).toBe(3)
    expect(peaks).toEqual([1, 2, 3])

    releases[0]?.()
    releases[1]?.()
    limiter.resetPeak()
    expect(limiter.peak()).toBe(1)
    expect(peaks.at(-1)).toBe(1)
  })
})
