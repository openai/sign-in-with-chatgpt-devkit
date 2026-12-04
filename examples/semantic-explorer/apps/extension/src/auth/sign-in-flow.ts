import type { CredentialStore, StorageArea } from "@semantic-explorer/chatgpt/credential-store"
import { failure, signInFailure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import type { Fetch, Lock } from "@semantic-explorer/chatgpt/platform"
import { CREDENTIAL_LOCK } from "@semantic-explorer/chatgpt/session"
import type { Session } from "@semantic-explorer/chatgpt/session"
import {
  beginSignIn,
  completeSignIn,
  loopbackRedirectURI,
  parseCallback,
  parsePendingSignIn,
} from "@semantic-explorer/chatgpt/sign-in"
import { z } from "@semantic-explorer/chatgpt/zod"

import { jsonRecord } from "../storage/json-record"
import type { SignInStatus } from "./sign-in-status"

const LOOPBACK_PORT = 51_763
const REDIRECT_URI = loopbackRedirectURI(LOOPBACK_PORT)
const REDIRECT_URL = new URL(REDIRECT_URI)

/**
 * Matches navigations to the sign-in redirect, for `chrome.webNavigation` event filters. A
 * filtered listener is all that starts the worker for this, where watching every tab update would
 * start it for every page the user opens.
 */
export const CALLBACK_URL_FILTER = {
  hostEquals: REDIRECT_URL.hostname,
  pathPrefix: REDIRECT_URL.pathname,
  ports: [LOOPBACK_PORT],
  schemes: ["http"],
}
const LOCK_NAME = "semantic-explorer.sign-in"

const COULD_NOT_OPEN = failure("api", undefined, "The sign-in page could not be opened. Try again.")

const attemptSchema = z.object({
  authTabId: z.number().int(),
  pending: z.string(),
  returnTabId: z.number().int().nullable(),
})

type BrowserTab = Pick<chrome.tabs.Tab, "id">
type SignInDeps = {
  readonly area: StorageArea
  readonly store: CredentialStore
  readonly session: Session
  readonly fetch: Fetch
  readonly lock: Lock
  readonly readStatus: () => Promise<SignInStatus | null>
  readonly writeStatus: (status: SignInStatus) => Promise<void>
  readonly clearAccountData: () => Promise<void>
  readonly tabs: {
    query: (query: chrome.tabs.QueryInfo) => Promise<BrowserTab[]>
    create: (options: chrome.tabs.CreateProperties) => Promise<BrowserTab>
    update: (
      tabId: number,
      options: chrome.tabs.UpdateProperties
    ) => Promise<BrowserTab | undefined>
    remove: (tabId: number) => Promise<void>
  }
}

/** OAuth responses may echo request fields. Only local messages reach panel notices and storage. */
export const publicAuthError = (error: ChatGPTError): ChatGPTError => {
  if (error.kind === "sign-in-failed") {
    return signInFailure(
      error.reason,
      "ChatGPT could not complete the sign-in. Try signing in again."
    )
  }
  switch (error.kind) {
    case "usage-limit":
    case "unsupported-capability": {
      // These errors belong to model requests. An OAuth endpoint cannot grant UI capabilities.
      return failure("api")
    }
    default: {
      return failure(error.kind)
    }
  }
}

/**
 * Drives the worker's OAuth tab. The attempt lives in trusted session storage, and the lock
 * orders starting, replacing, consuming and cancelling it with adoption or removal of credentials.
 */
export const createSignInFlow = (deps: SignInDeps) => {
  const { tabs, writeStatus } = deps
  const attemptRecord = jsonRecord(deps.area, "signIn.attempt", attemptSchema)
  const closeTab = async (tabId: number): Promise<void> => {
    try {
      await tabs.remove(tabId)
    } catch {
      // The user closed it first.
    }
  }
  const discardAttempt = async () => {
    const previous = await attemptRecord.read()
    if (previous !== null) {
      await attemptRecord.remove()
      await closeTab(previous.authTabId)
    }
    return previous
  }

  const start = (reconsent: boolean): Promise<boolean> =>
    deps.lock(LOCK_NAME, async () => {
      try {
        const [active] = await tabs.query({ active: true, lastFocusedWindow: true })
        const previous = await discardAttempt()
        const returnTabId =
          previous !== null && active?.id === previous.authTabId
            ? previous.returnTabId
            : (active?.id ?? null)
        const request = await beginSignIn(deps, {
          appName: "Semantic Explorer",
          port: LOOPBACK_PORT,
          reconsent,
        })
        if (!request.ok) {
          await writeStatus({ error: publicAuthError(request.error), phase: "failed" })
          return false
        }
        const tab = await tabs.create({ url: "about:blank" })
        if (tab.id === undefined) {
          throw new Error("The sign-in tab has no id")
        }
        try {
          // A fast redirect, or a worker restart after navigation, must already have an owner.
          await attemptRecord.write({
            authTabId: tab.id,
            pending: JSON.stringify(request.value.pending),
            returnTabId,
          })
          await writeStatus({ phase: "pending" })
          await tabs.update(tab.id, { url: request.value.url })
        } catch {
          await closeTab(tab.id)
          await attemptRecord.remove()
          throw new Error("The sign-in tab could not be prepared")
        }
        return true
      } catch {
        await writeStatus({ error: COULD_NOT_OPEN, phase: "failed" })
        return false
      }
    })

  const finish = async (tabId: number, url: string): Promise<void> => {
    if (!url.startsWith(REDIRECT_URI)) {
      return
    }
    await deps.lock(LOCK_NAME, async () => {
      const [attempt, status] = await Promise.all([attemptRecord.read(), deps.readStatus()])
      if (attempt === null || attempt.authTabId !== tabId || status?.phase !== "pending") {
        return
      }
      const pending = parsePendingSignIn(attempt.pending)
      if (pending === null) {
        return
      }
      const callback = parseCallback(url, pending)
      if (
        !callback.ok &&
        callback.error.kind !== "access-denied" &&
        !(
          callback.error.kind === "sign-in-failed" &&
          callback.error.reason === "authorization-error"
        )
      ) {
        // A malformed navigation cannot claim the tab or cancel a later genuine callback.
        return
      }
      await attemptRecord.remove()
      await closeTab(tabId)
      if (attempt.returnTabId !== null) {
        await tabs.update(attempt.returnTabId, { active: true }).catch(() => null)
      }
      try {
        const completed = callback.ok
          ? await completeSignIn({ ...deps, now: Date.now }, { callbackURL: url, pending })
          : callback
        if (!completed.ok) {
          await writeStatus({ error: publicAuthError(completed.error), phase: "failed" })
          return
        }
        await deps.session.signIn(completed.value.credentials)
        await writeStatus({ phase: "idle" })
      } catch {
        await writeStatus({ error: failure("api"), phase: "failed" })
      }
    })
  }

  const cancel = (tabId: number): Promise<void> =>
    deps.lock(LOCK_NAME, async () => {
      const attempt = await attemptRecord.read()
      if (attempt?.authTabId === tabId) {
        await attemptRecord.remove()
        await writeStatus({ phase: "idle" })
      }
    })

  const recover = (): Promise<void> =>
    deps.lock(LOCK_NAME, async () => {
      const status = await deps.readStatus()
      if (status?.phase !== "pending" || (await attemptRecord.read()) !== null) {
        return
      }
      // The callback was consumed before the previous worker stopped. Replaying a spent code
      // cannot repair it; a signed-out panel must invite another attempt instead of waiting.
      const account = await deps.session.status()
      await writeStatus(
        account.signedIn
          ? { phase: "idle" }
          : {
              phase: "failed",
              error: failure(
                "interrupted",
                undefined,
                "Sign-in was interrupted. Try signing in again."
              ),
            }
      )
    })

  const signOut = async (): Promise<void> => {
    // Revoking can take over a minute against an issuer that does not answer, and a new sign-in
    // must not wait that long. So the lock is held only for what happens here. The session clears
    // the stored credentials before it revokes, and a sign-in completing afterwards queues behind
    // that clear on the credential lock, so the two cannot change places.
    const leaving = await deps.lock(LOCK_NAME, async () => {
      const revocation = Promise.allSettled([deps.session.signOut()])
      // The session asked for the credential lock first, so this runs once the credentials are
      // gone (a refresh holding the lock finishes before either). Only then is the account's data
      // cleared: until then another panel still reads the account and could write it back.
      await deps.lock(CREDENTIAL_LOCK, () => Promise.resolve())
      // Removing a stale tab or quota-limited cache must never prevent credential removal.
      const [attempt] = await Promise.allSettled([discardAttempt()])
      const [cache] = await Promise.allSettled([deps.clearAccountData()])
      const cleared = attempt.status === "fulfilled" && cache.status === "fulfilled"
      await writeStatus(
        cleared
          ? { phase: "idle" }
          : {
              error: failure(
                "api",
                undefined,
                "Signed out here. Some saved extension data could not be cleared."
              ),
              phase: "failed",
            }
      )
      // Wrapped, because a promise returned from here would be awaited before the lock is let go.
      return { revocation }
    })
    const [session] = await leaving.revocation
    if (session.status === "rejected") {
      throw new Error("The saved sign-in could not be cleared")
    }
    if (session.value.error === null) {
      return
    }
    await deps.lock(LOCK_NAME, async () => {
      const [attempt, status] = await Promise.all([attemptRecord.read(), deps.readStatus()])
      // A sign-in started while revocation was being tried owns the status now.
      if (attempt === null && status?.phase !== "pending") {
        await writeStatus({
          error: failure(
            "api",
            undefined,
            "Signed out here. ChatGPT could not confirm revocation. You can disconnect this app in ChatGPT settings."
          ),
          phase: "failed",
        })
      }
    })
  }

  return { cancel, finish, recover, signOut, start }
}
