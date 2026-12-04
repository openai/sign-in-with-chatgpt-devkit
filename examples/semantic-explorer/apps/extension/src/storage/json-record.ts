import type { StorageArea } from "@semantic-explorer/chatgpt/credential-store"
import { parseJSONWith } from "@semantic-explorer/chatgpt/zod"
import type { z } from "@semantic-explorer/chatgpt/zod"

/** One JSON record under one storage key, validated every time it is read. */
export type JSONRecord<T> = {
  readonly key: string
  /** Resolves null when the record is absent or no longer matches its schema. */
  readonly read: () => Promise<T | null>
  readonly write: (value: T) => Promise<void>
  readonly remove: () => Promise<void>
  /** Parses the raw text a storage change event carries for this key. */
  readonly parse: (text: string) => T | null
}

/** Binds a storage key to the schema of the record kept under it. */
export const jsonRecord = <T>(
  area: StorageArea,
  key: string,
  schema: z.ZodType<T>
): JSONRecord<T> => {
  const parse = (text: string): T | null => parseJSONWith(schema, text)

  return {
    key,
    parse,
    read: async () => {
      const text = await area.get(key)
      return text === null ? null : parse(text)
    },
    remove: () => area.remove(key),
    write: (value) => area.set(key, JSON.stringify(value)),
  }
}
