import type { StorageArea } from "@semantic-explorer/chatgpt/credential-store"

const isString = (value: unknown): value is string => typeof value === "string"

/**
 * Adapts a `chrome.storage` area to the string key-value area the rest of the extension reads and
 * writes through. Every record is stored as JSON text and validated by its owner on the way out,
 * so nothing downstream handles untyped storage values.
 *
 * Every operation first waits for `ready`. An area that must be restricted before use passes the
 * promise of that restriction, and a failed restriction then fails every read and write instead of
 * letting one through.
 */
export const stringArea = (
  area: Pick<chrome.storage.StorageArea, "get" | "remove" | "set">,
  ready: Promise<void> = Promise.resolve()
): StorageArea => {
  // The worker may never use local storage during this lifetime. Observe a rejected access
  // restriction immediately, while keeping its original rejection for every attempted operation.
  void ready.catch(() => null)
  return {
    get: async (key) => {
      await ready
      const found = await area.get(key)
      const value: unknown = found[key]
      return isString(value) ? value : null
    },
    remove: async (key) => {
      await ready
      await area.remove(key)
    },
    set: async (key, value) => {
      await ready
      await area.set({ [key]: value })
    },
  }
}
