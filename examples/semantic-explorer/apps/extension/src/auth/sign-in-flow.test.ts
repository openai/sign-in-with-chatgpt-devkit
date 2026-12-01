import { setTimeout as sleep } from "node:timers/promises"

import { createMemoryCredentialStore } from "@semantic-explorer/chatgpt/credential-store"
import { DISCOVERY_URL } from "@semantic-explorer/chatgpt/endpoints"
import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"
import { CREDENTIAL_LOCK, createSession } from "@semantic-explorer/chatgpt/session"
import { createFakeFetch, FAKE_DISCOVERY, jsonResponse } from "@semantic-explorer/chatgpt/testing"
import type { RecordedRequest } from "@semantic-explorer/chatgpt/testing"
import { describe, expect, test } from "vitest"

import { createMemoryArea } from "../storage/memory-area"
import { createSignInFlow } from "./sign-in-flow"
import type { SignInStatus } from "./sign-in-status"

const setup = (
  endpoint = (_request: RecordedRequest): Response | Promise<Response> => jsonResponse({}, 400)
) => {
  const area = createMemoryArea()
  const store = createMemoryCredentialStore()
  const lock = createInProcessLock()
  const service = createFakeFetch((request) =>
    request.url === DISCOVERY_URL ? jsonResponse(FAKE_DISCOVERY) : endpoint(request)
  )
  const session = createSession({ fetch: service.fetch, lock, now: Date.now, store })
  const statuses: SignInStatus[] = []
  const closed: number[] = []
  const opened: string[] = []
  let nextTab = 40
  let cleared = 0
  const deps = {
    area,
    clearAccountData: () => {
      cleared += 1
      return Promise.resolve()
    },
    fetch: service.fetch,
    lock,
    readStatus: () => Promise.resolve(statuses.at(-1) ?? null),
    session,
    store,
    tabs: {
      create: () => {
        nextTab += 1
        return Promise.resolve({ id: nextTab })
      },
      query: () => Promise.resolve([{ id: 10 }]),
      remove: (tabId: number) => {
        closed.push(tabId)
        return Promise.resolve()
      },
      update: (tabId: number, options: chrome.tabs.UpdateProperties) => {
        if (options.url !== undefined) {
          opened.push(options.url)
        }
        return Promise.resolve({ id: tabId })
      },
    },
    writeStatus: (status: SignInStatus) => {
      statuses.push(status)
      return Promise.resolve()
    },
  }
  const callbackURL = () => {
    const openedURL = opened.at(-1)
    if (openedURL === undefined) {
      throw new Error("No sign-in tab opened")
    }
    const request = new URL(openedURL)
    const url = new URL(request.searchParams.get("redirect_uri") ?? "")
    url.searchParams.set("state", request.searchParams.get("state") ?? "")
    url.searchParams.set("code", "offered-code")
    url.searchParams.set("client_id", "registered-client")
    return url
  }
  return {
    area,
    callbackURL,
    cleared: () => cleared,
    closed,
    deps,
    flow: createSignInFlow(deps),
    service,
    statuses,
  }
}

