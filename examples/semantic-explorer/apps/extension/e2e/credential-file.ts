import { AsyncLocalStorage } from "node:async_hooks"
import { constants } from "node:fs"
import { mkdir, open, rename, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"

import { createCredentialStore } from "@semantic-explorer/chatgpt/credential-store"
import type {
  Credentials,
  CredentialStore,
  StorageArea,
} from "@semantic-explorer/chatgpt/credential-store"
import { failure } from "@semantic-explorer/chatgpt/errors"
import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"
import type { Clock, Fetch, Lock } from "@semantic-explorer/chatgpt/platform"
import { err, ok } from "@semantic-explorer/chatgpt/result"
import type { Result } from "@semantic-explorer/chatgpt/result"
import { createSession, createSessionWithMinimumLifetime } from "@semantic-explorer/chatgpt/session"
import type { Session } from "@semantic-explorer/chatgpt/session"
import { parseJSONWith, z } from "@semantic-explorer/chatgpt/zod"

/** How much lifetime a token handed to a test or a benchmark run should have left. */
export const COMFORTABLE_LIFETIME_MS = 20 * 60_000

// Keep the parsed object so even "__proto__" is an ordinary key in this string-keyed area.
const stringRecord = (value: unknown): value is Record<string, string> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.values(value).every((entry): entry is string => typeof entry === "string")

const fileSchema = z.custom<Record<string, string>>(stringRecord)

/** A file that exists but cannot be decoded as a string key-value area. */
export class CredentialFileFormatError extends Error {
  override name = "CredentialFileFormatError"
}

// The sidecar has a stable inode across credential-file renames. OS-backed SQLite locks are
// released if a writer crashes. Never unlink the sidecar: another process may already hold it.
const holding = new AsyncLocalStorage<string>()
const takeTurns = createInProcessLock()
const beginExclusiveWrite = async (database: DatabaseSync): Promise<void> => {
  try {
    database.exec("BEGIN IMMEDIATE")
  } catch (error) {
    // SQLite reports contention as SQLITE_BUSY (5).
    if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) {
      throw error
    }
    await sleep(25)
    await beginExclusiveWrite(database)
  }
}

const credentialLock = (filePath: string): Lock => {
  const name = path.resolve(filePath)
  return (_name, task) => {
    if (holding.getStore() === name) {
      return task()
    }
    return takeTurns(name, async () => {
      await mkdir(path.dirname(name), { mode: 0o700, recursive: true })
      const sidecar = `${name}.lock`
      try {
        const handle = await open(sidecar, "wx", 0o600)
        await handle.close()
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error
        }
      }
      const database = new DatabaseSync(sidecar)
      try {
        // Waiting in SQLite itself blocks the Node.js event loop, including responses from the issuer.
        database.exec("PRAGMA busy_timeout = 0")
        await beginExclusiveWrite(database)
        return await holding.run(name, task)
      } finally {
        database.close()
      }
    })
  }
}

/**
 * Where the terminal tools keep the sign-in: the path in `OSZ_CREDENTIALS_FILE` when it is set
 * (tests point it at a temporary file), otherwise `~/.config/semantic-explorer/store.json`.
 */
export const credentialFilePath = (override: string | undefined): string =>
  override === undefined || override === ""
    ? path.join(homedir(), ".config", "semantic-explorer", "store.json")
    : override

// Flushes a directory entry to disk, where the platform allows a directory to be opened.
const syncDirectory = async (directory: string): Promise<void> => {
  try {
    const handle = await open(directory, "r")
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // Not possible on every platform; the rename itself has still happened.
  }
}

/**
 * A storage area kept in one JSON file. The file is read on every `get`, so another process that
 * opens the same path sees what this one wrote. It is created with mode 0600 in a directory
 * created with mode 0700, and replaced atomically: the new contents are written to a temporary
 * file and flushed to disk before it is renamed over the old one, so a reader, or a machine that
 * loses power, sees the old file or the new one, never a partial one.
 *
 * A missing file reads as empty. A file that exists but cannot be read as a credential file makes
 * every operation throw, because treating it as empty would let the next write erase it.
 *
 * Cooperating writers take the same file lock across processes before reading and replacing
 * the contents, including when a session already holds that lock for a token rotation.
 */
