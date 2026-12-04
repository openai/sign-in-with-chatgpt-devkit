import type { Block } from "@semantic-explorer/outline/block"
import type { JSHandle, Page } from "playwright"
/**
 * Drives inline view in the built content script with scripted snapshots: what it puts in the page,
 * that the page comes back exactly, that extraction never sees it, and the intents it sends. No
 * model is called; the panel's part is played by the test.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest"

import type {
  ContentEvent,
  ExtractResponse,
  InlineExplore,
  InlineIntentEvent,
  InlineSection,
  InlineSnapshot,
} from "../src/messages"
import {
  INLINE_PORT,
  extractRequest,
  imageRequest,
  inlineOffRequest,
  inlineRequest,
  isContentEvent,
  scrollSyncRequest,
  scrollToRequest,
} from "../src/messages"
import type { ExtensionBrowser } from "./browser"
import {
  hasLanded,
  inSequence,
  injectContentScript,
  launchExtension,
  sendToTab,
  sightBlock,
  tabIdOf,
} from "./browser"
import type { FixtureServer } from "./fixture-server"
import { startFixtureServer } from "./fixture-server"

const FIXTURES = ["essay", "wikipedia", "docs", "legacy", "inline/tides"] as const
type Fixture =
  | (typeof FIXTURES)[number]
  | "inline/linked"
  | "inline/shadowed"
  | "inline/runs"
  | "edge/images"
  | "inline/first-child"
  | "inline/pane"

type Opened = { readonly page: Page; readonly tabId: number; readonly extraction: ExtractResponse }

let server: FixtureServer
let browser: ExtensionBrowser
const opened: Page[] = []
let seq = 0
let received: JSHandle<unknown[]>

beforeAll(async () => {
  server = await startFixtureServer()
  browser = await launchExtension({ allowedOrigins: [new URL(server.baseURL).origin] })
  // The panel's side of the protocol: the service worker keeps every message the page sends.
  received = await browser.worker.evaluateHandle(() => {
    const messages: unknown[] = []
    chrome.runtime.onMessage.addListener((message: ContentEvent) => {
      messages.push(message)
    })
    return messages
  })
}, 60_000)

afterEach(async () => {
  await Promise.all(opened.splice(0).map((page) => page.close()))
  await received.evaluate((messages) => {
    messages.length = 0
  })
})

afterAll(async () => {
  await browser.close()
  await server.stop()
})

const open = async (name: Fixture): Promise<Opened> => {
  const page = await browser.context.newPage()
  opened.push(page)
  await page.setViewportSize({ height: 800, width: 1200 })
  // A control that never becomes clickable fails its test quickly instead of the whole file.
  page.setDefaultTimeout(5000)
  await page.goto(new URL(`${name}.html`, server.baseURL).href)
  const tabId = await tabIdOf(browser.worker, page)
  await injectContentScript(browser.worker, tabId)
  const extraction = await sendToTab(browser.worker, tabId, extractRequest())
  return { extraction, page, tabId }
}

const extract = (tabId: number): Promise<ExtractResponse> =>
  sendToTab(browser.worker, tabId, extractRequest())

const intents = async (): Promise<InlineIntentEvent["intent"][]> => {
  const all = await received.evaluate((messages) => messages)
  return all.flatMap((message) =>
    isContentEvent(message) && message.type === "content/inline-intent" ? [message.intent] : []
  )
}

const viewportBlocks = async (): Promise<number[]> => {
  const all = await received.evaluate((messages) => messages)
  return all.flatMap((message) =>
    isContentEvent(message) && message.type === "content/viewport-block" ? [message.index] : []
  )
}

const first = (page: Page, selector: string): Promise<JSHandle<Element | null>> =>
  page.evaluateHandle((query) => document.querySelector(query), selector)

const isStill = (page: Page, handle: JSHandle<Element | null>, selector: string) =>
  page.evaluate(
    ([element, query]) => element !== null && element === document.querySelector(query),
    [handle, selector] as const
  )

/** Section starts: block 1, and every heading at the level the page uses most for headings. */
const sectionStarts = (blocks: readonly Block[]): number[] => {
  const levels = new Map<number, number>()
  for (const block of blocks) {
    if (block.kind === "heading" && block.level > 1) {
      levels.set(block.level, (levels.get(block.level) ?? 0) + 1)
    }
  }
  const [level] = [...levels.entries()].toSorted((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? [2]
  const starts = blocks.flatMap((block) =>
    block.kind === "heading" && block.level <= level && block.index > 1 ? [block.index] : []
  )
  // Pages without headings (the legacy page) get a section every five blocks.
  const cut =
    starts.length > 0
      ? starts
      : blocks.flatMap((block) => (block.index % 5 === 1 && block.index > 1 ? [block.index] : []))
  return [1, ...cut]
}

type Overrides = {
  readonly open?: readonly number[]
  readonly points?: number
  readonly explore?: readonly InlineExplore[]
  readonly gist?: (position: number) => string
  readonly sections?: (sections: InlineSection[]) => InlineSection[]
}

const snapshotOf = (extraction: ExtractResponse, overrides: Overrides = {}): InlineSnapshot => {
  const starts = sectionStarts(extraction.blocks)
  const sections = starts.map((start, position): InlineSection => {
    const end = (starts[position + 1] ?? extraction.blocks.length + 1) - 1
    const isOpen = overrides.open?.includes(position) ?? false
    const count = Math.min(overrides.points ?? 3, end - start + 1)
    return {
      end,
      final: true,
      gist: overrides.gist?.(position) ?? `Gist of section ${position + 1}, in one sentence.`,
      gistStatus: "done",
      heading: `Section ${position + 1}`,
      open: isOpen,
      points: isOpen
        ? Array.from({ length: count }, (_, index) => ({
            end: start + index,
            path: `${start}/0.${index}`,
            start: start + index,
            text: `Point ${index + 1} of section ${position + 1}`,
          }))
        : [],
      pointsStatus: isOpen ? "ready" : "idle",
      start,
    }
  })
  seq += 1
  return {
    explore: overrides.explore ?? [],
    fingerprint: extraction.fingerprint,
    sections: overrides.sections?.(sections) ?? sections,
    seq,
  }
}

const show = async (fixture: Opened, snapshot: InlineSnapshot) => {
  const reply = await sendToTab(browser.worker, fixture.tabId, inlineRequest(snapshot))
  expect(reply).toMatchObject({ ok: true })
  return reply
}

const bodyHTML = (page: Page): Promise<string> => page.evaluate(() => document.body.outerHTML)

const nextFrames = (page: Page): Promise<void> =>
  page.evaluate(async () => {
    const { promise, resolve } = Promise.withResolvers<number>()
    requestAnimationFrame(() => requestAnimationFrame(resolve))
    await promise
  })

const count = (page: Page, selector: string): Promise<number> =>
  page.evaluate((query) => document.querySelectorAll(query).length, selector)

/** What "the page's own type" is compared on. */
const TYPE = ["font-family", "font-size", "color"]
// The runs fixture as four sections: one per loose paragraph, then the headed one.
const runsSections = (extraction: ExtractResponse): InlineSection[] =>
  [
    [1, 1],
    [2, 2],
    [3, 3],
    [4, extraction.blocks.length],
  ].map(([start = 1, end = 1], position) => ({
    end,
    final: true,
    gist: `Gist ${position + 1}`,
    gistStatus: "done",
    heading: `Section ${position + 1}`,
    open: false,
    points: [],
    pointsStatus: "idle",
    start,
  }))

// The text of the fixture's loose paragraphs that the reader can see.
// The second section's points failed.
const secondFailed = (sections: InlineSection[]) =>
  sections.map((section, position) =>
    position === 1 ? { ...section, pointsStatus: "error" as const } : section
  )

const logText = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const log = document.querySelector(".log")
    const seen: string[] = []
    const walker = document.createTreeWalker(log ?? document.body, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      // A revealed wrapper is display: contents, which has no box of its own to check.
      let holder = node.parentElement
      while (holder?.localName === "osz-text" && holder.dataset.oszInlineHidden === "shown") {
        holder = holder.parentElement
      }
      if (holder?.checkVisibility() === true) {
        seen.push(node.textContent ?? "")
      }
    }
    return seen.join(" ")
  })

