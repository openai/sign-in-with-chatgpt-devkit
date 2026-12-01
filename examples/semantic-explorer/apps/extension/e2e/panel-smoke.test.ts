import { setTimeout as sleep } from "node:timers/promises"

import type { Movement } from "@semantic-explorer/outline/movement"
import { verifyOutline } from "@semantic-explorer/outline/verify"
import type { Page } from "playwright"
/**
 * Proves the extension works end to end in real Chromium: the panel's signed-out, restricted and
 * empty states, and, with a live ChatGPT sign-in, an outline that streams in, scrolls the page,
 * opens a section to its points and comes back from the cache without touching the network.
 *
 * The live part spends the signed-in account's plan allowance (one outline and one section's
 * points on the short essay), so it runs once and is skipped when there is no sign-in to use.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { ExtractResponse } from "../src/messages"
import { extractRequest } from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import { hasLanded, launchExtension, sendToTab, sightBlock, tabIdOf } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import { installCredentials, loadLiveCredentials } from "./live-credentials"
import { useTestSpeed } from "./panel"

const API_ORIGIN = "https://api.openai.com"
// Long prose with no headings, which the planner outlines in two phases: headings from one call,
// then each movement's gist from a call of its own.
const UNHEADED_ESSAY = "https://www.paulgraham.com/taste.html"
const LIVE_TIMEOUT_MS = 180_000

type Mark = {
  readonly name: string
  /** Milliseconds since the panel page started loading. */
  readonly sinceOpen: number
  readonly detail: { readonly [fact: string]: number | boolean | string }
}

type Row = {
  readonly start: number
  readonly end: number
  readonly heading: string
  readonly gist: string
}

let server: FixtureServer
let browser: ExtensionBrowser

const openPanel = async (tabId: number, query = ""): Promise<Page> => {
  const page = await browser.context.newPage()
  await page.goto(
    `chrome-extension://${browser.extensionId}/src/panel/index.html?tabId=${tabId}${query}`
  )
  return page
}

const openFixture = async (name: string): Promise<{ page: Page; tabId: number }> => {
  const page = await browser.context.newPage()
  await page.goto(new URL(name, server.baseURL).href)
  return { page, tabId: await tabIdOf(browser.worker, page) }
}

// A script cannot click the toolbar, so the click event is dispatched to the worker's own
// listener. Opening the side panel fails without a user gesture and everything else happens.
const clickToolbar = async (tabId: number): Promise<void> => {
  await browser.worker.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id)
    // SAFETY: `dispatch` exists on every extension event object but is left out of the
    // published types, which only describe the listener side.
    const event = chrome.action.onClicked as typeof chrome.action.onClicked & {
      readonly dispatch: (clicked: chrome.tabs.Tab) => void
    }
    event.dispatch(tab)
  }, tabId)
}

const waitForStatus = async (panel: Page, status: string, timeout = 15_000): Promise<void> => {
  await panel.waitForSelector(`[data-osz-status="${status}"]`, { timeout })
}

// Marks for a paint are left a task after the frame that painted, so a status can show first.
const waitForMark = async (panel: Page, name: string): Promise<void> => {
  await panel.waitForFunction((mark) => performance.getEntriesByName(mark).length > 0, name)
}

const readMarks = (panel: Page): Promise<Mark[]> =>
  panel.evaluate(() =>
    performance
      .getEntriesByType("mark")
      .filter((entry) => entry.name.startsWith("osz:"))
      .map((entry) => ({
        // SAFETY: every osz: mark is left by the panel's marks module, whose details are flat
        // records of numbers, booleans and strings.
        detail: (entry as PerformanceMark).detail as Mark["detail"],
        name: entry.name,
        sinceOpen: Math.round(entry.startTime),
      }))
  )

const readRows = (panel: Page): Promise<Row[]> =>
  panel.$$eval('[data-osz-row="movement"]', (items) =>
    items.map((item) => ({
      end: Number(item.dataset.oszEnd),
      gist: item.querySelector('[data-osz-part="gist"]')?.textContent ?? "",
      heading: item.querySelector('[data-osz-part="heading"]')?.textContent ?? "",
      start: Number(item.dataset.oszStart),
    }))
  )

