import { setTimeout as sleep } from "node:timers/promises"

import type { Credentials } from "@semantic-explorer/chatgpt/credential-store"
/**
 * Drives the side panel page for the end-to-end tests and the benchmark: opening it on a tab,
 * simulating the toolbar click, waiting on its status and performance marks, and reading its rows.
 * Everything here goes through the panel's test contract (`data-osz-*` attributes and `osz:` marks).
 */
import { MODEL_CALLS_SCOPE } from "@semantic-explorer/chatgpt/endpoints"
import type { Movement } from "@semantic-explorer/outline/movement"
import type { Locator, Page, Worker } from "playwright"

import type { ExtensionBrowser } from "./browser"
import { tabIdOf } from "./browser"
import { installCredentials, loadLiveCredentials } from "./live-credentials"

/** Where model requests go. Counting requests to it is how tests prove a cache hit. */
export const API_ORIGIN = "https://api.openai.com"

/** What the panel's root element says about itself in `data-osz-status`. */
export type PanelStatus =
  | "signed-out"
  | "idle"
  | "extracting"
  | "waiting"
  | "outlining"
  | "ready"
  | "empty"
  | "restricted"
  | "error"

/** One `osz:` performance mark from the panel page. */
export type Mark = {
  readonly name: string
  /** Milliseconds since the panel page started loading. */
  readonly sinceOpen: number
  readonly detail: { readonly [fact: string]: number | boolean | string }
}

/** A movement row as the panel shows it. */
export type MovementRow = {
  readonly start: number
  readonly end: number
  readonly heading: string
  readonly gist: string
  readonly level: string
}

/**
 * A point (a section's child bullet): its path (`"<sectionStart>/<part>.<index>"`), the blocks it
 * stands for and its text.
 */
export type PointRow = {
  readonly path: string
  readonly start: number
  readonly end: number
  readonly text: string
}

/** A page under test and its `chrome.tabs` id. */
export type OpenTab = { readonly page: Page; readonly tabId: number }

/** Opens `url` in a new tab. The URL must not be open in another tab already. */
export const openTab = async (browser: ExtensionBrowser, url: string): Promise<OpenTab> => {
  const page = await browser.context.newPage()
  await page.goto(url, { waitUntil: "domcontentloaded" })
  return { page, tabId: await tabIdOf(browser.worker, page) }
}

/** A panel page and the uncaught and console errors it has had since it opened. */
export type WatchedPanel = { readonly panel: Page; readonly errors: readonly string[] }

/**
 * Opens the panel page pinned to `tabId`, in the foreground: a hidden document gets no animation
 * frames, so its paint marks would wait for the tab to come back. `query` adds switches such as
 * `&cache=0`. Errors are collected from before the page loads.
 */
export const openWatchedPanel = async (
  browser: ExtensionBrowser,
  tabId: number,
  query = ""
): Promise<WatchedPanel> => {
  const panel = await browser.context.newPage()
  const errors = collectErrors(panel)
  await panel.goto(
    `chrome-extension://${browser.extensionId}/src/panel/index.html?tabId=${tabId}${query}`
  )
  await panel.bringToFront()
  return { errors, panel }
}

/** Opens the panel page pinned to `tabId`, in the foreground; see {@link openWatchedPanel}. */
export const openPanel = async (
  browser: ExtensionBrowser,
  tabId: number,
  query = ""
): Promise<Page> => {
  const { panel } = await openWatchedPanel(browser, tabId, query)
  return panel
}

/**
 * Simulates a toolbar click on `tabId`. A script cannot click the toolbar, so the click event is
 * dispatched to the worker's own listener; opening the real side panel then fails for want of a
 * user gesture, and everything else the click starts happens.
 */
export const clickToolbar = async (worker: Worker, tabId: number): Promise<void> => {
  await worker.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id)
    // SAFETY: `dispatch` exists on every extension event object but is left out of the
    // published types, which only describe the listener side.
    const event = chrome.action.onClicked as typeof chrome.action.onClicked & {
      readonly dispatch: (clicked: chrome.tabs.Tab) => void
    }
    event.dispatch(tab)
  }, tabId)
}

