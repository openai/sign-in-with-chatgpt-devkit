import { setTimeout as sleep } from "node:timers/promises"

import type { Page } from "playwright"
/**
 * Opening a page the tab has never visited from its node in the trail, as a page found by zooming
 * out arrives there, with a live ChatGPT sign-in. One tab and one panel pinned to it; the start
 * page is never outlined.
 *
 * - The opened page is outlined once, authorised by that click, and the page left stays.
 * - An opened URL that answers with a 302 is outlined where it lands, under one node.
 * - An opened page whose load event is held up by a hanging image is outlined without waiting.
 * - Going elsewhere before the opened page commits, even through a redirect, outlines nothing.
 *
 * The trail is seeded the way the panel saves it, so no web search is needed. Spends three
 * one-window outlines. Skipped when there is no sign-in to use.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { ExtensionBrowser } from "./browser"
import { launchExtension } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import { loadLiveCredentials } from "./live-credentials"
import { startLoopbackServer } from "./loopback-server.ts"
import type { OpenTab } from "./panel"
import {
  modelRequestCount,
  openPanel,
  openPageNode,
  openTab,
  readPageNodes,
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
let elsewhere: Awaited<ReturnType<typeof startLoopbackServer>>
let browser: ExtensionBrowser
let tab: OpenTab
let panel: Page

const live = await loadLiveCredentials()
if (live === null) {
  console.log(
    "trail-open: skipping. No usable ChatGPT sign-in was found; run `npm run sign-in` from apps/extension to create one."
  )
}

const fixtureURL = (name: string, query: string): string =>
  withoutFragment(new URL(`${name}.html?${query}`, server.baseURL).href)

const STALLED_PAGE = `<!doctype html><html lang="en"><title>A page that never finishes loading</title>
<article><h1>A page that never finishes loading</h1>
<p>Some pages keep their load event waiting for a minute or more, on one image from a slow host or
a script that never answers. Their text has been there to read since the first second.</p>
<p>A reader who asked for an outline of such a page should get one from that text, without waiting
for the image, because the image adds nothing that an outline would say.</p>
<img src="/hang.png" alt="">
<p>The image above is held back by its server for half a minute.</p></article></html>`

// Another origin, as a page found on the web is: `/moved` and `/bounce` redirect to fixtures,
// `/stalled` holds its load event with an image that hangs, and `/held` answers only after the
// test has gone elsewhere.
const startElsewhere = (moved: string, bounced: string) =>
  startLoopbackServer({
    fetch: async (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === "/moved" || pathname === "/bounce") {
        return Response.redirect(pathname === "/moved" ? moved : bounced, 302)
      }
      if (pathname === "/stalled") {
        return new Response(STALLED_PAGE, { headers: { "content-type": "text/html" } })
      }
      if (pathname === "/hang.png") {
        await sleep(30_000)
        return new Response(null, { status: 404 })
      }
      await sleep(10_000)
      return new Response("<!doctype html><title>Held</title><p>Held back.</p>", {
        headers: { "content-type": "text/html" },
      })
    },
    port: 0,
  })

const startURL = (): string => fixtureURL("essay", "open-start")
const openedURL = (): string => fixtureURL("links", "opened")
const landedURL = (): string => fixtureURL("links", "landed")
const movedURL = (): string => new URL("/moved", elsewhere.url).href
const heldURL = (): string => new URL("/held", elsewhere.url).href
const stalledURL = (): string => new URL("/stalled", elsewhere.url).href
const bounceURL = (): string => new URL("/bounce", elsewhere.url).href
const awayURL = (): string => fixtureURL("legacy", "away")

// Adds `urls` to the tab's saved trail right after `after`, as found pages with a gist, in the
// record the panel keeps in session storage. No panel may be open, or it would write over them.
const seedTrail = async (tabId: number, after: string, urls: readonly string[]): Promise<void> => {
  await browser.worker.evaluate(
    async (seed) => {
      const key = "panel.trails"
      const saved = await chrome.storage.session.get(key)
      const text = String(saved[key] ?? "")
      const stored: {
        accountId: string
        tabs: Record<string, { gist: string | null; title: string; url: string }[]>
      } = JSON.parse(text)
      const trail = stored.tabs[String(seed.tabId)] ?? []
      const at = trail.findIndex((node) => node.url === seed.after)
      if (at === -1) {
        throw new Error("The start page is not in the saved trail")
      }
      const found = seed.urls.map((url) => ({ gist: "A page found beside it.", title: url, url }))
      trail.splice(at + 1, 0, ...found)
      stored.tabs[String(seed.tabId)] = trail
      await chrome.storage.session.set({ [key]: JSON.stringify(stored) })
    },
    { after, tabId, urls }
  )
}

// Records every run start's trigger on the panel page as it happens. Marks are cleared when a run
// starts, so reading them afterwards could not show a second start; an observer does.
const watchRunStarts = async (): Promise<void> => {
  await panel.evaluate(() => {
    document.documentElement.dataset.runStarts = ""
    new PerformanceObserver((list) => {
      for (const entry of list.getEntriesByName("osz:run-start")) {
        const trigger = entry instanceof PerformanceMark ? String(entry.detail?.trigger) : "?"
        document.documentElement.dataset.runStarts += `${trigger} `
      }
    }).observe({ type: "mark" })
  })
}

const forgetRunStarts = async (): Promise<void> => {
  await panel.evaluate(() => {
    document.documentElement.dataset.runStarts = ""
  })
}

// The triggers of the run starts since `forgetRunStarts`, oldest first.
const runStarts = async (): Promise<string[]> => {
  const recorded = await panel.evaluate(() => document.documentElement.dataset.runStarts ?? "")
  return recorded.split(" ").filter((trigger) => trigger !== "")
}

const trailURLs = async (): Promise<string[]> => {
  const nodes = await readPageNodes(panel)
  return nodes.map((node) => node.url)
}

const waitForCurrent = async (url: string): Promise<void> => {
  await until(async () => {
    const nodes = await readPageNodes(panel)
    return nodes.some((node) => node.current && node.url === url)
  }, Date.now() + 30_000)
}

const waitForTab = async (url: string): Promise<void> => {
  await until(() => Promise.resolve(withoutFragment(tab.page.url()) === url), Date.now() + 30_000)
}

describe.skipIf(live === null)("opening a found page from the trail (live)", () => {
  beforeAll(async () => {
    server = await startFixtureServer()
    elsewhere = await startElsewhere(landedURL(), awayURL())
    browser = await launchExtension()
    if (!(await signInLive(browser))) {
      throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
    }
    const speed = await useTestSpeed(browser)
    console.log(`trail-open: running on the ${speed === "" ? "default" : `"${speed}"`} speed tier`)
    tab = await openTab(browser, startURL())

    // A first panel saves the trail with the start page in it, idle and not outlined.
    const first = await openPanel(browser, tab.tabId)
    expect(await waitForStatus(first, ["idle"], 30_000)).toBe("idle")
    await first.close()
    await seedTrail(tab.tabId, startURL(), [openedURL(), movedURL(), stalledURL(), heldURL()])

    panel = await openPanel(browser, tab.tabId)
    expect(await waitForStatus(panel, ["idle"], 30_000)).toBe("idle")
    expect(await trailURLs()).toEqual([
      startURL(),
      openedURL(),
      movedURL(),
      stalledURL(),
      heldURL(),
    ])
    await watchRunStarts()
  }, 60_000)

  afterAll(async () => {
    console.log(`trail-open: ${modelRequestCount(browser)} model requests`)
    await browser.close()
    await elsewhere.stop(true)
    await server.stop()
  })

  test("a found page never visited is opened and outlined once, and the page left stays", async () => {
    await forgetRunStarts()
    const before = modelRequestCount(browser)
    await openPageNode(panel, openedURL())
    await waitForTab(openedURL())
    await waitForCurrent(openedURL())
    await waitForOutline(panel)
    await waitForMark(panel, "osz:outline-painted", 30_000)
    expect(await runStarts()).toEqual(["open-page"])
    expect(await panel.getAttribute("main", "data-osz-cache")).toBe("miss")
    // The links page is one outline window: one batch of one request.
    expect(modelRequestCount(browser) - before).toBe(1)
    expect(await trailURLs()).toEqual([
      startURL(),
      openedURL(),
      movedURL(),
      stalledURL(),
      heldURL(),
    ])
  }, 120_000)

  test("a found page that answers with a 302 is outlined where it lands, under one node", async () => {
    await forgetRunStarts()
    const before = modelRequestCount(browser)
    await openPageNode(panel, movedURL())
    await waitForTab(landedURL())
    await waitForCurrent(landedURL())
    await waitForOutline(panel)
    await waitForMark(panel, "osz:outline-painted", 30_000)
    expect(await runStarts()).toEqual(["open-page"])
    expect(modelRequestCount(browser) - before).toBe(1)
    expect(await trailURLs()).toEqual([
      startURL(),
      openedURL(),
      landedURL(),
      stalledURL(),
      heldURL(),
    ])
  }, 120_000)

  test("a found page whose load is held up is outlined from what has loaded", async () => {
    await forgetRunStarts()
    const before = modelRequestCount(browser)
    await openPageNode(panel, stalledURL())
    await waitForTab(stalledURL())
    await waitForCurrent(stalledURL())
    // The outline starts while the image still holds the page's load event.
    await waitForStatus(panel, ["outlining", "ready", "error"], 15_000)
    expect(await tab.page.evaluate(() => document.readyState)).toBe("interactive")
    await waitForOutline(panel)
    expect(await runStarts()).toEqual(["open-page"])
    expect(modelRequestCount(browser) - before).toBe(1)
  }, 60_000)

  test("going elsewhere before the opened page commits outlines nothing, redirect or not", async () => {
    await forgetRunStarts()
    const before = modelRequestCount(browser)
    await openPageNode(panel, heldURL())
    // The opened page is held back by its server; the reader goes elsewhere meanwhile.
    await sleep(500)
    await tab.page.goto(bounceURL(), { waitUntil: "domcontentloaded" })
    await waitForCurrent(awayURL())
    expect(await waitForStatus(panel, ["idle"], 30_000)).toBe("idle")
    await sleep(2000)
    expect(await statusOf(panel)).toBe("idle")
    expect(await runStarts()).not.toContain("open-page")
    expect(modelRequestCount(browser) - before).toBe(0)
    expect(await trailURLs()).toContain(heldURL())
  }, 60_000)
})