const markAt = (marks: readonly Mark[], name: string): number => {
  const mark = marks.find((candidate) => candidate.name === name)
  if (mark === undefined) {
    throw new Error(`No ${name} mark was left`)
  }
  return mark.sinceOpen
}

// Resolves once `check` holds, and fails the test when it still does not at `deadline` (epoch
// milliseconds). Recursive because the checks must run one after another.
const until = async (check: () => Promise<boolean>, deadline: number): Promise<void> => {
  if (await check()) {
    return
  }
  if (Date.now() > deadline) {
    throw new Error("The condition did not come true in time")
  }
  await sleep(100)
  await until(check, deadline)
}

const apiRequestCount = (): number =>
  browser.requests.filter((url) => url.startsWith(API_ORIGIN)).length

const modelCallCount = (): number =>
  browser.requests.filter((url) => url.startsWith(`${API_ORIGIN}/v1/responses`)).length

beforeAll(async () => {
  server = await startFixtureServer()
  browser = await launchExtension()
}, 60_000)

afterAll(async () => {
  await browser.close()
  await server.stop()
})

describe("signed out", () => {
  test("the panel says so and offers to sign in", async () => {
    const { page, tabId } = await openFixture("essay.html?signed-out")
    const panel = await openPanel(tabId)
    await waitForStatus(panel, "signed-out")
    expect(await panel.locator('[data-osz-action="sign-in"]').isVisible()).toBe(true)
    expect(await panel.locator('[data-osz-row="movement"]').count()).toBe(0)

    // Tokens live in chrome.storage.local, so a content script must not be able to read it. The
    // panel has loaded, which is what closes the area.
    const reads = await browser.worker.evaluate(async (id) => {
      const [frame] = await chrome.scripting.executeScript({
        func: async () => {
          try {
            await chrome.storage.local.get(null)
            return "readable"
          } catch {
            return "closed"
          }
        },
        target: { tabId: id },
      })
      return frame?.result
    }, tabId)
    expect(reads).toBe("closed")
    await panel.close()
    await page.close()
  }, 30_000)
})

const live = await loadLiveCredentials()
if (live === null) {
  console.log(
    "panel-smoke: skipping the live tests. No usable ChatGPT sign-in was found; run `npm run sign-in` from apps/extension."
  )
}