const GIST = '[data-osz-inline="gist"]'
const POINT = '[data-osz-inline="point"]'
const SECTION = '[data-osz-inline="section"]'

describe("inline view on the saved pages", () => {
  test.each(FIXTURES)(
    "%s: on and off restores the page exactly, and extraction never sees it",
    async (name) => {
      const fixture = await open(name)
      const { page, tabId, extraction } = fixture
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 3))
      const before = await bodyHTML(page)
      const snapshot = snapshotOf(extraction, {
        explore: [
          {
            bullets: [{ link: { title: "Example", url: "https://example.org/" }, text: "A fact" }],
            open: true,
            path: `${sectionStarts(extraction.blocks)[1]}/0.0`,
            status: "ready",
          },
        ],
        open: [1],
      })
      const reply = await show(fixture, snapshot)
      console.log(`${name}: inline on in ${reply.ok ? reply.durationMs.toFixed(1) : "-"} ms`)
      expect(await page.evaluate(() => document.documentElement.dataset.oszInlineView)).toBe("on")
      expect(await count(page, '[data-osz-inline="section"]')).toBe(snapshot.sections.length)
      expect(await count(page, '[data-osz-inline="point"]')).toBeGreaterThan(0)
      expect(await count(page, '[data-osz-inline="explore"] a[href="https://example.org/"]')).toBe(
        1
      )

      // Extraction with inline view on, scrolled, a source shown: the same blocks, the same place.
      await page.click('[data-osz-inline="source-toggle"] >> nth=1')
      const scrollY = await page.evaluate(() => window.scrollY)
      const during = await extract(tabId)
      expect(during.fingerprint).toBe(extraction.fingerprint)
      expect(during.blocks).toEqual(extraction.blocks)
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollY)
      expect(await count(page, '[data-osz-inline="section"]')).toBe(snapshot.sections.length)

      const off = await sendToTab(browser.worker, tabId, inlineOffRequest())
      expect(off.wasOn).toBe(true)
      expect(await bodyHTML(page)).toBe(before)
      expect(await page.evaluate(() => "oszInlineView" in document.documentElement.dataset)).toBe(
        false
      )
      const after = await extract(tabId)
      expect(after.blocks).toEqual(extraction.blocks)
      // Scroll-to still lands with the ranges kept through wrapping and unwrapping.
      const target = extraction.blocks.find((block) => block.kind === "text" && block.index > 3)
      if (target !== undefined) {
        const landed = await sendToTab(
          browser.worker,
          tabId,
          scrollToRequest(target.index, target.index, extraction.fingerprint)
        )
        expect(landed.ok).toBe(true)
        expect(hasLanded(await sightBlock(page, target))).toBe(true)
      }
    },
    30_000
  )

  test.each(FIXTURES)("%s: injected text takes the page's own type", async (name) => {
    const fixture = await open(name)
    await show(fixture, snapshotOf(fixture.extraction))
    const styles = await fixture.page.evaluate(
      ([properties, ORIGINAL_TEXT]) => {
        const font = (element: Element | null) => {
          const style = element === null ? null : getComputedStyle(element)
          return properties.map((property) => style?.getPropertyValue(property))
        }
        // Each gist against the page's own paragraph after it: the next hidden <p>, or for loose
        // text the element it sits in.
        const pairs = [...document.querySelectorAll('[data-osz-inline="gist"]')].flatMap((gist) => {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT)
          walker.currentNode = gist
          let paragraph: Element | null = null
          for (let node = walker.nextNode(); node !== null && paragraph === null;) {
            if (node instanceof Element && node.matches(ORIGINAL_TEXT)) {
              paragraph = node.localName === "osz-text" ? node.parentElement : node
            }
            node = walker.nextNode()
          }
          return paragraph === null ? [] : [{ gist: font(gist), paragraph: font(paragraph) }]
        })
        // Each section that starts with a heading has its own heading hidden as its "lead" right
        // after the injected nodes; the injected copy must look the same.
        const headings = [...document.querySelectorAll('[data-osz-inline-hidden="lead"]')].flatMap(
          (lead) => {
            const own = lead.matches("h1, h2, h3, h4, h5, h6, [role=heading]")
              ? lead
              : lead.querySelector("h1, h2, h3, h4, h5, h6, [role=heading]")
            let node = lead.previousElementSibling
            while (
              node !== null &&
              !node.matches('[data-osz-inline="section"], [data-osz-inline="frame"]')
            ) {
              node = node.previousElementSibling
            }
            const heading = node?.matches('[data-osz-inline="section"]')
              ? node
              : node?.querySelector('[data-osz-inline="section"]')
            return own === null || heading === null || heading === undefined
              ? []
              : [{ heading: font(heading), own: font(own) }]
          }
        )
        return { headings, pairs }
      },
      [TYPE, "p[data-osz-inline-hidden], osz-text[data-osz-inline-hidden]"] as const
    )
    expect(styles.pairs.length).toBeGreaterThan(1)
    for (const { gist, paragraph } of styles.pairs) {
      expect(gist).toEqual(paragraph)
    }
    if (name !== "legacy") {
      expect(styles.headings.length).toBeGreaterThan(0)
    }
    for (const { heading, own } of styles.headings) {
      expect(heading).toEqual(own)
    }
  })

  test("turning inline view on for the Wikipedia article takes well under 100 ms", async () => {
    const fixture = await open("wikipedia")
    const reply = await show(fixture, snapshotOf(fixture.extraction))
    expect(reply.ok && reply.durationMs).toBeLessThan(100)
    const off = await sendToTab(browser.worker, fixture.tabId, inlineOffRequest())
    console.log(
      `wikipedia (${fixture.extraction.blocks.length} blocks): on ${reply.ok ? reply.durationMs.toFixed(1) : "-"} ms, off ${off.durationMs.toFixed(1)} ms`
    )
    expect(off.durationMs).toBeLessThan(100)
  })

  test("extraction stays fast with inline view on", async () => {
    const fixture = await open("wikipedia")
    await show(fixture, snapshotOf(fixture.extraction, { open: [2, 5] }))
    const times: number[] = []
    await inSequence(
      Array.from({ length: 15 }, (_, run) => run),
      async () => {
        const reply = await extract(fixture.tabId)
        expect(reply.fingerprint).toBe(fixture.extraction.fingerprint)
        times.push(reply.durationMs)
      }
    )
    const median = times.toSorted((a, b) => a - b)[7] ?? Number.POSITIVE_INFINITY
    console.log(`wikipedia extraction with inline view on: median ${median.toFixed(1)} ms`)
    // Measuring the page as it is costs one layout of the original article on top of the walk
    // (about 30 ms on this 2.3 MB page); the 30 ms bound for a page without inline view is in
    // extraction.test.ts.
    expect(median).toBeLessThanOrEqual(60)
  })
})

