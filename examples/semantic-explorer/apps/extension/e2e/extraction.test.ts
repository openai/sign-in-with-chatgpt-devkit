import { readFile } from "node:fs/promises"
import path from "node:path"

import type { Block } from "@semantic-explorer/outline/block"
import type { Page } from "playwright"
/**
 * Drives the built content script in real Chromium against the saved fixtures: what it extracts,
 * how fast, and whether scrolling to a block puts that block on screen.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { ExtractResponse } from "../src/messages"
import { extractRequest, pingRequest, scrollSyncRequest, scrollToRequest } from "../src/messages"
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
import type { FixtureServer } from "./fixture-server"
import { FIXTURES_DIR, startFixtureServer } from "./fixture-server"

const FIXTURES = ["essay", "wikipedia", "docs", "legacy", "links"] as const
type FixtureName = (typeof FIXTURES)[number]

type OpenFixture = {
  readonly page: Page
  readonly tabId: number
  readonly extraction: ExtractResponse
}

let server: FixtureServer
let browser: ExtensionBrowser
const open = new Map<FixtureName, OpenFixture>()

const fixture = (name: FixtureName): OpenFixture => {
  const opened = open.get(name)
  if (opened === undefined) {
    throw new Error(`${name} was not opened`)
  }
  return opened
}

const extract = (name: FixtureName): Promise<ExtractResponse> =>
  sendToTab(browser.worker, fixture(name).tabId, extractRequest())

const blockTexts = (blocks: readonly Block[]): string =>
  blocks.map((block) => block.text).join("\n")

beforeAll(async () => {
  server = await startFixtureServer()
  browser = await launchExtension({ allowedOrigins: [new URL(server.baseURL).origin] })
  await inSequence(FIXTURES, async (name) => {
    const page = await browser.context.newPage()
    await page.goto(new URL(`${name}.html`, server.baseURL).href)
    const tabId = await tabIdOf(browser.worker, page)
    await injectContentScript(browser.worker, tabId)
    const extraction = await sendToTab(browser.worker, tabId, extractRequest())
    open.set(name, { extraction, page, tabId })
  })
}, 60_000)

afterAll(async () => {
  await browser.close()
  await server.stop()
})

describe("extraction", () => {
  test.each(FIXTURES)("%s yields contiguous, non-empty, non-repeating blocks", (name) => {
    const { blocks, fingerprint, url } = fixture(name).extraction
    console.log(`${name}: ${blocks.length} blocks`)
    expect(blocks.length).toBeGreaterThanOrEqual(10)
    expect(blocks.map((block) => block.index)).toEqual(blocks.map((_, position) => position + 1))
    for (const [position, block] of blocks.entries()) {
      expect(block.text.trim()).not.toBe("")
      expect(block.text).not.toBe(blocks[position - 1]?.text ?? "")
      if (block.kind === "heading") {
        expect(block.level).toBeGreaterThanOrEqual(1)
        expect(block.level).toBeLessThanOrEqual(7)
      } else {
        expect(block.level).toBe(0)
      }
    }
    expect(fingerprint).not.toBe("")
    expect(url.endsWith(`/${name}.html`)).toBe(true)
  })

  test("wikipedia keeps the article and drops the sidebar, language list and footer", async () => {
    const { blocks, lang, title } = fixture("wikipedia").extraction
    expect(lang).toBe("en")
    expect(title).toContain("Climate change")
    const [first] = blocks
    expect(first?.kind === "heading" ? first.text : "").toBe("Climate change")

    const saved = await readFile(path.join(FIXTURES_DIR, "wikipedia.html"), "utf-8")
    const text = blockTexts(blocks)
    const chrome = [
      // Main menu and page tools.
      "Random article",
      "Special pages",
      "Permanent link",
      "Cite this page",
      // Language list.
      "Afrikaans",
      "Norsk bokmål",
      "Tiếng Việt",
      // Footer and category links.
      "This page was last edited on",
      "Privacy policy",
      "Code of Conduct",
      "Text is available under the",
      "Hidden categories",
      // Tagline that only screen and print styles reveal.
      "From Wikipedia, the free encyclopedia",
    ]
    for (const phrase of chrome) {
      expect(saved).toContain(phrase)
      expect(text).not.toContain(phrase)
    }
    expect(text).toContain("Earth's average surface air temperature has increased")
  })

  test("wikipedia section headings keep their levels", () => {
    const headings = fixture("wikipedia").extraction.blocks.flatMap((block) =>
      block.kind === "heading" ? [[block.level, block.text] as const] : []
    )
    expect(headings).toContainEqual([2, "Causes of recent global temperature rise"])
    expect(headings).toContainEqual([3, "Greenhouse gases"])
    expect(headings).toContainEqual([4, "Aerosols and clouds"])
    expect(headings).toContainEqual([2, "History"])
    for (const [position, [level]] of headings.entries()) {
      // A heading never skips a level below the one before it.
      expect(level).toBeLessThanOrEqual((headings[position - 1]?.[0] ?? 0) + 1)
    }
  })

  test("docs keep headings and code blocks, not the sidebar, outline or pager", () => {
    const { blocks } = fixture("docs").extraction
    expect(blocks[0]).toMatchObject({ kind: "heading", level: 1, text: "Features" })
    expect(blocks).toContainEqual(
      expect.objectContaining({ kind: "heading", level: 2, text: "Hot Module Replacement" })
    )
    expect(blocks).toContainEqual(
      expect.objectContaining({ kind: "code", text: "import { someMethod } from 'my-dep'" })
    )
    expect(blocks.filter((block) => block.kind === "code").length).toBeGreaterThan(10)
    expect(blocks.filter((block) => block.kind === "list-item").length).toBeGreaterThan(5)
    const text = blockTexts(blocks)
    for (const phrase of ["Getting Started", "Philosophy", "On this page", "Previous page"]) {
      expect(text).not.toContain(phrase)
    }
  })

  test("docs code blocks keep their line breaks and indentation", () => {
    const code = fixture("docs").extraction.blocks.flatMap((block) =>
      block.kind === "code" ? [block.text] : []
    )
    expect(code).toContain("import type { T } from 'only/types'\nexport type { T }")
    expect(code).toContainEqual(expect.stringContaining('{\n  "compilerOptions": {\n    "types"'))
    for (const text of code) {
      expect(text).toBe(text.trim())
      expect(text.split("\n").every((line) => line === line.trimEnd())).toBe(true)
    }
  })

  test("essay drops the Project Gutenberg header and license footer", () => {
    const { blocks } = fixture("essay").extraction
    expect(blocks[0]).toMatchObject({ kind: "heading", text: "ON THE DECAY OF THE ART OF LYING" })
    const text = blockTexts(blocks)
    for (const phrase of ["Release date", "Most recently updated", "START: FULL LICENSE"]) {
      expect(text).not.toContain(phrase)
    }
  })

  test("legacy splits <br><br> text into one block per paragraph", () => {
    const { blocks } = fixture("legacy").extraction
    // 15 paragraphs, plus the title image's alt text, the date line and the two-line epigraph in
    // its nested table.
    expect(blocks.length).toBe(19)
    expect(blocks[0]?.text).toBe("The Lighthouse Keeper's Ledger")
    expect(blocks[3]?.text).toBe("- A saying among keepers")
    expect(blocks.some((block) => block.text.startsWith("The ledger came to me"))).toBe(true)
    expect(blocks.at(-1)?.text.startsWith("If there is a lesson in the book")).toBe(true)
    expect(Math.max(...blocks.map((block) => block.text.length))).toBeLessThan(700)
    const text = blockTexts(blocks)
    for (const phrase of ["Sign the Guestbook", "Coastal Webring", "Copyright 2026"]) {
      expect(text).not.toContain(phrase)
    }
  })

  test("links keeps one block per linked title, in page order", () => {
    const { blocks } = fixture("links").extraction
    const subjects = ["Tide Tables", "Lamp Oil", "Fog Signals", "Winter Stores", "Tern Arrivals"]
    const rest = ["Salt Damage", "Relief Keepers", "Supply Boats", "Brass Polish", "Night Watches"]
    const last = ["Storm Glass", "Ledger Margins", "Rowing Out", "Fiddle Practice", "Ruled Pages"]
    const forms = ["On", "Notes on", "A Short History of", "What I Learned from"]
    const titles = forms.flatMap((form) =>
      [...subjects, ...rest, ...last].map((subject) => `${form} ${subject}`)
    )
    const texts = blocks.map((block) => block.text)
    // Each title is a block of its own, after the one before it. The 30 titles in table rows and
    // the 30 separated by single <br>s both split.
    let previous = -1
    for (const title of titles) {
      const position = texts.indexOf(title, previous + 1)
      expect({ position: position > previous, title }).toEqual({ position: true, title })
      previous = position
    }
    // The titles, the intro line and the "Older letters" label; no nav or copyright.
    expect(blocks.length).toBe(62)
    expect(blockTexts(blocks)).not.toContain("Copyright 2026")
  })

  test("extraction of the long fixture has a median of at most 30 ms", async () => {
    const runs: number[] = []
    await inSequence(
      Array.from({ length: 7 }, (_, run) => run),
      async () => {
        const { durationMs } = await extract("wikipedia")
        runs.push(durationMs)
      }
    )
    const sorted = runs.toSorted((left, right) => left - right)
    const median = sorted[3] ?? Number.POSITIVE_INFINITY
    console.log(
      `wikipedia extraction ms: ${runs.map((ms) => ms.toFixed(1)).join(", ")}; median ${median.toFixed(1)}`
    )
    expect(median).toBeLessThanOrEqual(30)
    await inSequence(["essay", "docs", "legacy", "links"] as const, async (name) => {
      const { durationMs } = await extract(name)
      console.log(`${name} extraction ms: ${durationMs.toFixed(1)}`)
    })
  })
})

const expectOnScreen = async (name: FixtureName, index: number): Promise<void> => {
  const { page, tabId, extraction } = fixture(name)
  const block = extraction.blocks[index - 1]
  if (block === undefined) {
    throw new Error(`${name} has no block ${index}`)
  }
  const reply = await sendToTab(
    browser.worker,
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
}

const probeIndices = (name: FixtureName): readonly number[] => {
  const count = fixture(name).extraction.blocks.length
  return [1, Math.ceil(count / 2), count]
}

describe("scroll to block", () => {
  test.each(FIXTURES)(
    "%s: first, middle and last block land on screen",
    async (name) => {
      await fixture(name).page.bringToFront()
      await inSequence(probeIndices(name), (index) => expectOnScreen(name, index))
    },
    60_000
  )

  test.each(FIXTURES)(
    "%s: still lands after the reader scrolled elsewhere",
    async (name) => {
      const { page } = fixture(name)
      await page.bringToFront()
      await inSequence(probeIndices(name).toReversed(), async (index) => {
        await page.evaluate(() => {
          const scroller = document.scrollingElement ?? document.documentElement
          scroller.scrollTop = scroller.scrollHeight * 0.37
        })
        await expectOnScreen(name, index)
      })
    },
    60_000
  )

  test("jumps without smooth scrolling when the reader prefers reduced motion", async () => {
    const { page, tabId, extraction } = fixture("wikipedia")
    await page.bringToFront()
    await page.emulateMedia({ reducedMotion: "reduce" })
    await page.evaluate(() => window.scrollTo(0, 0))
    const started = performance.now()
    const last = extraction.blocks.length
    const reply = await sendToTab(
      browser.worker,
      tabId,
      scrollToRequest(last, last, extraction.fingerprint)
    )
    const elapsed = performance.now() - started
    await page.emulateMedia({ reducedMotion: null })
    expect(reply.ok).toBe(true)
    // A smooth scroll over the whole article takes over a second; an instant one is a round trip.
    expect(elapsed).toBeLessThan(400)
  })

  test("refuses a stale fingerprint and an out-of-range index", async () => {
    const { tabId, extraction } = fixture("legacy")
    expect(await sendToTab(browser.worker, tabId, scrollToRequest(1, 1, "stale"))).toEqual({
      ok: false,
      reason: "stale",
    })
    const past = extraction.blocks.length + 1
    expect(
      await sendToTab(browser.worker, tabId, scrollToRequest(past, past, extraction.fingerprint))
    ).toEqual({ ok: false, reason: "out-of-range" })
  })

  test("a second injection keeps the listener and the index map", async () => {
    const { page, tabId, extraction } = fixture("docs")
    await page.bringToFront()
    const before = await sendToTab(browser.worker, tabId, pingRequest())
    await injectContentScript(browser.worker, tabId)
    expect(await sendToTab(browser.worker, tabId, pingRequest())).toEqual(before)
    // Targets from the first extraction still resolve, before any new extraction.
    await expectOnScreen("docs", Math.ceil(extraction.blocks.length / 3))
    const again = await extract("docs")
    expect(again.fingerprint).toBe(extraction.fingerprint)
    expect(again.blocks).toEqual(extraction.blocks)
    await expectOnScreen("docs", extraction.blocks.length)
  }, 30_000)
})

// Resolves with the first viewport-block event whose index is within [low, high], or undefined
// after `timeoutMs`. Runs in the service worker, which hears every content script event.
const waitForViewportBlock = (
  low: number,
  high: number,
  timeoutMs = 5000
): Promise<number | undefined> =>
  browser.worker.evaluate(
    async ([from, to, timeout]) => {
      const { promise, resolve } = Promise.withResolvers<number | undefined>()
      const listener = (message: { readonly type?: string; readonly index?: number }): void => {
        const { index, type } = message
        if (
          type === "content/viewport-block" &&
          index !== undefined &&
          index >= from &&
          index <= to
        ) {
          resolve(index)
        }
      }
      chrome.runtime.onMessage.addListener(listener)
      const timer = setTimeout(() => resolve(undefined), timeout)
      const index = await promise
      clearTimeout(timer)
      chrome.runtime.onMessage.removeListener(listener)
      return index
    },
    [low, high, timeoutMs] as const
  )

describe("inner scroll container", () => {
  test("extracts the same blocks at any scroll offset and scrolls the body", async () => {
    const page = await browser.context.newPage()
    // A query string keeps this tab's URL distinct from the essay tab opened in beforeAll.
    await page.goto(new URL("essay.html?inner-scroll", server.baseURL).href)
    await page.addStyleTag({
      content: "html { overflow: hidden; height: 100%; } body { overflow: auto; height: 100%; }",
    })
    const tabId = await tabIdOf(browser.worker, page)
    await injectContentScript(browser.worker, tabId)
    const atTop = await sendToTab(browser.worker, tabId, extractRequest())
    await page.evaluate(() => {
      document.body.scrollTop = document.body.scrollHeight / 2
    })
    const scrolled = await sendToTab(browser.worker, tabId, extractRequest())
    expect(scrolled.blocks).toEqual(atTop.blocks)

    const middle = Math.ceil(atTop.blocks.length / 2)
    const block = atTop.blocks[middle - 1]
    if (block === undefined) {
      throw new Error("essay has no middle block")
    }
    await page.evaluate(() => {
      document.body.scrollTop = 0
    })
    const reply = await sendToTab(
      browser.worker,
      tabId,
      scrollToRequest(middle, middle, scrolled.fingerprint)
    )
    expect(reply.ok).toBe(true)
    const scrollTops = await page.evaluate(() => [window.scrollY, document.body.scrollTop])
    expect(scrollTops[0]).toBe(0)
    expect(scrollTops[1]).toBeGreaterThan(0)
    const sighting = await sightBlock(page, sightableBlock(atTop.blocks, middle))
    expect(sighting.tops.some((top) => top >= 0 && top <= sighting.viewportHeight / 2)).toBe(true)
    await page.close()
  }, 30_000)
})

describe("scroll sync", () => {
  test("reports the block at the top of the viewport as the page scrolls", async () => {
    const { page, tabId, extraction } = fixture("wikipedia")
    await page.bringToFront()
    const target = Math.ceil(extraction.blocks.length / 4)
    expect(await sendToTab(browser.worker, tabId, scrollSyncRequest(true))).toEqual({
      enabled: true,
    })
    const landed = waitForViewportBlock(target - 1, target + 1)
    await sendToTab(browser.worker, tabId, scrollToRequest(target, target, extraction.fingerprint))
    expect(Number.isFinite(await landed)).toBe(true)

    const further = waitForViewportBlock(target + 2, extraction.blocks.length)
    await page.mouse.move(640, 360)
    await page.mouse.wheel(0, 3000)
    expect(Number.isFinite(await further)).toBe(true)

    expect(await sendToTab(browser.worker, tabId, scrollSyncRequest(false))).toEqual({
      enabled: false,
    })
    const silent = waitForViewportBlock(1, extraction.blocks.length, 1000)
    await page.mouse.wheel(0, -3000)
    expect(await silent).toBeUndefined()
  }, 30_000)
})

test("fixture pages request nothing but themselves", () => {
  const documents = new Set(FIXTURES.map((name) => new URL(`${name}.html`, server.baseURL).href))
  const stray = browser.requests.filter((url) => {
    const { origin, pathname } = new URL(url)
    return !documents.has(origin + pathname)
  })
  expect(stray).toEqual([])
})
