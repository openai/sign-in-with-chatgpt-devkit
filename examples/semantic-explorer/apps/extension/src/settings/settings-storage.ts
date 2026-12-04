import type { StorageArea } from "@semantic-explorer/chatgpt/credential-store"
import { failure } from "@semantic-explorer/chatgpt/errors"
import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import { listModels } from "@semantic-explorer/chatgpt/models"
import type { Model } from "@semantic-explorer/chatgpt/models"
import type { Lock } from "@semantic-explorer/chatgpt/platform"
import { err } from "@semantic-explorer/chatgpt/result"
import type { Result } from "@semantic-explorer/chatgpt/result"
import { z } from "@semantic-explorer/chatgpt/zod"
import type { OpenAI } from "openai"

import { jsonRecord } from "../storage/json-record"
import type { JSONRecord } from "../storage/json-record"
import { NO_SAVED_SETTINGS } from "./settings"
import type { SavedSettings } from "./settings"

/** The account's model list as last fetched, kept so the pickers render before any request. */
export type CachedModelList = {
  readonly accountId: string
  readonly models: readonly Model[]
  /** When it was fetched, in epoch milliseconds. */
  readonly fetchedAt: number
}

const modelSchema: z.ZodType<Model> = z.object({
  defaultReasoningEffort: z.string().nullable(),
  description: z.string().nullable(),
  displayName: z.string(),
  reasoningEfforts: z.array(z.object({ description: z.string().nullable(), effort: z.string() })),
  serviceTiers: z.array(
    z.object({ description: z.string().nullable(), id: z.string(), name: z.string() })
  ),
  slug: z.string().min(1),
})

/** The saved settings record in `area`. */
export const savedSettingsRecord = (area: StorageArea): JSONRecord<SavedSettings> =>
  jsonRecord(
    area,
    "settings",
    z.object({
      effort: z.string().nullable(),
      fontFamily: z.string().nullable().optional(),
      fontSize: z.string().nullable().optional(),
      model: z.string().nullable(),
      theme: z.string().nullable().optional(),
      tier: z.string().nullable(),
    })
  )

/** Changes one preference against the latest settings, including picks made in another panel. */
export const writeSetting = (
  record: JSONRecord<SavedSettings>,
  name: keyof SavedSettings,
  value: string | null,
  lock: Lock
): Promise<void> =>
  lock(record.key, async () => {
    const current = (await record.read()) ?? NO_SAVED_SETTINGS
    await record.write({ ...current, [name]: value })
  })

/** The cached model list record in `area`. */
export const modelListRecord = (area: StorageArea): JSONRecord<CachedModelList> =>
  jsonRecord<CachedModelList>(
    area,
    "models",
    z.object({ accountId: z.string(), fetchedAt: z.number(), models: z.array(modelSchema) })
  )

/** Waits out model-list writes already in flight before removing the signed-out account's list. */
export const clearModelList = (record: JSONRecord<CachedModelList>, lock: Lock): Promise<void> =>
  lock(record.key, record.remove)

/** Fetches the account's model list and caches it while the same sign-in is still active. */
export const refreshModelList = async (
  sdk: OpenAI,
  record: JSONRecord<CachedModelList>,
  now: () => number,
  accountId: string,
  signal: AbortSignal,
  storage: { readonly lock: Lock; readonly readAccountId: () => Promise<string | null> }
): Promise<Result<readonly Model[], ChatGPTError>> => {
  if (signal.aborted) {
    return err(failure("cancelled"))
  }
  const listed = await listModels(sdk)
  if (signal.aborted) {
    return err(failure("cancelled"))
  }
  if (listed.ok) {
    // The pickers and the first model request can use this list while the cache is saving it.
    const fetchedAt = now()
    void storage
      .lock(record.key, async () => {
        if (!signal.aborted && (await storage.readAccountId()) === accountId) {
          await record.write({ accountId, fetchedAt, models: listed.value })
        }
      })
      .catch(() => {
        // A full cache can still serve this list from panel memory.
      })
  }
  return listed
}