describe("inline view behaviour", () => {
  test("streaming updates change text in place and keep the reader's place", async () => {
    const fixture = await open("wikipedia")
    const { page, extraction } = fixture
    const partial = snapshotOf(extraction, { gist: () => "Partial" })
    await show(fixture, partial)
    const gist = await first(page, GIST)
    const added = await page.evaluateHandle(() => {
      const counter = { elements: 0 }
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            counter.elements += node instanceof Element ? 1 : 0
          }
        }
      }).observe(document.body, { childList: true, subtree: true })
      return counter
    })
    // The reader is at the fifth section when the first one grows.
    await page.evaluate(() =>
      document.querySelectorAll('[data-osz-inline="section"]')[4]?.scrollIntoView()
    )
    const topBefore = await page.evaluate(
      () => document.querySelectorAll('[data-osz-inline="section"]')[4]?.getBoundingClientRect().top
    )
    await show(fixture, snapshotOf(extraction, { gist: () => "Partial, now a whole sentence." }))
    expect(await isStill(page, gist, GIST)).toBe(true)
    expect(await gist.evaluate((element) => element?.textContent)).toBe(
      "Partial, now a whole sentence."
    )
    expect(await added.evaluate((counter) => counter.elements)).toBe(0)

    // Points stream into the first section, above the reader.
    await show(fixture, snapshotOf(extraction, { open: [0], points: 1 }))
    const point = await first(page, POINT)
    expect(await point.evaluate((element) => element?.textContent)).toBe("Point 1 of section 1")
    await show(fixture, snapshotOf(extraction, { open: [0], points: 3 }))
    expect(await isStill(page, point, POINT)).toBe(true)
    expect(await count(page, '[data-osz-inline="point"]')).toBe(3)
    await nextFrames(page)
    const topAfter = await page.evaluate(
      () => document.querySelectorAll('[data-osz-inline="section"]')[4]?.getBoundingClientRect().top
    )
    expect(Math.abs((topAfter ?? 0) - (topBefore ?? 0))).toBeLessThanOrEqual(2)
  })

  test("the reader's place holds on a page that turned scroll anchoring off", async () => {
    const fixture = await open("wikipedia")
    const { page, extraction } = fixture
    await page.addStyleTag({ content: "html, body { overflow-anchor: none; }" })
    await show(fixture, snapshotOf(extraction))
    const topOf = () =>
      page.evaluate(
        (query) => document.querySelectorAll(query)[6]?.getBoundingClientRect().top ?? 0,
        SECTION
      )
    await page.evaluate((query) => document.querySelectorAll(query)[6]?.scrollIntoView(), SECTION)
    const before = await topOf()
    await show(fixture, snapshotOf(extraction, { open: [0, 1], points: 3 }))
    await nextFrames(page)
    expect(Math.abs((await topOf()) - before)).toBeLessThanOrEqual(2)
  })

  test("a section whose end moves keeps its nodes and hides the new blocks", async () => {
    const fixture = await open("inline/tides")
    const { page, extraction } = fixture
    const starts = sectionStarts(extraction.blocks)
    const secondStart = starts[1] ?? 2
    // The first section claims one block less than it will.
    const shorter = (sections: InlineSection[]) =>
      sections.map((section, position) =>
        position === 0 ? { ...section, end: secondStart - 2, final: false } : section
      )
    await show(fixture, snapshotOf(extraction, { sections: shorter }))
    const hiddenBefore = await count(page, "[data-osz-inline-hidden]")
    const heading = await first(page, SECTION)
    await show(fixture, snapshotOf(extraction))
    expect(await count(page, "[data-osz-inline-hidden]")).toBeGreaterThan(hiddenBefore)
    expect(await isStill(page, heading, SECTION)).toBe(true)
    expect(
      await page.evaluate(
        () => document.querySelector<HTMLElement>('[data-osz-inline="section"]')?.dataset.oszEnd
      )
    ).toBe(String(secondStart - 1))

    // The claim shrinks again: the block comes back, and the heading still answers its caret.
    await show(fixture, snapshotOf(extraction, { sections: shorter }))
    expect(await count(page, "[data-osz-inline-hidden]")).toBe(hiddenBefore)
    expect(await isStill(page, heading, SECTION)).toBe(true)
    await page.locator(`${SECTION} [data-osz-inline-action="toggle"]`).first().click()
    await page.waitForTimeout(100)
    expect(await intents()).toEqual([{ kind: "toggle-section", start: 1 }])
  })

  test("scroll sync reports the blocks the reader is at, as if the page were untouched", async () => {
    const fixture = await open("wikipedia")
    const { page, tabId, extraction } = fixture
    const starts = sectionStarts(extraction.blocks)
    await show(fixture, snapshotOf(extraction))
    await sendToTab(browser.worker, tabId, scrollSyncRequest(true))
    const position = starts.findIndex(
      (start, at) => at > 4 && (starts[at + 1] ?? start) - start > 2
    )
    const start = starts[position] ?? 1
    const end = (starts[position + 1] ?? extraction.blocks.length + 1) - 1
    // Scrolled the way the panel scrolls, which puts the section under any sticky bar.
    const toSection = await sendToTab(
      browser.worker,
      tabId,
      scrollToRequest(start, start, extraction.fingerprint)
    )
    expect(toSection.ok).toBe(true)
    await page.waitForTimeout(300)
    const reported = await viewportBlocks()
    const atSection = reported.at(-1)
    expect(atSection).toBeGreaterThanOrEqual(start)
    expect(atSection).toBeLessThanOrEqual(end)

    // In a section whose source is showing, the block itself.
    const inner = start + 2
    const landed = await sendToTab(
      browser.worker,
      tabId,
      scrollToRequest(inner, inner, extraction.fingerprint)
    )
    expect(landed.ok).toBe(true)
    await page.waitForTimeout(300)
    const after = await viewportBlocks()
    expect(after.at(-1)).toBe(inner)
  })

  test("show and hide source, and a point click reveals and scrolls to its source", async () => {
    const fixture = await open("wikipedia")
    const { page, extraction } = fixture
    const starts = sectionStarts(extraction.blocks)
    // A section with more than its heading, so there is source to show.
    const shown = starts.findIndex(
      (start, position) => position > 0 && (starts[position + 1] ?? start) - start > 2
    )
    await show(fixture, snapshotOf(extraction, { open: [shown], points: 3 }))
    const toggle = page.locator('[data-osz-inline="source-toggle"]').nth(shown)
    expect(await toggle.textContent()).toBe("Show source")
    await toggle.click()
    expect(await toggle.textContent()).toBe("Hide source")
    expect(await count(page, '[data-osz-inline-hidden="shown"]')).toBeGreaterThan(0)
    await toggle.click()
    expect(await count(page, '[data-osz-inline-hidden="shown"]')).toBe(0)

    const sectionStart = starts[shown] ?? 1
    const point = page.locator('[data-osz-inline="point"] [data-osz-inline-action="goto"]').nth(2)
    await point.click()
    const block = extraction.blocks[sectionStart + 1]
    expect(block).toBeDefined()
    if (block !== undefined) {
      await page.waitForFunction(() => document.querySelector('[data-osz-inline-hidden="shown"]'))
      await page.waitForTimeout(800)
      expect(hasLanded(await sightBlock(page, block))).toBe(true)
    }
  })

  test("carets and the restore control send intents and nothing else", async () => {
    const fixture = await open("essay")
    const { page, extraction } = fixture
    const starts = sectionStarts(extraction.blocks)
    const pointPath = `${starts[1]}/0.0`
    await show(
      fixture,
      snapshotOf(extraction, {
        explore: [
          { bullets: [{ text: "Beyond the page" }], open: true, path: pointPath, status: "ready" },
        ],
        open: [1],
      })
    )
    await page
      .locator('[data-osz-inline="section"] [data-osz-inline-action="toggle"]')
      .first()
      .click()
    expect(
      await page
        .locator('[data-osz-inline="section"] [data-osz-inline-action="toggle"]')
        .first()
        .getAttribute("data-osz-inline-pending")
    ).toBe("")
    await page
      .locator(`[data-osz-path="${pointPath}"] > [data-osz-inline-action="explore"]`)
      .click()
    await page
      .locator(`[data-osz-path="${starts[1]}/0.1"] > [data-osz-inline-action="explore"]`)
      .click()
    await page.locator('[data-osz-inline="restore"] button').click()
    await page.waitForTimeout(200)
    expect(await intents()).toEqual([
      { kind: "toggle-section", start: 1 },
      { kind: "collapse", path: pointPath },
      { kind: "explore", path: `${starts[1]}/0.1` },
      { kind: "off", reason: "user" },
    ])
    expect(await count(page, "[data-osz-inline]")).toBe(0)
    expect(await count(page, "[data-osz-inline-hidden]")).toBe(0)
  })

  test("a page with list styling off still shows bullets", async () => {
    const fixture = await open("inline/tides")
    await show(fixture, snapshotOf(fixture.extraction, { open: [3] }))
    expect(await count(fixture.page, '[data-osz-inline="points"][data-osz-inline-bullets]')).toBe(1)
  })

  test("nodes the page removes come back, and a re-rendered page is hidden again", async () => {
    const fixture = await open("inline/tides")
    const { page, extraction } = fixture
    const original = await page.evaluate(() => document.querySelector("article")?.innerHTML ?? "")
    await show(fixture, snapshotOf(extraction))
    const sections = await count(page, '[data-osz-inline="section"]')

    // A framework drops nodes it does not know.
    await page.evaluate(() => {
      for (const node of document.querySelectorAll('[data-osz-inline="gist"]')) {
        node.remove()
      }
    })
    await page.waitForFunction(
      (expected) => document.querySelectorAll('[data-osz-inline="gist"]').length === expected,
      sections
    )

    // A framework renders the same content again, with new nodes.
    await page.evaluate((html) => {
      const article = document.querySelector("article")
      if (article !== null) {
        article.innerHTML = html
      }
    }, original)
    await page.waitForFunction(
      () => document.querySelectorAll("article [data-osz-inline-hidden]").length > 3
    )
    expect(await count(page, '[data-osz-inline="section"]')).toBe(sections)
    const again = await extract(fixture.tabId)
    expect(again.blocks).toEqual(extraction.blocks)

    // The page's content is replaced by other content: inline view gives way and says so.
    await page.evaluate(() => {
      const article = document.querySelector("article")
      if (article !== null) {
        article.innerHTML =
          "<h2>Something else</h2><p>Entirely different text now fills the article, long enough to be the content of the page by any measure.</p>"
      }
    })
    await page.waitForFunction(() => !("oszInlineView" in document.documentElement.dataset))
    expect(await count(page, "[data-osz-inline]")).toBe(0)
    await page.waitForTimeout(100)
    expect(await intents()).toContainEqual({ kind: "off", reason: "replaced" })
  })

  test("a page that keeps undoing inline view ends it", async () => {
    const fixture = await open("inline/tides")
    const { page } = fixture
    await show(fixture, snapshotOf(fixture.extraction))
    await page.evaluate(() => {
      const strip = () => {
        document.querySelector('[data-osz-inline="gist"]')?.remove()
        if ("oszInlineView" in document.documentElement.dataset) {
          requestAnimationFrame(strip)
        }
      }
      strip()
    })
    await page.waitForFunction(
      () => !("oszInlineView" in document.documentElement.dataset),
      undefined,
      { timeout: 5000 }
    )
    await page.waitForTimeout(100)
    expect(await intents()).toContainEqual({ kind: "off", reason: "unstable" })
  })

  test("scroll-to from the panel lands on the inline section, and in its source for a point", async () => {
    const fixture = await open("wikipedia")
    const { page, tabId, extraction } = fixture
    const starts = sectionStarts(extraction.blocks)
    // A section well down the page with blocks after its heading.
    const position = starts.findIndex(
      (start, at) => at > 3 && (starts[at + 1] ?? start) - start > 2
    )
    const start = starts[position] ?? 1
    await show(fixture, snapshotOf(extraction))
    const section = await sendToTab(
      browser.worker,
      tabId,
      scrollToRequest(start, start, extraction.fingerprint)
    )
    expect(section.ok).toBe(true)
    const top = await page.evaluate(
      ([at, query]) => document.querySelectorAll(query)[at]?.getBoundingClientRect().top ?? -1,
      [position, SECTION] as const
    )
    expect(top).toBeGreaterThanOrEqual(0)
    expect(top).toBeLessThan(100)
    const block = extraction.blocks[start]
    expect(block).toBeDefined()
    if (block !== undefined) {
      const point = await sendToTab(
        browser.worker,
        tabId,
        scrollToRequest(block.index, block.index, extraction.fingerprint)
      )
      expect(point.ok).toBe(true)
      expect(hasLanded(await sightBlock(page, block))).toBe(true)
    }
  })

  test("closing the panel's port restores the page", async () => {
    const fixture = await open("inline/tides")
    const { page, tabId } = fixture
    const before = await bodyHTML(page)
    const port = await browser.worker.evaluateHandle(
      ([id, name]) => chrome.tabs.connect(id, { frameId: 0, name }),
      [tabId, INLINE_PORT] as const
    )
    await show(fixture, snapshotOf(fixture.extraction))
    expect(await count(page, SECTION)).toBeGreaterThan(0)
    await port.evaluate((connected) => {
      connected.disconnect()
    })
    await page.waitForFunction(() => !("oszInlineView" in document.documentElement.dataset))
    expect(await bodyHTML(page)).toBe(before)
  })

  test("the timing marks are in the page's timeline", async () => {
    const fixture = await open("essay")
    await show(fixture, snapshotOf(fixture.extraction))
    await sendToTab(browser.worker, fixture.tabId, inlineOffRequest())
    const marks = await fixture.page.evaluate(() =>
      ["osz:inline-on", "osz:inline-off"].map((name) => performance.getEntriesByName(name).length)
    )
    expect(marks).toEqual([1, 1])
  })
})