/** The panel's current status. */
export const statusOf = async (panel: Page): Promise<string | null> =>
  await panel.getAttribute("main", "data-osz-status")

/** Waits until the panel's status is one of `statuses`, and returns it. */
export const waitForStatus = async (
  panel: Page,
  wanted: readonly PanelStatus[],
  timeout = 15_000
): Promise<PanelStatus> => {
  const selector = wanted.map((status) => `[data-osz-status="${status}"]`).join(", ")
  await panel.waitForSelector(selector, { timeout })
  const status = await statusOf(panel)
  const found = wanted.find((candidate) => candidate === status)
  if (found === undefined) {
    throw new Error(`The panel left ${wanted.join(" or ")} before it could be read`)
  }
  return found
}

/**
 * Waits for an outline run to finish and returns how it ended. A usage-limit error throws
 * {@link UsageLimitError}, so callers stop spending at once.
 */
export const waitForOutline = async (panel: Page, timeout = 240_000): Promise<void> => {
  await waitForStatus(panel, ["ready", "error"], timeout)
  await failOnError(panel)
}

/** Thrown when the plan's usage limit is reached; every live run must stop. */
export class UsageLimitError extends Error {
  constructor() {
    super("The ChatGPT plan's usage limit was reached; stop all live runs.")
    this.name = "UsageLimitError"
  }
}

/** Throws when the panel shows an error, with its kind and message. */
export const failOnError = async (panel: Page): Promise<void> => {
  if ((await statusOf(panel)) !== "error") {
    return
  }
  const kind = await panel.getAttribute("main", "data-osz-error-kind")
  if (kind === "usage-limit") {
    throw new UsageLimitError()
  }
  const message = await panel.locator('[role="alert"]').first().textContent()
  throw new Error(`The panel shows a ${kind ?? "unknown"} error: ${message ?? ""}`)
}

/**
 * Waits for the mark `name`. Marks for a paint are left a task after the frame that painted, so
 * a status can show before its mark exists.
 */
export const waitForMark = async (panel: Page, name: string, timeout = 240_000): Promise<void> => {
  await panel.waitForFunction((mark) => performance.getEntriesByName(mark).length > 0, name, {
    timeout,
  })
}

/** Every `osz:` mark the panel page has left, in time order. */
export const readMarks = (panel: Page): Promise<Mark[]> =>
  panel.evaluate(() =>
    performance
      .getEntriesByType("mark")
      .filter((entry) => entry.name.startsWith("osz:"))
      .map((entry) => ({
        // SAFETY: every osz: mark is left by the panel's marks module, whose details are flat
        // records of numbers, booleans and strings.
        detail: (entry as PerformanceMark).detail as Mark["detail"],
        name: entry.name,
        sinceOpen: entry.startTime,
      }))
  )

/** The first mark named `name`, or undefined. */
export const findMark = (marks: readonly Mark[], name: string): Mark | undefined =>
  marks.find((mark) => mark.name === name)

/** True when `value` is a number; mark details are untyped records. */
export const isNumber = (value: unknown): value is number => typeof value === "number"

/** The epoch time (`detail.at`) of the first mark named `name`; throws when there is none. */
export const markEpoch = (marks: readonly Mark[], name: string): number => {
  const at = findMark(marks, name)?.detail.at
  if (!isNumber(at)) {
    throw new TypeError(`No ${name} mark with a time was left`)
  }
  return at
}

/** The movement rows as shown, in order. */
export const readMovementRows = (panel: Page): Promise<MovementRow[]> =>
  panel.$$eval('[data-osz-row="movement"]', (items) =>
    items.map((item) => ({
      end: Number(item.dataset.oszEnd),
      gist: item.querySelector('[data-osz-part="gist"]')?.textContent ?? "",
      heading: item.querySelector('[data-osz-part="heading"]')?.textContent ?? "",
      level: item.dataset.oszLevel ?? "",
      start: Number(item.dataset.oszStart),
    }))
  )

/** The rows as movements, numbered from 1, for the outline package's checks. */
export const toMovements = (rows: readonly MovementRow[]): Movement[] =>
  rows.map((row, position) => ({
    gist: row.gist,
    heading: row.heading,
    id: position + 1,
    range: { end: row.end, start: row.start },
  }))

