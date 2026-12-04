import { z } from "@semantic-explorer/chatgpt/zod"
import { DEFAULT_WINDOW_PLAN } from "@semantic-explorer/outline/windows"

/**
 * What the panel's query string can switch, for tests and the benchmark. With no query string
 * every switch has the value the product ships with.
 */
export type Switches = {
  /** Pins the panel to one tab instead of following the window's active tab. */
  readonly tabId: number | null
  /** Read and write the outline cache. */
  readonly cache: boolean
  /** The most outline windows a page is split into, or null for the planner's default. */
  readonly windows: number | null
  /** Parse responses as they stream, instead of once they are complete. */
  readonly stream: boolean
  /** The most model requests in flight at once. */
  readonly concurrency: number
}

/** The most model requests the panel has in flight at once, across outline and compact. */
export const MAX_CONCURRENT_REQUESTS = 8

const flag = z.enum(["0", "1"]).transform((value) => value === "1")
const count = z.coerce.number().int().positive()

const read = <T>(schema: z.ZodType<T>, value: string | null, fallback: T): T => {
  const parsed = value === null ? undefined : schema.safeParse(value)

  return parsed?.success === true ? parsed.data : fallback
}

/** Reads the switches from a URL query string. A missing or malformed switch keeps its default. */
export const parseSwitches = (search: string): Switches => {
  const query = new URLSearchParams(search)

  return {
    cache: read(flag, query.get("cache"), true),
    concurrency: read(
      count.max(MAX_CONCURRENT_REQUESTS),
      query.get("concurrency"),
      MAX_CONCURRENT_REQUESTS
    ),
    stream: read(flag, query.get("stream"), true),
    tabId: read<number | null>(count, query.get("tabId"), null),
    windows: read<number | null>(
      count.max(DEFAULT_WINDOW_PLAN.maxWindows),
      query.get("windows"),
      null
    ),
  }
}
