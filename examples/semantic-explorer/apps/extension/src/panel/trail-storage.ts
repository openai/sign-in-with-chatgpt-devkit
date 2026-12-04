import type { StorageArea } from "@semantic-explorer/chatgpt/credential-store"
import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"
import type { Lock } from "@semantic-explorer/chatgpt/platform"
import { z } from "@semantic-explorer/chatgpt/zod"

import { jsonRecord } from "../storage/json-record"
import type { PageNode } from "./trail"

/** Every tab's trail, and the account they belong to. */
type StoredTrails = {
  readonly accountId: string
  readonly tabs: { readonly [tabId: string]: readonly PageNode[] }
}

const nodeSchema = z.object({
  gist: z.string().nullable(),
  related: z.boolean().optional(),
  title: z.string(),
  url: z.string(),
})

/**
 * Where the trails are kept: session storage, so a reopened panel or a restarted worker keeps
 * them. They belong to one account: another account reads none, and its first write replaces them.
 */
export type TrailStorage = {
  readonly read: (accountId: string, tabId: number) => Promise<readonly PageNode[]>
  /** Saves a tab's trail, unless `accountId` is no longer the signed-in account. */
  readonly write: (accountId: string, tabId: number, trail: readonly PageNode[]) => Promise<void>
  /** Forgets a closed tab's trail. */
  readonly forget: (tabId: number) => Promise<void>
  /** Forgets every trail, as signing out does. */
  readonly clear: () => Promise<void>
}

/**
 * Keeps every tab's trail in one record of `area`. Panels in several windows and the worker
 * change it, so each change reads the record again under `lock`. `readAccountId` is asked inside
 * the lock, so a panel that has not yet heard of a sign-out cannot write a trail back after the
 * worker cleared them.
 */
export const trailStorage = (
  area: StorageArea,
  lock: Lock = createInProcessLock(),
  readAccountId?: () => Promise<string | null>
): TrailStorage => {
  const record = jsonRecord<StoredTrails>(
    area,
    "panel.trails",
    z.object({ accountId: z.string(), tabs: z.record(z.string(), z.array(nodeSchema)) })
  )
  return {
    clear: () => lock(record.key, () => record.remove()),
    forget: (tabId) =>
      lock(record.key, async () => {
        const stored = await record.read()
        if (stored !== null && String(tabId) in stored.tabs) {
          const tabs = Object.fromEntries(
            Object.entries(stored.tabs).filter(([key]) => key !== String(tabId))
          )
          await record.write({ ...stored, tabs })
        }
      }),
    read: async (accountId, tabId) => {
      const stored = await record.read()
      return stored?.accountId === accountId ? (stored.tabs[String(tabId)] ?? []) : []
    },
    write: (accountId, tabId, trail) =>
      lock(record.key, async () => {
        if (readAccountId !== undefined && (await readAccountId()) !== accountId) {
          return
        }
        const stored = await record.read()
        const tabs = stored?.accountId === accountId ? stored.tabs : {}
        await record.write({ accountId, tabs: { ...tabs, [String(tabId)]: trail } })
      }),
  }
}