describe.skipIf(live === null)("signed in (live)", () => {
  let essay: { page: Page; tabId: number }
  let extraction: ExtractResponse
  let outlined: Row[] = []

  beforeAll(async () => {
    // Read again right before use: the file is rewritten every few minutes.
    const credentials = await loadLiveCredentials()
    if (credentials === null) {
      throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
    }
    await installCredentials(browser.worker, credentials)
    // The fastest tier the model offers, unless `OSZ_SPEED=default`.
    await useTestSpeed(browser)
    essay = await openFixture("essay.html")
  })

  test(
    "a toolbar click outlines the page, with rows streaming in",
    async () => {
      await clickToolbar(essay.tabId)
      const panel = await openPanel(essay.tabId)

      // Rows are on screen while the outline is still being written.
      await panel.waitForSelector('[data-osz-status="outlining"] [data-osz-row="movement"]', {
        timeout: 60_000,
      })
      await waitForStatus(panel, "ready", LIVE_TIMEOUT_MS)
      expect(await panel.getAttribute("main", "data-osz-cache")).toBe("miss")
      expect(await panel.locator('[data-osz-part="account"]').textContent()).not.toBe("")
      expect(await panel.locator('[data-osz-setting="model"] option').count()).toBeGreaterThan(0)

      extraction = await sendToTab(browser.worker, essay.tabId, extractRequest())
      expect(await panel.getAttribute("main", "data-osz-fingerprint")).toBe(extraction.fingerprint)
      outlined = await readRows(panel)
      const movements: Movement[] = outlined.map((row, position) => ({
        gist: row.gist,
        heading: row.heading,
        id: position + 1,
        range: { end: row.end, start: row.start },
      }))
      expect(movements.length).toBeGreaterThanOrEqual(2)
      expect(verifyOutline(movements, { end: extraction.blocks.length, start: 1 })).toEqual([])
      for (const movement of movements) {
        expect(movement.gist.trim()).not.toBe("")
      }

      await waitForMark(panel, "osz:outline-painted")
      const marks = await readMarks(panel)
      console.log("panel-smoke: marks of the live run (ms since the panel page began loading)")
      for (const mark of marks) {
        console.log(
          `  ${mark.sinceOpen.toString().padStart(6)}  ${mark.name}  ${JSON.stringify(mark.detail)}`
        )
      }
      const [start] = marks
      expect(start?.name).toBe("osz:run-start")
      expect(start?.detail.clickedAt).toBeGreaterThan(0)
      const firstRow = markAt(marks, "osz:first-row-painted")
      const complete = markAt(marks, "osz:outline-complete")
      console.log(
        `panel-smoke: first row chunk to painted ${firstRow - markAt(marks, "osz:first-row-chunk")} ms, ` +
          `first row at ${firstRow} ms, complete at ${complete} ms`
      )
      expect(firstRow).toBeLessThan(complete)
      await panel.close()
    },
    LIVE_TIMEOUT_MS
  )

  test("a second panel shows the same outline from the cache with no request to the API", async () => {
    const before = apiRequestCount()
    const panel = await openPanel(essay.tabId)
    await waitForStatus(panel, "ready")
    expect(await panel.getAttribute("main", "data-osz-cache")).toBe("hit")
    expect(await readRows(panel)).toEqual(outlined)
    await waitForMark(panel, "osz:outline-painted")
    const marks = await readMarks(panel)
    console.log(
      `panel-smoke: cached revisit painted ${markAt(marks, "osz:outline-painted")} ms after the panel began loading`
    )
    expect(apiRequestCount()).toBe(before)
    await panel.close()
  }, 30_000)

  test("clicking the last movement scrolls the page to its first block", async () => {
    const panel = await openPanel(essay.tabId)
    await waitForStatus(panel, "ready")
    const last = outlined.at(-1)
    const block = extraction.blocks[(last?.start ?? 1) - 1]
    if (last === undefined || block === undefined) {
      throw new Error("The outline has no last movement to click")
    }
    expect(hasLanded(await sightBlock(essay.page, block))).toBe(false)
    await panel.locator('[data-osz-row="movement"] [data-osz-part="heading"]').last().click()
    await until(async () => hasLanded(await sightBlock(essay.page, block)), Date.now() + 10_000)
    await panel.close()
  }, 30_000)

  test(
    "opening a section shows its points as child bullets inside its range",
    async () => {
      const panel = await openPanel(essay.tabId)
      await waitForStatus(panel, "ready")
      const first = panel.locator('[data-osz-row="movement"]').first()
      await first.locator('[data-osz-action="zoom-in"]').click()
      await first.locator('[data-osz-compact-status="ready"]').waitFor({ timeout: 90_000 })
      expect(await first.getAttribute("data-osz-level")).toBe("compact")
      // The one control flips: it now closes the section, and says so.
      expect(await first.locator('[data-osz-action="zoom-in"]').count()).toBe(0)
      expect(
        await first.locator('[data-osz-action="zoom-out"]').getAttribute("aria-expanded")
      ).toBe("true")
      const ranges = await first.locator('[data-osz-row="compact"]').evaluateAll((rows) =>
        rows.map((row) => ({
          end: Number(row.dataset.oszEnd),
          start: Number(row.dataset.oszStart),
          text: row.textContent ?? "",
        }))
      )
      const [movement] = outlined
      expect(ranges.length).toBeGreaterThan(0)
      // Every point can be explored on the web, and none is until it is clicked.
      expect(
        await first.locator('[data-osz-row="compact"] [data-osz-action="explore"]').count()
      ).toBe(ranges.length)
      expect(await panel.locator("[data-osz-explore-status]").count()).toBe(0)
      for (const range of ranges) {
        expect(range.start).toBeGreaterThanOrEqual(movement?.start ?? 0)
        expect(range.end).toBeLessThanOrEqual(movement?.end ?? 0)
        expect(range.start).toBeLessThanOrEqual(range.end)
        expect(range.text.trim()).not.toBe("")
      }
      await waitForMark(panel, "osz:compact-first-painted")
      const marks = await readMarks(panel)
      console.log(
        `panel-smoke: first point painted ${
          markAt(marks, "osz:compact-first-painted") - markAt(marks, "osz:compact-request")
        } ms after its request was sent`
      )
      await panel.close()
    },
    LIVE_TIMEOUT_MS
  )

  test("sections open and close in place, and the page's own text is never in the panel", async () => {
    const panel = await openPanel(essay.tabId)
    await waitForStatus(panel, "ready")
    // A page newly shown has every section closed, whatever was open the last time.
    expect(await panel.locator('[data-osz-row="movement"][data-osz-level="outline"]').count()).toBe(
      outlined.length
    )
    expect(await panel.locator('[data-osz-row="compact"]').count()).toBe(0)
    // Sections open one at a time: there is no control that opens or closes them all.
    expect(await panel.locator('[data-osz-action^="level-"]').count()).toBe(0)
    // There is no third level: nothing shows the page's own text, and nothing offers to.
    expect(await panel.locator('[data-osz-row="original"]').count()).toBe(0)

    // The first section's points were written by the test before, so opening it asks nothing.
    const first = panel.locator('[data-osz-row="movement"]').first()
    const calls = modelCallCount()
    await first.locator('[data-osz-action="zoom-in"]').click()
    await first.locator('[data-osz-compact-status="ready"]').waitFor()
    expect(await first.locator('[data-osz-row="compact"]').count()).toBeGreaterThan(0)
    expect(await first.locator('[data-osz-part="gist"]').isVisible()).toBe(true)
    expect(modelCallCount()).toBe(calls)

    // Closing the section takes its points off show and keeps the outline as it was.
    await first.locator('[data-osz-action="zoom-out"]').click()
    expect(await panel.locator('[data-osz-row="movement"][data-osz-level="outline"]').count()).toBe(
      outlined.length
    )
    expect(await panel.locator('[data-osz-row="compact"]').count()).toBe(0)
    expect(await readRows(panel)).toEqual(outlined)
    await panel.close()
  }, 30_000)

  test("settings come from the model list and persist, and another model starts the page over", async () => {
    const panel = await openPanel(essay.tabId)
    await waitForStatus(panel, "ready")
    const values = (setting: string): Promise<string[]> =>
      panel
        .locator(`[data-osz-setting="${setting}"] option`)
        .evaluateAll((options) => options.map((option) => option.getAttribute("value") ?? ""))
    const [models, efforts, tiers] = await Promise.all([
      values("model"),
      values("effort"),
      values("tier"),
    ])
    expect(models.length).toBeGreaterThan(1)
    expect(efforts.length).toBeGreaterThan(0)
    // The default speed is always offered, and stands for sending no service tier.
    expect(tiers[0]).toBe("")

    const tier = tiers.at(-1) ?? ""
    await panel.locator('[data-osz-setting="tier"]').selectOption(tier)
    // The outline belongs to the model, not to the speed it was written at.
    expect(await panel.getAttribute("main", "data-osz-status")).toBe("ready")

    // Nothing is cached for another model, so the page is offered for outlining again.
    await panel.locator('[data-osz-setting="model"]').selectOption(models[1] ?? "")
    await waitForStatus(panel, "idle")
    expect(await panel.locator('[data-osz-action="outline"]').isVisible()).toBe(true)
    expect(await panel.locator('[data-osz-row="movement"]').count()).toBe(0)
    await panel.locator('[data-osz-setting="model"]').selectOption(models[0] ?? "")
    await waitForStatus(panel, "ready")
    await panel.close()

    const reopened = await openPanel(essay.tabId)
    await waitForStatus(reopened, "ready")
    expect(await reopened.locator('[data-osz-setting="model"]').inputValue()).toBe(models[0] ?? "")
    // A tier the first model does not offer falls back to the default speed.
    const offered = await reopened
      .locator('[data-osz-setting="tier"] option')
      .evaluateAll((options) => options.map((option) => option.getAttribute("value") ?? ""))
    expect(await reopened.locator('[data-osz-setting="tier"]').inputValue()).toBe(
      offered.includes(tier) ? tier : ""
    )
    await reopened.close()
  }, 30_000)

  test("a page extensions cannot read is reported as restricted", async () => {
    const tabId = await browser.worker.evaluate(async () => {
      const tab = await chrome.tabs.create({ active: false, url: "chrome://version" })
      return tab.id
    })
    if (tabId === undefined) {
      throw new Error("The restricted tab has no id")
    }
    const panel = await openPanel(tabId)
    await waitForStatus(panel, "restricted")
    expect(await panel.locator("main").textContent()).toContain("cannot be read")
    await panel.close()
  }, 30_000)

  test("a page with no text is reported as empty", async () => {
    const { page, tabId } = await openFixture("essay.html?empty")
    await page.evaluate(() => document.body.replaceChildren())
    const panel = await openPanel(tabId)
    await waitForStatus(panel, "empty")
    expect(await panel.locator("main").textContent()).toContain("no text to outline")
    await panel.close()
    await page.close()
  }, 30_000)

  // Last, because it ends the sign-in the tests above rely on.
  test("signing out returns the panel to signed out and clears the outline", async () => {
    const panel = await openPanel(essay.tabId)
    await waitForStatus(panel, "ready")
    // Signing out sits with the account, behind the settings control.
    await panel.locator('[data-osz-action="settings"]').click()
    await panel.locator('[data-osz-action="sign-out"]').click()
    await waitForStatus(panel, "signed-out")
    expect(await panel.locator('[data-osz-row="movement"]').count()).toBe(0)
    expect(await panel.locator('[data-osz-part="account"]').count()).toBe(0)
    expect(await panel.locator('[data-osz-action="sign-in"]').isVisible()).toBe(true)
    await panel.close()
  }, 30_000)
})

