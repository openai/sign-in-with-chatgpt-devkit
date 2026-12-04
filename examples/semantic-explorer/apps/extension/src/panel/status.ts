import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"

import type { PanelState, RunState } from "./store"

/** The one word the panel's root element says about itself, for styling and for tests. */
export type PanelStatus =
  | "signed-out"
  | "idle"
  | "extracting"
  | "waiting"
  | "outlining"
  | "ready"
  | "empty"
  | "restricted"
  | "error"

/** The panel's status, and the error behind it when the status is `error`. */
export type StatusReport = {
  readonly status: PanelStatus
  readonly error: ChatGPTError | null
}

// Signed in without the scope for model calls: nothing can be outlined until the user signs in
// again and allows plan usage. One value, so that reporting it twice reports the same thing.
const NOT_PERMITTED = failure("not-permitted")

const report = (status: PanelStatus, error: ChatGPTError | null = null): StatusReport => ({
  error,
  status,
})

/**
 * Reduces the panel's state to one status. Being signed out outranks everything, because nothing
 * else can happen until that is fixed; then what the page is; then how its outline is going.
 */
export const panelStatus = (
  state: Pick<PanelState, "account" | "cache" | "page" | "run">
): StatusReport => {
  const { account, cache, page, run } = state
  if (account.state === "loading") {
    return report("extracting")
  }
  if (account.state === "signed-out") {
    return report("signed-out")
  }
  if (page.state !== "extracted") {
    return report(page.state)
  }
  if (run.state === "error") {
    return report("error", run.error)
  }
  if (run.state !== "none") {
    return report(run.state)
  }
  // The page is read but its cached outline has not been looked up yet. Offering to outline it
  // now would close its node, only for a cache hit to open it again.
  if (cache === null) {
    return report("extracting")
  }
  return account.canCallModels ? report("idle") : report("error", NOT_PERMITTED)
}

/** What the panel offers next to an error message. */
export type ErrorActions = {
  /** Trying again can help. */
  readonly retry: boolean
  /** Signing in again can help. */
  readonly signIn: boolean
  /** Where the user sees their plan usage, when the error is about that. */
  readonly usageURL: string | null
}

// A usage limit can be retried: the allowance comes back, and only the reader knows when.
const NOT_WORTH_RETRYING: ReadonlySet<ChatGPTError["kind"]> = new Set([
  "signed-out",
  "not-eligible",
  "not-permitted",
  "access-denied",
  "sign-in-failed",
])

/** What an error says on screen: a few words for what happened, and a line that adds to them. */
export type ErrorCopy = {
  readonly headline: string
  readonly detail: string
  /** What the retry control is called for this error. */
  readonly retryLabel: string
}

const HEADLINES: ReadonlyMap<ChatGPTError["kind"], string> = new Map([
  ["cancelled", "Paused"],
  ["network", "Couldn’t reach ChatGPT"],
  ["not-eligible", "Plan usage isn’t available"],
  ["not-permitted", "Plan usage isn’t allowed"],
  ["signed-out", "Sign-in expired"],
  ["unavailable", "ChatGPT is unavailable"],
  ["usage-limit", "Usage limit reached"],
])

/**
 * The words for an error. The headline names what happened in a few words. The detail is the
 * error's own message, except where that message would only repeat the button beside it.
 */
export const errorCopy = (error: ChatGPTError): ErrorCopy => {
  const headline = HEADLINES.get(error.kind) ?? "The outline didn’t finish"
  if (error.kind === "cancelled") {
    return { detail: "The sections that arrived are kept.", headline, retryLabel: "Continue" }
  }
  if (error.kind === "usage-limit") {
    return {
      detail: "Outlines count toward your ChatGPT plan. Try again after the limit resets.",
      headline,
      retryLabel: "Try again",
    }
  }
  if (error.kind === "network") {
    return { detail: "Check your connection, then try again.", headline, retryLabel: "Try again" }
  }
  return { detail: error.message, headline, retryLabel: "Try again" }
}

/** Decides which controls go with an error. */
export const errorActions = (error: ChatGPTError): ErrorActions => ({
  retry: !NOT_WORTH_RETRYING.has(error.kind),
  signIn: error.kind === "signed-out" || error.kind === "not-permitted",
  usageURL: error.kind === "usage-limit" ? error.usageURL : null,
})

/**
 * The controls for an error as the panel stands now. A sign-in error offers Retry instead of
 * Sign in once the panel is signed in with plan usage allowed, since the sign-in may have
 * happened in another window and nothing retries the failed work by itself.
 */
export const errorActionsNow = (error: ChatGPTError, canCallModels: boolean): ErrorActions => {
  const offered = errorActions(error)
  return canCallModels && offered.signIn ? { ...offered, retry: true, signIn: false } : offered
}

/** How one model call of a run ended, as far as the run's state cares. */
export type CallEnded = { readonly ok: true } | { readonly ok: false; readonly error: ChatGPTError }

/**
 * The run state once every call of an outline has ended: each window's outline call and each
 * separate gist call. All succeeded is `ready`. Otherwise it is an error, described by the first
 * failure that was not a cancellation, and everything that did arrive stays on screen. Null when
 * the only failures were cancellations, which means the run was abandoned and has nothing to
 * report.
 */
export const runStateAfter = (outcomes: readonly CallEnded[]): RunState | null => {
  let cancelled = false

  for (const outcome of outcomes) {
    if (!outcome.ok && outcome.error.kind !== "cancelled") {
      return { error: outcome.error, state: "error" }
    }
    cancelled ||= !outcome.ok
  }

  return cancelled ? null : { state: "ready" }
}
