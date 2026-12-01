/**
 * A live ChatGPT sign-in for the end-to-end tests: where it comes from, and how it gets into the
 * extension under test. Token values are never printed and never written anywhere but the
 * extension's own storage in the throwaway browser profile.
 */
import { createCredentialStore } from "@semantic-explorer/chatgpt/credential-store"
import type { Credentials, StorageArea } from "@semantic-explorer/chatgpt/credential-store"
import { parseJSONWith, z } from "@semantic-explorer/chatgpt/zod"
import type { Worker } from "playwright"

import { currentCredentials, openUserCredentialFile } from "./credential-file"

// A token closer to expiry than this could run out in the middle of a test.
const MIN_LIFETIME_MS = 5 * 60_000

/**
 * Turns the saved sign-in into the credentials to install in a browser under test, or null when
 * the access token is about to expire.
 *
 * The refresh token is deliberately left out. Refresh tokens rotate, and the terminal sign-in owns
 * this one: an extension under test that refreshed with it would end the sign-in for everything
 * else. Without one, the session can only use the access token until it expires.
 */
export const credentialsForTest = (saved: Credentials, now: number): Credentials | null =>
  saved.expiresAt - now < MIN_LIFETIME_MS ? null : { ...saved, refreshToken: null }

/**
 * Loads the live sign-in the terminal command saved (`bun e2e/sign-in.ts`), or null when there is none
 * to use: signed out, the saved file unreachable, or a token about to expire. The file is read
 * again on every call, so load right before installing. `currentCredentials` extends a token that
 * is running low through the file's own session before returning; nothing here refreshes.
 */
export const loadLiveCredentials = async (): Promise<Credentials | null> => {
  const saved = await currentCredentials(openUserCredentialFile())
  return saved.ok && saved.value !== null ? credentialsForTest(saved.value, Date.now()) : null
}

// The extension's chrome.storage.local, driven from the test through the service worker. Writes
// restrict the area to extension contexts first, the same way the extension does.
const extensionStorage = (worker: Worker): StorageArea => ({
  get: async (key) => {
    // Crosses to the worker and back as JSON text, so what was stored is checked on this side.
    const found = await worker.evaluate(async (name) => {
      const values = await chrome.storage.local.get(name)
      return JSON.stringify(values[name] ?? null)
    }, key)
    return parseJSONWith(z.string(), found)
  },
  remove: (key) =>
    worker.evaluate(async (name) => {
      await chrome.storage.local.remove(name)
    }, key),
  set: (key, value) =>
    worker.evaluate(
      async ([name, text]) => {
        await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
        await chrome.storage.local.set({ [name]: text })
      },
      [key, value] as const
    ),
})

/**
 * Signs the extension under test in with `credentials`, by writing them through the package's own
 * credential store into the extension's storage. Open panels notice and show the account.
 */
export const installCredentials = async (
  worker: Worker,
  credentials: Credentials
): Promise<void> => {
  await createCredentialStore(extensionStorage(worker)).writeCredentials(credentials)
}
