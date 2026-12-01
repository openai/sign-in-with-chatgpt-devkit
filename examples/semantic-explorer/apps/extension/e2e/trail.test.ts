import { setTimeout as sleep } from "node:timers/promises"

import type { Page } from "playwright"
/**
 * The page trail with a live ChatGPT sign-in, on one tab and three cheap fixtures (A: essay, B:
 * legacy, C: links), with one panel pinned to the tab throughout:
 *
 * - Navigating the tab adds a page node, current and not outlined, and sends nothing.
 * - Back to an outlined page restores it from the cache, expanded, with the trail intact and no
 *   request.
 * - `open-page` on an outlined page navigates to it and restores it with no request; on a page
 *   never outlined it navigates and starts exactly one outline, authorised by that click.
 *
 * Spends three short outlines. Skipped when there is no sign-in to use; stops at the first
 * usage-limit error.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { ExtensionBrowser } from "./browser"
import { launchExtension } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import { loadLiveCredentials } from "./live-credentials"
import type { OpenTab } from "./panel"
import {
  UsageLimitError,
  findMark,
  modelRequestCount,
  openPageNode,
  openTab,
  outlineFromToolbar,
  readMarks,
  readMovementRows,
  readPageNodes,
  isNumber,
  signInLive,
  statusOf,
  until,
  useTestSpeed,
  waitForMark,
  waitForOutline,
  waitForStatus,
  withoutFragment,
} from "./panel"

let server: FixtureServer
let browser: ExtensionBrowser
let tab: OpenTab
let panel: Page
let spendStopped = false

const live = await loadLiveCredentials()
if (live === null) {
  console.log(
    "trail: skipping. No usable ChatGPT sign-in was found; run `npm run sign-in` from apps/extension to create one."
  )
}

const urlOf = (name: string): string =>
  withoutFragment(new URL(`${name}.html?trail`, server.baseURL).href)

// Runs a step that calls the model, unless a usage limit has already stopped all spending.
const spending = async (step: () => Promise<void>): Promise<void> => {
  if (spendStopped) {
    throw new UsageLimitError()
  }
  try {
    await step()
  } catch (error) {
    spendStopped ||= error instanceof UsageLimitError
    throw error
  }
}

// Request marks left at or after `since` (epoch ms). Marks are cleared when a run starts, so a
// count compared across a navigation would not prove anything; a timestamp does.
const requestMarksSince = async (since: number): Promise<number> => {
  const marks = await readMarks(panel)
  return marks.filter((mark) => {
    const { at } = mark.detail
    return mark.name === "osz:request-sent" && isNumber(at) && at >= since
  }).length
}

// The trigger of the latest page preparation: the click that authorised it, or "none".
const lastTrigger = async (): Promise<string> => {
  const marks = await readMarks(panel)
  return String(marks.findLast((mark) => mark.name === "osz:run-start")?.detail.trigger)
}

// A cache restore leaves a run-start for the page, then a cache hit and no cache miss.
const expectRestoredBy = async (trigger: string): Promise<void> => {
  const marks = await readMarks(panel)
  expect(marks.findLast((mark) => mark.name === "osz:run-start")?.detail.trigger).toBe(trigger)
  expect(findMark(marks, "osz:cache-hit")).toBeDefined()
  expect(findMark(marks, "osz:cache-miss")).toBeUndefined()
}

// The trail as [url, current] pairs, top to bottom.
const trail = async (): Promise<(readonly [string, boolean])[]> => {
  const nodes = await readPageNodes(panel)
  return nodes.map((node) => [node.url, node.current] as const)
}

// Waits until the trail's current page is `url`.
const waitForCurrent = async (url: string): Promise<void> => {
  await until(async () => {
    const nodes = await readPageNodes(panel)
    return nodes.some((node) => node.current && node.url === url)
  }, Date.now() + 30_000)
}

// Waits until the panel shows the cached outline of the current page: ready, a cache hit, rows.
const waitForCachedOutline = async (): Promise<void> => {
  await until(async () => {
    const cache = await panel.getAttribute("main", "data-osz-cache")
    const rows = await readMovementRows(panel)
    return (await statusOf(panel)) === "ready" && cache === "hit" && rows.length > 0
  }, Date.now() + 30_000)
}

describe.skipIf(live === null)("page trail (live)", () => {
  beforeAll(async () => {
    server = await startFixtureServer()
    browser = await launchExtension()
    if (!(await signInLive(browser))) {
      throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
    }
    const speed = await useTestSpeed(browser)
    console.log(`trail: running on the ${speed === "" ? "default" : `"${speed}"`} speed tier`)
    tab = await openTab(browser, urlOf("essay"))
  }, 60_000)

  afterAll(async () => {
    console.log(`trail: ${modelRequestCount(browser)} model requests`)
    await browser.close()
    await server.stop()
  })

  test("A: a toolbar click outlines the first page, which is the whole trail", async () => {
    await spending(async () => {
      panel = await outlineFromToolbar(browser, tab.tabId)
      expect(await trail()).toEqual([[urlOf("essay"), true]])
      expect(await lastTrigger()).toBe("toolbar")
      expect(await panel.locator('[data-osz-action="regenerate"]').count()).toBe(0)
    })
  }, 120_000)

  test("B: navigating the tab adds a current page node and sends nothing", async () => {
    const before = modelRequestCount(browser)
    const since = Date.now()
    await tab.page.goto(urlOf("legacy"), { waitUntil: "domcontentloaded" })
    await waitForCurrent(urlOf("legacy"))
    expect(await trail()).toEqual([
      [urlOf("essay"), false],
      [urlOf("legacy"), true],
    ])
    expect(await waitForStatus(panel, ["idle"], 30_000)).toBe("idle")
    expect(await lastTrigger()).toBe("none")
    await sleep(1000)
    expect(await requestMarksSince(since)).toBe(0)
    expect(modelRequestCount(browser)).toBe(before)
  }, 60_000)

  test("B: clicking Outline outlines the new page", async () => {
    await spending(async () => {
      const before = modelRequestCount(browser)
      await panel.locator('[data-osz-action="outline"]').click()
      await waitForOutline(panel)
      await waitForMark(panel, "osz:outline-painted", 30_000)
      expect(modelRequestCount(browser)).toBeGreaterThan(before)
      expect(await lastTrigger()).toBe("outline")
      expect(await trail()).toEqual([
        [urlOf("essay"), false],
        [urlOf("legacy"), true],
      ])
    })
  }, 120_000)

  test("Back restores the first page from the cache, expanded, with the trail intact", async () => {
    const before = modelRequestCount(browser)
    const since = Date.now()
    await tab.page.goBack({ waitUntil: "domcontentloaded" })
    expect(withoutFragment(tab.page.url())).toBe(urlOf("essay"))
    await waitForCurrent(urlOf("essay"))
    await waitForCachedOutline()
    const nodes = await readPageNodes(panel)
    expect(nodes.map((node) => [node.url, node.current, node.action])).toEqual([
      [urlOf("essay"), true, "zoom-out-page"],
      [urlOf("legacy"), false, "open-page"],
    ])
    await expectRestoredBy("none")
    expect(await requestMarksSince(since)).toBe(0)
    expect(modelRequestCount(browser)).toBe(before)
  }, 60_000)

  test("open-page on an outlined page navigates to it and restores it with no request", async () => {
    const before = modelRequestCount(browser)
    const since = Date.now()
    await openPageNode(panel, urlOf("legacy"))
    await until(
      () => Promise.resolve(withoutFragment(tab.page.url()) === urlOf("legacy")),
      Date.now() + 30_000
    )
    await waitForCurrent(urlOf("legacy"))
    await waitForCachedOutline()
    await expectRestoredBy("open-page")
    expect(await requestMarksSince(since)).toBe(0)
    expect(modelRequestCount(browser)).toBe(before)
  }, 60_000)

  test("open-page on a page never outlined navigates to it and starts exactly one outline", async () => {
    await spending(async () => {
      // C joins the trail by an ordinary navigation and is left unoutlined.
      await tab.page.goBack({ waitUntil: "domcontentloaded" })
      await waitForCurrent(urlOf("essay"))
      await tab.page.goto(urlOf("links"), { waitUntil: "domcontentloaded" })
      await waitForCurrent(urlOf("links"))
      expect(await waitForStatus(panel, ["idle"], 30_000)).toBe("idle")
      await tab.page.goBack({ waitUntil: "domcontentloaded" })
      await waitForCurrent(urlOf("essay"))
      await waitForCachedOutline()
      const nodes = await readPageNodes(panel)
      expect(nodes.map((node) => node.url).toSorted()).toEqual(
        [urlOf("essay"), urlOf("legacy"), urlOf("links")].toSorted()
      )

      const before = modelRequestCount(browser)
      await openPageNode(panel, urlOf("links"))
      await until(
        () => Promise.resolve(withoutFragment(tab.page.url()) === urlOf("links")),
        Date.now() + 30_000
      )
      await waitForCurrent(urlOf("links"))
      await waitForOutline(panel)
      await waitForMark(panel, "osz:outline-painted", 30_000)
      const marks = await readMarks(panel)
      const runs = marks.filter((mark) => mark.name === "osz:run-start")
      expect(runs.length).toBe(1)
      expect(runs[0]?.detail.trigger).toBe("open-page")
      expect(await panel.getAttribute("main", "data-osz-cache")).toBe("miss")
      // The links page is one outline window: exactly one model request.
      expect(modelRequestCount(browser) - before).toBe(1)
    })
  }, 120_000)
})
