/**
 * Launches Chromium with the built extension loaded, and drives the content script through the
 * extension's service worker. Shared by the end-to-end tests.
 */
import { existsSync } from "node:fs"
import { cp, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import type { Block } from "@semantic-explorer/outline/block"
import type { BrowserContext, Page, Worker } from "playwright"
import { chromium } from "playwright"

import type { ContentRequest, ContentResponse } from "../src/messages"
import { CONTENT_SCRIPT_FILE } from "../src/messages"

/**
 * Absolute path of the built, unpacked extension: `OSZ_OUT_DIR` when set, resolved against
 * apps/extension the way vite resolves it, so tests can load a private build; otherwise `dist`.
 */
export const EXTENSION_DIST = path.resolve(
  import.meta.dirname,
  "..",
  process.env.OSZ_OUT_DIR ?? "dist"
)

/** A Chromium instance with the extension loaded. */
export type ExtensionBrowser = {
  readonly context: BrowserContext
  /** The extension's background service worker; `evaluate` runs code with full `chrome.*` access. */
  readonly worker: Worker
  readonly extensionId: string
  /**
   * Every URL the pages requested, in order. With `allowedOrigins` set, requests to other origins
   * are recorded here and then aborted.
   */
  readonly requests: readonly string[]
  /**
   * For every model call (`/v1/responses` request), in order, how many `input_image` parts its
   * body carried. Only the count is kept; bodies and headers are never stored.
   */
  readonly imageParts: readonly number[]
  readonly close: () => Promise<void>
}

const RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses"
const IMAGE_PART = /"type"\s*:\s*"input_image"/gu

// Counts the image parts in a model call's JSON body without keeping the body.
const countImageParts = (body: string | null): number => body?.match(IMAGE_PART)?.length ?? 0

/**
 * Launch options. `allowedOrigins` limits network traffic to those origins (usually the fixture
 * server); leave it out to allow everything. The extension's own files always load.
 */
export type LaunchOptions = {
  readonly headless?: boolean
  readonly allowedOrigins?: readonly string[]
}

/**
 * Launches Chromium with a fresh profile and the extension from {@link EXTENSION_DIST}. Run
 * `npm run build` first; this does not build.
 *
 * Chromium loads a private copy of the build, taken at launch, because a watch build rewriting
 * `dist` under a running browser leaves it with a mix of old and new files.
 */
export const launchExtension = async (options: LaunchOptions = {}): Promise<ExtensionBrowser> => {
  if (!existsSync(path.join(EXTENSION_DIST, "manifest.json"))) {
    throw new Error(`No built extension at ${EXTENSION_DIST}; run \`npm run build\` first.`)
  }
  const workDir = await mkdtemp(path.join(tmpdir(), "semantic-explorer-"))
  const profileDir = path.join(workDir, "profile")
  const extensionDir = path.join(workDir, "extension")
  await cp(EXTENSION_DIST, extensionDir, { recursive: true })
  const context = await chromium.launchPersistentContext(profileDir, {
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    channel: "chromium",
    headless: options.headless ?? true,
  })
  const requests: string[] = []
  const { allowedOrigins } = options
  const imageParts: number[] = []
  await context.route("**/*", async (route) => {
    const request = route.request()
    const url = request.url()
    requests.push(url)
    if (url.startsWith(RESPONSES_ENDPOINT) && request.method() === "POST") {
      imageParts.push(countImageParts(request.postData()))
    }
    const { origin, protocol } = new URL(url)
    // The extension's own pages and scripts always load; the limit is on network traffic.
    const allowed = protocol === "chrome-extension:" || (allowedOrigins?.includes(origin) ?? true)
    await (allowed ? route.continue() : route.abort())
  })
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
  const extensionId = new URL(worker.url()).host
  const close = async (): Promise<void> => {
    await context.close()
    await rm(workDir, { force: true, recursive: true })
  }
  return { close, context, extensionId, imageParts, requests, worker }
}

/** The `chrome.tabs` id of `page`, looked up by its URL, which must be unique among open tabs. */
export const tabIdOf = async (worker: Worker, page: Page): Promise<number> => {
  const tabIds = await worker.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({})
    return tabs.flatMap((tab) => (tab.url === url && tab.id !== undefined ? [tab.id] : []))
  }, page.url())
  const [tabId] = tabIds
  if (tabId === undefined || tabIds.length > 1) {
    throw new Error(`Expected one tab at ${page.url()}, found ${tabIds.length}`)
  }
  return tabId
}

/** Runs the content script file in `tabId`, the way the extension injects it. */
export const injectContentScript = async (worker: Worker, tabId: number): Promise<void> => {
  await worker.evaluate(
    async ([id, file]) => {
      await chrome.scripting.executeScript({ files: [file], target: { tabId: id } })
    },
    [tabId, CONTENT_SCRIPT_FILE] as const
  )
}

/** Sends `request` to the content script in `tabId` from the service worker and returns the reply. */
export const sendToTab = <R extends ContentRequest>(
  worker: Worker,
  tabId: number,
  request: R
): Promise<ContentResponse<R>> =>
  worker.evaluate(
    ([id, message]) =>
      chrome.tabs.sendMessage<ContentRequest, ContentResponse<R>>(id, message, { frameId: 0 }),
    [tabId, request] as const
  )

