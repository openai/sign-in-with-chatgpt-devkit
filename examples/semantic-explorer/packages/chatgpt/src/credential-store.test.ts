import { describe, expect, test } from "bun:test"

import {
  createCredentialStore,
  createMemoryCredentialStore,
  permitsModelCalls,
} from "./credential-store.ts"
import type { Credentials } from "./credential-store.ts"
import { DYNAMIC_CLIENT_ID } from "./endpoints.ts"

const CREDENTIALS: Credentials = {
  accessToken: "access-1",
  clientId: "oaiapp_test",
  earliestRefreshAt: null,
  expiresAt: 1_800_000_000_000,
  identity: { email: "zoe@example.com", name: null, sub: "user-1" },
  refreshToken: "refresh-1",
  scopes: ["openid", "chatgpt.tokens.use.direct"],
}

describe("createMemoryCredentialStore", () => {
  test("starts empty", async () => {
    const store = createMemoryCredentialStore()

    expect(await store.readHostId()).toBeNull()
    expect(await store.readRegistration()).toBeNull()
    expect(await store.readCredentials()).toBeNull()
  })

  test("reads back what was written", async () => {
    const store = createMemoryCredentialStore()
    await store.writeHostId("urn:uuid:0b0f6a2e-58a5-4d0c-9a53-0c1f0e3d1a11")
    await store.writeRegistration({ clientId: "oaiapp_test", identity: CREDENTIALS.identity })
    await store.writeCredentials(CREDENTIALS)

    expect(await store.readHostId()).toBe("urn:uuid:0b0f6a2e-58a5-4d0c-9a53-0c1f0e3d1a11")
    expect(await store.readRegistration()).toEqual({
      clientId: "oaiapp_test",
      identity: CREDENTIALS.identity,
    })
    expect(await store.readCredentials()).toEqual(CREDENTIALS)
  })

  test("clearing credentials keeps the host id and the registration", async () => {
    const store = createMemoryCredentialStore()
    await store.writeHostId("urn:uuid:0b0f6a2e-58a5-4d0c-9a53-0c1f0e3d1a11")
    await store.writeRegistration({ clientId: "oaiapp_test", identity: null })
    await store.writeCredentials(CREDENTIALS)
    await store.clearCredentials()

    expect(await store.readCredentials()).toBeNull()
    expect(await store.readHostId()).not.toBeNull()
    expect(await store.readRegistration()).toEqual({ clientId: "oaiapp_test", identity: null })
  })
})

describe("createCredentialStore", () => {
  test("never persists the placeholder and disregards saved records containing it", async () => {
    const credentials = { ...CREDENTIALS, clientId: DYNAMIC_CLIENT_ID }
    const registration = { clientId: DYNAMIC_CLIENT_ID, identity: null }
    const values = new Map<string, string>()
    const store = createCredentialStore({
      get: (key) => Promise.resolve(values.get(key) ?? null),
      remove: () => Promise.resolve(),
      set: (key, value) => {
        values.set(key, value)
        return Promise.resolve()
      },
    })

    await expect(store.writeCredentials(credentials)).rejects.toThrow()
    await expect(store.writeRegistration(registration)).rejects.toThrow()
    expect(values.size).toBe(0)
    values.set("chatgpt.credentials", JSON.stringify(credentials))
    values.set("chatgpt.registration", JSON.stringify(registration))
    expect(await store.readCredentials()).toBeNull()
    expect(await store.readRegistration()).toBeNull()
  })

  test("reads a record that no longer parses as absent", async () => {
    const values = new Map([
      ["chatgpt.credentials", JSON.stringify({ ...CREDENTIALS, accessToken: 42 })],
      ["chatgpt.registration", "{ not json"],
    ])
    const store = createCredentialStore({
      get: (key) => Promise.resolve(values.get(key) ?? null),
      remove: () => Promise.resolve(),
      set: () => Promise.resolve(),
    })

    expect(await store.readCredentials()).toBeNull()
    expect(await store.readRegistration()).toBeNull()
  })
})

describe("permitsModelCalls", () => {
  test("requires the direct token scope", () => {
    expect(permitsModelCalls(CREDENTIALS.scopes)).toBe(true)
    expect(permitsModelCalls(["openid", "profile", "email", "offline_access"])).toBe(false)
  })
})
