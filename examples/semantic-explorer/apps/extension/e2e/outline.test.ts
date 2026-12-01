/**
 * R4 with a live ChatGPT sign-in, on the essay, Wikipedia and docs fixtures: the sections the panel
 * shows are a valid cover of the page's blocks with headings and short gists, and an opened
 * section's points are terse (at most 20 words each) with whole-block ranges inside the section
 * that never go backwards.
 *
 * Spends the plan's allowance: one outline per fixture, and the points of two sections per
 * fixture (the first and the last; each opened section is one request). Skipped when there is no
 * sign-in to use; stops at the first usage-limit error.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { Movement } from "@semantic-explorer/outline/movement"
import { verifyCompact, verifyOutline } from "@semantic-explorer/outline/verify"
import type { CompactRendition } from "@semantic-explorer/outline/verify"
import type { Page } from "playwright"

import type { ExtractResponse } from "../src/messages"
import { extractRequest } from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import { inSequence, launchExtension, sendToTab } from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"
import { loadLiveCredentials } from "./live-credentials"
import type { MovementRow } from "./panel"
import {
  UsageLimitError,
  modelRequestCount,
  openTab,
  outlineFromToolbar,
  openSection,
  readMovementRows,
  signInLive,
  toMovements,
  findMark,
  isNumber,
  readMarks,
  useTestSpeed,
} from "./panel"

const FIXTURES = ["essay", "wikipedia", "docs"] as const
type FixtureName = (typeof FIXTURES)[number]

/** The outline rules R4 states; the package checks a few more that R4 leaves out. */
const OUTLINE_RULES = new Set([
  "cover-start",
  "cover-gap",
  "cover-overlap",
  "cover-end",
  "range-backwards",
  "empty-heading",
  "gist-too-long",
])

const POINTS_TIMEOUT_MS = 400_000

type Outlined = {
  readonly panel: Page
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
    "outline: skipping. No usable ChatGPT sign-in was found; run `bun e2e/sign-in.ts` from apps/extension to create one."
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

const outlinedFixture = (name: FixtureName): Outlined => {
  const entry = outlined.get(name)
  if (entry === undefined) {
    throw new Error(`${name} was not outlined`)
  }
  return entry
}

describe.skipIf(live === null)("outline (live)", () => {
  beforeAll(async () => {
    server = startFixtureServer()
    browser = await launchExtension()
    if (!(await signInLive(browser))) {
      throw new Error("The ChatGPT sign-in disappeared between loading the test and running it")
    }
    const speed = await useTestSpeed(browser)
    console.log(`outline: running on the ${speed === "" ? "default" : `"${speed}"`} speed tier`)
  }, 60_000)

  afterAll(async () => {
    console.log(`outline: ${modelRequestCount(browser)} model requests`)
    await browser.close()
    await server.stop()
  })

  test.each(FIXTURES)(
    "%s: the outline covers every block once, with headings and short gists",
    async (name) => {
      await spending(async () => {
        const { tabId } = await openTab(browser, new URL(`${name}.html`, server.baseURL).href)
        const panel = await outlineFromToolbar(browser, tabId)
        const extraction = await sendToTab(browser.worker, tabId, extractRequest())
        expect(await panel.getAttribute("main", "data-osz-fingerprint")).toBe(
          extraction.fingerprint
        )
        const rows = await readMovementRows(panel)
        console.log(
          `outline: ${name} has ${rows.length} movements over ${extraction.blocks.length} blocks`
        )
        expect(rows.length).toBeGreaterThanOrEqual(2)
        const violations = verifyOutline(toMovements(rows), {
          end: extraction.blocks.length,
          start: 1,
        }).filter((violation) => OUTLINE_RULES.has(violation.rule))
        expect(violations).toEqual([])
        for (const row of rows) {
          expect(row.gist.trim()).not.toBe("")
        }
        const marks = await readMarks(panel)
        const clicked = findMark(marks, "osz:run-start")?.detail.clickedAt
        const since = (mark: string): string => {
          const at = findMark(marks, mark)?.detail.at
          return isNumber(at) && isNumber(clicked) ? `${Math.round(at - clicked)} ms` : "?"
        }
        console.log(
          `outline: ${name} first row ${since("osz:first-row-painted")}, every heading ` +
            `${since("osz:headings-complete")}, complete ${since("osz:outline-painted")} after the click`
        )
        outlined.set(name, { extraction, panel, rows })
      })
    },
    300_000
  )

  test.each(FIXTURES)(
    "%s: an opened section's points are terse and ranged inside the section",
    async (name) => {
      await spending(async () => {
        const { panel, rows } = outlinedFixture(name)
        await panel.bringToFront()
        // Sections open one at a time; the first and the last bound the cost and cover both
        // ends of the page.
        const movements = toMovements(rows)
        const probed = [movements[0], movements.at(-1)].filter(
          (movement, position, all): movement is Movement =>
            movement !== undefined && all.indexOf(movement) === position
        )
        const renditions: CompactRendition[] = []
        await inSequence(probed, async (movement) => {
          const zoomedAt = Date.now()
          const points = await openSection(panel, movement.range.start)
          const sectionMarks = await readMarks(panel)
          const painted = sectionMarks.filter((mark) => mark.name === "osz:compact-first-painted")
          const firstPoint = painted.at(-1)?.detail.at
          console.log(
            `outline: ${name} section ${movement.range.start}: first point ` +
              `${isNumber(firstPoint) ? Math.round(firstPoint - zoomedAt) : "?"} ms after the click, ` +
              `${points.length} points`
          )
          renditions.push({
            movement,
            paragraphs: points.map((point) => ({
              range: { end: point.end, start: point.start },
              text: point.text,
            })),
          })
        })
        // Every rule applies: points, word limit, whole-block ranges inside the movement, order.
        expect(verifyCompact(renditions)).toEqual([])
        const points = renditions.flatMap((rendition) => rendition.paragraphs)
        console.log(
          `outline: ${name} has ${points.length} points over ${renditions.length} opened sections`
        )

        const peak = Number(await panel.getAttribute("main", "data-osz-max-in-flight"))
        console.log(`outline: ${name} had at most ${peak} model requests in flight`)
        expect(peak).toBeLessThanOrEqual(8)
        if (name === "wikipedia") {
          expect(peak).toBeGreaterThan(1)
        }
      })
    },
    POINTS_TIMEOUT_MS
  )
})
