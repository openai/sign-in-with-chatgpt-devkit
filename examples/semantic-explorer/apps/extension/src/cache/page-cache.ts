import type { StorageArea } from "@semantic-explorer/chatgpt/credential-store"
import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"
import type { Lock } from "@semantic-explorer/chatgpt/platform"
import { z } from "@semantic-explorer/chatgpt/zod"
import type { ExploreBullet } from "@semantic-explorer/outline/explore-parser"
import { formatRange } from "@semantic-explorer/outline/movement"
import type { BlockRange, CompactParagraph, Movement } from "@semantic-explorer/outline/movement"
import type { RelatedPage } from "@semantic-explorer/outline/related-parser"

import { jsonRecord } from "../storage/json-record"
import type { JSONRecord } from "../storage/json-record"

/** What a cached outline is an outline of. Any difference is a different cache entry. */
export type PageKey = {
  readonly accountId: string
  /** The page's URL without its fragment. */
  readonly url: string
  /** The content script's hash of the extracted blocks. */
  readonly fingerprint: string
  /** The slug of the model that wrote the outline. */
  readonly model: string
  readonly promptVersion: string
}

/** A finished outline and whatever compact renditions and explore results were made for it. */
export type CachedPage = {
  readonly movements: readonly Movement[]
  /** The outline's one sentence on the whole page, or "" when it wrote none. */
  readonly gist: string
  /** Compact paragraphs by movement range, written as `formatRange` writes it. */
  readonly compact: { readonly [range: string]: readonly CompactParagraph[] }
  /** Complete explore results by the path of the node they were explored from. */
  readonly explore: { readonly [path: string]: readonly ExploreBullet[] }
  /** The pages beside this one, once a request for them completed; null until then. */
  readonly related: readonly RelatedPage[] | null
  /**
   * Which writing of the outline this is. Points, explore results and related pages are added to
   * it only for the revision they were made for: an outline written again since, by another
   * panel's regenerate, has other sections and points at the same places.
   */
  readonly revision: string
}

/** What may be cached with a finished outline, from work that finished before it. */
export type OutlineExtras = Partial<Omit<CachedPage, "movements">>

/** The cache for one page key. */
export type PageCacheEntry = {
  /** Resolves the cached page and marks it as just used, or null when there is none. */
  readonly read: () => Promise<CachedPage | null>
  /** Stores a finished outline, replacing whatever was cached for the page. */
  readonly writeOutline: (movements: readonly Movement[], extras?: OutlineExtras) => Promise<void>
  /** Adds one movement's compact rendition to the cached page, if the page is still cached. */
  /** Adds them only while the cached page is still at `revision`; likewise the two below. */
  readonly writeCompact: (
    range: BlockRange,
    paragraphs: readonly CompactParagraph[],
    revision: string
  ) => Promise<void>
  /** Adds one node's complete explore result to the cached page, if the page is still cached. */
  readonly writeExplore: (
    path: string,
    bullets: readonly ExploreBullet[],
    revision: string
  ) => Promise<void>
  /** Adds the pages beside this one to the cached page, if the page is still cached. */
  readonly writeRelated: (pages: readonly RelatedPage[], revision: string) => Promise<void>
}

/** The cache of finished outlines. */
export type PageCache = {
  /** Removes indexed pages and records left unindexed by interrupted writes. */
  readonly clear: (storageKeys: () => Promise<readonly string[]>) => Promise<void>
  readonly entry: (key: PageKey) => PageCacheEntry
}

/**
 * How many pages are kept. The least recently used page goes first. A typical page with some
 * points, explore results and related pages is about 15 kB stored, a long page with everything
 * open about 75 kB, so this can outgrow `chrome.storage.local`'s 10 MB default quota; the
 * manifest asks for `unlimitedStorage`, and a write refused for space makes room and tries again.
 */
export const MAX_CACHED_PAGES = 200

const rangeSchema = z.object({ end: z.number().int(), start: z.number().int() })

// JSON has no `undefined`, so a bullet without a link is stored without the key and read back
// with it.
const exploreBulletSchema = z
  .object({
    link: z.object({ title: z.string(), url: z.string() }).optional(),
    text: z.string(),
  })
  .transform(({ link, text }): ExploreBullet => ({ link, text }))

const cachedPageSchema = z.object({
  compact: z.record(z.string(), z.array(z.object({ range: rangeSchema, text: z.string() }))),
  // Pages cached before explore existed have no such field, and read as explored nowhere.
  explore: z.record(z.string(), z.array(exploreBulletSchema)).default({}),
  // Pages cached before the page line existed have no sentence on the whole page.
  gist: z.string().default(""),
  related: z
    .array(z.object({ gist: z.string(), title: z.string(), url: z.string() }))
    .nullable()
    .default(null),
  // Pages cached before revisions existed share the empty one.
  revision: z.string().default(""),
  movements: z
    .array(
      z.object({
        gist: z.string(),
        heading: z.string(),
        id: z.number().int(),
        range: rangeSchema,
      })
    )
    .min(1),
})

