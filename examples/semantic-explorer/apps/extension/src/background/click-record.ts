import type { StorageArea } from "@semantic-explorer/chatgpt/credential-store"
import type { Lock } from "@semantic-explorer/chatgpt/platform"
import { z } from "@semantic-explorer/chatgpt/zod"

import { jsonRecord } from "../storage/json-record"

/** The latest toolbar click: which tab, and when in epoch milliseconds. */
export type ClickRecord = {
  readonly tabId: number
  readonly at: number
}

/**
 * A click older than this no longer explains why a panel is opening. A side panel loads in well
 * under a second; the slack is for a cold browser.
 */
export const CLICK_FRESH_MS = 10_000

/**
 * The click record in session storage. The worker writes it on every toolbar click; a panel that
 * opens, or is already open, takes a fresh one as the request to outline that tab.
 */
export const clickRecord = (
  windowId: number,
  area: StorageArea,
  lock: Lock = (name, task) => navigator.locks.request(name, task)
) => {
  const record = jsonRecord<ClickRecord>(
    area,
    `action.click.${windowId}`,
    z.object({ at: z.number(), tabId: z.number().int() })
  )
  return {
    ...record,
    consume: (click: ClickRecord) =>
      lock(record.key, async () => {
        const latest = await record.read()
        if (latest?.at === click.at && latest.tabId === click.tabId) {
          await record.remove()
          return true
        }
        return false
      }),
    write: (click: ClickRecord) => lock(record.key, () => record.write(click)),
  }
}
