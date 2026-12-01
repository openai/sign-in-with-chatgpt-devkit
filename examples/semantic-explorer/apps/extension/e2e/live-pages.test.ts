/**
 * Runs the content script against live pages on paulgraham.com, whose hand-written markup the
 * offline fixtures imitate. Needs the network, so it is skipped unless OSZ_LIVE=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { verifyOutline } from "@semantic-explorer/outline/verify"
import type { Page } from "playwright"

import type { ExtractResponse } from "../src/messages"
import { extractRequest, scrollToRequest } from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import {
  hasLanded,
  injectContentScript,
  inSequence,
  launchExtension,
  sendToTab,
  sightBlock,
  sightableBlock,
  tabIdOf,
} from "./browser"
import { loadLiveCredentials } from "./live-credentials"
import type { Mark, MovementRow } from "./panel"
import {
  findMark,
  isNumber,
  markEpoch,
  modelRequestCount,
  openTab,
  outlineFromToolbar,
  readMarks,
  readMovementRows,
  signInLive,
  toMovements,
  until,
  useTestSpeed,
} from "./panel"

const PAGES = {
  articles: "https://www.paulgraham.com/articles.html",
  taste: "https://www.paulgraham.com/taste.html",
} as const
type PageName = keyof typeof PAGES
const NAMES = ["articles", "taste"] as const satisfies readonly PageName[]

type OpenPage = {
  readonly page: Page
  readonly tabId: number
  readonly extraction: ExtractResponse
}

let browser: ExtensionBrowser | undefined
const open = new Map<PageName, OpenPage>()

const opened = (name: PageName): OpenPage => {
  const entry = open.get(name)
  if (entry === undefined) {
    throw new Error(`${name} was not opened`)
  }
  return entry
}

describe.skipIf(process.env.OSZ_LIVE !== "1")("live paulgraham.com", () => {
  beforeAll(async () => {
    const live = await launchExtension()
    browser = live
    await inSequence(NAMES, async (name) => {
      const page = await live.context.newPage()
      // The store's tracking scripts can hold the load event for a long time; the essay is static.
      await page.goto(PAGES[name], { waitUntil: "domcontentloaded" })
      const tabId = await tabIdOf(live.worker, page)
      await injectContentScript(live.worker, tabId)
      const runs: number[] = []
      let extraction = await sendToTab(live.worker, tabId, extractRequest())
      await inSequence([1, 2, 3, 4, 5], async () => {
        extraction = await sendToTab(live.worker, tabId, extractRequest())
        runs.push(extraction.durationMs)
      })
      console.log(
        `${name}: ${extraction.blocks.length} blocks; extraction ms ${runs.map((ms) => ms.toFixed(1)).join(", ")}`
      )
      for (const block of extraction.blocks.slice(0, 5)) {
        console.log(`  ${block.index} ${block.kind}: ${block.text.slice(0, 90)}`)
      }
      open.set(name, { extraction, page, tabId })
    })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
  })

  test("articles.html keeps the essay index, one title per block, in page order", () => {
    const { blocks } = opened("articles").extraction
    expect(blocks.length).toBeGreaterThanOrEqual(150)
    const texts = blocks.map((block) => block.text)
    // Newest first, as the page lists them.
    const titles = [
      "Superlinear Returns",
      "How to Do Great Work",
      "Do Things that Don't Scale",
      "How to Start a Startup",
      "Hackers and Painters",
      "Why Nerds are Unpopular",
      "Taste for Makers",
      "Beating the Averages",
    ]
    const positions = titles.map((title) => texts.indexOf(title))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect(positions).toEqual(positions.toSorted((left, right) => left - right))
  })

  test("taste.html yields the title, then one block per paragraph", () => {
    const { blocks } = opened("taste").extraction
    // The essay has about 80 paragraphs, an epigraph of three quotes and a few notes.
    expect(blocks.length).toBeGreaterThanOrEqual(70)
    expect(blocks.length).toBeLessThanOrEqual(110)
    expect(blocks[0]?.text).toBe("Taste for Makers")
    const opening = blocks.findIndex((block) =>
      block.text.startsWith("I was talking recently to a friend who teaches at MIT.")
    )
    expect(opening).toBeGreaterThan(0)
    expect(opening).toBeLessThan(10)
    expect(Math.max(...blocks.map((block) => block.text.length))).toBeLessThan(2000)
  })

  test.each(NAMES)(
    "%s: scroll-to lands for the first, a middle and the last block",
    async (name) => {
      const live = browser
      if (live === undefined) {
        throw new Error("browser was not launched")
      }
      const { page, tabId, extraction } = opened(name)
      await page.bringToFront()
      const count = extraction.blocks.length
      await inSequence([1, Math.ceil(count / 2), count], async (index) => {
        const block = extraction.blocks[index - 1]
        if (block === undefined) {
          throw new Error(`${name} has no block ${index}`)
        }
        const reply = await sendToTab(
          live.worker,
          tabId,
          scrollToRequest(index, index, extraction.fingerprint)
        )
        expect(reply.ok).toBe(true)
        const label = `${name} block ${index}: ${block.text.slice(0, 60)}`
        const shown = sightableBlock(extraction.blocks, index)
        expect({ label, landed: hasLanded(await sightBlock(page, shown)) }).toEqual({
          label,
          landed: true,
        })
      })
    },
    60_000
  )
})

const OUTLINE_RULES = new Set([
  "cover-start",
  "cover-gap",
  "cover-overlap",
  "cover-end",
  "range-backwards",
  "empty-heading",
  "gist-too-long",
])

const credentials = process.env.OSZ_LIVE === "1" ? await loadLiveCredentials() : null
if (process.env.OSZ_LIVE === "1" && credentials === null) {
  console.log(
    "live-pages: skipping the panel tests. No usable ChatGPT sign-in was found; run `bun e2e/sign-in.ts` from apps/extension to create one."
  )
}

const clickedAtOf = (marks: readonly Mark[]): number => {
  const clicked = findMark(marks, "osz:run-start")?.detail.clickedAt
  return isNumber(clicked) ? clicked : markEpoch(marks, "osz:run-start")
}

const sinceClick = (marks: readonly Mark[], clickedAt: number, name: string): number => {
  const at = findMark(marks, name)?.detail.at
  return isNumber(at) ? Math.round(at - clickedAt) : Number.NaN
}

type Outlined = OpenPage & { readonly panel: Page; readonly rows: readonly MovementRow[] }

describe.skipIf(credentials === null)("live paulgraham.com through the panel", () => {
  let session: ExtensionBrowser | undefined
  const outlined = new Map<PageName, Outlined>()

  const outlinedPage = (name: PageName): Outlined => {
    const entry = outlined.get(name)
    if (entry === undefined) {
      throw new Error(`${name} was not outlined`)
    }
    return entry
  }

  beforeAll(async () => {
    const live = await launchExtension()
    session = live
    if (!(await signInLive(live))) {
      throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
    }
    const speed = await useTestSpeed(live)
    console.log(`live-pages: running on the ${speed === "" ? "default" : `"${speed}"`} speed tier`)
  }, 60_000)

  afterAll(async () => {
    if (session !== undefined) {
      console.log(`live-pages: ${modelRequestCount(session)} model requests`)
      await session.close()
    }
  })

  test.each(NAMES)(
    "%s: the panel's outline covers every block once, with headings and short gists",
    async (name) => {
      const live = session
      if (live === undefined) {
        throw new Error("browser was not launched")
      }
      const { page, tabId } = await openTab(live, PAGES[name])
      const panel = await outlineFromToolbar(live, tabId)
      const extraction = await sendToTab(live.worker, tabId, extractRequest())
      const rows = await readMovementRows(panel)
      expect(rows.length).toBeGreaterThanOrEqual(2)
      const violations = verifyOutline(toMovements(rows), {
        end: extraction.blocks.length,
        start: 1,
      }).filter((violation) => OUTLINE_RULES.has(violation.rule))
      expect(violations).toEqual([])
      for (const row of rows) {
        expect(row.gist.trim()).not.toBe("")
      }
      // Every gist has finished, on a two-phase page too, where each gist is its own request.
      const gistStatuses = await panel.$$eval('[data-osz-row="movement"]', (items) =>
        items.map((item) => item.dataset.oszGistStatus ?? "")
      )
      expect(gistStatuses.every((status) => status === "done")).toBe(true)
      // The renderer escapes block lines that start like markup ("- Thomas Kuhn" on taste.html)
      // with a backslash; none of that may leak into what the reader sees.
      for (const row of rows) {
        console.log(`  [${row.start}-${row.end}] ${row.heading} | ${row.gist}`)
        expect(`${row.heading} ${row.gist}`).not.toContain("\\")
      }
      const peak = Number(await panel.getAttribute("main", "data-osz-max-in-flight"))
      expect(peak).toBeLessThanOrEqual(8)
      const marks = await readMarks(panel)
      const clickedAt = clickedAtOf(marks)
      const windows = findMark(marks, "osz:headings-complete")?.detail.windows
      console.log(
        `live-pages: ${name} timeline (ms after the click): first row ` +
          `${sinceClick(marks, clickedAt, "osz:first-row-painted")}, every heading ` +
          `${sinceClick(marks, clickedAt, "osz:headings-complete")}, complete ` +
          `${sinceClick(marks, clickedAt, "osz:outline-complete")}; ${String(windows)} windows, ` +
          `at most ${peak} requests in flight`
      )
      if (name === "taste") {
        // A long unheaded essay is outlined in two phases: one structure call, then a gist request
        // per movement, several in flight at once, and every heading well before every gist.
        expect(peak).toBeGreaterThan(1)
        expect(markEpoch(marks, "osz:headings-complete")).toBeLessThan(
          markEpoch(marks, "osz:outline-complete")
        )
      }
      console.log(
        `live-pages: ${name}, ${extraction.blocks.length} blocks, ${rows.length} movements; ` +
          "marks in ms after the run started:"
      )
      for (const mark of marks) {
        const { at } = mark.detail
        console.log(
          `  ${(isNumber(at) ? Math.round(at - clickedAt) : Number.NaN).toString().padStart(6)}  ` +
            `${mark.name}  ${JSON.stringify({ ...mark.detail, at: undefined })}`
        )
      }
      outlined.set(name, { extraction, page, panel, rows, tabId })
    },
    300_000
  )

  test.each(NAMES)(
    "%s: clicking the first, a middle and the last row shows its first block",
    async (name) => {
      const entry = outlinedPage(name)
      await entry.panel.bringToFront()
      const middle = entry.rows[Math.floor(entry.rows.length / 2)]
      const probes = [entry.rows[0], middle, entry.rows.at(-1)].filter(
        (row): row is MovementRow => row !== undefined
      )
      await inSequence(probes, async (row) => {
        const block = entry.extraction.blocks[row.start - 1]
        if (block === undefined) {
          throw new Error(`${name} has no block ${row.start}`)
        }
        await entry.page.evaluate(
          (early) => {
            const scroller = document.scrollingElement ?? document.documentElement
            scroller.scrollTop = early ? scroller.scrollHeight : 0
          },
          row.start <= entry.extraction.blocks.length / 2
        )
        await entry.panel
          .locator(
            `[data-osz-row="movement"][data-osz-start="${row.start}"] [data-osz-part="heading"]`
          )
          .click()
        const label = `${name} row ${row.start}: ${block.text.slice(0, 50)}`
        await until(
          async () =>
            hasLanded(
              await sightBlock(entry.page, sightableBlock(entry.extraction.blocks, row.start))
            ),
          Date.now() + 10_000
        ).catch(() => {
          expect({ label, landed: false }).toEqual({ label, landed: true })
        })
      })
    },
    60_000
  )
})