/** The section row that starts at block `start`. */
export const sectionAt = (panel: Page, start: number): Locator =>
  panel.locator(`[data-osz-row="movement"][data-osz-start="${start}"]`)

/**
 * The points of the section that starts at `start`, in order; empty while it is closed. Found by
 * path, and read from their text button, since an explored point's row also holds its bullets.
 */
export const readPoints = (panel: Page, start: number): Promise<PointRow[]> =>
  panel.locator(`[data-osz-row="compact"][data-osz-path^="${start}/"]`).evaluateAll((rows) =>
    rows.map((row) => ({
      end: Number(row.dataset.oszEnd),
      path: row.dataset.oszPath ?? "",
      start: Number(row.dataset.oszStart),
      text: row.querySelector('[data-osz-part="text"]')?.textContent ?? "",
    }))
  )

/**
 * Opens the section that starts at `start` (one model request unless its points are cached) and
 * waits until its points are complete. Throws when they fail, and `UsageLimitError` on a usage
 * limit.
 */
export const openSection = async (
  panel: Page,
  start: number,
  timeout = 180_000
): Promise<PointRow[]> => {
  const section = sectionAt(panel, start)
  await section.locator('[data-osz-action="zoom-in"]').click()
  await until(async () => {
    await failOnError(panel)
    const status = await section
      .locator("[data-osz-compact-status]")
      .getAttribute("data-osz-compact-status")
    if (status === "error") {
      throw new Error(`The points of the section at block ${start} failed`)
    }
    return status === "ready"
  }, Date.now() + timeout)
  return await readPoints(panel, start)
}

/** Closes the section that starts at `start`. */
export const closeSection = async (panel: Page, start: number): Promise<void> => {
  await sectionAt(panel, start).locator('[data-osz-action="zoom-out"]').click()
}

/** A link inside an explore row, with the attributes that decide how it opens. */
export type ExploreLink = { readonly href: string; readonly target: string; readonly rel: string }

/** An explore bullet below a point: its path, depth, text and links. */
export type ExploreRow = {
  readonly path: string
  readonly depth: number
  readonly text: string
  readonly links: readonly ExploreLink[]
}

/** Every explore bullet below the row at `path`, at any depth, in document order. */
export const readExploreRows = (panel: Page, path: string): Promise<ExploreRow[]> =>
  panel.locator(`[data-osz-row="explore"][data-osz-path^="${path}/"]`).evaluateAll((rows) =>
    rows.map((row) => ({
      depth: Number(row.dataset.oszDepth),
      links: [...row.querySelectorAll('a[data-osz-part="link"]')].map((link) => ({
        href: link.getAttribute("href") ?? "",
        rel: link.getAttribute("rel") ?? "",
        target: link.getAttribute("target") ?? "",
      })),
      path: row.dataset.oszPath ?? "",
      text: row.textContent ?? "",
    }))
  )

/** The explore status of the children of the row at `path`, or null when it has none showing. */
export const exploreStatus = (panel: Page, path: string): Promise<string | null> =>
  panel
    .locator(`[data-osz-explore-status][data-osz-parent="${path}"]`)
    .evaluateAll((areas) => areas[0]?.dataset.oszExploreStatus ?? null)

/**
 * Expands the row at `path` (a point or an explore bullet) and waits for its children to be ready.
 * Returns every status seen on the way, in order, so a caller can tell a fresh request
 * (`searching`, `streaming`) from a cache restore. Throws on an error, and `UsageLimitError` on a
 * usage limit.
 */
export const openExplore = async (
  panel: Page,
  path: string,
  timeout = 120_000
): Promise<string[]> => {
  const seen: string[] = []
  await panel.locator(`[data-osz-path="${path}"] [data-osz-action="explore"]`).first().click()
  await until(async () => {
    await failOnError(panel)
    const status = await exploreStatus(panel, path)
    if (status !== null && seen.at(-1) !== status) {
      seen.push(status)
    }
    if (status === "error") {
      throw new Error(`Exploring ${path} failed`)
    }
    return status === "ready"
  }, Date.now() + timeout)
  return seen
}

