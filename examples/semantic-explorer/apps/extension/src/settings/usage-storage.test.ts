import { describe, expect, test } from "bun:test"

import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"

import { NO_USAGE } from "../pipeline/model-stream"
import { createMemoryArea } from "../storage/memory-area"
import {
  breakdownOf,
  clearUsage,
  formatTokenCount,
  recordUsage,
  usageRecord,
} from "./usage-storage"

describe("usage storage", () => {
  test("accumulates token usage across concurrent writes for the same account", async () => {
    const area = createMemoryArea()
    const lock = createInProcessLock()
    const storage = { lock, readAccountId: () => Promise.resolve("alice") }
    const first = usageRecord(area)
    const second = usageRecord(area)

    await Promise.all([
      recordUsage(
        first,
        "alice",
        { cachedInputTokens: 60, inputTokens: 100, outputTokens: 25 },
        storage
      ),
      recordUsage(
        second,
        "alice",
        { cachedInputTokens: 140, inputTokens: 200, outputTokens: 75 },
        storage
      ),
    ])

    expect(await first.read()).toEqual({
      accountId: "alice",
      cachedInputTokens: 200,
      inputTokens: 300,
      outputTokens: 100,
    })
  })

  test("ignores zero usage and skips writes after sign-out or account switch", async () => {
    const area = createMemoryArea()
    const lock = createInProcessLock()
    let accountId: string | null = "alice"
    const storage = { lock, readAccountId: () => Promise.resolve(accountId) }
    const record = usageRecord(area)

    await recordUsage(record, "alice", NO_USAGE, storage)
    expect(await record.read()).toBeNull()

    accountId = null
    await recordUsage(
      record,
      "alice",
      { cachedInputTokens: 10, inputTokens: 20, outputTokens: 5 },
      storage
    )
    expect(await record.read()).toBeNull()

    accountId = "bob"
    await recordUsage(
      record,
      "bob",
      { cachedInputTokens: 30, inputTokens: 50, outputTokens: 10 },
      storage
    )
    await recordUsage(
      record,
      "alice",
      { cachedInputTokens: 99, inputTokens: 99, outputTokens: 99 },
      storage
    )
    expect(await record.read()).toEqual({
      accountId: "bob",
      cachedInputTokens: 30,
      inputTokens: 50,
      outputTokens: 10,
    })
  })

  test("clearUsage removes stored usage after any in-flight write finishes", async () => {
    const area = createMemoryArea()
    const lock = createInProcessLock()
    const storage = { lock, readAccountId: () => Promise.resolve("alice") }
    const record = usageRecord(area)

    await recordUsage(
      record,
      "alice",
      { cachedInputTokens: 40, inputTokens: 120, outputTokens: 30 },
      storage
    )
    await clearUsage(record, lock)
    expect(await record.read()).toBeNull()
  })
})

describe("formatTokenCount", () => {
  test("uses exact comma formatting under 10,000 and compact units above", () => {
    expect(formatTokenCount(0)).toBe("0")
    expect(formatTokenCount(42)).toBe("42")
    expect(formatTokenCount(9999)).toBe("9,999")
    expect(formatTokenCount(10_000)).toBe("10K")
    expect(formatTokenCount(12_430)).toBe("12.4K")
    expect(formatTokenCount(99_950)).toBe("100K")
    expect(formatTokenCount(124_500)).toBe("125K")
    expect(formatTokenCount(999_600)).toBe("1M")
    expect(formatTokenCount(1_250_000)).toBe("1.3M")
    expect(formatTokenCount(1_000_000_000)).toBe("1B")
  })
})

describe("breakdownOf", () => {
  test("treats cached input as a subset of total input without double-counting", () => {
    expect(breakdownOf({ cachedInputTokens: 750, inputTokens: 1000, outputTokens: 250 })).toEqual({
      cachedInputTokens: 750,
      cachedShare: 60,
      cacheRate: 75,
      outputShare: 20,
      outputTokens: 250,
      totalTokens: 1250,
      uncachedInputTokens: 250,
      uncachedShare: 20,
    })
  })

  test("handles zero usage and clamps cached input to total input", () => {
    expect(breakdownOf(NO_USAGE)).toEqual({
      cachedInputTokens: 0,
      cachedShare: 0,
      cacheRate: null,
      outputShare: 0,
      outputTokens: 0,
      totalTokens: 0,
      uncachedInputTokens: 0,
      uncachedShare: 0,
    })

    const clamped = breakdownOf({ cachedInputTokens: 500, inputTokens: 300, outputTokens: 100 })
    expect(clamped.cachedInputTokens).toBe(300)
    expect(clamped.uncachedInputTokens).toBe(0)
    expect(clamped.cacheRate).toBe(100)
    expect(clamped.totalTokens).toBe(400)
  })
})
