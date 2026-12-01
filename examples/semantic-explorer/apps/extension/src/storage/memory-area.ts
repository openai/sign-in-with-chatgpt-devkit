import type { StorageArea } from "@semantic-explorer/chatgpt/credential-store"

/** An in-memory string area, for unit tests of code that reads and writes storage records. */
export const createMemoryArea = (): StorageArea & { readonly keys: () => string[] } => {
  const values = new Map<string, string>()

  return {
    get: (key) => Promise.resolve(values.get(key) ?? null),
    keys: () => [...values.keys()],
    remove: (key) => {
      values.delete(key)
      return Promise.resolve()
    },
    set: (key, value) => {
      values.set(key, value)
      return Promise.resolve()
    },
  }
}
