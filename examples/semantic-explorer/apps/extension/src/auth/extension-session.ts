import { createCredentialStore } from "@semantic-explorer/chatgpt/credential-store"
import type { Fetch, Lock } from "@semantic-explorer/chatgpt/platform"
import { createSession } from "@semantic-explorer/chatgpt/session"
import type { Session } from "@semantic-explorer/chatgpt/session"

import { requestAccessToken } from "../background/worker-protocol"
import { localArea } from "../storage/areas"

/** The platform `fetch`, wrapped so it is never called as a method of another object. */
export const extensionFetch: Fetch = (input, init) => fetch(input, init)

/** Where the ChatGPT tokens live: `chrome.storage.local`, closed to content scripts. */
export const credentialStore = createCredentialStore(localArea)

/** Serializes operations across the extension's worker and pages. */
export const webLock: Lock = (name, task) => navigator.locks.request(name, task)

/** The worker owns rotating refresh tokens so closing the requesting panel cannot lose a write. */
export const createWorkerSession = (): Session =>
  createSession({ fetch: extensionFetch, lock: webLock, now: Date.now, store: credentialStore })

/** The panel reads its status locally and asks the worker for a usable token for SDK requests. */
export const createExtensionSession = (): Session => ({
  ...createWorkerSession(),
  accessToken: requestAccessToken,
})
