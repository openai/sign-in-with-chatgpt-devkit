import { describe, expect, test } from "bun:test"

import { MAX_CONCURRENT_REQUESTS, parseSwitches } from "./switches"

describe("parseSwitches", () => {
  test("no query string is the product's behavior", () => {
    expect(parseSwitches("")).toEqual({
      cache: true,
      concurrency: MAX_CONCURRENT_REQUESTS,
      stream: true,
      tabId: null,
      windows: null,
    })
    expect(MAX_CONCURRENT_REQUESTS).toBe(8)
  })

  test("reads every switch", () => {
    expect(parseSwitches("?tabId=42&cache=0&windows=1&stream=0&concurrency=2")).toEqual({
      cache: false,
      concurrency: 2,
      stream: false,
      tabId: 42,
      windows: 1,
    })
  })

  test("overrides cannot raise the window or concurrent request limit", () => {
    expect(parseSwitches("?windows=9&concurrency=9")).toEqual(parseSwitches(""))
  })

  test("a malformed switch keeps its default", () => {
    expect(parseSwitches("?tabId=abc&cache=yes&windows=0&concurrency=-3&stream=")).toEqual(
      parseSwitches("")
    )
  })
})
