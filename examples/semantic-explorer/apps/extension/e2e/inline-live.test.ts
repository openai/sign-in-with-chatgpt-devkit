import type { Page } from "playwright"
/**
 * Inline view through the real panel, with a live ChatGPT sign-in: the panel's toggle puts the
 * outline into the page, the page's carets drive the panel, and turning it off or closing the
 * panel gives the page back exactly. One essay page, one outline and one section's points:
 * two model requests. Explore is not clicked, since it would spend a web search.
 * Skipped without a sign-in.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { extractRequest } from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import { hasLanded, launchExtension, sendToTab, sightBlock } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import { loadLiveCredentials } from "./live-credentials"
import {
  failOnError,
  modelRequestCount,
  openTab,
  outlineFromToolbar,
  readMovementRows,
  readPoints,
  requestsOfKind,
  sectionAt,
  signInLive,
  until,
  useTestSpeed,
} from "./panel"

const live = await loadLiveCredentials()
const SECTION = '[data-osz-inline="section"]'
const LIVE_TIMEOUT_MS = 300_000

let server: FixtureServer
let browser: ExtensionBrowser

const bodyHTML = (page: Page): Promise<string> => page.evaluate(() => document.body.outerHTML)

const isInline = (page: Page): Promise<boolean> =>
  page.evaluate(() => document.documentElement.dataset.oszInlineView === "on")

const inlineTexts = (page: Page, selector: string): Promise<string[]> =>
  page.locator(selector).evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ""))

const soon = (check: () => Promise<boolean>, ms = 15_000): Promise<void> =>
  until(check, Date.now() + ms)

describe.skipIf(live === null)("inline view through the panel (live)", () => {
  beforeAll(async () => {
    server = await startFixtureServer()
    browser = await launchExtension()
    if (!(await signInLive(browser))) {
      throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
    }
    const speed = await useTestSpeed(browser)
    console.log(`inline-live: running on the ${speed === "" ? "default" : `"${speed}"`} speed tier`)
  }, 60_000)

  afterAll(async () => {
    console.log(`inline-live: ${modelRequestCount(browser)} model requests`)
    await browser.close()
    await server.stop()
  })

  test(
    "the panel's toggle, the page's carets, off and closing the panel",
    async () => {
      const { page, tabId } = await openTab(browser, new URL("essay.html", server.baseURL).href)
      const original = await bodyHTML(page)
      // No cache, so every run makes the same requests and the counts below are exact; the Inline
      // toggle is behind the `inline=1` switch.
      const panel = await outlineFromToolbar(browser, tabId, "&cache=0&inline=1")
      const rows = await readMovementRows(panel)
      expect(rows.length).toBeGreaterThanOrEqual(2)

      // On from the panel: one injected section per panel section, with the panel's words.
      await panel.locator('[data-osz-action="inline-on"]').click()
      await soon(() => isInline(page))
      await soon(async () => (await page.locator(SECTION).count()) === rows.length)
      expect(await inlineTexts(page, `${SECTION} > [data-osz-inline-text]`)).toEqual(
        rows.map((row) => row.heading)
      )
      expect(await inlineTexts(page, '[data-osz-inline="gist"]')).toEqual(
        rows.map((row) => row.gist)
      )
      expect(await page.locator("[data-osz-inline-hidden]").count()).toBeGreaterThan(0)
      expect(await panel.locator('[data-osz-action="inline-off"]').count()).toBe(1)

      // The page's caret opens the section in the panel: one points request, and the points
      // show in the page as they do in the panel.
      const target = rows.find((row) => row.end > row.start) ?? rows[0]
      if (target === undefined) {
        throw new Error("No section to open")
      }
      const asked = await requestsOfKind(panel, "points")
      await page
        .locator(`${SECTION}[data-osz-start="${target.start}"] [data-osz-inline-action="toggle"]`)
        .click()
      const status = sectionAt(panel, target.start).locator("[data-osz-compact-status]")
      await until(async () => {
        await failOnError(panel)
        return (await status.getAttribute("data-osz-compact-status")) === "ready"
      }, Date.now() + 180_000)
      const answered = await requestsOfKind(panel, "points")
      expect(answered.length - asked.length).toBe(1)
      const points = await readPoints(panel, target.start)
      expect(points.length).toBeGreaterThan(0)
      const inPage = '[data-osz-inline="point"] > [data-osz-inline-text]'
      await soon(async () => (await page.locator(inPage).count()) === points.length)
      expect(await inlineTexts(page, inPage)).toEqual(points.map((point) => point.text))

      // A point's text in the page reveals its source and scrolls to it.
      const [point] = points
      const extraction = await sendToTab(browser.worker, tabId, extractRequest())
      const block = extraction.blocks[(point?.start ?? 1) - 1]
      await page
        .locator('[data-osz-inline="point"] [data-osz-inline-action="goto"]')
        .first()
        .click()
      await soon(async () => (await page.locator('[data-osz-inline-hidden="shown"]').count()) > 0)
      if (block !== undefined) {
        await page.waitForTimeout(800)
        expect(hasLanded(await sightBlock(page, block))).toBe(true)
      }
      // Reading the page again with inline view on finds the same page, and leaves it on.
      expect(await panel.getAttribute("main", "data-osz-fingerprint")).toBe(extraction.fingerprint)
      expect(await isInline(page)).toBe(true)

      // Off from the panel gives the page back exactly.
      await panel.locator('[data-osz-action="inline-off"]').click()
      await soon(async () => !(await isInline(page)))
      expect(await bodyHTML(page)).toBe(original)

      // On again, then the panel goes away: the page restores itself.
      await panel.locator('[data-osz-action="inline-on"]').click()
      await soon(() => isInline(page))
      await panel.close()
      await soon(async () => !(await isInline(page)))
      expect(await bodyHTML(page)).toBe(original)
      expect(modelRequestCount(browser)).toBeLessThanOrEqual(4)
    },
    LIVE_TIMEOUT_MS
  )
})