export const createFileStorageArea = (filePath: string): StorageArea => {
  const lock = credentialLock(filePath)
  const readText = async (): Promise<string | null> => {
    try {
      // Opening a FIFO for a blocking read could otherwise hang the command before validation.
      const handle = await open(filePath, constants.O_NONBLOCK)
      try {
        const info = await handle.stat()
        if (!info.isFile()) {
          throw new CredentialFileFormatError(`${filePath} is not a credential file.`)
        }
        return await handle.readFile("utf-8")
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return null
      }
      throw error
    }
  }

  const parse = (text: string | null): { readonly [key: string]: string } => {
    if (text === null) {
      return {}
    }
    const values = parseJSONWith(fileSchema, text)
    if (values === null) {
      throw new CredentialFileFormatError(
        `${filePath} is not a credential file. Move it away and sign in again.`
      )
    }
    return values
  }

  const change = async (
    apply: (values: { readonly [key: string]: string }) => { readonly [key: string]: string }
  ): Promise<void> => {
    const next = apply(parse(await readText()))
    // In the same directory, because a rename is only atomic within one file system.
    const temporary = `${filePath}.${crypto.randomUUID()}.tmp`
    try {
      const handle = await open(temporary, "w", 0o600)
      try {
        await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temporary, filePath)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
    await syncDirectory(path.dirname(filePath))
  }

  return {
    get: async (key) => {
      const values = parse(await readText())
      return Object.hasOwn(values, key) ? (values[key] ?? null) : null
    },
    remove: (key) => lock(filePath, () => change(({ [key]: _removed, ...rest }) => rest)),
    set: (key, value) => lock(filePath, () => change((values) => ({ ...values, [key]: value }))),
  }
}

/** A credential file opened for use: the package's store and session over it. */
export type CredentialFile = {
  readonly path: string
  readonly store: CredentialStore
  readonly session: Session
  readonly fetch: Fetch
  readonly now: Clock
}

// Handles for one file share in-process session recovery when a rotation cannot be saved.
const stores = new Map<string, CredentialStore>()

/** Opens the credential file at `path` without I/O. `now` must return epoch milliseconds. */
export const openCredentialFile = (deps: {
  readonly path: string
  readonly fetch: Fetch
  readonly now: Clock
}): CredentialFile => {
  const name = path.resolve(deps.path)
  let store = stores.get(name)
  if (store === undefined) {
    store = createCredentialStore(createFileStorageArea(name))
    stores.set(name, store)
  }
  const session = createSession({
    fetch: deps.fetch,
    lock: credentialLock(name),
    now: deps.now,
    store,
  })
  return { ...deps, session, store }
}

/** Opens the user's own credential file with the real network and clock. */
export const openUserCredentialFile = (): CredentialFile =>
  openCredentialFile({
    fetch,
    now: Date.now,
    path: credentialFilePath(process.env.OSZ_CREDENTIALS_FILE),
  })

/**
 * Returns the signed-in credentials with at least `minimumLifetimeMs` left on the access token,
 * for installing into a browser under test, or null when signed out. A token with less left is
 * refreshed first through a session, so the rotated refresh token is in the file before this
 * returns. The error is a refresh that could not be attempted (offline, the issuer down or
 * blocked), with the credentials still in the file, or a refreshed set the file could not take.
 *
 * Credentials without a refresh token cannot be extended and are returned as they are while the
 * access token is valid.
 */
export const currentCredentials = async (
  file: CredentialFile,
  minimumLifetimeMs: number = COMFORTABLE_LIFETIME_MS
): Promise<Result<Credentials | null>> => {
  const { fetch, now, store } = file
  try {
    const saved = await store.readCredentials()
    if (saved === null || (saved.refreshToken === null && saved.expiresAt > now())) {
      return ok(saved)
    }
    const session = createSessionWithMinimumLifetime(
      { fetch, lock: credentialLock(file.path), now, store },
      minimumLifetimeMs
    )
    const token = await session.accessToken()
    if (!token.ok) {
      return token.error.kind === "signed-out" ? ok(null) : token
    }
    const current = await store.readCredentials()
    if (current === null) {
      return ok(null)
    }
    if (!session.isPersisted() || current.accessToken !== token.value) {
      return err(
        failure(
          "unavailable",
          undefined,
          "The refreshed sign-in could not be saved to the credential file. Try again."
        )
      )
    }
    if (current.expiresAt - now() < minimumLifetimeMs && current.refreshToken !== null) {
      return err(
        failure(
          "unavailable",
          undefined,
          "The new access token expires before the requested lifetime."
        )
      )
    }
    return ok(current)
  } catch {
    return err(
      failure("unavailable", undefined, "The credential file could not be accessed. Try again.")
    )
  }
}