// Opt-in: it reads a live page and spends about nine requests of the plan allowance.
describe.skipIf(live === null || process.env.OSZ_LIVE !== "1")(
  "two-phase outline of a long unheaded page (live, OSZ_LIVE=1)",
  () => {
    test(
      "headings arrive first, every gist follows from its own request, and rows scroll the page",
      async () => {
        const credentials = await loadLiveCredentials()
        if (credentials === null) {
          throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
        }
        await installCredentials(browser.worker, credentials)
        const page = await browser.context.newPage()
        // The site's tracking scripts can hold the load event for a long time; the essay is static.
        await page.goto(UNHEADED_ESSAY, { waitUntil: "domcontentloaded" })
        const tabId = await tabIdOf(browser.worker, page)
        await clickToolbar(tabId)
        const panel = await openPanel(tabId)
        await waitForStatus(panel, "ready", LIVE_TIMEOUT_MS)
        await waitForMark(panel, "osz:outline-painted")

        const extraction = await sendToTab(browser.worker, tabId, extractRequest())
        const rows = await readRows(panel)
        const movements: Movement[] = rows.map((row, position) => ({
          gist: row.gist,
          heading: row.heading,
          id: position + 1,
          range: { end: row.end, start: row.start },
        }))
        expect(verifyOutline(movements, { end: extraction.blocks.length, start: 1 })).toEqual([])
        for (const movement of movements) {
          expect(movement.heading.trim()).not.toBe("")
          expect(movement.gist.trim()).not.toBe("")
        }
        expect(
          await panel.locator('[data-osz-row="movement"][data-osz-gist-status="done"]').count()
        ).toBe(rows.length)
        expect(await panel.locator('[data-osz-streaming="true"]').count()).toBe(0)
        expect(Number(await panel.getAttribute("main", "data-osz-max-in-flight"))).toBeGreaterThan(
          1
        )

        const marks = await readMarks(panel)
        const headings = markAt(marks, "osz:headings-complete")
        const complete = markAt(marks, "osz:outline-complete")
        // Two phases: the skeleton is up before the gists are all in.
        expect(headings).toBeLessThan(complete)
        console.log(
          `panel-smoke: two-phase outline of ${extraction.blocks.length} blocks in ${rows.length} movements`
        )
        for (const name of [
          "osz:run-start",
          "osz:request-sent",
          "osz:first-row-painted",
          "osz:first-gist-painted",
          "osz:headings-complete",
          "osz:outline-complete",
        ]) {
          console.log(`  ${markAt(marks, name).toString().padStart(6)}  ${name}`)
        }

        const middle = rows[Math.floor(rows.length / 2)]
        const block = extraction.blocks[(middle?.start ?? 1) - 1]
        if (middle === undefined || block === undefined) {
          throw new Error("The outline has no middle movement to click")
        }
        await panel
          .locator(
            `[data-osz-row="movement"][data-osz-start="${middle.start}"] [data-osz-part="heading"]`
          )
          .click()
        await until(async () => hasLanded(await sightBlock(page, block)), Date.now() + 10_000)
        await panel.close()
        await page.close()
      },
      LIVE_TIMEOUT_MS
    )
  }
)