/** Where the page shows a block's text, found without the content script's help. */
export type Sighting = {
  /** Tops of every on-screen, uncovered place the text starts, outside fixed and sticky bars. */
  readonly tops: readonly number[]
  readonly viewportHeight: number
  /** The page cannot scroll further down. */
  readonly atEnd: boolean
}

/** The text extraction gives an image block that has neither alt text nor a caption. */
const UNDESCRIBED_IMAGE = "(image)"

/** True when the page shows none of `block`'s text, so `sightBlock` cannot find it. */
export const isUnsightable = (block: Block): boolean =>
  block.kind === "image" && block.text === UNDESCRIBED_IMAGE

/**
 * The block to sight for a click that targets blocks `start`..`end`: the first one whose text the
 * page shows. An image with no alt text or caption has none, so the block after it stands in.
 */
export const sightableBlock = (
  blocks: readonly Block[],
  start: number,
  end: number = blocks.length
): Block => {
  const found = blocks.slice(start - 1, end).find((block) => !isUnsightable(block))
  if (found === undefined) {
    throw new Error(`Blocks ${start}-${end} have no text the page shows`)
  }
  return found
}

// The part of a block's text the page shows as one run, its whitespace removed so it matches
// however the page splits its text nodes. A table contributes its first cell; an image block's
// text is "alt — caption", where the alt is an attribute and the caption is separate text, so
// only its first part is looked for.
const needleFor = (block: Block): string => {
  const [shown] = block.kind === "image" ? block.text.split(" — ") : block.text.split(/ \| | ; /u)
  return (shown ?? block.text).replaceAll(/\s/gu, "").slice(0, 40)
}

/**
 * Finds where `page` shows the start of `block`'s text, without the content script's help. Scans
 * the rendered text nodes and image alt texts in the main world. Text inside fixed or sticky bars
 * (the Wikipedia contents sidebar, VitePress navigation) is always on screen, so it proves
 * nothing, and text hidden underneath such a bar is not on screen for the reader.
 */
export const sightBlock = (page: Page, block: Block): Promise<Sighting> => {
  if (isUnsightable(block)) {
    throw new Error(
      `Block ${block.index} is an image with no text on the page; sight sightableBlock(...) instead`
    )
  }
  return page.evaluate((target) => {
    const pinned = new Map<Element, boolean>()
    const isPinned = (element: Element | null): boolean => {
      if (element === null || element === document.body) {
        return false
      }
      const known = pinned.get(element)
      if (known !== undefined) {
        return known
      }
      const { position } = getComputedStyle(element)
      const result =
        position === "fixed" || position === "sticky" || isPinned(element.parentElement)
      pinned.set(element, result)
      return result
    }
    type Start = {
      readonly offset: number
      readonly top: number
      readonly bottom: number
      readonly left: number
    }
    const starts: Start[] = []
    let text = ""
    const range = document.createRange()
    // Text nodes, and images whose alt text stands in for a title drawn as a picture.
    const ownerOf = (node: Node): Element | null => {
      if (node instanceof HTMLImageElement) {
        range.selectNode(node)
        return node
      }
      range.selectNodeContents(node)
      return node.parentElement
    }
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT + NodeFilter.SHOW_ELEMENT
    )
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      let raw = ""
      if (node instanceof HTMLImageElement) {
        raw = node.alt
      } else if (node instanceof Text) {
        raw = node.data
      }
      const squashed = raw.replaceAll(/[\s\u200B-\u200D\u2060\uFEFF]/gu, "")
      const owner = squashed === "" ? null : ownerOf(node)
      const [firstRect] = owner === null ? [] : range.getClientRects()
      if (owner !== null && firstRect !== undefined && !isPinned(owner)) {
        starts.push({
          bottom: firstRect.bottom,
          left: firstRect.left,
          offset: text.length,
          top: firstRect.top,
        })
        text += squashed
      }
    }
    const isCovered = (start: Start): boolean => {
      const hit = document.elementFromPoint(start.left + 1, Math.max(start.top, 0) + 1)
      return hit !== null && isPinned(hit)
    }
    const tops: number[] = []
    for (let at = text.indexOf(target); at !== -1; at = text.indexOf(target, at + 1)) {
      // A block's text starts where a text node (or an image's alt) starts, so a match in the
      // middle of one ("Climate change" inside "Library resources about Climate change") is not
      // the block.
      const start = starts.findLast((candidate) => candidate.offset <= at)
      if (
        start?.offset === at &&
        start.bottom > 0 &&
        start.top < innerHeight &&
        !isCovered(start)
      ) {
        tops.push(start.top)
      }
    }
    const scroller = document.scrollingElement ?? document.documentElement
    return {
      atEnd: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2,
      tops,
      viewportHeight: innerHeight,
    }
  }, needleFor(block))
}

/**
 * True when the sighted block is on screen and, unless the page cannot scroll further, starts in
 * the upper half of the viewport.
 */
export const hasLanded = (sighting: Sighting): boolean => {
  const best = Math.min(...sighting.tops)
  return (
    sighting.tops.length > 0 &&
    (sighting.atEnd || (best >= -1 && best <= sighting.viewportHeight / 2))
  )
}

/** Runs `run` on each item in turn; steps that share one page must not interleave. */
export const inSequence = async <T>(
  items: readonly T[],
  run: (item: T) => Promise<void>
): Promise<void> => {
  if (items.length === 0) {
    return
  }
  const [first, ...rest] = items
  // SAFETY: items is non-empty, so its first element exists.
  await run(first as T)
  await inSequence(rest, run)
}