describe("inline view against a hostile or busy page", () => {
  test("synthetic clicks and relabelled controls send no intents; a real click sends one", async () => {
    const fixture = await open("essay")
    const { page, extraction } = fixture
    const starts = sectionStarts(extraction.blocks)
    const pointPath = `${starts[1]}/0.0`
    await show(fixture, snapshotOf(extraction, { open: [1] }))
    // The page's own script clicks and presses keys on every control.
    await page.evaluate(() => {
      for (const control of document.querySelectorAll<HTMLElement>("[data-osz-inline-action]")) {
        control.click()
        control.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }))
      }
    })
    await page.waitForTimeout(200)
    expect(await intents()).toEqual([])
    expect(await count(page, '[data-osz-inline-hidden="shown"]')).toBe(0)
    expect("oszInlineView" in (await page.evaluate(() => document.documentElement.dataset))).toBe(
      true
    )

    // The page rewrites what the controls say about themselves; the reader's click still means
    // what the control was made for, and the gist the page labelled as a caret means nothing.
    await page.evaluate(
      ([path, gist]) => {
        const point = document.querySelector<HTMLElement>(`[data-osz-path="${path}"]`)
        if (point !== null) {
          point.dataset.oszPath = "999/0.0"
        }
        point?.querySelector("[data-osz-inline-action]")?.setAttribute("aria-expanded", "true")
        const label = document.querySelector<HTMLElement>(gist)
        if (label !== null) {
          label.dataset.oszInlineAction = "toggle"
        }
      },
      [pointPath, GIST] as const
    )
    await page.locator('[data-osz-path="999/0.0"] > [data-osz-inline-action="explore"]').click()
    await page.locator(GIST).first().click()
    await page.locator(`${SECTION} [data-osz-inline-action="toggle"]`).first().click()
    await page.waitForTimeout(200)
    expect(await intents()).toEqual([
      { kind: "explore", path: pointPath },
      { kind: "toggle-section", start: 1 },
    ])
  })

  test("text the page splits or decorates while hidden survives Off", async () => {
    const fixture = await open("legacy")
    const { page, tabId } = fixture
    await show(fixture, snapshotOf(fixture.extraction))
    const expected = await page.evaluate(() => {
      const wrapper = document.querySelector("osz-text")
      const text = wrapper?.firstChild
      if (!(text instanceof Text) || wrapper === null) {
        return ""
      }
      const whole = text.data
      text.splitText(Math.floor(whole.length / 2))
      const mark = document.createElement("b")
      mark.textContent = "*"
      wrapper.prepend(mark)
      return `*${whole}`
    })
    expect(expected.length).toBeGreaterThan(10)
    await sendToTab(browser.worker, tabId, inlineOffRequest())
    expect(await count(page, "osz-text")).toBe(0)
    expect(await page.evaluate(() => document.body.textContent)).toContain(expected)
  })

  test("a heading made from a link does not navigate", async () => {
    const fixture = await open("inline/linked")
    const { page } = fixture
    const url = page.url()
    await show(fixture, snapshotOf(fixture.extraction))
    const generated = await page.evaluate(
      (query) =>
        [...document.querySelectorAll(query)].map((heading) => {
          const outer = heading.closest('[data-osz-inline="frame"]') ?? heading
          return [
            heading.localName,
            outer.localName,
            outer.querySelector("[href]") === null && !outer.hasAttribute("href"),
          ]
        }),
      SECTION
    )
    expect(generated.length).toBeGreaterThanOrEqual(2)
    for (const [, outer, passive] of generated) {
      expect(outer).not.toBe("a")
      expect(passive).toBe(true)
    }
    await page.locator(`${SECTION} > [data-osz-inline-text]`).nth(0).click()
    await page.locator(`${SECTION} > [data-osz-inline-text]`).nth(1).click()
    await page.waitForTimeout(300)
    expect(page.url()).toBe(url)
  })

  test("a page whose form shadows document.createElement still turns on and off exactly", async () => {
    const fixture = await open("inline/shadowed")
    const { page, tabId } = fixture
    const before = await bodyHTML(page)
    await show(fixture, snapshotOf(fixture.extraction))
    expect(await count(page, "osz-text")).toBeGreaterThan(0)
    await sendToTab(browser.worker, tabId, inlineOffRequest())
    expect(await bodyHTML(page)).toBe(before)
  })

  test("a block that runs through inline elements is hidden whole", async () => {
    const fixture = await open("inline/runs")
    const { page, tabId, extraction } = fixture
    const before = await bodyHTML(page)
    await show(fixture, snapshotOf(extraction, { sections: () => runsSections(extraction) }))
    expect(await logText(page)).not.toContain("ends with the lamp")
    expect(await logText(page)).not.toContain("turns, in the middle")
    await page.locator('[data-osz-inline="source-toggle"]').nth(1).click()
    expect(await logText(page)).toContain("turns, in the middle")
    expect(await logText(page)).toContain("ends with the lamp")
    await sendToTab(browser.worker, tabId, inlineOffRequest())
    expect(await bodyHTML(page)).toBe(before)
  })

  test("a streaming section that grows and shrinks over loose text hides exactly its blocks", async () => {
    const fixture = await open("inline/runs")
    const { page, tabId, extraction } = fixture
    const before = await bodyHTML(page)
    const withFirst = (end: number) => (): InlineSection[] =>
      runsSections(extraction).flatMap((section) => {
        if (section.start === 1) {
          return [{ ...section, end, final: false }]
        }
        return section.start === 2 ? [] : [section]
      })
    await show(fixture, snapshotOf(extraction, { sections: withFirst(1) }))
    expect(await logText(page)).not.toContain("The first entry")
    expect(await logText(page)).toContain("The second entry")
    await show(fixture, snapshotOf(extraction, { sections: withFirst(2) }))
    expect(await logText(page)).not.toContain("The first entry")
    expect(await logText(page)).not.toContain("The second entry")
    await show(fixture, snapshotOf(extraction, { sections: withFirst(1) }))
    expect(await logText(page)).not.toContain("The first entry")
    expect(await logText(page)).toContain("The second entry")
    await sendToTab(browser.worker, tabId, inlineOffRequest())
    expect(await bodyHTML(page)).toBe(before)
  })

  test("a point starting on its hidden heading, and a boxless heading wrapper, still scroll", async () => {
    const fixture = await open("inline/runs")
    const { page, tabId, extraction } = fixture
    const sections = runsSections(extraction).map((section) =>
      section.start === 4
        ? {
            ...section,
            open: true,
            points: [{ end: 5, path: "4/0.0", start: 4, text: "Heading and first paragraph" }],
            pointsStatus: "ready" as const,
          }
        : section
    )
    await show(fixture, snapshotOf(extraction, { sections: () => sections }))
    await page.locator('[data-osz-inline-action="goto"]').first().click()
    const block = extraction.blocks.find((each) => each.index === 5)
    expect(block).toBeDefined()
    if (block !== undefined) {
      await page.waitForTimeout(800)
      expect(hasLanded(await sightBlock(page, block))).toBe(true)
    }
    await page.evaluate(() => window.scrollTo(0, 0))
    const reply = await sendToTab(
      browser.worker,
      tabId,
      scrollToRequest(4, 4, extraction.fingerprint)
    )
    expect(reply.ok).toBe(true)
  })

  test("the arrow of a failed section or explore node asks again", async () => {
    const fixture = await open("essay")
    const { page, extraction } = fixture
    const starts = sectionStarts(extraction.blocks)
    const pointPath = `${starts[1]}/0.0`
    await show(
      fixture,
      snapshotOf(extraction, {
        explore: [{ bullets: [], open: true, path: pointPath, status: "error" }],
        open: [1],
        sections: secondFailed,
      })
    )
    await page.locator(`${SECTION} [data-osz-inline-action="toggle"]`).nth(1).click()
    await page
      .locator(`[data-osz-path="${pointPath}"] > [data-osz-inline-action="explore"]`)
      .click()
    await page.waitForTimeout(200)
    expect(await intents()).toEqual([
      { kind: "retry-points", start: starts[1] ?? 0 },
      { kind: "explore", path: pointPath },
    ])
  })

  test("a malformed inline request is answered with a failure, not left waiting", async () => {
    const fixture = await open("essay")
    const reply: unknown = await browser.worker.evaluate(
      ([id]) =>
        chrome.tabs.sendMessage(
          id,
          { snapshot: { seq: 1 }, type: "content/inline" },
          { frameId: 0 }
        ),
      [fixture.tabId] as const
    )
    expect(reply).toEqual({ failed: true, message: "Malformed request" })
    expect(await count(fixture.page, "[data-osz-inline]")).toBe(0)
  })
})

