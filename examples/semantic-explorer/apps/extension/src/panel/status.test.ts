import { describe, expect, test } from "bun:test"

import { errorFromDetails, failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"

import { errorActions, errorActionsNow, errorCopy, panelStatus, runStateAfter } from "./status"
import type { CallEnded } from "./status"
import type { PanelState } from "./store"

type StatusInput = Pick<PanelState, "account" | "cache" | "page" | "run">

const SIGNED_IN = {
  accountId: "account",
  canCallModels: true,
  label: "zoe@example.com",
  state: "signed-in",
} as const
const EXTRACTED = {
  blocks: [],
  fingerprint: "f",
  state: "extracted",
  title: "A page",
  url: "https://example.com/",
} as const

const state = (overrides: Partial<StatusInput>): StatusInput => ({
  account: SIGNED_IN,
  cache: "miss",
  page: EXTRACTED,
  run: { state: "none" },
  ...overrides,
})

const usageLimit = errorFromDetails({
  code: "subscription_sharing_usage_limit_exceeded",
  param: null,
  requestId: null,
  serverMessage: null,
  status: 429,
})

const ok: CallEnded = { ok: true }
const failed = (error: ChatGPTError): CallEnded => ({ error, ok: false })

describe("panelStatus", () => {
  test("signed out outranks whatever the page is", () => {
    for (const page of [
      EXTRACTED,
      { state: "restricted" },
      { state: "empty" },
      { state: "extracting" },
    ] as const) {
      expect(panelStatus(state({ account: { state: "signed-out" }, page })).status).toBe(
        "signed-out"
      )
    }
  })

  test("before the account is known the panel is still getting ready", () => {
    expect(panelStatus(state({ account: { state: "loading" } })).status).toBe("extracting")
  })

  test("a page that cannot be outlined says which way", () => {
    expect(panelStatus(state({ page: { state: "restricted" } })).status).toBe("restricted")
    expect(panelStatus(state({ page: { state: "empty" } })).status).toBe("empty")
    expect(panelStatus(state({ page: { state: "extracting" } })).status).toBe("extracting")
  })

  test("an extracted page follows its run", () => {
    expect(panelStatus(state({})).status).toBe("idle")
    expect(panelStatus(state({ run: { state: "outlining" } })).status).toBe("outlining")
    expect(panelStatus(state({ run: { state: "ready" } })).status).toBe("ready")
  })

  test("until the cache has been looked up, the page is not yet offered for outlining", () => {
    expect(panelStatus(state({ cache: null })).status).toBe("extracting")
    expect(panelStatus(state({ cache: null, run: { state: "outlining" } })).status).toBe(
      "outlining"
    )
  })

  test("a failed run reports its error, with the kind the tests and the styles key on", () => {
    const report = panelStatus(state({ run: { error: usageLimit, state: "error" } }))
    expect(report.status).toBe("error")
    expect(report.error?.kind).toBe("usage-limit")
  })

  test("a sign-in without plan usage is an error once there is nothing cached to show", () => {
    const account = { ...SIGNED_IN, canCallModels: false }
    const report = panelStatus(state({ account }))
    expect(report.status).toBe("error")
    expect(report.error?.kind).toBe("not-permitted")
    // The same value every time, so a subscriber comparing reports sees no change.
    expect(panelStatus(state({ account })).error).toBe(report.error)
    expect(panelStatus(state({ account, cache: "hit", run: { state: "ready" } })).status).toBe(
      "ready"
    )
  })
})

describe("errorActions", () => {
  test("the usage limit links to the usage page and can be tried again once it lifts", () => {
    expect(errorActions(usageLimit)).toEqual({
      retry: true,
      signIn: false,
      usageURL: "https://chatgpt.com/settings/usage",
    })
  })

  test("network and temporary failures can be retried", () => {
    for (const kind of ["network", "unavailable", "interrupted", "incomplete"] as const) {
      expect(errorActions(failure(kind))).toEqual({ retry: true, signIn: false, usageURL: null })
    }
  })

  test("a rejected or insufficient sign-in offers signing in again", () => {
    for (const kind of ["signed-out", "not-permitted"] as const) {
      expect(errorActions(failure(kind))).toEqual({ retry: false, signIn: true, usageURL: null })
    }
  })

  test("an account that is not eligible is offered nothing", () => {
    expect(errorActions(failure("not-eligible"))).toEqual({
      retry: false,
      signIn: false,
      usageURL: null,
    })
  })
})

describe("errorCopy", () => {
  test("names what happened in a few words and adds a line that is not the button", () => {
    expect(errorCopy(usageLimit)).toMatchObject({ headline: "Usage limit reached" })
    expect(errorCopy(usageLimit).detail).not.toContain("See your usage")
    expect(errorCopy(failure("network"))).toEqual({
      detail: "Check your connection, then try again.",
      headline: "Couldn’t reach ChatGPT",
      retryLabel: "Try again",
    })
    expect(errorCopy(failure("unavailable")).detail).toBe(failure("unavailable").message)
  })

  test("a run the reader stopped is paused, and offers to continue", () => {
    expect(errorCopy(failure("cancelled"))).toMatchObject({
      headline: "Paused",
      retryLabel: "Continue",
    })
  })

  test("an error with no headline of its own is an outline that did not finish", () => {
    expect(errorCopy(failure("interrupted")).headline).toBe("The outline didn’t finish")
  })
})

describe("runStateAfter", () => {
  test("every call succeeding is ready", () => {
    expect(runStateAfter([ok, ok])).toEqual({ state: "ready" })
  })

  test("any failure is an error, described by the first one that was not a cancellation", () => {
    const network = failure("network")
    expect(
      runStateAfter([ok, failed(failure("cancelled")), failed(network), failed(usageLimit)])
    ).toEqual({ error: network, state: "error" })
  })

  test("a run that was only cancelled reports nothing", () => {
    expect(runStateAfter([ok, failed(failure("cancelled"))])).toBeNull()
  })
})

describe("errorActionsNow", () => {
  test("a sign-in error offers Retry once the panel can call models again", () => {
    for (const kind of ["signed-out", "not-permitted"] as const) {
      expect(errorActionsNow(failure(kind), true)).toEqual({
        retry: true,
        signIn: false,
        usageURL: null,
      })
      expect(errorActionsNow(failure(kind), false)).toEqual(errorActions(failure(kind)))
    }
    expect(errorActionsNow(failure("network"), true)).toEqual(errorActions(failure("network")))
  })
})
