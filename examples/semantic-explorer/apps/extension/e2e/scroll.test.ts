/**
 * R5 with a live ChatGPT sign-in, on the essay, Wikipedia and docs fixtures: clicking a section or
 * one of its points in the panel scrolls the page so the row's first block is on screen (the first
 * block the page shows text for, when the range starts at an undescribed image). The check reads the page itself (see `sightBlock`), never the content script's own
 * report. Also after the reader has scrolled the page by hand, and after the panel has been closed
 * and opened again on the same tab.
 *
 * Spends one outline per fixture and the points of one section per fixture; every other step
 * reuses the cached outline. Skipped when there is no sign-in to use.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { Locator, Page } from "playwright"

import type { ExtractResponse } from "../src/messages"
import { extractRequest } from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import {
  hasLanded,
  inSequence,
  launchExtension,
  sendToTab,
  sightBlock,
  sightableBlock,
} from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import { loadLiveCredentials } from "./live-credentials"
import type { MovementRow } from "./panel"
import {
  UsageLimitError,
  closeSection,
  modelRequestCount,
  openPanel,
  openSection,
  openTab,
  outlineFromToolbar,
  readMovementRows,
  sectionAt,
  signInLive,
  until,
  waitForStatus,
  useTestSpeed,
} from "./panel"

const FIXTURES = ["essay", "wikipedia", "docs"] as const
type FixtureName = (typeof FIXTURES)[number]

const LAND_TIMEOUT_MS = 10_000

type Outlined = {
  readonly page: Page
  readonly tabId: number
  panel: Page
  readonly extraction: ExtractResponse
  readonly rows: readonly MovementRow[]
}

let server: FixtureServer
let browser: ExtensionBrowser
let spendStopped = false
const outlined = new Map<FixtureName, Outlined>()

const live = await loadLiveCredentials()
if (live === null) {
  console.log(
    "scroll: skipping. No usable ChatGPT sign-in was found; run `bun e2e/sign-in.ts` from apps/extension to create one."
  )
}

const fixture = (name: FixtureName): Outlined => {
  const entry = outlined.get(name)
  if (entry === undefined) {
    throw new Error(`${name} was not outlined`)
  }
  return entry
}

const landed = async (entry: Outlined, index: number): Promise<boolean> =>
  hasLanded(await sightBlock(entry.page, sightableBlock(entry.extraction.blocks, index)))

// Fractions of the page's scroll height to try, far end first, when moving a block off screen.
const AWAY_FROM_START = [1, 0.5, 0.75]
const AWAY_FROM_END = [0, 0.5, 0.25]

// Puts the page where block `index` is not on screen, so a click has to move it there: toward
// the end for an early block, toward the top for a late one. A short heading can also be the
// start of a link elsewhere on the page ("Climate change" in a navigation box), so further
// positions are tried until the block is not in sight.
const scrollAway = async (entry: Outlined, index: number): Promise<void> => {
  const early = index <= entry.extraction.blocks.length / 2
  const tryAt = async (fractions: readonly number[]): Promise<void> => {
    const [fraction, ...rest] = fractions
    if (fraction === undefined) {
      throw new Error(`Block ${index} is in sight wherever the page is scrolled`)
    }
    await entry.page.evaluate((share) => {
      const scroller = document.scrollingElement ?? document.documentElement
      scroller.scrollTop = scroller.scrollHeight * share
    }, fraction)
    if (await landed(entry, index)) {
      await tryAt(rest)
    }
  }
  await tryAt(early ? AWAY_FROM_START : AWAY_FROM_END)
}

// Clicks `target` in the panel and waits until block `index` is on screen in the page. With
// `edge`, the click lands near the far end of the row, past its text, instead of in the middle,
// but left of the copy button's slot that ends the row's first line.
// The copy button's slot at the right end of a row's first line (`CopySpace` in `copy.tsx`).
const COPY_SLOT_PX = 24

const clickAndLand = async (
  entry: Outlined,
  target: Locator,
  index: number,
  label: string,
  edge = false
): Promise<void> => {
  const box = edge ? await target.boundingBox() : null
  await (box === null
    ? target.click()
    : target.click({ position: { x: box.width - COPY_SLOT_PX - 8, y: box.height / 2 } }))
  try {
    await until(() => landed(entry, index), Date.now() + LAND_TIMEOUT_MS)
  } catch {
    expect({ label, landed: false }).toEqual({ label, landed: true })
  }
}

const headingOf = (panel: Page, start: number): Locator =>
  panel.locator(`[data-osz-row="movement"][data-osz-start="${start}"] [data-osz-part="heading"]`)

const probeRows = (rows: readonly MovementRow[]): MovementRow[] => {
  const middle = rows[Math.floor(rows.length / 2)]
  const picked = [rows[0], middle, rows.at(-1)]
  return picked.filter((row): row is MovementRow => row !== undefined)
}

describe.skipIf(live === null)("scroll (live)", () => {
  beforeAll(async () => {
    server = startFixtureServer()
    browser = await launchExtension()
    if (!(await signInLive(browser))) {
      throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
    }
    const speed = await useTestSpeed(browser)
    console.log(`scroll: running on the ${speed === "" ? "default" : `"${speed}"`} speed tier`)
    await inSequence(FIXTURES, async (name) => {
      if (spendStopped) {
        return
      }
      const { page, tabId } = await openTab(browser, new URL(`${name}.html`, server.baseURL).href)
      try {
        const panel = await outlineFromToolbar(browser, tabId)
        const extraction = await sendToTab(browser.worker, tabId, extractRequest())
        outlined.set(name, { extraction, page, panel, rows: await readMovementRows(panel), tabId })
      } catch (error) {
        spendStopped ||= error instanceof UsageLimitError
        throw error
      }
    })
  }, 900_000)

  afterAll(async () => {
    console.log(`scroll: ${modelRequestCount(browser)} model requests`)
    await browser.close()
    await server.stop()
  })

  test.each(FIXTURES)(
    "%s: clicking the first, a middle and the last outline row shows its first block",
    async (name) => {
      const entry = fixture(name)
      await entry.panel.bringToFront()
      await inSequence(probeRows(entry.rows), async (row) => {
        await scrollAway(entry, row.start)
        await clickAndLand(
          entry,
          headingOf(entry.panel, row.start),
          row.start,
          `${name} row ${row.start}`
        )
      })
    },
    60_000
  )

  test.each(FIXTURES)(
    "%s: clicking a point shows its first block, on its text or past it",
    async (name) => {
      const entry = fixture(name)
      const { panel } = entry
      await panel.bringToFront()
      const row = entry.rows[Math.floor(entry.rows.length / 2)]
      if (row === undefined) {
        throw new Error(`${name} has no middle section`)
      }
      await openSection(panel, row.start)
      const points = sectionAt(panel, row.start).locator('[data-osz-row="compact"]')

      // The last point by its text, the first by the empty width past its text: the whole row is
      // the link.
      const last = points.last()
      const lastStart = Number(await last.getAttribute("data-osz-start"))
      await scrollAway(entry, lastStart)
      await clickAndLand(
        entry,
        last.locator('[data-osz-part="text"]'),
        lastStart,
        `${name} point at ${lastStart}`
      )
      const first = points.first()
      const firstStart = Number(await first.getAttribute("data-osz-start"))
      await scrollAway(entry, firstStart)
      await clickAndLand(
        entry,
        first,
        firstStart,
        `${name} point at ${firstStart}, clicked past its text`,
        true
      )

      // Closed again for the tests that follow.
      await closeSection(panel, row.start)
    },
    240_000
  )

  test.each(FIXTURES)(
    "%s: a click still lands after the reader scrolled the page by hand",
    async (name) => {
      const entry = fixture(name)
      const [first, middle] = probeRows(entry.rows)
      if (first === undefined || middle === undefined) {
        throw new Error(`${name} has too few movements`)
      }
      await entry.page.bringToFront()
      const viewport = entry.page.viewportSize()
      await entry.page.mouse.move((viewport?.width ?? 1280) / 2, (viewport?.height ?? 720) / 2)
      await entry.page.mouse.wheel(0, 2500)
      await until(
        () => entry.page.evaluate(() => (document.scrollingElement?.scrollTop ?? 0) > 0),
        Date.now() + 5000
      )
      await entry.panel.bringToFront()
      const target = middle.start === first.start ? first : middle
      if (await landed(entry, target.start)) {
        await scrollAway(entry, target.start)
      }
      await clickAndLand(
        entry,
        headingOf(entry.panel, target.start),
        target.start,
        `${name} after a manual scroll`
      )
    },
    60_000
  )

  test.each(FIXTURES)(
    "%s: a reopened panel shows the cached outline, with no model request, and clicks land",
    async (name) => {
      const entry = fixture(name)
      await entry.panel.close()
      const before = modelRequestCount(browser)
      const panel = await openPanel(browser, entry.tabId)
      entry.panel = panel
      await waitForStatus(panel, ["ready"])
      expect(await panel.getAttribute("main", "data-osz-cache")).toBe("hit")
      expect(await readMovementRows(panel)).toEqual([...entry.rows])
      await inSequence(probeRows(entry.rows), async (row) => {
        await scrollAway(entry, row.start)
        await clickAndLand(
          entry,
          headingOf(panel, row.start),
          row.start,
          `${name} reopened row ${row.start}`
        )
      })
      expect(modelRequestCount(browser)).toBe(before)
    },
    60_000
  )
})