const ignoreFailure = (): void => {
  // Cache maintenance is best effort. The outline is already available in the panel.
}

/** A page URL as the cache keys it: without the fragment, which only names a place in the page. */
export const pageURL = (url: string): string => {
  const parsed = URL.canParse(url) ? new URL(url) : null
  if (parsed === null) {
    return url
  }
  parsed.hash = ""
  return parsed.href
}

const PAGE_PREFIX = "cache.page "

/** A page record key with unambiguous boundaries between the account, request and page fields. */
export const pageStorageKey = (key: PageKey): string =>
  PAGE_PREFIX +
  JSON.stringify([key.accountId, key.promptVersion, key.model, key.fingerprint, pageURL(key.url)])

/** A most-recently-used list after a touch, and the keys that fell off its end. */
export type Touched = { readonly recent: readonly string[]; readonly evicted: readonly string[] }

/** Moves `key` to the front of a most-recently-used list and cuts the list to `cap`. */
export const touchRecent = (recent: readonly string[], key: string, cap: number): Touched => {
  const ordered = [key, ...recent.filter((other) => other !== key)]

  return { evicted: ordered.slice(cap), recent: ordered.slice(0, cap) }
}

/**
 * Creates the outline cache over a string storage area: one record per page, and one index record
 * listing the pages from most to least recently used.
 *
 * Pass the extension origin's Web Lock so every panel serializes its changes to the shared index
 * and page records. A read can return immediately and refresh recency after the cached paint.
 */
export const createPageCache = (
  area: StorageArea,
  cap: number = MAX_CACHED_PAGES,
  lock: Lock = createInProcessLock(),
  readAccountId?: () => Promise<string | null>
): PageCache => {
  const index = jsonRecord<readonly string[]>(
    area,
    "cache.index",
    z.array(z.string().startsWith(PAGE_PREFIX))
  )

  const pageRecord = (key: PageKey): JSONRecord<CachedPage> =>
    jsonRecord<CachedPage>(area, pageStorageKey(key), cachedPageSchema)

  return {
    clear: (storageKeys) =>
      lock(index.key, async () => {
        const keys = await storageKeys()
        await Promise.all(
          keys.flatMap((key) => (key.startsWith(PAGE_PREFIX) ? [area.remove(key)] : []))
        )
        await index.remove()
      }),
    entry: (key) => {
      const record = pageRecord(key)
      const inTurn = (write: () => Promise<void>): Promise<void> =>
        lock(index.key, async () => {
          // Another panel can finish work before receiving the worker's sign-out notification.
          if (!readAccountId || (await readAccountId()) === key.accountId) {
            await write()
          }
        }).catch(ignoreFailure)

      return {
        read: async () => {
          const page = await record.read().catch(() => null)
          if (page !== null) {
            void inTurn(async () => {
              const recent = await index.read()
              // A write may have evicted this record while the read was in flight.
              if (recent?.includes(record.key) && recent[0] !== record.key) {
                await index.write(touchRecent(recent, record.key, cap).recent)
              }
            })
          }
          return page
        },
        writeCompact: (range, paragraphs, revision) =>
          inTurn(async () => {
            const page = await record.read()
            if (page?.revision === revision) {
              await record.write({
                ...page,
                compact: { ...page.compact, [formatRange(range)]: paragraphs },
              })
            }
          }),
        writeExplore: (path, bullets, revision) =>
          inTurn(async () => {
            const page = await record.read()
            if (page?.revision === revision) {
              await record.write({ ...page, explore: { ...page.explore, [path]: bullets } })
            }
          }),
        writeRelated: (pages, revision) =>
          inTurn(async () => {
            const page = await record.read()
            if (page?.revision === revision) {
              await record.write({ ...page, related: pages })
            }
          }),
        writeOutline: (
          movements,
          {
            compact = {},
            explore = {},
            gist = "",
            related = null,
            revision = crypto.randomUUID(),
          } = {}
        ) =>
          inTurn(async () => {
            const { recent, evicted } = touchRecent((await index.read()) ?? [], record.key, cap)
            await Promise.all(evicted.map((old) => area.remove(old)))
            // Free space before the replacement and index it before writing its potentially large
            // payload. An interrupted write then leaves at most an indexed miss.
            await index.write(recent)
            if (recent.includes(record.key)) {
              const page = { compact, explore, gist, movements, related, revision }
              await record.write(page).catch(async () => {
                // A full storage area refuses the write. The older half of the other pages makes
                // room, once; if that is not enough, the page is left out of the index.
                const kept = recent.slice(0, Math.ceil(recent.length / 2))
                await Promise.all(recent.slice(kept.length).map((old) => area.remove(old)))
                await index.write(kept)
                await record.write(page).catch(() => index.write(kept.slice(1)))
              })
            }
          }),
      }
    },
  }
}