/** The status of the related pages list, or null before it has been asked for. */
export const relatedStatus = (panel: Page): Promise<string | null> =>
  panel
    .locator("ul[data-osz-related-status]")
    .evaluateAll((lists) => lists[0]?.dataset.oszRelatedStatus ?? null)

/** The page node's caret, whichever way it points. */
export const pageCaret = (panel: Page, action: "zoom-out-page" | "zoom-in-page"): Locator =>
  panel.locator(`li[data-osz-row="page"] [data-osz-action="${action}"]`).first()

/** A top-level page node in the trail. */
export type PageNode = {
  /** The page's URL without its fragment, as the cache keys it. */
  readonly url: string
  readonly current: boolean
  /**
   * What its dot does: `zoom-out-page`/`zoom-in-page` on the current page, `outline` on a current
   * page with no outline yet, else `open-page`.
   */
  readonly action: string
}

/** The trail's page nodes, top to bottom. The current one holds the sections. */
export const readPageNodes = (panel: Page): Promise<PageNode[]> =>
  panel.locator('li[data-osz-row="page"]').evaluateAll((nodes) =>
    nodes.map((node) => ({
      action:
        node.querySelector<HTMLElement>("[data-osz-action$='-page'], [data-osz-action='outline']")
          ?.dataset.oszAction ?? "",
      current: node.dataset.oszCurrent === "true",
      url: node.dataset.oszUrl ?? "",
    }))
  )

/** A URL as the trail and the cache name it: without its fragment. */
export const withoutFragment = (url: string): string => {
  const parsed = new URL(url)
  parsed.hash = ""
  return parsed.href
}

/** Clicks the dot of the trail's page node for `url`, which opens that page in the tab. */
export const openPageNode = async (panel: Page, url: string): Promise<void> => {
  await panel
    .locator(`li[data-osz-row="page"][data-osz-url="${withoutFragment(url)}"]`)
    .locator('[data-osz-action="open-page"]')
    .first()
    .click()
}

/** The `osz:request-sent` marks of one kind (outline, gist, points, explore, related). */
export const requestsOfKind = async (panel: Page, kind: string): Promise<Mark[]> => {
  const marks = await readMarks(panel)
  return marks.filter((mark) => mark.name === "osz:request-sent" && mark.detail.kind === kind)
}

/**
 * How many model requests the panel page has sent since it loaded, by its marks: every request
 * (outline window, gist, points part, explore) leaves one `osz:request-sent` as it goes out.
 */
export const requestMarkCount = async (panel: Page): Promise<number> => {
  const marks = await readMarks(panel)
  return marks.filter((mark) => mark.name === "osz:request-sent").length
}

/** Model calls go to this endpoint; the model list and anything else does not. */
export const RESPONSES_URL = `${API_ORIGIN}/v1/responses`

/** How many model calls (`/v1/responses` requests) the browser has sent so far. */
export const modelRequestCount = (browser: ExtensionBrowser): number =>
  browser.requests.filter((url) => url.startsWith(RESPONSES_URL)).length

/** How many requests of any kind the browser has sent to the API so far. */
export const apiRequestCount = (browser: ExtensionBrowser): number =>
  browser.requests.filter((url) => url.startsWith(API_ORIGIN)).length

/**
 * Resolves once `check` holds, and throws when it still does not at `deadline` (epoch
 * milliseconds). Recursive because the checks must run one after another.
 */
export const until = async (check: () => Promise<boolean>, deadline: number): Promise<void> => {
  if (await check()) {
    return
  }
  if (Date.now() > deadline) {
    throw new Error("The condition did not come true in time")
  }
  await sleep(100)
  await until(check, deadline)
}

/** Collects uncaught errors and console errors from `page` as they happen. */
export const collectErrors = (page: Page): readonly string[] => {
  const errors: string[] = []
  page.on("pageerror", (error) => {
    errors.push(`uncaught: ${error.message}`)
  })
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(`console: ${message.text()}`)
    }
  })
  return errors
}

/**
 * Signs the extension in with the live ChatGPT sign-in, read fresh from its file. Returns false
 * when there is none to use.
 */
