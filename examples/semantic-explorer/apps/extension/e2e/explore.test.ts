import { setTimeout as sleep } from "node:timers/promises"

import type { Page } from "playwright"
/**
 * Phase 2 with a live ChatGPT sign-in, on one page load of the image fixture (`image.html`, whose
 * picture shows a word found nowhere in its text, alt or caption):
 *
 * 1. Opening the panel without a click makes no model request.
 * 2. The page's content image is extracted as an image block, the outline request carries it (the
 *    request body's image parts and the panel's `detail.images` agree), and the outline mentions
 *    the word only the picture shows.
 * 3. Scrolling the page, reopening the panel and the cache restore make no model request.
 * 4. Expanding a point explores beyond the page: the request searches or streams, then at least
 *    three child bullets arrive, at least one with a valid outside link, and a later visit restores
 *    them from the cache with no request.
 * 5. Zooming out to the page node asks for related pages, once: at least three page nodes join the
 *    trail after the page, zooming back in sends nothing, and a later visit restores the trail from
 *    the cache.
 *    No step before the zoom-out asks for related pages.
 *
 * Spends one outline, the points of one section, one explore request and one related request. Skipped when there is no
 * sign-in to use; stops at the first usage-limit error.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { ExtractResponse } from "../src/messages"
import { extractRequest } from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import { launchExtension, sendToTab } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import { loadLiveCredentials } from "./live-credentials"
import type { OpenTab } from "./panel"
import {
  UsageLimitError,
  findMark,
  isNumber,
  modelRequestCount,
  openExplore,
  openPanel,
  openSection,
  outlineFromToolbar,
  readExploreRows,
  readMarks,
  readMovementRows,
  readPoints,
  requestMarkCount,
  signInLive,
  openTab,
  waitForStatus,
  failOnError,
  pageCaret,
  readPageNodes,
  withoutFragment,
  relatedStatus,
  requestsOfKind,
  until,
  useTestSpeed,
} from "./panel"

/** Drawn in the fixture's picture, and nowhere in its text, alt or caption. */
const PICTURE_WORD = /quincewort/iu

let server: FixtureServer
let browser: ExtensionBrowser
let spendStopped = false
let tab: OpenTab
let extraction: ExtractResponse
/** The section that holds the image block, and the point explored below it. */
let imageSection = 0
let exploredPath = ""

const live = await loadLiveCredentials()
if (live === null) {
  console.log(
    "explore: skipping. No usable ChatGPT sign-in was found; run `npm run sign-in` from apps/extension to create one."
  )
}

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

// Opens a fresh panel on the fixture's tab once it has settled on the cached outline.
const reopenPanel = async (): Promise<Page> => {
  const panel = await openPanel(browser, tab.tabId)
  await waitForStatus(panel, ["ready"], 30_000)
  return panel
}

const outlineText = async (panel: Page): Promise<string> => {
  const rows = await readMovementRows(panel)
  return rows.map((row) => `${row.heading} ${row.gist}`).join("\n")
}

