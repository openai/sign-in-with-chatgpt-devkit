import type { StorageArea } from "@semantic-explorer/chatgpt/credential-store"
import type { Lock } from "@semantic-explorer/chatgpt/platform"
import { z } from "@semantic-explorer/chatgpt/zod"

import { addUsage, NO_USAGE } from "../pipeline/model-stream"
import type { TokenUsage } from "../pipeline/model-stream"
import { jsonRecord } from "../storage/json-record"
import type { JSONRecord } from "../storage/json-record"

/** Cumulative token usage recorded for one signed-in account. */
export type AccountUsage = TokenUsage & {
  readonly accountId: string
}

const tokenCount = z.number().finite().nonnegative()

/** The account's cumulative usage record in `area`. */
export const usageRecord = (area: StorageArea): JSONRecord<AccountUsage> =>
  jsonRecord<AccountUsage>(
    area,
    "usage",
    z.object({
      accountId: z.string().min(1),
      cachedInputTokens: tokenCount,
      inputTokens: tokenCount,
      outputTokens: tokenCount,
    })
  )

/** Strips the account envelope from a stored usage record. */
export const tokensOf = (stored: AccountUsage): TokenUsage => ({
  cachedInputTokens: stored.cachedInputTokens,
  inputTokens: stored.inputTokens,
  outputTokens: stored.outputTokens,
})

/** True when a response reported at least one token. */
export const hasUsage = (usage: TokenUsage): boolean =>
  usage.inputTokens > 0 || usage.cachedInputTokens > 0 || usage.outputTokens > 0

/**
 * Adds a finished response's tokens to the signed-in account's running total while that account is
 * still signed in. Concurrent panels serialize through `storage.lock`.
 */
export const recordUsage = (
  record: JSONRecord<AccountUsage>,
  accountId: string,
  delta: TokenUsage,
  storage: { readonly lock: Lock; readonly readAccountId: () => Promise<string | null> }
): Promise<void> => {
  if (!hasUsage(delta)) {
    return Promise.resolve()
  }
  return storage.lock(record.key, async () => {
    if ((await storage.readAccountId()) !== accountId) {
      return
    }
    const current = await record.read()
    const base = current?.accountId === accountId ? tokensOf(current) : NO_USAGE
    await record.write({ accountId, ...addUsage(base, delta) })
  })
}

/** Waits out usage writes already in flight before clearing the signed-out account's totals. */
export const clearUsage = (record: JSONRecord<AccountUsage>, lock: Lock): Promise<void> =>
  lock(record.key, record.remove)

const COMPACT_UNITS = [
  { suffix: "B", value: 1_000_000_000 },
  { suffix: "M", value: 1_000_000 },
  { suffix: "K", value: 1000 },
] as const

/** Formats a token count with exact commas below 10,000 and compact K/M/B units above. */
export const formatTokenCount = (count: number): string => {
  const safe = Math.max(0, Math.round(count))
  if (safe < 10_000) {
    return safe.toLocaleString("en-US")
  }
  for (let index = 0; index < COMPACT_UNITS.length; index += 1) {
    const unit = COMPACT_UNITS[index]
    if (unit === undefined || safe < unit.value) {
      continue
    }
    const scaled = safe / unit.value
    const decimals = scaled < 100 ? 1 : 0
    const rounded = Number(scaled.toFixed(decimals))
    if (rounded >= 1000 && index > 0) {
      const next = COMPACT_UNITS[index - 1]
      if (next !== undefined) {
        return `1${next.suffix}`
      }
    }
    return `${decimals === 1 ? rounded.toFixed(1).replace(/\.0$/u, "") : String(rounded)}${unit.suffix}`
  }
  return safe.toLocaleString("en-US")
}

/**
 * Splits cumulative token usage into non-overlapping shares for display. Cached input is a subset
 * of total input, so total tokens is `inputTokens + outputTokens` and uncached input is the
 * remainder of `inputTokens`.
 */
export type UsageBreakdown = {
  readonly totalTokens: number
  readonly uncachedInputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  /** Percentage of input tokens served from cache, or null when no input tokens were recorded. */
  readonly cacheRate: number | null
  readonly uncachedShare: number
  readonly cachedShare: number
  readonly outputShare: number
}

export const breakdownOf = (usage: TokenUsage): UsageBreakdown => {
  const input = Math.max(0, usage.inputTokens)
  const cached = Math.min(Math.max(0, usage.cachedInputTokens), input)
  const uncached = input - cached
  const output = Math.max(0, usage.outputTokens)
  const total = input + output
  return {
    cachedInputTokens: cached,
    cachedShare: total > 0 ? (cached / total) * 100 : 0,
    cacheRate: input > 0 ? Math.round((cached / input) * 100) : null,
    outputShare: total > 0 ? (output / total) * 100 : 0,
    outputTokens: output,
    totalTokens: total,
    uncachedInputTokens: uncached,
    uncachedShare: total > 0 ? (uncached / total) * 100 : 0,
  }
}