describe("content protocol", () => {
  test("an image request for a picture the page has since swapped is stale", async () => {
    const fixture = await open("edge/images")
    const { page, tabId, extraction } = fixture
    const chart = extraction.blocks.find(
      (block) => block.kind === "image" && block.text.startsWith("Figure 1")
    )
    expect(chart).toBeDefined()
    const index = chart?.index ?? 1
    await page.evaluate(() =>
      document.querySelector<HTMLImageElement>("#figure-chart img")?.decode()
    )
    const before = await sendToTab(
      browser.worker,
      tabId,
      imageRequest(index, extraction.fingerprint)
    )
    expect(before.ok).toBe(true)
    // The same element, another picture, as a single-page app reuses its <img>.
    await page.evaluate(async () => {
      const image = document.querySelector<HTMLImageElement>("#figure-chart img")
      if (image !== null) {
        image.src = "wide.svg"
        await image.decode()
      }
    })
    const after = await sendToTab(
      browser.worker,
      tabId,
      imageRequest(index, extraction.fingerprint)
    )
    expect(after).toEqual({ ok: false, reason: "stale" })
  })
})

describe("pages that replace what inline view stands on", () => {
  test("a body replaced with the same content is outlined again, and with other content ends it", async () => {
    const fixture = await open("inline/tides")
    const { page, extraction } = fixture
    const original = await page.evaluate(() => document.body.innerHTML)
    await show(fixture, snapshotOf(extraction))
    const sections = await count(page, SECTION)
    const replaceBody = (html: string) =>
      page.evaluate((inner) => {
        const body = document.createElement("body")
        body.innerHTML = inner
        document.body = body
      }, html)
    await replaceBody(original)
    await page.waitForFunction(
      (expected) => document.querySelectorAll('[data-osz-inline="section"]').length === expected,
      sections
    )
    expect(await count(page, "[data-osz-inline-hidden]")).toBeGreaterThan(0)
    await replaceBody(
      "<main><h2>Something else</h2><p>Entirely different text fills the page now, long enough to be its content by any measure at all.</p></main>"
    )
    await page.waitForFunction(() => !("oszInlineView" in document.documentElement.dataset))
    await page.waitForTimeout(100)
    expect(await intents()).toContainEqual({ kind: "off", reason: "replaced" })
  })

  test("a heading the page takes out of its frame comes back", async () => {
    const fixture = await open("wikipedia")
    const { page } = fixture
    await show(fixture, snapshotOf(fixture.extraction))
    const framed = await count(page, `[data-osz-inline="frame"] > ${SECTION}`)
    expect(framed).toBeGreaterThan(0)
    await page.evaluate(
      (query) => document.querySelector(`[data-osz-inline="frame"] > ${query}`)?.remove(),
      SECTION
    )
    await page.waitForFunction(
      ([query, expected]) =>
        document.querySelectorAll(`[data-osz-inline="frame"] > ${query}`).length === expected,
      [SECTION, framed] as const
    )
  })

  test("measuring sees the page's own child order, so :first-child rules apply as untouched", async () => {
    const fixture = await open("inline/first-child")
    const { page, tabId, extraction } = fixture
    expect(extraction.blocks.some((block) => block.text.startsWith("This paragraph is"))).toBe(
      false
    )
    await show(fixture, snapshotOf(extraction))
    expect(await count(page, "osz-text")).toBeGreaterThan(0)
    const during = await extract(tabId)
    expect(during.fingerprint).toBe(extraction.fingerprint)
    expect(during.blocks).toEqual(extraction.blocks)
    expect("oszInlineView" in (await page.evaluate(() => document.documentElement.dataset))).toBe(
      true
    )
  })

  test("with anchoring off, the reader's place holds in the last section and in a scrolling pane", async () => {
    const wikipedia = await open("wikipedia")
    await wikipedia.page.addStyleTag({ content: "html, body { overflow-anchor: none; }" })
    await show(wikipedia, snapshotOf(wikipedia.extraction))
    const lastTop = () =>
      wikipedia.page.evaluate(
        (query) => [...document.querySelectorAll(query)].at(-1)?.getBoundingClientRect().top ?? 0,
        SECTION
      )
    await wikipedia.page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const lastBefore = await lastTop()
    expect(lastBefore).toBeLessThan(0)
    await show(wikipedia, snapshotOf(wikipedia.extraction, { open: [0, 1], points: 3 }))
    expect(Math.abs((await lastTop()) - lastBefore)).toBeLessThanOrEqual(2)

    const pane = await open("inline/pane")
    await show(pane, snapshotOf(pane.extraction))
    // Short enough that the outline scrolls in it.
    await pane.page.addStyleTag({ content: ".pane { height: 200px !important; }" })
    const thirdTop = () =>
      pane.page.evaluate(
        (query) => document.querySelectorAll(query)[3]?.getBoundingClientRect().top ?? 0,
        SECTION
      )
    await pane.page.evaluate(
      (query) => document.querySelectorAll(query)[3]?.scrollIntoView(),
      SECTION
    )
    const paneBefore = await thirdTop()
    expect(
      await pane.page.evaluate(() => document.querySelector(".pane")?.scrollTop ?? 0)
    ).toBeGreaterThan(0)
    await show(pane, snapshotOf(pane.extraction, { open: [0, 1], points: 3 }))
    expect(Math.abs((await thirdTop()) - paneBefore)).toBeLessThanOrEqual(2)
  })

  test("values the page itself put in our attributes come back after Off", async () => {
    const fixture = await open("inline/tides")
    const { page, tabId, extraction } = fixture
    await page.evaluate(() => {
      document.documentElement.dataset.oszInlineView = "theirs"
      const paragraph = document.querySelector<HTMLElement>("#harbours p")
      if (paragraph !== null) {
        paragraph.dataset.oszInlineHidden = "theirs"
      }
    })
    const before = await bodyHTML(page)
    await show(fixture, snapshotOf(extraction))
    expect(await page.evaluate(() => document.documentElement.dataset.oszInlineView)).toBe("on")
    await sendToTab(browser.worker, tabId, inlineOffRequest())
    expect(await bodyHTML(page)).toBe(before)
    expect(await page.evaluate(() => document.documentElement.dataset.oszInlineView)).toBe("theirs")
  })
})