describe.skipIf(live === null)("explore and images (live)", () => {
  beforeAll(async () => {
    server = await startFixtureServer()
    browser = await launchExtension()
    if (!(await signInLive(browser))) {
      throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
    }
    const speed = await useTestSpeed(browser)
    console.log(`explore: running on the ${speed === "" ? "default" : `"${speed}"`} speed tier`)
    tab = await openTab(browser, new URL("image.html", server.baseURL).href)
  }, 60_000)

  afterAll(async () => {
    console.log(`explore: ${modelRequestCount(browser)} model requests`)
    await browser.close()
    await server.stop()
  })

  test("opening the panel without a click makes no model request", async () => {
    const panel = await openPanel(browser, tab.tabId)
    await waitForStatus(panel, ["idle"], 30_000)
    await sleep(2000)
    expect(await requestMarkCount(panel)).toBe(0)
    expect(modelRequestCount(browser)).toBe(0)
    await panel.close()
  }, 60_000)

  test("the content image becomes a block, rides along with the outline request, and is read", async () => {
    await spending(async () => {
      const panel = await outlineFromToolbar(browser, tab.tabId)
      extraction = await sendToTab(browser.worker, tab.tabId, extractRequest())
      const image = extraction.blocks.find((block) => block.kind === "image")
      expect(image?.text).toContain("A painted board hanging inside the harbour office")
      expect(image?.text).not.toMatch(PICTURE_WORD)

      // What left the browser and what the panel says it sent agree.
      const marks = await readMarks(panel)
      let sentImages = 0
      for (const mark of marks) {
        const { images } = mark.detail
        sentImages += mark.name === "osz:request-sent" && isNumber(images) ? images : 0
      }
      const bodyImages = browser.imageParts.reduce((total, parts) => total + parts, 0)
      console.log(
        `explore: outline requests carried ${bodyImages} image parts (marks say ${sentImages})`
      )
      expect(bodyImages).toBeGreaterThanOrEqual(1)
      expect(sentImages).toBe(bodyImages)

      // The section that holds the picture; its points say what the picture shows.
      const rows = await readMovementRows(panel)
      const holder = rows.find(
        (row) => image !== undefined && row.start <= image.index && image.index <= row.end
      )
      if (holder === undefined || image === undefined) {
        throw new Error("No section covers the image block")
      }
      imageSection = holder.start
      const points = await openSection(panel, holder.start)
      const read = `${await outlineText(panel)}\n${points.map((point) => point.text).join("\n")}`
      console.log(`explore: section at ${holder.start} and its points:\n${read}`)
      expect(read).toMatch(PICTURE_WORD)
      await panel.close()
    })
  }, 300_000)

  test("scrolling, reopening and the cache restore make no model request", async () => {
    const before = modelRequestCount(browser)
    await tab.page.bringToFront()
    await tab.page.mouse.wheel(0, 1500)
    await sleep(1000)
    const panel = await reopenPanel()
    expect(await panel.getAttribute("main", "data-osz-cache")).toBe("hit")
    await tab.page.evaluate(() => window.scrollTo(0, 0))
    await sleep(2000)
    expect(await requestMarkCount(panel)).toBe(0)
    expect(modelRequestCount(browser)).toBe(before)
    await panel.close()
  }, 60_000)

  test("expanding a point explores beyond the page, and a later visit restores it", async () => {
    await spending(async () => {
      const panel = await reopenPanel()
      const before = modelRequestCount(browser)
      // The section's points come back from the cache: opening it sends nothing.
      const points = await openSection(panel, imageSection)
      expect(modelRequestCount(browser)).toBe(before)
      const [point] = await readPoints(panel, imageSection)
      if (point === undefined || points.length === 0) {
        throw new Error("The section has no points to explore")
      }
      exploredPath = point.path

      const exploredAt = Date.now()
      const seen = await openExplore(panel, exploredPath)
      const exploreMarks = await readMarks(panel)
      const exploreAt = (mark: string): string => {
        const at = findMark(exploreMarks, mark)?.detail.at
        return isNumber(at) ? `${Math.round(at - exploredAt)} ms` : "?"
      }
      console.log(
        `explore: first bullet ${exploreAt("osz:explore-first-painted")}, complete ` +
          `${exploreAt("osz:explore-complete")} after the click`
      )
      console.log(`explore: ${exploredPath} went ${seen.join(" -> ")}`)
      expect(seen.some((status) => status === "searching" || status === "streaming")).toBe(true)
      expect(seen.at(-1)).toBe("ready")
      const rows = await readExploreRows(panel, exploredPath)
      console.log(rows.map((row) => `  [${row.depth}] ${row.text}`).join("\n"))
      expect(rows.length).toBeGreaterThanOrEqual(3)
      expect(rows.every((row) => row.depth >= 3)).toBe(true)
      const links = rows.flatMap((row) => row.links)
      expect(rows.every((row) => row.links.length <= 1)).toBe(true)
      // Explore bullets are sourced points: most end with a link.
      expect(rows.filter((row) => row.links.length === 1).length * 2).toBeGreaterThan(rows.length)
      expect(links.some((link) => /^https?:\/\//u.test(link.href))).toBe(true)
      for (const link of links) {
        expect(link.href).toMatch(/^https?:\/\//u)
        expect(link.target).toBe("_blank")
        expect(link.rel.split(" ").toSorted()).toEqual(["noopener", "noreferrer"])
      }
      const marks = await readMarks(panel)
      expect(findMark(marks, "osz:explore-request")?.detail.depth).toBe(3)
      expect(findMark(marks, "osz:explore-complete")).toBeDefined()
      // Explore is text only: its one request carries no image.
      const exploreSent = marks.filter(
        (mark) => mark.name === "osz:request-sent" && mark.detail.kind === "explore"
      )
      expect(exploreSent.map((mark) => mark.detail.images)).toEqual([0])
      expect(modelRequestCount(browser)).toBe(before + 1)
      await panel.close()

      // A later visit restores the explored bullets with no request and no request mark.
      const again = await reopenPanel()
      const afterExplore = modelRequestCount(browser)
      await openSection(again, imageSection)
      const restored = await openExplore(again, exploredPath)
      expect(restored).not.toContain("searching")
      expect(restored).not.toContain("streaming")
      const restoredRows = await readExploreRows(again, exploredPath)
      expect(restoredRows.map((row) => row.text)).toEqual(rows.map((row) => row.text))
      expect(await requestMarkCount(again)).toBe(0)
      expect(modelRequestCount(browser)).toBe(afterExplore)
      await again.close()
    })
  }, 300_000)

  test("zooming out to the page adds related pages to the trail once, and a later visit restores them", async () => {
    await spending(async () => {
      const panel = await reopenPanel()
      // Nothing so far (page load, outline, section, explore) asked for related pages.
      expect(await relatedStatus(panel)).toBeNull()
      expect(await requestsOfKind(panel, "related")).toEqual([])
      const fixtureURL = withoutFragment(tab.page.url())
      const trailBefore = await readPageNodes(panel)
      expect(trailBefore.map((node) => [node.url, node.current])).toEqual([[fixtureURL, true]])
      const before = modelRequestCount(browser)

      const zoomedAt = Date.now()
      await pageCaret(panel, "zoom-out-page").click()
      const seen: string[] = []
      let firstNodeAt = 0
      await until(async () => {
        await failOnError(panel)
        const status = await relatedStatus(panel)
        if (status !== null && seen.at(-1) !== status) {
          seen.push(status)
        }
        const nodes = await readPageNodes(panel)
        if (firstNodeAt === 0 && nodes.length > 1) {
          firstNodeAt = Date.now()
        }
        if (status === "error") {
          throw new Error("The related pages request failed")
        }
        return status === "ready"
      }, Date.now() + 120_000)
      const readyAt = Date.now()
      console.log(
        `explore: related pages went ${seen.join(" -> ")}; first page node ${firstNodeAt - zoomedAt} ms, ` +
          `ready ${readyAt - zoomedAt} ms after the zoom-out click`
      )
      expect(seen.some((status) => status === "searching" || status === "streaming")).toBe(true)

      // The related pages are page nodes after the current one, each one a page to open.
      const trail = await readPageNodes(panel)
      console.log(trail.map((node) => `  ${node.current ? "*" : " "} ${node.url}`).join("\n"))
      const [current, ...related] = trail
      if (current === undefined) {
        throw new Error("The trail lost its current page")
      }
      expect(current).toEqual({ action: "zoom-in-page", current: true, url: fixtureURL })
      expect(related.length).toBeGreaterThanOrEqual(3)
      for (const node of related) {
        expect(node.current).toBe(false)
        expect(node.action).toBe("open-page")
        expect(node.url).toMatch(/^https?:\/\//u)
        expect(node.url).not.toBe(fixtureURL)
      }
      const requests = await requestsOfKind(panel, "related")
      expect(requests.map((mark) => mark.detail.images)).toEqual([0])
      const marks = await readMarks(panel)
      expect(findMark(marks, "osz:related-request")).toBeDefined()
      expect(findMark(marks, "osz:related-complete")).toBeDefined()
      expect(modelRequestCount(browser)).toBe(before + 1)

      // Zooming back in shows the sections again, keeps the trail and sends nothing.
      await pageCaret(panel, "zoom-in-page").click()
      await panel.locator('[data-osz-row="movement"]').first().waitFor({ timeout: 10_000 })
      expect(await readPageNodes(panel)).toEqual([
        { ...current, action: "zoom-out-page" },
        ...related,
      ])
      expect(modelRequestCount(browser)).toBe(before + 1)
      await panel.close()

      // A later visit: the cached outline, the page node open, the trail back, no request.
      const again = await reopenPanel()
      const afterRelated = modelRequestCount(browser)
      expect(await again.getAttribute("main", "data-osz-cache")).toBe("hit")
      await until(async () => {
        const nodes = await readPageNodes(again)
        return nodes.length > 1
      }, Date.now() + 10_000)
      expect(await readPageNodes(again)).toEqual([
        { ...current, action: "zoom-out-page" },
        ...related,
      ])
      expect(await requestMarkCount(again)).toBe(0)
      expect(modelRequestCount(browser)).toBe(afterRelated)
      await again.close()
    })
  }, 300_000)
})