export const signInLive = async (browser: ExtensionBrowser): Promise<boolean> => {
  const credentials = await loadLiveCredentials()
  if (credentials === null) {
    return false
  }
  await installCredentials(browser.worker, credentials)
  return true
}

/**
 * Opens the panel's settings screen from the top bar's settings button. Closed, the screen's
 * controls can still be operated by a script; this is for tests that look at them. A panel
 * without that button (an older build) shows its settings all the time.
 */
export const openSettings = async (panel: Page): Promise<void> => {
  const toggle = panel.locator('[data-osz-action="settings"]')
  try {
    await toggle.waitFor({ state: "attached", timeout: 30_000 })
  } catch {
    // No settings button: the settings are always shown.
    return
  }
  if ((await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click()
  }
}

/**
 * The service tier live test suites run on, from `OSZ_SPEED`: `default` keeps the product's
 * default tier; unset or anything else picks the fastest tier the selected model offers, so test
 * runs spend as little wall time as they can. Read once.
 */
const TEST_SPEED = process.env.OSZ_SPEED === "default" ? "default" : "fastest"

/**
 * Sets the speed setting for a live test run (see `OSZ_SPEED`) through the panel's own select, on
 * a blank tab, before any outline. The server lists a model's tiers from slowest to fastest after
 * the default, so the fastest is the select's last option; no tier id is assumed. Returns the
 * chosen value ("" for the default tier). The page cache is not keyed on the tier, so cached
 * outlines still hit after this.
 */
export const useTestSpeed = async (browser: ExtensionBrowser): Promise<string> => {
  const tabId = await browser.worker.evaluate(async () => {
    const tab = await chrome.tabs.create({ active: false, url: "about:blank" })
    return tab.id
  })
  if (tabId === undefined) {
    throw new Error("The blank tab for the speed setting has no id")
  }
  const panel = await openPanel(browser, tabId)
  await openSettings(panel)
  const select = panel.locator('[data-osz-setting="tier"]')
  await select.locator("option").first().waitFor({ state: "attached", timeout: 30_000 })
  const offered = await settingOptions(panel, "tier")
  const wanted = TEST_SPEED === "default" ? (offered[0] ?? "") : (offered.at(-1) ?? "")
  if ((await select.inputValue()) !== wanted) {
    await select.selectOption(wanted)
  }
  // The select is controlled: it shows the new value once the setting has been saved.
  await until(async () => (await select.inputValue()) === wanted, Date.now() + 10_000)
  const chosen = await select.inputValue()
  await panel.close()
  await browser.worker.evaluate(async (id) => {
    await chrome.tabs.remove(id)
  }, tabId)
  return chosen
}

/**
 * Signs the extension in with made-up credentials that permit model calls. Enough for states that
 * outrank the model (an empty or restricted page); any request made with them fails.
 */
export const signInFake = async (browser: ExtensionBrowser): Promise<void> => {
  const credentials: Credentials = {
    accessToken: "e2e-fake-access-token",
    clientId: "e2e-fake-client",
    earliestRefreshAt: null,
    expiresAt: Date.now() + 3_600_000,
    identity: { email: "e2e@example.invalid", name: "E2E", sub: "e2e-fake-subject" },
    refreshToken: null,
    scopes: ["openid", MODEL_CALLS_SCOPE],
  }
  await installCredentials(browser.worker, credentials)
}

/** Options of a settings select (`model`, `effort` or `tier`), as values in listed order. */
export const settingOptions = (panel: Page, setting: string): Promise<string[]> =>
  panel
    .locator(`[data-osz-setting="${setting}"] option`)
    .evaluateAll((options) => options.map((option) => option.getAttribute("value") ?? ""))

/**
 * Outlines `tabId` the way a user does: a toolbar click, then the panel. Returns the panel once
 * the outline is complete and painted. Throws {@link UsageLimitError} on a usage limit.
 */
export const outlineFromToolbar = async (
  browser: ExtensionBrowser,
  tabId: number,
  query = ""
): Promise<Page> => {
  await clickToolbar(browser.worker, tabId)
  const panel = await openPanel(browser, tabId, query)
  await waitForOutline(panel)
  await waitForMark(panel, "osz:outline-painted", 30_000)
  return panel
}