describe("the worker's sign-in tab", () => {
  test("keeps the attempt through a restart and ignores unrelated tabs and malformed callbacks", async () => {
    const { area, callbackURL, closed, deps, flow, service, statuses } = setup()
    await flow.start(false)
    const restarted = createSignInFlow(deps)
    const valid = callbackURL()
    const wrongPath = new URL(valid)
    wrongPath.pathname += "-extra"
    const wrongState = new URL(valid)
    wrongState.searchParams.set("state", "different-state")
    const missingCode = new URL(valid)
    missingCode.searchParams.delete("code")
    await restarted.cancel(10)
    await restarted.finish(10, valid.href)
    await Promise.all(
      [wrongPath, wrongState, missingCode].map((url) => restarted.finish(41, url.href))
    )
    expect(closed).toEqual([])
    expect(statuses.at(-1)?.phase).toBe("pending")
    expect(service.requests.filter((request) => request.method === "POST")).toHaveLength(0)
    await Promise.all([restarted.finish(41, valid.href), restarted.finish(41, valid.href)])
    expect(closed).toEqual([41])
    expect(service.requests.filter((request) => request.method === "POST")).toHaveLength(1)
    expect(area.keys()).toEqual([])
  })

  test("a worker restart repairs an orphaned pending notice without replaying a spent code", async () => {
    const { area, deps, flow, service, statuses } = setup()
    await flow.start(false)
    await createSignInFlow(deps).recover()
    expect(statuses.at(-1)?.phase).toBe("pending")
    await area.remove("signIn.attempt")
    await createSignInFlow(deps).recover()
    expect(statuses.at(-1)).toMatchObject({ error: { kind: "interrupted" }, phase: "failed" })
    expect(service.requests.filter((request) => request.method === "POST")).toHaveLength(0)
  })

  test("an issuer error ends the attempt without exposing callback text to the panel", async () => {
    const { flow, callbackURL, statuses } = setup()
    await flow.start(false)
    const url = callbackURL()
    url.searchParams.set("error", "secret-error-code")
    url.searchParams.set("error_description", "secret-verifier")
    await flow.finish(41, url.href)
    expect(statuses.at(-1)).toMatchObject({
      error: { reason: "authorization-error" },
      phase: "failed",
    })
    expect(JSON.stringify(statuses)).not.toContain("secret")
  })

  test("a newer attempt replaces the old tab and a sign-out invalidates its callback", async () => {
    const { area, callbackURL, cleared, closed, flow, service, statuses } = setup()
    await Promise.all([flow.start(false), flow.start(false)])
    await flow.cancel(41)
    expect(statuses.at(-1)?.phase).toBe("pending")
    const valid = callbackURL()
    await flow.signOut()
    await flow.finish(42, valid.href)
    expect(area.keys()).toEqual([])
    expect(closed).toEqual([41, 42])
    expect(cleared()).toBe(1)
    expect(service.requests.filter((request) => request.method === "POST")).toHaveLength(0)
    expect(statuses.at(-1)?.phase).toBe("idle")
  })

  test("sign-out clears local data and warns when revocation cannot be confirmed", async () => {
    const { cleared, deps, flow, statuses } = setup()
    await deps.store.writeCredentials({
      accessToken: "test-access",
      clientId: "saved-client",
      earliestRefreshAt: null,
      expiresAt: Date.now(),
      identity: { email: null, name: null, sub: "test-account" },
      refreshToken: "test-refresh",
      scopes: [],
    })
    await flow.signOut()
    expect(await deps.store.readCredentials()).toBeNull()
    expect(cleared()).toBe(1)
    expect(statuses.at(-1)).toMatchObject({
      error: { message: expect.stringContaining("could not confirm revocation") },
      phase: "failed",
    })
  })

  test("with an issuer that never answers, sign-out is done here at once and a new sign-in can start", async () => {
    const never = Promise.withResolvers<Response>()
    const { cleared, deps, flow, statuses } = setup(() => never.promise)
    await deps.store.writeCredentials({
      accessToken: "test-access",
      clientId: "saved-client",
      earliestRefreshAt: null,
      expiresAt: Date.now(),
      identity: { email: null, name: null, sub: "test-account" },
      refreshToken: "test-refresh",
      scopes: [],
    })
    const leaving = flow.signOut()
    await sleep(5)
    // Everything local is done although the revocation request will never be answered.
    expect(await deps.store.readCredentials()).toBeNull()
    expect(cleared()).toBe(1)
    expect(statuses.at(-1)?.phase).toBe("idle")
    expect(await flow.start(false)).toBe(true)
    expect(statuses.at(-1)?.phase).toBe("pending")
    // The sign-out as a whole is still waiting on the issuer.
    expect(await Promise.race([leaving, sleep(20).then(() => "waiting")])).toBe("waiting")
  })

  test("account data is cleared only once the credentials are gone, after a refresh holding them", async () => {
    const { cleared, deps, flow } = setup(() => jsonResponse({}, 200))
    await deps.store.writeCredentials({
      accessToken: "test-access",
      clientId: "saved-client",
      earliestRefreshAt: null,
      expiresAt: Date.now() + 3_600_000,
      identity: { email: null, name: null, sub: "test-account" },
      refreshToken: "test-refresh",
      scopes: [],
    })
    // A refresh elsewhere holds the credential lock.
    const refresh = Promise.withResolvers<null>()
    const holding = deps.lock(CREDENTIAL_LOCK, () => refresh.promise)
    const leaving = flow.signOut()
    await sleep(5)
    // Another panel could still read the account now, so nothing of it is cleared yet.
    expect(await deps.store.readCredentials()).not.toBeNull()
    expect(cleared()).toBe(0)
    refresh.resolve(null)
    await holding
    await leaving
    expect(await deps.store.readCredentials()).toBeNull()
    expect(cleared()).toBe(1)
  })

  test("a revocation that fails late does not take the status from a sign-in started meanwhile", async () => {
    const revocation = Promise.withResolvers<Response>()
    const { deps, flow, statuses } = setup(() => revocation.promise)
    await deps.store.writeCredentials({
      accessToken: "test-access",
      clientId: "saved-client",
      earliestRefreshAt: null,
      expiresAt: Date.now(),
      identity: { email: null, name: null, sub: "test-account" },
      refreshToken: "test-refresh",
      scopes: [],
    })
    const leaving = flow.signOut()
    await sleep(5)
    // Signed out here already, with the revocation request still unanswered.
    expect(await deps.store.readCredentials()).toBeNull()
    expect(statuses.at(-1)?.phase).toBe("idle")
    expect(await flow.start(false)).toBe(true)
    expect(statuses.at(-1)?.phase).toBe("pending")

    revocation.resolve(jsonResponse({}, 400))
    await leaving
    // The attempt in progress owns the status; the revocation warning does not replace it.
    expect(statuses.at(-1)?.phase).toBe("pending")
  })

  test("failed attempt cleanup cannot keep credentials or allow a late callback after sign-out", async () => {
    const { callbackURL, deps, flow, service, statuses } = setup()
    await flow.start(false)
    await deps.store.writeCredentials({
      accessToken: "test-access",
      clientId: "saved-client",
      earliestRefreshAt: null,
      expiresAt: Date.now(),
      identity: { email: null, name: null, sub: "test-account" },
      refreshToken: null,
      scopes: [],
    })
    const denied = createSignInFlow({
      ...deps,
      area: { ...deps.area, remove: () => Promise.reject(new Error("Storage unavailable")) },
    })
    await denied.signOut()
    await denied.finish(41, callbackURL().href)
    expect(await deps.store.readCredentials()).toBeNull()
    expect(statuses.at(-1)).toMatchObject({
      error: { message: expect.stringContaining("could not be cleared") },
      phase: "failed",
    })
    expect(service.requests.filter((request) => request.method === "POST")).toHaveLength(0)
  })

  test("a callback already exchanging finishes before sign-out, without leaking issuer errors", async () => {
    const arrived = Promise.withResolvers<null>()
    const response = Promise.withResolvers<Response>()
    const { callbackURL, cleared, flow, statuses } = setup(() => {
      arrived.resolve(null)
      return response.promise
    })
    await flow.start(false)
    const finishing = flow.finish(41, callbackURL().href)
    await arrived.promise
    const leaving = flow.signOut()
    response.resolve(
      jsonResponse({ error: "server-detail", error_description: "offered-code" }, 400)
    )
    await Promise.all([finishing, leaving])
    expect(statuses.at(-1)?.phase).toBe("idle")
    expect(cleared()).toBe(1)
    expect(JSON.stringify(statuses)).not.toContain("offered-code")
    expect(JSON.stringify(statuses)).not.toContain("server-detail")
  })
})
