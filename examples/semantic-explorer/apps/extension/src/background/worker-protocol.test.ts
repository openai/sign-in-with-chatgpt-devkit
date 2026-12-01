import { expect, test } from "bun:test"

import { createMemoryCredentialStore } from "@semantic-explorer/chatgpt/credential-store"
import { DISCOVERY_URL } from "@semantic-explorer/chatgpt/endpoints"
import { createSession } from "@semantic-explorer/chatgpt/session"
import { createFakeFetch, FAKE_DISCOVERY, jsonResponse } from "@semantic-explorer/chatgpt/testing"

import { accessTokenForPanel, isWorkerCommand, requestAccessToken } from "./worker-protocol"

test("only this extension's pages can request access tokens from the worker", () => {
  const runtime = {
    getURL: (path: string) => `chrome-extension://this-extension/${path}`,
    id: "this-extension",
  }
  const ownPage = runtime.getURL("src/panel/index.html?tabId=1")
  const command = { type: "worker/access-token" }
  expect(isWorkerCommand(command, { id: runtime.id, url: ownPage }, runtime)).toBe(true)
  for (const sender of [
    { id: runtime.id, url: "https://example.test" },
    { id: "other-extension", url: ownPage },
    { id: runtime.id, url: "chrome-extension://this-extension.example/panel.html" },
    { id: runtime.id },
  ]) {
    expect(isWorkerCommand(command, sender, runtime)).toBe(false)
  }
})

test("worker channel loss resolves to a visible network error", async () => {
  expect(
    await requestAccessToken(() => Promise.reject(new Error("No receiving end")))
  ).toMatchObject({
    error: { kind: "network" },
    ok: false,
  })
  expect(await requestAccessToken(() => Promise.resolve(null))).toMatchObject({
    error: { kind: "network" },
    ok: false,
  })
})

test("closing the panel after rotation cannot interrupt the worker's credential write", async () => {
  const store = createMemoryCredentialStore()
  const entered = Promise.withResolvers<null>()
  const release = Promise.withResolvers<null>()
  const service = createFakeFetch((request) =>
    request.url === DISCOVERY_URL
      ? jsonResponse(FAKE_DISCOVERY)
      : jsonResponse({
          access_token: "fresh",
          expires_in: 900,
          refresh_token: "rotated",
          token_type: "bearer",
        })
  )
  await store.writeCredentials({
    accessToken: "expired",
    clientId: "registered-client",
    earliestRefreshAt: null,
    expiresAt: 0,
    identity: { email: null, name: null, sub: "test-account" },
    refreshToken: "initial",
    scopes: [],
  })
  const worker = createSession({
    fetch: service.fetch,
    now: Date.now,
    store: {
      ...store,
      writeCredentials: async (credentials) => {
        entered.resolve(null)
        await release.promise
        await store.writeCredentials(credentials)
      },
    },
  })
  const response = accessTokenForPanel(worker)
  const disconnect = Promise.withResolvers<null>()
  const panel = requestAccessToken(() => Promise.race([response, disconnect.promise]))
  await entered.promise
  disconnect.resolve(null)
  expect(await panel).toMatchObject({ ok: false })
  release.resolve(null)
  expect(await response).toEqual({ ok: true, value: "fresh" })
  expect(await store.readCredentials()).toMatchObject({ refreshToken: "rotated" })
})
